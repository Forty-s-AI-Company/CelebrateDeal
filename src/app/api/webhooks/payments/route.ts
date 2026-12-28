import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import type { PaymentTransaction, Prisma, WebhookEvent } from "@prisma/client";
import { readTextBody } from "@/lib/api-security";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { getDb } from "@/lib/db";
import { getPaymentProvider, type PaymentProviderAdapter } from "@/lib/payment-providers";
import { PaymentWebhookNotActionableError, PaymentWebhookUnreadableCollectionError } from "@/lib/payment-providers/types";
import { buildPaymentWebhookDiagnostics } from "@/lib/payment-webhook-diagnostics";
import { classifyPaymentWebhookFailure, paymentWebhookFailureMessage } from "@/lib/payment-webhook-errors";
import { claimPaymentWebhookEvent, findOrCreatePaymentWebhookEvent, releaseFailedPaymentWebhookClaim } from "@/lib/payment-webhook-event-claim";
import { recordPaymentWebhookManualReconciliation } from "@/lib/payment-webhook-manual-reconciliation";
import { captureOperationalError } from "@/lib/monitoring";
import { recordPaymentSignatureFailure } from "@/lib/payment-signature-failure-audit";
import { processPaymentWebhook } from "@/lib/payment-webhooks";
import { redactedJsonSnapshot } from "@/lib/redaction";

// A paid notification schedules the receipt email with `after()`
// (processPaymentWebhook -> scheduleImmediateEmailDispatch) and, when it moves
// an order to paid for the first time, its `payment_paid` automations
// (processPaymentWebhook -> runPaymentPaidAutomationAfterCommit). Both run
// after the response, within this limit (see
// IMMEDIATE_EMAIL_DISPATCH_MAX_DURATION_SECONDS).
// Segment config only: the webhook response is unchanged.
export const maxDuration = 60;

type CallbackSource = "return" | "notify" | "unknown";
type ObservedMethod = "POST" | "HEAD" | "OTHER";
type PayerReturnOutcome = "updated" | "pending" | "unverified" | "review";

function classifyCallbackSource(searchParams: URLSearchParams): CallbackSource {
  const values = searchParams.getAll("source");
  if (values.length !== 1) return "unknown";
  return values[0] === "return" || values[0] === "notify" ? values[0] : "unknown";
}

function observedMethod(method: string): ObservedMethod {
  if (method === "POST" || method === "HEAD") return method;
  return "OTHER";
}

/**
 * Vercel request records omit query strings. For preview-only callback proof,
 * emit a fixed schema that keeps only an allowlisted source enum. Never pass
 * request URL, body, headers, identifiers, or exception data to this log.
 */
function observeCallbackRequest(requestUrl: URL, method: ObservedMethod, status: number) {
  if (process.env.VERCEL_ENV !== "preview") return;

  try {
    console.info(JSON.stringify({
      event: "payment_webhook_request_v1",
      method,
      path: "/api/webhooks/payments",
      source: classifyCallbackSource(requestUrl.searchParams),
      status,
      timestamp: new Date().toISOString(),
    }));
  } catch {
    // Observability must not change webhook response semantics.
  }
}

function observePaymentWebhookFailure(requestUrl: URL, code: ReturnType<typeof classifyPaymentWebhookFailure>) {
  if (process.env.VERCEL_ENV !== "preview") return;

  try {
    console.info(JSON.stringify({
      event: "payment_webhook_failure_v1",
      method: "POST",
      path: "/api/webhooks/payments",
      source: classifyCallbackSource(requestUrl.searchParams),
      status: 500,
      code,
      timestamp: new Date().toISOString(),
    }));
  } catch {
    // Observability must not change webhook response semantics.
  }
}

/**
 * A8-a (R-10, PAY-04): operational alert for a verified callback whose
 * processing failed. Only bounded identifiers reach the alert: provider, the
 * closed failure code, the callback source enum and the WebhookEvent id; never
 * the payload, buyer contact, card data or the exception message.
 *
 * De-duplication reuses the event's own claim state: only the first claim of
 * an event (`isRetry` false) alerts. A provider redelivery reclaims the same
 * failed event as a retry and stays quiet; an event that runs out of retries is
 * alerted by the webhook-retry job (reason "exhausted"). The fingerprint groups
 * every alert for one provider and failure code into a single issue.
 */
