import { z } from "zod";

/** Outcomes the status form may record. `cancelled` is separate: it also releases the settlement (payout-reissue.ts). */
export const PayoutItemTargetStatus = z.enum(["paid", "failed", "retrying"]);
export type PayoutItemTargetStatusValue = z.infer<typeof PayoutItemTargetStatus>;

/** A21-04: the item, and a batch whose items are all cancelled. Terminal; its money is paid through another batch. */
export const PAYOUT_CANCELLED_STATUS = "cancelled";
/** A21-04: only a payout the bank returned can be cancelled and issued again. */
export const PAYOUT_CANCELLABLE_STATUS = "failed";
/** A21-04: the only items a bank transfer file may contain; the others are paid already or must not be paid. */
export const PAYOUT_TRANSFERABLE_STATUSES: readonly string[] = ["pending", "retrying"];

const allowedTransitions: Record<string, ReadonlySet<PayoutItemTargetStatusValue>> = {
  pending: new Set(["paid", "failed"]),
  failed: new Set(["retrying"]),
  retrying: new Set(["paid", "failed"]),
  paid: new Set(),
  cancelled: new Set(),
};

export function canTransitionPayoutItem(currentStatus: string, targetStatus: PayoutItemTargetStatusValue) {
  return allowedTransitions[currentStatus]?.has(targetStatus) ?? false;
}

export function canMarkPayoutBatchExported(currentStatus: string) {
  return currentStatus === "draft";
}

/** Items that still count towards their batch. */
export function livePayoutItems<Item extends { status: string }>(items: readonly Item[]) {
  return items.filter((item) => item.status !== PAYOUT_CANCELLED_STATUS);
}

export function isTransferablePayoutItem(item: { status: string }) {
  return PAYOUT_TRANSFERABLE_STATUSES.includes(item.status);
}

/** The batch status from its items; cancelled items do not count, and a batch with nothing else is cancelled. */
export function derivePayoutBatchStatus(
  itemStatuses: string[],
  fallbackStatus: string,
) {
  const live = itemStatuses.filter((status) => status !== PAYOUT_CANCELLED_STATUS);
  if (live.length === 0) return itemStatuses.length > 0 ? PAYOUT_CANCELLED_STATUS : fallbackStatus;
  if (live.every((status) => status === "paid")) return "completed";
  if (live.includes("retrying")) return "retrying";
  if (live.includes("failed")) return "failed";
  return fallbackStatus;
}

type CancelledPayoutNote = { settlementId: string; monthKey: string; bankReason: string; cancelReason: string };

const oneLine = (value: string) => value.replace(/\s+/gu, " ").trim();
const CANCELLED_NOTE = /^原 (\d{4}-\d{2}) 月結（([A-Za-z0-9_-]+)）已取消出款\n銀行退回原因：(.*)\n取消原因：(.*)$/u;

/**
 * What a cancelled item keeps in `failReason`. The item gives up its
 * `settlementId` (the unique index allows one item per settlement), so the text
 * is where the item itself still names the settlement it was made for.
 */
export function formatCancelledPayoutNote(note: CancelledPayoutNote) {
  return `原 ${note.monthKey} 月結（${note.settlementId}）已取消出款\n銀行退回原因：${oneLine(note.bankReason)}\n取消原因：${oneLine(note.cancelReason)}`;
}

/** Reads that text back for the pages; null for any other reason text. */
export function parseCancelledPayoutNote(item: { status: string; failReason: string | null }): CancelledPayoutNote | null {
  if (item.status !== PAYOUT_CANCELLED_STATUS) return null;
  const match = CANCELLED_NOTE.exec(item.failReason ?? "");
  return match ? { monthKey: match[1]!, settlementId: match[2]!, bankReason: match[3]!, cancelReason: match[4]! } : null;
}
