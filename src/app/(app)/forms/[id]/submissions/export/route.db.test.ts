import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// WO-D1: the registrant CSV export against PostgreSQL with two tenants.
const runtime = vi.hoisted(() => ({
  vendorId: "",
  userId: "",
  role: "owner",
  mfaVerifiedAt: null as Date | null,
  // A14-06: small batches and limits so a few rows cross several batches.
  batchSize: null as number | null,
  maxRows: null as number | null,
}));
vi.mock("@/lib/personal-data-export", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/personal-data-export")>();
  return {
    ...actual,
    get PERSONAL_DATA_EXPORT_BATCH_SIZE() { return runtime.batchSize ?? actual.PERSONAL_DATA_EXPORT_BATCH_SIZE; },
    get PERSONAL_DATA_EXPORT_MAX_ROWS() { return runtime.maxRows ?? actual.PERSONAL_DATA_EXPORT_MAX_ROWS; },
  };
});
vi.mock("@/lib/auth", () => ({
  requireVendorManagerContext: async () => ({
    auth: {
      user: { id: runtime.userId, mfaFactor: { id: "synthetic-factor" } },
      session: { mfaVerifiedAt: runtime.mfaVerifiedAt },
      member: { id: "synthetic-member", role: runtime.role },
    },
    vendor: { id: runtime.vendorId },
  }),
}));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));

import { resetInMemoryRateLimitForTests } from "@/lib/rate-limit";
import { GET } from "./route";

const SYNTHETIC_CSRF_SECRET = "synthetic-db-test-secret-longer-than-32-bytes";
vi.stubEnv("CSRF_SECRET", SYNTHETIC_CSRF_SECRET);

const db = new PrismaClient();
const vendors: string[] = [];
const users: string[] = [];

async function tenant(label: string) {
  const id = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `${label} ${id.slice(0, 6)}`, slug: id, email: `${id}@example.test` } });
  vendors.push(vendor.id);
  const form = await db.registrationForm.create({
    data: { vendorId: vendor.id, name: `${label} form`, slug: randomUUID(), headline: "Register", fields: [{ key: "name", label: "姓名", type: "text", required: true }] },
  });
  const live = await db.live.create({ data: { vendorId: vendor.id, formId: form.id, title: `${label} 直播`, slug: randomUUID(), scheduledAt: new Date("2026-12-10T12:00:00.000Z") } });
  return { vendorId: vendor.id, formId: form.id, liveId: live.id };
}

function request(formId: string, query = "", headers: Record<string, string> = {}) {
  return GET(new Request(`https://app.example.test/forms/${formId}/submissions/export${query}`, { headers }), { params: Promise.resolve({ id: formId }) });
}

async function auditRows() {
  return db.auditLog.findMany({ where: { actorId: runtime.userId }, orderBy: { createdAt: "asc" } });
}

let a: Awaited<ReturnType<typeof tenant>>;
let b: Awaited<ReturnType<typeof tenant>>;

