import { describe, expect, it, vi } from "vitest";

import {
  nextSettlementMonthKey,
  openCarrySourceMonths,
  OPEN_OVERSOLD_LOCK_SCAN_LIMIT,
  openOversoldRefundsBlockingLock,
  oversoldRefundsBlockingLock,
  SettlementCarrySourceOpenError,
  SettlementInputsChangedError,
  SettlementMonthNotEndedError,
  settlementLockErrorCode,
  settlementLockErrorRedirect,
  SettlementOversoldRefundPendingError,
  splitNetPayable,
} from "@/lib/settlement-period";
import { SettlementStreamUsageError } from "@/lib/stream-usage-reconciliation";

describe("settlementLockErrorCode (F-039, A9-01)", () => {
  const month = { vendorId: "vendor-a", monthKey: "2026-11" };

  it("maps only the lock refusals to their settlements page codes", () => {
    expect(settlementLockErrorCode(new SettlementInputsChangedError())).toBe("stale_settlement");
    expect(settlementLockErrorCode(new SettlementOversoldRefundPendingError())).toBe("oversold_refund_pending");
    expect(settlementLockErrorCode(new SettlementMonthNotEndedError())).toBe("month_not_ended");
    expect(settlementLockErrorCode(new SettlementCarrySourceOpenError())).toBe("carry_source_unlocked");
    expect(settlementLockErrorCode(new SettlementStreamUsageError("stream_reconciliation_required", month))).toBe("stream_reconciliation_required");
    expect(settlementLockErrorCode(new SettlementStreamUsageError("stream_usage_changed", month))).toBe("stream_usage_changed");
    expect(settlementLockErrorCode(new Error("oversold_refund_pending"))).toBeNull();
    expect(settlementLockErrorCode("stale_settlement")).toBeNull();
  });

  it("returns to the settlements page; an oversold refusal also names the settlement (review MINOR-1)", () => {
    expect(settlementLockErrorRedirect(new SettlementInputsChangedError(), "settlement-1")).toBe("/admin/billing/settlements?error=stale_settlement");
    expect(settlementLockErrorRedirect(new SettlementMonthNotEndedError(), "settlement-1")).toBe("/admin/billing/settlements?error=month_not_ended");
    expect(settlementLockErrorRedirect(new SettlementOversoldRefundPendingError(), "settlement-1"))
      .toBe("/admin/billing/settlements?error=oversold_refund_pending&settlement=settlement-1");
    expect(settlementLockErrorRedirect(new SettlementCarrySourceOpenError(), "settlement-1"))
      .toBe("/admin/billing/settlements?error=carry_source_unlocked&settlement=settlement-1");
    // A21-16: finance goes on with the same merchant and month, or generates that settlement again.
    expect(settlementLockErrorRedirect(new SettlementStreamUsageError("stream_reconciliation_required", month), "settlement-1"))
      .toBe("/admin/billing/settlements?error=stream_reconciliation_required&vendor=vendor-a&month=2026-11");
    expect(settlementLockErrorRedirect(new SettlementStreamUsageError("stream_usage_changed", month), "settlement-1"))
      .toBe("/admin/billing/settlements?error=stream_usage_changed&settlement=settlement-1");
    // The id is encoded, never spliced into the address as is.
    expect(settlementLockErrorRedirect(new SettlementOversoldRefundPendingError(), "a&b=c"))
      .toBe("/admin/billing/settlements?error=oversold_refund_pending&settlement=a%26b%3Dc");
    expect(settlementLockErrorRedirect(new Error("other"), "settlement-1")).toBe("/admin/billing/settlements");
  });
});

