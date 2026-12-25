import { createHash, randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { captureOperationalError } from "./monitoring";
import { getTrustedClientIp, rateLimitIpBucket } from "./request-client-ip";

export type RateLimitProviderId = "memory" | "cloudflare_waf" | "upstash_redis";

type Bucket = {
  count: number;
  resetAt: number;
};

type ScopeStore = {
  buckets: Map<string, Bucket>;
  lastSweepAt: number;
};

/**
 * In-memory buckets (memory provider and Upstash fallback), one store per
 * scope so that filling one scope can never push out the counts of another.
 */
const scopeStores = new Map<string, ScopeStore>();

/**
 * A8-02 (R-14, SEC-04): a slow Upstash answer must not hold every request.
 * Same-region REST calls answer in tens of milliseconds; anything past this
 * is treated as an outage.
 */
export const UPSTASH_REQUEST_TIMEOUT_MS = 800;
/**
 * A timeout, or this many failures in a row, puts this instance into a
 * cooldown: it stops calling Upstash for this long and uses the fallback, so
 * an outage does not add the timeout to every request. A single other failure
 * only sends that one request to the fallback. When the cooldown ends, exactly
 * one request probes Upstash while the others stay on the fallback; a
 * successful probe returns the instance to Upstash.
 */
export const UPSTASH_FAILURE_COOLDOWN_MS = 15_000;
export const UPSTASH_FAILURES_BEFORE_COOLDOWN = 3;
/** At most one alert per status per instance in this interval; the rest are counted. */
export const RATE_LIMIT_ALERT_INTERVAL_MS = 5 * 60_000;
/**
 * Upper bound on in-memory buckets per scope and per instance. When a scope
 * is full, its expired buckets are swept (at most once per
 * MEMORY_SWEEP_INTERVAL_MS); if it is still full, a NEW key in that scope is
 * refused as over the limit. Live buckets are never dropped, so nobody can
 * reset their own or anyone else's count by flooding new keys.
 */
export const MEMORY_BUCKETS_PER_SCOPE = 5_000;
/** Scopes are fixed literals (about 70); anything past this shares the "unknown" store. */
const MAX_MEMORY_SCOPES = 200;
const MEMORY_SWEEP_INTERVAL_MS = 1_000;
/** Longer bucket keys are stored (and sent to Upstash) as a SHA-256, so one bucket cannot hold a large string. */
const MAX_BUCKET_KEY_LENGTH = 200;
/** Scope names are fixed literals; anything else is reported and stored as "unknown". */
const SCOPE_PATTERN = /^[a-z0-9-]{1,64}$/;
export const UNKNOWN_RATE_LIMIT_SCOPE = "unknown";

/**
 * Scopes (the key up to its first ":") that answer 503 instead of using the
 * per-instance memory fallback while Upstash is unavailable. They are rare
 * operations whose limit guards reset mail, password reset tokens, MFA
 * recovery codes or payout-account changes; refusing them for a few minutes
 * is cheaper than a per-instance limit that multiplies with the number of
 * instances.
 */
export const FAIL_CLOSED_RATE_LIMIT_SCOPES: ReadonlySet<string> = new Set([
  "password-reset-request",
  "password-reset-confirm",
  "password-reset-smoke",
  "payout-account-step-up",
  "mfa-recovery-regeneration",
]);

/**
 * Scopes that keep working on the per-instance memory fallback while Upstash
 * is unavailable (R-14): login, MFA verification, checkout, registration,
 * live viewing and chat. Every scope a caller uses must be in exactly one of
 * the two lists (src/lib/rate-limit.test.ts enforces it); a scope in neither
 * list fails closed. Those without a second, PostgreSQL account-level limit
 * (public form submissions, consultation booking, checkout, the registration
 * retry draft) are listed in docs/production-rate-limit-runbook.md §7.
 */
export const FALLBACK_RATE_LIMIT_SCOPES: ReadonlySet<string> = new Set([
  // Sign-in and account
  "login-source",
  "login-source-email",
  "mfa-verification",
  "line-login-start",
  "line-login-callback",
  "account-email-change-source",
  "account-email-change-confirm",
  "account-email-change-revert",
  "merchant-email-verification-resend-source",
  "merchant-email-verification-confirm",
  "registration-source",
  "student-portal-magic-link",
  "vendor-member-invitation",
  "vendor-member-invitation-accept",
  "personal-data-export",
  // A15-03: the per-vendor limit of export streams running at once
  // (acquireConcurrencyLease). During an outage each instance counts its own
  // streams; the per-account download limit still applies in PostgreSQL.
  "personal-data-export-stream",
  // Checkout and buyers
  "checkout",
  "checkout-admission",
  "checkout-discount-code",
  "checkout-recovery",
  "post-purchase-upsell",
  "automation-voucher-redeem",
  "buyer-support-global",
  "buyer-support-grant",
  "consultation-booking",
  "consultation-booking-source",
  // Registration forms
  "form-submissions",
  "form-submissions-session",
  // A20-01: registrations without a valid Turnstile token, and the record of
  // the ones that had one (claimIdempotentSlot).
  "form-submissions-unverified",
  "form-submissions-verified",
  "form-submission-verification",
  "registration-retry-draft",
  // Live viewing and chat
  "live-admission",
  "live-admission-renewal",
  "live-admission-renewal-ip",
  "live-admission-renewal-live",
  "live-sessions",
  "live-session-switch",
  "live-evergreen-session",
  "live-playback-source",
  "live-waiting-source",
  "live-watch-link",
  "live-media",
  "live-presenter",
  "live-interactions",
  "interaction-cards",
  "live-danmaku",
  "scripted-roles",
  "live-purchase-broadcasts",
  "live-product-push-read",
  "live-product-push-read-ip",
  "live-product-push-host",
  "live-product-push-host-user",
  "live-product-destination",
  "live-updates-read",
  "live-updates-read-ip",
  "live-chat-read",
  "live-chat-read-ip",
  "live-chat-write",
  "live-chat-write-ip",
  "live-chat-moderation",
  "private-live-chat-read",
  "private-live-chat-write",
  "private-instructor-chat",
  "live-viewer-profile-read-ip",
  "live-viewer-profile-write",
  "live-viewer-profile-write-ip",
  "live-viewer-profile-create",
  "stream-usage",
  // Tracking and reports
  "analytics",
  "affiliate-clicks",
  "affiliate-attribution-direct-entry",
  "csp-report",
]);

/**
 * One fixed window per key: INCR, PEXPIRE on the first hit, PTTL. KEYS are
 * counted in order; ARGV holds a (limit, windowMs) pair per key. A14-02: a
 * key over its limit stops the script, so the keys after it are not counted
 * (the same as calling checkRateLimit for each key in turn and stopping at
 * the first refusal). The last key is never compared here, so a single key
 * behaves exactly like the pre-A14-02 one-key script. Returns
 * { count, ttl } pairs for the keys it counted, in order.
 */
const UPSTASH_RATE_LIMIT_SCRIPT = `
local results = {}
for index, key in ipairs(KEYS) do
  local current = redis.call("INCR", key)
  if current == 1 then
    redis.call("PEXPIRE", key, ARGV[index * 2])
  end
  results[#results + 1] = current
  results[#results + 1] = redis.call("PTTL", key)
  if index < #KEYS and current > tonumber(ARGV[index * 2 - 1]) then
    break
  end
end
return results
`;

type RateLimitDecision = {
  allowed: boolean;
  retryAfterSeconds?: number;
  /** The scope's memory store was full and this was a new key. */
  scopeFull?: boolean;
};

const UNAVAILABLE = "unavailable" as const;

type UpstashConfig = { restUrl: string; token: string };

/**
 * Upstash answered but refused the command (HTTP 200 with an `error`, for
 * example an exhausted quota or a size limit). That request goes to the
 * fallback; it does not count towards the cooldown. The message is fixed so
 * the provider's own text never reaches a log.
 */
class UpstashRejectedError extends Error {
  constructor() {
    super("provider_rejected: Upstash refused the rate limit command");
    this.name = "UpstashRejectedError";
  }
}

type ProviderProblem = "memory_fallback" | "fail_closed" | "misconfigured" | "memory_scope_full" | "lease_release_failed";
type AlertState = { lastAt: number; suppressed: number };

let cooldownUntil = 0;
let consecutiveFailures = 0;
let probeInFlight = false;
let lastUpstashError: unknown = null;
/** When this instance started answering from memory because Upstash failed; null while Upstash answers. */
let memoryFallbackSince: number | null = null;
const alertStates = new Map<ProviderProblem, AlertState>();

export type RateLimitOptions = {
  /**
   * The bucket identity the caller already resolved: a trusted client IP from
   * getTrustedClientIp, a verified token-derived label, a fixed label for an
   * authenticated caller, or null (one shared "unknown" bucket). Required
   * when options are passed; omit the whole options object to resolve the
   * trusted client IP from `request`. Never pass a raw request header here.
   */
  clientIp: string | null;
};

/** One limit of a checkRateLimits batch: the arguments of one checkRateLimit call. */
export type RateLimitCheck = {
  key: string;
  limit: number;
  windowMs: number;
  options?: RateLimitOptions;
};

/** A checkRateLimits batch: at least one check, counted in this order. */
export type RateLimitChecks = readonly [RateLimitCheck, ...RateLimitCheck[]];

/** A check with its bucket identity already resolved. */
type ResolvedCheck = {
  identity: string;
  key: string;
  limit: number;
  windowMs: number;
};

/**
 * A4-03: the bucket suffix never comes from a header the client can set
 * (cf-connecting-ip, true-client-ip, ...). See getTrustedClientIp. IPv6
 * addresses count per /64 (rateLimitIpBucket).
 */
function bucketIdentity(request: Request, options: RateLimitOptions | undefined) {
  const identity = options ? options.clientIp : getTrustedClientIp(request);
  return identity === null ? "unknown" : rateLimitIpBucket(identity);
}

/**
 * The part of a limiter key before its first ":" (never the account, e-mail
 * or id after it). A prefix that is not a plain lowercase slug is reported as
 * "unknown", so a key built without a fixed prefix cannot leak into a log.
 */
export function rateLimitScope(key: string) {
  const separator = key.indexOf(":");
  const prefix = separator === -1 ? key : key.slice(0, separator);
  return SCOPE_PATTERN.test(prefix) ? prefix : UNKNOWN_RATE_LIMIT_SCOPE;
}

/** True when `scope` answers 503 rather than using the memory fallback during an Upstash outage. */
export function isFailClosedRateLimitScope(scope: string) {
  return FAIL_CLOSED_RATE_LIMIT_SCOPES.has(scope) || !FALLBACK_RATE_LIMIT_SCOPES.has(scope);
}

function boundedBucketKey(scope: string, bucketKey: string) {
  return bucketKey.length <= MAX_BUCKET_KEY_LENGTH
    ? bucketKey
    : `${scope}:sha256:${createHash("sha256").update(bucketKey).digest("hex")}`;
}

export type RateLimitKeyEnvironment = "production" | "preview" | "development";

/**
 * The environment segment of every Upstash key. Staging (VERCEL_ENV=preview)
 * and Production share one Upstash database, so without it a staging test
 * would spend Production's counts and hold its lease slots. Vercel sets
 * VERCEL_ENV itself; anything else, or nothing, is "development". Only the
 * key names are separate: the database's command quota is still shared.
 */
export function rateLimitKeyEnvironment(): RateLimitKeyEnvironment {
  const value = process.env.VERCEL_ENV;
  return value === "production" || value === "preview" ? value : "development";
}

/**
 * The full Redis key of a bounded bucket or lease key. Only Upstash sees it:
 * rateLimitScope, the memory stores and the alerts use the key without this
 * prefix, so the environment is never taken for a scope.
 */
function upstashKey(kind: "rl" | "lease" | "slot", storeKey: string) {
  return `celebratedeal:${rateLimitKeyEnvironment()}:${kind}:${storeKey}`;
}

function scopeStore(scope: string) {
  const existing = scopeStores.get(scope);
  if (existing) return existing;
  if (scopeStores.size >= MAX_MEMORY_SCOPES && scope !== UNKNOWN_RATE_LIMIT_SCOPE) {
    return scopeStore(UNKNOWN_RATE_LIMIT_SCOPE);
  }
  const created: ScopeStore = { buckets: new Map(), lastSweepAt: Number.NEGATIVE_INFINITY };
  scopeStores.set(scope, created);
  return created;
}

/** Room for one more bucket in this scope: sweeps expired buckets, never live ones. */
function hasRoom(store: ScopeStore, now: number) {
  if (store.buckets.size < MEMORY_BUCKETS_PER_SCOPE) return true;
  if (now - store.lastSweepAt < MEMORY_SWEEP_INTERVAL_MS) return false;
  store.lastSweepAt = now;
  for (const [key, bucket] of store.buckets) {
    if (bucket.resetAt <= now) store.buckets.delete(key);
  }
  return store.buckets.size < MEMORY_BUCKETS_PER_SCOPE;
}

function memoryDecision(identity: string, key: string, limit: number, windowMs: number): RateLimitDecision {
  const now = Date.now();
  const scope = rateLimitScope(key);
  const store = scopeStore(scope);
  const bucketKey = boundedBucketKey(scope, `${key}:${identity}`);
  let bucket = store.buckets.get(bucketKey);
  if (bucket && bucket.resetAt <= now) {
    bucket.count = 0;
    bucket.resetAt = now + windowMs;
  } else if (!bucket) {
    if (!hasRoom(store, now)) {
      // Refuse a new key rather than drop a live count (A8-02 MAJOR-1).
      return { allowed: false, retryAfterSeconds: windowMs / 1000, scopeFull: true };
    }
    bucket = { count: 0, resetAt: now + windowMs };
    store.buckets.set(bucketKey, bucket);
  }

  bucket.count += 1;

  if (bucket.count <= limit) {
    return { allowed: true };
  }

  return {
    allowed: false,
    retryAfterSeconds: (bucket.resetAt - now) / 1000,
  };
}

export function getRateLimitProviderId(): RateLimitProviderId {
  const value = process.env.RATE_LIMIT_PROVIDER;
  if (value === "cloudflare_waf" || value === "upstash_redis") return value;
  return "memory";
}

export function getRateLimitProviderStatus() {
  const provider = getRateLimitProviderId();
  const upstashConfigured = Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
  return {
    provider,
    durable: provider !== "memory",
    externalRequired: provider !== "memory",
    // Cloudflare enforcement lives in front of the application and has no
    // in-process credential to probe. Selecting the provider is the local
    // configuration signal; external WAF evidence remains a release concern.
    configured: provider === "upstash_redis" ? upstashConfigured : true,
  };
}

/**
 * Whether this instance is answering from its per-instance memory because
 * Upstash failed, and since when (ISO time). Status only: no URL, key or
 * provider error text. Per instance: another instance may still use Upstash.
 */
export function getRateLimitMemoryFallbackStatus(): { active: boolean; since: string | null } {
  if (memoryFallbackSince === null) return { active: false, since: null };
  return { active: true, since: new Date(memoryFallbackSince).toISOString() };
}

function tooManyRequests(retryAfterSeconds: number) {
  return NextResponse.json(
    { error: "Too many requests" },
    {
      status: 429,
      headers: {
        "Retry-After": String(Math.max(1, Math.ceil(retryAfterSeconds))),
      },
    },
  );
}

function serviceUnavailable() {
  return NextResponse.json(
    { error: "Rate limit provider unavailable" },
    {
      status: 503,
      headers: {
        "Retry-After": "30",
      },
    },
  );
}

/**
 * Structured alert through the shared operational error path (Sentry when a
 * DSN is set, otherwise one console line). Only the scope, the outcome and a
 * fixed error category leave the process: never the key suffix (account id,
 * e-mail), the client address or the provider's message. At most one alert
 * per status per instance per RATE_LIMIT_ALERT_INTERVAL_MS; the next one of
 * that status carries how many were held back.
 */
function reportProviderProblem(error: unknown, status: ProviderProblem, scope: string) {
  const now = Date.now();
  const state = alertStates.get(status) ?? { lastAt: Number.NEGATIVE_INFINITY, suppressed: 0 };
  alertStates.set(status, state);
  if (now - state.lastAt < RATE_LIMIT_ALERT_INTERVAL_MS) {
    state.suppressed += 1;
    return;
  }
  const suppressedEvents = state.suppressed;
  state.lastAt = now;
  state.suppressed = 0;
  captureOperationalError(
    error,
    {
      source: "rate_limit",
      provider: "upstash_redis",
      status,
      operation: rateLimitScope(scope),
      suppressedEvents,
    },
    { fingerprint: ["rate-limit-provider-unavailable"], level: "error" },
  );
}

function readUpstashConfig(): UpstashConfig | null {
  const restUrl = process.env.UPSTASH_REDIS_REST_URL?.replace(/\/$/, "");
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  return restUrl && token ? { restUrl, token } : null;
}

function unexpectedUpstashPayload() {
  return new Error("Upstash Redis returned an unexpected rate limit payload.");
}

/** One Upstash REST command, bounded by UPSTASH_REQUEST_TIMEOUT_MS; answers its `result`. */
async function postUpstash(config: UpstashConfig, command: readonly (string | number)[]): Promise<unknown> {
  const response = await fetch(config.restUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(command),
    cache: "no-store",
    signal: AbortSignal.timeout(UPSTASH_REQUEST_TIMEOUT_MS),
  });
  const json = await response.json() as { result?: unknown; error?: string };
  if (response.ok && json.error) {
    throw new UpstashRejectedError();
  }
  if (!response.ok || json.error) {
    throw new Error(`Upstash Redis returned HTTP ${response.status}`);
  }
  return json.result;
}