function alertPaymentWebhookFailure(requestUrl: URL, input: {
  provider: string;
  code: ReturnType<typeof classifyPaymentWebhookFailure>;
  webhookEventId: string;
  isRetry: boolean;
}) {
  if (input.isRetry) return;
  try {
    captureOperationalError(new Error("Payment webhook processing failed"), {
      source: "payment_webhook",
      operation: "processing_failed",
      provider: input.provider,
      status: input.code,
      callbackSource: classifyCallbackSource(requestUrl.searchParams),
      webhookEventId: input.webhookEventId,
    }, {
      // Losing the claim to a concurrent processor is benign once it converges.
      level: input.code === "processing_claim_lost" ? "warning" : "error",
      fingerprint: ["payment-webhook-processing-failed", input.provider, input.code],
    });
  } catch {
    // Alerting must not change webhook response semantics.
  }
}

function isPayUniPayerReturn(requestUrl: URL) {
  const providerValues = requestUrl.searchParams.getAll("provider");
  return classifyCallbackSource(requestUrl.searchParams) === "return"
    && providerValues.length === 1
    && providerValues[0] === "payuni";
}

function payerReturnOutcome(status: number): PayerReturnOutcome {
  if (status >= 200 && status < 300) return "updated";
  if (status >= 500) return "pending";
  return "unverified";
}

function webhookResponse(requestUrl: URL, status: number, payload: unknown, platformPlanReturn = false, payerOutcome?: PayerReturnOutcome) {
  if (isPayUniPayerReturn(requestUrl)) {
    // The plan page authenticates again and reads the current tenant's actual
    // subscription. No success flag or transaction identifier grants access.
    const destination = new URL(platformPlanReturn ? "/billing/plans" : "/checkout/result", requestUrl.origin);
    if (!platformPlanReturn) destination.searchParams.set("payment", payerOutcome ?? payerReturnOutcome(status));
    observeCallbackRequest(requestUrl, "POST", 303);
    const response = NextResponse.redirect(destination, 303);
    response.headers.set("cache-control", "no-store");
    response.headers.set("referrer-policy", "no-referrer");
    return response;
  }

  observeCallbackRequest(requestUrl, "POST", status);
  return NextResponse.json(payload, { status });
}

type PayerReturnTransaction = Pick<PaymentTransaction, "vendorId" | "providerName" | "orderNumber" | "paymentMode" | "metadata">;

function isPlatformPlanReturnTransaction(transaction: PayerReturnTransaction | null, scope: { vendorId: string; provider: string; orderNumber?: string }) {
  const metadata = transaction?.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  return scope.provider === "payuni" && Boolean(scope.orderNumber)
    && transaction?.vendorId === scope.vendorId && transaction.providerName === scope.provider
    && transaction.orderNumber === scope.orderNumber && transaction.paymentMode === "platform"
    && metadata.billingPurpose === "platform_subscription_checkout"
    && typeof metadata.platformSubscriptionId === "string" && metadata.platformSubscriptionId.length > 0
    && typeof metadata.billingPlanId === "string" && metadata.billingPlanId.length > 0;
}

async function processedPayerReturnResponse(requestUrl: URL, event: WebhookEvent, responsePayload: unknown) {
  if (isPayUniPayerReturn(requestUrl) && event.status === "processed" && event.provider === "payuni" && event.vendorId) {
    const stored = event.payload;
    const normalized = stored && typeof stored === "object" && !Array.isArray(stored) ? stored.normalized : null;
    if (normalized && typeof normalized === "object" && !Array.isArray(normalized)
      && normalized.provider === event.provider && typeof normalized.orderNumber === "string" && normalized.orderNumber.length > 0) {
      try {
        // Duplicate returns use the already-processed event's identity, never
        // incoming metadata or query values. Read only the server-owned purpose.
        const scope = { vendorId: event.vendorId, provider: event.provider, orderNumber: normalized.orderNumber };
        const transaction = await getDb().paymentTransaction.findFirst({
          where: { vendorId: scope.vendorId, providerName: scope.provider, orderNumber: scope.orderNumber },
          select: { vendorId: true, providerName: true, orderNumber: true, paymentMode: true, metadata: true },
        });
        return webhookResponse(requestUrl, 200, responsePayload, isPlatformPlanReturnTransaction(transaction, scope));
      } catch {
        // Presentation lookup failures cannot alter a processed callback or
        // retry payment processing; retain the existing neutral buyer result.
      }
    }
  }
  return webhookResponse(requestUrl, 200, responsePayload);
}

