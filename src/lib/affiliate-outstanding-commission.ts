import type { AffiliateCommissionStatus, Prisma } from "@prisma/client";

/** Commission states whose money has not reached the partner yet (`paid` and `void` are settled). */
const OUTSTANDING_STATUSES: AffiliateCommissionStatus[] = ["pending", "approved", "locked"];

/**
 * A22-04: a partner who may still take part in being paid: active, or switched
 * off while commission earned before that is unpaid ("已成立的會照常付款").
 * Read together with an active portal grant, member and account, which the
 * merchant can still end on their own; once all is settled it no longer matches.
 */
export const PAYABLE_AFFILIATE_WHERE = {
  OR: [{ isActive: true }, { commissions: { some: { status: { in: OUTSTANDING_STATUSES } } } }],
} satisfies Prisma.AffiliateWhereInput;

/**
 * A21-04: what this merchant still owes one partner, from the append-only
 * ledger (after refunds and disputes), never from the original commission
 * amounts. Shown before the merchant switches the partner off.
 */
export async function affiliateOutstandingCommissionCents(
  db: Pick<Prisma.TransactionClient, "affiliateCommissionLedgerEntry">,
  scope: { vendorId: string; affiliateId: string },
) {
  const total = await db.affiliateCommissionLedgerEntry.aggregate({
    where: { vendorId: scope.vendorId, commission: { ...scope, status: { in: OUTSTANDING_STATUSES } } },
    _sum: { amountCents: true },
  });
  return Math.max(0, total._sum.amountCents ?? 0);
}
