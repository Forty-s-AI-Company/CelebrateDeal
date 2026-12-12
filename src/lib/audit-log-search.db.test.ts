import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers({ "user-agent": "synthetic-agent", "x-forwarded-for": "198.51.100.23" })),
}));

import { getDb } from "@/lib/db";
import {
  AUDIT_LOG_DETAIL_AUDIT_ACTION,
  AUDIT_LOG_PAGE_SIZE,
  AUDIT_LOG_SEARCH_AUDIT_ACTION,
  AUDIT_LOG_VENDOR_PAGE_SIZE,
  getAuditLogDetail,
  getAuditLogVendorName,
  listAuditLogVendorOptions,
  parseAuditLogSearchParams,
  recordAuditLogDetailView,
  recordAuditLogSearch,
  searchAuditLogs,
  type AuditLogFilters,
} from "@/lib/audit-log-search";

/**
 * WO-D5 against PostgreSQL: the platform audit search reads only the chosen
 * vendor (or platform-level rows) inside the day range, pages with a stable
 * (createdAt, id) cursor even when timestamps tie, never returns raw IPs or
 * snapshots in the list, binds the detail lookup to the same scope, and
 * writes its own audit entries. Synthetic data only.
 */
// Letters only: the run id is embedded in actor ids the page must store "as typed",
// and a hex id made of digits (e.g. "08254747") looks like a phone number to the
// masker, while "912" or "345" inside it would trip the phone-leak checks below.
const runId = Array.from(randomBytes(8), (byte) => String.fromCharCode(97 + (byte % 26))).join("");
const vendorIds: string[] = [];
const actorTag = `d5-actor-${runId}`;
// 2026-12-06 09:00 Taipei.
const NOW = new Date("2026-12-06T01:00:00.000Z");
const BASE = new Date("2026-12-05T04:00:00.000Z");

function withoutGeneratedIds(text: string, ids: string[]) {
  return ids.reduce((acc, id) => acc.split(id).join("<id>"), text);
}

async function createVendor(label: string) {
  const vendor = await getDb().vendor.create({
    data: { name: `D5 ${label} ${runId}`, slug: `d5-${label}-${runId}`, email: `d5-${label}-${runId}@example.test` },
  });
  vendorIds.push(vendor.id);
  return vendor;
}

function filtersFor(params: Record<string, string>): AuditLogFilters {
  const parsed = parseAuditLogSearchParams(params, NOW);
  expect(parsed.errors).toEqual([]);
  return parsed.filters;
}

let vendorA: { id: string };
let vendorB: { id: string };

beforeAll(async () => {
  const db = getDb();
  vendorA = await createVendor("a");
  vendorB = await createVendor("b");
  // 120 rows for A: the first 60 share one timestamp so the cursor must
  // break ties by id; the rest are one second apart.
  await db.auditLog.createMany({
    data: Array.from({ length: 120 }, (_, index) => ({
      vendorId: vendorA.id,
      actorId: index % 2 === 0 ? actorTag : `other-${runId}`,
      actorLabel: "owner",
      action: index % 3 === 0 ? "login_failed" : "login_success",
      targetType: "User",
      targetId: `buyer-${index}@example.test`,
      ipAddress: "203.0.113.45",
      before: { status: "active", email: `buyer-${index}@example.test` },
      after: { status: "suspended", token: "synthetic-token" },
      createdAt: index < 60 ? BASE : new Date(BASE.getTime() - (index - 59) * 1000),
    })),
  });
  // Vendor B: same actions, inside the same window, must never appear for A.
  await db.auditLog.createMany({
    data: Array.from({ length: 5 }, (_, index) => ({
      vendorId: vendorB.id,
      actorId: actorTag,
      actorLabel: "owner",
      action: "login_failed",
      targetType: "User",
      targetId: `b-${index}`,
      ipAddress: "192.0.2.9",
      createdAt: BASE,
    })),
  });
  // A's row outside the range (2026-11-20 Taipei).
  await db.auditLog.create({
    data: { vendorId: vendorA.id, actorId: actorTag, action: "login_failed", targetType: "User", targetId: "old", createdAt: new Date("2026-11-20T04:00:00.000Z") },
  });
});

afterAll(async () => {
  const db = getDb();
  // Every synthetic actor id ends with this run's id.
  await db.auditLog.deleteMany({ where: { OR: [{ vendorId: { in: vendorIds } }, { actorId: { endsWith: runId } }] } });
  await db.vendor.deleteMany({ where: { id: { in: vendorIds } } });
});

