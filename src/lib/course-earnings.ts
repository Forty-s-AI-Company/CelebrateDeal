import type { CoursePayout, PrismaClient } from "@prisma/client";

import { COURSE_PROMOTER_MIN_PAYOUT_CENTS, openVoidCredits, readPromoterBalances, type PromoterPayoutState } from "@/lib/course-promoter-balance";
import { readOpenPromoterShares } from "@/lib/course-share-month";
import { utcMonthKey } from "@/lib/settlement-month-scope";

/**
 * A22-06: what one member of a merchant earned by promoting its courses, over
 * all of the member's team memberships (also ended ones). Read-only, for the
 * member's own page (A22-07). Every read is bound to the merchant and the
 * member; nothing about the buyer or the order is read.
 */
export type CourseEarningStatus =
  /** The month of the sale is not locked yet; the amount can still change. */
  | "pending_confirmation"
  /** Locked, the platform transfers it. */
  | "payable"
  /** Locked, waits until the unpaid total reaches the minimum. */
  | "accumulating"
  /** Locked, waits for an undecided chargeback. */
  | "dispute_open"
  | "paid"
  /** The merchant collected this month itself and pays the member. The platform does not know whether it did. */
  | "paid_by_merchant"
  /** Everything was refunded or lost in a chargeback. */
  | "refunded"
  /** Platform finance voided the payout. */
  | "void";

export type CourseEarningItem = {
  allocationId: string;
  occurredAt: Date;
  courseName: string;
  /** The team the share was earned in: one of the member's own memberships. */
  teamName: string;
  /** What the buyer paid for the course. */
  priceCents: number;
  shareBps: number;
  /** The member's share of the sale, before refunds. */
  amountCents: number;
  /** Taken back by refunds and lost chargebacks (>= 0). */
  refundedCents: number;
  currency: string;
  status: CourseEarningStatus;
};

export type CourseEarnings = {
  totals: {
    /** Months that are not locked yet, after their refunds. Can be negative. */
    pendingConfirmationCents: number;
    payableCents: number;
    /** Locked and not paid, below the minimum (after the refunds already known). Can be negative. */
    accumulatingCents: number;
    /** Locked and enough to transfer, but held until an open chargeback is decided. */
    disputeHeldCents: number;
    paidByMerchantCents: number;
    paidCents: number;
    /** Everything earned so far, after refunds and voids: the sum of the six above. */
    lifetimeCents: number;
  };
  minimumPayoutCents: number;
  /**
   * What `totals.accumulatingCents` is made of. The minimum applies to each team membership on its own
   * (readPromoterBalances), so one total cannot say what waits and what is owed back. Read-only, for the hint.
   */
  accumulation: {
    /** Team memberships with locked, unpaid months, whatever their state. With two a member can see money payable and money accumulating at once. */
    unpaidTeamCount: number;
    /** Teams below the minimum with a positive balance. */
    waitingTeamCount: number;
    /** Their balances added up (>= 0). */
    waitingCents: number;
    /** What teams with a negative balance take back from their later shares (>= 0). `accumulatingCents` = `waitingCents` - this. */
    owedBackCents: number;
    /** A waiting team has reached the minimum but refunds that are not locked yet take it below. */
    heldByRefund: boolean;
  };
  items: CourseEarningItem[];
  page: number;
  pageSize: number;
  itemCount: number;
  pageCount: number;
};

type EarningsDb = Pick<PrismaClient, "$queryRaw" | "teamMembership" | "coursePayout" | "settlement" | "courseCommissionAllocation" | "courseCommissionLedgerEntry">;

const DEFAULT_PAGE_SIZE = 20, MAX_PAGE_SIZE = 100;