/**
 * Every check in one EVAL (one round trip, A14-02). Returns a decision for
 * each key the script counted, in order: all of them, or the ones up to and
 * including the first refusal.
 */
async function upstashDecisions(config: UpstashConfig, checks: readonly ResolvedCheck[]): Promise<RateLimitDecision[]> {
  const bucketKeys = checks.map(({ identity, key }) => upstashKey("rl", boundedBucketKey(rateLimitScope(key), `${key}:${identity}`)));
  const limitsAndWindows = checks.flatMap(({ limit, windowMs }) => [String(limit), String(windowMs)]);
  const result = await postUpstash(config, ["EVAL", UPSTASH_RATE_LIMIT_SCRIPT, checks.length, ...bucketKeys, ...limitsAndWindows]);
  if (!Array.isArray(result) || result.length === 0 || result.length % 2 !== 0 || result.length > checks.length * 2) {
    throw unexpectedUpstashPayload();
  }

  const decisions: RateLimitDecision[] = [];
  for (let index = 0; index < result.length / 2; index += 1) {
    const count: unknown = result[index * 2];
    const ttlMs: unknown = result[index * 2 + 1];
    // A14-02 review M-2: INCR answers an integer of at least 1 and PTTL an
    // integer. Anything else (null, false, "", [], 0, a fraction, a string)
    // would read as a count of 0 and allow the request, so it is not trusted.
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1
      || typeof ttlMs !== "number" || !Number.isInteger(ttlMs)) {
      throw unexpectedUpstashPayload();
    }
    decisions.push({
      allowed: count <= checks[index]!.limit,
      retryAfterSeconds: Math.max(1, ttlMs / 1000),
    });
  }
  // The script stops early only at a refusal. Stopping on an allowed count
  // would leave the later keys uncounted, so that answer is not trusted.
  if (decisions.length < checks.length && decisions[decisions.length - 1]!.allowed) {
    throw unexpectedUpstashPayload();
  }
  return decisions;
}

