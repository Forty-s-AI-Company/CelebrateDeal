import type { Prisma, Settlement } from "@prisma/client";

import { monthRange, SETTLEMENT_REVENUE_TRANSACTION_WHERE } from "@/lib/billing";
import { readCourseSharesOfMonth, withheldPromoterShareCents } from "@/lib/course-share-month";
import { ledgerCentsToNumber } from "@/lib/ledger-cents";
import { isSettlementRevenuePayment, SETTLED_PAYMENT_STATUSES, settlementMonthPaymentWhere, utcMonthKey } from "@/lib/settlement-month-scope";
import { courseSharePayerOf, platformCollects, settlementMonthPlan } from "@/lib/settlement-plan";
import {
  OVERSOLD_RECONCILIATION_EVENT_PREFIX,
  openOversoldReconciliationWhere,
} from "@/lib/payment-webhook-manual-reconciliation";
import { SettlementStreamUsageError } from "@/lib/stream-usage-reconciliation";

/**
 * F-039 / B03-03 (owner decision D-32): which settlement month a refund
 * belongs to, and how a negative month carries into the next one.
 *
 * - A refund's month is the server time the refund completed (UTC, the same
 *   calendar as monthRange), never a form value or a provider timestamp.
 *   If that month's settlement is already locked, the refund moves to the
 *   next unlocked month, so a locked settlement never misses a refund.
 * - A month whose payable is negative pays out 0 and writes the shortfall to
 *   SettlementAdjustmentLedgerEntry for the next unlocked month, which
 *   deducts it. Nothing is truncated to zero.
 * - A20-11: a buyer payment follows the same rule. Booked after its own month
 *   was locked, it is settled in the next unlocked month
 *   (PaymentTransaction.settlementMonthKey); occurredAt keeps the real time.
 * - Locking re-reads the payments, refunds and carries the settlement was
 *   computed from; anything that changed since requires a regeneration first.
 *   A month can be locked only after it ended (UTC).
 */
type SettlementPeriodDb = Pick<Prisma.TransactionClient, "settlement">;
type CarryForwardDb = Pick<Prisma.TransactionClient, "settlement" | "settlementAdjustmentLedgerEntry">;
type LockInputsDb = Pick<Prisma.TransactionClient, "refundRecord" | "settlementAdjustmentLedgerEntry">;
type LockGuardDb = LockInputsDb & Pick<Prisma.TransactionClient, "webhookEvent" | "paymentTransaction" | "settlement" | "vendorSubscription" | "$queryRaw">;

export const NEGATIVE_BALANCE_CARRY_FORWARD = "negative_balance_carry_forward";

export const settlementMonthKeyOf = utcMonthKey;

export function nextSettlementMonthKey(monthKey: string) {
  const [year, month] = monthKey.split("-").map((part) => Number.parseInt(part, 10));
  if (year === undefined || month === undefined || !Number.isInteger(year) || !Number.isInteger(month)) {
    throw new Error("invalid_month");
  }
  return settlementMonthKeyOf(new Date(Date.UTC(year, month, 1)));
}

/** The first month at or after fromMonthKey whose settlement is not locked. */
export async function firstOpenSettlementMonthKey(db: SettlementPeriodDb, vendorId: string, fromMonthKey: string) {
  const locked = await db.settlement.findMany({
    where: { vendorId, monthKey: { gte: fromMonthKey }, lockedAt: { not: null } },
    select: { monthKey: true },
  });
  const lockedMonths = new Set(locked.map((settlement) => settlement.monthKey));
  let monthKey = fromMonthKey;
  while (lockedMonths.has(monthKey)) monthKey = nextSettlementMonthKey(monthKey);
  return monthKey;
}

/** Call inside the transaction that marks the refund processed. */
export function refundSettlementMonthKey(db: SettlementPeriodDb, vendorId: string, completedAt: Date) {
  return firstOpenSettlementMonthKey(db, vendorId, settlementMonthKeyOf(completedAt));
}

/**
 * A20-11: the month that settles a buyer payment whose own month is already
 * locked, or null when its own month still settles it. Call inside the
 * Serializable transaction that books the payment as paid: it reads the lock
 * that assertSettlementLockable's transaction writes, and that transaction
 * reads the payments this one writes, so when both overlap PostgreSQL aborts
 * one of them and the payment ends up in exactly one month.
 */
export async function latePaymentSettlementMonthKey(db: SettlementPeriodDb, vendorId: string, paidAt: Date) {
  const paidMonthKey = settlementMonthKeyOf(paidAt);
  const monthKey = await firstOpenSettlementMonthKey(db, vendorId, paidMonthKey);
  return monthKey === paidMonthKey ? null : monthKey;
}

