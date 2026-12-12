import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ writeAuditLog: vi.fn() }));
vi.mock("@/lib/audit", () => ({ writeAuditLog: mocks.writeAuditLog }));

import {
  AUDIT_LOG_DETAIL_AUDIT_ACTION,
  AUDIT_LOG_PAGE_SIZE,
  AUDIT_LOG_SEARCH_AUDIT_ACTION,
  auditLogActorFilterSummary,
  auditLogReturnPath,
  auditLogSearchHref,
  decodeAuditLogCursor,
  encodeAuditLogCursor,
  getAuditLogDetail,
  parseAuditLogSearchParams,
  recordAuditLogDetailView,
  recordAuditLogSearch,
  searchAuditLogs,
  type AuditLogFilters,
} from "@/lib/audit-log-search";

// 2026-12-06 09:00 Taipei.
const NOW = new Date("2026-12-06T01:00:00.000Z");

function filters(overrides: Partial<AuditLogFilters> = {}): AuditLogFilters {
  return {
    vendor: { kind: "vendor", vendorId: "vendor_a" },
    from: "2026-11-30",
    to: "2026-12-06",
    action: null,
    actor: null,
    cursor: null,
    detailId: null,
    ...overrides,
  };
}

type QueryArgs = {
  where: { AND: Array<Record<string, unknown>> };
  orderBy?: unknown;
  take?: number;
  select: Record<string, unknown>;
};

function fakeDb(records: unknown[] = []) {
  const findMany = vi.fn<(args: QueryArgs) => Promise<unknown[]>>().mockResolvedValue(records);
  const findFirst = vi.fn<(args: QueryArgs) => Promise<unknown>>().mockResolvedValue(records[0] ?? null);
  return { db: { auditLog: { findMany, findFirst } } as never, findMany, findFirst };
}

function firstCall(fn: { mock: { calls: Array<[QueryArgs]> } }): QueryArgs {
  const call = fn.mock.calls[0];
  if (!call) throw new Error("expected a query");
  return call[0];
}

function record(index: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `log_${String(index).padStart(3, "0")}`,
    createdAt: new Date(Date.UTC(2026, 11, 5, 0, 0, 0) - index * 1000),
    vendorId: "vendor_a",
    actorId: "user_1",
    actorLabel: "owner",
    action: "login_success",
    targetType: "User",
    targetId: "user_1",
    ipAddress: "203.0.113.45",
    vendor: { name: "Synthetic Vendor A" },
    ...overrides,
  };
}

beforeEach(() => {
  mocks.writeAuditLog.mockReset().mockResolvedValue(undefined);
});