/**
 * Authentic callbacks that must not change payment state automatically
 * (R448-01). A pending trade (issued/awaiting confirmation/unpaid) is
 * acknowledged and audited. A reported collection we refuse to apply (non-card
 * PaymentType, a paid trade without a final provider status, or an unmapped
 * TradeStatus) may mean the buyer was charged: it becomes a needs_manual_reconciliation WebhookEvent,
 * holds the pending payment from expiry, and raises an error-level alert.
 * Notify is acknowledged with 200 so the provider does not redeliver forever;
 * the payer sees a neutral "under review" page.
 */
async function payerReturnTransaction(providerId: string, orderNumber: string | undefined) {
  if (!orderNumber) return null;
  try {
    // Presentation only: an exact, unambiguous server record decides the page.
    const matches = await getDb().paymentTransaction.findMany({
      where: { providerName: providerId, orderNumber },
      select: { vendorId: true, providerName: true, orderNumber: true, paymentMode: true, metadata: true },
      take: 2,
    });
    return matches.length === 1 ? matches[0]! : null;
  } catch {
    return null;
  }
}

function platformPlanReturnFor(transaction: PayerReturnTransaction | null, providerId: string) {
  return Boolean(transaction && isPlatformPlanReturnTransaction(transaction, {
    vendorId: transaction.vendorId, provider: providerId, orderNumber: transaction.orderNumber ?? undefined,
  }));
}

// A19-05 review MINOR-2: a payer can replay their own signed ReturnURL form,
// with any unsigned outer Status. Like the card-setup callback, one result of
// one trade is audited once inside this window; the response never changes.
const NOT_ACTIONABLE_ACTION = "payment_webhook_not_actionable";
const INVALID_ACTION = "payment_webhook_invalid";
const NOT_ACTIONABLE_DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * The audit target of one result: its reconciliation event, otherwise a key
 * over signed values only. Without an order or trade number two callbacks
 * cannot be told apart, so there is no key and each one is recorded.
 */
function notActionableAuditTarget(providerId: string, outcome: "pending" | "already_paid" | "unrecorded", error: PaymentWebhookNotActionableError, eventId?: string) {
  const { orderNumber, providerTradeNo, tradeStatus, paymentType } = error.identifiers;
  if (eventId || (!orderNumber && !providerTradeNo)) return { targetType: "WebhookEvent", targetId: eventId ?? null };
  const result = [providerId, outcome, error.reason, orderNumber ?? "", providerTradeNo ?? "", tradeStatus ?? "", paymentType ?? ""];
  return { targetType: "PaymentWebhookResult", targetId: createHash("sha256").update(result.join("\u0000")).digest("hex").slice(0, 32) };
}

/** Uses the (targetType, targetId) audit index; any lookup failure records again. */
async function notActionableRecentlyRecorded(target: ReturnType<typeof notActionableAuditTarget>, reason: string, action = NOT_ACTIONABLE_ACTION) {
  if (!target.targetId) return false;
  try {
    return Boolean(await getDb().auditLog.findFirst({
      where: {
        targetType: target.targetType,
        targetId: target.targetId,
        action,
        createdAt: { gte: new Date(Date.now() - NOT_ACTIONABLE_DEDUP_WINDOW_MS) },
        // One reconciliation event can be refused for different reasons.
        after: { path: ["reason"], equals: reason },
      },
      select: { id: true },
    }));
  } catch {
    return false;
  }
}