describe("searchAuditLogs (PostgreSQL)", () => {
  it("pages through one vendor's rows with a stable cursor, without duplicates or gaps", async () => {
    const db = getDb();
    const base = filtersFor({ vendor: vendorA.id, from: "2026-12-01", to: "2026-12-06" });
    const seen: string[] = [];
    let cursor = null as AuditLogFilters["cursor"];
    let pages = 0;
    do {
      const page = await searchAuditLogs(db, { ...base, cursor });
      pages += 1;
      expect(page.rows.length).toBeLessThanOrEqual(AUDIT_LOG_PAGE_SIZE);
      for (const row of page.rows) {
        expect(row.vendorId).toBe(vendorA.id);
        expect(row.maskedIp).toBe("203.0.113.*");
        expect(row).not.toHaveProperty("ipAddress");
        expect(row).not.toHaveProperty("before");
        expect(row.targetId).toBe("[已遮蔽 Email]");
        seen.push(row.id);
      }
      cursor = page.nextCursor;
    } while (cursor && pages < 10);

    expect(pages).toBe(3);
    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
    // Same order as a single sorted read.
    const expected = await db.auditLog.findMany({
      where: { vendorId: vendorA.id, createdAt: { gte: new Date("2026-11-30T16:00:00.000Z") } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true },
    });
    expect(seen).toEqual(expected.map((row) => row.id));
  });

  it("never mixes in another vendor's rows, even with matching action and actor filters", async () => {
    const db = getDb();
    const forA = await searchAuditLogs(db, filtersFor({ vendor: vendorA.id, from: "2026-12-05", to: "2026-12-05", action: "login_failed", actor: actorTag }));
    expect(forA.rows.length).toBeGreaterThan(0);
    expect(forA.rows.every((row) => row.vendorId === vendorA.id && row.action === "login_failed" && row.actorId === actorTag)).toBe(true);

    const forB = await searchAuditLogs(db, filtersFor({ vendor: vendorB.id, from: "2026-12-05", to: "2026-12-05" }));
    expect(forB.rows).toHaveLength(5);
    expect(forB.rows.every((row) => row.vendorId === vendorB.id)).toBe(true);
    expect(forB.rows.map((row) => row.maskedIp)).toEqual(Array(5).fill("192.0.2.*"));

    const forUnknown = await searchAuditLogs(db, filtersFor({ vendor: `missing-${runId}`, from: "2026-12-05", to: "2026-12-05" }));
    expect(forUnknown.rows).toEqual([]);
  });

  it("keeps rows outside the day range out", async () => {
    const rows = (await searchAuditLogs(getDb(), filtersFor({ vendor: vendorA.id, from: "2026-11-01", to: "2026-11-30", actor: actorTag }))).rows;
    expect(rows.map((row) => row.targetId)).toEqual(["old"]);
    const none = (await searchAuditLogs(getDb(), filtersFor({ vendor: vendorA.id, from: "2026-11-21", to: "2026-11-30", actor: actorTag }))).rows;
    expect(none).toEqual([]);
  });

  it("filters platform-level rows by vendorId IS NULL", async () => {
    const db = getDb();
    const platformRow = await db.auditLog.create({
      data: { vendorId: null, actorId: `d5-platform-${runId}`, actorLabel: "system", action: "login_failed", targetType: "Auth", createdAt: BASE },
    });
    const rows = (await searchAuditLogs(db, filtersFor({ vendor: "platform", from: "2026-12-05", to: "2026-12-05", actor: `d5-platform-${runId}` }))).rows;
    expect(rows.map((row) => row.id)).toEqual([platformRow.id]);
    expect(rows[0]?.vendorId).toBeNull();
  });
});

describe("getAuditLogDetail (PostgreSQL)", () => {
  it("returns the full IP and allowlist-redacted snapshots for a row in scope", async () => {
    const db = getDb();
    const [first] = (await searchAuditLogs(db, filtersFor({ vendor: vendorA.id, from: "2026-12-05", to: "2026-12-05" }))).rows;
    const detail = await getAuditLogDetail(db, filtersFor({ vendor: vendorA.id, from: "2026-12-05", to: "2026-12-05" }), first!.id);
    expect(detail).toMatchObject({ id: first!.id, ipAddress: "203.0.113.45", before: { status: "active", email: "[已遮蔽]" }, after: { status: "suspended", token: "[已遮蔽]" } });
    expect(JSON.stringify(detail)).not.toMatch(/buyer-\d+@example\.test|synthetic-token/u);
  });

  it("does not return another vendor's row or a row outside the range", async () => {
    const db = getDb();
    const bRow = await db.auditLog.findFirstOrThrow({ where: { vendorId: vendorB.id } });
    expect(await getAuditLogDetail(db, filtersFor({ vendor: vendorA.id, from: "2026-12-05", to: "2026-12-05" }), bRow.id)).toBeNull();
    const oldRow = await db.auditLog.findFirstOrThrow({ where: { vendorId: vendorA.id, targetId: "old" } });
    expect(await getAuditLogDetail(db, filtersFor({ vendor: vendorA.id, from: "2026-12-01", to: "2026-12-06" }), oldRow.id)).toBeNull();
  });
});

