import type { Prisma } from "@prisma/client";
import type { CourseShareGroup, CourseSharePayer } from "@/lib/course-share-month";
import { calculateNetReferenceAmountCents } from "@/lib/payment-net-reference";
import { settlementMonthPaymentWhere } from "@/lib/settlement-month-scope";

export type CoursePayoutDb = Pick<
  Prisma.TransactionClient,
  "courseCommissionAllocation" | "coursePayout"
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

/**
 * A22-06: creates the month's payouts, inside the transaction that locks it.
 * The month is locked once, so a row is created once and its amounts never
 * change: later refunds, lost disputes and voids belong to a later month
 * (course-commission-accounting.ts).
 *
 * - The teacher's row only shows what the merchant payout contains.
 * - A student's row is paid by the platform, which withheld it from the
 *   merchant payout, or by the merchant when it collected the month itself. It
 *   can be negative (refunds of earlier months) and lowers the next transfer.
 * - Money voided with this month as its return month was already taken out of
 *   the student's balance, but its reversal is in this month's ledger; the
 *   adjustment puts it back, so the void counts once.
 */
export async function createCoursePayoutsForLockedMonth(
  db: CoursePayoutDb,
  period: CoursePayoutPeriod & { shares: readonly CourseShareGroup[]; monthPayer: CourseSharePayer },
) {
  const { vendorId, monthKey, shares, monthPayer } = period;
  const voided = await db.coursePayout.groupBy({
    by: ["recipientMembershipId"],
    where: { vendorId, recipientRole: "promoter", payer: "platform", status: "void", voidSettlementMonthKey: monthKey },
    _sum: { finalAmountCents: true },
  });
  const creditOf = new Map(voided.map((row) => [row.recipientMembershipId, row._sum.finalAmountCents ?? 0]));
  const rows = shares.filter((share) => share.recipientRole === "promoter" || share.amountCents !== 0);
  const hasPlatformRow = new Set(rows.filter((share) => share.payer === "platform").map((share) => share.recipientMembershipId));
  if ([...creditOf.keys()].some((membershipId) => !hasPlatformRow.has(membershipId))) {
    throw new CoursePayoutMutationConflict("作廢的學生分潤在這個月份沒有沖回紀錄。");
  }
  if (rows.length === 0) return;

  const sales = await db.courseCommissionAllocation.findMany({
    where: { vendorId, paymentTransaction: settlementMonthPaymentWhere(monthKey, period) },
    orderBy: { id: "asc" },
    select: { recipientMembershipId: true, recipientRole: true, ...payoutReferenceSelect },
  });
  const salesOf = new Map<string, typeof sales>();
  for (const sale of sales) {
    const key = `${sale.recipientRole}|${sale.recipientMembershipId}`;
    const own = salesOf.get(key);
    if (own) own.push(sale);
    else salesOf.set(key, [sale]);
  }
  await db.coursePayout.createMany({
    data: rows.map(({ recipientMembershipId, recipientRole, payer, amountCents }) => {
      const adjustmentAmountCents = payer === "platform" ? creditOf.get(recipientMembershipId) ?? 0 : 0;
      // The month's own sales; a row of the other payer only holds refunds of older months.
      const own = payer === "settlement" || payer === monthPayer ? salesOf.get(`${recipientRole}|${recipientMembershipId}`) ?? [] : [];
      const { grossSalesAmountCents, netReferenceAmountCents } = summarizeCoursePayoutReferences(own);
      return {
        vendorId, recipientMembershipId, monthKey, recipientRole, payer, status: "pending",
        commissionAmountCents: amountCents, adjustmentAmountCents, finalAmountCents: amountCents + adjustmentAmountCents,
        grossSalesAmountCents, netReferenceAmountCents,
      };
    }),
  });
}
