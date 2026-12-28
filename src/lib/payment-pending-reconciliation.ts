import { Prisma, type PaymentTransaction, type WebhookEvent } from "@prisma/client";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { getDb } from "@/lib/db";
import { InventoryUnavailableError } from "@/lib/inventory-reservations";
import { captureOperationalError } from "@/lib/monitoring";
import { getPaymentProvider } from "@/lib/payment-providers";
import {
  PaymentQueryProviderError,
  type PaymentProviderAdapter,
  type PendingPaymentQueryResult,
  type PendingQueryReportedTrades,
} from "@/lib/payment-providers/types";
import { classifyPaymentWebhookFailure, paymentWebhookFailureMessage } from "@/lib/payment-webhook-errors";
import {
  claimPaymentWebhookEvent,
  findOrCreatePaymentWebhookEvent,
  releaseFailedPaymentWebhookClaim,
} from "@/lib/payment-webhook-event-claim";
import {
  EXHAUSTED_RECOVERED_AUDIT_ACTION,
  EXHAUSTED_RECOVERY_FAILED_AUDIT_ACTION,
  exhaustedPaidRecoveryBlocker,
  isExhaustedPaymentWebhookEvent,
  RECOVERABLE_PAYMENT_STATUSES,
  recordExhaustedRecoveryPostCommitFailure,
  runExhaustedPaidEventRecovery,
} from "@/lib/payment-webhook-exhausted-recovery";
import {
  MANUAL_RECONCILIATION_EVENT_TYPE,
  MANUAL_RECONCILIATION_RESOLVED_STATUS,
  MANUAL_RECONCILIATION_STATUS,
  PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY,
  paymentHeldForManualReconciliation,
  pendingReconcileManualEventId,
  reopenClosedManualReconciliationEvent,
  TRADE_NUMBER_MISSING_REASON,
  unnumberedCollectionHoldEventId,
} from "@/lib/payment-webhook-manual-reconciliation";
import { processPaymentWebhook, type PaymentWebhookExpectedScope, type PaymentWebhookPayloadInput } from "@/lib/payment-webhooks";
import { PAYMENT_RECONCILE_MAX_AGE_MS, paymentReconcileDelayMs } from "@/lib/payment-reconcile-schedule";
import { isSecondCapture } from "@/lib/platform-payment-work-items";
import { redactedJsonSnapshot } from "@/lib/redaction";
import { closeUnpaidPlatformPayment, isClosableMerchantCheckout, type UnpaidPlatformPaymentCloseReason } from "@/lib/unpaid-platform-payment-close";
import { reportWebhookRetryAlert } from "@/lib/webhook-retry";

/**
 * A-2 05: PayUni pending-payment reconciler (docs/domain-workflows.md
 * 「付款通知遺失時的主動查詢（A-2 05）」).
 *
 * A lost PayUni Notify used to leave the checkout pending until a human
 * noticed. Every run of `/api/jobs/payment-reconcile` asks PayUni about
 * PayUni payments that are still undecided here (`pending`, or `expired`
 * because the local inventory reservation timed out while the callback was
 * missing), created between PAYMENT_RECONCILE_MIN_AGE_MS and
 * PAYMENT_RECONCILE_MAX_AGE_MS ago, not held for manual reconciliation (except
 * for a missing trade number, A21-14), and due on their own back-off. The job
 * is off unless the deployment sets PAYMENT_RECONCILE_ENABLED=true.
 *
 * A provider decision is never applied here. `paid` and `failed` become the
 * same normalized payload a callback for that trade state produces (same
 * provider event id `TradeNo:TradeStatus`), share the callback's WebhookEvent
 * row and claim, and run `processPaymentWebhook` with the server-owned
 * payment as the expected scope. Commission, inventory, orders, entitlements,
 * receipts, tracking and `payment_paid` automations therefore follow the one
 * webhook pipeline, and a callback racing the reconciler is applied once
 * (event claim + the pipeline's Serializable transaction).
 *
 * A payment never leaves the query loop silently: every terminal state other
 * than "applied", "provider expired" or "never seen at the provider" is
 * recorded for a human first and only then marked terminal, and a row still
 * active when its payment leaves the scan window is sent to a human too.
 *
 * Every run takes at most PAYMENT_RECONCILE_BATCH_LIMIT payments, round-robin
 * across vendors, and starts no new query after its deadline.
 */

// The back-off lives in its own import-free module: buyer pages derive their
// "do not pay again yet" window from it (buyer-repay-guard.ts).
export { PAYMENT_RECONCILE_MAX_AGE_MS, paymentReconcileDelayMs };

export const PAYMENT_RECONCILE_PROVIDER = "payuni";
/** Opt-in switch: the job does nothing unless the deployment sets this to "true". */
export const PAYMENT_RECONCILE_ENABLED_ENV = "PAYMENT_RECONCILE_ENABLED";
/** PayUni's own advice for an unanswered authorization is to query after 15 minutes. */
export const PAYMENT_RECONCILE_MIN_AGE_MS = 15 * 60_000;
/** Payments queried per run, shared fairly across vendors. */
export const PAYMENT_RECONCILE_BATCH_LIMIT = 20;
/** No new payment starts after this long; the rest wait for the next run. */
export const PAYMENT_RECONCILE_DEADLINE_MS = 40_000;
/** One provider query may take this long before it counts as a network error. */
export const PAYMENT_RECONCILE_QUERY_TIMEOUT_MS = 10_000;
/**
 * Provider queries per payment. With the back-off below the tenth query
 * happens about 52 hours after checkout, inside PAYMENT_RECONCILE_MAX_AGE_MS.
 */
export const PAYMENT_RECONCILE_MAX_ATTEMPTS = 10;
const ACTOR_LABEL = "job:payment-reconcile";
/** Local states with no provider decision yet; `expired` is the local reservation timeout (a late paid is still accepted). */
const RECONCILABLE_STATUSES = [...RECOVERABLE_PAYMENT_STATUSES];

export function paymentReconcileEnabled(env: Readonly<Record<string, string | undefined>> = process.env) {
  return env[PAYMENT_RECONCILE_ENABLED_ENV]?.trim() === "true";
}

