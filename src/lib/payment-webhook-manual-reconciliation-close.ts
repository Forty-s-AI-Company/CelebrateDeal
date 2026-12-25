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
  oversoldReconciliationEventId,
  PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY,
  REFUND_COMPLETION_RECONCILIATION_REASON,
  withoutManualReconciliationHold,
} from "@/lib/payment-webhook-manual-reconciliation";
import {
  bookOversoldProviderRefund,
  type OversoldProviderPostRefund,
  type OversoldProviderRefundActor,
  type OversoldProviderRefundBooking,
  oversoldPaymentHasPendingRefund,
} from "@/lib/oversold-provider-refund";
import { applyPostRefundAfterCommit } from "@/lib/payment-post-refund";
import { platformPaymentWorkItemReason } from "@/lib/platform-payment-work-items";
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
 * calls a payment provider. It never changes an amount, the payment status,
 * refund records, the order or commissions, with one exception (A9-01):
 * closing an oversold refund work item as `refunded_at_provider` books that
 * provider-side full refund (oversold-provider-refund.ts), so the merchant's
 * settlement matches a platform refund of the same payment.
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
  | {
    status: "closed";
    webhookEventId: string;
    transactionId: string | null;
    hold: ManualReconciliationHoldOutcome;
    /** A9-01: present only when closing booked the provider-side refund of an oversold payment. */
    providerRefund?: OversoldProviderRefundBooking;
  }
  /**
   * A9-01: `refund_in_progress`: an oversold payment closed as refunded at the
   * provider, or (A21-02) a plan or invoice payment that was not used, still
   * has a platform refund waiting for PayUni. `note_required`:
   * that close has no note (PayUni refund number or date). Nothing was written.
   */
  | { status: "already_closed" | "not_found" | "not_pending" | "reason_not_allowed" | "refund_in_progress" | "note_required" };

/**
 * A7 (R-08): an oversold payment was verified as collected, so "nothing was
 * collected" and "duplicate or test" are always wrong for it. Finance closes
 * it after refunding at PayUni, or with an explained other reason; a full
 * refund through the platform closes it automatically.
 */
export const OVERSOLD_CLOSE_REASONS: readonly ManualReconciliationCloseReason[] = ["refunded_at_provider", "other"];

/**
 * A21-02: a replaced plan's payment, an invoice payment that did not settle
 * its invoice, or a second trade. The money was verified as collected, so the
 * same two reasons fit. Unlike an oversold item, closing one as refunded at
 * the provider books no refund here; the note is what finance reconciles with.
 */
export const COLLECTED_PAYMENT_CLOSE_REASONS: readonly ManualReconciliationCloseReason[] = ["refunded_at_provider", "other"];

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
  if (platformPaymentWorkItemReason(event)) return COLLECTED_PAYMENT_CLOSE_REASONS;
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

/**
 * Removes the hold a pending payment carries for manual reconciliation, unless
 * another open reconciliation for the same payment still needs it.
 */
async function releaseHoldUnlessStillNeeded(
  tx: Prisma.TransactionClient,
  input: {
    eventId: string;
    transaction: { id: string; vendorId: string; metadata: Prisma.JsonValue };
    hold: Record<string, unknown>;
  },
): Promise<ManualReconciliationHoldOutcome> {
  const { eventId, transaction, hold } = input;
  const holdEventIds = [boundedId(hold.webhookEventId), boundedId(hold.lastWebhookEventId)]
    .filter((id): id is string => id !== null && id !== eventId);
  const otherOpen = await tx.webhookEvent.count({
    where: {
      id: { not: eventId },
      vendorId: transaction.vendorId,
      status: MANUAL_RECONCILIATION_STATUS,
      OR: [
        { payload: { path: ["reconciliation", "matchedTransaction"], equals: transaction.id } },
        ...(holdEventIds.length > 0 ? [{ id: { in: holdEventIds } }] : []),
      ],
    },
  });
  if (otherOpen > 0) return "kept";
  const released = await tx.paymentTransaction.updateMany({
    where: { id: transaction.id, vendorId: transaction.vendorId, status: "pending" },
    data: { metadata: withoutManualReconciliationHold(jsonObject(transaction.metadata)) as Prisma.InputJsonObject },
  });
  if (released.count !== 1) throw new ManualReconciliationCloseConflictError();
  return "removed";
}