/**
 * A21-11: Notify and Return report the same event, and PayUni or the payer may
 * send it again. It alerts once per audited result: the audit row is written
 * after the alert, so an alert that did not get out is sent again. An event
 * that finance had closed and is back on the queue alerts again; if that
 * delivery stops before the alert, the event is only on the queue.
 */
function alertManualReconciliation(input: {
  providerId: string;
  source: ReturnType<typeof classifyCallbackSource>;
  error: PaymentWebhookNotActionableError;
  recorded: Awaited<ReturnType<typeof recordPaymentWebhookManualReconciliation>>;
  recentlyRecorded: boolean;
}) {
  const { providerId, source, error, recorded } = input;
  if (input.recentlyRecorded && !recorded?.reopened) return;
  captureOperationalError(new Error("Payment webhook requires manual reconciliation"), {
    source: "payment_webhook",
    operation: "manual_reconciliation",
    provider: providerId,
    status: error.reason,
    callbackSource: source,
    providerTradeStatus: error.identifiers.tradeStatus,
    providerPaymentType: error.identifiers.paymentType,
    webhookEventId: recorded?.event?.id,
  }, {
    // An expired trade received no money (RR-03): recorded for review, warning only.
    level: error.holdsPaymentForReconciliation ? "error" : "warning",
    fingerprint: ["payment-webhook-manual-reconciliation", providerId, error.reason],
  });
}

async function notActionableResponse(requestUrl: URL, providerId: string, bodyBytes: number, error: PaymentWebhookNotActionableError, diagnostics: unknown) {
  const source = classifyCallbackSource(requestUrl.searchParams);
  // The outer Status is unsigned and passes through the payer's browser on
  // ReturnURL. When it is the only disagreement, the Return decides nothing
  // and the server-to-server Notify settles the trade (RR-01).
  const pendingOnly = error.reason === "trade_pending" || (error.reason === "outer_status_mismatch" && source === "return");
  let recorded: Awaited<ReturnType<typeof recordPaymentWebhookManualReconciliation>> = null;
  if (!pendingOnly) {
    try {
      recorded = await recordPaymentWebhookManualReconciliation({ provider: providerId, error, diagnostics });
    } catch {
      // Never acknowledge a captured payment we could not record; let the
      // provider redeliver and keep the payer on the neutral pending page.
      captureOperationalError(new Error("Payment webhook manual reconciliation record failed"), {
        source: "payment_webhook", operation: "manual_reconciliation_record", provider: providerId, status: error.reason,
      }, { level: "error" });
      return webhookResponse(requestUrl, 500, { error: "Payment webhook processing failed", code: "processing_failed" });
    }
  }
  if (!pendingOnly && !recorded) {
    // A refused collection without the identifiers needed to record it (for
    // example no MerTradeNo) must not be acknowledged: alert and let the
    // provider redeliver.
    const target = notActionableAuditTarget(providerId, "unrecorded", error);
    if (!await notActionableRecentlyRecorded(target, error.reason)) {
      captureOperationalError(new Error("Payment webhook manual reconciliation could not be recorded"), {
        source: "payment_webhook", operation: "manual_reconciliation_unrecorded", provider: providerId, status: error.reason,
        callbackSource: source, providerTradeStatus: error.identifiers.tradeStatus, providerPaymentType: error.identifiers.paymentType,
      }, { level: "error", fingerprint: ["payment-webhook-manual-reconciliation-unrecorded", providerId, error.reason] });
      await writeAuditLog({
        actorLabel: `webhook:${providerId}`,
        action: NOT_ACTIONABLE_ACTION,
        ...target,
        before: auditSnapshot({ providerId, bodyBytes }),
        after: auditSnapshot({ errorCode: "reconciliation_unrecorded", reason: error.reason, ...error.identifiers, manualReconciliation: false }),
      });
    }
    return webhookResponse(requestUrl, 400, { error: "Payment webhook could not be recorded", code: "reconciliation_unrecorded" });
  }
  const alreadyPaid = recorded?.alreadyPaid === true;
  const manualReconciliation = Boolean(recorded && !alreadyPaid && recorded.event);
  const target = notActionableAuditTarget(providerId, alreadyPaid ? "already_paid" : "pending", error, recorded?.event?.id);
  const recentlyRecorded = await notActionableRecentlyRecorded(target, error.reason);
  if (manualReconciliation) alertManualReconciliation({ providerId, source, error, recorded, recentlyRecorded });
  if (!recentlyRecorded) {
    await writeAuditLog({
      vendorId: recorded?.transaction?.vendorId ?? null,
      actorLabel: `webhook:${providerId}`,
      action: NOT_ACTIONABLE_ACTION,
      ...target,
      before: auditSnapshot({ providerId, bodyBytes }),
      after: auditSnapshot({
        errorCode: "not_actionable",
        reason: error.reason,
        ...error.identifiers,
        manualReconciliation,
        ...(alreadyPaid ? { alreadyPaid: true } : {}),
      }),
    });
  }
  const transaction = recorded?.transaction
    ?? (isPayUniPayerReturn(requestUrl) ? await payerReturnTransaction(providerId, error.identifiers.orderNumber) : null);
  const code = manualReconciliation ? "manual_reconciliation" : alreadyPaid ? "already_processed" : "not_actionable";
  const payerOutcome = manualReconciliation ? "review" : alreadyPaid ? "updated" : "pending";
  return webhookResponse(requestUrl, 200, { ok: true, actionable: false, code }, platformPlanReturnFor(transaction, providerId), payerOutcome);
}