describe("parseAuditLogSearchParams", () => {
  it("defaults to the last 7 Taipei days and requires a vendor scope", () => {
    const { filters: parsed, errors } = parseAuditLogSearchParams({}, NOW);
    expect(parsed.from).toBe("2026-11-30");
    expect(parsed.to).toBe("2026-12-06");
    expect(parsed.vendor).toBeNull();
    expect(errors).toEqual(["vendor_required"]);
  });

  it("uses the Taipei calendar day, not UTC", () => {
    // 2026-12-05 17:00 UTC is already 2026-12-06 01:00 in Taipei.
    const { filters: parsed } = parseAuditLogSearchParams({ vendor: "platform" }, new Date("2026-12-05T17:00:00.000Z"));
    expect(parsed.to).toBe("2026-12-06");
  });

  it("accepts one vendor or the platform scope", () => {
    expect(parseAuditLogSearchParams({ vendor: "vendor_a" }, NOW)).toMatchObject({ errors: [], filters: { vendor: { kind: "vendor", vendorId: "vendor_a" } } });
    expect(parseAuditLogSearchParams({ vendor: "platform" }, NOW)).toMatchObject({ errors: [], filters: { vendor: { kind: "platform" } } });
    expect(parseAuditLogSearchParams({ vendor: "../x" }, NOW).errors).toEqual(["invalid_vendor"]);
    expect(parseAuditLogSearchParams({ vendor: ["vendor_b", "vendor_c"] }, NOW).filters.vendor).toEqual({ kind: "vendor", vendorId: "vendor_b" });
  });

  it("derives the missing end of the range", () => {
    expect(parseAuditLogSearchParams({ vendor: "v", to: "2026-10-10" }, NOW).filters).toMatchObject({ from: "2026-10-04", to: "2026-10-10" });
    expect(parseAuditLogSearchParams({ vendor: "v", from: "2026-12-01" }, NOW).filters).toMatchObject({ from: "2026-12-01", to: "2026-12-06" });
  });

  it("accepts exactly 90 days and rejects 91, reversed and malformed ranges", () => {
    expect(parseAuditLogSearchParams({ vendor: "v", from: "2026-09-08", to: "2026-12-06" }, NOW).errors).toEqual([]);
    expect(parseAuditLogSearchParams({ vendor: "v", from: "2026-09-07", to: "2026-12-06" }, NOW).errors).toEqual(["range_too_long"]);
    expect(parseAuditLogSearchParams({ vendor: "v", from: "2026-12-06", to: "2026-12-05" }, NOW).errors).toEqual(["invalid_range"]);
    expect(parseAuditLogSearchParams({ vendor: "v", from: "2026-12-06", to: "2026-12-06" }, NOW).errors).toEqual([]);
    expect(parseAuditLogSearchParams({ vendor: "v", from: "2026-02-31" }, NOW).errors).toContain("invalid_date");
    expect(parseAuditLogSearchParams({ vendor: "v", to: "yesterday" }, NOW).errors).toContain("invalid_date");
    // A far-back "from" with no "to" runs through today and is too long.
    expect(parseAuditLogSearchParams({ vendor: "v", from: "2025-01-01" }, NOW).errors).toEqual(["range_too_long"]);
  });

  it("validates the action and actor filters instead of silently dropping them", () => {
    expect(parseAuditLogSearchParams({ vendor: "v", action: "login_failed" }, NOW).filters.action).toBe("login_failed");
    expect(parseAuditLogSearchParams({ vendor: "v", action: "drop table;" }, NOW).errors).toEqual(["invalid_action"]);
    expect(parseAuditLogSearchParams({ vendor: "v", actor: " user_1 " }, NOW).filters.actor).toBe("user_1");
    expect(parseAuditLogSearchParams({ vendor: "v", actor: "x".repeat(201) }, NOW).errors).toEqual(["invalid_actor"]);
    expect(parseAuditLogSearchParams({ vendor: "v", actor: "a\nb" }, NOW).errors).toEqual(["invalid_actor"]);
  });

  it("keeps a valid detail id and cursor and ignores malformed ones", () => {
    const cursor = { createdAt: new Date("2026-12-05T01:02:03.456Z"), id: "log_1" };
    const parsed = parseAuditLogSearchParams({ vendor: "v", detail: "log_9", cursor: encodeAuditLogCursor(cursor) }, NOW).filters;
    expect(parsed.detailId).toBe("log_9");
    expect(parsed.cursor).toEqual(cursor);
    const bad = parseAuditLogSearchParams({ vendor: "v", detail: "../x", cursor: "%%%" }, NOW).filters;
    expect(bad.detailId).toBeNull();
    expect(bad.cursor).toBeNull();
  });
});

describe("audit log cursor", () => {
  it("round-trips and rejects tampered tokens", () => {
    const cursor = { createdAt: new Date("2026-12-05T01:02:03.456Z"), id: "ckabc_123" };
    expect(decodeAuditLogCursor(encodeAuditLogCursor(cursor))).toEqual(cursor);
    expect(decodeAuditLogCursor(Buffer.from("2026-12-05T01:02:03.456Z|bad id").toString("base64url"))).toBeNull();
    expect(decodeAuditLogCursor(Buffer.from("not-a-date|log_1").toString("base64url"))).toBeNull();
    expect(decodeAuditLogCursor(Buffer.from("2026-13-05T01:02:03.456Z|log_1").toString("base64url"))).toBeNull();
    expect(decodeAuditLogCursor(Buffer.from("2026-12-05T01:02:03.456Z|log_1|extra").toString("base64url"))).toBeNull();
    expect(decodeAuditLogCursor(undefined)).toBeNull();
    expect(decodeAuditLogCursor("a".repeat(201))).toBeNull();
  });
});