function isTimeout(error: unknown) {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

function startCooldown() {
  cooldownUntil = Date.now() + UPSTASH_FAILURE_COOLDOWN_MS;
  consecutiveFailures = 0;
}

type Attempt = "call" | "probe" | "skip";

function nextAttempt(): Attempt {
  if (cooldownUntil === 0) return "call";
  if (Date.now() >= cooldownUntil && !probeInFlight) return "probe";
  return "skip";
}

function recordUpstashFailure(error: unknown, attempt: Attempt) {
  lastUpstashError = error;
  if (attempt === "probe") {
    startCooldown();
    return;
  }
  // A refusal is about this command, not reachability; a failure that lands
  // after the cooldown started does not extend it.
  if (error instanceof UpstashRejectedError || cooldownUntil !== 0) return;
  consecutiveFailures += 1;
  if (isTimeout(error) || consecutiveFailures >= UPSTASH_FAILURES_BEFORE_COOLDOWN) startCooldown();
}

function recordUpstashSuccess(attempt: Attempt) {
  // Only the probe ends a cooldown; an older request that succeeds late does not.
  if (attempt === "probe") cooldownUntil = 0;
  if (cooldownUntil === 0) {
    consecutiveFailures = 0;
    memoryFallbackSince = null;
  }
}

/**
 * Calls Upstash once for the whole batch unless this instance is cooling
 * down; null when the fallback must decide. One batch is one Upstash call:
 * it counts once towards UPSTASH_FAILURES_BEFORE_COOLDOWN, and one probe
 * covers all of its keys.
 */
async function tryUpstash<T>(config: UpstashConfig, call: (config: UpstashConfig) => Promise<T>): Promise<T | null> {
  const attempt = nextAttempt();
  if (attempt === "skip") return null;
  if (attempt === "probe") probeInFlight = true;
  try {
    const value = await call(config);
    recordUpstashSuccess(attempt);
    return value;
  } catch (error) {
    recordUpstashFailure(error, attempt);
    return null;
  } finally {
    if (attempt === "probe") probeInFlight = false;
  }
}

/** The memory fallback for one check while Upstash is unavailable. */
function fallbackDecision(check: ResolvedCheck): RateLimitDecision | typeof UNAVAILABLE {
  const scope = rateLimitScope(check.key);
  if (isFailClosedRateLimitScope(scope)) {
    reportProviderProblem(lastUpstashError, "fail_closed", scope);
    return UNAVAILABLE;
  }
  memoryFallbackSince ??= Date.now();
  reportProviderProblem(lastUpstashError, "memory_fallback", scope);
  const fallback = memoryDecision(check.identity, check.key, check.limit, check.windowMs);
  if (fallback.scopeFull) reportProviderProblem(lastUpstashError, "memory_scope_full", scope);
  return fallback;
}

/**
 * Upstash first. When it fails, times out or refuses the command (or this
 * instance is cooling down after an outage), the same keys and limits are
 * counted in this instance's memory, in order, except for fail-closed
 * scopes, which answer 503. Missing Upstash credentials are a configuration
 * error, not an outage: they stay 503 for every scope (production preflight
 * already fails that configuration).
 *
 * Returns the decisions in order, up to and including the first refusal (or
 * UNAVAILABLE); the checks after it are not counted.
 */
async function upstashWithFallback(
  checks: readonly ResolvedCheck[],
): Promise<Array<RateLimitDecision | typeof UNAVAILABLE>> {
  const config = readUpstashConfig();
  if (!config) {
    reportProviderProblem(new Error("Upstash Redis REST env is not configured."), "misconfigured", rateLimitScope(checks[0]!.key));
    return [UNAVAILABLE];
  }

  const decisions = await tryUpstash(config, (upstash) => upstashDecisions(upstash, checks));
  if (decisions) return decisions;

  const fallbacks: Array<RateLimitDecision | typeof UNAVAILABLE> = [];
  for (const check of checks) {
    const decision = fallbackDecision(check);
    fallbacks.push(decision);
    if (decision === UNAVAILABLE || !decision.allowed) break;
  }
  return fallbacks;
}

function memoryDecisions(checks: readonly ResolvedCheck[]) {
  const decisions: RateLimitDecision[] = [];
  for (const check of checks) {
    const decision = memoryDecision(check.identity, check.key, check.limit, check.windowMs);
    decisions.push(decision);
    if (!decision.allowed) break;
  }
  return decisions;
}

/**
 * Several limits for one request, in one Upstash round trip (A14-02): the
 * same answer and the same counts as calling checkRateLimit for each check
 * in order and stopping at the first refusal. A check after the refusing one
 * is not counted, under every provider and in the memory fallback. Returns
 * that first refusal (429, or 503 while the provider is unavailable) or null.
 */
export async function checkRateLimits(request: Request, checks: RateLimitChecks) {
  // The type already refuses an empty batch (review N-1); a cast that slips
  // one through fails loudly instead of silently dropping every limit.
  if (checks.length === 0) throw new Error("checkRateLimits needs at least one check.");
  const provider = getRateLimitProviderId();

  if (provider === "cloudflare_waf") {
    // IP layer only: Cloudflare WAF counts per source IP before the request
    // reaches Next.js. Per-account limits must not rely on this function; they
    // use checkAccountRateLimit (@/lib/account-rate-limit), which counts in
    // PostgreSQL under every provider (F-028).
    return null;
  }

  const resolved: ResolvedCheck[] = checks.map((check) => ({
    identity: bucketIdentity(request, check.options),
    key: check.key,
    limit: check.limit,
    windowMs: check.windowMs,
  }));
  const decisions = provider === "upstash_redis"
    ? await upstashWithFallback(resolved)
    : memoryDecisions(resolved);

  for (const [index, decision] of decisions.entries()) {
    if (decision === UNAVAILABLE) {
      return serviceUnavailable();
    }
    if (!decision.allowed) {
      return tooManyRequests(decision.retryAfterSeconds ?? Math.ceil(resolved[index]!.windowMs / 1000));
    }
  }
  return null;
}

export async function checkRateLimit(
  request: Request,
  key: string,
  limit: number,
  windowMs: number,
  options?: RateLimitOptions,
) {
  return checkRateLimits(request, [{ key, limit, windowMs, options }]);
}

/*
 * A15-03: concurrency leases. A rate limit counts starts in a window; a lease
 * counts what is still running. Each holder is one member of a sorted set
 * whose score is its expiry, so a holder that never releases (a killed
 * function, a lost release call) drops out on its own after `ttlMs`. Callers
 * pick a TTL longer than anything the lease guards can run.
 *
 * Expiry scores come from the caller's clock (Date.now on the instance), not
 * Redis TIME; instance clocks are NTP-synchronised, and a few seconds of skew
 * only moves an expiry that is minutes away by those seconds.
 */

/**
 * Drops expired holders, then adds one when fewer than the limit hold the key.
 * KEYS[1] the lease set; ARGV now, limit, ttlMs, holder id. Returns
 * { 1, 0 } when added, or { 0, ms until the oldest holder expires }.
 */
export const UPSTASH_LEASE_ACQUIRE_SCRIPT = `
local now = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", now)
if redis.call("ZCARD", KEYS[1]) < limit then
  redis.call("ZADD", KEYS[1], now + ttl, ARGV[4])
  redis.call("PEXPIRE", KEYS[1], ttl)
  return { 1, 0 }
end
local oldest = redis.call("ZRANGE", KEYS[1], 0, 0, "WITHSCORES")
return { 0, tonumber(oldest[2]) - now }
`;

export type ConcurrencyLease = {
  /** Gives the slot back. Safe to call more than once; never throws. */
  release: () => Promise<void>;
};

export type ConcurrencyLeaseResult =
  | { status: "acquired"; lease: ConcurrencyLease }
  /** `limit` holders already run; the oldest expires in `retryAfterSeconds` at the latest. */
  | { status: "busy"; retryAfterSeconds: number }
  /** Upstash is down or not configured and the scope is fail-closed. */
  | { status: "unavailable" };

/** In-memory lease holders (memory provider and Upstash fallback): key → holder id → expiry. */
const leaseStores = new Map<string, Map<string, number>>();

function sweepLeaseStores(now: number) {
  for (const [key, holders] of leaseStores) {
    for (const [id, expiresAt] of holders) if (expiresAt <= now) holders.delete(id);
    if (holders.size === 0) leaseStores.delete(key);
  }
}

function memoryLeaseAcquire(storeKey: string, limit: number, ttlMs: number): ConcurrencyLeaseResult {
  const now = Date.now();
  let holders = leaseStores.get(storeKey);
  if (holders) {
    for (const [id, expiresAt] of holders) if (expiresAt <= now) holders.delete(id);
  } else {
    // Keys only stay while they have live holders; a full store is swept
    // before a new key is refused, like the rate limit buckets.
    if (leaseStores.size >= MEMORY_BUCKETS_PER_SCOPE) sweepLeaseStores(now);
    if (leaseStores.size >= MEMORY_BUCKETS_PER_SCOPE) return { status: "busy", retryAfterSeconds: ttlMs / 1000 };
    holders = new Map();
    leaseStores.set(storeKey, holders);
  }
  if (holders.size >= limit) {
    const oldest = Math.min(...holders.values());
    return { status: "busy", retryAfterSeconds: Math.max(1, (oldest - now) / 1000) };
  }
  const id = randomUUID();
  holders.set(id, now + ttlMs);
  const held = holders;
  return {
    status: "acquired",
    lease: onceRelease(async () => {
      held.delete(id);
      if (held.size === 0 && leaseStores.get(storeKey) === held) leaseStores.delete(storeKey);
    }),
  };
}

function onceRelease(release: () => Promise<void>): ConcurrencyLease {
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      await release();
    },
  };
}

