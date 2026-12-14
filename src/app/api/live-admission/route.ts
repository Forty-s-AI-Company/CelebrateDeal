import { NextResponse } from "next/server";
import { z } from "zod";
import { readJsonBody, requireSameOriginRequest } from "@/lib/api-security";
import { admitLiveViewer, LIVE_VIEWER_SESSION_TTL_MS, LiveQuotaAdmissionError, liveViewerCookieOptions, liveViewerSessionCookieName, liveViewerTokenFromRequest, releaseLiveViewer } from "@/lib/live-quota-admission";
import { getDb } from "@/lib/db";
import { evergreenSessionTokenFromRequest } from "@/lib/evergreen-viewer-session";
import { registrationSessionTokenFromRequest, sessionHintTokenFromRequest } from "@/lib/live-fixed-sessions-store";
import { recordAttendanceForAdmission } from "@/lib/live-registration-attendance";
import { createLiveViewerPass, liveViewerPassCookieName, liveViewerPassCookieOptions, liveViewerPassRenewal } from "@/lib/live-viewer-pass";
import { captureThrottledOperationalError } from "@/lib/operational-error-throttle";
import { retryableBusyResponse } from "@/lib/retryable-busy-response";
import { checkRateLimit, checkRateLimits } from "@/lib/rate-limit";
import { isTransientDbBusy } from "@/lib/serializable-retry";
import { StreamQuotaExceededError } from "@/lib/stream-quota";

const LiveAdmissionPayload = z.object({
  vendorId: z.string().min(1).max(128),
  liveId: z.string().min(1).max(128),
}).strict();

type LiveAdmissionPayload = z.infer<typeof LiveAdmissionPayload>;

/** First entries (no verified viewer pass) per source IP each minute; unchanged by A12-05. */
const FIRST_ENTRY_IP_LIMIT = 120;
/**
 * A12-05: renewals per viewer session each minute. A viewer renews every
 * 30 s (2 a minute); the rest is room for the client's backoff retries after
 * a transient failure and for reloads that keep the same cookies.
 */
const RENEWAL_SESSION_LIMIT = 12;
/**
 * A12-05 (review m-4): renewals per source IP and Live each minute, about 200
 * viewers of one Live behind one NAT (2 renewals a minute each, plus room for
 * retries). Starting values: tune both IP limits after the staging load test.
 */
const RENEWAL_IP_LIVE_LIMIT = 480;
/**
 * A12-05 (review m-4): renewals per source IP each minute across all Lives.
 * Every renewal is still one database transaction, so this caps how far one
 * address can multiply the first-entry allowance (120) with many sessions;
 * each of those sessions had to pass the first-entry limit and a viewer cap.
 */
const RENEWAL_IP_LIMIT = 600;
const RATE_LIMIT_WINDOW_MS = 60_000;
/** Retry-After (seconds) for a transaction that stayed busy after every retry. */
const ADMISSION_BUSY_RETRY_AFTER_SECONDS = 2;
/** Retry-After (seconds) for an unexpected server error. */
const UNEXPECTED_ERROR_RETRY_AFTER_SECONDS = 5;
const UNAVAILABLE = "Playback temporarily unavailable";

/**
 * A12-05: `retryable` tells the viewer page whether to keep playing on the
 * admission it already holds and retry (true), or to stop playback (false).
 * The body never says why admission was refused (viewer cap, credits,
 * payment method, entitlement): those stay one generic answer.
 */
function terminal(status: number, error: string) {
  return NextResponse.json({ error, retryable: false }, { status });
}

function retryable(status: number, error: string, retryAfterSeconds: number) {
  return retryableBusyResponse(status, { error }, retryAfterSeconds);
}

/**
 * A limiter refusal (429, or 503 while the limiter provider is unavailable)
 * is transient: it keeps the viewer's cookies and passes on Retry-After.
 */
function rateLimited(limited: Response) {
  const retryAfter = Number(limited.headers.get("Retry-After"));
  return retryable(
    limited.status,
    limited.status === 429 ? "Too many requests" : UNAVAILABLE,
    Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : RATE_LIMIT_WINDOW_MS / 1_000,
  );
}