describe("auditLogSearchHref", () => {
  it("keeps the filters and adds cursor or detail", () => {
    const href = auditLogSearchHref(filters({ action: "login_failed", actor: "user_1" }), { cursor: { createdAt: new Date("2026-12-05T00:00:00.000Z"), id: "log_1" }, detailId: "log_2" });
    const url = new URL(href, "https://example.test");
    expect(url.pathname).toBe("/admin/audit-logs");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ vendor: "vendor_a", from: "2026-11-30", to: "2026-12-06", action: "login_failed", actor: "user_1", detail: "log_2" });
    expect(decodeAuditLogCursor(url.searchParams.get("cursor")!)).toEqual({ createdAt: new Date("2026-12-05T00:00:00.000Z"), id: "log_1" });
    expect(auditLogSearchHref(filters({ vendor: { kind: "platform" } }))).toContain("vendor=platform");
  });
});

describe("searchAuditLogs", () => {
  it("bounds every query by vendor scope and the Taipei day range, newest first", async () => {
    const { db, findMany } = fakeDb([record(1)]);
    await searchAuditLogs(db, filters({ action: "login_success", actor: "user_1" }));
    const args = firstCall(findMany);
    expect(args.where.AND[0]).toEqual({
      vendorId: "vendor_a",
      createdAt: { gte: new Date("2026-11-29T16:00:00.000Z"), lt: new Date("2026-12-06T16:00:00.000Z") },
    });
    expect(args.where.AND).toContainEqual({ action: "login_success" });
    expect(args.where.AND).toContainEqual({ OR: [{ actorId: "user_1" }, { actorLabel: "user_1" }] });
    expect(args.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
    expect(args.take).toBe(AUDIT_LOG_PAGE_SIZE + 1);
    // The list never selects before/after or the user agent.
    expect(args.select).not.toHaveProperty("before");
    expect(args.select).not.toHaveProperty("after");
    expect(args.select).not.toHaveProperty("userAgent");
  });

  it("scopes platform-level rows to vendorId IS NULL", async () => {
    const { db, findMany } = fakeDb([]);
    await searchAuditLogs(db, filters({ vendor: { kind: "platform" } }));
    expect(firstCall(findMany).where.AND[0]?.vendorId).toBeNull();
  });

  it("returns masked rows and a next cursor only when there is another page", async () => {
    const many = Array.from({ length: AUDIT_LOG_PAGE_SIZE + 1 }, (_, index) => record(index));
    const { db } = fakeDb(many);
    const result = await searchAuditLogs(db, filters());
    expect(result.rows).toHaveLength(AUDIT_LOG_PAGE_SIZE);
    expect(result.rows[0]).toMatchObject({ maskedIp: "203.0.113.*", actorDisplay: "商家負責人", actionLabel: "登入成功", vendorName: "Synthetic Vendor A" });
    expect(result.rows[0]).not.toHaveProperty("ipAddress");
    expect(result.nextCursor).toEqual({ id: many[AUDIT_LOG_PAGE_SIZE - 1].id, createdAt: many[AUDIT_LOG_PAGE_SIZE - 1].createdAt });

    const { db: lastPageDb } = fakeDb(many.slice(0, 3));
    expect((await searchAuditLogs(lastPageDb, filters())).nextCursor).toBeNull();
  });

  it("applies the cursor as a strict (createdAt, id) bound", async () => {
    const cursor = { createdAt: new Date("2026-12-05T00:00:00.000Z"), id: "log_5" };
    const { db, findMany } = fakeDb([]);
    await searchAuditLogs(db, filters({ cursor }));
    expect(firstCall(findMany).where.AND).toContainEqual({
      OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: "log_5" } }],
    });
    // A8-05: an index-usable upper bound that starts the scan at the cursor.
    expect(firstCall(findMany).where.AND).toContainEqual({ createdAt: { lte: cursor.createdAt } });
  });

  it("masks e-mail addresses in actor labels and target ids and shows unknown actions raw", async () => {
    const { db } = fakeDb([record(1, { actorLabel: "finance@example.test", targetId: "buyer@example.test", action: "some_future_action" })]);
    const [row] = (await searchAuditLogs(db, filters())).rows;
    expect(row.actorDisplay).toBe("[已遮蔽 Email]");
    expect(row.targetId).toBe("[已遮蔽 Email]");
    expect(row.actionLabel).toBe("some_future_action");
  });

  it("hides what was typed into the login form on Auth rows and scrubs free-text ids (m1)", async () => {
    const { db } = fakeDb([
      record(1, { targetType: "Auth", targetId: "hunter2-all-lowercase" }),
      record(2, { targetType: "User", targetId: "call 02-2345-6789", actorLabel: "Xk9#mQ2!vL7pRt" }),
    ]);
    const [auth, user] = (await searchAuditLogs(db, filters())).rows;
    expect(auth?.targetId).toBe("[已遮蔽]");
    expect(user?.targetId).toBe("call [已遮蔽號碼]");
    expect(user?.actorDisplay).toBe("[已遮蔽]");
  });

  it("refuses to run without a scope or with an unbounded range", async () => {
    const { db, findMany } = fakeDb([]);
    await expect(searchAuditLogs(db, filters({ vendor: null }))).rejects.toThrow("vendor scope");
    await expect(searchAuditLogs(db, filters({ from: "2026-01-01", to: "2026-12-06" }))).rejects.toThrow("1 to 90 days");
    await expect(searchAuditLogs(db, filters({ from: "2026-12-07", to: "2026-12-06" }))).rejects.toThrow("1 to 90 days");
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe("getAuditLogDetail", () => {
  it("binds the id to the same scope and range and redacts before/after", async () => {
    const { db, findFirst } = fakeDb([record(1, { before: { status: "active", email: "o@example.test" }, after: { status: "suspended", token: "t" } })]);
    const detail = await getAuditLogDetail(db, filters(), "log_001");
    expect(firstCall(findFirst).where.AND).toEqual([
      { vendorId: "vendor_a", createdAt: { gte: new Date("2026-11-29T16:00:00.000Z"), lt: new Date("2026-12-06T16:00:00.000Z") } },
      { id: "log_001" },
    ]);
    expect(detail).toMatchObject({ ipAddress: "203.0.113.45", maskedIp: "203.0.113.*", before: { status: "active", email: "[已遮蔽]" }, after: { status: "suspended", token: "[已遮蔽]" } });
  });

  it("returns null for a malformed id without reading", async () => {
    const { db, findFirst } = fakeDb([]);
    expect(await getAuditLogDetail(db, filters(), "../x")).toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
  });
});

describe("audit of the audit search", () => {
  it("records who searched and with which filters", async () => {
    await recordAuditLogSearch({ userId: "admin_1" }, filters({ action: "login_failed", cursor: { createdAt: NOW, id: "log_1" } }), 12);
    expect(mocks.writeAuditLog).toHaveBeenCalledWith({
      vendorId: null,
      actorId: "admin_1",
      actorLabel: "platform_admin",
      action: AUDIT_LOG_SEARCH_AUDIT_ACTION,
      targetType: "Vendor",
      targetId: "vendor_a",
      after: { scope: "vendor", vendorId: "vendor_a", dateFrom: "2026-11-30", dateTo: "2026-12-06", actionFilter: "login_failed", actorFilterKind: "none", hasCursor: true, resultCount: 12 },
    });
  });

  it("targets nothing for a platform-level search (m5)", async () => {
    await recordAuditLogSearch({ userId: "admin_1" }, filters({ vendor: { kind: "platform" } }), 0);
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({ targetType: "AuditLog", targetId: null }));
  });

  it("never stores a non-identifier actor filter as typed (M1)", async () => {
    await recordAuditLogSearch({ userId: "admin_1" }, filters({ actor: "finance@example.test" }), 1);
    const written = JSON.stringify(mocks.writeAuditLog.mock.calls[0]);
    expect(written).not.toContain("finance@example.test");
    expect(written).not.toContain("example.test");
    expect(mocks.writeAuditLog.mock.calls[0]?.[0].after).toMatchObject({ actorFilterKind: "masked", actorFilterMasked: "f***", actorFilterLength: 20 });
  });

  it("records each expanded entry", async () => {
    await recordAuditLogDetailView({ userId: "admin_1" }, { id: "log_7", vendorId: "vendor_a", action: "login_failed" });
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: AUDIT_LOG_DETAIL_AUDIT_ACTION,
      actorId: "admin_1",
      targetType: "AuditLog",
      targetId: "log_7",
      after: { auditLogId: "log_7", auditVendorId: "vendor_a", auditAction: "login_failed" },
    }));
  });
});