beforeEach(async () => {
  vi.stubEnv("CSRF_SECRET", SYNTHETIC_CSRF_SECRET);
  resetInMemoryRateLimitForTests();
  a = await tenant("甲方");
  b = await tenant("乙方");
  runtime.vendorId = a.vendorId;
  runtime.userId = `synthetic-user-${randomUUID()}`;
  users.push(runtime.userId);
  runtime.role = "owner";
  runtime.mfaVerifiedAt = new Date();
  runtime.batchSize = null;
  runtime.maxRows = null;
  await db.formSubmission.createMany({
    data: [
      { formId: a.formId, liveId: a.liveId, name: "=HYPERLINK(\"https://attacker.example\")", email: "formula@example.test", phone: "+886912345678", source: "live", verificationStatus: "VERIFIED", createdAt: new Date("2026-12-01T02:00:00.000Z") },
      { formId: a.formId, name: "甲方學員", email: "member-a@example.test", phone: "0912345678", verificationStatus: "UNVERIFIED", createdAt: new Date("2026-12-03T02:00:00.000Z") },
      { formId: b.formId, liveId: b.liveId, name: "乙方學員", email: "secret-b@example.test", phone: "0987654321", verificationStatus: "VERIFIED", createdAt: new Date("2026-12-02T02:00:00.000Z") },
    ],
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await db.auditLog.deleteMany({ where: { actorId: { in: users.splice(0) } } });
  await db.vendor.deleteMany({ where: { id: { in: vendors.splice(0) } } });
});
afterAll(async () => db.$disconnect());

describe("GET /forms/[id]/submissions/export", () => {
  it("streams this form's registrants with unmasked contacts, private headers and formula protection", async () => {
    const response = await request(a.formId);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-disposition")).toBe(`attachment; filename="registrations-${a.formId}.csv"`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const lines = new TextDecoder().decode(bytes).trimEnd().split("\r\n");
    expect(lines).toEqual([
      '"報名時間（台灣時間）","姓名","Email","電話","Email 驗證狀態","來源","直播名稱"',
      '"2026-12-03 10:00:00","甲方學員","member-a@example.test","0912345678","未驗證","form",""',
      `"2026-12-01 10:00:00","'=HYPERLINK(""https://attacker.example"")","formula@example.test","'+886912345678","已驗證","live","甲方 直播"`,
    ]);
  });

  it("writes one audit row with the count and filters and no personal data", async () => {
    await (await request(a.formId, `?verification=VERIFIED&liveId=${a.liveId}&from=2026-12-01&to=2026-12-01`)).text();
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      vendorId: a.vendorId,
      actorLabel: "owner",
      action: "download_registrations_csv",
      targetType: "RegistrationForm",
      targetId: a.formId,
      after: { rowCount: 1, filters: { verification: "VERIFIED", source: null, liveId: a.liveId, from: "2026-12-01", to: "2026-12-01" } },
    });
    const serialized = JSON.stringify(rows);
    for (const secret of ["formula@example.test", "member-a@example.test", "HYPERLINK", "0912345678", "甲方學員"]) expect(serialized).not.toContain(secret);
  });

  it("applies the verification, live and Taiwan-date filters", async () => {
    const verified = await (await request(a.formId, "?verification=VERIFIED")).text();
    expect(verified).toContain("formula@example.test");
    expect(verified).not.toContain("member-a@example.test");
    const onlyLive = await (await request(a.formId, `?liveId=${a.liveId}`)).text();
    expect(onlyLive).not.toContain("member-a@example.test");
    // 2026-12-03 02:00Z is 10:00 on 3 December in Taiwan.
    const dated = await (await request(a.formId, "?from=2026-12-03&to=2026-12-03")).text();
    expect(dated).toContain("member-a@example.test");
    expect(dated).not.toContain("formula@example.test");
  });

  it("returns 404, not an empty file, for another vendor's form or live, and audits nothing", async () => {
    const foreignForm = await request(b.formId);
    expect(foreignForm.status).toBe(404);
    expect(foreignForm.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(await foreignForm.text()).not.toContain("secret-b@example.test");
    const foreignLive = await request(a.formId, `?liveId=${b.liveId}`);
    expect(foreignLive.status).toBe(404);
    expect(await auditRows()).toHaveLength(0);
  });

  it("never mixes in the other tenant's registrants", async () => {
    const csv = await (await request(a.formId)).text();
    expect(csv).not.toContain("secret-b@example.test");
    expect(csv).not.toContain("乙方");
  });

  it("redirects to MFA verification and reads nothing when the last verification is older than 15 minutes", async () => {
    runtime.mfaVerifiedAt = new Date(Date.now() - 16 * 60_000);
    await expect(request(a.formId)).rejects.toThrow(`redirect:/mfa/verify?reason=step_up&next=%2Fforms%2F${a.formId}%2Fsubmissions`);
    expect(await auditRows()).toHaveLength(0);
  });

  it("streams more than 10,000 registrants instead of refusing (A14-06)", async () => {
    await db.formSubmission.createMany({
      data: Array.from({ length: 10_000 }, (_, index) => ({ formId: a.formId, name: `批量 ${index}`, email: `bulk-${index}@example.test`, createdAt: new Date(Date.UTC(2026, 10, 1) + index * 1000) })),
    });
    const response = await request(a.formId);
    expect(response.status).toBe(200);
    const lines = (await response.text()).trimEnd().split("\r\n");
    expect(lines).toHaveLength(1 + 10_002);
    expect(new Set(lines).size).toBe(lines.length);
    expect((await auditRows())[0]?.after).toMatchObject({ rowCount: 10_002 });
  }, 120_000);

  it("pages across several small batches without skipping, repeating or leaking another vendor's registrants (A14-06)", async () => {
    runtime.batchSize = 3;
    // Eight registrations on A's form, four at one instant across a batch
    // boundary, with B's registrations at the very same instants.
    const tie = new Date("2026-11-20T04:00:00.000Z");
    const instants = [new Date("2026-12-02T02:00:00.000Z"), tie, tie, tie, tie, new Date("2026-11-01T02:00:00.000Z")];
    await db.formSubmission.createMany({
      data: instants.flatMap((createdAt, index) => [
        { formId: a.formId, name: `批次 ${index}`, email: `batch-${index}@example.test`, createdAt },
        { formId: b.formId, name: "乙方學員", email: `secret-b-${index}@example.test`, createdAt },
      ]),
    });
    const csv = await (await request(a.formId)).text();
    expect(csv).not.toMatch(/secret-b|乙方/u);
    const emails = csv.trimEnd().split("\r\n").slice(1).map((line) => line.split(",")[2]!.replaceAll('"', ""));
    const tied = await db.formSubmission.findMany({ where: { formId: a.formId, createdAt: tie }, orderBy: { id: "desc" }, select: { email: true } });
    expect(tied).toHaveLength(4);
    expect(emails).toEqual([
      "member-a@example.test",
      "batch-0@example.test",
      "formula@example.test",
      ...tied.map((row) => row.email),
      "batch-5@example.test",
    ]);
    const audits = await auditRows();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.after).toMatchObject({ rowCount: 8 });
  });

  it("refuses with 413 above the fixed limit before writing an audit row, and streams a file of exactly the limit", async () => {
    runtime.batchSize = 2;
    runtime.maxRows = 1;
    const refused = await request(a.formId);
    expect(refused.status).toBe(413);
    expect(refused.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await refused.text()).toContain("超過 1 筆");
    expect(await auditRows()).toHaveLength(0);

    const exact = await request(a.formId, "?verification=VERIFIED");
    expect(exact.status).toBe(200);
    expect((await exact.text()).trimEnd().split("\r\n")).toHaveLength(1 + 1);
    expect((await auditRows())[0]?.after).toMatchObject({ rowCount: 1 });
  });

  it("rejects a bad date with 400 before reading registrants", async () => {
    const response = await request(a.formId, "?from=2026-02-31");
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("日期格式不正確");
    expect(await auditRows()).toHaveLength(0);
  });

  it("refuses a cross-site request with 403, reads nothing and writes no audit row (review m1)", async () => {
    const crossSite: Record<string, string>[] = [{ "sec-fetch-site": "cross-site" }, { origin: "https://attacker.example" }, { referer: "https://attacker.example/x" }];
    for (const headers of crossSite) {
      const response = await request(a.formId, "", headers);
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("member-a@example.test");
    }
    expect(await auditRows()).toHaveLength(0);
    const sameOrigin = await request(a.formId, "", { "sec-fetch-site": "same-origin", referer: `https://app.example.test/forms/${a.formId}/submissions` });
    expect(sameOrigin.status).toBe(200);
    expect(await sameOrigin.text()).toContain("member-a@example.test");
    expect(await auditRows()).toHaveLength(1);
  });

  it("exports every row once when many rows share one timestamp across batches", async () => {
    const sameInstant = new Date("2026-11-20T04:00:00.000Z");
    await db.formSubmission.createMany({
      data: Array.from({ length: 1_203 }, (_, index) => ({ formId: a.formId, name: `同時 ${index}`, email: `tie-${index}@example.test`, createdAt: sameInstant })),
    });
    const csv = await (await request(a.formId)).text();
    const tied = csv.trimEnd().split("\r\n").filter((line) => line.startsWith('"2026-11-20 12:00:00"'));
    expect(tied).toHaveLength(1_203);
    expect(new Set(tied).size).toBe(1_203);
    for (const index of [0, 499, 500, 999, 1_000, 1_202]) expect(csv).toContain(`tie-${index}@example.test`);
    expect((await auditRows())[0]?.after).toMatchObject({ rowCount: 1_205 });
  }, 60_000);

  it("limits each account to five exports a minute", async () => {
    // Each download is read to the end, so the per-vendor stream slots (A15-03) are free again.
    for (let index = 0; index < 5; index += 1) {
      const response = await request(a.formId);
      expect(response.status).toBe(200);
      await response.text();
    }
    const limited = await request(a.formId);
    expect(limited.status).toBe(429);
    expect(await limited.text()).toContain("匯出太頻繁");
  });
});
