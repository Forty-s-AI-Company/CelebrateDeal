/**
 * A12-05: how the viewer page reads one `/api/live-admission` answer
 * (review A12-02 M-2). A renewal that fails for a passing reason (network
 * error, 429, 5xx, or a body marked `retryable: true`) must not tear down the
 * player while the admission the server last granted is still valid; only a
 * refusal (`retryable: false`, or any other 4xx such as 404 or 403) stops
 * playback at once.
 */

/** Margin kept before the server-given expiry, for request latency and timer drift. */
export const LIVE_ADMISSION_EXPIRY_MARGIN_MS = 10_000;
/** A hung admission request is aborted after this long and counted as a transient failure. */
export const LIVE_ADMISSION_REQUEST_TIMEOUT_MS = 15_000;
/** Regular renewal cadence; the server session lasts 90 s. */
export const LIVE_ADMISSION_RENEWAL_INTERVAL_MS = 30_000;
/** Backoff after consecutive transient failures; the last step repeats. */
export const LIVE_ADMISSION_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000] as const;
/** The server never makes the page wait longer than one regular renewal interval. */
const MAX_RETRY_DELAY_MS = LIVE_ADMISSION_RENEWAL_INTERVAL_MS;
/** Upper bound accepted from the server for the admission lifetime (the pass lives at most 2 minutes). */
const MAX_VALID_FOR_MS = 120_000;

export type LiveAdmissionOutcome =
  /** `validForMs`: how long the server said this admission lasts, or null when it did not say. */
  | { kind: "admitted"; validForMs: number | null }
  /** The server refused: stop playback. */
  | { kind: "refused" }
  /** A passing failure: keep a still-valid admission and retry; `retryAfterMs` from the server, if any. */
  | { kind: "transient"; retryAfterMs: number | null };

type AdmissionResponseLike = {
  ok: boolean;
  status?: number;
  headers?: { get(name: string): string | null } | null;
  json?: () => Promise<unknown>;
};

async function readBody(response: AdmissionResponseLike) {
  if (typeof response.json !== "function") return null;
  try {
    const body = await response.json();
    return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function retryAfterMs(response: AdmissionResponseLike) {
  const header = typeof response.headers?.get === "function" ? response.headers.get("Retry-After") : null;
  if (header === null || !/^\d{1,6}$/u.test(header.trim())) return null;
  return Math.min(MAX_RETRY_DELAY_MS, Number(header.trim()) * 1_000);
}

function validForMs(body: Record<string, unknown> | null) {
  const value = body?.expiresInMs;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(value, MAX_VALID_FOR_MS) : null;
}

/** Without an explicit `retryable`, only 429 and 5xx count as passing; every other failure is a refusal. */
function isTransientStatus(status: number | undefined) {
  return status === 429 || (typeof status === "number" && status >= 500 && status <= 599);
}

export async function readLiveAdmissionOutcome(response: AdmissionResponseLike): Promise<LiveAdmissionOutcome> {
  const body = await readBody(response);
  if (response.ok) return { kind: "admitted", validForMs: validForMs(body) };
  const transient = typeof body?.retryable === "boolean" ? body.retryable : isTransientStatus(response.status);
  return transient ? { kind: "transient", retryAfterMs: retryAfterMs(response) } : { kind: "refused" };
}

/**
 * The client-clock time until which an admission granted for a request sent
 * at `sentAt` is still valid. Counted from when the request was sent (the
 * server's clock started later), minus a safety margin; 0 when the server
 * gave no lifetime, so a failure then stops playback as before.
 */
export function liveAdmissionValidUntil(sentAt: number, outcome: { validForMs: number | null }) {
  if (outcome.validForMs === null) return 0;
  return Math.max(0, sentAt + outcome.validForMs - LIVE_ADMISSION_EXPIRY_MARGIN_MS);
}

/**
 * Delay before retrying after `consecutiveFailures` (1 = the first) transient
 * failures: the backoff step or the server's Retry-After, whichever is longer,
 * at most one renewal interval, spread by +/-20 % so a room of viewers that
 * failed together does not retry together.
 */
export function liveAdmissionRetryDelay(consecutiveFailures: number, retryAfter: number | null, random: () => number = Math.random) {
  const index = Math.max(0, Math.min(LIVE_ADMISSION_RETRY_DELAYS_MS.length - 1, Math.trunc(consecutiveFailures) - 1));
  const step = LIVE_ADMISSION_RETRY_DELAYS_MS[index] ?? LIVE_ADMISSION_RETRY_DELAYS_MS[0];
  const base = Math.min(MAX_RETRY_DELAY_MS, Math.max(step, retryAfter ?? 0));
  const jitter = 0.8 + (Math.min(1, Math.max(0, random())) * 0.4);
  return Math.round(Math.min(MAX_RETRY_DELAY_MS, base * jitter));
}
