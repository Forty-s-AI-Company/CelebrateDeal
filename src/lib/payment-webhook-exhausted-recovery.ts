import type { PaymentTransaction, WebhookEvent } from "@prisma/client";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { getDb } from "@/lib/db";
import { captureOperationalError } from "@/lib/monitoring";
import { classifyPaymentWebhookFailure, paymentWebhookFailureMessage } from "@/lib/payment-webhook-errors";
import {
  PaymentWebhookPayload,
  processPaymentWebhook,
  type PaymentWebhookExpectedScope,
  type PaymentWebhookPayloadInput,
} from "@/lib/payment-webhooks";
import { isSecondCapture } from "@/lib/platform-payment-work-items";
import { isUnprovableLegacyPayUniPaidEvent } from "@/lib/webhook-retry";

/**
 * Money-audit 2026-12-16 F-5: recovering a verified `paid` event whose
 * automatic retries ran out.
 *
 * A transient outage (connection pool, migration lock, deploy switch) can use
 * up the five automatic attempts of a paid callback: every PayUni redelivery
 * reclaims the event at once and the webhook-retry job adds one more every 15
 * minutes. After that the redelivery gets 503 and the webhook-retry job stops
 * (`exhausted`), while the buyer's money has been collected and the payment
 * stays `pending` (later `expired`).
 *
 * Two callers may reprocess such an event, both through the one payment
 * pipeline (`processPaymentWebhook` with the server-owned payment as the
 * expected scope, so every amount, merchant-id, order-number and vendor check
 * of a callback runs again, and a late payment on an expired or sold-out order
 * takes the existing late-payment path):
 *
 * - the pending-payment reconciler, after PayUni's signed trade query
 *   confirmed the trade as paid with the server record's amount;
 * - a platform finance administrator with a fresh MFA step-up, who confirmed
 *   the payment at PayUni (`recoverExhaustedPaidWebhookEvent` below), with an
 *   AuditLog row before and after.
 *
 * Neither consumes or restores the provider's retry budget: the recovery claim
 * moves the event from `exhausted` (or `failed` at its limit) to `retrying`
 * and counts the attempt (`retryCount + 1`, still at or past `maxRetries`), so
 * a PayUni redelivery and the webhook-retry job keep leaving it alone. The
 * claim is conditional on the status and retry count that were read, and the
 * pipeline finalizes the event inside its Serializable transaction only while
 * that claim still holds, so a reconciler run, an administrator and a PayUni
 * redelivery racing for the same event book the payment once. A failed
 * recovery returns the event to `exhausted`.
 */

type Db = ReturnType<typeof getDb>;

/** Payment states with no provider decision yet (the reconciler's scan uses the same two). */
export const RECOVERABLE_PAYMENT_STATUSES: readonly string[] = ["pending", "expired"];

export const EXHAUSTED_RECOVERY_REQUESTED_AUDIT_ACTION = "payment_webhook_exhausted_recovery_requested";
export const EXHAUSTED_RECOVERED_AUDIT_ACTION = "payment_webhook_exhausted_recovered";
export const EXHAUSTED_RECOVERY_FAILED_AUDIT_ACTION = "payment_webhook_exhausted_recovery_failed";
/** The recovery booked the payment; a step after the commit failed (F-5 review m-1). */
export const EXHAUSTED_RECOVERY_POST_COMMIT_FAILED_AUDIT_ACTION = "payment_webhook_exhausted_recovery_post_commit_failed";

/** Payment states that already hold a booking: re-booking is never offered (F-5 review n-3). */
export const BOOKED_PAYMENT_STATUSES: readonly string[] = ["paid", "partially_refunded", "refunded"];

/** An event the provider retries and the webhook-retry job will no longer process. */
export function isExhaustedPaymentWebhookEvent(event: Pick<WebhookEvent, "status" | "retryCount" | "maxRetries">) {
  return event.status === "exhausted" || (event.status === "failed" && event.retryCount >= event.maxRetries);
}

/**
 * An event some caller has claimed and is processing right now. Every claim
 * (callback, webhook-retry job, exhausted recovery) moves the event to
 * `retrying`; the pipeline then finalizes it as `processed`, or the claimant
 * hands it back as `failed`/`exhausted` (a stale lease is handed back by the
 * webhook-retry job).
 */