describe("audit entries written by the search page (PostgreSQL)", () => {
  it("records the search conditions and each expanded entry", async () => {
    const db = getDb();
    const viewer = { userId: `d5-admin-${runId}` };
    const filters = filtersFor({ vendor: vendorA.id, from: "2026-12-05", to: "2026-12-05", action: "login_failed" });
    await recordAuditLogSearch(viewer, filters, 7);
    await recordAuditLogDetailView(viewer, { id: "log_x", vendorId: vendorA.id, action: "login_failed" });
    const written = await db.auditLog.findMany({ where: { actorId: viewer.userId }, orderBy: { createdAt: "asc" } });
    expect(written.map((row) => row.action)).toEqual([AUDIT_LOG_SEARCH_AUDIT_ACTION, AUDIT_LOG_DETAIL_AUDIT_ACTION]);
    expect(written[0]).toMatchObject({
      vendorId: null,
      actorLabel: "platform_admin",
      // m5: "who looked at vendor A" is an indexed [targetType, targetId] lookup.
      targetType: "Vendor",
      targetId: vendorA.id,
      after: { scope: "vendor", vendorId: vendorA.id, dateFrom: "2026-12-05", dateTo: "2026-12-05", actionFilter: "login_failed", actorFilterKind: "none", hasCursor: false, resultCount: 7 },
    });
    expect(written[1]).toMatchObject({ targetId: "log_x", after: { auditLogId: "log_x", auditVendorId: vendorA.id, auditAction: "login_failed" } });
    const lookedAtA = await db.auditLog.findMany({ where: { targetType: "Vendor", targetId: vendorA.id, action: AUDIT_LOG_SEARCH_AUDIT_ACTION, actorId: viewer.userId } });
    expect(lookedAtA).toHaveLength(1);
  });

  it("never stores an e-mail used as the actor filter (M1)", async () => {
    const db = getDb();
    const viewer = { userId: `d5-admin-email-${runId}` };
    const email = `d5-finance-${runId}@example.test`;
    const filters = filtersFor({ vendor: vendorA.id, from: "2026-12-05", to: "2026-12-05", actor: email });
    const result = await searchAuditLogs(db, filters);
    await recordAuditLogSearch(viewer, filters, result.rows.length);
    const written = await db.auditLog.findMany({ where: { actorId: viewer.userId } });
    expect(written).toHaveLength(1);
    expect(written[0]?.after).toMatchObject({ actorFilterKind: "masked", actorFilterMasked: "d***", actorFilterLength: email.length });
    const stored = JSON.stringify(written);
    expect(stored).not.toContain(email);
    expect(stored).not.toContain(`d5-finance-${runId}`);
    expect(stored).not.toContain("@example.test");
  });

  it("stores a plain user id used as the actor filter as typed", async () => {
    const db = getDb();
    const viewer = { userId: `d5-admin-id-${runId}` };
    await recordAuditLogSearch(viewer, filtersFor({ vendor: "platform", from: "2026-12-05", to: "2026-12-05", actor: actorTag }), 0);
    const [written] = await db.auditLog.findMany({ where: { actorId: viewer.userId } });
    expect(written).toMatchObject({ targetType: "AuditLog", targetId: null, after: { scope: "platform", actorFilterKind: "id", actorFilterId: actorTag } });
  });
});