async function upstashLeaseAcquire(config: UpstashConfig, redisKey: string, limit: number, ttlMs: number, id: string) {
  const result = await postUpstash(config, ["EVAL", UPSTASH_LEASE_ACQUIRE_SCRIPT, 1, redisKey, String(Date.now()), String(limit), String(ttlMs), id]);
  if (!Array.isArray(result) || result.length !== 2) throw unexpectedUpstashPayload();
  const [added, waitMs]: unknown[] = result;
  // Only an exact 1 or 0 is trusted (A14-02 review M-2 applies here too).
  if ((added !== 1 && added !== 0) || typeof waitMs !== "number" || !Number.isInteger(waitMs)) throw unexpectedUpstashPayload();
  return { added: added === 1, waitMs };
}

/**
 * Takes one of `limit` slots of `key` for at most `ttlMs`. The key follows the
 * rate limit rules: a fixed scope before the first ":" that is classified in
 * FALLBACK_RATE_LIMIT_SCOPES or FAIL_CLOSED_RATE_LIMIT_SCOPES, and no personal
 * data after it (it is sent to Upstash).
 *
 * `upstash_redis`: one EVAL, shared by every instance. When Upstash fails,
 * times out or this instance is cooling down, a fallback scope counts the
 * slots of this instance in memory (the lease then releases there) and a
 * fail-closed scope answers `unavailable`, with the same alerts as the rate
 * limiter. `memory` and `cloudflare_waf` (which has no store of its own)
 * count in this instance's memory.
 */
