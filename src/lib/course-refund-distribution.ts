import type { CourseCommissionAllocation, Prisma } from "@prisma/client";

import { courseCommissionLedgerBalance } from "@/lib/course-commission-accounting";
import { calculateCourseRefundDistribution } from "@/lib/course-commission";

type CourseRefundDistributionDb = Pick<Prisma.TransactionClient, "courseCommissionAllocation" | "courseCommissionLedgerEntry">;

export type CourseRefundDistributionInput = {
  vendorId: string;
  transactionId: string;
  refundAmountCents: number;
  /** A full refund reverses whatever is left on each allocation's ledger. */
  isFullRefund: boolean;
};

/**
 * How a payment refund is split across the payment's course commission
 * allocations, from their ledger balances. Shared by the refund accounting
 * and the PayUni pre-provider check (A8-03 review m-1), so a refund the
 * ledger cannot absorb (for example after a lost dispute already reversed the
 * allocation) is refused before PayUni is called, with the same rule the
 * accounting books with. Throws when the split is impossible.
 */
export async function courseRefundDistribution(db: CourseRefundDistributionDb, input: CourseRefundDistributionInput) {
  const allocations = await db.courseCommissionAllocation.findMany({
    where: { vendorId: input.vendorId, paymentTransactionId: input.transactionId },
    orderBy: { recipientRole: "asc" },
  });
  if (allocations.length === 0) return [];

  const withBalances: Array<{ allocation: CourseCommissionAllocation; currentBalanceCents: number }> = [];
  for (const allocation of allocations) {
    withBalances.push({
      allocation,
      currentBalanceCents: await courseCommissionLedgerBalance(db, input.vendorId, allocation.id),
    });
  }

  const distribution = calculateCourseRefundDistribution(
    input.isFullRefund
      ? withBalances.reduce((sum, item) => sum + item.currentBalanceCents, 0)
      : input.refundAmountCents,
    withBalances.map((item) => ({
      recipientRole: item.allocation.recipientRole === "content_owner" || item.allocation.recipientRole === "promoter"
        ? item.allocation.recipientRole
        : (() => { throw new Error("課程分潤 recipient role 不合法。 "); })(),
      shareBps: item.allocation.shareBps,
      currentBalanceCents: item.currentBalanceCents,
    })),
  );
  return distribution.map((item, index) => ({
    allocationId: withBalances[index]!.allocation.id,
    amountCents: item.amountCents,
  }));
}
