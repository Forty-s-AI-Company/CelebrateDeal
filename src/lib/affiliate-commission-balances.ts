import type { AffiliateCommissionStatus, Prisma } from "@prisma/client";

/**
 * Read-only figures for the merchant's commission page. The append-only ledger
 * (after refunds, reversals and disputes) is what will actually be paid;
 * `AffiliateCommission.commissionAmountCents` is only the original amount.
 */
type Reader = Pick<Prisma.TransactionClient, "affiliateCommission" | "affiliateCommissionLedgerEntry">;

/** Total still to be paid for one commission state, summed by the database. */
export async function commissionStatusBalance(db: Reader, vendorId: string, status: AffiliateCommissionStatus) {
  const [total, missing] = await Promise.all([
    db.affiliateCommissionLedgerEntry.aggregate({
      where: { vendorId, commission: { vendorId, status } },
      _sum: { amountCents: true },
    }),
    db.affiliateCommission.count({ where: { vendorId, status, ledgerEntries: { none: {} } } }),
  ]);
  return { balanceCents: total._sum.amountCents ?? 0, missingCount: missing };
}

/**
 * Current balance per listed commission. `null` means the row has no ledger
 * entry yet, so its amount is unknown rather than zero.
 */
export async function commissionRowBalances(db: Reader, vendorId: string, commissions: readonly { id: string; status: string }[]) {
  const sums = commissions.length === 0 ? [] : await db.affiliateCommissionLedgerEntry.groupBy({
    by: ["affiliateCommissionId", "entryType"],
    where: { vendorId, affiliateCommissionId: { in: commissions.map((commission) => commission.id) } },
    _sum: { amountCents: true },
  });
  return new Map(commissions.map((commission) => {
    const own = sums.filter((sum) => sum.affiliateCommissionId === commission.id);
    if (own.length === 0) return [commission.id, null] as const;
    // A20-04: rows voided before the ledger existed carry their old amount as
    // an opening balance and no reversal; nothing is owed on them.
    const voidedBeforeLedger = commission.status === "void"
      && own.some((sum) => sum.entryType === "opening_balance")
      && !own.some((sum) => sum.entryType === "reversal");
    const balance = voidedBeforeLedger ? 0 : own.reduce((total, sum) => total + (sum._sum.amountCents ?? 0), 0);
    return [commission.id, balance] as const;
  }));
}