/** Refusals end the admission (and clear the read pass); a busy transaction or an unexpected error does not. */
function errorResponse(error: unknown) {
  if (error instanceof LiveQuotaAdmissionError) {
    if (error.code === "live_not_found") return { response: terminal(404, "Playback source not found"), clearPass: true };
    if (error.code === "admission_busy") {
      return { response: retryable(503, UNAVAILABLE, ADMISSION_BUSY_RETRY_AFTER_SECONDS), clearPass: false };
    }
    return { response: terminal(429, UNAVAILABLE), clearPass: true };
  }
  // The vendor's included stream minutes are used up: a refusal like the others (was a 500).
  if (error instanceof StreamQuotaExceededError) return { response: terminal(429, UNAVAILABLE), clearPass: true };
  // A13-09: a busy connection pool (Prisma P2028 / P2024: the transaction
  // could not start in time) is load, not a bug. Answer like a busy
  // Serializable transaction (503, retryable, pass kept) and report it under
  // its own key, throttled, so it never mixes with real unexpected errors.
  if (isTransientDbBusy(error)) {
    captureThrottledOperationalError("live_admission_pool_busy", error, { source: "live_admission", operation: "admit", status: "busy" });
    return { response: retryable(503, UNAVAILABLE, ADMISSION_BUSY_RETRY_AFTER_SECONDS), clearPass: false };
  }
  // A database outage or another unexpected error is not a refusal. The pass
  // already issued still expires with its session (at most 90 s), so keeping
  // it never extends access; clearing it would stop chat for every viewer at once.
  // A12-05 review m-3: the viewer page rides these out for up to a minute, so
  // they are reported (error class and Prisma code only, never cookies or ids).
  // A13-04: at most once per 10 s per error class per instance, so an outage
  // does not send one event per viewer retry (the count held back rides along).
  captureThrottledOperationalError("live_admission", error, { source: "live_admission", operation: "admit", status: "failed" });
  return {
    response: retryable(500, "Unable to admit playback", UNEXPECTED_ERROR_RETRY_AFTER_SECONDS),
    clearPass: false,
  };
}

/** A refused or failed admission also ends read-poll access (R461-05). */
function withoutViewerPass(request: Request, response: NextResponse, liveId: string) {
  response.cookies.set(liveViewerPassCookieName(liveId), "", liveViewerPassCookieOptions(request, 0));
  return response;
}

async function readPayload(request: Request) {
  const parsed = LiveAdmissionPayload.safeParse(await readJsonBody(request));
  return parsed.success ? parsed.data : null;
}

/** A new viewer (no verified pass): the per-IP first-entry limit. */
async function limitFirstEntry(request: Request) {
  const limited = await checkRateLimit(request, "live-admission", FIRST_ENTRY_IP_LIMIT, RATE_LIMIT_WINDOW_MS);
  return limited ? rateLimited(limited) : null;
}

/**
 * A renewal: its own viewer-session bucket first, so one session past its
 * allowance never spends its network's shared allowance (review m-2); then
 * the per-IP-and-Live and the per-IP caps. All three must pass. A14-02: one
 * Upstash round trip for the three; a bucket after the first refusal is
 * still not counted (checkRateLimits).
 */
async function limitRenewal(request: Request, liveId: string, sessionIdentity: string) {
  const limited = await checkRateLimits(request, [
    { key: "live-admission-renewal", limit: RENEWAL_SESSION_LIMIT, windowMs: RATE_LIMIT_WINDOW_MS, options: { clientIp: sessionIdentity } },
    { key: `live-admission-renewal-live:${liveId}`, limit: RENEWAL_IP_LIVE_LIMIT, windowMs: RATE_LIMIT_WINDOW_MS },
    { key: "live-admission-renewal-ip", limit: RENEWAL_IP_LIMIT, windowMs: RATE_LIMIT_WINDOW_MS },
  ]);
  return limited ? rateLimited(limited) : null;
}

function admissionInput(request: Request, payload: LiveAdmissionPayload, token: string | null) {
  return {
    ...payload,
    token,
    evergreenToken: evergreenSessionTokenFromRequest(request, payload.liveId),
    registrationToken: registrationSessionTokenFromRequest(request),
    // A2-10: a personal watch link's device follows its registration's own fixed session.
    sessionHintToken: sessionHintTokenFromRequest(request, payload.liveId),
  };
}