/**
 * The column to write with a payment event: set once, when a merchant revenue
 * payment becomes paid. Redeliveries, refunds and disputes never move it.
 */
export async function settlementMonthOfBookedPayment(
  tx: SettlementPeriodDb,
  payment: Parameters<typeof isSettlementRevenuePayment>[0] & { vendorId: string; status: string },
  nextStatus: string,
  paidAt: Date,
) {
  if (nextStatus !== "paid" || SETTLED_PAYMENT_STATUSES.includes(payment.status) || !isSettlementRevenuePayment(payment)) return {};
  return { settlementMonthKey: await latePaymentSettlementMonthKey(tx, payment.vendorId, paidAt) };
}

export class SettlementCarryForwardError extends Error {
  readonly code = "carry_forward_target_locked" as const;

  constructor() {
    super("carry_forward_target_locked");
    this.name = "SettlementCarryForwardError";
  }
}

/**
 * Review m-1: a manual negative adjustment can reduce the payout to 0 but
 * never creates or deepens a carry, also when a later regeneration shrinks
 * the payable under an adjustment approved earlier. A positive adjustment
 * may reduce a carry.
 */
export function splitNetPayable(payableCents: number, adjustmentCents: number) {
  const netCents = payableCents + adjustmentCents;
  return {
    finalPayoutAmountCents: Math.max(0, netCents),
    carriedOutCents: adjustmentCents < 0 ? Math.min(0, payableCents) : Math.min(0, netCents),
  };
}

/**
 * Split a month's net payable into a payout (>= 0) and a carry (<= 0), and
 * keep the single ledger row of this source month in step. Must run in the
 * same Serializable transaction that writes the settlement.
 */
export async function settleNetPayable(
  tx: CarryForwardDb,
  input: { vendorId: string; monthKey: string; payableCents: number; adjustmentCents: number },
) {
  const { carriedOutCents, finalPayoutAmountCents } = splitNetPayable(input.payableCents, input.adjustmentCents);
  const existing = await tx.settlementAdjustmentLedgerEntry.findUnique({
    where: {
      vendorId_kind_sourceMonthKey: {
        vendorId: input.vendorId,
        kind: NEGATIVE_BALANCE_CARRY_FORWARD,
        sourceMonthKey: input.monthKey,
      },
    },
  });

  if (existing) {
    // F-068: the ledger column is BigInt; compare exact numbers.
    const existingCents = ledgerCentsToNumber(existing.amountCents);
    if (existingCents !== carriedOutCents) {
      const targetLocked = await tx.settlement.findFirst({
        where: { vendorId: input.vendorId, monthKey: existing.targetMonthKey, lockedAt: { not: null } },
        select: { id: true },
      });
      // A locked month already deducted this carry; changing it would pay
      // out or deduct the difference twice. Only an unused row may move.
      if (targetLocked && existingCents !== 0) throw new SettlementCarryForwardError();
      await tx.settlementAdjustmentLedgerEntry.update({
        where: { id: existing.id },
        data: {
          amountCents: carriedOutCents,
          ...(targetLocked ? {
            targetMonthKey: await firstOpenSettlementMonthKey(tx, input.vendorId, nextSettlementMonthKey(input.monthKey)),
          } : {}),
        },
      });
    }
  } else if (carriedOutCents < 0) {
    await tx.settlementAdjustmentLedgerEntry.create({
      data: {
        vendorId: input.vendorId,
        kind: NEGATIVE_BALANCE_CARRY_FORWARD,
        sourceMonthKey: input.monthKey,
        targetMonthKey: await firstOpenSettlementMonthKey(tx, input.vendorId, nextSettlementMonthKey(input.monthKey)),
        amountCents: carriedOutCents,
      },
    });
  }

  return { finalPayoutAmountCents, carriedOutCents };
}

export async function carriedIntoMonthCents(db: Pick<Prisma.TransactionClient, "settlementAdjustmentLedgerEntry">, vendorId: string, monthKey: string) {
  const carried = await db.settlementAdjustmentLedgerEntry.aggregate({
    where: { vendorId, targetMonthKey: monthKey },
    _sum: { amountCents: true },
  });
  return ledgerCentsToNumber(carried._sum.amountCents ?? 0);
}

export class SettlementInputsChangedError extends Error {
  readonly code = "stale_settlement" as const;

  constructor() {
    super("stale_settlement");
    this.name = "SettlementInputsChangedError";
  }
}