describe("actor filters in unusual phone spellings (A9-04, PostgreSQL)", () => {
  it.each([["a", "0912.345.678"], ["b", "0912 345 678"], ["c", "+886-912-345-678"]])("never stores case %s (%s) as typed", async (tag, phone) => {
    const db = getDb();
    const viewer = { userId: `d5-admin-phone-${tag}-${runId}` };
    const filters = filtersFor({ vendor: vendorA.id, from: "2026-12-05", to: "2026-12-05", actor: phone });
    await recordAuditLogSearch(viewer, filters, 0);
    const written = await db.auditLog.findMany({ where: { actorId: viewer.userId } });
    expect(written).toHaveLength(1);
    expect(written[0]?.after).toMatchObject({ actorFilterKind: "masked", actorFilterLength: phone.length });
    // Check only the columns the page fills from its own input. The row id and
    // vendor id are random cuids, and createdAt is the write time (13:34:5x or
    // ".912" ms would match "345"/"912" by chance), so none of them are scanned.
    const stored = withoutGeneratedIds(
      JSON.stringify(written.map((row) => ({ actorId: row.actorId, actorLabel: row.actorLabel, action: row.action, targetType: row.targetType, targetId: row.targetId, before: row.before, after: row.after }))),
      [vendorA.id],
    );
    expect(stored).not.toContain(phone);
    expect(stored).not.toContain("345");
    expect(stored).not.toContain("912");
  });

  it("keeps a uuid actor filter as typed", async () => {
    const db = getDb();
    const viewer = { userId: `d5-admin-uuid-${runId}` };
    const actor = "20261209-1234-4567-8901-123456789012";
    await recordAuditLogSearch(viewer, filtersFor({ vendor: "platform", from: "2026-12-05", to: "2026-12-05", actor }), 0);
    const [written] = await db.auditLog.findMany({ where: { actorId: viewer.userId } });
    expect(written?.after).toMatchObject({ actorFilterKind: "id", actorFilterId: actor });
  });
});

describe("vendor picker (A9-04, PostgreSQL)", () => {
  const pickerTag = `d5pick${runId}`;
  const pickerIds: string[] = [];

  beforeAll(async () => {
    const db = getDb();
    // 120 vendors: more than two pages, so the old take-500-and-cut list
    // pattern would be visible as a missing tail at a smaller scale.
    await db.vendor.createMany({
      data: Array.from({ length: 120 }, (_, index) => {
        const n = String(index).padStart(3, "0");
        return { name: `${pickerTag} Shop ${n}`, slug: `${pickerTag}-shop-${n}`, email: `${pickerTag}-${n}@example.test` };
      }),
    });
    const created = await db.vendor.findMany({ where: { slug: { startsWith: `${pickerTag}-shop-` } }, select: { id: true } });
    pickerIds.push(...created.map((vendor) => vendor.id));
    vendorIds.push(...pickerIds);
  });

  it("lists every matching vendor across pages without duplicates or gaps", async () => {
    const db = getDb();
    const seen: string[] = [];
    for (let page = 1; page <= 3; page += 1) {
      const result = await listAuditLogVendorOptions(db, { query: pickerTag, page });
      expect(result.hasPrev).toBe(page > 1);
      expect(result.hasNext).toBe(page < 3);
      expect(result.vendors.length).toBeLessThanOrEqual(AUDIT_LOG_VENDOR_PAGE_SIZE);
      seen.push(...result.vendors.map((vendor) => vendor.id));
    }
    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
    expect([...seen].sort()).toEqual([...pickerIds].sort());
  });

  it("searches by name, slug fragment and exact id, case-insensitively", async () => {
    const db = getDb();
    const byName = await listAuditLogVendorOptions(db, { query: `${pickerTag.toUpperCase()} SHOP 007`, page: 1 });
    expect(byName.vendors.map((vendor) => vendor.name)).toEqual([`${pickerTag} Shop 007`]);
    const bySlug = await listAuditLogVendorOptions(db, { query: `${pickerTag}-shop-119`, page: 1 });
    expect(bySlug.vendors.map((vendor) => vendor.name)).toEqual([`${pickerTag} Shop 119`]);
    const someId = pickerIds[0] as string;
    const byId = await listAuditLogVendorOptions(db, { query: someId, page: 1 });
    expect(byId.vendors.map((vendor) => vendor.id)).toEqual([someId]);
    const none = await listAuditLogVendorOptions(db, { query: `${pickerTag}-no-such`, page: 1 });
    expect(none).toMatchObject({ vendors: [], hasNext: false, hasPrev: false });
  });

  it("does not return e-mail matches or other vendors' private fields", async () => {
    const db = getDb();
    const byEmail = await listAuditLogVendorOptions(db, { query: `${pickerTag}-007@example.test`, page: 1 });
    expect(byEmail.vendors).toEqual([]);
    const [first] = (await listAuditLogVendorOptions(db, { query: pickerTag, page: 1 })).vendors;
    expect(Object.keys(first ?? {}).sort()).toEqual(["id", "name"]);
  });

  it("looks up the chosen vendor's name and rejects a malformed id", async () => {
    const db = getDb();
    expect(await getAuditLogVendorName(db, vendorA.id)).toBe(`D5 a ${runId}`);
    expect(await getAuditLogVendorName(db, "no-such-vendor")).toBeNull();
    expect(await getAuditLogVendorName(db, "bad id!")).toBeNull();
  });
});

