import type { Prisma } from "@prisma/client";
import { auditSnapshot, requestAuditMeta } from "@/lib/audit";
import { getDb } from "@/lib/db";
import {
  closeManualReconciliationEvents,
  isOversoldReconciliationEventId,
  isRefundCompletionReconciliationEventId,
  MANUAL_RECONCILIATION_RESOLVED_STATUS,
  MANUAL_RECONCILIATION_STATUS,
  manualReconciliationCloseResolution,
  manualReconciliationHold,
  OVERSOLD_RECONCILIATION_REASON,
  PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY,
  REFUND_COMPLETION_RECONCILIATION_REASON,
  withoutManualReconciliationHold,
} from "@/lib/payment-webhook-manual-reconciliation";
import { isTransientTransactionConflict, runSerializable } from "@/lib/serializable-retry";

/**
 * A8-b (R-10, PAY-05): a platform finance administrator closes one
 * needs_manual_reconciliation WebhookEvent after settling it outside the
 * system (for example confirming at PayUni that nothing was collected, or
 * refunding the buyer in the PayUni back office).
 *
 * Closing only takes the event out of the queue and removes the
 * `paymentManualReconciliation` hold it put on the pending payment. The stock
 * is not released here: once the hold is gone, the existing inventory expiry
 * job finishes the unpaid checkout exactly as it would have without the hold
 * (reservation released, payment and order expired, upgrade credit returned),
 * when the reservation's own expiry has passed (A8 review M-1). Closing never
 * changes an amount, the payment status, refund records, the order or
 * commissions, and never calls a payment provider.
 */
export const MANUAL_RECONCILIATION_CLOSE_REASONS = {
  provider_not_collected: "已向金流確認沒有收款（或授權已取消）",
  refunded_at_provider: "已在金流後台全額退款給買家",
  duplicate_or_test: "重複或測試通知，不需處理",
  other: "其他（請在備註說明）",
} as const;
export type ManualReconciliationCloseReason = keyof typeof MANUAL_RECONCILIATION_CLOSE_REASONS;
export const MANUAL_RECONCILIATION_CLOSE_NOTE_MAX_LENGTH = 500;
export const MANUAL_RECONCILIATION_CLOSE_AUDIT_ACTION = "payment_webhook_manual_reconciliation_closed";

export type ManualReconciliationCloseInputError = "reason" | "note" | "note_required" | "confirm";

/** Validates the form fields; never trusts anything but the fixed reasons. */
export function validateManualReconciliationCloseInput(input: { reason: unknown; note: unknown; confirmed: unknown }):
  | { ok: true; reason: ManualReconciliationCloseReason; note: string | null }
  | { ok: false; error: ManualReconciliationCloseInputError } {
  const reason = typeof input.reason === "string" && Object.hasOwn(MANUAL_RECONCILIATION_CLOSE_REASONS, input.reason)
    ? input.reason as ManualReconciliationCloseReason
    : null;
  if (!reason) return { ok: false, error: "reason" };
  if (input.note !== null && input.note !== undefined && typeof input.note !== "string") return { ok: false, error: "note" };
  const note = typeof input.note === "string" ? input.note.trim() : "";
  if (note.length > MANUAL_RECONCILIATION_CLOSE_NOTE_MAX_LENGTH) return { ok: false, error: "note" };
  if (reason === "other" && note.length === 0) return { ok: false, error: "note_required" };
  if (input.confirmed !== "yes") return { ok: false, error: "confirm" };
  return { ok: true, reason, note: note.length > 0 ? note : null };
}

/**
 * What happened to the payment's hold: removed; kept because another open
 * reconciliation for the same payment still needs it; or none to remove (no
 * matched payment, no hold, or a payment no longer pending).
 */
export type ManualReconciliationHoldOutcome = "removed" | "kept" | "none";

export type ManualReconciliationCloseResult =
  | { status: "closed"; webhookEventId: string; transactionId: string | null; hold: ManualReconciliationHoldOutcome }
  | { status: "already_closed" | "not_found" | "not_pending" | "reason_not_allowed" };