/**
 * Lock-time check: the refunds and carries booked into this month must equal
 * what the settlement was computed from. Run inside a Serializable lock
 * transaction so a concurrent refund either commits first (and fails this
 * check) or observes the lock and books itself into the next month.
 */
export async function assertSettlementInputsUnchanged(
  tx: LockInputsDb,
  settlement: Pick<Settlement, "vendorId" | "monthKey"> & {
    refundAmountCents: Settlement["refundAmountCents"] | number;
    carriedInCents: Settlement["carriedInCents"] | number;
  },
) {
  const [refunds, carriedInCents] = await Promise.all([
    tx.refundRecord.aggregate({
      where: {
        vendorId: settlement.vendorId,
        monthKey: settlement.monthKey,
        status: "processed",
        paymentTransaction: SETTLEMENT_REVENUE_TRANSACTION_WHERE,
      },
      _sum: { refundAmountCents: true },
    }),
    carriedIntoMonthCents(tx, settlement.vendorId, settlement.monthKey),
  ]);
  if ((refunds._sum.refundAmountCents ?? 0) !== ledgerCentsToNumber(settlement.refundAmountCents)
    || carriedInCents !== ledgerCentsToNumber(settlement.carriedInCents)) {
    throw new SettlementInputsChangedError();
  }
}

type LockedAmounts = Record<
  "grossRevenueCents" | "refundAmountCents" | "payoutableAmountCents" | "carriedInCents" | "paymentGatewayFeeCents" | "transactionServiceFeeCents" | "coursePromoterShareCents",
  bigint | number
> & Pick<Settlement, "coursePromoterPayer">;

/**
 * A20-11: the payments of this month, and the fees recorded on them, must be
 * the ones the draft added up; a payment booked in between would otherwise be
 * in no settlement. Two aggregate reads, whatever the number of payments. The
 * settlement stores no payment count, so the draft's own totals are compared:
 * gross before refunds, and the untruncated net (the stored fee columns are
 * cut at 0). Whether the month pays its net out comes from the plan that
 * covered it, never from the draft's own zeros (review MINOR-3): a
 * merchant-collected (byo) month must have paid out nothing but the students'
 * course shares it gives back. Those shares, and who pays them, must be the
 * draft's as well (A22-06). Returns the shares, so the lock pays exactly them.
 */
async function assertSettlementPaymentsUnchanged(
  tx: Pick<Prisma.TransactionClient, "paymentTransaction" | "refundRecord" | "vendorSubscription" | "$queryRaw">,
  settlement: Pick<Settlement, "vendorId" | "monthKey"> & LockedAmounts,
) {
  const { vendorId, monthKey } = settlement;
  const range = monthRange(monthKey);
  const [plan, payments, refunds, courseShares] = await Promise.all([
    settlementMonthPlan(tx, vendorId, range),
    tx.paymentTransaction.aggregate({
      where: {
        vendorId,
        status: { in: SETTLED_PAYMENT_STATUSES },
        AND: [SETTLEMENT_REVENUE_TRANSACTION_WHERE, settlementMonthPaymentWhere(monthKey, range)],
      },
      _sum: { grossAmountCents: true, gatewayFeeCents: true, platformFeeCents: true },
    }),
    tx.refundRecord.aggregate({
      where: { vendorId, monthKey, status: "processed", paymentTransaction: SETTLEMENT_REVENUE_TRANSACTION_WHERE },
      _sum: { gatewayFeeRefundCents: true, platformFeeRefundCents: true },
    }),
    readCourseSharesOfMonth(tx, { vendorId, monthKey }),
  ]);
  const amount = (field: Exclude<keyof LockedAmounts, "coursePromoterPayer">) => ledgerCentsToNumber(settlement[field]);
  if ((payments._sum.grossAmountCents ?? 0) !== amount("grossRevenueCents") + amount("refundAmountCents")) {
    throw new SettlementInputsChangedError();
  }
  const settledNetCents = amount("payoutableAmountCents") - amount("carriedInCents");
  const feeCents = (payments._sum.gatewayFeeCents ?? 0) - (refunds._sum.gatewayFeeRefundCents ?? 0)
    + (payments._sum.platformFeeCents ?? 0) - (refunds._sum.platformFeeRefundCents ?? 0);
  const withheldCents = withheldPromoterShareCents(courseShares);
  const netCents = (platformCollects(plan) ? amount("grossRevenueCents") - feeCents : 0) - withheldCents;
  if (settledNetCents !== netCents) throw new SettlementInputsChangedError();
  // A draft written before A22-06 names no payer; it can only be locked while there is no course share in it.
  const coursePromoterPayer = courseSharePayerOf(plan);
  if (withheldCents !== amount("coursePromoterShareCents")
    || (settlement.coursePromoterPayer !== coursePromoterPayer && (settlement.coursePromoterPayer !== null || courseShares.length > 0))) {
    throw new SettlementInputsChangedError();
  }
  return { courseShares, coursePromoterPayer };
}

