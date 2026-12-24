import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { automationCustomerKeyHash } from "@/lib/customer-key-hash";
import { captureThrottledOperationalError } from "@/lib/operational-error-throttle";
import { claimIdempotentSlot } from "@/lib/rate-limit";
import { REGISTRATION_VERIFICATION_REQUIRED_ERROR } from "@/lib/registration-submission-client";
import { getTrustedClientIp, rateLimitIpBucket } from "@/lib/request-client-ip";
import { getTurnstileConfig, TURNSTILE_ACTIONS, TURNSTILE_CONFIG_PROBLEMS, verifyTurnstileToken, type TurnstileVerification } from "@/lib/turnstile";

/**
 * A20-01: a public registration without a valid Turnstile token is not
 * refused (a broken widget must not cost a merchant real registrants); it
 * uses this stricter quota, per source and form, on top of the ordinary limit
 * of 10 requests a minute per source (all forms together).
 *
 * 5 distinct registrations per 10 minutes is the amount already accepted for
 * one source and one fixed session (FIXED_SESSION_REGISTRATIONS_PER_IP): room
 * for a household or a few people behind one office address, and one
 * twentieth of the 100 requests the ordinary limit allows in that time.
 */
export const UNVERIFIED_REGISTRATIONS_PER_SOURCE = 5;
export const REGISTRATION_HUMAN_CHECK_WINDOW_MS = 10 * 60_000;
/** Everything the ordinary limit (10 a minute) can let through in one window. */
const VERIFIED_REGISTRATIONS_REMEMBERED = 100;
/** One alert per config problem per instance in this window, as for the rate limit provider. */
export const REGISTRATION_CONFIG_ALERT_INTERVAL_MS = 5 * 60_000;

type HumanCheckInput = {
  request: Request;
  /** Both from the server's form record, never from the request. */
  vendorId: string;
  formId: string;
  liveId: string | null;
  email: string;
  token: unknown;
};

/** Which registration this is, without the address itself (sent to Upstash). */
function registrationMember({ vendorId, liveId, email }: HumanCheckInput) {
  return createHash("sha256").update(JSON.stringify([liveId, automationCustomerKeyHash(vendorId, email)])).digest("base64url");
}

/** Ids and outcome only: never the token, the client address or the registrant. */
function logUnverified(input: HumanCheckInput, reason: string, admitted: boolean) {
  try {
    console.info(JSON.stringify({ event: "registration_human_check_v1", vendorId: input.vendorId, formId: input.formId, reason, admitted, at: new Date().toISOString() }));
  } catch {
    // Observability must not change the response.
  }
}

/**
 * With a wrong secret or hostname every registration quietly uses the strict
 * quota, so someone has to hear about it. Fixed values only: nothing from the
 * request, and not the hostname either.
 */
function alertConfigProblem({ detail }: Extract<TurnstileVerification, { ok: false }>) {
  const problem = TURNSTILE_CONFIG_PROBLEMS.find((known) => known === detail);
  if (!problem) return;
  captureThrottledOperationalError(
    `registration_human_check:${problem}`,
    new Error("Turnstile is misconfigured for public registrations."),
    { source: "registration_human_check", provider: "cloudflare_turnstile", operation: "public_registration", status: problem },
    { intervalMs: REGISTRATION_CONFIG_ALERT_INTERVAL_MS, capture: { fingerprint: ["registration-turnstile-misconfigured"], level: "error" } },
  );
}

/**
 * Null to carry on, or the response to send instead. Does nothing at all
 * while Turnstile is not configured.
 *
 * A repeated submission of the same registration from the same source is
 * admitted without another slot, whether its first attempt was verified (its
 * token is spent and Cloudflare now refuses it) or not. That rests only on
 * what this source sent before, never on whether the address is registered,
 * so the answer cannot be used to look addresses up.
 */
export async function checkRegistrationHuman(input: HumanCheckInput): Promise<NextResponse | null> {
  if (getTurnstileConfig().status === "disabled") return null;
  const ip = getTrustedClientIp(input.request);
  const source = `${input.formId}:${ip === null ? "unknown" : rateLimitIpBucket(ip)}`;
  const member = registrationMember(input);

  const verification = await verifyTurnstileToken({ token: input.token, action: TURNSTILE_ACTIONS.publicRegistration, remoteIp: ip });
  if (verification.ok) {
    await claimIdempotentSlot(`form-submissions-verified:${source}`, member, VERIFIED_REGISTRATIONS_REMEMBERED, REGISTRATION_HUMAN_CHECK_WINDOW_MS);
    return null;
  }
  alertConfigProblem(verification);
  const verifiedBefore = await claimIdempotentSlot(`form-submissions-verified:${source}`, member, 0, REGISTRATION_HUMAN_CHECK_WINDOW_MS);
  if (verifiedBefore.status === "admitted") return null;

  const slot = await claimIdempotentSlot(`form-submissions-unverified:${source}`, member, UNVERIFIED_REGISTRATIONS_PER_SOURCE, REGISTRATION_HUMAN_CHECK_WINDOW_MS);
  logUnverified(input, verification.detail ?? verification.reason, slot.status === "admitted");
  if (slot.status === "admitted") return null;
  if (slot.status === "unavailable") {
    return NextResponse.json({ error: "Rate limit provider unavailable" }, { status: 503, headers: { "Retry-After": "30" } });
  }
  return NextResponse.json(
    { error: REGISTRATION_VERIFICATION_REQUIRED_ERROR },
    { status: 429, headers: { "Retry-After": String(Math.max(1, Math.ceil(slot.retryAfterSeconds))) } },
  );
}
