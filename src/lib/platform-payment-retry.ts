import type { PaymentTransaction } from "@prisma/client";
import { getDb } from "@/lib/db";
import { captureOperationalError } from "@/lib/monitoring";
import {
  applyProviderDecision,
  emptySummary,
  finish,
  flagManualReview,
  PAYMENT_RECONCILE_MAX_AGE_MS,
  PAYMENT_RECONCILE_PROVIDER,
  PAYMENT_RECONCILE_QUERY_TIMEOUT_MS,
  pendingPaymentReconcileAdapter,
  TRANSACTION_SELECT,
  type ReconcilableTransaction,
  type ReconcileContext,
} from "@/lib/payment-pending-reconciliation";
import { PaymentQueryProviderError, type PaymentProviderAdapter, type PendingPaymentQueryResult } from "@/lib/payment-providers/types";
import { paymentReconcileDelayMs } from "@/lib/payment-reconcile-schedule";
import {
  MANUAL_RECONCILIATION_STATUS,
  manualReconciliationCloseResolution,
  paymentHeldForManualReconciliation,
  pendingReconcileManualEventId,
} from "@/lib/payment-webhook-manual-reconciliation";
import { closeUnpaidPlatformPayment, isClosableMerchantCheckout, type UnpaidPlatformPaymentCloseReason } from "@/lib/unpaid-platform-payment-close";

/**
 * A21-02 F-2: a merchant presses "pay" again for a plan or an invoice whose
 * earlier checkout is still `pending`.
 *
 * For 15 minutes the same form is handed out again. After that the old form
 * is never reused: PayUni is asked once, outside any database transaction,
 * what became of the order, and only an answer that no money was collected
 * closes it and lets a new checkout start. A provider decision goes through
 * the reconciler's own code, so amounts, identity, event claims and the
 * payment pipeline are the same as for a callback.
 */
export const PLATFORM_CHECKOUT_REUSE_MS = 15 * 60_000;
/** An order PayUni still reports as unpaid counts as abandoned this long after checkout. */
export const PLATFORM_CHECKOUT_ABANDONED_MS = 60 * 60_000;
/** One merchant-triggered query per payment in this window. */
export const PLATFORM_CHECKOUT_QUERY_INTERVAL_MS = 60_000;

/** PayUni TradeStatus: issued, awaiting confirmation, unpaid. Anything else is not "nobody paid yet". */
const UNPAID_TRADE_STATUSES: readonly string[] = ["0", "8", "9"];

/**
 * - `retry`: the old payment is closed (or was already decided without money); start a new checkout.
 * - `paid`: the money was collected and is booked.
 * - `confirming`: no final answer yet, or it was asked less than a minute ago.
 * - `manual_review`: platform finance has to decide.
 * - `query_failed`: PayUni gave no usable answer; nothing was changed.
 */
export type StalePlatformPaymentOutcome = "retry" | "paid" | "confirming" | "manual_review" | "query_failed";

/**
 * Whether an unresolved checkout is handled here: a real PayUni payment on a
 * deployment that can query PayUni. The demo provider, and a Preview on the
 * live PayUni merchant (its plan test has its own permits), keep their rules.
 */
export function platformPaymentRetryAdapter(payment: Pick<PaymentTransaction, "providerName" | "paymentMode" | "metadata">): PaymentProviderAdapter | null {
  return isClosableMerchantCheckout(payment) ? pendingPaymentReconcileAdapter() : null;
}

export function platformCheckoutReusable(payment: Pick<PaymentTransaction, "createdAt">, now = new Date()) {
  return now.getTime() - payment.createdAt.getTime() < PLATFORM_CHECKOUT_REUSE_MS;
}

type Db = ReturnType<typeof getDb>;
type StalePaymentInput = { vendorId: string; transactionId: string; adapter: PaymentProviderAdapter; actor: { id: string; label: string }; now?: Date };

function loadPayment(db: Db, input: StalePaymentInput) {
  return db.paymentTransaction.findFirst({
    where: { id: input.transactionId, vendorId: input.vendorId, providerName: PAYMENT_RECONCILE_PROVIDER },
    select: { ...TRANSACTION_SELECT, createdAt: true },
  });
}

