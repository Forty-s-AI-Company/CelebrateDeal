import { describe, expect, it, vi } from "vitest";

import { loadOversoldRefundDefaults, oversoldRefundDefaults } from "@/lib/oversold-refund-prefill";

const payment = { grossAmountCents: 120_000, refundedAmountCents: 0, gatewayFeeCents: 3_383, platformFeeCents: 1_200 };

describe("oversold refund defaults (A7 PR ③ review M-1)", () => {
  it("returns the remaining amount and both remaining fees to the merchant", () => {
    expect(oversoldRefundDefaults(payment, { gatewayFeeRefundCents: 0, platformFeeRefundCents: 0 }))
      .toEqual({ refundAmount: "1200", gatewayFeeRefund: "33.83", platformFeeRefund: "12" });
    expect(oversoldRefundDefaults({ ...payment, refundedAmountCents: 20_000 }, { gatewayFeeRefundCents: 1_000, platformFeeRefundCents: 200 }))
      .toEqual({ refundAmount: "1000", gatewayFeeRefund: "23.83", platformFeeRefund: "10" });
  });

  it("never pre-fills a negative fee or a non-whole refund amount", () => {
    expect(oversoldRefundDefaults({ ...payment, refundedAmountCents: 50 }, { gatewayFeeRefundCents: 9_999, platformFeeRefundCents: 1_200 }))
      .toEqual({ refundAmount: undefined, gatewayFeeRefund: "0", platformFeeRefund: "0" });
    expect(oversoldRefundDefaults({ ...payment, refundedAmountCents: 120_000 }, { gatewayFeeRefundCents: 0, platformFeeRefundCents: 0 }).refundAmount).toBeUndefined();
  });

  it("pre-fills only payments with an open work item of their own vendor, from processed refunds", async () => {
    const db = {
      webhookEvent: { findMany: vi.fn().mockResolvedValue([{ eventId: "manual:oversold:payment-a" }]) },
      refundRecord: { groupBy: vi.fn().mockResolvedValue([{ paymentTransactionId: "payment-a", _sum: { gatewayFeeRefundCents: 383, platformFeeRefundCents: null } }]) },
    };
    const result = await loadOversoldRefundDefaults(db as never, [
      { id: "payment-a", vendorId: "vendor-a", ...payment },
      { id: "payment-b", vendorId: "vendor-b", ...payment },
    ]);
    expect(db.webhookEvent.findMany).toHaveBeenCalledWith({
      where: {
        status: "needs_manual_reconciliation",
        OR: [
          { vendorId: "vendor-a", eventId: { in: ["manual:oversold:payment-a"] } },
          { vendorId: "vendor-b", eventId: { in: ["manual:oversold:payment-b"] } },
        ],
      },
      select: { eventId: true },
    });
    expect(db.refundRecord.groupBy).toHaveBeenCalledWith(expect.objectContaining({
      where: { vendorId: { in: ["vendor-a"] }, paymentTransactionId: { in: ["payment-a"] }, status: "processed" },
    }));
    expect([...result]).toEqual([["payment-a", { refundAmount: "1200", gatewayFeeRefund: "30", platformFeeRefund: "12" }]]);
  });

  it("queries nothing for no payments", async () => {
    const db = { webhookEvent: { findMany: vi.fn() }, refundRecord: { groupBy: vi.fn() } };
    expect((await loadOversoldRefundDefaults(db as never, [])).size).toBe(0);
    expect(db.webhookEvent.findMany).not.toHaveBeenCalled();
  });
});
