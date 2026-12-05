import { describe, expect, it } from "vitest";

import {
  COMMERCE_ORDER_OVERSOLD_EVENT_TYPE,
  OVERSOLD_BUYER_PRESENTATION,
  OVERSOLD_MERCHANT_PRESENTATION,
  OVERSOLD_ORDER_EVENT_LABELS,
  orderOversoldPaymentState,
  oversoldOrderSelect,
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