export class SettlementCarrySourceOpenError extends Error {
  readonly code = "carry_source_unlocked" as const;

  constructor() {
    super("carry_source_unlocked");
    this.name = "SettlementCarrySourceOpenError";
  }
}

/**
 * A20-11 round 2 (review MAJOR-1, case 3): the earlier months, oldest first,
 * whose negative balance this month deducts while they are not locked yet.
 * Locking this month first would freeze a deduction its source could still
 * change, and the source could then never be generated again
 * (`carry_forward_target_locked`). The settlements page lists them.
 */
export async function openCarrySourceMonths(
  tx: Pick<Prisma.TransactionClient, "settlement" | "settlementAdjustmentLedgerEntry">,
  settlement: Pick<Settlement, "vendorId" | "monthKey">,
) {
  const carries = await tx.settlementAdjustmentLedgerEntry.findMany({
    where: { vendorId: settlement.vendorId, kind: NEGATIVE_BALANCE_CARRY_FORWARD, targetMonthKey: settlement.monthKey, amountCents: { not: 0 } },
    select: { sourceMonthKey: true },
    orderBy: { sourceMonthKey: "asc" },
  });
  if (carries.length === 0) return [];
  const sources = carries.map((carry) => carry.sourceMonthKey);
  const locked = await tx.settlement.findMany({
    where: { vendorId: settlement.vendorId, monthKey: { in: sources }, lockedAt: { not: null } },
    select: { monthKey: true },
  });
  const lockedMonths = new Set(locked.map((source) => source.monthKey));
  return sources.filter((monthKey) => !lockedMonths.has(monthKey));
}

export class SettlementMonthNotEndedError extends Error {
  readonly code = "month_not_ended" as const;

  constructor() {
    super("month_not_ended");
    this.name = "SettlementMonthNotEndedError";
  }
}

/** A20-11: a month still collecting payments must not be locked. Months are UTC, as in monthRange. */
export function settlementMonthEnded(monthKey: string, now: Date) {
  return now.getTime() >= monthRange(monthKey).end.getTime();
}

export class SettlementOversoldRefundPendingError extends Error {
  readonly code = "oversold_refund_pending" as const;

  constructor() {
    super("oversold_refund_pending");
    this.name = "SettlementOversoldRefundPendingError";
  }
}

/**
 * Bounded read: a vendor never has anywhere near this many open oversold work
 * items. Reaching it blocks the lock outright (review NIT-2: fail closed), so
 * the order of the read can never let an unread work item through.
 */
export const OPEN_OVERSOLD_LOCK_SCAN_LIMIT = 500;

export type OversoldRefundsBlockingLock = {
  /** The open work items (WebhookEvent id and the payment id its server-made id names) that block. */
  items: Array<{ webhookEventId: string; paymentTransactionId: string }>;
  /** The vendor has at least OPEN_OVERSOLD_LOCK_SCAN_LIMIT open work items: the lock is refused. */
  scanLimitReached: boolean;
};

/**
 * A9-01: the vendor's open oversold refund work items (A7 and A8-04,
 * `manual:oversold:<payment id>`) that block locking this settlement month.
 *
 * What the check is for (review MAJOR-1, option B: D-32 / F-039 unchanged):
 * such a payment is counted as merchant revenue in the month it was
 * collected, and its refund, booked when finance finishes the work item, goes
 * into the month the refund completes (past any locked month). The check makes
 * finance book every oversold refund before a month that contains or follows
 * its collection is locked, so the deduction is guaranteed to be in the next
 * open month's settlement. It does NOT keep the money from being paid out
 * first: when the collection month is locked after the refund is booked in a
 * later month, that month pays the payment out and the refund month deducts it
 * back (a negative month carries forward).
 *
 * Every open work item blocks unless its payment, read for this vendor, was
 * collected after this month ended (it can affect neither this month's revenue
 * nor, yet, a refund booked into it). A work item collected in an earlier,
 * possibly already locked month also blocks (review MINOR-1: kept on purpose;
 * the settlements page lists the blocking work items).
 */
