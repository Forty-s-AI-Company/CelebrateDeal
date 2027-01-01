import { Prisma, type CoursePayout } from "@prisma/client";

import { auditSnapshot } from "@/lib/audit";
import { monthRange } from "@/lib/billing";
import { appendCourseCommissionLedgerEntry } from "@/lib/course-commission-accounting";
import { PLATFORM_PAID_PROMOTER, readPromoterBalances, type PromoterBalance } from "@/lib/course-promoter-balance";
import { readCourseSharesOfMonth } from "@/lib/course-share-month";
import { settlementMonthPaymentWhere, utcMonthKey } from "@/lib/settlement-month-scope";
import { firstOpenSettlementMonthKey } from "@/lib/settlement-period";

/**
 * A22-06: platform finance records what happened to a student's unpaid course
 * shares, always all locked months of one team membership together. Both
 * functions must run in a Serializable transaction and return without a change
 * when exactly this outcome was already recorded.
 */
export type CoursePromoterPayoutErrorCode = "conflict" | "below_minimum" | "dispute_open" | "nothing_to_void" | "sole_share";

export class CoursePromoterPayoutError extends Error {
  constructor(readonly code: CoursePromoterPayoutErrorCode) {
    super(code);
    this.name = "CoursePromoterPayoutError";
  }
}

type OutcomeInput = {
  membershipId: string;
  /** The rows the finance page showed. They must still be exactly the unpaid ones, so nobody records another amount than they transferred. */
  payoutIds: readonly string[];
  actor: { id: string; role: string };
  /** Read before the transaction, as for the other finance outcomes. */
  request?: { ipAddress: string | null; userAgent: string | null };
};

async function alreadyRecorded(tx: Prisma.TransactionClient, input: OutcomeInput, outcome: Partial<Pick<CoursePayout, "status" | "outcomeReference" | "outcomeReason">>) {
  const ids = [...new Set(input.payoutIds)];
  return await tx.coursePayout.count({ where: { ...PLATFORM_PAID_PROMOTER, ...outcome, id: { in: ids }, recipientMembershipId: input.membershipId } }) === ids.length;
}

async function currentBalance(tx: Prisma.TransactionClient, input: OutcomeInput) {
  const [balance] = await readPromoterBalances(tx, [input.membershipId]);
  const shown = new Set(input.payoutIds);
  if (!balance || balance.payouts.length !== shown.size || balance.payouts.some((payout) => !shown.has(payout.id))) throw new CoursePromoterPayoutError("conflict");
  await assertPayoutsMatchLedger(tx, balance);
  return balance;
}

/** Every unpaid row must still be what its locked month adds up to in the immutable ledger. */
async function assertPayoutsMatchLedger(tx: Prisma.TransactionClient, { vendorId, membershipId, payouts }: PromoterBalance) {
  const months = payouts.map((payout) => payout.monthKey);
  const [lockedMonths, credits] = await Promise.all([
    tx.settlement.count({ where: { vendorId, monthKey: { in: months }, lockedAt: { not: null } } }),
    tx.coursePayout.groupBy({
      by: ["voidSettlementMonthKey"],
      where: { ...PLATFORM_PAID_PROMOTER, vendorId, recipientMembershipId: membershipId, status: "void", voidSettlementMonthKey: { in: months } },
      _sum: { finalAmountCents: true },
    }),
  ]);
  if (lockedMonths !== months.length) throw new CoursePromoterPayoutError("conflict");
  const creditOf = new Map(credits.map((row) => [row.voidSettlementMonthKey, row._sum.finalAmountCents ?? 0]));
  for (const payout of payouts) {
    const shares = await readCourseSharesOfMonth(tx, { vendorId, monthKey: payout.monthKey, recipientMembershipId: membershipId });
    const ledgerCents = shares.find((share) => share.recipientRole === "promoter" && share.payer === "platform")?.amountCents ?? 0;
    const creditCents = creditOf.get(payout.monthKey) ?? 0;
    if (payout.commissionAmountCents !== ledgerCents || payout.adjustmentAmountCents !== creditCents || payout.finalAmountCents !== ledgerCents + creditCents) {
      throw new CoursePromoterPayoutError("conflict");
    }
  }
}

async function recordOutcome(
  tx: Prisma.TransactionClient,
  input: OutcomeInput,
  { vendorId, payouts, unpaidCents }: PromoterBalance,
  data: { status: "paid"; outcomeReference: string; paidAt: Date } | { status: "void"; outcomeReason: string; voidSettlementMonthKey: string },
  audit: Record<string, unknown> = {},
) {
  const written = await tx.coursePayout.updateMany({
    where: { ...PLATFORM_PAID_PROMOTER, id: { in: payouts.map((payout) => payout.id) }, vendorId, recipientMembershipId: input.membershipId, status: "pending" },
    data,
  });
  if (written.count !== payouts.length) throw new CoursePromoterPayoutError("conflict");
  await tx.auditLog.create({
    data: {
      vendorId,
      actorId: input.actor.id,
      actorLabel: input.actor.role,
      action: data.status === "paid" ? "mark_course_payout_paid" : "mark_course_payout_void",
      targetType: "TeamMembership",
      targetId: input.membershipId,
      before: auditSnapshot({ status: "pending", payouts: payouts.map(({ id, monthKey, finalAmountCents }) => ({ id, monthKey, finalAmountCents })) }),
      after: auditSnapshot({ ...data, totalCents: unpaidCents, ...audit }),
      ipAddress: input.request?.ipAddress ?? null,
      userAgent: input.request?.userAgent ?? null,
    },
  });
}

