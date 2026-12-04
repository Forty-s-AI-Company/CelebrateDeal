import { describe, expect, it } from "vitest";

import { oversoldPaymentState } from "@/lib/oversold-payment-state";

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
