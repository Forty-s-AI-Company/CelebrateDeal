import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// WO-D1: the customer CSV export against PostgreSQL with two tenants.
const runtime = vi.hoisted(() => ({
  vendorId: "",
  userId: "",
  mfaVerifiedAt: null as Date | null,
  mfaFactor: { id: "synthetic-factor" } as { id: string } | null,
  projectId: null as string | null,
}));
vi.mock("@/lib/auth", () => ({
  requireVendorManagerContext: async () => ({
    auth: {
      user: { id: runtime.userId, mfaFactor: runtime.mfaFactor },
      session: { mfaVerifiedAt: runtime.mfaVerifiedAt },
      member: { id: "synthetic-member", role: "admin" },
    },
    vendor: { id: runtime.vendorId },
  }),
}));
vi.mock("@/lib/sales-project-scope", () => ({
  getSalesProjectScope: async () => ({ projectId: runtime.projectId, projectName: null, isAggregate: false, isLegacyWorkspace: !runtime.projectId }),
}));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));

import { automationCustomerKeyHash } from "@/lib/customer-key-hash";
import { protectCommerceOrderPii } from "@/lib/commerce-order-pii";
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
  return { vendorId: vendor.id, formId: form.id };
}

async function registration(vendorId: string, formId: string, input: { name: string; email: string; phone?: string; createdAt: string; legacy?: boolean; verified?: boolean }) {
  await db.formSubmission.create({
    data: {
      formId,
      name: input.name,
      email: input.email,
      phone: input.phone ?? null,
      customerKeyHash: input.legacy ? null : automationCustomerKeyHash(vendorId, input.email),
      verificationStatus: input.verified ? "VERIFIED" : "UNVERIFIED",
      createdAt: new Date(input.createdAt),
    },
  });
}

async function order(vendorId: string, email: string, status: "paid" | "refunded" | "pending_payment") {
  const orderId = randomUUID();
  const pii = protectCommerceOrderPii({ buyer: { name: "Synthetic buyer", email }, shipping: null }, { vendorId, orderId });
  await db.commerceOrder.create({ data: {
    id: orderId, vendorId, automationCustomerKeyHash: automationCustomerKeyHash(vendorId, email), orderNumber: orderId,
    checkoutIdempotencyKey: randomUUID(), checkoutIdentityHash: pii.checkoutIdentityHash,
    status, subtotalAmountCents: 1000, totalAmountCents: 1000, paidAmountCents: status === "pending_payment" ? 0 : 1000,
    buyerEncryptedEnvelope: pii.buyerEncrypted, buyerMaskedName: pii.buyerNameMasked, buyerMaskedEmail: pii.buyerEmailMasked,
  } });
}

function request() {
  return GET(new Request("https://app.example.test/customers/export"));
}

async function auditRows() {
  return db.auditLog.findMany({ where: { actorId: runtime.userId } });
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
  runtime.mfaVerifiedAt = new Date();
  runtime.mfaFactor = { id: "synthetic-factor" };
  runtime.projectId = null;
  // The same learner registered twice: the latest registration wins.
  await registration(a.vendorId, a.formId, { name: "舊名字", email: "repeat@example.test", createdAt: "2026-11-01T00:00:00.000Z" });
  await registration(a.vendorId, a.formId, { name: "@重複學員", email: "Repeat@example.test", phone: "0911000111", createdAt: "2026-12-02T00:00:00.000Z", verified: true });
  // A row written before customerKeyHash existed is still one customer.
  await registration(a.vendorId, a.formId, { name: "舊資料學員", email: "legacy@example.test", createdAt: "2026-10-01T00:00:00.000Z", legacy: true });
  await registration(b.vendorId, b.formId, { name: "乙方學員", email: "secret-b@example.test", createdAt: "2026-12-03T00:00:00.000Z" });
  await order(a.vendorId, "repeat@example.test", "paid");
  await order(a.vendorId, "repeat@example.test", "refunded");
  await order(a.vendorId, "repeat@example.test", "pending_payment");
  await order(a.vendorId, "legacy@example.test", "paid");
  // Another tenant's order for the same address never counts here.
  await order(b.vendorId, "repeat@example.test", "paid");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await db.auditLog.deleteMany({ where: { actorId: { in: users.splice(0) } } });
  await db.vendor.deleteMany({ where: { id: { in: vendors.splice(0) } } });
});
afterAll(async () => db.$disconnect());

