import type { AffiliatePayout, Prisma } from "@prisma/client";
import { auditSnapshot, writeAuditLogInTransaction } from "./audit";
import { commissionLedgerBalance, commissionLedgerPayableState } from "./affiliate-commission-accounting";
import { isRetryableTransactionConflict } from "./serializable-retry";

type PayoutClient = Pick<Prisma.TransactionClient, "affiliateCommission" | "affiliateCommissionLedgerEntry" | "affiliatePayout" | "auditLog" | "affiliateRemunerationSnapshot" | "settlement">;

/** Shown to the merchant as the void reason of an automatically closed payout. */
export const AFFILIATE_PAYOUT_NOTHING_PAYABLE_REASON = "這期佣金已因作廢、退款或拒付全數沖回，沒有應付款項，系統自動結案。";

type AffiliateMonth = { vendorId: string; affiliateId: string; monthKey: string };

function isUnsettled(status: string) {
  return status === "pending" || status === "approved";
}

/**
 * A20-04: a commission still unsettled in a locked month arrived after the lock
 * (rows of an earlier version; new ones are booked into the next open month).
 * It is not part of this month's payout, and the next settlement lock moves it
 * to the month that pays it. Without a locked settlement nothing is assumed.
 */
async function unsettledArrivedAfterLock(db: Pick<Prisma.TransactionClient, "settlement">, { vendorId, monthKey }: Pick<AffiliateMonth, "vendorId" | "monthKey">) {
  return await db.settlement.count({ where: { vendorId, monthKey, lockedAt: { not: null } } }) > 0;
}

/**
 * A20-04 (MINOR-A): the migration that created the ledger copied the amount of
 * every existing commission as its opening balance, also of those already void.
 * Nothing was ever reversed on them, because nothing was owed. Every void since
 * then appends a reversal, so a void row that has one and still has a balance
 * is a real contradiction and does not match here.
 */
function voidedBeforeLedger(commission: { status: string; ledgerEntries: Array<{ entryType: string }> }) {
  const has = (entryType: string) => commission.ledgerEntries.some((entry) => entry.entryType === entryType);
  return commission.status === "void" && has("opening_balance") && !has("reversal");
}

/**
 * Whether a pending payout of 0 may be closed as "nothing to pay" (A19-03).
 * The automatic close, the merchant's manual close and the merchant page all
 * use this one answer:
 * - `amount_unknown`: a locked commission never reached the ledger, or a
 *   balance contradicts the 0. Its amount is unknown, not 0.
 * - `unsettled_commission`: a pending or approved commission of the same month
 *   still has a balance, or no ledger entry yet, and the month is not locked
 *   (after the lock it belongs to a later payout, A20-04).
 * - `exported_quote`: a withholding quote was exported, so the merchant may
 *   already have wired it. Only the merchant can say; never closed silently.
 */
export type ZeroAffiliatePayoutState = "closable" | "amount_unknown" | "unsettled_commission" | "exported_quote";

export async function zeroAffiliatePayoutState(db: PayoutClient, payout: AffiliateMonth & { id: string }): Promise<ZeroAffiliatePayoutState> {
  const { vendorId, affiliateId, monthKey } = payout;
  const commissions = await db.affiliateCommission.findMany({
    where: { vendorId, affiliateId, monthKey },
    select: { id: true, status: true, ledgerEntries: { select: { entryType: true } } },
  });
  let unsettled = false;
  for (const commission of commissions) {
    if (voidedBeforeLedger(commission)) continue;
    const balanceCents = await commissionLedgerBalance(db, vendorId, commission.id);
    const unknown = commission.status !== "void" && commission.ledgerEntries.length === 0;
    if (balanceCents === 0 && !unknown) continue;
    if (!isUnsettled(commission.status)) return "amount_unknown";
    unsettled = true;
  }
  if (unsettled && !await unsettledArrivedAfterLock(db, payout)) return "unsettled_commission";
  return await db.affiliateRemunerationSnapshot.count({ where: { vendorId, affiliateId, payoutId: payout.id, status: "exported" } }) > 0
    ? "exported_quote"
    : "closable";
}