/** The outcome a payment's own status already gives, or null while it is pending. */
function decidedOutcome(payment: { status: string } | null): StalePlatformPaymentOutcome | null {
  if (payment?.status === "pending") return null;
  return payment && ["paid", "partially_refunded", "refunded"].includes(payment.status) ? "paid" : "retry";
}

/**
 * The one-minute claim, on the reconciler's row of this payment (created
 * without counting an attempt when the reconciler has none yet). Two presses
 * at once: one of them queries.
 */
async function claimQuery(db: Db, input: StalePaymentInput, now: Date) {
  const key = { vendorId: input.vendorId, paymentTransactionId: input.transactionId };
  const claimed = await db.paymentPendingReconciliation.updateMany({
    where: { ...key, OR: [{ lastQueriedAt: null }, { lastQueriedAt: { lte: new Date(now.getTime() - PLATFORM_CHECKOUT_QUERY_INTERVAL_MS) } }] },
    data: { lastQueriedAt: now },
  });
  if (claimed.count === 0) {
    const created = await db.paymentPendingReconciliation.createMany({
      data: [{ ...key, providerName: PAYMENT_RECONCILE_PROVIDER, attempts: 0, lastQueriedAt: now, nextQueryAt: new Date(now.getTime() + paymentReconcileDelayMs(1)) }],
      skipDuplicates: true,
    });
    if (created.count === 0) return null;
  }
  return db.paymentPendingReconciliation.findUniqueOrThrow({
    where: { vendorId_paymentTransactionId: key },
    select: { attempts: true, providerTradeSeen: true },
  });
}

type Work = { db: Db; input: StalePaymentInput; context: ReconcileContext; payment: ReconcilableTransaction & { createdAt: Date }; now: Date };

/** Closes the payment and re-reads it: a callback that arrived during the query wins. */
async function closeAndReport({ db, input }: Work, reason: UnpaidPlatformPaymentCloseReason): Promise<StalePlatformPaymentOutcome> {
  const { vendorId, transactionId, actor } = input;
  if (await closeUnpaidPlatformPayment(db, { vendorId, transactionId, reason, actor }) === "closed") return "retry";
  return decidedOutcome(await loadPayment(db, input)) ?? "manual_review";
}

/**
 * Whether finance's answer lets the merchant start over although the provider
 * still reports a trade: the money was refunded, or the capture was cancelled
 * at the provider and finance confirmed that nothing was collected. That
 * answer never releases a real collection, such as one of another amount.
 */
function settledByFinance(review: { reason: string }, closedAs: string | null) {
  return closedAs === manualReconciliationCloseResolution("refunded_at_provider")
    || (review.reason === "capture_cancelled" && closedAs === manualReconciliationCloseResolution("provider_not_collected"));
}

/**
 * Sends the payment to platform finance once. While that work item is open
 * nothing new is recorded. After finance closed it, the merchant may start
 * over, unless the provider still reports a trade that finance's answer does
 * not settle: then it goes back on the queue.
 */
async function reviewOrRetry(work: Work, review: Parameters<typeof flagManualReview>[2]): Promise<StalePlatformPaymentOutcome> {
  const { db, payment, context } = work;
  const event = await db.webhookEvent.findUnique({
    where: { provider_eventId: { provider: PAYMENT_RECONCILE_PROVIDER, eventId: pendingReconcileManualEventId(payment.orderNumber ?? payment.id, review.reason) } },
    select: { status: true, vendorId: true, errorMessage: true },
  });
  if (event && event.vendorId === payment.vendorId) {
    if (event.status === MANUAL_RECONCILIATION_STATUS) return "manual_review";
    if (!review.hold || settledByFinance(review, event.errorMessage)) return closeAndReport(work, "reviewed_by_finance");
  }
  await flagManualReview(context, payment, review);
  return "manual_review";
}

