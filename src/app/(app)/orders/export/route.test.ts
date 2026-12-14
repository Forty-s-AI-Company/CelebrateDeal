import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorManagerContext: vi.fn(),
  productFindFirst: vi.fn(),
  orderCount: vi.fn(),
  orderFindMany: vi.fn(),
  webhookFindMany: vi.fn(),
  writeAuditLog: vi.fn(),
  checkAccountRateLimit: vi.fn(),
  captureOperationalError: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireVendorManagerContext: mocks.requireVendorManagerContext }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));
vi.mock("@/lib/audit", () => ({ auditSnapshot: (value: unknown) => value, writeAuditLog: mocks.writeAuditLog }));
vi.mock("@/lib/account-rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/account-rate-limit")>()),
  checkAccountRateLimit: mocks.checkAccountRateLimit,
}));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.captureOperationalError }));
vi.mock("@/lib/commerce-order-pii", () => ({
  revealCommerceOrderPii: (_pii: unknown, binding: { vendorId: string; orderId: string }) => {
    if (binding.vendorId !== "vendor-1" || binding.orderId === "order-broken") throw new Error("wrong tenant");
    return { buyer: { name: "@買家", email: "buyer@example.test" }, shipping: null };
  },
}));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    product: { findFirst: mocks.productFindFirst },
    commerceOrder: { count: mocks.orderCount, findMany: mocks.orderFindMany },
    webhookEvent: { findMany: mocks.webhookFindMany },
  }),
}));

import { resetInMemoryRateLimitForTests } from "@/lib/rate-limit";
import { GET } from "./route";

function context(mfaVerifiedAt: Date | null = new Date()) {
  return {
    auth: { user: { id: "user-1", mfaFactor: { id: "factor" } }, session: { mfaVerifiedAt }, member: { role: "owner" } },
    vendor: { id: "vendor-1" },
  };
}

const call = (query = "") => GET(new Request(`https://app.example.test/orders/export${query}`));

beforeEach(() => {
  vi.clearAllMocks();
  resetInMemoryRateLimitForTests();
  mocks.requireVendorManagerContext.mockResolvedValue(context());
  mocks.checkAccountRateLimit.mockResolvedValue(null);
  mocks.productFindFirst.mockResolvedValue({ id: "product-1" });
  mocks.webhookFindMany.mockResolvedValue([]);
  mocks.orderCount.mockResolvedValue(1);
  mocks.orderFindMany.mockResolvedValue([{
    id: "order-1", vendorId: "vendor-1", createdAt: new Date("2026-12-01T00:00:00.000Z"), orderNumber: "CD-1", status: "paid", currency: "TWD",
    totalAmountCents: 123_400, primaryPaymentTransactionId: null, buyerEncryptedEnvelope: "sealed", buyerMaskedName: "王*", buyerMaskedEmail: "b***@example.test",
    items: [{ productName: "課程", quantity: 2 }], events: [], primaryPaymentTransaction: null,
  }]);
});

