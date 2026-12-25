import { Prisma } from "@prisma/client";
import { ledgerReadBatches } from "@/lib/affiliate-commission-accounting";
import { monthRange } from "@/lib/billing";
import { calculateNetReferenceAmountCents } from "@/lib/payment-net-reference";
import { settlementMonthPaymentWhere } from "@/lib/settlement-month-scope";

export type CoursePayoutDb = Pick<
  Prisma.TransactionClient,
  "courseCommissionAllocation" | "courseCommissionLedgerEntry" | "coursePayout"
>;

export type CoursePayoutPeriod = {
  vendorId: string;
  monthKey: string;
  start: Date;
  end: Date;
};

export class CoursePayoutMutationConflict extends Error {}

const payoutReferenceSelect = {
  id: true,
  grossAmountCents: true,
  paymentTransaction: {
    select: {
      id: true,
      netAmountCents: true,
      refundedAmountCents: true,
      refunds: {
        where: { status: "processed" },
        select: {
          gatewayFeeRefundCents: true,
          platformFeeRefundCents: true,
        },
      },
    },
  },
} as const;

type CoursePayoutAllocationReference = Prisma.CourseCommissionAllocationGetPayload<{
  select: typeof payoutReferenceSelect;
}>;

export type CoursePayoutReferenceSummary = {
  grossSalesAmountCents: number;
  netReferenceAmountCents: number;
  transactionCount: number;
};

/**
 * Gross commission base and provider-net are deliberately separate. A
 * transaction can have two allocation rows (F and G), so references are
 * deduplicated by payment transaction before being shown on a payout.
 */
export function summarizeCoursePayoutReferences(
  allocations: readonly CoursePayoutAllocationReference[],
): CoursePayoutReferenceSummary {
  const transactions = new Map<string, { grossAmountCents: number; netReferenceAmountCents: number }>();
  for (const allocation of allocations) {
    const transaction = allocation.paymentTransaction;
    if (transactions.has(transaction.id)) continue;
    const feeRefunds = transaction.refunds.reduce(
      (totals, refund) => ({
        gatewayFeeRefundCents: totals.gatewayFeeRefundCents + refund.gatewayFeeRefundCents,
        platformFeeRefundCents: totals.platformFeeRefundCents + refund.platformFeeRefundCents,
      }),
      { gatewayFeeRefundCents: 0, platformFeeRefundCents: 0 },
    );
    transactions.set(transaction.id, {
      grossAmountCents: allocation.grossAmountCents,
      netReferenceAmountCents: calculateNetReferenceAmountCents({
        netAmountCents: transaction.netAmountCents,
        refundedAmountCents: transaction.refundedAmountCents,
        ...feeRefunds,
      }),
    });
  }

  return [...transactions.values()].reduce(
    (summary, transaction) => ({
      grossSalesAmountCents: summary.grossSalesAmountCents + transaction.grossAmountCents,
      netReferenceAmountCents: summary.netReferenceAmountCents + transaction.netReferenceAmountCents,
      transactionCount: summary.transactionCount + 1,
    }),
    { grossSalesAmountCents: 0, netReferenceAmountCents: 0, transactionCount: 0 },
  );
}

function payoutAmounts(amountCents: number, reference: CoursePayoutReferenceSummary) {
  if (!Number.isSafeInteger(amountCents) || amountCents < 0) {
    throw new CoursePayoutMutationConflict("課程 payout 淨額不可為負數或非整數。");
  }
  return {
    commissionAmountCents: amountCents,
    adjustmentAmountCents: 0,
    finalAmountCents: amountCents,
    grossSalesAmountCents: reference.grossSalesAmountCents,
    netReferenceAmountCents: reference.netReferenceAmountCents,
  };
}

/** The course shares whose payment is settled in this period, for every recipient or for one. */
function periodAllocationWhere(period: CoursePayoutPeriod, recipientMembershipId?: string) {
  return {
    vendorId: period.vendorId,
    ...(recipientMembershipId === undefined ? {} : { recipientMembershipId }),
    // A20-11: a payment booked after its month was locked is paid out in the month that settles it.
    paymentTransaction: settlementMonthPaymentWhere(period.monthKey, period),
  } satisfies Prisma.CourseCommissionAllocationWhereInput;
}

/**
 * A21-11: what the period owes each recipient, read in sets instead of share
 * by share. The balance of a share is the sum of its
 * immutable ledger, as in courseCommissionLedgerBalance.
 */