/**
 * A7 (R-08): an oversold payment was verified as collected, so "nothing was
 * collected" and "duplicate or test" are always wrong for it. Finance closes
 * it after refunding at PayUni, or with an explained other reason; a full
 * refund through the platform closes it automatically.
 */
export const OVERSOLD_CLOSE_REASONS: readonly ManualReconciliationCloseReason[] = ["refunded_at_provider", "other"];

/** Whether an event is an oversold refund work item (by its reason or its server-made id). */
export function isOversoldReconciliationEvent(event: { eventId: string; payload: Prisma.JsonValue }) {
  return jsonObject(jsonObject(event.payload).reconciliation).reason === OVERSOLD_RECONCILIATION_REASON
    || isOversoldReconciliationEventId(event.eventId);
}

/**
 * A8-03: PayUni accepted a platform refund that this system could not book.
 * The money has already left, so "nothing collected", "duplicate or test" and
 * "refunded in the PayUni back office" all misdescribe it. Finance books the
 * refund through the PayUni refund reconciliation and closes the event with
 * an explained other reason.
 */
export const REFUND_COMPLETION_CLOSE_REASONS: readonly ManualReconciliationCloseReason[] = ["other"];

/**
 * Whether an event is an unbooked PayUni refund: both its server-made id
 * (`manual:refund-completion:<RefundRecord id>`) and its recorded reason
 * must match (review n-4), so no other event is offered only "other".
 */
export function isRefundCompletionReconciliationEvent(event: { eventId: string; payload: Prisma.JsonValue }) {
  return jsonObject(jsonObject(event.payload).reconciliation).reason === REFUND_COMPLETION_RECONCILIATION_REASON
    && isRefundCompletionReconciliationEventId(event.eventId);
}

/** The recorded completion failure category of such an event, or null when absent or not a short code. */
export function refundCompletionFailureCategory(payload: Prisma.JsonValue) {
  const failure = jsonObject(jsonObject(payload).reconciliation).failure;
  return typeof failure === "string" && /^[a-z_]{1,64}$/.test(failure) ? failure : null;
}

/** The close reasons offered for an event; the close action enforces the same list. */
export function allowedManualReconciliationCloseReasons(event: { eventId: string; payload: Prisma.JsonValue }): readonly ManualReconciliationCloseReason[] {
  if (isRefundCompletionReconciliationEvent(event)) return REFUND_COMPLETION_CLOSE_REASONS;
  if (isOversoldReconciliationEvent(event)) return OVERSOLD_CLOSE_REASONS;
  return Object.keys(MANUAL_RECONCILIATION_CLOSE_REASONS) as ManualReconciliationCloseReason[];
}

export class ManualReconciliationCloseConflictError extends Error {
  constructor() {
    super("Manual reconciliation event changed while closing.");
    this.name = "ManualReconciliationCloseConflictError";
  }
}