describe("auditLogActorFilterSummary", () => {
  it("keeps plain identifiers and masks everything else", () => {
    expect(auditLogActorFilterSummary(null)).toEqual({ actorFilterKind: "none" });
    expect(auditLogActorFilterSummary("ckabc123def456ghi789jkl0")).toEqual({ actorFilterKind: "id", actorFilterId: "ckabc123def456ghi789jkl0" });
    expect(auditLogActorFilterSummary("platform_admin")).toEqual({ actorFilterKind: "id", actorFilterId: "platform_admin" });
    expect(auditLogActorFilterSummary("0912345678")).toEqual({ actorFilterKind: "masked", actorFilterMasked: "0***", actorFilterLength: 10 });
    expect(auditLogActorFilterSummary("王小明")).toEqual({ actorFilterKind: "masked", actorFilterMasked: "王***", actorFilterLength: 3 });
  });

  it.each(["0912.345.678", "0912 345 678", "+886-912-345-678", "02.2345.6789", "owner@example.test"])("never stores %s as typed (A9-04)", (actor) => {
    const summary = auditLogActorFilterSummary(actor);
    expect(summary.actorFilterKind).toBe("masked");
    expect(JSON.stringify(summary)).not.toContain(actor);
  });

  it.each(["550e8400-e29b-41d4-a716-446655440000", "20261209-1234-4567-8901-123456789012", "cmabc0def1ghi2jkl3mno4pqr"])("keeps the system id %s as typed (A9-04)", (actor) => {
    expect(auditLogActorFilterSummary(actor)).toEqual({ actorFilterKind: "id", actorFilterId: actor });
  });

  it.each([
    "０９１２３４５６７８",
    "０９１２-３４５-６７８",
    "＋８８６ ９１２ ３４５ ６７８",
    "0912_345_678",
    "00886912345678",
    "+886.912.345.678",
    "（０２）２３４５－６７８９",
  ])("never stores the unusual phone spelling %s as typed (A13-05)", (actor) => {
    const summary = auditLogActorFilterSummary(actor);
    expect(summary.actorFilterKind).toBe("masked");
    expect(JSON.stringify(summary)).not.toContain(actor);
  });

  it.each(["ckx9120000abcdefghijklmno", "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6", "9fceb02d0ae598e95dc970b74767f19372d61af8"])("keeps the id %s as typed (A13-05)", (actor) => {
    expect(auditLogActorFilterSummary(actor)).toEqual({ actorFilterKind: "id", actorFilterId: actor });
  });

  it("keeps an unusual phone spelling out of the MFA return path", () => {
    const filters = { vendor: { kind: "platform" as const }, from: "2026-12-01", to: "2026-12-07", action: null, actor: "０９１２３４５６７８", cursor: null, detailId: null };
    expect(auditLogReturnPath(filters, true)).not.toContain("actor=");
  });
});

describe("auditLogReturnPath", () => {
  it("returns to the same search without cursor, detail or a non-identifier actor (n1)", () => {
    expect(auditLogReturnPath(filters(), false)).toBe("/admin/audit-logs");
    const kept = new URL(auditLogReturnPath(filters({ action: "login_failed", actor: "user_1", cursor: { createdAt: NOW, id: "log_1" }, detailId: "log_2" }), true), "https://example.test");
    expect(Object.fromEntries(kept.searchParams)).toEqual({ vendor: "vendor_a", from: "2026-11-30", to: "2026-12-06", action: "login_failed", actor: "user_1" });
    const dropped = new URL(auditLogReturnPath(filters({ actor: "owner@example.test" }), true), "https://example.test");
    expect(dropped.searchParams.has("actor")).toBe(false);
  });
});