export type PaymentReconcileSummary = {
  /**
   * Set when nothing was scanned or queried: `disabled` (PAYMENT_RECONCILE_ENABLED
   * is not "true") or `provider_unavailable` (PayUni is not configured here).
   */
  skipped?: "disabled" | "provider_unavailable";
  candidates: number;
  examined: number;
  /** Paid decisions applied through the webhook pipeline by this run. */
  paid: number;
  /** Failed decisions applied through the webhook pipeline by this run. */
  failed: number;
  /** A callback (or another run) had already decided the payment. */
  alreadySettled: number;
  /** The provider event is being processed by a concurrent callback; asked again later. */
  inProgress: number;
  /**
   * The pipeline failed; the event was left `failed` for the webhook-retry job
   * (or, for an exhausted paid event being recovered, `exhausted` for this
   * job's next query). A paid trade is asked about again until the last
   * query; any other decision settles its row.
   */
  handedToRetry: number;
  /** A late paid whose released stock was sold out (alerted, also counted in handedToRetry). */
  inventoryUnavailable: number;
  pending: number;
  notFound: number;
  expired: number;
  queryErrors: number;
  /** Payments marked for a human (alerted), including windowExpired. */
  manualReview: number;
  /** Rows still active when their payment left the scan window (sent to a human). */
  windowExpired: number;
  /** Payments that stopped being queried without a decision (provider never had them, or a callback hold). */
  closed: number;
  /** Of `closed`: authenticated "not found" at every query up to the limit. */
  notFoundClosed: number;
  claimedElsewhere: number;
  /** Unexpected errors (reported; the next run tries again). */
  errors: number;
};

type ReconcileDb = ReturnType<typeof getDb>;

type Candidate = {
  transactionId: string;
  vendorId: string;
  reconciliationId: string | null;
  attempts: number;
  providerTradeSeen: boolean;
};

export type ReconcilableTransaction = Pick<PaymentTransaction,
  "id" | "vendorId" | "providerName" | "providerTradeNo" | "orderNumber" | "paymentMode" | "grossAmountCents" | "currency" | "status" | "metadata">;

type Outcome = Exclude<keyof PaymentReconcileSummary, "skipped" | "candidates" | "examined" | "inventoryUnavailable" | "windowExpired" | "notFoundClosed">;

export const TRANSACTION_SELECT = {
  id: true, vendorId: true, providerName: true, providerTradeNo: true, orderNumber: true, paymentMode: true,
  grossAmountCents: true, currency: true, status: true, metadata: true,
} as const;