async function applyDecision(work: Work, result: Extract<PendingPaymentQueryResult, { outcome: "paid" | "failed" }>): Promise<StalePlatformPaymentOutcome> {
  const { db, input, context, payment } = work;
  if (result.outcome === "paid" && result.grossAmountCents !== payment.grossAmountCents) {
    // Money comes only from the server record; the same review as the reconciler's.
    return reviewOrRetry(work, {
      reason: "amount_mismatch", level: "error", hold: true, recordEvent: true,
      providerTradeNo: result.providerTradeNo, tradeStatus: "1", paymentType: "1",
      expectedAmountCents: payment.grossAmountCents, reportedAmountCents: result.grossAmountCents, rawSnapshot: result.rawSnapshot,
    });
  }
  const applied = await applyProviderDecision(context, payment, result, emptySummary());
  const decided = decidedOutcome(await loadPayment(db, input));
  if (decided) return decided;
  if (applied === "inProgress") return "confirming";
  // A signed failure whose own event cannot be processed any more still means no money.
  if (result.outcome === "failed") return closeAndReport(work, "provider_failed");
  return applied === "manualReview" ? "manual_review" : "query_failed";
}

async function handleResult(work: Work, result: PendingPaymentQueryResult, providerTradeSeen: boolean): Promise<StalePlatformPaymentOutcome> {
  const { context, payment, now } = work;
  switch (result.outcome) {
    case "paid":
    case "failed":
      return applyDecision(work, result);
    case "expired": {
      const outcome = await closeAndReport(work, "provider_expired");
      await finish(context, "closed", "provider_expired");
      return outcome;
    }
    case "not_found":
      // PayUni knew this order before (it may even have reported it paid): a human looks first (#664 m-2).
      if (providerTradeSeen) {
        return reviewOrRetry(work, { reason: "not_found_after_trade_seen", level: "error", hold: false, recordEvent: true });
      }
      // The row stays active: the reconciler keeps asking, so a late payment on the old page is found.
      await finish(context, "active", "not_found");
      return closeAndReport(work, "provider_not_found");
    case "pending": {
      await finish(context, "active", "provider_pending", { providerTradeSeen: true });
      const unpaid = UNPAID_TRADE_STATUSES.includes(result.tradeStatus ?? "");
      const abandoned = now.getTime() - payment.createdAt.getTime() >= PLATFORM_CHECKOUT_ABANDONED_MS;
      if (!unpaid || !abandoned) return "confirming";
      const outcome = await closeAndReport(work, "abandoned_unpaid");
      // Past the reconciler's window nothing asks again; an active row would
      // only become a `window_expired` work item for a payment closed here.
      const pastWindow = now.getTime() - payment.createdAt.getTime() >= PAYMENT_RECONCILE_MAX_AGE_MS;
      if (outcome === "retry" && pastWindow) await finish(context, "closed", "provider_pending");
      return outcome;
    }
    case "manual_reconciliation":
      return reviewOrRetry(work, {
        reason: result.reason, level: "error", hold: result.collectionReported, recordEvent: true,
        providerTradeNo: result.providerTradeNo, tradeStatus: result.tradeStatus, paymentType: result.paymentType, reportedTrades: result.reportedTrades, rawSnapshot: result.rawSnapshot,
      });
  }
}

/** Never call it inside a database transaction: it waits for PayUni (10 seconds at most). */
export async function resolveStalePlatformPayment(input: StalePaymentInput): Promise<StalePlatformPaymentOutcome> {
  const db = getDb();
  const now = input.now ?? new Date();
  const payment = await loadPayment(db, input);
  const decided = decidedOutcome(payment);
  if (decided) return decided;
  if (!payment || !payment.orderNumber || paymentHeldForManualReconciliation(payment.metadata)) return "manual_review";
  const row = await claimQuery(db, input, now);
  if (!row) return "confirming";

  const context: ReconcileContext = { db, vendorId: input.vendorId, transactionId: payment.id, attempts: row.attempts, actorLabel: input.actor.label };
  let result: PendingPaymentQueryResult;
  try {
    result = await input.adapter.queryPendingPayment!({ transaction: payment, timeoutMs: PAYMENT_RECONCILE_QUERY_TIMEOUT_MS });
  } catch (error) {
    const category = error instanceof PaymentQueryProviderError ? error.category : "unknown";
    try {
      captureOperationalError(new Error("Pending payment provider query failed"), {
        source: "platform_payment_retry", provider: PAYMENT_RECONCILE_PROVIDER, operation: "query", status: category,
      }, { level: category === "authentication" ? "error" : "warning", fingerprint: ["platform-payment-retry-query", category] });
    } catch {
      // Monitoring never changes the outcome.
    }
    return "query_failed";
  }
  return handleResult({ db, input, context, payment, now }, result, row.providerTradeSeen);
}
