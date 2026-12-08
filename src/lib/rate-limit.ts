import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { captureOperationalError } from "./monitoring";
import { getTrustedClientIp, rateLimitIpBucket } from "./request-client-ip";

export type RateLimitProviderId = "memory" | "cloudflare_waf" | "upstash_redis";

type Bucket = {
  count: number;
  resetAt: number;
};

const buckets = new Map<string, Bucket>();

/**
 * A8-02 (R-14, SEC-04): a slow Upstash answer must not hold every request.
 * Same-region REST calls answer in tens of milliseconds; anything past this
 * is treated as an outage.
 */
export const UPSTASH_REQUEST_TIMEOUT_MS = 800;
/**
 * After an Upstash failure this instance stops calling Upstash for this long
 * and uses the memory fallback, so an outage does not add the timeout to every
 * request. The first request after the cooldown tries Upstash again; a success
 * returns the instance to Upstash.
 */
export const UPSTASH_FAILURE_COOLDOWN_MS = 15_000;
/** At most one provider alert per instance in this interval; the rest are counted. */
export const RATE_LIMIT_ALERT_INTERVAL_MS = 5 * 60_000;
/**
 * Upper bound on in-memory buckets per instance (memory provider and Upstash
 * fallback). When full, expired buckets are swept first; if every bucket is
 * still live, the oldest windows are dropped in one batch.
 */
export const MEMORY_BUCKET_CAPACITY = 10_000;
const MEMORY_EVICTION_BATCH = 1_000;
/** Longer bucket keys are stored as a SHA-256 so one bucket cannot hold a large string. */
const MAX_MEMORY_KEY_LENGTH = 200;

/**
 * Scopes (the key up to its first ":") that answer 503 instead of using the
 * per-instance memory fallback while Upstash is unavailable. They are rare
 * operations whose limit guards reset mail, password reset tokens, MFA
 * recovery codes or payout-account changes; refusing them for a few minutes
 * is cheaper than a per-instance limit that multiplies with the number of
 * instances. Login, MFA verification, checkout, registration and live chat
 * are deliberately not here: they keep working on the fallback (R-14).
 */
export const FAIL_CLOSED_RATE_LIMIT_SCOPES: ReadonlySet<string> = new Set([
  "password-reset-request",
  "password-reset-confirm",
  "password-reset-smoke",
  "payout-account-step-up",
  "mfa-recovery-regeneration",
]);