export async function acquireConcurrencyLease(key: string, limit: number, ttlMs: number): Promise<ConcurrencyLeaseResult> {
  // The script cannot answer a wait time without a holder (review NIT-2).
  if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(ttlMs) || ttlMs < 1) {
    throw new Error("acquireConcurrencyLease needs a positive integer limit and TTL.");
  }
  const scope = rateLimitScope(key);
  const storeKey = boundedBucketKey(scope, key);
  if (getRateLimitProviderId() !== "upstash_redis") return memoryLeaseAcquire(storeKey, limit, ttlMs);

  const config = readUpstashConfig();
  if (!config) {
    reportProviderProblem(new Error("Upstash Redis REST env is not configured."), "misconfigured", scope);
    return { status: "unavailable" };
  }
  const redisKey = upstashKey("lease", storeKey);
  const id = randomUUID();
  let attempted = false;
  const answer = await tryUpstash(config, (upstash) => {
    attempted = true;
    return upstashLeaseAcquire(upstash, redisKey, limit, ttlMs, id);
  });
  if (!answer && attempted) {
    // Review MINOR-3: a timeout or an unreadable answer may still have added
    // this holder in Redis. Remove it once, without waiting and outside the
    // cooldown; if that is lost too, the holder expires after ttlMs.
    // A16-02 (A15-03 re-check NIT-E): nothing orders the two requests. A
    // timed-out EVAL still on its way can reach Redis after this ZREM, which
    // then removes nothing, and the EVAL adds the holder afterwards: that
    // orphan, too, only goes when its score passes (ttlMs, 330 s for the
    // exports), taking one of the key's slots until then.
    void postUpstash(config, ["ZREM", redisKey, id]).catch(() => undefined);
  }
  if (answer) {
    if (!answer.added) return { status: "busy", retryAfterSeconds: Math.max(1, answer.waitMs / 1000) };
    return {
      status: "acquired",
      lease: onceRelease(async () => {
        try {
          // Not gated by the cooldown: a release is worth one try even during
          // an outage. If it is lost, the holder expires after ttlMs.
          await postUpstash(config, ["ZREM", redisKey, id]);
        } catch (error) {
          reportProviderProblem(error, "lease_release_failed", scope);
        }
      }),
    };
  }

  if (isFailClosedRateLimitScope(scope)) {
    reportProviderProblem(lastUpstashError, "fail_closed", scope);
    return { status: "unavailable" };
  }
  memoryFallbackSince ??= Date.now();
  reportProviderProblem(lastUpstashError, "memory_fallback", scope);
  return memoryLeaseAcquire(storeKey, limit, ttlMs);
}

