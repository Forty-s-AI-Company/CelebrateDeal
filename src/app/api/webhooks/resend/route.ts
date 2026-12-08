import { NextResponse } from "next/server";
import { readTextBody } from "@/lib/api-security";
import { applyEmailProviderOutcome, parseResendEmailEvent } from "@/lib/email-provider-events";
import { captureOperationalError } from "@/lib/monitoring";
import { resendWebhookSecretFromEnv, verifyResendWebhookSignature } from "@/lib/resend-webhook-signature";

/**
 * WO-D4: Resend delivery reports (delivered, delayed, bounced, complained).
 *
 * - Refuses every request while `RESEND_WEBHOOK_SECRET` is missing or not a
 *   `whsec_` key (503), before reading the body.
 * - Verifies the Svix signature over the exact raw body with a five-minute
 *   timestamp window; any failure is 401 and nothing is processed.
 * - A verified event that is unreadable, of another type, or for an unknown
 *   message is acknowledged with 200 so the provider does not retry it
 *   forever; only a processing failure is 500.
 * - A9-05: an event that names no known message while a send is still waiting
 *   for its message id to be written back answers 503, so the provider
 *   redelivers it (Resend retries a non-2xx response: seconds, then minutes).
 *   That window ends with the send, so the retries stop on their own.
 *
 * Logs carry the event type and outcome only: never the body, the address,
 * the signature or the secret.
 */
const PATH = "/api/webhooks/resend";

function respond(status: number, payload: Record<string, unknown>) {
  const response = NextResponse.json(payload, { status });
  response.headers.set("cache-control", "no-store");
  return response;
}

function logEvent(fields: Record<string, string | number>) {
  try {
    console.info(JSON.stringify({ event: "resend_webhook_v1", path: PATH, ...fields }));
  } catch {
    // Observability must not change webhook responses.
  }
}

export async function POST(request: Request) {
  const secret = resendWebhookSecretFromEnv();
  if (secret.status !== "configured") {
    logEvent({ outcome: secret.status === "missing" ? "secret_missing" : "secret_invalid", status: 503 });
    return respond(503, { error: "Webhook is not configured" });
  }

  const rawBody = await readTextBody(request);
  if (rawBody === null) return respond(413, { error: "Webhook payload too large" });

  const verification = verifyResendWebhookSignature({ key: secret.key, headers: request.headers, body: rawBody });
  if (!verification.verified) {
    logEvent({ outcome: verification.reason, status: 401 });
    return respond(401, { error: "Invalid signature" });
  }

  // Review m5: a signed event this code cannot read is acknowledged (200), not
  // rejected. A 4xx would make the provider retry it for days and finally
  // disable the whole endpoint, losing every later bounce too. One log line
  // records it, with the event name only when it is a handled one.
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    logEvent({ outcome: "unreadable_event", status: 200 });
    return respond(200, { ok: true, handled: false });
  }
  const event = parseResendEmailEvent(payload);
  if (event.kind === "invalid") {
    logEvent({ outcome: "unreadable_event", ...(event.type ? { type: event.type } : {}), status: 200 });
    return respond(200, { ok: true, handled: false });
  }
  if (event.kind === "ignored") {
    return respond(200, { ok: true, handled: false });
  }

  try {
    const result = await applyEmailProviderOutcome({
      providerMessageId: event.providerMessageId,
      outcome: event.outcome,
      occurredAt: event.occurredAt,
    });
    if (result.status === "awaiting_send_record") {
      logEvent({ outcome: result.status, type: event.type, status: 503 });
      return respond(503, { error: "Delivery record is not ready, retry later" });
    }
    if (result.status === "unknown_delivery" || result.status === "ambiguous_delivery" || result.status === "not_provider_accepted") {
      logEvent({ outcome: result.status, type: event.type, status: 200 });
    }
    return respond(200, { ok: true, handled: true, result: result.status });
  } catch (error) {
    captureOperationalError(error, {
      source: "resend_webhook",
      operation: "apply_provider_event",
      status: event.outcome.status,
    }, { level: "error", fingerprint: ["resend-webhook-processing-failed", event.outcome.status] });
    return respond(500, { error: "Webhook processing failed" });
  }
}