describe("openCarrySourceMonths (A20-11 round 2)", () => {
  it("names only the earlier months that still carry a balance into this one and are not locked", async () => {
    const carries = vi.fn().mockResolvedValue([{ sourceMonthKey: "2026-08" }, { sourceMonthKey: "2026-09" }, { sourceMonthKey: "2026-10" }]);
    const locked = vi.fn().mockResolvedValue([{ monthKey: "2026-09" }]);
    const tx = { settlementAdjustmentLedgerEntry: { findMany: carries }, settlement: { findMany: locked } } as never;

    await expect(openCarrySourceMonths(tx, { vendorId: "vendor-a", monthKey: "2026-11" })).resolves.toEqual(["2026-08", "2026-10"]);
    expect(carries).toHaveBeenCalledWith(expect.objectContaining({
      where: { vendorId: "vendor-a", kind: "negative_balance_carry_forward", targetMonthKey: "2026-11", amountCents: { not: 0 } },
    }));
    expect(locked).toHaveBeenCalledWith(expect.objectContaining({
      where: { vendorId: "vendor-a", monthKey: { in: ["2026-08", "2026-09", "2026-10"] }, lockedAt: { not: null } },
    }));
  });
});

describe("oversold refunds blocking a lock (A9-01)", () => {
  const settlement = { vendorId: "vendor-a", monthKey: "2026-11" };

  function fakeTx(eventCount: number, collectedLaterIds: string[] = []) {
    const events = Array.from({ length: eventCount }, (_, index) => ({ id: `event-${index}`, eventId: `manual:oversold:payment-${index}` }));
    const findMany = vi.fn(async ({ take }: { take: number }) => events.slice(0, take));
    const paymentFindMany = vi.fn(async () => collectedLaterIds.map((id) => ({ id })));
    return { tx: { webhookEvent: { findMany }, paymentTransaction: { findMany: paymentFindMany } } as never, findMany, paymentFindMany };
  }

  it("lists every open work item except payments collected after the month, bound to the vendor", async () => {
    const { tx, findMany, paymentFindMany } = fakeTx(3, ["payment-2"]);
    await expect(oversoldRefundsBlockingLock(tx, settlement)).resolves.toEqual({
      items: [
        { webhookEventId: "event-0", paymentTransactionId: "payment-0" },
        { webhookEventId: "event-1", paymentTransactionId: "payment-1" },
      ],
      scanLimitReached: false,
    });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ vendorId: "vendor-a" }), take: OPEN_OVERSOLD_LOCK_SCAN_LIMIT }));
    expect(paymentFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { vendorId: "vendor-a", id: { in: ["payment-0", "payment-1", "payment-2"] }, occurredAt: { gte: new Date("2026-12-01T00:00:00.000Z") } },
    }));
    await expect(openOversoldRefundsBlockingLock(tx, settlement)).resolves.toBe(2);
  });

  it("fails closed at the scan limit, even when every read payment was collected later (review NIT-2)", async () => {
    const later = Array.from({ length: OPEN_OVERSOLD_LOCK_SCAN_LIMIT }, (_, index) => `payment-${index}`);
    const { tx } = fakeTx(OPEN_OVERSOLD_LOCK_SCAN_LIMIT, later);
    await expect(oversoldRefundsBlockingLock(tx, settlement)).resolves.toEqual({ items: [], scanLimitReached: true });
    await expect(openOversoldRefundsBlockingLock(tx, settlement)).resolves.toBe(OPEN_OVERSOLD_LOCK_SCAN_LIMIT);
  });

  it("does not block without open work items", async () => {
    const { tx, paymentFindMany } = fakeTx(0);
    await expect(openOversoldRefundsBlockingLock(tx, settlement)).resolves.toBe(0);
    expect(paymentFindMany).not.toHaveBeenCalled();
  });
});

describe("splitNetPayable (F-039, review m-1)", () => {
  it.each([
    // payable, adjustment, payout, carry
    [1_000, 0, 1_000, 0],
    [-1_000, 0, 0, -1_000],
    // A negative adjustment approved earlier may only reduce the payout to 0.
    [500, -800, 0, 0],
    [-1_000, -100, 0, -1_000],
    // A positive adjustment may reduce or clear a carry.
    [-1_000, 300, 0, -700],
    [-1_000, 1_500, 500, 0],
  ])("payable %i with adjustment %i pays %i and carries %i", (payable, adjustment, payout, carry) => {
    expect(splitNetPayable(payable, adjustment)).toEqual({ finalPayoutAmountCents: payout, carriedOutCents: carry });
  });

  it("rolls the month over the year end", () => {
    expect(nextSettlementMonthKey("2026-12")).toBe("2027-01");
    expect(() => nextSettlementMonthKey("bad")).toThrow("invalid_month");
  });
});
