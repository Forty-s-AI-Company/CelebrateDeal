import { describe, expect, it } from "vitest";

import {
  COMMERCE_ORDER_OVERSOLD_EVENT_TYPE,
  OVERSOLD_BUYER_PRESENTATION,
  OVERSOLD_MERCHANT_PRESENTATION,
  OVERSOLD_ORDER_EVENT_LABELS,
  orderOversoldPaymentState,
  oversoldOrderSelect,
  oversoldOrderView,
  oversoldRefundText,
  oversoldPaymentState,
} from "@/lib/oversold-payment-state";

describe("oversoldPaymentState (A7)", () => {
  it.each([
    ["expired", "paid", "pending_refund"],
    ["payment_failed", "partially_refunded", "pending_refund"],
    ["expired", "refunded", "refunded"],
  ] as const)("an %s order with the oversold event and a %s payment is %s", (orderStatus, paymentStatus, expected) => {
    expect(oversoldPaymentState({ orderStatus, hasOversoldEvent: true, paymentStatus })).toBe(expected);
  });

  it("is null without the event, for a fulfilled order, or without a collected payment", () => {
    expect(oversoldPaymentState({ orderStatus: "expired", hasOversoldEvent: false, paymentStatus: "paid" })).toBeNull();
    expect(oversoldPaymentState({ orderStatus: "paid", hasOversoldEvent: true, paymentStatus: "paid" })).toBeNull();
    expect(oversoldPaymentState({ orderStatus: "cancelled", hasOversoldEvent: true, paymentStatus: "paid" })).toBeNull();
    expect(oversoldPaymentState({ orderStatus: "expired", hasOversoldEvent: true, paymentStatus: "expired" })).toBeNull();
    expect(oversoldPaymentState({ orderStatus: "expired", hasOversoldEvent: true, paymentStatus: null })).toBeNull();
  });
});

describe("oversold presentation helpers (A7 PR ③)", () => {
  it("reads only the payment status and refunded amount, and binds the event filter to the vendor", () => {
    expect(oversoldOrderSelect("vendor-a")).toEqual({
      primaryPaymentTransaction: { select: { status: true, refundedAmountCents: true } },
      events: { where: { vendorId: "vendor-a", eventType: COMMERCE_ORDER_OVERSOLD_EVENT_TYPE }, take: 1, select: { id: true } },
    });
    expect(JSON.stringify(oversoldOrderSelect("vendor-a"))).not.toContain("metadata");
  });

  it("derives the state from an order read with the select", () => {
    expect(orderOversoldPaymentState({ status: "expired", events: [{ id: "e" }], primaryPaymentTransaction: { status: "paid" } })).toBe("pending_refund");
    expect(orderOversoldPaymentState({ status: "payment_failed", events: [{ id: "e" }], primaryPaymentTransaction: { status: "refunded" } })).toBe("refunded");
    expect(orderOversoldPaymentState({ status: "expired", events: [], primaryPaymentTransaction: { status: "paid" } })).toBeNull();
    expect(orderOversoldPaymentState({ status: "expired", primaryPaymentTransaction: null })).toBeNull();
    expect(orderOversoldPaymentState({ status: "expired", events: [{ id: "e" }], primaryPaymentTransaction: null })).toBeNull();
  });

  it("uses the agreed buyer and merchant wording", () => {
    expect(OVERSOLD_BUYER_PRESENTATION.pending_refund.label).toBe("已收款・商品已售完");
    expect(OVERSOLD_BUYER_PRESENTATION.pending_refund.message).toBe("我們已收到這筆款項，但商品在付款完成前已售完，這筆訂單不會出貨或開通。客服會與你聯絡並全額退款，請勿重新付款。");
    expect(OVERSOLD_BUYER_PRESENTATION.refunded.label).toBe("已退款（商品售完）");
    expect(OVERSOLD_MERCHANT_PRESENTATION.pending_refund).toEqual({ label: "超賣待處理", detail: "已收款、平台將退款，不需出貨", tone: "red" });
    expect(OVERSOLD_MERCHANT_PRESENTATION.refunded).toMatchObject({ label: "超賣已退款", tone: "gray" });
    expect(Object.keys(OVERSOLD_ORDER_EVENT_LABELS).sort()).toEqual(["payment.oversold", "refund.oversold"]);
  });
});

describe("oversold state after a provider-side refund (A7 PR ③ review M-2)", () => {
  it("is refunded when the work item was closed as refunded at the provider, pending otherwise", () => {
    expect(oversoldPaymentState({ orderStatus: "expired", hasOversoldEvent: true, paymentStatus: "paid", closedAtProvider: true })).toBe("refunded");
    expect(oversoldPaymentState({ orderStatus: "expired", hasOversoldEvent: true, paymentStatus: "partially_refunded", closedAtProvider: true })).toBe("refunded");
    expect(oversoldPaymentState({ orderStatus: "expired", hasOversoldEvent: true, paymentStatus: "paid", closedAtProvider: false })).toBe("pending_refund");
    // The closure never makes an order without the event, or a fulfilled order, oversold.
    expect(oversoldPaymentState({ orderStatus: "expired", hasOversoldEvent: false, paymentStatus: "paid", closedAtProvider: true })).toBeNull();
    expect(oversoldPaymentState({ orderStatus: "paid", hasOversoldEvent: true, paymentStatus: "paid", closedAtProvider: true })).toBeNull();
  });

  it("shows the platform refund amount, or 已由金流退款 for a provider-side refund", () => {
    const order = { status: "expired", events: [{ id: "e" }] };
    const partial = oversoldOrderView({ ...order, primaryPaymentTransaction: { status: "partially_refunded", refundedAmountCents: 4_000 } });
    expect(partial).toEqual({ state: "pending_refund", refund: { kind: "platform", cents: 4_000 } });
    expect(oversoldRefundText(partial!, (cents) => `NT$${cents / 100}`)).toBe("NT$40");

    const provider = oversoldOrderView({ ...order, primaryPaymentTransaction: { status: "paid", refundedAmountCents: 0 } }, true);
    expect(provider).toEqual({ state: "refunded", refund: { kind: "provider" } });
    expect(oversoldRefundText(provider!, () => "unused")).toBe("已由金流退款");

    // A full platform refund keeps its amount even if the item was also closed at the provider.
    expect(oversoldOrderView({ ...order, primaryPaymentTransaction: { status: "refunded", refundedAmountCents: 10_000 } }, true))
      .toEqual({ state: "refunded", refund: { kind: "platform", cents: 10_000 } });
    expect(oversoldOrderView({ status: "expired", events: [], primaryPaymentTransaction: { status: "paid", refundedAmountCents: 0 } }, true)).toBeNull();
  });
});