export async function oversoldRefundsBlockingLock(
  tx: Pick<Prisma.TransactionClient, "webhookEvent" | "paymentTransaction">,
  settlement: Pick<Settlement, "vendorId" | "monthKey">,
): Promise<OversoldRefundsBlockingLock> {
  const open = await tx.webhookEvent.findMany({
    where: { vendorId: settlement.vendorId, ...openOversoldReconciliationWhere() },
    select: { id: true, eventId: true },
    orderBy: { createdAt: "asc" },
    take: OPEN_OVERSOLD_LOCK_SCAN_LIMIT,
  });
  const scanLimitReached = open.length >= OPEN_OVERSOLD_LOCK_SCAN_LIMIT;
  if (open.length === 0) return { items: [], scanLimitReached };
  const candidates = open.map((event) => ({
    webhookEventId: event.id,
    paymentTransactionId: event.eventId.slice(OVERSOLD_RECONCILIATION_EVENT_PREFIX.length),
  }));
  const collectedLater = await tx.paymentTransaction.findMany({
    where: {
      vendorId: settlement.vendorId,
      id: { in: candidates.map((item) => item.paymentTransactionId) },
      occurredAt: { gte: monthRange(settlement.monthKey).end },
    },
    select: { id: true },
  });
  const later = new Set(collectedLater.map((payment) => payment.id));
  return { items: candidates.filter((item) => !later.has(item.paymentTransactionId)), scanLimitReached };
}

/** How many open oversold refund work items block locking this month (the scan limit counts as blocking). */
export async function openOversoldRefundsBlockingLock(
  tx: Pick<Prisma.TransactionClient, "webhookEvent" | "paymentTransaction">,
  settlement: Pick<Settlement, "vendorId" | "monthKey">,
) {
  const blocking = await oversoldRefundsBlockingLock(tx, settlement);
  return blocking.scanLimitReached ? Math.max(blocking.items.length, OPEN_OVERSOLD_LOCK_SCAN_LIMIT) : blocking.items.length;
}

/**
 * Every check a settlement must pass inside its Serializable lock
 * transaction: the month is over (A20-11), every earlier month whose negative
 * balance it deducts is locked (A20-11 round 2), unchanged refunds and carries
 * (F-039), payments (A20-11) and course shares (A22-06), and every oversold
 * refund that this month could pay out already booked (A9-01).
 */
export async function assertSettlementLockable(
  tx: LockGuardDb,
  settlement: Pick<Settlement, "vendorId" | "monthKey"> & LockedAmounts,
) {
  if (!settlementMonthEnded(settlement.monthKey, new Date())) throw new SettlementMonthNotEndedError();
  if ((await openCarrySourceMonths(tx, settlement)).length > 0) throw new SettlementCarrySourceOpenError();
  await assertSettlementInputsUnchanged(tx, settlement);
  const courseShares = await assertSettlementPaymentsUnchanged(tx, settlement);
  if (await openOversoldRefundsBlockingLock(tx, settlement) > 0) throw new SettlementOversoldRefundPendingError();
  return courseShares;
}

/** The settlements page error code of a refused lock, or null for any other error. */
export function settlementLockErrorCode(error: unknown) {
  if (error instanceof SettlementMonthNotEndedError) return error.code;
  if (error instanceof SettlementCarrySourceOpenError) return error.code;
  if (error instanceof SettlementInputsChangedError) return "stale_settlement" as const;
  if (error instanceof SettlementOversoldRefundPendingError) return "oversold_refund_pending" as const;
  if (error instanceof SettlementStreamUsageError) return error.code;
  return null;
}

/**
 * Where a refused lock returns: the settlements page with the error code of
 * `settlementLockErrorCode`. A lock refused over open oversold refunds or
 * an unlocked earlier month also names the settlement, so the page can list
 * what blocks it (review MINOR-1). One refused over the month's stream usage
 * (A21-16) also names what finance has to generate again. Call only when `settlementLockErrorCode(error)` is not null.
 */
export function settlementLockErrorRedirect(error: unknown, settlementId: string) {
  const code = settlementLockErrorCode(error);
  if (!code) return "/admin/billing/settlements";
  const params = new URLSearchParams({ error: code });
  if (error instanceof SettlementStreamUsageError && code === "stream_reconciliation_required") {
    params.set("vendor", error.vendorId);
    params.set("month", error.monthKey);
  }
  if (code === "oversold_refund_pending" || code === "carry_source_unlocked" || code === "stream_usage_changed") params.set("settlement", settlementId);
  return `/admin/billing/settlements?${params.toString()}`;
}