function positiveInteger(value: number | undefined, fallback: number) {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function itemStatus(input: { locked: boolean; remainingCents: number; payout: CoursePayout | undefined; state: PromoterPayoutState | undefined }): CourseEarningStatus {
  const { locked, remainingCents, payout, state } = input;
  if (payout?.status === "void") return "void";
  if (remainingCents === 0) return "refunded";
  if (!locked || !payout) return "pending_confirmation";
  if (payout.status === "paid") return "paid";
  return payout.payer === "merchant" ? "paid_by_merchant" : state ?? "accumulating";
}

export async function readCourseEarnings(
  db: EarningsDb,
  input: { vendorId: string; vendorMemberId: string; page?: number; pageSize?: number },
): Promise<CourseEarnings> {
  const { vendorId, vendorMemberId } = input;
  const pageSize = Math.min(MAX_PAGE_SIZE, positiveInteger(input.pageSize, DEFAULT_PAGE_SIZE));
  const memberships = await db.teamMembership.findMany({ where: { vendorId, vendorMemberId }, select: { id: true, team: { select: { name: true } } } });
  const teamNameOf = new Map(memberships.map((membership) => [membership.id, membership.team.name]));
  const membershipIds = memberships.map((membership) => membership.id);
  const scope = { vendorId, recipientMembershipId: { in: membershipIds }, recipientRole: "promoter" };
  const [open, credits, balances, payouts, itemCount] = await Promise.all([
    readOpenPromoterShares(db, { vendorId, membershipIds }),
    openVoidCredits(db, membershipIds),
    readPromoterBalances(db, membershipIds),
    db.coursePayout.findMany({ where: { ...scope, payer: { not: null } } }),
    db.courseCommissionAllocation.count({ where: scope }),
  ]);

  const sum = (values: Iterable<number>) => [...values].reduce((total, value) => total + value, 0);
  const pendingConfirmationCents = sum(open.map((share) => share.amountCents)) + sum(credits.values());
  const payableCents = sum(balances.filter((balance) => balance.state === "payable").map((balance) => balance.unpaidCents));
  const accumulatingBalances = balances.filter((balance) => balance.state === "accumulating");
  const accumulatingCents = sum(accumulatingBalances.map((balance) => balance.unpaidCents));
  const waiting = accumulatingBalances.filter((balance) => balance.unpaidCents > 0);
  const accumulation = {
    unpaidTeamCount: balances.length,
    waitingTeamCount: waiting.length,
    waitingCents: sum(waiting.map((balance) => balance.unpaidCents)),
    owedBackCents: 0 - sum(accumulatingBalances.filter((balance) => balance.unpaidCents < 0).map((balance) => balance.unpaidCents)),
    // Accumulating at or above the minimum means its known deductions took it below (readPromoterBalances).
    heldByRefund: waiting.some((balance) => balance.unpaidCents >= COURSE_PROMOTER_MIN_PAYOUT_CENTS),
  };
  const disputeHeldCents = sum(balances.filter((balance) => balance.state === "dispute_open").map((balance) => balance.unpaidCents));
  const paidByMerchantCents = sum(payouts.filter((payout) => payout.payer === "merchant").map((payout) => payout.finalAmountCents));
  const paidCents = sum(payouts.filter((payout) => payout.status === "paid").map((payout) => payout.finalAmountCents));

  const pageCount = Math.max(1, Math.ceil(itemCount / pageSize));
  const page = Math.min(pageCount, positiveInteger(input.page, 1));
  const allocations = await db.courseCommissionAllocation.findMany({
    where: scope,
    orderBy: [{ paymentTransaction: { occurredAt: "desc" } }, { id: "desc" }],
    skip: (page - 1) * pageSize,
    take: pageSize,
    select: {
      id: true, recipientMembershipId: true, grossAmountCents: true, shareBps: true, amountCents: true, currency: true,
      product: { select: { name: true } },
      paymentTransaction: { select: { occurredAt: true, settlementMonthKey: true } },
      ledgerEntries: { select: { entryType: true, amountCents: true, settlementMonthKey: true } },
    },
  });
  const accrualMonthOf = (allocation: (typeof allocations)[number]) => allocation.ledgerEntries.find((entry) => entry.entryType === "accrual")?.settlementMonthKey
    ?? allocation.paymentTransaction.settlementMonthKey ?? utcMonthKey(allocation.paymentTransaction.occurredAt);
  // The payer of the month's own sales: a month can also hold a row of the other payer, for refunds of older sales.
  const payerOfLocked = new Map((await db.settlement.findMany({
    where: { vendorId, monthKey: { in: [...new Set(allocations.map(accrualMonthOf))] }, lockedAt: { not: null } },
    select: { monthKey: true, coursePromoterPayer: true },
  })).map((settlement) => [settlement.monthKey, settlement.coursePromoterPayer]));

  return {
    totals: {
      pendingConfirmationCents, payableCents, accumulatingCents, disputeHeldCents, paidByMerchantCents, paidCents,
      lifetimeCents: pendingConfirmationCents + payableCents + accumulatingCents + disputeHeldCents + paidByMerchantCents + paidCents,
    },
    minimumPayoutCents: COURSE_PROMOTER_MIN_PAYOUT_CENTS,
    accumulation,
    items: allocations.map((allocation) => {
      const month = accrualMonthOf(allocation);
      return {
        allocationId: allocation.id,
        occurredAt: allocation.paymentTransaction.occurredAt,
        courseName: allocation.product.name,
        teamName: teamNameOf.get(allocation.recipientMembershipId)!,
        priceCents: allocation.grossAmountCents,
        shareBps: allocation.shareBps,
        amountCents: allocation.amountCents,
        refundedCents: 0 - sum(allocation.ledgerEntries.filter((entry) => entry.entryType === "refund" || entry.entryType === "dispute_lost").map((entry) => entry.amountCents)),
        currency: allocation.currency,
        status: itemStatus({
          locked: payerOfLocked.has(month),
          remainingCents: sum(allocation.ledgerEntries.map((entry) => entry.amountCents)),
          payout: payouts.find((payout) => payout.recipientMembershipId === allocation.recipientMembershipId && payout.monthKey === month && payout.payer === payerOfLocked.get(month)),
          state: balances.find((balance) => balance.membershipId === allocation.recipientMembershipId)?.state,
        }),
      };
    }),
    page, pageSize, itemCount, pageCount,
  };
}