/**
 * A21-14: a signed collection that cannot be read (no order number, or a
 * malformed amount) is refused like any invalid payload, so PayUni redelivers
 * it, but the money may be collected: it alerts once per trade and window.
 */
async function reportUnreadableCollection(requestUrl: URL, providerId: string, bodyBytes: number, error: PaymentWebhookUnreadableCollectionError) {
  const key = [providerId, "unreadable_collection", error.problem, error.identifiers.orderNumber ?? "", error.identifiers.providerTradeNo ?? ""];
  const target = { targetType: "PaymentWebhookResult", targetId: createHash("sha256").update(key.join("\u0000")).digest("hex").slice(0, 32) };
  if (await notActionableRecentlyRecorded(target, error.problem, INVALID_ACTION)) return;
  captureOperationalError(new Error("Signed payment webhook collection could not be read"), {
    source: "payment_webhook", operation: "unreadable_collection", provider: providerId, status: error.problem,
    callbackSource: classifyCallbackSource(requestUrl.searchParams),
  }, { level: "error", fingerprint: ["payment-webhook-unreadable-collection", providerId, error.problem] });
  await writeAuditLog({
    actorLabel: `webhook:${providerId}`,
    action: INVALID_ACTION,
    ...target,
    before: auditSnapshot({ providerId, bodyBytes }),
    after: auditSnapshot({ errorCode: "invalid_payload", reason: error.problem, ...error.identifiers }),
  });
}

export async function HEAD(request: Request) {
  const requestUrl = new URL(request.url);
  observeCallbackRequest(requestUrl, observedMethod(request.method), 405);
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
}

