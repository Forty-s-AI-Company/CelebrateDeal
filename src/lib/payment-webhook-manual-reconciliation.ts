import { Prisma } from "@prisma/client";
import { auditSnapshot, requestAuditMeta } from "@/lib/audit";
import { getDb } from "@/lib/db";
import { paymentTradeReference, type PaymentWebhookNotActionableError } from "@/lib/payment-providers/types";
import { redactedJsonSnapshot } from "@/lib/redaction";
import { isTransientTransactionConflict, runSerializable } from "@/lib/serializable-retry";

/**
 * WebhookEvent status for an authentic provider callback that reports a
 * completed collection this system refuses to apply automatically (R448-01),
 * or a legacy stored decision that the current contract cannot re-prove
 * (R448-02). Neither the callback claim nor the retry job processes this
 * status; a finance administrator reconciles it manually.
 */
export const MANUAL_RECONCILIATION_STATUS = "needs_manual_reconciliation";
/** Closed by a later verified paid event for the same trade (RR-01), or by platform finance (A8-b). */
export const MANUAL_RECONCILIATION_RESOLVED_STATUS = "manual_reconciliation_resolved";
/** A closed event put back on the queue by a later refused callback for the same trade state (A8-b). */
export const MANUAL_RECONCILIATION_REOPEN_AUDIT_ACTION = "payment_webhook_manual_reconciliation_reopened";
/** An event closed by the system because a provider query found the trade it lacked (A21-14). */
export const MANUAL_RECONCILIATION_AUTO_CLOSE_AUDIT_ACTION = "payment_webhook_manual_reconciliation_auto_closed";
const MANUAL_RECONCILIATION_EVENT_PREFIX = "manual:";
const PAID_STATUSES = new Set(["paid", "partially_refunded", "refunded"]);

/**
 * Reconciliation events live in their own eventId namespace. They must never
 * occupy the TradeNo:TradeStatus key of a real payment event, or a later
 * verified paid callback would be blocked (RR-01).
 */
export function manualReconciliationEventId(tradeRef: string, tradeStatus: string, paymentType: string | undefined) {
  return `${MANUAL_RECONCILIATION_EVENT_PREFIX}${tradeRef}:${tradeStatus}:${paymentType ?? "none"}`;
}
export const MANUAL_RECONCILIATION_EVENT_TYPE = "manual_reconciliation";

const PENDING_RECONCILE_EVENT_PREFIX = `${MANUAL_RECONCILIATION_EVENT_PREFIX}reconcile:`;

/**
 * A-2 05: a reconciliation event recorded by the pending-payment reconciler
 * (src/lib/payment-pending-reconciliation.ts), keyed by the server's order
 * number. Same namespace rule as above.
 */
export function pendingReconcileManualEventId(orderNumber: string, reason: string) {
  return `${PENDING_RECONCILE_EVENT_PREFIX}${orderNumber}:${reason}`;
}

/**
 * #664 M-2: the reconciler's manual reasons that only meant "no decision yet".
 * A later verified paid event for the order is that decision, so it closes
 * them (resolveManualReconciliationForPaidTrade). Every other reason
 * (refunded_at_provider, capture_cancelled, close_status_unknown,
 * amount_mismatch, multiple_trades, trade_status_unknown,
 * payment_type_not_allowed) reports something a paid event does not explain
 * and stays open for a human.
 */
export const PENDING_RECONCILE_AUTO_RESOLVED_REASONS = [
  "query_attempts_exhausted",
  "provider_pending_exhausted",
  "event_in_progress_exhausted",
  "not_found_after_trade_seen",
  "window_expired",
] as const;

/** Metadata key on a pending PaymentTransaction that holds it from automatic expiry. */
export const PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY = "paymentManualReconciliation";

function metadataObject(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function withoutManualReconciliationHold(metadata: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(metadata).filter(([key]) => key !== PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY));
}

export function paymentHeldForManualReconciliation(metadata: unknown) {
  const hold = metadataObject(metadata)[PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY];
  return Boolean(hold && typeof hold === "object" && !Array.isArray(hold));
}