export function isPaymentWebhookEventInProgress(event: Pick<WebhookEvent, "status">) {
  return event.status === "retrying";
}

/** A paid event an administrator may reprocess once the payment is confirmed at the provider. */
export function isRecoverableExhaustedPaidEvent(event: Pick<WebhookEvent, "provider" | "eventId" | "eventType" | "status" | "retryCount" | "maxRetries" | "payload">) {
  return event.eventType === "paid" && isExhaustedPaymentWebhookEvent(event) && !isUnprovableLegacyPayUniPaidEvent(event);
}

export type ExhaustedRecoveryBlocker =
  | "not_paid_event"
  | "not_exhausted"
  | "legacy_unprovable"
  | "event_mismatch"
  | "vendor_mismatch"
  | "transaction_mismatch"
  | "transaction_not_pending"
  | "amount_mismatch";

type RecoveryTransaction = Pick<PaymentTransaction, "id" | "vendorId" | "providerName" | "providerTradeNo" | "orderNumber" | "grossAmountCents" | "currency" | "status">;

/** Reads one identifier from a stored webhook payload; never other fields. */
function storedPayloadText(payload: unknown, key: "orderNumber" | "providerTradeNo") {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const normalized = (payload as { normalized?: unknown }).normalized;
  const source = normalized && typeof normalized === "object" && !Array.isArray(normalized) ? normalized : payload;
  const value = (source as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

const storedOrderNumber = (payload: unknown) => storedPayloadText(payload, "orderNumber");
const storedProviderTradeNo = (payload: unknown) => storedPayloadText(payload, "providerTradeNo");

/**
 * Why this event may not be reprocessed for this payment, or null. Every
 * identifier is compared with the server records: the event must be the paid
 * event of this very payment (same provider, order number and, once known,
 * vendor), the payment must still be undecided, and the paid amount must be
 * the server record's. A second trade of a booked payment needs neither.
 */
export function exhaustedPaidRecoveryBlocker(
  event: Pick<WebhookEvent, "provider" | "eventId" | "eventType" | "status" | "retryCount" | "maxRetries" | "vendorId" | "payload">,
  payload: PaymentWebhookPayloadInput,
  transaction: RecoveryTransaction,
): ExhaustedRecoveryBlocker | null {
  if (event.eventType !== "paid" || payload.eventType !== "paid") return "not_paid_event";
  if (!isExhaustedPaymentWebhookEvent(event)) return "not_exhausted";
  if (isUnprovableLegacyPayUniPaidEvent(event)) return "legacy_unprovable";
  if (event.provider !== payload.provider || event.eventId !== payload.eventId) return "event_mismatch";
  if ((event.vendorId !== null && event.vendorId !== transaction.vendorId)
    || (payload.vendorId !== undefined && payload.vendorId !== transaction.vendorId)) return "vendor_mismatch";
  const stored = storedOrderNumber(event.payload);
  if (transaction.providerName !== payload.provider || transaction.orderNumber !== payload.orderNumber
    || (stored !== undefined && stored !== transaction.orderNumber)) return "transaction_mismatch";
  // A21-02 F-4: the event of a second trade of a booked payment is reprocessed
  // too; the pipeline then records it for finance and changes no payment.
  if (isSecondCapture(transaction, payload.providerTradeNo)) return null;
  if (!RECOVERABLE_PAYMENT_STATUSES.includes(transaction.status)) return "transaction_not_pending";
  if (payload.grossAmountCents !== transaction.grossAmountCents
    || (payload.currency !== undefined && payload.currency !== transaction.currency)) return "amount_mismatch";
  return null;
}

export type ExhaustedRecoveryClaim =
  | { status: "claimed"; event: WebhookEvent }
  | { status: "processed"; event: WebhookEvent }
  | { status: "unavailable"; event: WebhookEvent };

/**
 * Claims an exhausted event for one recovery attempt, conditional on the
 * status and retry count that were read. The claimed event stays at or past
 * its retry limit, so only the claimant can finalize it.
 */
export async function claimExhaustedPaymentWebhookEvent(db: Db, event: WebhookEvent): Promise<ExhaustedRecoveryClaim> {
  if (!isExhaustedPaymentWebhookEvent(event)) {
    return event.status === "processed" ? { status: "processed", event } : { status: "unavailable", event };
  }
  const claimed = await db.webhookEvent.updateMany({
    where: { id: event.id, status: event.status, retryCount: event.retryCount, maxRetries: event.maxRetries },
    data: { status: "retrying", retryCount: { increment: 1 }, nextRetryAt: null },
  });
  if (claimed.count !== 1) {
    const latest = await db.webhookEvent.findUnique({ where: { id: event.id } });
    return latest?.status === "processed"
      ? { status: "processed", event: latest }
      : { status: "unavailable", event: latest ?? event };
  }
  return { status: "claimed", event: { ...event, status: "retrying", retryCount: event.retryCount + 1, nextRetryAt: null } };
}

/** A failed recovery hands the event back as exhausted, unless someone else moved it since. */
export function releaseFailedExhaustedRecoveryClaim(db: Db, claimedEvent: WebhookEvent, errorMessage: string) {
  return db.webhookEvent.updateMany({
    where: { id: claimedEvent.id, status: "retrying", retryCount: claimedEvent.retryCount },
    data: { status: "exhausted", errorMessage, nextRetryAt: null },
  });
}

type PaymentWebhookFailureCode = ReturnType<typeof classifyPaymentWebhookFailure>;

export type ExhaustedRecoveryRun =
  | {
    status: "recovered";
    event: WebhookEvent;
    /** The payment's status after the booking, or null when it could not be re-read. */
    paymentStatus: string | null;
    /** Set when this recovery's booking committed and a step after the commit then failed. */
    postCommitError: { errorCode: PaymentWebhookFailureCode; error: unknown } | null;
  }
  | { status: "already_processed"; event: WebhookEvent }
  | { status: "claimed_elsewhere"; event: WebhookEvent }
  | { status: "failed"; event: WebhookEvent; errorCode: PaymentWebhookFailureCode; error: unknown };

/**
 * After the pipeline threw: whether the event was finalized through this very
 * claim. Every claim of an exhausted event increments its retry count, and the
 * pipeline finalizes only while status `retrying` and the claimed count still
 * hold, so a processed event at exactly the claimed count was booked by this
 * recovery (and only a step after the commit failed). Any other processed
 * event was booked by someone else first.
 */
function bookedByThisClaim(latest: WebhookEvent, claimedEvent: WebhookEvent) {
  return latest.status === "processed" && latest.retryCount === claimedEvent.retryCount;
}

/**
 * One recovery attempt: claim, then the payment pipeline with the payment as
 * the expected scope (the pipeline re-reads and re-checks it inside its
 * Serializable transaction). The caller has checked
 * `exhaustedPaidRecoveryBlocker` for this payment.
 */
export async function runExhaustedPaidEventRecovery(db: Db, input: {
  event: WebhookEvent;
  payload: PaymentWebhookPayloadInput;
  scope: PaymentWebhookExpectedScope;
}): Promise<ExhaustedRecoveryRun> {
  const claim = await claimExhaustedPaymentWebhookEvent(db, input.event);
  if (claim.status === "processed") return { status: "already_processed", event: claim.event };
  if (claim.status === "unavailable") return { status: "claimed_elsewhere", event: claim.event };
  try {
    // The tenant comes from the server record, never from the stored payload.
    const result = await processPaymentWebhook({ ...input.payload, vendorId: input.scope.vendorId }, claim.event, input.scope);
    return { status: "recovered", event: claim.event, paymentStatus: result.transaction.status, postCommitError: null };
  } catch (error) {
    const latest = await db.webhookEvent.findUnique({ where: { id: claim.event.id } }).catch(() => null);
    if (latest && bookedByThisClaim(latest, claim.event)) {
      // F-5 review m-1: this recovery's own booking committed; a later step failed.
      const payment = await db.paymentTransaction.findFirst({
        where: { id: input.scope.paymentTransactionId, vendorId: input.scope.vendorId },
        select: { status: true },
      }).catch(() => null);
      return {
        status: "recovered",
        event: latest,
        paymentStatus: payment?.status ?? null,
        postCommitError: { errorCode: classifyPaymentWebhookFailure(error), error },
      };
    }
    if (latest?.status === "processed") return { status: "already_processed", event: latest };
    const errorCode = classifyPaymentWebhookFailure(error);
    await releaseFailedExhaustedRecoveryClaim(db, claim.event, paymentWebhookFailureMessage(errorCode));
    return { status: "failed", event: claim.event, errorCode, error };
  }
}

/**
 * F-5 review m-1: the recovery booked the payment, then a step after the
 * commit (e-invoice reconciliation, an audit write, ...) failed. Recorded
 * apart from the `…_recovered` row: an AuditLog row with the error code and an
 * error-level alert. Neither may undo or hide the booking, so both are best effort.
 */
export async function recordExhaustedRecoveryPostCommitFailure(input: {
  audit: { vendorId: string; actorId?: string; actorLabel: string };
  webhookEventId: string;
  paymentTransactionId: string;
  source: "platform_admin" | "pending_reconciler";
  postCommitError: { errorCode: PaymentWebhookFailureCode; error: unknown };
}) {
  try {
    captureOperationalError(input.postCommitError.error, {
      source: input.source === "platform_admin" ? "payment_webhook_admin" : "payment_reconcile",
      operation: "exhausted_recovery_post_commit",
      status: input.postCommitError.errorCode,
      webhookEventId: input.webhookEventId,
    }, { level: "error", fingerprint: ["payment-webhook-exhausted-recovery-post-commit", input.postCommitError.errorCode] });
  } catch {
    // Monitoring never changes the outcome.
  }
  await writeAuditLog({
    ...input.audit,
    action: EXHAUSTED_RECOVERY_POST_COMMIT_FAILED_AUDIT_ACTION,
    targetType: "WebhookEvent",
    targetId: input.webhookEventId,
    after: auditSnapshot({ errorCode: input.postCommitError.errorCode, paymentTransactionId: input.paymentTransactionId, source: input.source }),
  }).catch(() => undefined);
}

export type ExhaustedPaidRecoveryResult =
  | { status: "not_found" }
  | { status: "invalid_payload" }
  | { status: "transaction_not_found" }
  | { status: "already_settled" }
  | { status: "blocked"; reason: Exclude<ExhaustedRecoveryBlocker, "transaction_not_pending"> }
  | { status: "claimed_elsewhere" }
  | { status: "already_processed" }
  | { status: "recovered"; paymentTransactionId: string; postCommitErrorCode?: string }
  | { status: "failed"; errorCode: string };

/**
 * F-5 review n-3: the status of the payment an exhausted paid event names, for
 * the event page (it offers re-booking only while the payment is undecided).
 * Looked up like the recovery does, by provider and the stored order number
 * (globally unique); null unless exactly one payment matches. Display only:
 * the action re-checks everything from server records.
 */
export async function findExhaustedPaidRecoveryPaymentStatus(db: Db, event: Pick<WebhookEvent, "provider" | "payload">) {
  const orderNumber = storedOrderNumber(event.payload);
  if (!orderNumber) return null;
  const payments = await db.paymentTransaction.findMany({
    where: { providerName: event.provider, orderNumber },
    select: { status: true, providerTradeNo: true },
    take: 2,
  });
  // A second trade (A21-02 F-4) was not booked with this payment, so it is still offered.
  if (payments.length !== 1 || isSecondCapture(payments[0]!, storedProviderTradeNo(event.payload))) return null;
  return payments[0]!.status;
}

/**
 * F-5 (b): a platform finance administrator re-books an exhausted paid event
 * after confirming the payment at the provider. The caller (the Server
 * Action) has already passed the finance step-up; only the event id comes
 * from the form. The payment, its vendor and the amount come from server
 * records, and every check of the payment pipeline runs again. An AuditLog row
 * is written before anything is claimed (no row, no recovery) and another with
 * the outcome.
 */
export async function recoverExhaustedPaidWebhookEvent(input: { webhookEventId: string; actorId: string }): Promise<ExhaustedPaidRecoveryResult> {
  const db = getDb();
  const event = await db.webhookEvent.findUnique({ where: { id: input.webhookEventId } });
  if (!event) return { status: "not_found" };
  if (event.eventType !== "paid") return { status: "blocked", reason: "not_paid_event" };
  if (!isExhaustedPaymentWebhookEvent(event)) {
    if (event.status === "processed") return { status: "already_processed" };
    // Another path holds the event's claim right now (the reconciler's recovery
    // claim, the webhook-retry job, or a callback for an event with retries
    // left): it is being processed, not refused. Reported like a lost claim
    // race; nothing was written. Its result is visible once that run ends.
    if (isPaymentWebhookEventInProgress(event)) return { status: "claimed_elsewhere" };
    return { status: "blocked", reason: "not_exhausted" };
  }
  if (isUnprovableLegacyPayUniPaidEvent(event)) return { status: "blocked", reason: "legacy_unprovable" };
  const stored = event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
    ? (event.payload as { normalized?: unknown }).normalized ?? event.payload
    : event.payload;
  const parsed = PaymentWebhookPayload.safeParse(stored);
  if (!parsed.success) return { status: "invalid_payload" };
  const payload = parsed.data;

  // (providerName, orderNumber) is globally unique; read two to fail closed on anything else.
  const transactions = await db.paymentTransaction.findMany({
    where: { providerName: payload.provider, orderNumber: payload.orderNumber },
    select: { id: true, vendorId: true, providerName: true, providerTradeNo: true, orderNumber: true, grossAmountCents: true, currency: true, status: true },
    take: 2,
  });
  if (transactions.length !== 1) return { status: "transaction_not_found" };
  const transaction = transactions[0]!;

  const blocker = exhaustedPaidRecoveryBlocker(event, payload, transaction);
  if (blocker === "transaction_not_pending") {
    return BOOKED_PAYMENT_STATUSES.includes(transaction.status) ? { status: "already_settled" } : { status: "blocked", reason: "transaction_mismatch" };
  }
  if (blocker) return { status: "blocked", reason: blocker };

  const auditBase = {
    vendorId: transaction.vendorId,
    actorId: input.actorId,
    actorLabel: "platform_admin",
    targetType: "WebhookEvent",
    targetId: event.id,
  };
  await writeAuditLog({
    ...auditBase,
    action: EXHAUSTED_RECOVERY_REQUESTED_AUDIT_ACTION,
    before: auditSnapshot({ status: event.status, retryCount: event.retryCount, maxRetries: event.maxRetries }),
    after: auditSnapshot({ paymentTransactionId: transaction.id, orderNumber: transaction.orderNumber, paymentStatus: transaction.status, source: "platform_admin" }),
  });

  const run = await runExhaustedPaidEventRecovery(db, {
    event,
    payload,
    scope: { vendorId: transaction.vendorId, paymentTransactionId: transaction.id, providerName: payload.provider, orderNumber: payload.orderNumber },
  });
  if (run.status === "claimed_elsewhere") return { status: "claimed_elsewhere" };
  if (run.status === "already_processed") return { status: "already_processed" };
  if (run.status === "failed") {
    await writeAuditLog({
      ...auditBase,
      action: EXHAUSTED_RECOVERY_FAILED_AUDIT_ACTION,
      after: auditSnapshot({ errorCode: run.errorCode, paymentTransactionId: transaction.id, source: "platform_admin" }),
    });
    return { status: "failed", errorCode: run.errorCode };
  }
  // The booking is this administrator's, also when a step after its commit failed (F-5 review m-1).
  await writeAuditLog({
    ...auditBase,
    action: EXHAUSTED_RECOVERED_AUDIT_ACTION,
    before: auditSnapshot({ status: event.status, retryCount: event.retryCount, maxRetries: event.maxRetries }),
    after: auditSnapshot({
      paymentTransactionId: transaction.id,
      paymentStatus: run.paymentStatus,
      postCommitErrorCode: run.postCommitError?.errorCode ?? null,
      source: "platform_admin",
    }),
  });
  if (run.postCommitError) {
    await recordExhaustedRecoveryPostCommitFailure({
      audit: { vendorId: transaction.vendorId, actorId: input.actorId, actorLabel: "platform_admin" },
      webhookEventId: event.id,
      paymentTransactionId: transaction.id,
      source: "platform_admin",
      postCommitError: run.postCommitError,
    });
    return { status: "recovered", paymentTransactionId: transaction.id, postCommitErrorCode: run.postCommitError.errorCode };
  }
  return { status: "recovered", paymentTransactionId: transaction.id };
}