describe("GET /customers/export", () => {
  it("streams one row per learner with the latest contacts and purchased order count", async () => {
    const response = await request();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="customers.csv"');
    const lines = (await response.text()).trimEnd().split("\r\n");
    expect(lines).toEqual([
      '"最近報名時間（台灣時間）","姓名","Email","電話","Email 驗證狀態","來源","直播名稱","累計已付款訂單數"',
      `"2026-12-02 08:00:00","'@重複學員","Repeat@example.test","0911000111","已驗證","form","","2"`,
      '"2026-10-01 08:00:00","舊資料學員","legacy@example.test","","未驗證","form","","1"',
    ]);
  });

  it("audits the count and scope without personal data", async () => {
    await (await request()).text();
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      vendorId: a.vendorId,
      actorLabel: "admin",
      action: "download_customers_csv",
      targetType: "CustomerExport",
      after: { rowCount: 3, filters: { projectId: null, rowCountUnit: "registrations" } },
    });
    expect(JSON.stringify(rows)).not.toMatch(/example\.test|重複學員|0911000111/u);
  });

  it("never includes the other tenant's learners or orders", async () => {
    const csv = await (await request()).text();
    expect(csv).not.toContain("secret-b@example.test");
    expect(csv).not.toContain("乙方學員");
    runtime.vendorId = b.vendorId;
    const other = await (await request()).text();
    expect(other).toContain("secret-b@example.test");
    expect(other).not.toContain("Repeat@example.test");
  });

  it("follows the selected sales project like the customer list", async () => {
    const project = await db.salesProject.create({ data: { vendorId: a.vendorId, name: "專案甲", slug: `project-${randomUUID()}`, mode: "live_course", primaryFlow: "live" } });
    await db.registrationForm.update({ where: { id: a.formId }, data: { projectId: project.id } });
    await db.customerCrmRecord.create({ data: { vendorId: a.vendorId, customerKeyHash: automationCustomerKeyHash(a.vendorId, "repeat@example.test") } });
    await db.salesProjectCustomer.create({ data: { vendorId: a.vendorId, projectId: project.id, customerKeyHash: automationCustomerKeyHash(a.vendorId, "repeat@example.test") } });
    runtime.projectId = project.id;
    const csv = await (await request()).text();
    expect(csv).toContain("Repeat@example.test");
    expect(csv).not.toContain("legacy@example.test");
    expect((await auditRows())[0]?.after).toMatchObject({ rowCount: 2, filters: { projectId: project.id, rowCountUnit: "registrations" } });
  });

  it("sends a user without a factor to MFA setup and reads nothing", async () => {
    runtime.mfaFactor = null;
    await expect(request()).rejects.toThrow("redirect:/mfa/setup?reason=step_up&next=%2Fcustomers");
    expect(await auditRows()).toHaveLength(0);
  });

  it("redirects to MFA verification when the last verification is stale", async () => {
    runtime.mfaVerifiedAt = new Date(Date.now() - 16 * 60_000);
    await expect(request()).rejects.toThrow("redirect:/mfa/verify?reason=step_up&next=%2Fcustomers");
    expect(await auditRows()).toHaveLength(0);
  });

  it("exports more than 10,000 learners in batches instead of refusing (A9-03)", async () => {
    await db.formSubmission.createMany({
      data: Array.from({ length: 12_000 }, (_, index) => ({
        formId: a.formId,
        name: `批量 ${index}`,
        email: `bulk-${index}@example.test`,
        customerKeyHash: `synthetic-key-${index}`,
        createdAt: new Date(Date.UTC(2026, 11, 2) - (index + 1) * 1000),
      })),
    });
    // The same learner registering again in a later batch is still one row.
    await db.formSubmission.create({ data: { formId: a.formId, name: "批量 0 舊", email: "bulk-0@example.test", customerKeyHash: "synthetic-key-0", createdAt: new Date("2026-01-01T00:00:00.000Z") } });
    const response = await request();
    expect(response.status).toBe(200);
    const lines = (await response.text()).trimEnd().split("\r\n");
    // 12,000 bulk learners + the two from the fixture, plus the header.
    expect(lines).toHaveLength(1 + 12_000 + 2);
    expect(lines.filter((line) => line.includes("bulk-0@example.test"))).toHaveLength(1);
    expect(lines.some((line) => line.includes("批量 0 舊"))).toBe(false);
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.after).toMatchObject({ rowCount: 12_004, filters: { rowCountUnit: "registrations" } });
  }, 120_000);

  it("keeps one row per learner across batches when many registrations share one timestamp", async () => {
    await db.formSubmission.createMany({
      data: Array.from({ length: 1_203 }, (_, index) => ({
        formId: a.formId, name: `同時 ${index}`, email: `tie-${index}@example.test`, customerKeyHash: `tie-key-${index}`, createdAt: new Date("2026-12-03T00:00:00.000Z"),
      })),
    });
    const lines = (await (await request()).text()).trimEnd().split("\r\n");
    expect(lines).toHaveLength(1 + 1_203 + 2);
    expect(new Set(lines.slice(1).map((line) => line.split(",")[2])).size).toBe(1_205);
  }, 60_000);


});