type AdmissionResult = Awaited<ReturnType<typeof admitLiveViewer>>;

/**
 * A12-05: a request with a verified pass renews its own session (never
 * creates one). If that session is gone or expired it continues as a first
 * entry, under the first-entry limit and the viewer cap like any new viewer.
 */
async function admit(request: Request, payload: LiveAdmissionPayload): Promise<AdmissionResult | Response> {
  const token = liveViewerTokenFromRequest(request, payload.liveId);
  const renewal = token ? liveViewerPassRenewal(request, { ...payload, admissionToken: token }) : null;
  if (renewal) {
    const limited = await limitRenewal(request, payload.liveId, renewal.rateLimitIdentity);
    if (limited) return limited;
    try {
      return await admitLiveViewer(getDb(), {
        ...admissionInput(request, payload, token),
        renewal: { viewerSessionId: renewal.viewerSessionId },
      });
    } catch (error) {
      if (!(error instanceof LiveQuotaAdmissionError && error.code === "renewal_session_missing")) throw error;
    }
  }
  const limited = await limitFirstEntry(request);
  if (limited) return limited;
  // A15-04 (NIT-B): a first entry whose client went away while it waited in
  // its Live's seat queue leaves the queue instead of taking a seat.
  return admitLiveViewer(getDb(), { ...admissionInput(request, payload, token), signal: request.signal });
}

function admittedResponse(request: Request, payload: LiveAdmissionPayload, result: AdmissionResult) {
  // A12-05: how long this admission lasts, relative so the viewer's clock does not matter.
  const response = NextResponse.json({ ok: true, expiresInMs: LIVE_VIEWER_SESSION_TTL_MS });
  // Per-Live cookies (A7-06): another Live open in this browser keeps its own
  // token. The pre-A7-06 shared cookies are no longer read (A10-03) and
  // expire on their own within two minutes.
  response.cookies.set(liveViewerSessionCookieName(payload.liveId), result.token, liveViewerCookieOptions(request));
  // Renewed with every admission: read polls verify this signature instead
  // of reading the viewer session row (F-091).
  response.cookies.set(liveViewerPassCookieName(payload.liveId), createLiveViewerPass({
    vendorId: payload.vendorId,
    liveId: payload.liveId,
    viewerSessionId: result.sessionId,
    admissionToken: result.token,
    sessionExpiresAt: result.expiresAt,
  }), liveViewerPassCookieOptions(request, Math.ceil(LIVE_VIEWER_SESSION_TTL_MS / 1_000)));
  return response;
}

export async function POST(request: Request) {
  const sameOrigin = requireSameOriginRequest(request, { requireClientHeader: true });
  if (sameOrigin) return sameOrigin;

  const payload = await readPayload(request);
  if (!payload) {
    // A malformed request still counts against the first-entry limit.
    return await limitFirstEntry(request) ?? terminal(400, "Invalid admission request");
  }

  try {
    const result = await admit(request, payload);
    if (result instanceof Response) return result;
    // Q-11: a granted admission is the proof a registrant watched (form_no_show),
    // and while the viewer's own session plays (not the replay) each renewal
    // credits the registration's server-counted watch time
    // (viewer_watch_progress). Never throws and never changes this response.
    await recordAttendanceForAdmission({
      request,
      vendorId: payload.vendorId,
      liveId: payload.liveId,
      creditWatchTime: result.runtimeState === "playing",
      // A fixed-session Live credits only the registration whose own session is the one admitted.
      playingFixedSessionId: result.fixedSessionId,
    });
    return admittedResponse(request, payload, result);
  } catch (error) {
    const { response, clearPass } = errorResponse(error);
    return clearPass ? withoutViewerPass(request, response, payload.liveId) : response;
  }
}

export async function DELETE(request: Request) {
  const sameOrigin = requireSameOriginRequest(request, { requireClientHeader: true });
  if (sameOrigin) return sameOrigin;

  const payload = await readPayload(request);
  if (!payload) return NextResponse.json({ error: "Invalid admission request" }, { status: 400 });

  await releaseLiveViewer(getDb(), {
    ...payload,
    token: liveViewerTokenFromRequest(request, payload.liveId),
  });
  return withoutViewerPass(request, NextResponse.json({ ok: true }), payload.liveId);
}
