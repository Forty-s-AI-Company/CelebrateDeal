import { describe, expect, it } from "vitest";
import {
  OVERSOLD_PROVIDER_REFUND_EVENT_PREFIX,
  resolvePaymentStatus,
  validatePaymentWebhookInvariants,
  type ExistingPaymentSnapshot,
} from "./payment-webhook-invariants";

function payment(overrides: Partial<ExistingPaymentSnapshot> = {}): ExistingPaymentSnapshot {
  return {
    status: "paid",
    grossAmountCents: 100_000,
    refundedAmountCents: 0,
    currency: "TWD",
    refunds: [],
    ...overrides,
  };
}

describe("payment webhook invariants", () => {
  it.each([
    ["paid", "failed", "paid"],
    ["partially_refunded", "failed", "partially_refunded"],
    ["partially_refunded", "paid", "partially_refunded"],
    ["refunded", "failed", "refunded"],
    ["refunded", "paid", "refunded"],
  ])("prevents %s from regressing on a late %s event", (current, eventType, expected) => {
    expect(resolvePaymentStatus(current, eventType as "paid" | "failed")).toBe(expected);
  });

  it("allows forward payment and refund transitions", () => {
    expect(resolvePaymentStatus("pending", "paid")).toBe("paid");
    // F-062: a dispute never becomes a payment status.
    for (const dispute of ["dispute_opened", "dispute_released", "dispute_lost"] as const) {
      expect(resolvePaymentStatus("pending", dispute)).toBe("pending");
      expect(resolvePaymentStatus("paid", dispute)).toBe("paid");
      expect(() => resolvePaymentStatus(null, dispute)).toThrow("dispute webhook 找不到既存付款交易。");
    }
    expect(resolvePaymentStatus("failed", "paid")).toBe("paid");
    expect(resolvePaymentStatus("paid", "partially_refunded")).toBe("partially_refunded");
    expect(resolvePaymentStatus("partially_refunded", "refunded")).toBe("refunded");
  });

  it("rejects a refund without an existing payment transaction", () => {
    expect(() => validatePaymentWebhookInvariants({
      eventId: "evt-refund",
      eventType: "refunded",
      refundAmountCents: 100_000,
    }, null)).toThrow("找不到既存付款交易");
  });

  it("rejects amount and currency mismatches", () => {
    expect(() => validatePaymentWebhookInvariants({
      eventId: "evt-paid",
      eventType: "paid",
      grossAmountCents: 99_999,
      refundAmountCents: 0,
    }, payment())).toThrow("金額");

    expect(() => validatePaymentWebhookInvariants({
      eventId: "evt-paid",
      eventType: "paid",
      currency: "USD",
      refundAmountCents: 0,
    }, payment())).toThrow("幣別");
  });

  it("rejects refunds that exceed or contradict the remaining refundable amount", () => {
    const partiallyRefunded = payment({
      status: "partially_refunded",
      refundedAmountCents: 40_000,
      refunds: [{ providerEventId: "evt-first", refundAmountCents: 40_000 }],
    });

    expect(() => validatePaymentWebhookInvariants({
      eventId: "evt-over",
      eventType: "partially_refunded",
      refundAmountCents: 70_000,
    }, partiallyRefunded)).toThrow("剩餘可退款額度");

    expect(() => validatePaymentWebhookInvariants({
      eventId: "evt-full",
      eventType: "refunded",
      refundAmountCents: 50_000,
    }, partiallyRefunded)).toThrow("必須等於");

    expect(() => validatePaymentWebhookInvariants({
      eventId: "evt-partial",
      eventType: "partially_refunded",
      refundAmountCents: 60_000,
    }, partiallyRefunded)).toThrow("部分退款");
  });

  it("allows an exact duplicate refund event but rejects a mutated duplicate", () => {
    const existing = payment({
      status: "partially_refunded",
      refundedAmountCents: 20_000,
      refunds: [{ providerEventId: "evt-refund", refundAmountCents: 20_000 }],
    });

    expect(validatePaymentWebhookInvariants({
      eventId: "evt-refund",
      eventType: "partially_refunded",
      refundAmountCents: 20_000,
    }, existing)).toMatchObject({ duplicateRefundEvent: true });

    expect(() => validatePaymentWebhookInvariants({
      eventId: "evt-refund",
      eventType: "partially_refunded",
      refundAmountCents: 30_000,
    }, existing)).toThrow("事件金額");
  });

  it("A9-01 review MINOR-3: PayUni's notice of a refund booked by the oversold provider-side close is a replay, not a failure", () => {
    const booked = payment({
      id: "payment-1",
      status: "refunded",
      refundedAmountCents: 100_000,
      refunds: [
        { providerEventId: "request-partial", refundAmountCents: 30_000, status: "processed" },
        { providerEventId: `${OVERSOLD_PROVIDER_REFUND_EVENT_PREFIX}payment-1`, refundAmountCents: 70_000, status: "processed" },
      ],
    });
    for (const eventType of ["refunded", "partially_refunded"] as const) {
      expect(validatePaymentWebhookInvariants({ eventId: "payuni-refund-late", eventType, refundAmountCents: 70_000 }, booked))
        .toEqual({ duplicateRefundEvent: true, remainingRefundableCents: 0 });
    }
    // Another amount is not that refund: nothing is left to refund, so it is still refused.
    expect(() => validatePaymentWebhookInvariants({ eventId: "payuni-refund-late", eventType: "refunded", refundAmountCents: 100_000 }, booked))
      .toThrow("不可退款");
    // Only the booking of this very payment counts, and only once the payment is fully refunded.
    expect(() => validatePaymentWebhookInvariants({ eventId: "payuni-refund-late", eventType: "refunded", refundAmountCents: 70_000 }, { ...booked, id: "payment-2" }))
      .toThrow("不可退款");
    expect(() => validatePaymentWebhookInvariants({ eventId: "payuni-refund-late", eventType: "refunded", refundAmountCents: 70_000 }, { ...booked, id: undefined }))
      .toThrow("不可退款");
    expect(validatePaymentWebhookInvariants(
      { eventId: "payuni-refund-late", eventType: "refunded", refundAmountCents: 70_000 },
      { ...booked, status: "partially_refunded", refundedAmountCents: 30_000 },
    )).toEqual({ duplicateRefundEvent: false, remainingRefundableCents: 70_000 });
  });

  it("rejects a duplicate whose partial/full event type conflicts with the current state", () => {
    const existing = payment({
      status: "partially_refunded",
      refundedAmountCents: 20_000,
      refunds: [{ providerEventId: "evt-refund", refundAmountCents: 20_000 }],
    });

    expect(() => validatePaymentWebhookInvariants({
      eventId: "evt-refund",
      eventType: "refunded",
      refundAmountCents: 20_000,
    }, existing)).toThrow("事件類型");
  });

  it.each(["reconcile:payuni:" + "c".repeat(64), `request:${"c".repeat(32)}`, `ambiguous:${"c".repeat(32)}`])(
    "A21-03: sends any other PayUni refund to manual review once a processed refund has only the local identity %s",
    (providerEventId) => {
      const existing = payment({
        status: "partially_refunded", refundedAmountCents: 20_000, providerName: "payuni", providerTradeNo: "trade",
        refunds: [{ providerEventId, refundAmountCents: 20_000, status: "processed" }],
      });
      const notice = { eventId: "close-1", eventType: "partially_refunded", refundAmountCents: 20_000 } as const;
      expect(() => validatePaymentWebhookInvariants(notice, existing)).toThrow("只有本地識別碼");
      // A refused request never refunded anything, and other providers do not use these identities.
      expect(validatePaymentWebhookInvariants(notice, { ...existing, refunds: [{ providerEventId, refundAmountCents: 20_000, status: "failed" }] }).duplicateRefundEvent).toBe(false);
      expect(validatePaymentWebhookInvariants(notice, { ...existing, providerName: "demo" }).duplicateRefundEvent).toBe(false);
      // A paid replay is not a refund.
      expect(validatePaymentWebhookInvariants({ eventId: "paid", eventType: "paid", refundAmountCents: 0 }, existing).duplicateRefundEvent).toBe(false);
    },
  );

  it("rejects a refund callback while a request reservation is pending", () => {
    const existing = payment({
      refunds: [{ providerEventId: `request:${"b".repeat(32)}`, refundAmountCents: 20_000, status: "pending" }],
    });

    expect(() => validatePaymentWebhookInvariants({
      eventId: "evt-callback",
      eventType: "partially_refunded",
      refundAmountCents: 20_000,
    }, existing)).toThrow("待處理退款");
  });
});