/**
 * A9-01: the payment whose provider-side full refund this close books: only
 * for an oversold refund work item closed as `refunded_at_provider`, and only
 * the payment already bound to the event's vendor.
 */
function providerRefundTarget(
  event: { eventId: string; payload: Prisma.JsonValue },
  transaction: { id: string; vendorId: string } | null,
  reason: ManualReconciliationCloseReason,
) {
  if (!transaction || reason !== "refunded_at_provider" || !isOversoldReconciliationEvent(event)) return null;
  // Review NIT-3: the payment must also be the one the work item's server-made
  // id names, the same identification the settlement lock check uses.
  if (event.eventId !== oversoldReconciliationEventId(transaction.id)) return null;
  return { vendorId: transaction.vendorId, paymentTransactionId: transaction.id };
}

/**
 * Whether a platform refund that still waits for PayUni keeps this event open.
 * An unused plan or invoice payment closes by itself once that refund is
 * booked (A21-02), so no reason fits before. A duplicate capture is about the
 * second trade, which a platform refund never returns.
 */
async function platformRefundBlocksClose(
  tx: Prisma.TransactionClient,
  event: { eventId: string; payload: Prisma.JsonValue },
  transaction: { id: string; vendorId: string } | null,
  providerRefundPayment: ReturnType<typeof providerRefundTarget>,
) {
  const reason = platformPaymentWorkItemReason(event);
  const refunded = providerRefundPayment ?? (transaction && reason && reason !== "duplicate_capture"
    ? { vendorId: transaction.vendorId, paymentTransactionId: transaction.id }
    : null);
  return refunded !== null && await oversoldPaymentHasPendingRefund(tx, refunded);
}

/**
 * A9-01 review MINOR-4: closing an oversold work item as refunded at the
 * provider books a refund, so the note (the PayUni refund number or the
 * refund date) is required to reconcile it later. A21-02: so is it for the
 * other work items of collected money, where it is the only record of that
 * refund. Enforced on the server.
 */
function providerRefundNoteMissing(
  event: { eventId: string; payload: Prisma.JsonValue },
  input: { reason: ManualReconciliationCloseReason; note: string | null },
) {
  return input.reason === "refunded_at_provider" && !input.note?.trim()
    && (isOversoldReconciliationEvent(event) || platformPaymentWorkItemReason(event) !== null);
}

/** A9-01: books the provider-side refund of the close's target payment, if it has one. */
async function bookProviderRefundForClose(
  tx: Prisma.TransactionClient,
  target: { vendorId: string; paymentTransactionId: string } | null,
  now: Date,
  actor: OversoldProviderRefundActor,
): Promise<{ providerRefund: OversoldProviderRefundBooking | undefined; postRefund: OversoldProviderPostRefund | null }> {
  if (!target) return { providerRefund: undefined, postRefund: null };
  const booked = await bookOversoldProviderRefund(tx, { ...target, now, actor });
  // The caller ruled this out in the same Serializable transaction.
  if (booked.status === "refund_in_progress") throw new ManualReconciliationCloseConflictError();
  return booked.status === "booked"
    ? { providerRefund: booked.booking, postRefund: booked.postRefund }
    : { providerRefund: undefined, postRefund: null };
}