describe("GET /orders/export", () => {
  it("redirects to MFA verification before any read when the verification is stale", async () => {
    mocks.requireVendorManagerContext.mockResolvedValue(context(new Date(Date.now() - 16 * 60_000)));
    await expect(call()).rejects.toThrow("redirect:/mfa/verify?reason=step_up&next=%2Forders");
    expect(mocks.requireVendorManagerContext).toHaveBeenCalledWith("/orders");
    expect(mocks.orderCount).not.toHaveBeenCalled();
  });

  it("binds the product check and the order query to the current vendor and uses the stored total", async () => {
    const csv = await (await call("?status=paid&productId=product-1")).text();
    expect(mocks.productFindFirst).toHaveBeenCalledWith({ where: { id: "product-1", vendorId: "vendor-1" }, select: { id: true } });
    expect(mocks.orderCount.mock.calls[0][0].where).toMatchObject({ vendorId: "vendor-1", status: "paid", items: { some: { productId: "product-1" } } });
    const select = mocks.orderFindMany.mock.calls[0][0].select;
    expect(select.items.where).toEqual({ vendorId: "vendor-1" });
    // Only the payment's status is read (for the oversold label), never its details.
    expect(select.primaryPaymentTransaction).toEqual({ select: { status: true, refundedAmountCents: true } });
    expect(select).not.toHaveProperty("shippingEncryptedEnvelope");
    expect(csv).toContain('"CD-1","2026-12-01 08:00:00","課程 × 2","1234","TWD","已付款","\'@買家","buyer@example.test"');
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "download_orders_csv",
      after: { rowCount: 1, filters: { status: "paid", hasOrderNumberSearch: false, productId: "product-1", from: null, to: null } },
    }));
  });

  it("answers 404 for a foreign or malformed product without reading orders", async () => {
    mocks.productFindFirst.mockResolvedValue(null);
    expect((await call("?productId=product-foreign")).status).toBe(404);
    expect((await call("?productId=../x")).status).toBe(404);
    expect(mocks.orderCount).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("refuses more than 200,000 orders with 413 (A14-06: no longer 10,000)", async () => {
    mocks.orderCount.mockResolvedValue(200_001);
    const response = await call();
    expect(response.status).toBe(413);
    expect(await response.text()).toContain("超過 200,000 筆");
    expect(mocks.orderCount.mock.calls[0][0].take).toBe(200_001);
    expect(mocks.orderFindMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("streams more than 10,000 orders in batches of 200, each query bound to the current vendor (A14-06)", async () => {
    mocks.orderCount.mockResolvedValue(12_000);
    const rows = Array.from({ length: 12_000 }, (_, index) => ({
      id: `order-${String(index).padStart(5, "0")}`, vendorId: "vendor-1", createdAt: new Date(Date.UTC(2026, 11, 1) - index * 1000), orderNumber: `CD-${index}`,
      status: "paid", currency: "TWD", totalAmountCents: 100, primaryPaymentTransactionId: null, buyerEncryptedEnvelope: "sealed",
      buyerMaskedName: "王*", buyerMaskedEmail: "b***@example.test", items: [{ productName: "課程", quantity: 1 }], events: [], primaryPaymentTransaction: null,
    }));
    // NIT-5: this mock ignores the cursor, so it only proves the batch size and
    // the vendor binding of every query; paging order, ties at batch
    // boundaries and tenant isolation are proven against PostgreSQL in
    // route.db.test.ts.
    mocks.orderFindMany.mockImplementation(async ({ take }: { take: number }) => rows.splice(0, take));
    const response = await call();
    expect(response.status).toBe(200);
    const lines = (await response.text()).trimEnd().split("\r\n");
    expect(lines).toHaveLength(12_001);
    expect(new Set(lines).size).toBe(12_001);
    expect(mocks.orderFindMany.mock.calls.length).toBeGreaterThanOrEqual(60);
    for (const [index, [args]] of mocks.orderFindMany.mock.calls.entries()) {
      expect(args.take).toBeLessThanOrEqual(200);
      // The first batch has no cursor; every later one keeps the vendor-bound list filter next to it.
      const where = index === 0 ? args.where : args.where.AND[0];
      expect(where).toMatchObject({ vendorId: "vendor-1" });
      expect(args.select.items.where).toEqual({ vendorId: "vendor-1" });
      expect(args.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
    }
    expect(mocks.writeAuditLog).toHaveBeenCalledTimes(1);
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({ after: expect.objectContaining({ rowCount: 12_000 }) }));
  });

  it("reads a batch again when the connection pool is briefly busy instead of failing the download (review MINOR-3)", async () => {
    mocks.orderFindMany
      .mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("pool busy", { code: "P2028", clientVersion: "test" }))
      .mockResolvedValueOnce([{
        id: "order-1", vendorId: "vendor-1", createdAt: new Date("2026-12-01T00:00:00.000Z"), orderNumber: "CD-1", status: "paid", currency: "TWD",
        totalAmountCents: 100, primaryPaymentTransactionId: null, buyerEncryptedEnvelope: "sealed", buyerMaskedName: "王*", buyerMaskedEmail: "b***@example.test",
        items: [{ productName: "課程", quantity: 1 }], events: [], primaryPaymentTransaction: null,
      }]);
    const response = await call();
    const lines = (await response.text()).trimEnd().split("\r\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('"CD-1"');
    expect(mocks.orderFindMany).toHaveBeenCalledTimes(2);
    expect(mocks.orderFindMany.mock.calls[1]![0]).toEqual(mocks.orderFindMany.mock.calls[0]![0]);
    expect(mocks.captureOperationalError).not.toHaveBeenCalled();
  });

  it("ends the file with a count of the rows whose buyer envelope could not be opened and logs only the count (A9-03)", async () => {
    mocks.orderFindMany.mockResolvedValue([
      { id: "order-1", vendorId: "vendor-1", createdAt: new Date("2026-12-02T00:00:00.000Z"), orderNumber: "CD-1", status: "paid", currency: "TWD", totalAmountCents: 100, primaryPaymentTransactionId: null, buyerEncryptedEnvelope: "sealed", buyerMaskedName: "王*", buyerMaskedEmail: "b***@example.test", items: [{ productName: "課程", quantity: 1 }], events: [], primaryPaymentTransaction: null },
      { id: "order-broken", vendorId: "vendor-1", createdAt: new Date("2026-12-01T00:00:00.000Z"), orderNumber: "CD-2", status: "paid", currency: "TWD", totalAmountCents: 100, primaryPaymentTransactionId: null, buyerEncryptedEnvelope: "sealed-secret-bytes", buyerMaskedName: "李*", buyerMaskedEmail: "c***@example.test", items: [{ productName: "課程", quantity: 1 }], events: [], primaryPaymentTransaction: null },
    ]);
    const csv = await (await call()).text();
    const lines = csv.trimEnd().split("\r\n");
    expect(lines).toHaveLength(4);
    expect(lines[2]).toContain('"李*","c***@example.test"');
    expect(lines[3]).toContain("有 1 筆訂單");
    expect(csv).not.toContain("sealed-secret-bytes");
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(1);
    expect(mocks.captureOperationalError.mock.calls[0]![1]).toEqual({ source: "personal_data_export", operation: "orders", status: "decrypt_failed", undecryptableCount: 1 });
  });

  it("rejects an inverted date range with 400", async () => {
    const response = await call("?from=2026-12-05&to=2026-12-01");
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("開始日期不能晚於結束日期");
  });
  it.each([
    ["Sec-Fetch-Site: cross-site", { "sec-fetch-site": "cross-site" }],
    ["Sec-Fetch-Site: same-site", { "sec-fetch-site": "same-site" }],
    ["a foreign Origin", { origin: "https://attacker.example" }],
    ["a foreign Referer", { referer: "https://attacker.example/page" }],
  ])("refuses a cross-site request (%s) with 403 before the session, the data or the audit (review m1)", async (_label, headers) => {
    const response = await GET(new Request("https://app.example.test/orders/export", { headers }));
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("匯出 CSV");
    expect(mocks.requireVendorManagerContext).not.toHaveBeenCalled();
    expect(mocks.checkAccountRateLimit).not.toHaveBeenCalled();
    expect(mocks.productFindFirst).not.toHaveBeenCalled();
    expect(mocks.orderCount).not.toHaveBeenCalled();
    expect(mocks.orderFindMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("accepts a same-origin navigation from the list page", async () => {
    const headers = { "sec-fetch-site": "same-origin", referer: "https://app.example.test/somewhere" };
    const response = await GET(new Request("https://app.example.test/orders/export", { headers }));
    expect(response.status).toBe(200);
    await response.text();
    expect(mocks.writeAuditLog).toHaveBeenCalledTimes(1);
  });

  it("logs a mid-stream failure on the server without personal data and fails the download (review m5)", async () => {
    mocks.orderFindMany.mockRejectedValue(new Error("lost connection while reading buyer@example.test"));
    const headers = {};
    const response = await GET(new Request("https://app.example.test/orders/export", { headers }));
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow("lost connection");
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(1);
    const [, logged] = mocks.captureOperationalError.mock.calls[0]!;
    expect(logged).toEqual({ source: "personal_data_export", operation: "orders", status: "stream_failed" });
    expect(JSON.stringify(logged)).not.toContain("@");
  });
});