/** Nothing left to pay. An adjustment that offsets a remaining commission is not this case. */
export function isZeroAffiliatePayout(payout: Pick<AffiliatePayout, "commissionAmountCents" | "finalAmountCents">) {
  return payout.commissionAmountCents === 0 && payout.finalAmountCents === 0;
}

/** The one write that closes a payout of 0; it never touches a payout with an amount. */
async function closeZeroPayout(db: PayoutClient, payout: { id: string; vendorId: string }, outcomeReason: string) {
  const closed = await db.affiliatePayout.updateMany({
    where: { id: payout.id, vendorId: payout.vendorId, status: "pending", payoutItemId: null, commissionAmountCents: 0, finalAmountCents: 0 },
    data: { status: "void", outcomeReason },
  });
  if (closed.count !== 1) throw new AffiliatePayoutMutationConflict();
}

/**
 * Closes the affiliate-month's payout as `void` when nothing is left to pay
 * (A19-03). `void` is not a transfer (never `paid`) and not work left for the
 * merchant (not `pending`). Called after every write that can take the last
 * commission of a month to 0, including commissions outside the payout: one of
 * those may be the only reason it is still open.
 */
export async function closeAffiliatePayoutWithNothingPayable(db: PayoutClient, input: AffiliateMonth) {
  const payout = await db.affiliatePayout.findUnique({ where: { vendorId_affiliateId_monthKey: input } });
  if (payout?.status !== "pending" || payout.payoutItemId !== null || !isZeroAffiliatePayout(payout)) return;
  if (await zeroAffiliatePayoutState(db, payout) !== "closable") return;
  await closeZeroPayout(db, payout, AFFILIATE_PAYOUT_NOTHING_PAYABLE_REASON);
  await writeAuditLogInTransaction(db, {
    vendorId: input.vendorId,
    actorLabel: "system:affiliate_payout_reconcile",
    action: "close_affiliate_payout_nothing_payable",
    targetType: "AffiliatePayout",
    targetId: payout.id,
    before: auditSnapshot(payout),
    after: auditSnapshot({ status: "void", commissionAmountCents: 0, finalAmountCents: 0, reason: AFFILIATE_PAYOUT_NOTHING_PAYABLE_REASON }),
  });
}

const EXPORTED_TRANSFER_NOTES: Readonly<Record<string, string>> = {
  not_transferred: "試算匯出後佣金全數沖回，商家確認沒有轉帳：",
  transferred: "試算匯出後佣金全數沖回，商家回報已經轉帳：",
};

/**
 * The merchant closes a payout of 0 by hand, inside the payout outcome
 * transaction. Same checks as the automatic close; after an export the
 * merchant must also say whether the exported amount was already transferred,
 * and that answer is kept in the void reason and the audit row. No ledger entry
 * is written: every balance is already 0. Locked rows left at 0 (a lost dispute
 * keeps the status) settle as void, as for any payout the merchant voids.
 */
