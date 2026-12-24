import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cookies: vi.fn(),
  getDb: vi.fn(),
  resolveBuyerSupportGrants: vi.fn(),
  webhookFindMany: vi.fn(),
}));

vi.mock("next/headers", () => ({ cookies: mocks.cookies }));
vi.mock("@/lib/db", () => ({ getDb: mocks.getDb }));
vi.mock("@/lib/buyer-support-access", () => ({ resolveBuyerSupportGrants: mocks.resolveBuyerSupportGrants }));

import BuyerOrdersPage from "./page";

function grant() {
  return {
    id: "grant-private-1",
    order: {
      createdAt: new Date("2026-08-09T12:00:00.000Z"),
      status: "partially_refunded",
      orderNumber: "CD-SAFE-002",
      buyerMaskedEmail: "b***@example.test",
      totalAmountCents: 168000,
      refundedAmountCents: 20000,
      currency: "TWD",
      vendor: { name: "合成測試商家" },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.cookies.mockResolvedValue({ getAll: () => [] });
  mocks.getDb.mockReturnValue({ buyerSupportOrderGrant: {}, webhookEvent: { findMany: mocks.webhookFindMany } });
  mocks.webhookFindMany.mockResolvedValue([]);
  mocks.resolveBuyerSupportGrants.mockResolvedValue([grant()]);
});

describe("buyer orders page", () => {
  it("lists only capability-backed order summaries and links to the scoped detail", async () => {
    const html = renderToStaticMarkup(await BuyerOrdersPage());

    expect(html).toContain("我的訂單");
    expect(html).toContain("CD-SAFE-002");
    expect(html).toContain("部分退款");
    expect(html).toContain('href="/support/orders/grant-private-1"');
    expect(html).toContain('href="/support/requests"');
    expect(html).not.toContain("buyerEncryptedEnvelope");
  });

  it("tells the buyer of a just expired order not to pay again while the result is confirmed (PAY-09)", async () => {
    const base = grant();
    const closedAt = new Date(Date.now() - 60_000);
    const findMany = vi.fn(async () => [{
      id: "order-expired", vendorId: "vendor-1", status: "expired", createdAt: closedAt, events: [],
      primaryPaymentTransaction: {
        id: "payment-1", vendorId: "vendor-1", providerName: "payuni", orderNumber: "CD-SAFE-002", grossAmountCents: 168000, currency: "TWD",
        createdAt: closedAt, status: "expired", inventoryReservation: { expiresAt: closedAt, releasedAt: closedAt }, pendingReconciliation: null,
      },
    }]);
    mocks.getDb.mockReturnValue({ webhookEvent: { findMany: mocks.webhookFindMany }, commerceOrder: { findMany } });
    mocks.resolveBuyerSupportGrants.mockResolvedValue([{ ...base, order: { ...base.order, id: "order-expired", vendorId: "vendor-1", status: "expired", refundedAmountCents: 0, events: [] } }]);
    const html = renderToStaticMarkup(await BuyerOrdersPage());
    expect(html).toContain("正在確認付款結果，請先不要重複付款");
    expect(html).toContain("付款結果確認中</span>");
    expect(html).not.toContain("付款逾期");
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { OR: [{ vendorId: "vendor-1", id: "order-expired" }] } }));
  });

  it("labels an oversold order honestly and shows the payment's refund (A7 PR ③)", async () => {
    const base = grant();
    mocks.resolveBuyerSupportGrants.mockResolvedValue([
      { ...base, id: "grant-oversold", order: { ...base.order, status: "expired", refundedAmountCents: 0, events: [{ id: "event-oversold" }], primaryPaymentTransaction: { status: "paid", refundedAmountCents: 0 } } },
      { ...base, id: "grant-refunded", order: { ...base.order, orderNumber: "CD-SAFE-009", status: "expired", refundedAmountCents: 0, events: [{ id: "event-oversold-2" }], primaryPaymentTransaction: { status: "refunded", refundedAmountCents: 168000 } } },
    ]);
    const html = renderToStaticMarkup(await BuyerOrdersPage());
    expect(html).toContain("已收款・商品已售完");
    expect(html).toContain("請勿重新付款");
    expect(html).toContain("已退款（商品售完）");
    expect(html).toContain("NT$1,680");
    expect(html).not.toContain("付款逾期");
  });

  it("shows partial refunds as still pending and a provider-closed work item as refunded (review M-2)", async () => {
    const base = grant();
    mocks.resolveBuyerSupportGrants.mockResolvedValue([
      { ...base, id: "grant-partial", order: { ...base.order, vendorId: "vendor-1", primaryPaymentTransactionId: "payment-partial", status: "expired", refundedAmountCents: 0, events: [{ id: "e1" }], primaryPaymentTransaction: { status: "partially_refunded", refundedAmountCents: 50000 } } },
      { ...base, id: "grant-closed", order: { ...base.order, vendorId: "vendor-1", primaryPaymentTransactionId: "payment-closed", orderNumber: "CD-SAFE-010", status: "expired", refundedAmountCents: 0, events: [{ id: "e2" }], primaryPaymentTransaction: { status: "paid", refundedAmountCents: 0 } } },
    ]);
    mocks.webhookFindMany.mockResolvedValue([{ eventId: "manual:oversold:payment-closed" }]);
    const html = renderToStaticMarkup(await BuyerOrdersPage());
    expect(html).toContain("已收款・商品已售完");
    expect(html).toContain("NT$500");
    expect(html).toContain("已退款（商品售完）");
    expect(html).toContain("已由金流退款");
  });
  it("fails safely when the browser has no order capability", async () => {
    mocks.resolveBuyerSupportGrants.mockResolvedValue([]);

    const html = renderToStaticMarkup(await BuyerOrdersPage());

    expect(html).toContain("找不到可查看的訂單");
    expect(html).toContain("不接受訂單編號或 Email 猜測查詢");
    expect(html).toContain('href="/support"');
  });
});