/**
 * The same test as `paymentHeldForManualReconciliation` on a pending payment,
 * decided inside PostgreSQL for a batch: only the held ids come back, never
 * the metadata JSON (A19-05). `paymentIds` must be server-read ids.
 */
export async function findPendingPaymentsHeldForManualReconciliation(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
  paymentIds: readonly string[],
) {
  if (paymentIds.length === 0) return new Set<string>();
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "PaymentTransaction"
    WHERE "id" = ANY(${[...paymentIds]}::text[]) AND "status" = 'pending'
      AND jsonb_typeof("metadata" -> ${PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY}::text) = 'object'`;
  return new Set(rows.map((row) => row.id));
}

function isUniqueConflict(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2002";
}

/**
 * Records one reconciliation event per provider trade state. Return and
 * Notify of the same callback converge on the same event. The matching
 * pending transaction (resolved only from server records by provider and
 * order number) is held so inventory expiry cannot release a captured
 * payment. No payment, order, commission or inventory state is changed.
 */
export async function recordPaymentWebhookManualReconciliation(input: {
  provider: string;
  error: PaymentWebhookNotActionableError;
  diagnostics: unknown;
}, options: {
  /** Test seam only: runs inside the hold transaction after the event is read. */
  afterEventRead?: () => Promise<void>;
} = {}) {
  const { orderNumber, providerTradeNo, tradeStatus, paymentType } = input.error.identifiers;
  if (!orderNumber || !tradeStatus) return null;
  const db = getDb();
  const eventId = manualReconciliationEventId(providerTradeNo ?? orderNumber, tradeStatus, paymentType);
  const matches = await db.paymentTransaction.findMany({
    where: { providerName: input.provider, orderNumber },
    select: { id: true, vendorId: true, status: true, metadata: true, providerName: true, providerTradeNo: true, orderNumber: true, paymentMode: true },
    take: 2,
  });
  // An ambiguous order number is never attributed to a tenant.
  const transaction = matches.length === 1 ? matches[0]! : null;
  // A verified paid callback already settled this trade (for example Notify
  // before a Return whose unsigned outer Status was altered): nothing to
  // reconcile, no hold and no alert (RR-02). Another trade number is another
  // collection (A21-02 F-4), and a missing one proves nothing (A21-14): both
  // are recorded below.
  const sameTrade = providerTradeNo !== undefined && providerTradeNo === paymentTradeReference(transaction?.providerTradeNo);
  if (transaction && tradeStatus === "1" && PAID_STATUSES.has(transaction.status) && sameTrade) {
    return { event: null, transaction, alreadyPaid: true as const, reopened: false };
  }
  const key = { provider_eventId: { provider: input.provider, eventId } };
  let event = await db.webhookEvent.findUnique({ where: key });
  if (!event) {
    try {
      event = await db.webhookEvent.create({
        data: {
          provider: input.provider,
          eventId,
          eventType: MANUAL_RECONCILIATION_EVENT_TYPE,
          vendorId: transaction?.vendorId ?? null,
          status: MANUAL_RECONCILIATION_STATUS,
          maxRetries: 0,
          errorMessage: `Manual reconciliation required: ${input.error.reason}`,
          payload: {
            raw: redactedJsonSnapshot(input.error.rawSnapshot ?? {}),
            reconciliation: redactedJsonSnapshot({
              reason: input.error.reason,
              orderNumber,
              providerTradeNo: providerTradeNo ?? null,
              // Finance refunds the trade above at the provider, never the booked one.
              ...(transaction && PAID_STATUSES.has(transaction.status) ? { bookedProviderTradeNo: transaction.providerTradeNo } : {}),
              tradeStatus,
              paymentType: paymentType ?? null,
              matchedTransaction: transaction ? transaction.id : null,
            }),
            diagnostics: redactedJsonSnapshot(input.diagnostics),
          } as Prisma.InputJsonObject,
        },
      });
    } catch (error) {
      if (!isUniqueConflict(error)) throw error;
      event = await db.webhookEvent.findUnique({ where: key });
      if (!event) throw error;
    }
  }
  // An expired trade (TradeStatus 4) received no money: record it, but let the
  // reservation expire normally (RR-03).
  const hold = input.error.holdsPaymentForReconciliation && transaction && transaction.status === "pending"
    ? { transaction, reason: input.error.reason }
    : null;
  const recordedEvent = event;
  const meta = await requestAuditMeta();
  // A8 re-review MINOR-A: reading the event, reopening it and writing the
  // hold are one Serializable transaction. A finance close that commits in
  // between (event closed, hold removed) conflicts with the hold write, and
  // the retry reads the closed event and reopens it, so a hold never points
  // at a closed event. Nothing outside the database runs in here.
  const settled = await runSerializable(db, async (tx) => {
    const current = await tx.webhookEvent.findUnique({ where: { id: recordedEvent.id } }) ?? recordedEvent;
    await options.afterEventRead?.();
    let reopened = false;
    if (current.status === MANUAL_RECONCILIATION_RESOLVED_STATUS) {
      // A8-b: the provider still reports a trade this system refuses to apply,
      // after the event was closed (by finance, or by an earlier paid event that
      // did not settle this payment). It goes back on the queue, conditional on
      // still being closed, so a reconciliation is never left unlisted.
      reopened = (await reopenClosedManualReconciliationEvent(tx, current, {
        reason: input.error.reason,
        actorLabel: `webhook:${input.provider}`,
        detail: { tradeStatus, paymentType: paymentType ?? null },
        meta,
      })) === 1;
    }
    // A closed event never carries a hold: only an open one keeps stock.
    const open = reopened || current.status === MANUAL_RECONCILIATION_STATUS;
    if (open && hold) {
      await holdPendingPaymentForEvent(tx, hold.transaction, { reason: hold.reason, webhookEventId: current.id });
    }
    return { event: reopened ? await tx.webhookEvent.findUniqueOrThrow({ where: { id: current.id } }) : current, reopened };
  }, { attempts: 5, retryOn: isTransientTransactionConflict });
  return { ...settled, transaction, alreadyPaid: false as const };
}

/**
 * Puts a closed reconciliation event back on the queue, conditional on it
 * still being closed, with an AuditLog entry in the same client (transaction
 * or not). Shared by the callback recorder and the pending-payment reconciler.
 * Returns the number of events reopened (0 or 1).
 */
export async function reopenClosedManualReconciliationEvent(
  client: Pick<Prisma.TransactionClient, "webhookEvent" | "auditLog">,
  event: { id: string; vendorId: string | null },
  input: { reason: string; actorLabel: string; detail?: Record<string, unknown>; meta: { ipAddress: string | null; userAgent: string | null } },
) {
  const reopened = await client.webhookEvent.updateMany({
    where: { id: event.id, status: MANUAL_RECONCILIATION_RESOLVED_STATUS },
    data: { status: MANUAL_RECONCILIATION_STATUS, processedAt: null, errorMessage: `Manual reconciliation required again: ${input.reason}`.slice(0, 500) },
  });
  if (reopened.count === 1) {
    await client.auditLog.create({
      data: {
        vendorId: event.vendorId,
        actorLabel: input.actorLabel,
        action: MANUAL_RECONCILIATION_REOPEN_AUDIT_ACTION,
        targetType: "WebhookEvent",
        targetId: event.id,
        before: auditSnapshot({ eventStatus: MANUAL_RECONCILIATION_RESOLVED_STATUS }),
        after: auditSnapshot({ eventStatus: MANUAL_RECONCILIATION_STATUS, reason: input.reason, ...input.detail }),
        ipAddress: input.meta.ipAddress,
        userAgent: input.meta.userAgent,
      },
    });
  }
  return reopened.count;
}

/**
 * One atomic jsonb merge on every refused collection, held or not (A8 review
 * m-4): an existing hold keeps its reason and first event and records the
 * latest event; a missing hold (for example one a finance close just removed)
 * is created. Because the payment row is always written, a concurrent finance
 * close in its Serializable transaction sees a write conflict and re-reads
 * instead of removing a hold this event still needs. Other metadata keys are
 * never rewritten, and a payment decided meanwhile is left alone.
 */
async function holdPendingPaymentForEvent(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  transaction: { id: string; vendorId: string },
  hold: { reason: string; webhookEventId: string },
) {
  const created = JSON.stringify(hold);
  return tx.$executeRaw(Prisma.sql`
    UPDATE "PaymentTransaction"
    SET "metadata" = (CASE WHEN jsonb_typeof("metadata") = 'object' THEN "metadata" ELSE '{}'::jsonb END)
      || jsonb_build_object(${PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY}::text,
        (CASE WHEN jsonb_typeof("metadata" -> ${PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY}::text) = 'object'
          THEN "metadata" -> ${PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY}::text ELSE ${created}::jsonb END)
        || jsonb_build_object('lastWebhookEventId', ${hold.webhookEventId}::text))
    WHERE "id" = ${transaction.id} AND "vendorId" = ${transaction.vendorId} AND "status" = 'pending'
  `);
}

/**
 * The single write that takes open reconciliation events out of the queue,
 * shared by the verified paid transition and the finance close action (A8-b).
 * Only events still in MANUAL_RECONCILIATION_STATUS change, so a repeated or
 * concurrent close updates nothing. Callers add their own scope to `where`.
 */
/**
 * The `errorMessage` a manual close by platform finance leaves on the event:
 * the only stored trace of the close reason on the event itself (the audit
 * log keeps the note). A7 PR ③ reads it to tell "refunded at the provider".
 */
export function manualReconciliationCloseResolution(reason: string) {
  return `Closed manually by platform finance (${reason})`;
}

export async function closeManualReconciliationEvents(
  tx: Pick<Prisma.TransactionClient, "webhookEvent">,
  where: Prisma.WebhookEventWhereInput,
  resolution: string,
  now = new Date(),
) {
  return tx.webhookEvent.updateMany({
    where: { ...where, status: MANUAL_RECONCILIATION_STATUS },
    data: {
      status: MANUAL_RECONCILIATION_RESOLVED_STATUS,
      processedAt: now,
      errorMessage: resolution.slice(0, 500),
    },
  });
}

/**
 * Called inside the serializable paid transition: closes reconciliation
 * events recorded for the same trade before the verified paid event arrived.
 * An event kept under the order number belongs to it only when the stored
 * callback names this trade (before A21-14 a digits-only TradeNo was left out
 * of the key); one without a trade number stays open for a human.
 * The caller removes the transaction hold in the same write.
 */
export async function resolveManualReconciliationForPaidTrade(
  tx: Pick<Prisma.TransactionClient, "webhookEvent">,
  input: { provider: string; orderNumber: string; providerTradeNo?: string; resolvedByEventId: string },
) {
  const tradeRef = paymentTradeReference(input.providerTradeNo);
  // The prefix alone is no proof: `_` matches any character in LIKE. The order
  // number is unique per provider, so it also binds the event to this vendor.
  const sameOrder = { payload: { path: ["reconciliation", "orderNumber"], equals: input.orderNumber } };
  const tradeEvents: Prisma.WebhookEventWhereInput[] = tradeRef ? [
    {
      eventId: { startsWith: `${MANUAL_RECONCILIATION_EVENT_PREFIX}${tradeRef}:1:` },
      AND: [sameOrder, { payload: { path: ["reconciliation", "providerTradeNo"], equals: tradeRef } }],
    },
    {
      eventId: { startsWith: `${MANUAL_RECONCILIATION_EVENT_PREFIX}${input.orderNumber}:1:` },
      AND: [sameOrder, { payload: { path: ["raw", "TradeNo"], equals: input.providerTradeNo } }],
    },
  ] : [];
  return closeManualReconciliationEvents(tx, {
    provider: input.provider,
    OR: [
      ...tradeEvents,
      // A-2 05 (#664 m-5, M-2): the reconciler's "no decision yet" events for this order only.
      { eventId: { in: PENDING_RECONCILE_AUTO_RESOLVED_REASONS.map((reason) => pendingReconcileManualEventId(input.orderNumber, reason)) } },
    ],
  }, `Resolved by verified provider payment event ${input.resolvedByEventId}`);
}

/** The refusal reason of a collection the provider reported without a trade number (payuni.ts). */
export const TRADE_NUMBER_MISSING_REASON = "trade_number_missing";

/**
 * The work item behind a hold that a provider query can settle (A21-14 review
 * MINOR-1): the payment is held only because its collection came without a
 * trade number. Null for any other hold, and once another refused collection
 * joined it: that one is a human's. The reconciler's scan has the same test in SQL.
 */
export function unnumberedCollectionHoldEventId(metadata: unknown) {
  const hold = manualReconciliationHold(metadata);
  if (!hold || hold.reason !== TRADE_NUMBER_MISSING_REASON || typeof hold.webhookEventId !== "string") return null;
  return (hold.lastWebhookEventId ?? hold.webhookEventId) === hold.webhookEventId ? hold.webhookEventId : null;
}

export type UnnumberedCollectionClose = { webhookEventId: string; actorLabel: string };

/**
 * Called inside the serializable paid transition when a provider query proved
 * that the booked trade is the order's only one: closes the work item of the
 * collection that came without a number. Only while it is still open, so a
 * close by finance is never overwritten.
 */
export async function closeUnnumberedCollection(
  tx: Pick<Prisma.TransactionClient, "webhookEvent" | "auditLog">,
  close: UnnumberedCollectionClose,
  payment: { id: string; vendorId: string; provider: string; providerTradeNo: string | undefined },
) {
  const providerTradeNo = paymentTradeReference(payment.providerTradeNo) ?? null;
  const closed = await closeManualReconciliationEvents(tx, {
    id: close.webhookEventId,
    provider: payment.provider,
    vendorId: payment.vendorId,
    AND: [
      { payload: { path: ["reconciliation", "reason"], equals: TRADE_NUMBER_MISSING_REASON } },
      { payload: { path: ["reconciliation", "matchedTransaction"], equals: payment.id } },
    ],
  }, `Resolved by provider query: ${providerTradeNo} is the only trade of this order`);
  if (closed.count !== 1) return;
  await tx.auditLog.create({
    data: {
      vendorId: payment.vendorId,
      actorLabel: close.actorLabel,
      action: MANUAL_RECONCILIATION_AUTO_CLOSE_AUDIT_ACTION,
      targetType: "WebhookEvent",
      targetId: close.webhookEventId,
      before: auditSnapshot({ eventStatus: MANUAL_RECONCILIATION_STATUS }),
      after: auditSnapshot({
        eventStatus: MANUAL_RECONCILIATION_RESOLVED_STATUS, reason: "only_trade_at_provider", providerTradeNo, paymentTransactionId: payment.id,
      }),
    },
  });
}

/**
 * A7 (R-08): a verified paid callback that arrived after the checkout's stock
 * reservation was released and found the stock gone. The money is recorded
 * (transaction `paid`), the order is never fulfilled, and one reconciliation
 * event per payment is the refund work item on the A8 queue. It is closed by a
 * full refund of the payment (payment-post-refund.ts) or by platform finance.
 */
export const OVERSOLD_RECONCILIATION_REASON = "oversold_after_expiry";
export const OVERSOLD_RECONCILIATION_EVENT_PREFIX = `${MANUAL_RECONCILIATION_EVENT_PREFIX}oversold:`;

/** Keyed by the server's PaymentTransaction id, never by a provider string. */
export function oversoldReconciliationEventId(transactionId: string) {
  return `${OVERSOLD_RECONCILIATION_EVENT_PREFIX}${transactionId}`;
}

export function isOversoldReconciliationEventId(eventId: string) {
  return eventId.startsWith(OVERSOLD_RECONCILIATION_EVENT_PREFIX);
}

/**
 * The oversold refund work items still open: the A8 list filter `oversold`
 * and the A6 refund page's header count. Platform finance pages only.
 */
export function openOversoldReconciliationWhere() {
  return {
    status: MANUAL_RECONCILIATION_STATUS,
    eventId: { startsWith: OVERSOLD_RECONCILIATION_EVENT_PREFIX },
  } satisfies Prisma.WebhookEventWhereInput;
}

/** Metadata key on a paid PaymentTransaction that was recorded as oversold. */
export const PAYMENT_OVERSOLD_METADATA_KEY = "paymentOversold";

export type PaymentOversoldReleaseReason = "expired" | "payment_failed" | "provider_checkout_failed" | "checkout_metadata_failed";
/**
 * Why a verified paid payment is not fulfilled: its stock is gone
 * (`insufficient`), its product was deactivated (`inactive`), or (A8-04) its
 * order was already cancelled (`order_cancelled`). All three take the same
 * path: money recorded, order unchanged, one refund work item.
 */
export type PaymentOversoldCause = "insufficient" | "inactive" | "order_cancelled";

const PAYMENT_OVERSOLD_CAUSES = new Set<PaymentOversoldCause>(["insufficient", "inactive", "order_cancelled"]);

/** The cause a stored marker or work item carries; an unknown value reads as `insufficient` (the A7 default). */
export function paymentOversoldCause(value: unknown): PaymentOversoldCause {
  return PAYMENT_OVERSOLD_CAUSES.has(value as PaymentOversoldCause) ? value as PaymentOversoldCause : "insufficient";
}

export type PaymentOversoldMarker = {
  reason: typeof OVERSOLD_RECONCILIATION_REASON;
  webhookEventId: string;
  releaseReason: PaymentOversoldReleaseReason | null;
  cause: PaymentOversoldCause;
  paidEventId: string;
  recordedAt: string;
};

/**
 * The oversold marker a payment carries, or null. Any object under the key
 * counts: a payment that was ever recorded as oversold is never fulfilled or
 * re-stocked by a later paid event.
 */
export function paymentOversoldMarker(metadata: unknown) {
  const marker = metadataObject(metadata)[PAYMENT_OVERSOLD_METADATA_KEY];
  return marker && typeof marker === "object" && !Array.isArray(marker) ? marker as Partial<PaymentOversoldMarker> : null;
}

/** Reads the hold object a pending payment carries, or null. */
export function manualReconciliationHold(metadata: unknown) {
  const hold = metadataObject(metadata)[PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY];
  return hold && typeof hold === "object" && !Array.isArray(hold) ? hold as Record<string, unknown> : null;
}

/**
 * A8-03: PayUni accepted a platform refund but this system could not book it
 * (payuni-refund-completion-failure.ts). One event per refund reservation,
 * keyed by the server's RefundRecord id, never by a provider string. The
 * pending reservation stays until the PayUni refund reconciliation books it
 * or finance releases it; finance then closes this event.
 */
export const REFUND_COMPLETION_RECONCILIATION_REASON = "refund_completed_at_provider_not_booked";
export const REFUND_COMPLETION_RECONCILIATION_EVENT_PREFIX = `${MANUAL_RECONCILIATION_EVENT_PREFIX}refund-completion:`;

export function refundCompletionReconciliationEventId(refundRecordId: string) {
  return `${REFUND_COMPLETION_RECONCILIATION_EVENT_PREFIX}${refundRecordId}`;
}

/** The prefix followed by exactly one RefundRecord id (Prisma cuid), nothing else (review n-4). */
const REFUND_COMPLETION_RECONCILIATION_EVENT_ID = /^manual:refund-completion:[a-z0-9]{20,40}$/;

export function isRefundCompletionReconciliationEventId(eventId: string) {
  return REFUND_COMPLETION_RECONCILIATION_EVENT_ID.test(eventId);
}
