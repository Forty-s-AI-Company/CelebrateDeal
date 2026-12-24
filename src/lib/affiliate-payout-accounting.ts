import type { Prisma } from "@prisma/client";
import { auditSnapshot, writeAuditLogInTransaction } from "./audit";
import { commissionLedgerPayableState } from "./affiliate-commission-accounting";

type PayoutClient = Pick<Prisma.TransactionClient, "affiliateCommission" | "affiliateCommissionLedgerEntry" | "affiliatePayout" | "auditLog">;

/** Shown to the merchant as the void reason of an automatically closed payout. */
export const AFFILIATE_PAYOUT_NOTHING_PAYABLE_REASON = "這期佣金已因作廢、退款或拒付全數沖回，沒有應付款項，系統自動結案。";

/** Existing paid/exported payouts stay immutable. Pending merchant payouts
 * retain the original adjustment and expose dispute holds separately.
 * A19-03: a payout with nothing left to pay closes as `void` in the same
 * transaction. It is not a transfer (never `paid`) and not work left for the
 * merchant (not `pending`). Nothing reopens it: a reversed or refunded
 * commission never regains a balance, and an open dispute keeps its balance
 * (held), so it never counts as nothing to pay. */
export async function reconcileAffiliatePendingPayout(db: PayoutClient, input: { vendorId: string; affiliateId: string; monthKey: string }) {
  const payout = await db.affiliatePayout.findUnique({ where: { vendorId_affiliateId_monthKey: input } });
  if (!payout || payout.status !== "pending" || payout.payoutItemId !== null) return;
  const commissions = await db.affiliateCommission.findMany({ where: { ...input, status: "locked" }, select: { id: true } });
  let commissionAmountCents = 0, heldAmountCents = 0;
  for (const commission of commissions) {
    const state = await commissionLedgerPayableState(db, input.vendorId, commission.id);
    commissionAmountCents += state.balanceCents; heldAmountCents += state.heldCents;
  }
  const finalAmountCents = commissionAmountCents + payout.adjustmentAmountCents;
  if (!Number.isSafeInteger(finalAmountCents) || finalAmountCents < 0) throw new Error("聯盟出款需先修正不合法的調整金額。");
  // A locked row without any ledger entry has an unknown amount, not 0 (the
  // remuneration quote refuses it for the same reason): leave that to a person.
  const nothingPayable = commissionAmountCents === 0 && finalAmountCents === 0
    && await db.affiliateCommission.count({ where: { ...input, status: "locked", ledgerEntries: { none: {} } } }) === 0;
  const changed = await db.affiliatePayout.updateMany({
    where: { id: payout.id, vendorId: input.vendorId, status: "pending", payoutItemId: null },
    data: {
      commissionAmountCents, heldAmountCents, finalAmountCents,
      ...(nothingPayable ? { status: "void", outcomeReason: AFFILIATE_PAYOUT_NOTHING_PAYABLE_REASON } : {}),
    },
  });
  if (changed.count !== 1) throw new Error("聯盟出款狀態已被其他交易變更。");
  if (nothingPayable) {
    await writeAuditLogInTransaction(db, {
      vendorId: input.vendorId,
      actorLabel: "system:affiliate_payout_reconcile",
      action: "close_affiliate_payout_nothing_payable",
      targetType: "AffiliatePayout",
      targetId: payout.id,
      before: auditSnapshot(payout),
      after: auditSnapshot({ status: "void", commissionAmountCents, heldAmountCents, finalAmountCents, reason: AFFILIATE_PAYOUT_NOTHING_PAYABLE_REASON }),
    });
  }
}

export class AffiliatePayoutMutationConflict extends Error {}

/** A19-03: 0 is never a transfer, so a zero payout can only be closed as void. */
export function payoutAmountAllowsOutcome(finalAmountCents: number, outcome: "paid" | "void") {
  return outcome === "void" ? finalAmountCents >= 0 : finalAmountCents > 0;
}

// Refund history may leave zero void rows beside the month's payable rows.
// A19-03: a void row is out of the payout for good once its balance is 0, so a
// dispute opened (or still open) on it holds nothing: `dispute_lost` can only
// take the remaining 0. Only a void row that still has a balance is refused.
export function payoutCommissionAmount(status: string, outcome: string, payable: Awaited<ReturnType<typeof commissionLedgerPayableState>>) {
  if (status === "void") {
    if (payable.balanceCents !== 0) throw new AffiliatePayoutMutationConflict();
    return null;
  }
  if (outcome === "paid" && payable.hasOpenDispute) throw new AffiliatePayoutMutationConflict();
  if (payable.balanceCents < 0) throw new AffiliatePayoutMutationConflict();
  return payable.balanceCents;
}


// Keep database conflict classification beside the affiliate payout domain.
export function isAffiliatePayoutMutationConflict(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error &&
    (error.code === "P2002" || error.code === "P2025" || error.code === "P2034");
}