export async function closeZeroAffiliatePayoutByMerchant(
  db: PayoutClient,
  payout: AffiliatePayout,
  input: { reason: string; exportedTransfer: string; actor: { id: string; role: string } },
) {
  const state = await zeroAffiliatePayoutState(db, payout);
  if (state === "amount_unknown" || state === "unsettled_commission") throw new AffiliatePayoutMutationConflict();
  const exported = state === "exported_quote";
  const note = exported && Object.hasOwn(EXPORTED_TRANSFER_NOTES, input.exportedTransfer) ? EXPORTED_TRANSFER_NOTES[input.exportedTransfer] : undefined;
  if (exported && !note) throw new AffiliatePayoutInputError("transfer_answer_required");
  const outcomeReason = `${note ?? ""}${input.reason}`;
  if (outcomeReason.length > 500) throw new AffiliatePayoutInputError("reason_too_long");
  await closeZeroPayout(db, payout, outcomeReason);
  await db.affiliateCommission.updateMany({
    where: { vendorId: payout.vendorId, affiliateId: payout.affiliateId, monthKey: payout.monthKey, status: "locked" },
    data: { status: "void", settledAt: new Date() },
  });
  const exportedSnapshots = exported
    ? await db.affiliateRemunerationSnapshot.findMany({ where: { vendorId: payout.vendorId, affiliateId: payout.affiliateId, payoutId: payout.id, status: "exported" }, orderBy: { revision: "asc" }, select: { id: true } })
    : [];
  await writeAuditLogInTransaction(db, {
    vendorId: payout.vendorId,
    actorId: input.actor.id,
    actorLabel: input.actor.role,
    action: "mark_affiliate_payout_void",
    targetType: "AffiliatePayout",
    targetId: payout.id,
    before: auditSnapshot(payout),
    after: auditSnapshot({
      status: "void", finalAmountCents: 0, reason: outcomeReason,
      ...(exported ? { exportedTransfer: input.exportedTransfer, exportedSnapshotIds: exportedSnapshots.map((snapshot) => snapshot.id) } : {}),
    }),
  });
}

/**
 * The commissions a payout outcome settles: the month's locked rows, and its
 * void rows (checked to be 0). An unsettled one that arrived after the lock is
 * left for the month that pays it (A20-04); any other status is refused.
 */
export async function payoutOutcomeCommissions(db: PayoutClient, payout: AffiliateMonth) {
  const { vendorId, affiliateId, monthKey } = payout;
  const month = await db.affiliateCommission.findMany({
    where: { vendorId, affiliateId, monthKey },
    select: { id: true, affiliateId: true, status: true },
  });
  const commissions = month.filter((commission) => !isUnsettled(commission.status));
  if (commissions.length !== month.length && !await unsettledArrivedAfterLock(db, payout)) throw new AffiliatePayoutMutationConflict();
  if (commissions.length === 0 || commissions.some((commission) => !["locked", "void"].includes(commission.status) || commission.affiliateId !== affiliateId)) {
    throw new AffiliatePayoutMutationConflict();
  }
  return commissions;
}

/** Existing paid/exported payouts stay immutable. Pending merchant payouts
 * retain the original adjustment and expose dispute holds separately. A payout
 * that ends at 0 closes in the same transaction when it may. */
export async function reconcileAffiliatePendingPayout(db: PayoutClient, input: AffiliateMonth) {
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
  const changed = await db.affiliatePayout.updateMany({ where: { id: payout.id, vendorId: input.vendorId, status: "pending", payoutItemId: null }, data: { commissionAmountCents, heldAmountCents, finalAmountCents } });
  if (changed.count !== 1) throw new Error("聯盟出款狀態已被其他交易變更。");
  if (isZeroAffiliatePayout({ commissionAmountCents, finalAmountCents })) await closeAffiliatePayoutWithNothingPayable(db, input);
}

export class AffiliatePayoutMutationConflict extends Error {}

/** The merchant's own input is refused; the page explains the `code` (A20-04). */
export class AffiliatePayoutInputError extends Error {
  constructor(readonly code: "transfer_answer_required" | "reason_too_long") {
    super(code);
  }
}

/** The stored amounts must add up, and 0 is never a transfer (A19-03): a payout
 * of 0 can only be closed as void. */
export function payoutAmountAllowsOutcome(
  payout: Pick<AffiliatePayout, "commissionAmountCents" | "adjustmentAmountCents" | "finalAmountCents">,
  outcome: "paid" | "void",
) {
  if (payout.finalAmountCents !== payout.commissionAmountCents + payout.adjustmentAmountCents) return false;
  return outcome === "void" ? payout.finalAmountCents >= 0 : payout.finalAmountCents > 0;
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
  return isRetryableTransactionConflict(error) || (typeof error === "object" && error !== null && "code" in error &&
    (error.code === "P2002" || error.code === "P2025"));
}