const utcTimestamp = (value: Date) => Prisma.sql`(${value.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

export function emptySummary(): PaymentReconcileSummary {
  return {
    candidates: 0, examined: 0, paid: 0, failed: 0, alreadySettled: 0, inProgress: 0, handedToRetry: 0, inventoryUnavailable: 0,
    pending: 0, notFound: 0, expired: 0, queryErrors: 0, manualReview: 0, windowExpired: 0, closed: 0, notFoundClosed: 0, claimedElsewhere: 0, errors: 0,
  };
}

function report(error: unknown, context: Record<string, unknown>, options?: Parameters<typeof captureOperationalError>[2]) {
  try {
    captureOperationalError(error, { source: "payment_reconcile", provider: PAYMENT_RECONCILE_PROVIDER, ...context }, options);
  } catch {
    // Monitoring must never stop the job.
  }
}

/** The manual-review reason of a hold this job wrote (`reconcile_<reason>`), else null. */
function reconcileHoldReason(metadata: unknown) {
  const root = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata as Record<string, unknown> : {};
  const hold = root[PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY];
  const reason = hold && typeof hold === "object" && !Array.isArray(hold) ? (hold as Record<string, unknown>).reason : undefined;
  if (typeof reason !== "string" || !reason.startsWith("reconcile_")) return null;
  const code = reason.slice("reconcile_".length);
  return /^[a-z_]{1,64}$/u.test(code) ? code : null;
}

function isUniqueConflict(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2002";
}

/** The PayUni adapter when this deployment can query PayUni, else null (nothing is scanned). */
export function pendingPaymentReconcileAdapter(): PaymentProviderAdapter | null {
  let adapter: PaymentProviderAdapter;
  try {
    adapter = getPaymentProvider(PAYMENT_RECONCILE_PROVIDER);
  } catch {
    return null;
  }
  if (!adapter.queryPendingPayment || adapter.checkoutReadiness() !== "ready") return null;
  return adapter;
}

/**
 * Due payments, each vendor's earliest-due first and then each vendor's
 * second, ... (round-robin). Every join is bound to the payment's vendor. The
 * provider and status literals match the partial index
 * PaymentTransaction_payuni_reconcilable_createdAt_idx word for word (a bound
 * parameter could not prove its predicate in a generic plan).
 */
function scan(db: ReconcileDb, now: Date, limit: number) {
  const newest = new Date(now.getTime() - PAYMENT_RECONCILE_MIN_AGE_MS);
  const oldest = new Date(now.getTime() - PAYMENT_RECONCILE_MAX_AGE_MS);
  return db.$queryRaw<Candidate[]>(Prisma.sql`
    WITH "candidate" AS (
      SELECT t."id" AS "transactionId", t."vendorId", r."id" AS "reconciliationId",
             COALESCE(r."attempts", 0)::int AS "attempts",
             COALESCE(r."providerTradeSeen", false) AS "providerTradeSeen",
             COALESCE(r."nextQueryAt", t."createdAt") AS "dueAt",
             ROW_NUMBER() OVER (
               PARTITION BY t."vendorId" ORDER BY COALESCE(r."nextQueryAt", t."createdAt") ASC, t."id" ASC
             ) AS "vendorRank"
      FROM "PaymentTransaction" t
      LEFT JOIN "PaymentPendingReconciliation" r
        ON r."vendorId" = t."vendorId" AND r."paymentTransactionId" = t."id"
      WHERE t."providerName" = 'payuni' AND t."status" IN ('pending', 'expired')
        AND t."paymentMode" = 'platform'
        AND t."orderNumber" IS NOT NULL
        AND t."createdAt" >= ${utcTimestamp(oldest)}
        AND t."createdAt" <= ${utcTimestamp(newest)}
        -- A held payment is a human's; only an active row of ours is visited once more to close it,
        -- and a query can find the number a collection came without (unnumberedCollectionHoldEventId).
        AND (t."metadata" IS NULL OR t."metadata" -> ${PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY}::text IS NULL OR r."id" IS NOT NULL
          OR (t."metadata" -> ${PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY}::text ->> 'reason' = ${TRADE_NUMBER_MISSING_REASON}
            AND COALESCE(t."metadata" -> ${PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY}::text ->> 'lastWebhookEventId',
              t."metadata" -> ${PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY}::text ->> 'webhookEventId')
              = t."metadata" -> ${PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY}::text ->> 'webhookEventId'))
        AND (r."id" IS NULL OR (r."status" = 'active' AND r."nextQueryAt" <= ${utcTimestamp(now)}))
    )
    SELECT "transactionId", "vendorId", "reconciliationId", "attempts", "providerTradeSeen"
    FROM "candidate"
    WHERE "vendorRank" <= ${limit}
    ORDER BY "vendorRank" ASC, "dueAt" ASC, "transactionId" ASC
    LIMIT ${limit}
  `);
}

/**
 * The claim: moves the payment's next due time forward and counts the query
 * before PayUni is asked, conditional on the state the scan saw. A concurrent
 * run that saw the same state gets null and skips it.
 */
async function claimCandidate(db: ReconcileDb, candidate: Candidate, now: Date): Promise<number | null> {
  const attempts = candidate.attempts + 1;
  const nextQueryAt = new Date(now.getTime() + paymentReconcileDelayMs(attempts));
  if (!candidate.reconciliationId) {
    try {
      await db.paymentPendingReconciliation.create({
        data: {
          vendorId: candidate.vendorId,
          paymentTransactionId: candidate.transactionId,
          providerName: PAYMENT_RECONCILE_PROVIDER,
          attempts,
          lastQueriedAt: now,
          nextQueryAt,
        },
      });
      return attempts;
    } catch (error) {
      if (isUniqueConflict(error)) return null;
      throw error;
    }
  }
  const claimed = await db.paymentPendingReconciliation.updateMany({
    where: {
      id: candidate.reconciliationId,
      vendorId: candidate.vendorId,
      paymentTransactionId: candidate.transactionId,
      status: "active",
      attempts: candidate.attempts,
      nextQueryAt: { lte: now },
    },
    data: { attempts: { increment: 1 }, lastQueriedAt: now, nextQueryAt },
  });
  return claimed.count === 1 ? attempts : null;
}

export type ReconcileContext = {
  db: ReconcileDb;
  vendorId: string;
  transactionId: string;
  /** The row's attempts as this run claimed (or, for the window sweep, read) it. */
  attempts: number;
  /** Who asked, for the audit rows; the job when absent (platform-payment-retry.ts sets it). */
  actorLabel?: string;
};

/** Records the outcome of the claimed query; a terminal status stops further queries. */
export async function finish(
  context: ReconcileContext,
  status: "active" | "settled" | "closed" | "needs_manual_review",
  outcome: string,
  options: { providerTradeSeen?: true } = {},
) {
  await context.db.paymentPendingReconciliation.updateMany({
    where: {
      vendorId: context.vendorId,
      paymentTransactionId: context.transactionId,
      status: "active",
      attempts: context.attempts,
    },
    data: {
      status,
      lastOutcome: outcome,
      resolvedAt: status === "active" ? null : new Date(),
      ...(options.providerTradeSeen ? { providerTradeSeen: true } : {}),
    },
  });
}

type ManualReviewInput = {
  reason: string;
  level: "error" | "warning";
  /** The provider reports money that may be captured: hold the pending payment from inventory expiry. */
  hold: boolean;
  /** Add a needs_manual_reconciliation WebhookEvent (the platform's existing reconciliation queue). */
  recordEvent: boolean;
  /** The work item that is already open for this payment, when no event is added. */
  webhookEventId?: string;
  providerTradeNo?: string;
  tradeStatus?: string;
  paymentType?: string;
  expectedAmountCents?: number;
  reportedAmountCents?: number;
  reportedTrades?: PendingQueryReportedTrades;
  rawSnapshot?: Record<string, string | number | boolean>;
};

async function recordManualEvent(context: ReconcileContext, transaction: ReconcilableTransaction, orderNumber: string, input: ManualReviewInput) {
  const { db } = context;
  const eventId = pendingReconcileManualEventId(orderNumber, input.reason);
  const key = { provider_eventId: { provider: PAYMENT_RECONCILE_PROVIDER, eventId } };
  const existing = await db.webhookEvent.findUnique({ where: key, select: { id: true, vendorId: true, status: true } });
  if (existing) {
    // A8 re-review NIT-B: the same reason recorded again after finance closed
    // the event goes back on the queue (conditional on still being closed, with
    // an AuditLog entry), so the hold written next never names a closed event.
    // Residual: a close that commits between this reopen and the hold write
    // below is not serialized with it; the reconciler normally reaches this path
    // only when its own earlier run stopped part-way (#664 M-1), so that window is
    // left to the finance queue rather than wrapped in a transaction here.
    if (existing.status === MANUAL_RECONCILIATION_RESOLVED_STATUS) {
      await reopenClosedManualReconciliationEvent(db, existing, {
        reason: `reconcile_${input.reason}`,
        actorLabel: context.actorLabel ?? ACTOR_LABEL,
        meta: { ipAddress: null, userAgent: null },
      });
    }
    return existing.id;
  }
  try {
    const created = await db.webhookEvent.create({
      data: {
        provider: PAYMENT_RECONCILE_PROVIDER,
        eventId,
        eventType: MANUAL_RECONCILIATION_EVENT_TYPE,
        vendorId: context.vendorId,
        status: MANUAL_RECONCILIATION_STATUS,
        maxRetries: 0,
        errorMessage: `Manual reconciliation required: reconcile_${input.reason}`,
        payload: {
          raw: redactedJsonSnapshot(input.rawSnapshot ?? {}),
          reconciliation: redactedJsonSnapshot({
            source: "pending_reconciler",
            reason: input.reason,
            orderNumber,
            providerTradeNo: input.providerTradeNo ?? null,
            tradeStatus: input.tradeStatus ?? null,
            paymentType: input.paymentType ?? null,
            expectedAmountCents: input.expectedAmountCents ?? null,
            reportedAmountCents: input.reportedAmountCents ?? null,
            ...(input.reportedTrades ? { reportedTrades: input.reportedTrades } : {}),
            matchedTransaction: transaction.id,
            attempts: context.attempts,
          }),
        } as Prisma.InputJsonObject,
      },
      select: { id: true },
    });
    return created.id;
  } catch (error) {
    if (!isUniqueConflict(error)) throw error;
    const raced = await db.webhookEvent.findUnique({ where: key, select: { id: true } });
    if (!raced) throw error;
    return raced.id;
  }
}

/**
 * Holds a still-pending payment from inventory expiry with one atomic jsonb
 * merge: it never rewrites other metadata keys, and an existing hold (or a
 * payment decided since the read) is left as it is.
 */
async function holdPendingPayment(context: ReconcileContext, reason: string, webhookEventId: string | null) {
  const hold = JSON.stringify({ reason: `reconcile_${reason}`, webhookEventId });
  return context.db.$executeRaw(Prisma.sql`
    UPDATE "PaymentTransaction"
    SET "metadata" = (CASE WHEN jsonb_typeof("metadata") = 'object' THEN "metadata" ELSE '{}'::jsonb END)
      || jsonb_build_object(${PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY}::text, ${hold}::jsonb)
    WHERE "id" = ${context.transactionId} AND "vendorId" = ${context.vendorId} AND "status" = 'pending'
      AND ("metadata" IS NULL OR "metadata" -> ${PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY}::text IS NULL)
  `);
}

/**
 * Marks the payment for a human. Order matters (#664 M-1): the platform
 * reconciliation queue record, the hold, the alert and the audit entry are
 * written first and the row becomes terminal last, so a failure at any step
 * leaves the row `active` and the next due run repeats every step (each one is
 * idempotent). No payment, order, commission or inventory state is changed.
 */
export async function flagManualReview(context: ReconcileContext, transaction: ReconcilableTransaction, input: ManualReviewInput) {
  const orderNumber = transaction.orderNumber ?? transaction.id;
  const webhookEventId = input.recordEvent ? await recordManualEvent(context, transaction, orderNumber, input) : input.webhookEventId;
  const held = input.hold && transaction.status === "pending" && !paymentHeldForManualReconciliation(transaction.metadata)
    ? (await holdPendingPayment(context, input.reason, webhookEventId ?? null)) === 1
    : false;
  report(new Error("Pending payment requires manual reconciliation"), {
    operation: "manual_review",
    status: input.reason,
    providerTradeStatus: input.tradeStatus,
    providerPaymentType: input.paymentType,
    webhookEventId,
  }, { level: input.level, fingerprint: ["payment-reconcile-manual-review", input.reason] });
  await writeAuditLog({
    vendorId: context.vendorId,
    actorLabel: context.actorLabel ?? ACTOR_LABEL,
    action: "payment_reconcile_manual_review",
    targetType: "PaymentTransaction",
    targetId: transaction.id,
    after: auditSnapshot({
      reason: input.reason,
      attempts: context.attempts,
      tradeStatus: input.tradeStatus ?? null,
      paymentType: input.paymentType ?? null,
      expectedAmountCents: input.expectedAmountCents ?? null,
      reportedAmountCents: input.reportedAmountCents ?? null,
      held,
      webhookEventId: webhookEventId ?? null,
    }),
  });
  await finish(context, "needs_manual_review", input.reason);
  return "manualReview" as const;
}

/**
 * F-5 (money audit 2026-12-16): PayUni's signed query reports the trade paid
 * with the server record's amount (checked by the caller), but its paid event
 * used up the automatic retries during an outage. The event is reprocessed
 * once per due query through the same pipeline and expected scope, with a
 * recovery claim that does not touch the provider's retry budget
 * (payment-webhook-exhausted-recovery.ts). The reconciler's own query limit
 * bounds the attempts; a failure keeps the row active until the last query,
 * which goes to a human.
 */
async function recoverExhaustedPaidEvent(
  context: ReconcileContext,
  transaction: ReconcilableTransaction,
  event: WebhookEvent,
  payload: PaymentWebhookPayloadInput,
  scope: PaymentWebhookExpectedScope,
  decision: Extract<PendingPaymentQueryResult, { outcome: "paid" }>,
  summary: PaymentReconcileSummary,
): Promise<Outcome> {
  const { db } = context;
  const manual = (reason: string) => flagManualReview(context, transaction, {
    reason, level: "error", hold: false, recordEvent: false, providerTradeNo: decision.providerTradeNo, tradeStatus: "1",
  });
  // The payment as it is now, bound to its vendor: the query happened outside any transaction.
  const current = await db.paymentTransaction.findFirst({
    where: { id: transaction.id, vendorId: context.vendorId, providerName: PAYMENT_RECONCILE_PROVIDER },
    select: TRANSACTION_SELECT,
  });
  // A21-02 F-4: another trade was booked meanwhile. This one is a second
  // collection; the pipeline records it for finance.
  const secondCapture = current !== null && isSecondCapture(current, decision.providerTradeNo);
  if (!current || (!secondCapture && !RECONCILABLE_STATUSES.includes(current.status))) {
    await finish(context, "settled", "already_settled");
    return "alreadySettled";
  }
  if (exhaustedPaidRecoveryBlocker(event, payload, current)) return manual("event_needs_attention");

  const run = await runExhaustedPaidEventRecovery(db, { event, payload, scope });
  if (run.status === "already_processed") {
    await finish(context, "settled", "paid_already_processed");
    return "alreadySettled";
  }
  if (run.status === "claimed_elsewhere") {
    if (context.attempts >= PAYMENT_RECONCILE_MAX_ATTEMPTS) return manual("event_needs_attention");
    await finish(context, "active", "exhausted_event_in_progress", { providerTradeSeen: true });
    return "inProgress";
  }
  if (run.status === "failed") {
    if (run.error instanceof InventoryUnavailableError) {
      summary.inventoryUnavailable += 1;
      reportWebhookRetryAlert({ eventId: event.id, orderNumber: transaction.orderNumber, provider: PAYMENT_RECONCILE_PROVIDER, reason: "inventory_unavailable" });
    }
    report(run.error, { operation: "exhausted_recovery", status: run.errorCode, webhookEventId: event.id }, {
      level: "error", fingerprint: ["payment-reconcile-exhausted-recovery", run.errorCode],
    });
    await writeAuditLog({
      vendorId: context.vendorId,
      actorLabel: context.actorLabel ?? ACTOR_LABEL,
      action: EXHAUSTED_RECOVERY_FAILED_AUDIT_ACTION,
      targetType: "WebhookEvent",
      targetId: event.id,
      after: auditSnapshot({ errorCode: run.errorCode, paymentTransactionId: transaction.id, attempts: context.attempts, source: "pending_reconciler" }),
    });
    if (context.attempts >= PAYMENT_RECONCILE_MAX_ATTEMPTS) return manual("event_needs_attention");
    await finish(context, "active", "paid_exhausted_recovery_failed", { providerTradeSeen: true });
    return "handedToRetry";
  }
  // Booked through this run's own claim, also when a step after the commit
  // failed (F-5 review m-1): that failure is recorded apart, never as "already processed".
  await finish(context, "settled", "paid_applied");
  await writeAuditLog({
    vendorId: context.vendorId,
    actorLabel: context.actorLabel ?? ACTOR_LABEL,
    action: EXHAUSTED_RECOVERED_AUDIT_ACTION,
    targetType: "WebhookEvent",
    targetId: event.id,
    before: auditSnapshot({ status: event.status, retryCount: event.retryCount, maxRetries: event.maxRetries }),
    after: auditSnapshot({
      paymentTransactionId: transaction.id,
      paymentStatus: run.paymentStatus,
      postCommitErrorCode: run.postCommitError?.errorCode ?? null,
      attempts: context.attempts,
      source: "pending_reconciler",
    }),
  });
  if (run.postCommitError) {
    await recordExhaustedRecoveryPostCommitFailure({
      audit: { vendorId: context.vendorId, actorLabel: context.actorLabel ?? ACTOR_LABEL },
      webhookEventId: event.id,
      paymentTransactionId: transaction.id,
      source: "pending_reconciler",
      postCommitError: run.postCommitError,
    });
  }
  return "paid";
}

/**
 * Applies a provider decision through the payment webhook pipeline, as one
 * provider event shared with the callback route.
 */
export async function applyProviderDecision(
  context: ReconcileContext,
  transaction: ReconcilableTransaction,
  decision: Extract<PendingPaymentQueryResult, { outcome: "paid" | "failed" }>,
  summary: PaymentReconcileSummary,
  /** The work item to close with a paid decision (A21-14). */
  unnumberedEventId: string | null = null,
): Promise<Outcome> {
  const { db } = context;
  const orderNumber = transaction.orderNumber!;
  const scope: PaymentWebhookExpectedScope = {
    vendorId: context.vendorId,
    paymentTransactionId: transaction.id,
    providerName: PAYMENT_RECONCILE_PROVIDER,
    orderNumber,
    ...(unnumberedEventId ? { unnumberedCollection: { webhookEventId: unnumberedEventId, actorLabel: context.actorLabel ?? ACTOR_LABEL } } : {}),
  };
  // The tenant comes from the server record; the pipeline re-checks the scope
  // inside its Serializable transaction before writing anything.
  const payload: PaymentWebhookPayloadInput = { ...decision.payload, vendorId: context.vendorId };
  if (payload.provider !== PAYMENT_RECONCILE_PROVIDER || payload.orderNumber !== orderNumber) {
    throw new Error("Reconciled provider decision does not match the payment.");
  }
  const tradeStatus = decision.outcome === "failed" ? decision.tradeStatus : "1";
  const event = await findOrCreatePaymentWebhookEvent(db, payload, {
    raw: redactedJsonSnapshot(decision.rawSnapshot),
    normalized: redactedJsonSnapshot(payload),
    diagnostics: redactedJsonSnapshot({ source: "pending_reconciler" }),
  } as Prisma.InputJsonObject);
  const claim = await claimPaymentWebhookEvent(db, event);
  if (claim.status === "processed") {
    await finish(context, "settled", `${decision.outcome}_already_processed`);
    return "alreadySettled";
  }
  if (claim.status === "pending") {
    if (claim.event.status === "received" || claim.event.status === "retrying") {
      // A callback holds the claim right now; its outcome is visible next run,
      // unless this was the last allowed query (#664 m-3).
      if (context.attempts >= PAYMENT_RECONCILE_MAX_ATTEMPTS) {
        return flagManualReview(context, transaction, {
          reason: "event_in_progress_exhausted", level: "error", hold: false, recordEvent: true,
          providerTradeNo: decision.providerTradeNo, tradeStatus,
        });
      }
      await finish(context, "active", "event_in_progress", { providerTradeSeen: true });
      return "inProgress";
    }
    // F-5: a paid event whose automatic retries ran out (a transient outage)
    // while PayUni confirms the trade with the server record's amount.
    if (decision.outcome === "paid" && isExhaustedPaymentWebhookEvent(claim.event)) {
      return recoverExhaustedPaidEvent(context, transaction, claim.event, payload, scope, decision, summary);
    }
    // Held events (and exhausted failure events) are already someone's to resolve; never reprocess them here.
    return flagManualReview(context, transaction, {
      reason: "event_needs_attention", level: "error", hold: false, recordEvent: false,
      providerTradeNo: decision.providerTradeNo, tradeStatus,
    });
  }

  try {
    await processPaymentWebhook(payload, claim.event, scope);
  } catch (error) {
    const latest = await db.webhookEvent.findUnique({ where: { id: claim.event.id }, select: { status: true } }).catch(() => null);
    if (latest?.status === "processed") {
      await finish(context, "settled", `${decision.outcome}_already_processed`);
      return "alreadySettled";
    }
    const errorCode = classifyPaymentWebhookFailure(error);
    await releaseFailedPaymentWebhookClaim(db, claim.event, claim.isRetry, paymentWebhookFailureMessage(errorCode));
    const inventoryUnavailable = error instanceof InventoryUnavailableError;
    if (inventoryUnavailable) {
      summary.inventoryUnavailable += 1;
      reportWebhookRetryAlert({ eventId: claim.event.id, orderNumber, provider: PAYMENT_RECONCILE_PROVIDER, reason: "inventory_unavailable" });
    }
    report(error, { operation: "apply", status: errorCode, webhookEventId: claim.event.id }, {
      level: "error", fingerprint: ["payment-reconcile-apply", errorCode],
    });
    await writeAuditLog({
      vendorId: context.vendorId,
      actorLabel: context.actorLabel ?? ACTOR_LABEL,
      action: "payment_webhook_failed",
      targetType: "WebhookEvent",
      targetId: claim.event.id,
      before: auditSnapshot(payload),
      after: auditSnapshot({ errorCode, source: "pending_reconciler" }),
    });
    // The event now belongs to the webhook-retry job (bounded retries, alert on
    // exhaustion). F-5: a paid trade PayUni confirmed keeps its row active until
    // its last query, so an event that exhausts its retries meanwhile is still
    // recovered here; the row remembers that PayUni reported the trade, so losing
    // it later goes to a human (#664 m-2). Every other decision settles the row,
    // as before F-5 (review m-2).
    if (decision.outcome === "paid" && context.attempts < PAYMENT_RECONCILE_MAX_ATTEMPTS) {
      await finish(context, "active", "paid_handed_to_retry", { providerTradeSeen: true });
    } else {
      await finish(context, "settled", `${decision.outcome}_handed_to_retry`);
    }
    return "handedToRetry";
  }
  await finish(context, "settled", `${decision.outcome}_applied`);
  await writeAuditLog({
    vendorId: context.vendorId,
    actorLabel: context.actorLabel ?? ACTOR_LABEL,
    action: "payment_reconcile_applied",
    targetType: "WebhookEvent",
    targetId: claim.event.id,
    after: auditSnapshot({ eventType: payload.eventType, paymentTransactionId: transaction.id, attempts: context.attempts }),
  });
  return decision.outcome === "paid" ? "paid" : "failed";
}

/**
 * A21-02 F-2: a plan or invoice checkout has no reservation that would end
 * it, so an order PayUni never collected is closed here, before the row
 * becomes terminal (a failure leaves the row active and the next run repeats
 * it). Buyer orders are never touched.
 */
async function closeMerchantCheckout(context: ReconcileContext, transaction: ReconcilableTransaction, reason: UnpaidPlatformPaymentCloseReason) {
  if (transaction.status !== "pending" || !isClosableMerchantCheckout(transaction)) return;
  await closeUnpaidPlatformPayment(context.db, {
    vendorId: context.vendorId, transactionId: transaction.id, reason, actor: { label: context.actorLabel ?? ACTOR_LABEL },
  });
}

async function handleQueryResult(
  context: ReconcileContext,
  transaction: ReconcilableTransaction,
  candidate: Candidate,
  result: PendingPaymentQueryResult,
  summary: PaymentReconcileSummary,
): Promise<Outcome> {
  const lastAttempt = context.attempts >= PAYMENT_RECONCILE_MAX_ATTEMPTS;
  switch (result.outcome) {
    case "not_found":
      // Authenticated absence. Only an order PayUni never had at any query is
      // closed without a human; one it reported earlier and lost goes to a human (#664 m-2).
      if (lastAttempt) {
        if (!candidate.providerTradeSeen) {
          await closeMerchantCheckout(context, transaction, "provider_not_found");
          await finish(context, "closed", "not_found");
          summary.notFoundClosed += 1;
          return "closed";
        }
        return flagManualReview(context, transaction, { reason: "not_found_after_trade_seen", level: "error", hold: false, recordEvent: true });
      }
      await finish(context, "active", "not_found");
      return "notFound";
    case "pending":
      if (lastAttempt) {
        return flagManualReview(context, transaction, {
          reason: "provider_pending_exhausted", level: "warning", hold: false, recordEvent: true,
          providerTradeNo: result.providerTradeNo, tradeStatus: result.tradeStatus,
        });
      }
      await finish(context, "active", "provider_pending", { providerTradeSeen: true });
      return "pending";
    case "expired":
      // Signed TradeStatus 4: no money was received. The existing rule changes no state
      // for a buyer order (the reservation expires on its own); stop querying.
      await closeMerchantCheckout(context, transaction, "provider_expired");
      await finish(context, "closed", "provider_expired");
      return "expired";
    case "manual_reconciliation":
      return flagManualReview(context, transaction, {
        reason: result.reason, level: "error", hold: result.collectionReported, recordEvent: true,
        providerTradeNo: result.providerTradeNo, tradeStatus: result.tradeStatus, paymentType: result.paymentType,
        reportedTrades: result.reportedTrades, rawSnapshot: result.rawSnapshot,
      });
    case "paid":
      // Money comes only from the server record; a different provider amount is never applied.
      if (result.grossAmountCents !== transaction.grossAmountCents) {
        return flagManualReview(context, transaction, {
          reason: "amount_mismatch", level: "error", hold: true, recordEvent: true,
          providerTradeNo: result.providerTradeNo, tradeStatus: "1", paymentType: "1",
          expectedAmountCents: transaction.grossAmountCents, reportedAmountCents: result.grossAmountCents,
          rawSnapshot: result.rawSnapshot,
        });
      }
      return applyProviderDecision(context, transaction, result, summary);
    case "failed":
      return applyProviderDecision(context, transaction, result, summary);
  }
}

/**
 * A21-14 review MINOR-1: PayUni reported a collection without its trade
 * number, the payment waits on a work item, and the query found no single
 * trade that settles it. What PayUni answered is added to that work item, if
 * finance has not closed it, instead of opening a second one. The hold stays,
 * so no stock is released, and no failure or expiry is applied: it would
 * contradict the signed collection.
 *
 * When finance closed the work item meanwhile, nothing would list the money
 * any more: the row stays active, and the next due query (or the window
 * sweep) follows the general rules, which open a work item of their own.
 */
async function keepUnnumberedCollection(
  context: ReconcileContext,
  transaction: ReconcilableTransaction,
  webhookEventId: string,
  input: Omit<ManualReviewInput, "level" | "hold" | "recordEvent" | "webhookEventId" | "rawSnapshot">,
) {
  const queriedAt = new Date();
  const answer = JSON.stringify(redactedJsonSnapshot({ ...input, queriedAt: queriedAt.toISOString() }));
  const recorded = await context.db.$executeRaw(Prisma.sql`
    UPDATE "WebhookEvent"
    SET "payload" = jsonb_set("payload", '{reconciliation,providerQuery}', ${answer}::jsonb), "updatedAt" = ${utcTimestamp(queriedAt)}
    WHERE "id" = ${webhookEventId} AND "vendorId" = ${context.vendorId} AND "status" = ${MANUAL_RECONCILIATION_STATUS}
  `);
  if (recorded !== 1) return holdChanged(context);
  return flagManualReview(context, transaction, { ...input, level: "error", hold: false, recordEvent: false, webhookEventId });
}

/** The query's answer is about a hold that is gone: nothing is applied, and PayUni is asked again. */
async function holdChanged(context: ReconcileContext) {
  await finish(context, "active", "hold_changed", { providerTradeSeen: true });
  return "inProgress" as const;
}

/**
 * The only way out for the system is one paid trade with the server's amount:
 * it is booked through the normal pipeline, which closes the work item in the
 * same transaction. A hold that changed during the query (finance closed the
 * work item, or another refused collection arrived) makes every answer stale:
 * nothing is applied and the next due query decides again.
 */
async function settleUnnumberedCollection(
  context: ReconcileContext,
  transaction: ReconcilableTransaction,
  webhookEventId: string,
  result: PendingPaymentQueryResult,
  summary: PaymentReconcileSummary,
): Promise<Outcome> {
  const keep = (reason: string, details: Partial<ManualReviewInput> = {}) => keepUnnumberedCollection(context, transaction, webhookEventId, {
    providerTradeNo: "providerTradeNo" in result ? result.providerTradeNo : undefined,
    tradeStatus: "tradeStatus" in result ? result.tradeStatus : undefined,
    ...details,
    reason,
  });
  const current = await context.db.paymentTransaction.findFirst({
    where: { id: transaction.id, vendorId: context.vendorId },
    select: { status: true, metadata: true },
  });
  if (!current || !RECONCILABLE_STATUSES.includes(current.status)) {
    await finish(context, "settled", "already_settled");
    return "alreadySettled";
  }
  if (unnumberedCollectionHoldEventId(current.metadata) !== webhookEventId) return holdChanged(context);
  const lastAttempt = context.attempts >= PAYMENT_RECONCILE_MAX_ATTEMPTS;
  switch (result.outcome) {
    case "not_found":
      if (lastAttempt) return keep("not_found_after_trade_seen");
      await finish(context, "active", "not_found", { providerTradeSeen: true });
      return "notFound";
    case "pending":
      if (lastAttempt) return keep("provider_pending_exhausted");
      await finish(context, "active", "provider_pending", { providerTradeSeen: true });
      return "pending";
    case "expired":
    case "failed":
      return keep("trade_state_conflict");
    case "manual_reconciliation":
      return keep(result.reason, { paymentType: result.paymentType, reportedTrades: result.reportedTrades });
    case "paid":
      if (result.grossAmountCents !== transaction.grossAmountCents) {
        return keep("amount_mismatch", {
          tradeStatus: "1", paymentType: "1", expectedAmountCents: transaction.grossAmountCents, reportedAmountCents: result.grossAmountCents,
        });
      }
      return applyProviderDecision(context, transaction, result, summary, webhookEventId);
  }
}

async function reconcileCandidate(
  db: ReconcileDb,
  adapter: PaymentProviderAdapter,
  candidate: Candidate,
  now: Date,
  summary: PaymentReconcileSummary,
): Promise<Outcome> {
  const attempts = await claimCandidate(db, candidate, now);
  if (attempts === null) return "claimedElsewhere";
  const context: ReconcileContext = { db, vendorId: candidate.vendorId, transactionId: candidate.transactionId, attempts };

  // Re-read the claimed payment bound to its vendor: the scan may be stale.
  const transaction = await db.paymentTransaction.findFirst({
    where: { id: candidate.transactionId, vendorId: candidate.vendorId, providerName: PAYMENT_RECONCILE_PROVIDER },
    select: TRANSACTION_SELECT,
  });
  if (!transaction || !transaction.orderNumber || !RECONCILABLE_STATUSES.includes(transaction.status)) {
    await finish(context, "settled", "already_settled");
    return "alreadySettled";
  }
  const unnumberedEventId = unnumberedCollectionHoldEventId(transaction.metadata);
  if (!unnumberedEventId && paymentHeldForManualReconciliation(transaction.metadata)) {
    const ownReason = reconcileHoldReason(transaction.metadata);
    if (ownReason) {
      // Our own manual review recorded its event and hold but stopped before the
      // row became terminal (#664 M-1): finish it now, nothing is lost.
      await finish(context, "needs_manual_review", ownReason);
      return "manualReview";
    }
    // A callback put it in the reconciliation queue since the scan.
    await finish(context, "closed", "held_for_manual_reconciliation");
    return "closed";
  }

  let result: PendingPaymentQueryResult;
  try {
    result = await adapter.queryPendingPayment!({ transaction, timeoutMs: PAYMENT_RECONCILE_QUERY_TIMEOUT_MS });
  } catch (error) {
    const category = error instanceof PaymentQueryProviderError ? error.category : "unknown";
    // A response that fails HashInfo or decryption is never trusted; it may be tampering or a key change.
    report(new Error("Pending payment provider query failed"), { operation: "query", status: category }, {
      level: category === "authentication" ? "error" : "warning",
      fingerprint: ["payment-reconcile-query", category],
    });
    if (attempts >= PAYMENT_RECONCILE_MAX_ATTEMPTS) {
      if (unnumberedEventId) return keepUnnumberedCollection(context, transaction, unnumberedEventId, { reason: "query_attempts_exhausted" });
      return flagManualReview(context, transaction, { reason: "query_attempts_exhausted", level: "error", hold: false, recordEvent: true });
    }
    await finish(context, "active", `query_error_${category}`, unnumberedEventId ? { providerTradeSeen: true } : {});
    return "queryErrors";
  }
  if (unnumberedEventId) return settleUnnumberedCollection(context, transaction, unnumberedEventId, result, summary);
  return handleQueryResult(context, transaction, candidate, result, summary);
}

/**
 * #664 m-3: a row still `active` whose payment is past the scan window (the
 * job was off or behind, or the row stopped short of its last query) would
 * otherwise leave every queue silently. Still-undecided payments go to a human,
 * except an order PayUni never had at any query that ended "not found"
 * (#664 m-7): no money was taken, so it is closed like the not-found limit.
 */
async function sweepWindowExpired(db: ReconcileDb, now: Date, limit: number, summary: PaymentReconcileSummary) {
  const oldest = new Date(now.getTime() - PAYMENT_RECONCILE_MAX_AGE_MS);
  const rows = await db.paymentPendingReconciliation.findMany({
    where: {
      status: "active",
      providerName: PAYMENT_RECONCILE_PROVIDER,
      paymentTransaction: { is: { createdAt: { lt: oldest }, status: { in: RECONCILABLE_STATUSES } } },
    },
    orderBy: { nextQueryAt: "asc" },
    take: limit,
    select: {
      vendorId: true, paymentTransactionId: true, attempts: true, lastOutcome: true, providerTradeSeen: true,
      paymentTransaction: { select: TRANSACTION_SELECT },
    },
  });
  for (const row of rows) {
    // The relation is the row's own (vendorId, paymentTransactionId) key.
    const transaction = row.paymentTransaction;
    if (transaction.vendorId !== row.vendorId) continue;
    const context = { db, vendorId: row.vendorId, transactionId: row.paymentTransactionId, attempts: row.attempts };
    try {
      if (!row.providerTradeSeen && row.lastOutcome === "not_found") {
        await closeMerchantCheckout(context, transaction, "provider_not_found");
        await finish(context, "closed", "not_found");
        summary.closed += 1;
        summary.notFoundClosed += 1;
        continue;
      }
      const unnumberedEventId = unnumberedCollectionHoldEventId(transaction.metadata);
      if (unnumberedEventId) {
        // Closed by finance since this read: the next sweep finds the row still active.
        if (await keepUnnumberedCollection(context, transaction, unnumberedEventId, { reason: "window_expired" }) === "inProgress") continue;
      } else {
        await flagManualReview(context, transaction, {
          reason: "window_expired", level: "error", hold: false, recordEvent: true,
        });
      }
      summary.windowExpired += 1;
      summary.manualReview += 1;
    } catch (error) {
      summary.errors += 1;
      report(error, { operation: "window_sweep" }, { fingerprint: ["payment-reconcile-window-sweep"] });
    }
  }
}

/**
 * One reconciliation pass. A thrown scan rejects (the route reports it); an
 * error on one payment is reported and the pass goes on with the next one.
 */
export async function runPendingPaymentReconciliation(options: {
  db?: ReconcileDb;
  adapter?: PaymentProviderAdapter | null;
  env?: Readonly<Record<string, string | undefined>>;
  now?: Date;
  limit?: number;
  deadlineMs?: number;
  clock?: () => number;
} = {}): Promise<PaymentReconcileSummary> {
  const summary = emptySummary();
  if (!paymentReconcileEnabled(options.env)) return { ...summary, skipped: "disabled" };
  const adapter = options.adapter === undefined ? pendingPaymentReconcileAdapter() : options.adapter;
  if (!adapter?.queryPendingPayment) return { ...summary, skipped: "provider_unavailable" };
  const db = options.db ?? getDb();
  const clock = options.clock ?? Date.now;
  const startedAt = clock();
  const now = options.now ?? new Date(startedAt);
  const limit = Math.max(0, Math.min(options.limit ?? PAYMENT_RECONCILE_BATCH_LIMIT, PAYMENT_RECONCILE_BATCH_LIMIT));
  const deadlineMs = Math.min(options.deadlineMs ?? PAYMENT_RECONCILE_DEADLINE_MS, PAYMENT_RECONCILE_DEADLINE_MS);
  if (limit === 0 || deadlineMs <= 0) return summary;

  await sweepWindowExpired(db, now, limit, summary);
  const candidates = await scan(db, now, limit);
  summary.candidates = candidates.length;
  for (const candidate of candidates) {
    if (clock() - startedAt >= deadlineMs) break;
    summary.examined += 1;
    try {
      const outcome = await reconcileCandidate(db, adapter, candidate, now, summary);
      summary[outcome] += 1;
    } catch (error) {
      summary.errors += 1;
      report(error, { operation: "reconcile" }, { fingerprint: ["payment-reconcile-candidate"] });
    }
  }
  // #664 m-2: one warning per run with the number of orders PayUni did not have,
  // so a sudden rise (wrong merchant, wrong environment) is visible.
  const notFound = summary.notFound + summary.notFoundClosed;
  if (notFound > 0) {
    report(new Error("Pending payments not found at the provider"), { operation: "not_found_summary", status: notFound }, {
      level: "warning", fingerprint: ["payment-reconcile-not-found-summary"],
    });
  }
  return summary;
}