async function coursePayoutBalances(db: CoursePayoutDb, period: CoursePayoutPeriod, recipientMembershipId?: string) {
  const allocations = await db.courseCommissionAllocation.findMany({
    where: periodAllocationWhere(period, recipientMembershipId),
    orderBy: { id: "asc" },
    select: { recipientMembershipId: true, ...payoutReferenceSelect },
  });
  const byRecipient = new Map<string, ReturnType<typeof payoutAmounts>>();
  const balanceOf = new Map<string, number>();
  for (const ids of ledgerReadBatches(allocations.map((allocation) => allocation.id))) {
    const balances = await db.courseCommissionLedgerEntry.groupBy({
      by: ["courseCommissionAllocationId"],
      where: { vendorId: period.vendorId, courseCommissionAllocationId: { in: ids } },
      _sum: { amountCents: true },
    });
    for (const row of balances) balanceOf.set(row.courseCommissionAllocationId, row._sum.amountCents ?? 0);
  }
  const recipients = new Map<string, typeof allocations>();
  for (const allocation of allocations) {
    const own = recipients.get(allocation.recipientMembershipId);
    if (own) own.push(allocation);
    else recipients.set(allocation.recipientMembershipId, [allocation]);
  }
  for (const [recipient, own] of recipients) {
    const reference = summarizeCoursePayoutReferences(own);
    const balanceCents = own.reduce((sum, allocation) => sum + (balanceOf.get(allocation.id) ?? 0), 0);
    byRecipient.set(recipient, payoutAmounts(balanceCents, reference));
  }
  return byRecipient;
}

/** Creates or refreshes the period's pending payout of every recipient that is owed something. */
export async function syncCoursePayoutsForSettlement(db: CoursePayoutDb, period: CoursePayoutPeriod) {
  const { vendorId, monthKey } = period;
  const owed = [...await coursePayoutBalances(db, period)].filter(([, amounts]) => amounts.finalAmountCents !== 0);
  if (owed.length === 0) return;

  const existingPayouts = new Map((await db.coursePayout.findMany({ where: { vendorId, monthKey } })).map((payout) => [payout.recipientMembershipId, payout]));
  const missing: Prisma.CoursePayoutCreateManyInput[] = [];
  for (const [recipientMembershipId, amounts] of owed) {
    const existing = existingPayouts.get(recipientMembershipId);
    if (!existing) {
      missing.push({ vendorId, recipientMembershipId, monthKey, ...amounts, status: "pending" });
      continue;
    }
    if (existing.status !== "pending") {
      if (existing.finalAmountCents !== amounts.finalAmountCents
        || (existing.grossSalesAmountCents != null && existing.grossSalesAmountCents !== amounts.grossSalesAmountCents)
        || (existing.netReferenceAmountCents != null && existing.netReferenceAmountCents !== amounts.netReferenceAmountCents)) {
        throw new CoursePayoutMutationConflict("已完成的課程 payout 金額不可被重算。");
      }
      continue;
    }
    // Only a payout created before the month was locked gets here, so this is not one write per share.
    const updated = await db.coursePayout.updateMany({
      where: { id: existing.id, vendorId, status: "pending" },
      data: amounts,
    });
    if (updated.count !== 1) throw new CoursePayoutMutationConflict("課程 payout 已被其他交易變更。");
  }
  if (missing.length > 0) await db.coursePayout.createMany({ data: missing });
}

/** Refresh an already-created pending payout after a refund/dispute ledger write. */
export async function reconcileCoursePayoutForAllocation(
  db: CoursePayoutDb,
  input: { vendorId: string; allocationId: string; monthKey: string; start: Date; end: Date },
) {
  const allocation = await db.courseCommissionAllocation.findUnique({
    where: { vendorId_id: { vendorId: input.vendorId, id: input.allocationId } },
    select: { recipientMembershipId: true, paymentTransaction: { select: { settlementMonthKey: true } } },
  });
  if (!allocation) throw new CoursePayoutMutationConflict("找不到課程分潤 allocation。");
  // A20-11: the payout that holds a late payment is the one of the month that settled it.
  const settledMonthKey = allocation.paymentTransaction?.settlementMonthKey;
  const period = settledMonthKey
    ? { vendorId: input.vendorId, monthKey: settledMonthKey, ...monthRange(settledMonthKey) }
    : { vendorId: input.vendorId, monthKey: input.monthKey, start: input.start, end: input.end };

  const existing = await db.coursePayout.findUnique({
    where: {
      vendorId_recipientMembershipId_monthKey: {
        vendorId: input.vendorId,
        recipientMembershipId: allocation.recipientMembershipId,
        monthKey: period.monthKey,
      },
    },
  });
  if (!existing || existing.status !== "pending") return existing;

  const owed = (await coursePayoutBalances(db, period, allocation.recipientMembershipId)).get(allocation.recipientMembershipId);
  const amounts = owed ?? payoutAmounts(0, summarizeCoursePayoutReferences([]));
  const updated = await db.coursePayout.updateMany({
    where: { id: existing.id, vendorId: input.vendorId, status: "pending" },
    data: amounts,
  });
  if (updated.count !== 1) throw new CoursePayoutMutationConflict("退款後課程 payout 已被其他交易變更。");
  return db.coursePayout.findUniqueOrThrow({ where: { id: existing.id } });
}