export async function POST(request: Request) {
  const requestUrl = new URL(request.url);
  const configuredProviderId = process.env.PAYMENT_PROVIDER ?? "demo";
  // Checked before resolving the adapter, which itself refuses non-PayUni
  // providers on a production deployment (F-003).
  if (process.env.NODE_ENV === "production" && configuredProviderId === "demo") {
    return webhookResponse(requestUrl, 403, { error: "Demo payment webhooks are not allowed in production" });
  }

  let adapter: PaymentProviderAdapter;
  try {
    adapter = getPaymentProvider(configuredProviderId);
  } catch {
    return webhookResponse(requestUrl, 500, { error: "Invalid payment provider configuration" });
  }

  const providerIds = [
    requestUrl.searchParams.get("provider"),
    request.headers.get("x-payment-provider"),
    request.headers.get("x-webhook-provider"),
  ].filter((providerId): providerId is string => providerId !== null);

  if (providerIds.length === 0 || providerIds.some((providerId) => providerId !== adapter.id)) {
    return webhookResponse(requestUrl, 400, { error: "Unsupported payment provider" });
  }

  const rawBody = await readTextBody(request);
  if (rawBody === null) {
    return webhookResponse(requestUrl, 413, { error: "Webhook payload too large" });
  }

  const diagnostics = buildPaymentWebhookDiagnostics(adapter.id, rawBody);
  const verified = await adapter.verifySignature(request, rawBody);

  if (!verified) {
    // Anyone can reach this branch: bounded rows per window, never throws.
    await recordPaymentSignatureFailure(request, {
      actorLabel: `webhook:${adapter.id}`,
      action: "payment_webhook_signature_failed",
      providerId: adapter.id,
      bodyBytes: rawBody.length,
    });
    return webhookResponse(requestUrl, 401, { error: "Invalid signature" });
  }

  let normalized;
  try {
    normalized = await adapter.normalizePayload(rawBody);
  } catch (error) {
    if (error instanceof PaymentWebhookNotActionableError) {
      return notActionableResponse(requestUrl, adapter.id, rawBody.length, error, diagnostics);
    }
    if (error instanceof PaymentWebhookUnreadableCollectionError) {
      await reportUnreadableCollection(requestUrl, adapter.id, rawBody.length, error);
    } else {
      await writeAuditLog({
        actorLabel: `webhook:${adapter.id}`,
        action: INVALID_ACTION,
        targetType: "WebhookEvent",
        before: auditSnapshot({ providerId: adapter.id, bodyBytes: rawBody.length }),
        after: auditSnapshot({ errorCode: "invalid_payload" }),
      });
    }
    return webhookResponse(requestUrl, 400, { error: "Invalid payment webhook payload", code: "invalid_payload" });
  }

  const payload = normalized.payload;
  const db = getDb();
  // One event per provider trade state, shared with the pending-payment
  // reconciler (A-2 05): whichever claims it first runs the pipeline once.
  let event: WebhookEvent = await findOrCreatePaymentWebhookEvent(db, payload, {
    raw: redactedJsonSnapshot(normalized.rawPayload),
    normalized: redactedJsonSnapshot(payload),
    diagnostics: redactedJsonSnapshot(diagnostics),
  } as Prisma.InputJsonObject);

  const claim = await claimPaymentWebhookEvent(db, event);
  if (claim.status === "processed") {
    return processedPayerReturnResponse(requestUrl, claim.event, { ok: true, duplicate: true, eventId: event.id });
  }
  if (claim.status === "pending") {
    return webhookResponse(requestUrl, 503, { error: "Payment webhook processing pending", eventId: event.id });
  }
  event = claim.event;

  try {
    const result = await processPaymentWebhook(payload, event);
    return webhookResponse(requestUrl, 200, {
      ok: true,
      eventId: event.id,
      vendorId: result.vendor.id,
      transactionId: result.transaction.id,
    }, isPlatformPlanReturnTransaction(result.transaction, { vendorId: result.vendor.id, provider: payload.provider, orderNumber: payload.orderNumber }));
  } catch (error) {
    try {
      const latestEvent = await db.webhookEvent.findUnique({ where: { id: event.id } });
      if (latestEvent?.status === "processed") {
        return processedPayerReturnResponse(requestUrl, latestEvent, { ok: true, duplicate: true, eventId: event.id });
      }
    } catch {
      // Keep the original failure path when convergence cannot be confirmed.
    }

    const errorCode = classifyPaymentWebhookFailure(error);
    observePaymentWebhookFailure(requestUrl, errorCode);
    alertPaymentWebhookFailure(requestUrl, { provider: payload.provider, code: errorCode, webhookEventId: event.id, isRetry: claim.isRetry });
    const message = paymentWebhookFailureMessage(errorCode);
    await releaseFailedPaymentWebhookClaim(db, event, claim.isRetry, message);
    await writeAuditLog({
      actorLabel: `webhook:${payload.provider}`,
      action: "payment_webhook_failed",
      targetType: "WebhookEvent",
      targetId: event.id,
      before: auditSnapshot(payload),
      after: auditSnapshot({ errorCode }),
    });
    return webhookResponse(requestUrl, 500, { error: "Payment webhook processing failed", code: errorCode, eventId: event.id });
  }
}