/*
 * A20-01: idempotent slots. A rate limit counts requests, so a retry of the
 * same operation costs another one. Here each distinct member takes at most
 * one of the key's slots for `ttlMs`, and a member that already holds one is
 * admitted again for free, even when the key is full. A limit of 0 therefore
 * only asks whether the member already holds a slot.
 */

/**
 * Drops expired members, admits one that is already there, or adds it when
 * fewer than the limit are. KEYS[1] the set; ARGV now, limit, ttlMs, member.
 * Returns { 1, 0 } when admitted, or { 0, ms until the oldest one expires }.
 */
export const UPSTASH_SLOT_CLAIM_SCRIPT = `
local now = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", now)
if redis.call("ZSCORE", KEYS[1], ARGV[4]) then
  return { 1, 0 }
end
if redis.call("ZCARD", KEYS[1]) < limit then
  redis.call("ZADD", KEYS[1], now + ttl, ARGV[4])
  redis.call("PEXPIRE", KEYS[1], ttl)
  return { 1, 0 }
end
local oldest = redis.call("ZRANGE", KEYS[1], 0, 0, "WITHSCORES")
if not oldest[2] then
  return { 0, ttl }
end
return { 0, tonumber(oldest[2]) - now }
`;

export type SlotClaimResult =
  | { status: "admitted" }
  | { status: "full"; retryAfterSeconds: number }
  /** Upstash is down or not configured and the scope is fail-closed. */
  | { status: "unavailable" };

