import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// WO-D1: the order CSV export against PostgreSQL with two tenants.
const runtime = vi.hoisted(() => ({
  vendorId: "",
  userId: "",
  mfaVerifiedAt: null as Date | null,
  captureOperationalError: vi.fn(),
  // A14-06: small batches and limits so a few rows cross several batches.
  batchSize: null as number | null,
  maxRows: null as number | null,
}));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: runtime.captureOperationalError }));
vi.mock("@/lib/personal-data-export", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/personal-data-export")>();
  return {
    ...actual,
    get PERSONAL_DATA_ORDER_EXPORT_BATCH_SIZE() { return runtime.batchSize ?? actual.PERSONAL_DATA_ORDER_EXPORT_BATCH_SIZE; },
    get PERSONAL_DATA_ORDER_EXPORT_MAX_ROWS() { return runtime.maxRows ?? actual.PERSONAL_DATA_ORDER_EXPORT_MAX_ROWS; },
  };
});
vi.mock("@/lib/auth", () => ({
  requireVendorManagerContext: async () => ({
    auth: {
      user: { id: runtime.userId, mfaFactor: { id: "synthetic-factor" } },
      session: { mfaVerifiedAt: runtime.mfaVerifiedAt },
      member: { id: "synthetic-member", role: "owner" },
    },
    vendor: { id: runtime.vendorId },
  }),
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
  const product = await db.product.create({ data: { vendorId: vendor.id, name: `${label}課程`, slug: `course-${id}`, priceCents: 120000, commerceDomain: "course", fulfillmentType: "course", isActive: true } });
  return { vendorId: vendor.id, productId: product.id, productName: product.name, productSlug: product.slug };
}

type Tenant = Awaited<ReturnType<typeof tenant>>;

async function order(owner: Tenant, input: { orderNumber: string; buyerName: string; email: string; status: "paid" | "pending_payment" | "refunded"; totalAmountCents: number; createdAt: string; quantity?: number }) {
  const orderId = randomUUID();
  const pii = protectCommerceOrderPii({ buyer: { name: input.buyerName, email: input.email, phone: "0912000111" }, shipping: null }, { vendorId: owner.vendorId, orderId });
  await db.commerceOrder.create({ data: {
    id: orderId, vendorId: owner.vendorId, automationCustomerKeyHash: automationCustomerKeyHash(owner.vendorId, input.email), orderNumber: input.orderNumber,
    checkoutIdempotencyKey: randomUUID(), checkoutIdentityHash: pii.checkoutIdentityHash,
    status: input.status, subtotalAmountCents: input.totalAmountCents, totalAmountCents: input.totalAmountCents,
    paidAmountCents: input.status === "pending_payment" ? 0 : input.totalAmountCents,
    buyerEncryptedEnvelope: pii.buyerEncrypted, buyerMaskedName: pii.buyerNameMasked, buyerMaskedEmail: pii.buyerEmailMasked, buyerMaskedPhone: pii.buyerPhoneMasked,
    createdAt: new Date(input.createdAt),
  } });
  const quantity = input.quantity ?? 1;
  await db.commerceOrderItem.create({ data: {
    vendorId: owner.vendorId, orderId, productId: owner.productId, lineIndex: 0, productName: owner.productName, productSlug: owner.productSlug,
    commerceDomain: "course", fulfillmentType: "course", unitPriceCents: input.totalAmountCents / quantity, quantity, lineTotalCents: input.totalAmountCents, nonSensitiveSnapshot: {},
  } });
  return orderId;
}

function request(query = "") {
  return GET(new Request(`https://app.example.test/orders/export${query}`));
}

async function auditRows() {
  return db.auditLog.findMany({ where: { actorId: runtime.userId } });
}

let a: Tenant;
let b: Tenant;

beforeEach(async () => {
  vi.stubEnv("CSRF_SECRET", SYNTHETIC_CSRF_SECRET);
  resetInMemoryRateLimitForTests();
  runtime.captureOperationalError.mockClear();
  runtime.batchSize = null;
  runtime.maxRows = null;
  a = await tenant("甲方");
  b = await tenant("乙方");
  runtime.vendorId = a.vendorId;
  runtime.userId = `synthetic-user-${randomUUID()}`;
  users.push(runtime.userId);
  runtime.mfaVerifiedAt = new Date();
  await order(a, { orderNumber: "CD-A-1", buyerName: "=HYPERLINK(\"https://attacker.example\")", email: "buyer-a@example.test", status: "paid", totalAmountCents: 120050, createdAt: "2026-12-01T04:00:00.000Z", quantity: 2 });
  await order(a, { orderNumber: "CD-A-2", buyerName: "陳買家", email: "buyer-a2@example.test", status: "pending_payment", totalAmountCents: 99900, createdAt: "2026-12-04T04:00:00.000Z" });
  await order(b, { orderNumber: "CD-B-1", buyerName: "乙方買家", email: "secret-b@example.test", status: "paid", totalAmountCents: 500000, createdAt: "2026-12-02T04:00:00.000Z" });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await db.auditLog.deleteMany({ where: { actorId: { in: users.splice(0) } } });
  await db.vendor.deleteMany({ where: { id: { in: vendors.splice(0) } } });
});
afterAll(async () => db.$disconnect());

describe("GET /orders/export", () => {
  it("streams the vendor's orders with stored amounts, buyer contacts and formula protection", async () => {
    const response = await request();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(response.headers.get("pragma")).toBe("no-cache");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="orders.csv"');
    const lines = (await response.text()).trimEnd().split("\r\n");
    expect(lines).toEqual([
      '"訂單編號","下單時間（台灣時間）","商品","訂單金額","幣別","付款狀態","顧客姓名","顧客 Email"',
      '"CD-A-2","2026-12-04 12:00:00","甲方課程 × 1","999","TWD","待付款","陳買家","buyer-a2@example.test"',
      `"CD-A-1","2026-12-01 12:00:00","甲方課程 × 2","1200.5","TWD","已付款","'=HYPERLINK(""https://attacker.example"")","buyer-a@example.test"`,
    ]);
  });

  it("exports no payment method, phone or internal ids", async () => {
    const csv = await (await request()).text();
    expect(csv).not.toContain("0912000111");
    expect(csv).not.toContain(a.productId);
    expect(csv).not.toMatch(/PayUni|信用卡|card/iu);
  });

  it("applies the list filters and the date range", async () => {
    const paid = await (await request("?status=paid")).text();
    expect(paid).toContain("CD-A-1");
    expect(paid).not.toContain("CD-A-2");
    const searched = await (await request("?q=a-2")).text();
    expect(searched).toContain("CD-A-2");
    expect(searched).not.toContain("CD-A-1");
    const dated = await (await request("?from=2026-12-01&to=2026-12-01")).text();
    expect(dated).toContain("CD-A-1");
    expect(dated).not.toContain("CD-A-2");
    const byProduct = await (await request(`?productId=${a.productId}`)).text();
    expect(byProduct).toContain("CD-A-1");
  });

  it("audits the count and filters without the search text or any personal data", async () => {
    await (await request(`?status=paid&q=CD-A&productId=${a.productId}&from=2026-12-01`)).text();
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      vendorId: a.vendorId,
      action: "download_orders_csv",
      targetType: "CommerceOrderExport",
      after: { rowCount: 1, filters: { status: "paid", hasOrderNumberSearch: true, productId: a.productId, from: "2026-12-01", to: null } },
    });
    expect(JSON.stringify(rows)).not.toMatch(/CD-A|example\.test|HYPERLINK|陳買家/u);
  });

  it("returns 404 for another vendor's product and never lists the other tenant's orders", async () => {
    const foreign = await request(`?productId=${b.productId}`);
    expect(foreign.status).toBe(404);
    expect(await foreign.text()).not.toContain("CD-B-1");
    const malformed = await request("?productId=../../x");
    expect(malformed.status).toBe(404);
    expect(await auditRows()).toHaveLength(0);
    const csv = await (await request()).text();
    expect(csv).not.toContain("CD-B-1");
    expect(csv).not.toContain("secret-b@example.test");
  });

  it("redirects to MFA verification and reads nothing when the last verification is stale", async () => {
    runtime.mfaVerifiedAt = new Date(Date.now() - 16 * 60_000);
    await expect(request()).rejects.toThrow("redirect:/mfa/verify?reason=step_up&next=%2Forders");
    expect(await auditRows()).toHaveLength(0);
  });

  it("falls back to the stored masks when a buyer envelope cannot be opened, and says how many rows (A9-03)", async () => {
    await db.commerceOrder.updateMany({ where: { vendorId: a.vendorId, orderNumber: "CD-A-2" }, data: { buyerEncryptedEnvelope: "not-a-valid-envelope" } });
    const csv = await (await request()).text();
    expect(csv).not.toContain("buyer-a2@example.test");
    expect(csv).not.toContain("not-a-valid-envelope");
    expect(csv).toMatch(/"CD-A-2",.*"[^"]*\*[^"]*@example\.test"/u);
    const lines = csv.trimEnd().split("\r\n");
    // Data rows keep their columns; one closing line counts the masked rows.
    expect(lines).toHaveLength(4);
    expect(lines[3]).toBe('"# 注意：有 1 筆訂單的顧客姓名與 Email 無法解開，該列已改用遮罩值；請聯絡客服確認加密金鑰與資料。"');
    expect(runtime.captureOperationalError).toHaveBeenCalledTimes(1);
    const [, logged] = runtime.captureOperationalError.mock.calls[0]!;
    expect(logged).toEqual({ source: "personal_data_export", operation: "orders", status: "decrypt_failed", undecryptableCount: 1 });
  });

  it("adds no closing line and logs nothing when every envelope opens", async () => {
    const csv = await (await request()).text();
    expect(csv).not.toContain("# 注意");
    expect(csv.trimEnd().split("\r\n")).toHaveLength(3);
    expect(runtime.captureOperationalError).not.toHaveBeenCalled();
  });

  it("counts every unreadable row across batches and never writes ciphertext", async () => {
    const template = await db.commerceOrder.findFirstOrThrow({ where: { vendorId: a.vendorId, orderNumber: "CD-A-1" } });
    await db.commerceOrder.createMany({
      data: Array.from({ length: 450 }, (_, index) => ({
        vendorId: a.vendorId, orderNumber: `BAD-${index}`, checkoutIdempotencyKey: `bad-${index}-${randomUUID()}`, checkoutIdentityHash: template.checkoutIdentityHash,
        status: "pending_payment" as const, subtotalAmountCents: 100, totalAmountCents: 100, createdAt: new Date(Date.UTC(2026, 10, 1) + index * 1000),
        buyerEncryptedEnvelope: "ciphertext-that-cannot-open", buyerMaskedName: "王*", buyerMaskedEmail: "b***@example.test",
      })),
    });
    const csv = await (await request()).text();
    expect(csv).not.toContain("ciphertext-that-cannot-open");
    const lines = csv.trimEnd().split("\r\n");
    expect(lines).toHaveLength(1 + 2 + 450 + 1);
    expect(lines.at(-1)).toContain("有 450 筆訂單");
    expect(runtime.captureOperationalError.mock.calls[0]![1]).toMatchObject({ undecryptableCount: 450 });
  });

  it("streams more than 10,000 orders instead of refusing (A14-06)", async () => {
    const template = await db.commerceOrder.findFirstOrThrow({ where: { vendorId: a.vendorId, orderNumber: "CD-A-1" } });
    await db.commerceOrder.createMany({
      data: Array.from({ length: 9_999 }, (_, index) => ({
        vendorId: a.vendorId, orderNumber: `BULK-${index}`, checkoutIdempotencyKey: `bulk-${index}-${randomUUID()}`, checkoutIdentityHash: template.checkoutIdentityHash,
        status: "pending_payment" as const, subtotalAmountCents: 100, totalAmountCents: 100, createdAt: new Date(Date.UTC(2026, 10, 1) + index * 1000),
        buyerEncryptedEnvelope: template.buyerEncryptedEnvelope, buyerMaskedName: template.buyerMaskedName, buyerMaskedEmail: template.buyerMaskedEmail,
      })),
    });
    const response = await request();
    expect(response.status).toBe(200);
    const lines = (await response.text()).trimEnd().split("\r\n");
    // Header, 2 + 9,999 = 10,001 orders and a closing note: the bulk orders
    // reuse CD-A-1's envelope, which is bound to CD-A-1's id and cannot open.
    expect(lines).toHaveLength(1 + 10_001 + 1);
    expect(new Set(lines).size).toBe(lines.length);
    expect(lines.at(-1)).toContain("有 9999 筆訂單");
    expect((await auditRows())[0]?.after).toMatchObject({ rowCount: 10_001 });
  }, 120_000);

  it("pages across several small batches without skipping, repeating or leaking another vendor's orders (A14-06)", async () => {
    runtime.batchSize = 3;
    // Eight orders of A, four of them at one instant across a batch boundary,
    // interleaved in time with B's orders at the very same instants.
    const tie = "2026-11-20T04:00:00.000Z";
    const extra = [
      { orderNumber: "CD-A-3", createdAt: "2026-12-03T04:00:00.000Z" },
      { orderNumber: "CD-A-4", createdAt: tie },
      { orderNumber: "CD-A-5", createdAt: tie },
      { orderNumber: "CD-A-6", createdAt: tie },
      { orderNumber: "CD-A-7", createdAt: tie },
      { orderNumber: "CD-A-8", createdAt: "2026-11-01T04:00:00.000Z" },
    ];
    for (const [index, row] of extra.entries()) {
      await order(a, { orderNumber: row.orderNumber, buyerName: `買家${index}`, email: `buyer-a-${index}@example.test`, status: "paid", totalAmountCents: 1000, createdAt: row.createdAt });
      await order(b, { orderNumber: `CD-B-X${index}`, buyerName: "乙方買家", email: `secret-b-${index}@example.test`, status: "paid", totalAmountCents: 1000, createdAt: row.createdAt });
    }
    // One unreadable envelope in the first batch and one in the last.
    await db.commerceOrder.updateMany({ where: { vendorId: a.vendorId, orderNumber: { in: ["CD-A-2", "CD-A-8"] } }, data: { buyerEncryptedEnvelope: "not-a-valid-envelope" } });

    const csv = await (await request()).text();
    expect(csv).not.toMatch(/CD-B|secret-b|乙方/u);
    const numbers = csv.trimEnd().split("\r\n").slice(1, -1).map((line) => line.split(",")[0]!.replaceAll('"', ""));
    const tied = await db.commerceOrder.findMany({ where: { vendorId: a.vendorId, createdAt: new Date(tie) }, orderBy: { id: "desc" }, select: { orderNumber: true } });
    expect(numbers).toEqual(["CD-A-2", "CD-A-3", "CD-A-1", ...tied.map((row) => row.orderNumber), "CD-A-8"]);
    expect(tied).toHaveLength(4);
    // Masked rows are counted across batches, once each.
    expect(csv.trimEnd().split("\r\n").at(-1)).toContain("有 2 筆訂單");
    expect(runtime.captureOperationalError.mock.calls.map(([, context]) => context)).toEqual([
      { source: "personal_data_export", operation: "orders", status: "decrypt_failed", undecryptableCount: 2 },
    ]);
    const audits = await auditRows();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.after).toMatchObject({ rowCount: 8 });
  });

  it("refuses with 413 above the fixed limit before writing an audit row, and streams a file of exactly the limit", async () => {
    runtime.batchSize = 2;
    runtime.maxRows = 3;
    for (const [index, createdAt] of ["2026-11-01T04:00:00.000Z", "2026-11-02T04:00:00.000Z"].entries()) {
      await order(a, { orderNumber: `CD-A-L${index}`, buyerName: "買家", email: `limit-${index}@example.test`, status: "paid", totalAmountCents: 100, createdAt });
    }
    const refused = await request();
    expect(refused.status).toBe(413);
    expect(await refused.text()).toContain("超過 3 筆");
    expect(await auditRows()).toHaveLength(0);

    const exact = await request("?from=2026-11-02");
    expect(exact.status).toBe(200);
    expect((await exact.text()).trimEnd().split("\r\n")).toHaveLength(1 + 3);
    expect((await auditRows())[0]?.after).toMatchObject({ rowCount: 3 });
  });
});
