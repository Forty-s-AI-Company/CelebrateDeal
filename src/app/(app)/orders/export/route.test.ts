import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorManagerContext: vi.fn(),
  productFindFirst: vi.fn(),
  orderCount: vi.fn(),
  orderFindMany: vi.fn(),
  webhookFindMany: vi.fn(),
  writeAuditLog: vi.fn(),
  checkAccountRateLimit: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireVendorManagerContext: mocks.requireVendorManagerContext }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));
vi.mock("@/lib/audit", () => ({ auditSnapshot: (value: unknown) => value, writeAuditLog: mocks.writeAuditLog }));
vi.mock("@/lib/account-rate-limit", () => ({ checkAccountRateLimit: mocks.checkAccountRateLimit }));
vi.mock("@/lib/commerce-order-pii", () => ({
  revealCommerceOrderPii: (_pii: unknown, binding: { vendorId: string; orderId: string }) => {
    if (binding.vendorId !== "vendor-1") throw new Error("wrong tenant");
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

  it("refuses more than 10,000 orders with 413", async () => {
    mocks.orderCount.mockResolvedValue(10_001);
    const response = await call();
    expect(response.status).toBe(413);
    expect(await response.text()).toContain("超過 10,000 筆");
    expect(mocks.orderFindMany).not.toHaveBeenCalled();
  });

  it("rejects an inverted date range with 400", async () => {
    const response = await call("?from=2026-12-05&to=2026-12-01");
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("開始日期不能晚於結束日期");
  });
});
