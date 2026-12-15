import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requireVendorManagerMember: vi.fn(), findMany: vi.fn(), webhookFindMany: vi.fn() }));
vi.mock("@/lib/auth", () => ({ requireVendorManagerMember: mocks.requireVendorManagerMember }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ commerceOrder: { findMany: mocks.findMany }, webhookEvent: { findMany: mocks.webhookFindMany } }) }));

import OrdersPage from "./page";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireVendorManagerMember.mockResolvedValue({ vendor: { id: "vendor-1" } });
  mocks.findMany.mockResolvedValue([]);
  mocks.webhookFindMany.mockResolvedValue([]);
});

describe("/orders product filter", () => {
  it("keeps the product filter tenant-scoped and within canonical order items", async () => {
    await OrdersPage({ searchParams: Promise.resolve({ productId: "product-1", status: "paid" }) });
    expect(mocks.requireVendorManagerMember).toHaveBeenCalledWith("/orders");
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { vendorId: "vendor-1", status: "paid", items: { some: { productId: "product-1" } } } }));
  });

  it("drops malformed product identifiers", async () => {
    await OrdersPage({ searchParams: Promise.resolve({ productId: "../../other" }) });
    expect(mocks.findMany.mock.calls[0][0].where).toEqual({ vendorId: "vendor-1" });
  });
});

function listedOrder(overrides: Record<string, unknown>) {
  return {
    id: "order-1", vendorId: "vendor-1", primaryPaymentTransactionId: "payment-1", orderNumber: "CD-OVERSOLD-1", status: "expired", currency: "TWD", totalAmountCents: 120000,
    buyerMaskedName: "王＊明", buyerMaskedEmail: "b***@example.test", createdAt: new Date("2026-12-05T00:00:00.000Z"),
    items: [{ id: "item-1", productName: "限量課程", quantity: 1, fulfillmentType: "course" }],
    events: [], primaryPaymentTransaction: { status: "expired", refundedAmountCents: 0 },
    ...overrides,
  };
}

describe("/orders oversold presentation (A7 PR ③)", () => {
  it("reads the oversold event and the payment status bound to the current vendor", async () => {
    await OrdersPage({});
    const call = mocks.findMany.mock.calls[0][0];
    expect(call.include.events).toEqual({ where: { vendorId: "vendor-1", eventType: "payment.oversold" }, take: 1, select: { id: true } });
    expect(call.include.primaryPaymentTransaction).toEqual({ select: { status: true, refundedAmountCents: true } });
  });

  it("filters to paid-but-sold-out orders with every relation bound to the current vendor", async () => {
    await OrdersPage({ searchParams: Promise.resolve({ status: "oversold" }) });
    expect(mocks.findMany.mock.calls[0][0].where).toEqual({
      vendorId: "vendor-1",
      // A8-04: a cancelled order paid afterwards is the same refund work.
      status: { in: ["expired", "payment_failed", "cancelled"] },
      events: { some: { vendorId: "vendor-1", eventType: "payment.oversold" } },
      primaryPaymentTransaction: { is: { vendorId: "vendor-1", status: { in: ["paid", "partially_refunded"] } } },
    });
  });

  it("leaves work items closed as refunded at the provider out of the 超賣待處理 filter (review M-2)", async () => {
    mocks.webhookFindMany.mockResolvedValue([{ eventId: "manual:oversold:payment-closed" }]);
    await OrdersPage({ searchParams: Promise.resolve({ status: "oversold" }) });
    expect(mocks.webhookFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        status: "manual_reconciliation_resolved",
        errorMessage: "Closed manually by platform finance (refunded_at_provider)",
        vendorId: "vendor-1",
        eventId: { startsWith: "manual:oversold:" },
      },
      select: { eventId: true },
    }));
    expect(mocks.findMany.mock.calls[0][0].where.primaryPaymentTransaction).toEqual({
      is: { vendorId: "vendor-1", status: { in: ["paid", "partially_refunded"] }, id: { notIn: ["payment-closed"] } },
    });
  });

  it("shows 超賣待處理 (red) and 超賣已退款 (gray) instead of the expired label", async () => {
    mocks.findMany.mockResolvedValue([
      listedOrder({ id: "order-pending", events: [{ id: "event-1" }], primaryPaymentTransaction: { status: "paid", refundedAmountCents: 0 } }),
      listedOrder({ id: "order-refunded", orderNumber: "CD-OVERSOLD-2", events: [{ id: "event-2" }], primaryPaymentTransaction: { status: "refunded", refundedAmountCents: 120000 } }),
      listedOrder({ id: "order-expired", orderNumber: "CD-EXPIRED-3" }),
      listedOrder({ id: "order-closed", orderNumber: "CD-OVERSOLD-4", primaryPaymentTransactionId: "payment-closed", events: [{ id: "event-4" }], primaryPaymentTransaction: { status: "paid", refundedAmountCents: 0 } }),
      listedOrder({ id: "order-partial", orderNumber: "CD-OVERSOLD-5", primaryPaymentTransactionId: "payment-partial", events: [{ id: "event-5" }], primaryPaymentTransaction: { status: "partially_refunded", refundedAmountCents: 40000 } }),
    ]);
    mocks.webhookFindMany.mockResolvedValue([{ eventId: "manual:oversold:payment-closed" }]);
    const html = renderToStaticMarkup(await OrdersPage({}));
    expect(html).toMatch(/<span class="[^"]*text-red-700[^"]*">超賣待處理<\/span>/u);
    expect(html).toContain("已收款、平台將退款，不需出貨");
    expect(html.match(/<span class="[^"]*text-slate-600[^"]*">超賣已退款<\/span>/gu)).toHaveLength(2);
    // Pending: the fully waiting order and the partially refunded one.
    expect(html.match(/<span class="[^"]*text-red-700[^"]*">超賣待處理<\/span>/gu)).toHaveLength(2);
    expect(html.match(/付款逾期<\/span>/gu)).toHaveLength(1);
    expect(html).toContain('<option value="oversold">超賣待處理</option>');
  });
});

describe("/orders CSV export control (WO-D1)", () => {
  it("submits the current filters to the export route and shows the personal-data notice", async () => {
    const html = renderToStaticMarkup(await OrdersPage({ searchParams: Promise.resolve({ status: "paid", q: "CD-1", productId: "product-1" }) }));
    expect(html).toContain('action="/orders/export"');
    expect(html).toContain('<input type="hidden" name="status" value="paid"/>');
    expect(html).toContain('<input type="hidden" name="q" value="CD-1"/>');
    expect(html).toContain('<input type="hidden" name="productId" value="product-1"/>');
    expect(html).toContain("匯出內容含個人資料，請妥善保管；此動作會被記錄。");
    expect(html).toContain('name="from"');
    expect(html).toContain('name="to"');
    // The mocked actor has no fresh verification: the step-up notice shows first.
    expect(html).toContain("需要驗證");
  });

  it("drops empty filters instead of sending blank parameters", async () => {
    const html = renderToStaticMarkup(await OrdersPage({}));
    expect(html).not.toContain('type="hidden" name="status"');
    expect(html).not.toContain('type="hidden" name="productId"');
  });
});