/** One transfer paid all unpaid locked months of the student. */
export async function payCoursePromoter(tx: Prisma.TransactionClient, input: OutcomeInput & { reference: string }) {
  if (await alreadyRecorded(tx, input, { status: "paid", outcomeReference: input.reference })) return;
  const balance = await currentBalance(tx, input);
  if (balance.state === "accumulating") throw new CoursePromoterPayoutError("below_minimum");
  if (balance.state === "dispute_open") throw new CoursePromoterPayoutError("dispute_open");
  await recordOutcome(tx, input, balance, { status: "paid", outcomeReference: input.reference, paidAt: new Date() });
}

/** The student's shares accrued in these months that still have something left, oldest first. */
async function remainingShares(tx: Prisma.TransactionClient, { vendorId, membershipId, payouts }: PromoterBalance) {
  const months = (await tx.settlement.findMany({
    where: { vendorId, monthKey: { in: payouts.map((payout) => payout.monthKey) }, lockedAt: { not: null }, coursePromoterPayer: "platform" },
    select: { monthKey: true },
  })).map((settlement) => settlement.monthKey);
  if (months.length === 0) return [];
  const allocations = await tx.courseCommissionAllocation.findMany({
    where: {
      vendorId, recipientMembershipId: membershipId, recipientRole: "promoter",
      OR: [
        ...months.map((monthKey) => ({ paymentTransaction: settlementMonthPaymentWhere(monthKey, monthRange(monthKey)) })),
        { ledgerEntries: { some: { entryType: "accrual" as const, settlementMonthKey: { in: months } } } },
      ],
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, paymentTransactionId: true, ledgerEntries: { select: { amountCents: true } } },
  });
  return allocations
    .map(({ ledgerEntries, ...allocation }) => ({ ...allocation, remainingCents: ledgerEntries.reduce((sum, entry) => sum + entry.amountCents, 0) }))
    .filter((allocation) => allocation.remainingCents > 0);
}

/**
 * The student does not get the unpaid months. The platform holds that money,
 * so the reversal is booked into the first open month, whose settlement gives
 * it back to the merchant. Refunds already booked into an open month return
 * their part of it by themselves, so only the rest is reversed here.
 *
 * The amount goes back to the teacher's share of the same sale: the two shares
 * always add up to what is left of the sale, and a later refund still finds it.
 */
export async function voidCoursePromoter(tx: Prisma.TransactionClient, input: OutcomeInput & { reason: string }) {
  if (await alreadyRecorded(tx, input, { status: "void", outcomeReason: input.reason })) return;
  const balance = await currentBalance(tx, input);
  const { vendorId, membershipId } = balance;
  const returnedCents = balance.unpaidCents + balance.openDeductionCents;
  if (balance.unpaidCents <= 0 || returnedCents <= 0) throw new CoursePromoterPayoutError("nothing_to_void");

  const occurredAt = new Date();
  const settlementMonthKey = await firstOpenSettlementMonthKey(tx, vendorId, utcMonthKey(occurredAt));
  let openCents = returnedCents;
  const reversals: Array<{ shareId: string; teacherId: string; amountCents: number }> = [];
  for (const share of await remainingShares(tx, balance)) {
    if (openCents === 0) break;
    const amountCents = Math.min(openCents, share.remainingCents);
    openCents -= amountCents;
    const teacher = await tx.courseCommissionAllocation.findFirst({
      where: { vendorId, paymentTransactionId: share.paymentTransactionId, recipientRole: "content_owner" },
      select: { id: true },
    });
    // Review NIT-3: a sale that is all the student's has no teacher's share to take the money; a later refund would find nothing.
    if (!teacher) throw new CoursePromoterPayoutError("sole_share");
    reversals.push({ shareId: share.id, teacherId: teacher.id, amountCents });
  }
  if (openCents !== 0) throw new CoursePromoterPayoutError("conflict");
  for (const { shareId, teacherId, amountCents } of reversals) {
    const entry = { vendorId, providerName: "finance-admin", eventIdentity: `course-payout:void:${balance.payouts[0]!.id}:${shareId}`, occurredAt, settlementMonthKey };
    await appendCourseCommissionLedgerEntry(tx, { ...entry, courseCommissionAllocationId: shareId, entryType: "reversal", amountCents: -amountCents });
    await appendCourseCommissionLedgerEntry(tx, { ...entry, courseCommissionAllocationId: teacherId, entryType: "accrual", amountCents });
  }
  await recordOutcome(tx, { ...input, membershipId }, balance, { status: "void", outcomeReason: input.reason, voidSettlementMonthKey: settlementMonthKey }, { returnedCents });
}