/** The before/after audit snapshots of one close (no payload, no buyer data). */
function closeAuditSnapshots(input: {
  event: { status: string; provider: string };
  input: { reason: ManualReconciliationCloseReason; note: string | null };
  transaction: { id: string; status: string } | null;
  held: boolean;
  reservationBefore: { status: string } | null;
  holdOutcome: ManualReconciliationHoldOutcome;
  providerRefund: OversoldProviderRefundBooking | undefined;
}) {
  const { event, transaction, providerRefund } = input;
  return {
    before: auditSnapshot({
      eventStatus: event.status,
      provider: event.provider,
      transactionId: transaction?.id ?? null,
      transactionStatus: transaction?.status ?? null,
      held: input.held,
      reservationStatus: input.reservationBefore?.status ?? null,
    }),
    after: auditSnapshot({
      eventStatus: MANUAL_RECONCILIATION_RESOLVED_STATUS,
      closeReason: input.input.reason,
      closeNote: input.input.note,
      transactionStatus: providerRefund ? "refunded" : transaction?.status ?? null,
      hold: input.holdOutcome,
      ...(providerRefund ? { providerRefund } : {}),
    }),
  };
}

export async function closeManualReconciliationEvent(input: {
  webhookEventId: string;
  actorId: string;
  reason: ManualReconciliationCloseReason;
  note: string | null;
  now?: Date;
}): Promise<ManualReconciliationCloseResult> {
  const meta = await requestAuditMeta();
  const db = getDb();
  type Outcome = { result: ManualReconciliationCloseResult; postRefund: OversoldProviderPostRefund | null };
  const unchanged = (result: ManualReconciliationCloseResult): Outcome => ({ result, postRefund: null });
  const outcome = await runSerializable(db, async (tx): Promise<Outcome> => {
    const now = input.now ?? new Date();
    const event = await tx.webhookEvent.findUnique({
      where: { id: input.webhookEventId },
      select: { id: true, vendorId: true, provider: true, eventId: true, status: true, payload: true },
    });
    if (!event) return unchanged({ status: "not_found" });
    // Idempotent: a second close reports the earlier result and writes nothing.
    if (event.status === MANUAL_RECONCILIATION_RESOLVED_STATUS) return unchanged({ status: "already_closed" });
    if (event.status !== MANUAL_RECONCILIATION_STATUS) return unchanged({ status: "not_pending" });
    if (!allowedManualReconciliationCloseReasons(event).includes(input.reason)) {
      return unchanged({ status: "reason_not_allowed" });
    }
    if (providerRefundNoteMissing(event, input)) return unchanged({ status: "note_required" });

    const transaction = await findReconciledTransaction(tx, event);
    // A9-01: "refunded at the provider" on an oversold work item books that refund.
    const providerRefundPayment = providerRefundTarget(event, transaction, input.reason);
    if (await platformRefundBlocksClose(tx, event, transaction, providerRefundPayment)) {
      return unchanged({ status: "refund_in_progress" });
    }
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

    const holdOutcome = transaction && hold && transaction.status === "pending"
      ? await releaseHoldUnlessStillNeeded(tx, { eventId: event.id, transaction, hold })
      : "none";

    const { providerRefund, postRefund } = await bookProviderRefundForClose(tx, providerRefundPayment, now, {
      actorId: input.actorId, actorLabel: "platform_admin", ipAddress: meta.ipAddress, userAgent: meta.userAgent, note: input.note,
    });

    await tx.auditLog.create({
      data: {
        vendorId: event.vendorId,
        actorId: input.actorId,
        actorLabel: "platform_admin",
        action: MANUAL_RECONCILIATION_CLOSE_AUDIT_ACTION,
        targetType: "WebhookEvent",
        targetId: event.id,
        ...closeAuditSnapshots({ event, input, transaction, held: Boolean(hold), reservationBefore, holdOutcome, providerRefund }),
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      },
    });

    return {
      result: {
        status: "closed",
        webhookEventId: event.id,
        transactionId: transaction?.id ?? null,
        hold: holdOutcome,
        ...(providerRefund ? { providerRefund } : {}),
      },
      postRefund,
    };
  }, { attempts: 5, retryOn: isTransientTransactionConflict });
  // The same after-commit half as every other refund path (F-045); it never throws.
  if (outcome.postRefund) await applyPostRefundAfterCommit(db, outcome.postRefund);
  return outcome.result;
}