function jsonObject(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function boundedId(value: unknown) {
  return typeof value === "string" && value.length > 0 && value.length <= 191 ? value : null;
}

/**
 * The payment id a reconciliation event names in `payload.reconciliation.matchedTransaction`
 * (bounded; never trusted alone: callers bind it to the event's vendor in the query).
 */
export function reconciliationMatchedTransactionId(payload: Prisma.JsonValue) {
  return boundedId(jsonObject(jsonObject(payload).reconciliation).matchedTransaction);
}

const TRANSACTION_SELECT = { id: true, vendorId: true, status: true, metadata: true } as const;

/**
 * The payment a reconciliation event belongs to, read only from server
 * records and always bound to the event's own vendor: the transaction both
 * recorders store in `payload.reconciliation.matchedTransaction`, or else the
 * one pending payment whose hold names this event.
 */
async function findReconciledTransaction(tx: Prisma.TransactionClient, event: { id: string; vendorId: string | null; payload: Prisma.JsonValue }) {
  if (!event.vendorId) return null;
  const matched = reconciliationMatchedTransactionId(event.payload);
  if (matched) {
    const transaction = await tx.paymentTransaction.findFirst({ where: { id: matched, vendorId: event.vendorId }, select: TRANSACTION_SELECT });
    if (transaction) return transaction;
  }
  const holders = await tx.paymentTransaction.findMany({
    where: { vendorId: event.vendorId, metadata: { path: [PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY, "webhookEventId"], equals: event.id } },
    select: TRANSACTION_SELECT,
    take: 2,
  });
  // Never guess between two payments.
  return holders.length === 1 ? holders[0]! : null;
}

export async function closeManualReconciliationEvent(input: {
  webhookEventId: string;
  actorId: string;
  reason: ManualReconciliationCloseReason;
  note: string | null;
  now?: Date;
}): Promise<ManualReconciliationCloseResult> {
  const meta = await requestAuditMeta();
  return runSerializable(getDb(), async (tx): Promise<ManualReconciliationCloseResult> => {
    const now = input.now ?? new Date();
    const event = await tx.webhookEvent.findUnique({
      where: { id: input.webhookEventId },
      select: { id: true, vendorId: true, provider: true, eventId: true, status: true, payload: true },
    });
    if (!event) return { status: "not_found" };
    // Idempotent: a second close reports the earlier result and writes nothing.
    if (event.status === MANUAL_RECONCILIATION_RESOLVED_STATUS) return { status: "already_closed" };
    if (event.status !== MANUAL_RECONCILIATION_STATUS) return { status: "not_pending" };
    if (!allowedManualReconciliationCloseReasons(event).includes(input.reason)) {
      return { status: "reason_not_allowed" };
    }

    const transaction = await findReconciledTransaction(tx, event);
    const hold = transaction ? manualReconciliationHold(transaction.metadata) : null;
    const reservationBefore = transaction
      ? await tx.inventoryReservation.findUnique({ where: { paymentTransactionId: transaction.id }, select: { vendorId: true, status: true } })
      : null;

    const closed = await closeManualReconciliationEvents(
      tx,
      { id: event.id, vendorId: event.vendorId },
      manualReconciliationCloseResolution(input.reason),
      now,
    );
    if (closed.count !== 1) throw new ManualReconciliationCloseConflictError();

    let holdOutcome: ManualReconciliationHoldOutcome = "none";
    if (transaction && hold && transaction.status === "pending") {
      // Another open reconciliation for the same payment still needs the hold.
      const holdEventIds = [boundedId(hold.webhookEventId), boundedId(hold.lastWebhookEventId)]
        .filter((id): id is string => id !== null && id !== event.id);
      const otherOpen = await tx.webhookEvent.count({
        where: {
          id: { not: event.id },
          vendorId: transaction.vendorId,
          status: MANUAL_RECONCILIATION_STATUS,
          OR: [
            { payload: { path: ["reconciliation", "matchedTransaction"], equals: transaction.id } },
            ...(holdEventIds.length > 0 ? [{ id: { in: holdEventIds } }] : []),
          ],
        },
      });
      if (otherOpen === 0) {
        const released = await tx.paymentTransaction.updateMany({
          where: { id: transaction.id, vendorId: transaction.vendorId, status: "pending" },
          data: { metadata: withoutManualReconciliationHold(jsonObject(transaction.metadata)) as Prisma.InputJsonObject },
        });
        if (released.count !== 1) throw new ManualReconciliationCloseConflictError();
        holdOutcome = "removed";
      } else {
        holdOutcome = "kept";
      }
    }

    await tx.auditLog.create({
      data: {
        vendorId: event.vendorId,
        actorId: input.actorId,
        actorLabel: "platform_admin",
        action: MANUAL_RECONCILIATION_CLOSE_AUDIT_ACTION,
        targetType: "WebhookEvent",
        targetId: event.id,
        before: auditSnapshot({
          eventStatus: event.status,
          provider: event.provider,
          transactionId: transaction?.id ?? null,
          transactionStatus: transaction?.status ?? null,
          held: Boolean(hold),
          reservationStatus: reservationBefore?.status ?? null,
        }),
        after: auditSnapshot({
          eventStatus: MANUAL_RECONCILIATION_RESOLVED_STATUS,
          closeReason: input.reason,
          closeNote: input.note,
          transactionStatus: transaction?.status ?? null,
          hold: holdOutcome,
        }),
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      },
    });

    return { status: "closed", webhookEventId: event.id, transactionId: transaction?.id ?? null, hold: holdOutcome };
  }, { attempts: 5, retryOn: isTransientTransactionConflict });
}
