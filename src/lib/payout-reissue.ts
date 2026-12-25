import type { PrismaClient } from "@prisma/client";
import { auditSnapshot, writeAuditLogInTransaction } from "@/lib/audit";
import { sumLedgerCents } from "@/lib/ledger-cents";
import { derivePayoutBatchStatus, formatCancelledPayoutNote, livePayoutItems, PAYOUT_CANCELLABLE_STATUS, PAYOUT_CANCELLED_STATUS } from "@/lib/payout-state";
import { isRetryableTransactionConflict, runSerializable } from "@/lib/serializable-retry";

export const PAYOUT_CANCEL_REASON_MAX_LENGTH = 500;

/**
 * - `not_cancellable`: unknown item, or no longer `failed` (paid, being retried,
 *   already cancelled, or another request won).
 * - `no_settlement`: an item that was never bound to a settlement has nothing a
 *   new batch could pay.
 * - `conflict`: the settlement no longer matches the item; nothing is written.
 */
export type CancelFailedPayoutResult = { status: "cancelled" | "not_cancellable" | "no_settlement" | "conflict" };

class PayoutReissueConflict extends Error {}

/**
 * A21-04: the bank returned a platform payout, usually because the account was
 * wrong. Cancels that item and releases its settlement, in one Serializable
 * transaction, so the settlement can enter a new batch, which reads the
 * merchant's current payout account.
 *
 * The item stays as history: amount, the account it was sent to, the bank's
 * reason and the reason given here. Everything is read from server records and
 * the vendor of the item binds every write. Of two requests for the same item
 * (cancel twice, or cancel and retry) one finds it no longer `failed`.
 */
export async function cancelFailedPayoutItem(
  db: Pick<PrismaClient, "$transaction">,
  input: { itemId: string; reason: string; actor: { id: string; role: string } },
): Promise<CancelFailedPayoutResult> {
  try {
    return await runSerializable(db, async (tx) => {
      const item = await tx.payoutItem.findUnique({ where: { id: input.itemId }, omit: { bankAccountEncrypted: true }, include: { settlement: true, payoutBatch: true } });
      if (item?.status !== PAYOUT_CANCELLABLE_STATUS) return { status: "not_cancellable" };
      const { settlement, payoutBatch, ...itemRow } = item;
      if (!settlement) return { status: "no_settlement" };

      const cancelled = await tx.payoutItem.updateMany({
        where: { id: item.id, vendorId: item.vendorId, payoutBatchId: item.payoutBatchId, settlementId: settlement.id, status: PAYOUT_CANCELLABLE_STATUS },
        data: {
          status: PAYOUT_CANCELLED_STATUS,
          settlementId: null,
          failReason: formatCancelledPayoutNote({
            settlementId: settlement.id, monthKey: settlement.monthKey, bankReason: item.failReason ?? "未記錄", cancelReason: input.reason,
          }),
        },
      });
      if (cancelled.count !== 1) throw new PayoutReissueConflict();

      // Back to what lockSettlementAction left, so createPayoutBatchAction can claim it again.
      const released = await tx.settlement.updateMany({
        where: {
          id: settlement.id,
          vendorId: item.vendorId,
          payoutBatchId: item.payoutBatchId,
          finalPayoutAmountCents: item.payoutAmountCents,
          status: "ready_for_payout",
          lockedAt: { not: null },
          paidAt: null,
        },
        data: { status: "locked", payoutBatchId: null, batchNumber: null, payoutDate: null },
      });
      if (released.count !== 1) throw new PayoutReissueConflict();

      const items = await tx.payoutItem.findMany({ where: { payoutBatchId: item.payoutBatchId }, select: { status: true, payoutAmountCents: true } });
      const live = livePayoutItems(items);
      // `failed` and `retrying` describe items; without one, the batch is back to exported or draft.
      const batchStatus = derivePayoutBatchStatus(items.map((row) => row.status), payoutBatch.exportedAt ? "exported" : "draft");
      const batch = await tx.payoutBatch.update({
        where: { id: payoutBatch.id },
        data: {
          status: batchStatus,
          totalCount: live.length,
          totalAmountCents: sumLedgerCents(live.map((row) => row.payoutAmountCents)),
          ...(batchStatus === "completed" && !payoutBatch.executedAt ? { executedAt: new Date() } : {}),
        },
      });

      await writeAuditLogInTransaction(tx, {
        vendorId: item.vendorId,
        actorId: input.actor.id,
        actorLabel: input.actor.role,
        action: "cancel_failed_payout_item",
        targetType: "PayoutItem",
        targetId: item.id,
        before: auditSnapshot({ item: { ...itemRow, bankAccountDisplayNumber: `****${itemRow.bankAccountDisplayNumber.slice(-4)}` }, batch: payoutBatch, settlement: { id: settlement.id, monthKey: settlement.monthKey, status: settlement.status, payoutBatchId: settlement.payoutBatchId, batchNumber: settlement.batchNumber } }),
        after: auditSnapshot({ status: PAYOUT_CANCELLED_STATUS, reason: input.reason, bankReturnConfirmed: true, releasedSettlementId: settlement.id, monthKey: settlement.monthKey, payoutAmountCents: item.payoutAmountCents, batch }),
      });
      return { status: "cancelled" };
    }, { attempts: 3, retryOn: isRetryableTransactionConflict });
  } catch (error) {
    if (error instanceof PayoutReissueConflict || isRetryableTransactionConflict(error)) return { status: "conflict" };
    throw error;
  }
}
