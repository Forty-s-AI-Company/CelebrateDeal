import type { AffiliateCommissionStatus, Prisma } from "@prisma/client";

/**
 * Read-only figures for the merchant's commission page: the append-only ledger
 * balance after refunds and reversals.
 * `AffiliateCommission.commissionAmountCents` is only the original amount. The
 * balance is not always payable now: an open dispute books 0 in the ledger, so
 * the held amount is still included.
 */
type Reader = Pick<Prisma.TransactionClient, "affiliateCommission" | "affiliateCommissionLedgerEntry">;

/** Ledger balance of the commissions in these states, summed by the database. */
export async function commissionStatusBalance(db: Reader, vendorId: string, statuses: readonly AffiliateCommissionStatus[]) {
  const status = { in: [...statuses] };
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
 * entry yet, so its amount is unknown rather than zero; a voided row is owed
 * nothing either way (same rule as the payout side).
 */
export async function commissionRowBalances(db: Reader, vendorId: string, commissions: readonly { id: string; status: string }[]) {
  const sums = commissions.length === 0 ? [] : await db.affiliateCommissionLedgerEntry.groupBy({
    by: ["affiliateCommissionId", "entryType"],
    where: { vendorId, affiliateCommissionId: { in: commissions.map((commission) => commission.id) } },
    _sum: { amountCents: true },
  });
  return new Map(commissions.map((commission) => {
    const own = sums.filter((sum) => sum.affiliateCommissionId === commission.id);
    if (own.length === 0) return [commission.id, commission.status === "void" ? 0 : null] as const;
    // A20-04: rows voided before the ledger existed carry their old amount as
    // an opening balance and no reversal; nothing is owed on them.
    const voidedBeforeLedger = commission.status === "void"
      && own.some((sum) => sum.entryType === "opening_balance")
      && !own.some((sum) => sum.entryType === "reversal");
    const balance = voidedBeforeLedger ? 0 : own.reduce((total, sum) => total + (sum._sum.amountCents ?? 0), 0);
    return [commission.id, balance] as const;
  }));
}

/**
 * What was taken back from already paid commissions after the payout was
 * recorded (`settledAt`). Opening balances are backfills, not money movements.
 * Rows with nothing taken back are left out.
 */
export async function commissionDeductionsAfterPayment(db: Reader, vendorId: string, commissions: readonly { id: string; status: string; settledAt: Date | null }[]) {
  const paid = new Map(commissions.flatMap((commission) => (commission.status === "paid" && commission.settledAt ? [[commission.id, commission.settledAt] as const] : [])));
  const deductions = new Map<string, number>();
  if (paid.size === 0) return deductions;
  const entries = await db.affiliateCommissionLedgerEntry.findMany({
    where: { vendorId, affiliateCommissionId: { in: [...paid.keys()] }, entryType: { notIn: ["opening_balance", "accrual"] } },
    select: { affiliateCommissionId: true, amountCents: true, createdAt: true },
  });
  for (const entry of entries) {
    if (entry.createdAt <= paid.get(entry.affiliateCommissionId)!) continue;
    deductions.set(entry.affiliateCommissionId, (deductions.get(entry.affiliateCommissionId) ?? 0) - entry.amountCents);
  }
  for (const [id, cents] of deductions) if (cents <= 0) deductions.delete(id);
  return deductions;
}