describe("query plan", () => {
  it("reads the [vendorId, createdAt, id] index in page order for the main vendor query (A8-05)", async () => {
    const db = getDb();
    // Make the planner's choice representative rather than a seq scan on a tiny table.
    await db.$executeRawUnsafe('ANALYZE "AuditLog"');
    // SET LOCAL inside one transaction so the setting and the EXPLAIN share a connection.
    const plan = await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
      // A test-sized table makes a bitmap scan plus sort the cheapest plan; with
      // those discouraged the planner shows whether an index can return the page
      // in order. Large-table plans are in the A8-05 PR description.
      await tx.$executeRawUnsafe("SET LOCAL enable_bitmapscan = off");
      await tx.$executeRawUnsafe("SET LOCAL enable_sort = off");
      await tx.$executeRawUnsafe("SET LOCAL enable_incremental_sort = off");
      return tx.$queryRawUnsafe<Array<{ "QUERY PLAN": string }>>(
        // Same shape as a later page: scope, range, the index-usable `<=` bound
        // and the (createdAt, id) cursor bound.
        `EXPLAIN SELECT "id" FROM "AuditLog" WHERE "vendorId" = $1 AND "createdAt" >= $2 AND "createdAt" < $3
           AND "createdAt" <= $4 AND ("createdAt" < $4 OR ("createdAt" = $4 AND "id" < $5))
         ORDER BY "createdAt" DESC, "id" DESC LIMIT 51`,
        vendorA.id,
        new Date("2026-11-30T16:00:00.000Z"),
        new Date("2026-12-06T16:00:00.000Z"),
        BASE,
        "log_zzz",
      );
    });
    const text = plan.map((line) => line["QUERY PLAN"]).join(" | ");
    expect(text).toContain("Backward using \"AuditLog_vendorId_createdAt_id_idx\"");
    // The index returns rows in (createdAt, id) order, so no sort step.
    expect(text).not.toMatch(/Sort/u);
  });

  it("serves vendor reads from [vendorId, createdAt, id] once the prefix index is dropped (A13-03)", async () => {
    const db = getDb();
    // 20261212130100 dropped ("vendorId", "createdAt"); nothing else on AuditLog may lead with vendorId.
    // The EXPLAIN checks below are near-certain on a tiny table with seq scans off: documentation,
    // not evidence about plans on real data (review NIT-1). The index list is the real check.
    const indexes = await db.$queryRaw<Array<{ indexname: string; indexdef: string }>>`
      SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'AuditLog' ORDER BY indexname`;
    expect(indexes.map((index) => index.indexname)).not.toContain("AuditLog_vendorId_createdAt_idx");
    expect(indexes.filter((index) => /\("vendorId"/u.test(index.indexdef)).map((index) => index.indexname))
      .toEqual(["AuditLog_vendorId_createdAt_id_idx"]);

    await db.$executeRawUnsafe('ANALYZE "AuditLog"');
    const explain = (sql: string, ...values: unknown[]) => db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
      const rows = await tx.$queryRawUnsafe<Array<{ "QUERY PLAN": string }>>(`EXPLAIN ${sql}`, ...values);
      return rows.map((row) => row["QUERY PLAN"]).join(" | ");
    });
    // A vendor's newest entries (the shape the old index served) ...
    expect(await explain(
      `SELECT "id" FROM "AuditLog" WHERE "vendorId" = $1 AND "createdAt" >= $2 ORDER BY "createdAt" DESC LIMIT 10`,
      vendorA.id,
      new Date("2026-11-30T16:00:00.000Z"),
    )).toContain("AuditLog_vendorId_createdAt_id_idx");
    // ... platform-level rows (vendorId IS NULL) ...
    expect(await explain(
      `SELECT "id" FROM "AuditLog" WHERE "vendorId" IS NULL AND "createdAt" >= $1 AND "createdAt" < $2`,
      new Date("2026-11-30T16:00:00.000Z"),
      new Date("2026-12-06T16:00:00.000Z"),
    )).toContain("AuditLog_vendorId_createdAt_id_idx");
    // ... and the lookup behind the vendor foreign key's ON DELETE SET NULL.
    expect(await explain(`SELECT 1 FROM "AuditLog" WHERE "vendorId" = $1`, vendorA.id))
      .toContain("AuditLog_vendorId_createdAt_id_idx");
  });
});
