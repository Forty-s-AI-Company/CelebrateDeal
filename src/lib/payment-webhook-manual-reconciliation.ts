import { Prisma } from "@prisma/client";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { getDb } from "@/lib/db";
import type { PaymentWebhookNotActionableError } from "@/lib/payment-providers/types";
import { redactedJsonSnapshot } from "@/lib/redaction";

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
}) {
  const { orderNumber, providerTradeNo, tradeStatus, paymentType } = input.error.identifiers;
  if (!orderNumber || !tradeStatus) return null;
  const db = getDb();
  const eventId = manualReconciliationEventId(providerTradeNo ?? orderNumber, tradeStatus, paymentType);
  const matches = await db.paymentTransaction.findMany({
    where: { providerName: input.provider, orderNumber },
    select: { id: true, vendorId: true, status: true, metadata: true, providerName: true, orderNumber: true, paymentMode: true },
    take: 2,
  });
  // An ambiguous order number is never attributed to a tenant.
  const transaction = matches.length === 1 ? matches[0]! : null;
  // A verified paid callback already settled this trade (for example Notify
  // before a Return whose unsigned outer Status was altered): nothing to
  // reconcile, no hold and no alert (RR-02).
  if (transaction && tradeStatus === "1" && PAID_STATUSES.has(transaction.status)) {
    return { event: null, transaction, alreadyPaid: true as const };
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
  if (event.status === MANUAL_RECONCILIATION_RESOLVED_STATUS) {
    // A8-b: the provider still reports a trade this system refuses to apply,
    // after the event was closed (by finance, or by an earlier paid event that
    // did not settle this payment). It goes back on the queue, conditional on
    // still being closed, so a reconciliation is never left unlisted.
    const reopened = await db.webhookEvent.updateMany({
      where: { id: event.id, status: MANUAL_RECONCILIATION_RESOLVED_STATUS },
      data: { status: MANUAL_RECONCILIATION_STATUS, processedAt: null, errorMessage: `Manual reconciliation required again: ${input.error.reason}` },
    });
    if (reopened.count === 1) {
      await writeAuditLog({
        vendorId: event.vendorId,
        actorLabel: `webhook:${input.provider}`,
        action: MANUAL_RECONCILIATION_REOPEN_AUDIT_ACTION,
        targetType: "WebhookEvent",
        targetId: event.id,
        before: auditSnapshot({ eventStatus: MANUAL_RECONCILIATION_RESOLVED_STATUS }),
        after: auditSnapshot({ eventStatus: MANUAL_RECONCILIATION_STATUS, reason: input.error.reason, tradeStatus, paymentType: paymentType ?? null }),
      });
    }
    event = await db.webhookEvent.findUnique({ where: key }) ?? event;
  }
  // A closed event never carries a hold: only an open one keeps stock.
  if (event.status !== MANUAL_RECONCILIATION_STATUS) return { event, transaction, alreadyPaid: false as const };
  // An expired trade (TradeStatus 4) received no money: record it, but let the
  // reservation expire normally (RR-03).
  if (input.error.holdsPaymentForReconciliation && transaction && transaction.status === "pending") {
    await holdPendingPaymentForEvent(transaction, { reason: input.error.reason, webhookEventId: event.id });
  }
  return { event, transaction, alreadyPaid: false as const };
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
async function holdPendingPaymentForEvent(transaction: { id: string; vendorId: string }, hold: { reason: string; webhookEventId: string }) {
  const created = JSON.stringify(hold);
  return getDb().$executeRaw(Prisma.sql`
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
 * The caller removes the transaction hold in the same write.
 */
export async function resolveManualReconciliationForPaidTrade(
  tx: Pick<Prisma.TransactionClient, "webhookEvent">,
  input: { provider: string; orderNumber: string; providerTradeNo?: string; resolvedByEventId: string },
) {
  const refs = [...new Set([input.providerTradeNo, input.orderNumber].filter((value): value is string => Boolean(value)))];
  return closeManualReconciliationEvents(tx, {
    provider: input.provider,
    OR: [
      ...refs.map((ref) => ({ eventId: { startsWith: `${MANUAL_RECONCILIATION_EVENT_PREFIX}${ref}:1:` } })),
      // A-2 05 (#664 m-5, M-2): the reconciler's "no decision yet" events for this order only.
      { eventId: { in: PENDING_RECONCILE_AUTO_RESOLVED_REASONS.map((reason) => pendingReconcileManualEventId(input.orderNumber, reason)) } },
    ],
  }, `Resolved by verified provider payment event ${input.resolvedByEventId}`);
}

/** Reads the hold object a pending payment carries, or null. */
export function manualReconciliationHold(metadata: unknown) {
  const hold = metadataObject(metadata)[PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY];
  return hold && typeof hold === "object" && !Array.isArray(hold) ? hold as Record<string, unknown> : null;
}
