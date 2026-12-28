import { Prisma, type CoursePayout, type PrismaClient } from "@prisma/client";

import { readOpenPromoterShares } from "@/lib/course-share-month";
import { SETTLEMENT_MONTH_SQL } from "@/lib/settlement-month-sql";

/** The platform transfers a student's shares once they reach NT$500; less stays for a later month. */
export const COURSE_PROMOTER_MIN_PAYOUT_CENTS = 50_000;

/** A student's share that the platform pays: the only rows with an outcome. They exist once their month is locked. */
export const PLATFORM_PAID_PROMOTER = { recipientRole: "promoter", payer: "platform" } as const;

/** `dispute_open`: enough to transfer, but a chargeback on one of these sales is not decided yet. */
export type PromoterPayoutState = "payable" | "accumulating" | "dispute_open";

export type PromoterBalance = {
  vendorId: string;
  membershipId: string;
  /** Locked months the platform still has to pay, oldest first. A refund month can be negative. */
  payouts: CoursePayout[];
  /** What one transfer pays now: exactly the sum of `payouts`. */
  unpaidCents: number;
  /** Refunds and lost disputes already booked into months that are not locked yet (<= 0). A later month deducts them. */
  openDeductionCents: number;
  state: PromoterPayoutState;
};

type BalanceDb = Pick<PrismaClient, "$queryRaw" | "coursePayout" | "settlement">;

/**
 * A void takes the money out of the balance at once, but its reversal is
 * settled in a later month. Until that month is locked, the voided amount is
 * added back here, because the reversal of the same amount is already among the
 * open months. After the lock the payout of that month carries the same credit
 * (`adjustmentAmountCents`).
 */
export async function openVoidCredits(db: Pick<BalanceDb, "coursePayout" | "settlement">, membershipIds: readonly string[]) {
  const credits = new Map<string, number>();
  const voided = await db.coursePayout.findMany({
    where: { ...PLATFORM_PAID_PROMOTER, recipientMembershipId: { in: [...membershipIds] }, status: "void", voidSettlementMonthKey: { not: null } },
    select: { vendorId: true, recipientMembershipId: true, finalAmountCents: true, voidSettlementMonthKey: true },
  });
  if (voided.length === 0) return credits;
  const locked = new Set((await db.settlement.findMany({
    where: { lockedAt: { not: null }, OR: voided.map((row) => ({ vendorId: row.vendorId, monthKey: row.voidSettlementMonthKey! })) },
    select: { vendorId: true, monthKey: true },
  })).map((settlement) => `${settlement.vendorId}|${settlement.monthKey}`));
  for (const row of voided) {
    if (locked.has(`${row.vendorId}|${row.voidSettlementMonthKey}`)) continue;
    credits.set(row.recipientMembershipId, (credits.get(row.recipientMembershipId) ?? 0) + row.finalAmountCents);
  }
  return credits;
}

/** Memberships with an undecided chargeback on a sale of one of their unpaid months, while something of that share is left. */
async function membershipsWithOpenDispute(db: Pick<BalanceDb, "$queryRaw">, membershipIds: readonly string[]) {
  const rows = await db.$queryRaw<Array<{ recipientMembershipId: string }>>`
    SELECT DISTINCT a."recipientMembershipId"
    FROM "CourseCommissionAllocation" a
    JOIN "PaymentTransaction" p ON p."vendorId" = a."vendorId" AND p."id" = a."paymentTransactionId"
    JOIN "CourseCommissionLedgerEntry" opened ON opened."vendorId" = a."vendorId" AND opened."courseCommissionAllocationId" = a."id" AND opened."entryType" = 'dispute_opened'
    WHERE a."recipientRole" = 'promoter' AND a."recipientMembershipId" IN (${Prisma.join([...membershipIds])})
      AND NOT EXISTS (
        SELECT 1 FROM "CourseCommissionLedgerEntry" ended
        WHERE ended."vendorId" = a."vendorId" AND ended."courseCommissionAllocationId" = a."id"
          AND ended."entryType" IN ('dispute_released', 'dispute_lost') AND ended."disputeCaseId" = opened."disputeCaseId"
      )
      AND EXISTS (
        SELECT 1 FROM "CoursePayout" unpaid
        WHERE unpaid."vendorId" = a."vendorId" AND unpaid."recipientMembershipId" = a."recipientMembershipId"
          AND unpaid."recipientRole" = 'promoter' AND unpaid."payer" = 'platform' AND unpaid."status" = 'pending'
          AND unpaid."monthKey" = COALESCE((
            SELECT accrual."settlementMonthKey" FROM "CourseCommissionLedgerEntry" accrual
            WHERE accrual."vendorId" = a."vendorId" AND accrual."courseCommissionAllocationId" = a."id" AND accrual."entryType" = 'accrual'
            ORDER BY accrual."createdAt", accrual."id" LIMIT 1
          ), ${SETTLEMENT_MONTH_SQL})
      )
      AND (SELECT sum(e."amountCents") FROM "CourseCommissionLedgerEntry" e WHERE e."vendorId" = a."vendorId" AND e."courseCommissionAllocationId" = a."id") <> 0
  `;
  return new Set(rows.map((row) => row.recipientMembershipId));
}

/**
 * What the platform owes each student, for everyone or for some memberships.
 * The finance page, the payment action and the earnings page all use it. The
 * minimum applies to the unpaid months and again after the deductions that are
 * already known, so money that was refunded since is not transferred first.
 */
export async function readPromoterBalances(db: BalanceDb, membershipIds?: readonly string[]): Promise<PromoterBalance[]> {
  const pending = await db.coursePayout.findMany({
    where: { ...PLATFORM_PAID_PROMOTER, status: "pending", ...(membershipIds ? { recipientMembershipId: { in: [...membershipIds] } } : {}) },
    orderBy: [{ recipientMembershipId: "asc" }, { monthKey: "asc" }],
  });
  const byMembership = new Map<string, CoursePayout[]>();
  for (const payout of pending) byMembership.set(payout.recipientMembershipId, [...(byMembership.get(payout.recipientMembershipId) ?? []), payout]);
  const ids = [...byMembership.keys()];
  if (ids.length === 0) return [];
  const [open, credits, disputed] = await Promise.all([
    readOpenPromoterShares(db, { membershipIds: ids }),
    openVoidCredits(db, ids),
    membershipsWithOpenDispute(db, ids),
  ]);
  return [...byMembership].map(([membershipId, payouts]) => {
    const unpaidCents = payouts.reduce((sum, payout) => sum + payout.finalAmountCents, 0);
    const reversedCents = open.reduce((sum, share) => (share.recipientMembershipId === membershipId && share.payer === "platform" ? sum + share.reversedCents : sum), 0);
    const openDeductionCents = Math.min(0, reversedCents + (credits.get(membershipId) ?? 0));
    const reachesMinimum = Math.min(unpaidCents, unpaidCents + openDeductionCents) >= COURSE_PROMOTER_MIN_PAYOUT_CENTS;
    return {
      vendorId: payouts[0]!.vendorId, membershipId, payouts, unpaidCents, openDeductionCents,
      state: !reachesMinimum ? "accumulating" : disputed.has(membershipId) ? "dispute_open" : "payable",
    };
  });
}