const UPSTASH_RATE_LIMIT_SCRIPT = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[2])
end
local ttl = redis.call("PTTL", KEYS[1])
return { current, ttl }
`;

type RateLimitDecision = {
  allowed: boolean;
  retryAfterSeconds?: number;
};

const UNAVAILABLE = "unavailable" as const;

type UpstashConfig = { restUrl: string; token: string };

let upstashRetryAt = 0;
let lastUpstashError: unknown = null;
let lastAlertAt = Number.NEGATIVE_INFINITY;
let suppressedAlerts = 0;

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

/**
 * A4-03: the bucket suffix never comes from a header the client can set
 * (cf-connecting-ip, true-client-ip, ...). See getTrustedClientIp. IPv6
 * addresses count per /64 (rateLimitIpBucket).
 */
function bucketIdentity(request: Request, options: RateLimitOptions | undefined) {
  const identity = options ? options.clientIp : getTrustedClientIp(request);
  return identity === null ? "unknown" : rateLimitIpBucket(identity);
}

/** The part of a limiter key before its first ":" (never the account, e-mail or id after it). */
export function rateLimitScope(key: string) {
  const separator = key.indexOf(":");
  return separator === -1 ? key : key.slice(0, separator);
}

function makeRoomForBucket(now: number) {
  if (buckets.size < MEMORY_BUCKET_CAPACITY) return;
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
  if (buckets.size < MEMORY_BUCKET_CAPACITY) return;
  // Every bucket is live. A Map iterates in insertion order and a bucket is
  // re-inserted when its window restarts, so the front holds the oldest windows.
  let excess = buckets.size - MEMORY_BUCKET_CAPACITY + MEMORY_EVICTION_BATCH;
  for (const key of buckets.keys()) {
    if (excess <= 0) break;
    buckets.delete(key);
    excess -= 1;
  }
}

function memoryBucketKey(identity: string, key: string) {
  const bucketKey = `${key}:${identity}`;
  return bucketKey.length <= MAX_MEMORY_KEY_LENGTH
    ? bucketKey
    : `sha256:${createHash("sha256").update(bucketKey).digest("hex")}`;
}

function memoryDecision(identity: string, key: string, limit: number, windowMs: number): RateLimitDecision {
  const now = Date.now();
  const bucketKey = memoryBucketKey(identity, key);
  let bucket = buckets.get(bucketKey);
  if (!bucket || bucket.resetAt <= now) {
    if (bucket) buckets.delete(bucketKey);
    else makeRoomForBucket(now);
    bucket = { count: 0, resetAt: now + windowMs };
    buckets.set(bucketKey, bucket);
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

type ProviderProblem = "memory_fallback" | "fail_closed" | "misconfigured";

/**
 * Structured alert through the shared operational error path (Sentry when a
 * DSN is set, otherwise one console line). Only the scope, the outcome and a
 * fixed error category leave the process: never the key suffix (account id,
 * e-mail), the client address or the provider's message. At most one alert
 * per instance per RATE_LIMIT_ALERT_INTERVAL_MS; the next one carries how many
 * were held back.
 */
function reportProviderProblem(error: unknown, status: ProviderProblem, scope: string) {
  const now = Date.now();
  if (now - lastAlertAt < RATE_LIMIT_ALERT_INTERVAL_MS) {
    suppressedAlerts += 1;
    return;
  }
  const suppressedEvents = suppressedAlerts;
  lastAlertAt = now;
  suppressedAlerts = 0;
  captureOperationalError(
    error,
    {
      source: "rate_limit",
      provider: "upstash_redis",
      status,
      operation: scope,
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

async function upstashDecision(config: UpstashConfig, identity: string, key: string, limit: number, windowMs: number): Promise<RateLimitDecision> {
  const bucketKey = `celebratedeal:rl:${key}:${identity}`;
  const response = await fetch(config.restUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(["EVAL", UPSTASH_RATE_LIMIT_SCRIPT, 1, bucketKey, String(limit), String(windowMs)]),
    cache: "no-store",
    signal: AbortSignal.timeout(UPSTASH_REQUEST_TIMEOUT_MS),
  });
  const json = await response.json() as { result?: unknown; error?: string };
  if (!response.ok || json.error) {
    throw new Error(json.error ?? `Upstash Redis returned HTTP ${response.status}`);
  }

  if (!Array.isArray(json.result) || json.result.length !== 2) {
    throw new Error("Upstash Redis returned an unexpected rate limit payload.");
  }

  const [countRaw, ttlRaw] = json.result;
  const count = Number(countRaw);
  const ttlMs = Number(ttlRaw);
  if (!Number.isFinite(count) || !Number.isFinite(ttlMs)) {
    throw new Error("Upstash Redis returned an unexpected rate limit payload.");
  }

  return {
    allowed: count <= limit,
    retryAfterSeconds: Math.max(1, ttlMs / 1000),
  };
}

/**
 * Upstash first. When it fails or times out (or this instance is cooling down
 * after a failure), the same key and limit are counted in this instance's
 * memory, except for FAIL_CLOSED_RATE_LIMIT_SCOPES, which answer 503. Missing
 * Upstash credentials are a configuration error, not an outage: they stay 503
 * for every scope (production preflight already fails that configuration).
 */
async function upstashWithFallback(
  identity: string,
  key: string,
  limit: number,
  windowMs: number,
): Promise<RateLimitDecision | typeof UNAVAILABLE> {
  const scope = rateLimitScope(key);
  const config = readUpstashConfig();
  if (!config) {
    reportProviderProblem(new Error("Upstash Redis REST env is not configured."), "misconfigured", scope);
    return UNAVAILABLE;
  }

  if (Date.now() >= upstashRetryAt) {
    try {
      const decision = await upstashDecision(config, identity, key, limit, windowMs);
      upstashRetryAt = 0;
      return decision;
    } catch (error) {
      lastUpstashError = error;
      upstashRetryAt = Date.now() + UPSTASH_FAILURE_COOLDOWN_MS;
    }
  }

  if (FAIL_CLOSED_RATE_LIMIT_SCOPES.has(scope)) {
    reportProviderProblem(lastUpstashError, "fail_closed", scope);
    return UNAVAILABLE;
  }
  reportProviderProblem(lastUpstashError, "memory_fallback", scope);
  return memoryDecision(identity, key, limit, windowMs);
}

export async function checkRateLimit(
  request: Request,
  key: string,
  limit: number,
  windowMs: number,
  options?: RateLimitOptions,
) {
  const provider = getRateLimitProviderId();

  if (provider === "cloudflare_waf") {
    // IP layer only: Cloudflare WAF counts per source IP before the request
    // reaches Next.js. Per-account limits must not rely on this function; they
    // use checkAccountRateLimit (@/lib/account-rate-limit), which counts in
    // PostgreSQL under every provider (F-028).
    return null;
  }

  const identity = bucketIdentity(request, options);
  const decision = provider === "upstash_redis"
    ? await upstashWithFallback(identity, key, limit, windowMs)
    : memoryDecision(identity, key, limit, windowMs);

  if (decision === UNAVAILABLE) {
    return serviceUnavailable();
  }

  if (decision.allowed) {
    return null;
  }

  return tooManyRequests(decision.retryAfterSeconds ?? Math.ceil(windowMs / 1000));
}

export function resetInMemoryRateLimitForTests() {
  buckets.clear();
  upstashRetryAt = 0;
  lastUpstashError = null;
  lastAlertAt = Number.NEGATIVE_INFINITY;
  suppressedAlerts = 0;
}

export function inMemoryRateLimitBucketCountForTests() {
  return buckets.size;
}