/** In-memory slots (memory provider and Upstash fallback): scope → key → member → expiry. */
const slotStores = new Map<string, Map<string, Map<string, number>>>();

function memorySlotClaim(scope: string, storeKey: string, member: string, limit: number, ttlMs: number): SlotClaimResult {
  const now = Date.now();
  const store = slotStores.get(scope) ?? new Map<string, Map<string, number>>();
  slotStores.set(scope, store);
  const members = store.get(storeKey) ?? new Map<string, number>();
  for (const [id, expiresAt] of members) if (expiresAt <= now) members.delete(id);
  if (members.has(member)) return { status: "admitted" };
  if (members.size >= limit) {
    if (members.size === 0) {
      store.delete(storeKey);
      return { status: "full", retryAfterSeconds: ttlMs / 1000 };
    }
    return { status: "full", retryAfterSeconds: Math.max(1, (Math.min(...members.values()) - now) / 1000) };
  }
  if (!store.has(storeKey) && store.size >= MEMORY_BUCKETS_PER_SCOPE) {
    // As for the rate limit buckets: sweep expired keys, never drop live ones.
    for (const [key, held] of store) if ([...held.values()].every((expiresAt) => expiresAt <= now)) store.delete(key);
    if (store.size >= MEMORY_BUCKETS_PER_SCOPE) return { status: "full", retryAfterSeconds: ttlMs / 1000 };
  }
  members.set(member, now + ttlMs);
  store.set(storeKey, members);
  return { status: "admitted" };
}

/**
 * Takes one of `limit` slots of `key` for `member`, or admits a member that
 * already holds one. The key follows the scope rules of the rate limiter and
 * neither it nor `member` may hold personal data in the clear (both are sent
 * to Upstash). Outages behave like acquireConcurrencyLease: a fallback scope
 * is counted in this instance's memory, a fail-closed one is `unavailable`.
 */
export async function claimIdempotentSlot(key: string, member: string, limit: number, ttlMs: number): Promise<SlotClaimResult> {
  if (!member || !Number.isInteger(limit) || limit < 0 || !Number.isInteger(ttlMs) || ttlMs < 1) {
    throw new Error("claimIdempotentSlot needs a member, a non-negative integer limit and a positive integer TTL.");
  }
  const scope = rateLimitScope(key);
  const storeKey = boundedBucketKey(scope, key);
  if (getRateLimitProviderId() !== "upstash_redis") return memorySlotClaim(scope, storeKey, member, limit, ttlMs);

  const config = readUpstashConfig();
  if (!config) {
    reportProviderProblem(new Error("Upstash Redis REST env is not configured."), "misconfigured", scope);
    return { status: "unavailable" };
  }
  const answer = await tryUpstash(config, async (upstash) => slotAnswer(await postUpstash(upstash, [
    "EVAL", UPSTASH_SLOT_CLAIM_SCRIPT, 1, upstashKey("slot", storeKey), String(Date.now()), String(limit), String(ttlMs), member,
  ])));
  if (answer) {
    return answer.admitted ? { status: "admitted" } : { status: "full", retryAfterSeconds: Math.max(1, answer.waitMs / 1000) };
  }
  if (isFailClosedRateLimitScope(scope)) {
    reportProviderProblem(lastUpstashError, "fail_closed", scope);
    return { status: "unavailable" };
  }
  memoryFallbackSince ??= Date.now();
  reportProviderProblem(lastUpstashError, "memory_fallback", scope);
  return memorySlotClaim(scope, storeKey, member, limit, ttlMs);
}

/** Only an exact 1 or 0 and an integer wait are trusted (A14-02 review M-2). */
function slotAnswer(result: unknown) {
  if (!Array.isArray(result) || result.length !== 2) throw unexpectedUpstashPayload();
  const [admitted, waitMs]: unknown[] = result;
  if ((admitted !== 1 && admitted !== 0) || typeof waitMs !== "number" || !Number.isInteger(waitMs)) throw unexpectedUpstashPayload();
  return { admitted: admitted === 1, waitMs };
}

/** Live in-memory lease holders, for one lease key or for all of them. */
export function inMemoryConcurrencyLeaseCountForTests(key?: string) {
  const now = Date.now();
  const count = (holders: Map<string, number> | undefined) => [...(holders?.values() ?? [])].filter((expiresAt) => expiresAt > now).length;
  if (key !== undefined) return count(leaseStores.get(boundedBucketKey(rateLimitScope(key), key)));
  let total = 0;
  for (const holders of leaseStores.values()) total += count(holders);
  return total;
}

export function resetInMemoryRateLimitForTests() {
  leaseStores.clear();
  slotStores.clear();
  scopeStores.clear();
  cooldownUntil = 0;
  consecutiveFailures = 0;
  probeInFlight = false;
  lastUpstashError = null;
  memoryFallbackSince = null;
  alertStates.clear();
}

/** Buckets held in memory, for one scope or for all of them. */
export function inMemoryRateLimitBucketCountForTests(scope?: string) {
  if (scope !== undefined) return scopeStores.get(scope)?.buckets.size ?? 0;
  let total = 0;
  for (const store of scopeStores.values()) total += store.buckets.size;
  return total;
}
