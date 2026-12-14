// A12-02 (R-14 / OPS-10 / OPS-11): bounded load test of the viewer and buyer
// API on the fixed staging alias, or on a loopback dev server.
//
//   node scripts/staging-load-test.mjs plan   [scenario options] [--github-output]
//   node scripts/staging-load-test.mjs run    --target staging|local [--port N]
//        --fixture-file f.json --shard-index i --start-at <epoch ms> --out r.json [scenario options]
//   node scripts/staging-load-test.mjs report --dir <receipts dir> --out-json s.json --out-md s.md
//
// Scenario options (totals over every shard): --viewers --checkouts --registrations
//   --duration-seconds --ramp-seconds --stop-error-rate --stop-429-rate
//   --upstash-isolated-confirmed true|false (more than 50 viewers need true)
//
// Safety, all enforced here and covered by scripts/staging-load-test.test.mjs:
// - the only remote target is the fixed staging alias (written below, never an
//   input); `local` is 127.0.0.1 only. Every request is checked to stay on that
//   origin and redirects are never followed, so a PayUni payment form in a
//   checkout answer is never submitted;
// - before any load, /api/health must prove a staging Preview deployment
//   (40-hex commit, celebrate-deal-staging-* host, vercel-edge IP trust);
//   Production answers without a deployment identity and is refused;
// - sizes are capped (300 viewers, 30 checkouts, 10 registrations, 600 s,
//   10 shards of at most 40 viewers) and every shard has a request budget;
//   more than 50 viewers also need the owner's confirmation that staging and
//   production use different Upstash databases (a shared one would spend the
//   production rate-limit quota);
// - a shard stops early when, over the last 30 s, server errors or 429s reach
//   the stop rates, when admissions keep being rate limited, or when the
//   staging deployment changes under it (health is checked again every minute
//   and after the run);
// - only Node built-ins: no package is installed in the load job.
// The receipt holds endpoint labels, status categories, counts and latency
// histograms. No cookie, token, URL, query, response body, e-mail or name.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

export const SCHEMA_VERSION = "celebratedeal-staging-load-test/v1";
export const STAGING_ALIAS = "celebrate-deal-staging.carry-digital-nomad.in.net";
export const STAGING_ORIGIN = `https://${STAGING_ALIAS}`;
const STAGING_IMMUTABLE_HOST = /^celebrate-deal-staging-[a-z0-9-]{1,200}\.vercel\.app$/u;
const COMMIT_SHA = /^[a-f0-9]{40}$/u;
const RUN_ID = /^[a-f0-9]{12}$/u;
const RECORD_ID = /^[A-Za-z0-9_-]{8,64}$/u;
const LIVE_SLUG = /^[a-z0-9-]{1,160}$/u;

export const LIMITS = Object.freeze({
  viewers: 300,
  checkouts: 30,
  registrations: 10,
  durationSeconds: 600,
  rampSeconds: 300,
  shards: 10,
  viewersPerShard: 40,
  checkoutsPerShard: 4,
  registrationsPerShard: 5,
  requestsPerShard: 60_000,
  startWaitMs: 5 * 60_000,
  /** Until the owner confirms staging has its own Upstash database (docs/runbooks/staging-load-test.md). */
  viewersWithoutUpstashConfirmation: 50,
});

export const DEFAULT_SCENARIO = Object.freeze({
  viewers: 50,
  checkouts: 10,
  registrations: 0,
  durationSeconds: 180,
  rampSeconds: 60,
  stopErrorRate: 0.1,
  stop429Rate: 0.5,
  upstashIsolatedConfirmed: false,
});

/** Viewer cadence, mirrored from the browser client. */
export const VIEWER_CADENCE = Object.freeze({
  admissionRenewMs: 30_000, // src/components/live-playback.tsx
  usageHeartbeatMs: 60_000, // one 60 s heartbeat per watched minute
  pollMinMs: 2_000, // src/lib/live-updates-client.ts
  pollMaxMs: 10_000,
  pollErrorMs: 3_000,
  questionEveryMs: 120_000,
  questionShare: 0.2, // one viewer in five asks a question every two minutes
});

/** Verdict thresholds (p95 milliseconds) per endpoint; see docs/runbooks/staging-load-test.md. */
export const P95_TARGETS_MS = Object.freeze({
  "live-updates": 1_500,
  "live-admission": 2_000,
  "live-playback-source": 2_000,
  "stream-usage": 2_000,
  "live-question": 2_000,
  "checkout-admission": 2_000,
  checkout: 5_000,
  "form-submission": 3_000,
});
export const MAX_SERVER_ERROR_RATE = 0.01;
/** An endpoint fails on its own error rate only with at least this many failures (one is noise). */
export const MIN_ENDPOINT_FAILURES = 2;
/**
 * A15-01: a retryable 503 (busy, the viewer retries) is not a server error, but
 * it is still watched: above this share of all requests, or of one endpoint's
 * requests (at least MIN_ENDPOINT_FAILURES of them), the run fails.
 */
export const MAX_TEMPORARILY_UNAVAILABLE_RATE = 0.02;

const WINDOW_MS = 30_000;
const WINDOW_MIN_REQUESTS = 50;
/** Consecutive rate-limited admissions that stop a shard: its viewers cannot get in, so polling on is noise. */
export const ADMISSION_REJECTION_STOP = 30;
/** After a failed admission a viewer waits this long before trying again (then holds at the last step). */
export const ADMISSION_RETRY_MS = Object.freeze([5_000, 10_000, 20_000, 30_000]);
/** Staging health is checked again this often during the run, to notice a new deployment. */
export const HEALTH_RECHECK_MS = 60_000;
/** A shard that starts later than this missed the shared start; its peak and checkouts no longer line up. */
export const LATE_START_TOLERANCE_MS = 30_000;
/** The shards' full-load windows must overlap for at least this share of the planned duration. */
export const MIN_PEAK_OVERLAP_SHARE = 0.8;
const REQUEST_TIMEOUT_MS = 15_000;
const CHECKOUT_TIMEOUT_MS = 30_000;
const USER_AGENT = "celebratedeal-staging-load-test/1";

// ---------------------------------------------------------------- targets

/** The origin a run may contact. Staging is fixed; local is loopback only. */
export function resolveTarget(target, port) {
  if (target === "staging") {
    if (port !== undefined && port !== null) throw new Error("--port is only valid with --target local");
    return { kind: "staging", origin: STAGING_ORIGIN };
  }
  if (target === "local") {
    if (!Number.isInteger(port) || port < 1024 || port > 65_535) throw new Error("--port must be 1024-65535 for --target local");
    return { kind: "local", origin: `http://127.0.0.1:${port}` };
  }
  throw new Error("--target must be staging or local");
}

/** Every request URL must stay on the resolved origin (no other host, scheme or port). */
export function assertSameOrigin(origin, url) {
  const parsed = new URL(url, origin);
  if (parsed.origin !== origin || parsed.username || parsed.password) throw new Error("request left the load test target");
  return parsed;
}

// ---------------------------------------------------------------- scenario

function boundedInteger(name, value, min, max) {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return number;
}

function boundedRate(name, value, min, max) {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || number < min || number > max) throw new Error(`${name} must be a number from ${min} to ${max}`);
  return number;
}

function confirmation(name, value) {
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  throw new Error(`${name} must be true or false`);
}

export function parseScenario(input = {}) {
  const merged = { ...DEFAULT_SCENARIO, ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) };
  const upstashIsolatedConfirmed = confirmation("upstash-isolated-confirmed", merged.upstashIsolatedConfirmed);
  const scenario = {
    viewers: boundedInteger("viewers", merged.viewers, 0, LIMITS.viewers),
    checkouts: boundedInteger("checkouts", merged.checkouts, 0, LIMITS.checkouts),
    registrations: boundedInteger("registrations", merged.registrations, 0, LIMITS.registrations),
    durationSeconds: boundedInteger("duration-seconds", merged.durationSeconds, 30, LIMITS.durationSeconds),
    rampSeconds: boundedInteger("ramp-seconds", merged.rampSeconds, 0, LIMITS.rampSeconds),
    stopErrorRate: boundedRate("stop-error-rate", merged.stopErrorRate, 0.01, 0.5),
    stop429Rate: boundedRate("stop-429-rate", merged.stop429Rate, 0.05, 1),
    upstashIsolatedConfirmed,
  };
  if (scenario.viewers + scenario.checkouts + scenario.registrations === 0) throw new Error("the scenario sends nothing");
  if (!upstashIsolatedConfirmed && scenario.viewers > LIMITS.viewersWithoutUpstashConfirmation) {
    throw new Error(`more than ${LIMITS.viewersWithoutUpstashConfirmation} viewers need upstash-isolated-confirmed true: the owner first confirms that staging and production use different Upstash databases (docs/runbooks/staging-load-test.md)`);
  }
  return scenario;
}

function split(total, parts) {
  return Array.from({ length: parts }, (_value, index) => Math.floor(total / parts) + (index < total % parts ? 1 : 0));
}

/**
 * Shards are separate GitHub runners (usually separate source IPs), sized so
 * one shard stays inside the per-IP limits a real classroom behind one NAT
 * would see: live-admission 120/min (40 viewers renew 80/min), checkout and
 * checkout-admission 20/min, form-submissions 10/min.
 */
export function planShards(input) {
  const scenario = parseScenario(input);
  const shardCount = Math.max(
    1,
    Math.ceil(scenario.viewers / LIMITS.viewersPerShard),
    Math.ceil(scenario.checkouts / LIMITS.checkoutsPerShard),
    Math.ceil(scenario.registrations / LIMITS.registrationsPerShard),
  );
  if (shardCount > LIMITS.shards) throw new Error("scenario needs more shards than allowed");
  const viewers = split(scenario.viewers, shardCount);
  const checkouts = split(scenario.checkouts, shardCount);
  const registrations = split(scenario.registrations, shardCount);
  const shards = viewers.map((count, index) => ({ index, viewers: count, checkouts: checkouts[index], registrations: registrations[index] }));
  return { scenario, shardCount, shards, estimate: estimateLoad(scenario) };
}

/** Upper estimate of requests and Upstash commands, shown before the owner starts a run. */
export function estimateLoad(scenario) {
  const minutes = (scenario.durationSeconds + scenario.rampSeconds / 2) / 60;
  const perViewerPerMinute = 60_000 / VIEWER_CADENCE.pollMinMs + 60_000 / VIEWER_CADENCE.admissionRenewMs
    + 60_000 / VIEWER_CADENCE.usageHeartbeatMs + VIEWER_CADENCE.questionShare * (60_000 / VIEWER_CADENCE.questionEveryMs);
  const viewerRequests = Math.ceil(scenario.viewers * (perViewerPerMinute * minutes + 3));
  const buyerRequests = scenario.checkouts * 2 + scenario.registrations;
  // live-updates checks two buckets (per IP and per viewer); the other endpoints one.
  const pollShare = (60_000 / VIEWER_CADENCE.pollMinMs) / perViewerPerMinute;
  const upstashCommands = Math.ceil(viewerRequests * (1 + pollShare) + buyerRequests * 1.5);
  return { requests: viewerRequests + buyerRequests, upstashCommands, perViewerPerMinute: Number(perViewerPerMinute.toFixed(1)) };
}

export function shardRequestBudget(shard, scenario) {
  const estimate = estimateLoad({ ...scenario, viewers: shard.viewers, checkouts: shard.checkouts, registrations: shard.registrations });
  return Math.min(LIMITS.requestsPerShard, Math.ceil(estimate.requests * 1.5) + 50);
}

// ---------------------------------------------------------------- measuring

/** Bucket upper bounds (ms): 10 ms steps to 1 s, 50 ms to 5 s, 500 ms to 30 s, then one overflow bucket. */
export const HISTOGRAM_BOUNDS = Object.freeze([
  ...Array.from({ length: 100 }, (_v, i) => (i + 1) * 10),
  ...Array.from({ length: 80 }, (_v, i) => 1_000 + (i + 1) * 50),
  ...Array.from({ length: 50 }, (_v, i) => 5_000 + (i + 1) * 500),
]);

export class LatencyHistogram {
  constructor(counts = null, max = 0) {
    this.counts = counts ? [...counts] : new Array(HISTOGRAM_BOUNDS.length + 1).fill(0);
    if (this.counts.length !== HISTOGRAM_BOUNDS.length + 1) throw new Error("histogram shape mismatch");
    this.max = max;
  }

  record(ms) {
    let low = 0;
    let high = HISTOGRAM_BOUNDS.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (ms <= HISTOGRAM_BOUNDS[middle]) high = middle;
      else low = middle + 1;
    }
    this.counts[low] += 1;
    if (ms > this.max) this.max = ms;
  }

  get total() {
    return this.counts.reduce((sum, count) => sum + count, 0);
  }

  merge(other) {
    other.counts.forEach((count, index) => { this.counts[index] += count; });
    this.max = Math.max(this.max, other.max);
    return this;
  }

  /** Nearest-rank percentile, reported as the bucket's upper bound (never above the observed max). */
  percentile(p) {
    const total = this.total;
    if (total === 0) return null;
    const rank = Math.min(total, Math.max(1, Math.ceil((p / 100) * total)));
    let seen = 0;
    for (let index = 0; index < this.counts.length; index += 1) {
      seen += this.counts[index];
      if (seen >= rank) return Math.round(Math.min(HISTOGRAM_BOUNDS[index] ?? this.max, this.max));
    }
    return Math.round(this.max);
  }

  summary() {
    return { p50: this.percentile(50), p95: this.percentile(95), p99: this.percentile(99), max: this.total ? Math.round(this.max) : null };
  }

  toJSON() {
    return { counts: this.counts, max: Math.round(this.max) };
  }

  static fromJSON(value) {
    return new LatencyHistogram(value.counts, value.max);
  }
}

const MAX_SERVER_ERROR_SAMPLES = 20;
const SAFE_REQUEST_ID = /^[A-Za-z0-9:._-]{1,128}$/u;

/** The response's request id (Vercel's `x-vercel-id`) when it has a safe shape, else null. */
export function responseRequestId(headers) {
  const value = headers?.get?.("x-vercel-id");
  return typeof value === "string" && SAFE_REQUEST_ID.test(value) ? value : null;
}

export const OUTCOMES = Object.freeze([
  "ok", "redirect", "bad_request", "unauthorized", "forbidden", "not_found", "conflict", "client_other",
  "rate_limited", "rate_limit_provider_unavailable", "temporarily_unavailable", "server_error", "edge_blocked", "timeout", "network",
]);

/**
 * Fixed category for one answer. Only the fixed `error` string and the
 * `retryable` flag of a 503 are read, never stored. A 503 that says
 * `retryable: true` (A12-05: the viewer keeps playing and retries) is a
 * temporary unavailability, not an unexpected server error; the old limiter
 * text still counts as the limiter being down.
 */
export function classifyOutcome({ status, mitigated = false, errorText = null, retryable = null, failure = null }) {
  if (failure === "timeout") return "timeout";
  if (failure) return "network";
  if (mitigated) return "edge_blocked";
  if (status >= 200 && status < 300) return "ok";
  if (status >= 300 && status < 400) return "redirect";
  if (status === 400) return "bad_request";
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  if (status === 503 && errorText === "Rate limit provider unavailable") return "rate_limit_provider_unavailable";
  if (status === 503 && retryable === true) return "temporarily_unavailable";
  if (status >= 500) return "server_error";
  return "client_other";
}

// temporarily_unavailable (retryable 503) is deliberately absent: it has its own threshold in buildReport.
const SERVER_FAILURES = new Set(["server_error", "rate_limit_provider_unavailable", "timeout", "network"]);

export function isServerFailure(outcome) {
  return SERVER_FAILURES.has(outcome);
}

function emptyOutcomes() {
  return Object.fromEntries(OUTCOMES.map((outcome) => [outcome, 0]));
}

/** Per-endpoint counts and latency, plus the rolling window that drives the early stop. */
export class LoadStats {
  constructor({ budget, stopErrorRate, stop429Rate, now = () => Date.now() }) {
    this.budget = budget;
    this.stopErrorRate = stopErrorRate;
    this.stop429Rate = stop429Rate;
    this.now = now;
    this.endpoints = new Map();
    this.requests = 0;
    this.window = [];
    this.admissionRejections = 0;
    this.stopReason = null;
    this.serverErrorSamples = [];
  }

  /**
   * A13-04: a bounded list of failed answers so the Vercel logs can be
   * searched afterwards: UTC time, path without query, status and the
   * response's own request id. Never a cookie, token, header value or body.
   */
  sampleServerFailure({ path, status, requestId, outcome }) {
    if (this.serverErrorSamples.length >= MAX_SERVER_ERROR_SAMPLES) return;
    this.serverErrorSamples.push({ at: new Date(this.now()).toISOString(), path, status, requestId, outcome });
  }

  endpoint(label) {
    let entry = this.endpoints.get(label);
    if (!entry) {
      entry = { requests: 0, outcomes: emptyOutcomes(), histogram: new LatencyHistogram() };
      this.endpoints.set(label, entry);
    }
    return entry;
  }

  /** Reserves one request; false (and a stop) once the budget is spent. */
  reserve() {
    if (this.stopReason) return false;
    if (this.requests >= this.budget) {
      this.stop("REQUEST_BUDGET");
      return false;
    }
    this.requests += 1;
    return true;
  }

  record(label, outcome, ms) {
    const entry = this.endpoint(label);
    entry.requests += 1;
    entry.outcomes[outcome] += 1;
    if (ms !== null) entry.histogram.record(ms);
    const at = this.now();
    this.window.push({ at, failure: isServerFailure(outcome), limited: outcome === "rate_limited" });
    while (this.window.length && this.window[0].at < at - WINDOW_MS) this.window.shift();
    if (label === "live-admission") this.trackAdmission(outcome);
    this.checkWindow();
  }

  /** Admissions that keep coming back 429 (e.g. two runners behind one IP) stop the shard, even while backing off. */
  trackAdmission(outcome) {
    if (outcome === "ok") this.admissionRejections = 0;
    else if (outcome === "rate_limited") {
      this.admissionRejections += 1;
      if (this.admissionRejections >= ADMISSION_REJECTION_STOP) this.stop("ADMISSION_RATE_LIMITED");
    }
  }

  checkWindow() {
    if (this.stopReason || this.window.length < WINDOW_MIN_REQUESTS) return;
    const failures = this.window.filter((entry) => entry.failure).length;
    const limited = this.window.filter((entry) => entry.limited).length;
    if (failures / this.window.length > this.stopErrorRate) this.stop("ERROR_RATE");
    // Reaching the rate is enough: an admission 429 plus the 401 poll it causes is exactly one half.
    else if (limited / this.window.length >= this.stop429Rate) this.stop("RATE_LIMITED");
  }

  stop(reason) {
    if (!this.stopReason) this.stopReason = reason;
  }

  toJSON() {
    const endpoints = {};
    for (const [label, entry] of [...this.endpoints.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      endpoints[label] = { requests: entry.requests, outcomes: entry.outcomes, latencyMs: entry.histogram.summary(), histogram: entry.histogram.toJSON() };
    }
    return endpoints;
  }
}

// ---------------------------------------------------------------- HTTP

/** Name=value pairs from Set-Cookie answers; attributes are ignored (the jar lives for one virtual user). */
export class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  store(headers) {
    const values = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
    for (const value of values) {
      const pair = value.split(";", 1)[0];
      const separator = pair.indexOf("=");
      if (separator <= 0) continue;
      const name = pair.slice(0, separator).trim();
      const cookieValue = pair.slice(separator + 1).trim();
      if (cookieValue === "" || /max-age=0\b/iu.test(value)) this.cookies.delete(name);
      else this.cookies.set(name, cookieValue);
    }
  }

  header() {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted || ms <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

/**
 * One request against the target. HTTP and network failures never throw: the answer is a fixed outcome
 * plus, when asked, the parsed JSON body (used only to carry tokens between
 * steps of the same virtual user, never stored).
 */
export function createRequester({ origin, stats, fetchImpl = fetch, signal }) {
  return async function request(label, method, pathname, { body, jar, timeoutMs = REQUEST_TIMEOUT_MS, wantJson = false } = {}) {
    // An off-target URL is a programming error and throws before anything is sent.
    const url = assertSameOrigin(origin, pathname);
    if (signal.aborted || !stats.reserve()) return { outcome: "skipped", status: null, json: null };
    const headers = { Origin: origin, "X-CelebrateDeal-Client": "web", "User-Agent": USER_AGENT, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const cookie = jar?.header();
    if (cookie) headers.Cookie = cookie;
    const started = performance.now();
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        // An early stop cancels requests still in flight instead of waiting out their timeout.
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      });
    } catch (error) {
      // Cancelled by our own stop: not an answer from the target, so not counted.
      if (signal.aborted) return { outcome: "skipped", status: null, json: null };
      const failure = error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : "network";
      stats.record(label, classifyOutcome({ failure }), null);
      stats.sampleServerFailure({ path: url.pathname.slice(0, 120), status: null, requestId: null, outcome: failure });
      return { outcome: failure, status: null, json: null };
    }
    let text = "";
    try {
      text = await response.text();
    } catch {
      // A body that breaks off still has a status.
    }
    const ms = performance.now() - started;
    jar?.store(response.headers);
    let json = null;
    if (wantJson || response.status === 503) {
      try { json = JSON.parse(text); } catch { json = null; }
    }
    const outcome = classifyOutcome({
      status: response.status,
      mitigated: response.headers.has("x-vercel-mitigated"),
      errorText: typeof json?.error === "string" ? json.error : null,
      retryable: typeof json?.retryable === "boolean" ? json.retryable : null,
    });
    stats.record(label, outcome, ms);
    if (isServerFailure(outcome) || outcome === "temporarily_unavailable") {
      stats.sampleServerFailure({ path: url.pathname.slice(0, 120), status: response.status, requestId: responseRequestId(response.headers), outcome });
    }
    return { outcome, status: response.status, json: wantJson ? json : null };
  };
}

// ---------------------------------------------------------------- preflight

/** Health answers that may pass on their own (overload, a blip); every other refusal means a different deployment. */
export const TRANSIENT_HEALTH_REASONS = Object.freeze(["HEALTH_NOT_OK", "HEALTH_UNREACHABLE"]);

/** Commit, deployment id and immutable host together: a redeploy of the same commit still changes it. Compared, never stored. */
function deploymentKey(body) {
  const deployment = body?.deployment ?? {};
  return JSON.stringify([deployment.commitSha ?? null, deployment.deploymentId ?? null, deployment.vercelUrl ?? null]);
}

/** Staging must prove a Preview deployment of the staging project; local only needs a healthy server. */
export function checkHealth(kind, status, body) {
  if (status !== 200 || body?.ok !== true) return { ok: false, reason: "HEALTH_NOT_OK" };
  if (kind === "local") return { ok: true, sourceSha: null, clientIpTrust: typeof body.clientIpTrust === "string" ? body.clientIpTrust : null, deploymentKey: deploymentKey(body) };
  const deployment = body.deployment ?? {};
  if (!COMMIT_SHA.test(deployment.commitSha ?? "")) return { ok: false, reason: "NOT_A_PREVIEW_DEPLOYMENT" };
  if (!STAGING_IMMUTABLE_HOST.test(deployment.vercelUrl ?? "")) return { ok: false, reason: "NOT_THE_STAGING_PROJECT" };
  if (body.clientIpTrust !== "vercel-edge") return { ok: false, reason: "CLIENT_IP_TRUST_NOT_VERCEL_EDGE" };
  return { ok: true, sourceSha: deployment.commitSha, clientIpTrust: body.clientIpTrust, deploymentKey: deploymentKey(body) };
}

/** UNCHANGED, CHANGED, or null while health cannot answer (overloaded or unreachable). */
export function compareDeployment(before, after) {
  if (!after.ok) return TRANSIENT_HEALTH_REASONS.includes(after.reason) ? null : "CHANGED";
  return after.deploymentKey === before.deploymentKey ? "UNCHANGED" : "CHANGED";
}

export function parseFixture(value) {
  const fixture = typeof value === "string" ? JSON.parse(value) : value;
  if (fixture?.schemaVersion !== "celebratedeal-staging-load-test-fixture/v1") throw new Error("fixture schema mismatch");
  if (!RUN_ID.test(fixture.runId ?? "")) throw new Error("fixture run id is invalid");
  for (const key of ["vendorId", "liveId", "formId", "productId"]) {
    if (!RECORD_ID.test(fixture[key] ?? "")) throw new Error(`fixture ${key} is invalid`);
  }
  if (!LIVE_SLUG.test(fixture.liveSlug ?? "")) throw new Error("fixture live slug is invalid");
  return { runId: fixture.runId, vendorId: fixture.vendorId, liveId: fixture.liveId, liveSlug: fixture.liveSlug, formId: fixture.formId, productId: fixture.productId };
}

// ---------------------------------------------------------------- virtual users

const SYNTHETIC_SHIPPING = Object.freeze({
  recipientName: "壓力測試收件人",
  phone: "0912345678",
  countryCode: "TW",
  postalCode: "100",
  administrativeArea: "台北市",
  locality: "中正區",
  addressLine1: "壓力測試路 1 號",
});

/** Resend's test mailbox: accepted and reported as delivered, never a real inbox. */
export function syntheticEmail(runId, role, shardIndex, index) {
  return `delivered+cdlt-${role}-${runId}-${shardIndex}-${index}@resend.dev`;
}

function liveQuery(fixture, extra = {}) {
  const query = new URLSearchParams({ vendorId: fixture.vendorId, liveId: fixture.liveId });
  for (const [key, value] of Object.entries(extra)) if (value !== null && value !== undefined) query.set(key, String(value));
  return query.toString();
}

async function runViewer({ request, fixture, deadline, signal, asksQuestions, counters, random }) {
  const jar = new CookieJar();
  const now = () => Date.now();
  counters.viewersStarted += 1;
  // `admitted` means the viewer holds a pass right now. Like the browser, a viewer without one
  // does not poll, report usage or ask; it only tries to get in again, backing off while refused.
  let admitted = false;
  let everAdmitted = false;
  let refusals = 0;
  let nextAdmission = now();
  const admit = async () => {
    const result = await request("live-admission", "POST", "/api/live-admission", { body: { vendorId: fixture.vendorId, liveId: fixture.liveId }, jar });
    if (result.outcome === "ok") {
      const rejoined = !admitted;
      admitted = true;
      refusals = 0;
      nextAdmission = now() + VIEWER_CADENCE.admissionRenewMs;
      if (!everAdmitted) {
        everAdmitted = true;
        counters.viewersAdmitted += 1;
      }
      if (rejoined) await request("live-playback-source", "GET", `/api/live-playback-source?${liveQuery(fixture)}`, { jar });
      return;
    }
    // The server clears the viewer pass on any refused admission, so the viewer is out until one succeeds.
    admitted = false;
    nextAdmission = now() + ADMISSION_RETRY_MS[Math.min(refusals, ADMISSION_RETRY_MS.length - 1)];
    refusals += 1;
  };

  let nextUsage = now() + VIEWER_CADENCE.usageHeartbeatMs;
  let nextQuestion = asksQuestions ? now() + Math.floor(random() * VIEWER_CADENCE.questionEveryMs) : Number.POSITIVE_INFINITY;
  let cursor = null;
  let hiddenSince = null;
  let polls = 0;
  let lostPasses = 0;
  while (!signal.aborted && now() < deadline) {
    if (now() >= nextAdmission) await admit();
    if (!admitted) {
      await sleep(Math.min(nextAdmission, deadline) - now(), signal);
      continue;
    }
    if (now() >= nextUsage) {
      await request("stream-usage", "POST", "/api/stream-usage", {
        body: { vendorId: fixture.vendorId, liveId: fixture.liveId, eventId: randomUUID(), watchSeconds: 60 },
        jar,
      });
      nextUsage = now() + VIEWER_CADENCE.usageHeartbeatMs;
    }
    if (now() >= nextQuestion) {
      await request("live-question", "POST", "/api/live-interactions", {
        body: { action: "ask_question", vendorId: fixture.vendorId, liveId: fixture.liveId, body: "壓力測試提問（合成資料）", displayName: "壓測觀眾" },
        jar,
      });
      nextQuestion = now() + VIEWER_CADENCE.questionEveryMs;
    }
    // Every 20th poll drops the cursor, like the client's resync.
    const resync = polls % 20 === 19;
    const poll = await request("live-updates", "GET", `/api/live-updates?${liveQuery(fixture, resync ? {} : { since: cursor, hiddenSince })}`, { jar, wantJson: true });
    polls += 1;
    let waitMs = VIEWER_CADENCE.pollErrorMs;
    if (poll.outcome === "ok" && poll.json) {
      lostPasses = 0;
      cursor = typeof poll.json.cursor === "string" ? poll.json.cursor : cursor;
      const hidden = poll.json.chat?.hiddenSince;
      hiddenSince = Number.isInteger(hidden) ? hidden : hiddenSince;
      const hint = Number(poll.json.nextPollMs);
      waitMs = Number.isFinite(hint) ? Math.min(VIEWER_CADENCE.pollMaxMs, Math.max(VIEWER_CADENCE.pollMinMs, hint)) : VIEWER_CADENCE.pollMinMs;
    } else if (poll.outcome === "unauthorized") {
      // Like the client: a 401 poll stops polling and admits again, at once the first time.
      // A pass that keeps being refused right after a good admission backs off instead of spinning.
      admitted = false;
      nextAdmission = now() + (lostPasses === 0 ? 0 : ADMISSION_RETRY_MS[Math.min(lostPasses - 1, ADMISSION_RETRY_MS.length - 1)]);
      lostPasses += 1;
      continue;
    }
    await sleep(Math.min(waitMs, Math.max(0, deadline - now())), signal);
  }
  if (!everAdmitted) counters.viewersNotAdmitted += 1;
  if (admitted) {
    await request("live-admission-release", "DELETE", "/api/live-admission", { body: { vendorId: fixture.vendorId, liveId: fixture.liveId }, jar, timeoutMs: 5_000 });
  }
}

async function runBuyer({ request, fixture, shardIndex, index, counters }) {
  const jar = new CookieJar();
  counters.checkoutsAttempted += 1;
  const idempotencyKey = randomUUID();
  const admission = await request("checkout-admission", "POST", "/api/payments/checkout/admission", {
    body: { vendorId: fixture.vendorId, productId: fixture.productId, idempotencyKey },
    jar,
    wantJson: true,
  });
  const admissionToken = typeof admission.json?.admissionToken === "string" ? admission.json.admissionToken : null;
  if (admission.outcome !== "ok" || !admissionToken) {
    counters.checkoutsFailed += 1;
    return;
  }
  // Stops at the provider's payment form: the answer is read for its status only and nothing is submitted.
  const checkout = await request("checkout", "POST", "/api/payments/checkout", {
    body: {
      vendorId: fixture.vendorId,
      productId: fixture.productId,
      idempotencyKey,
      admissionToken,
      buyer: { name: `壓測買家 ${shardIndex}-${index}`, email: syntheticEmail(fixture.runId, "buyer", shardIndex, index), phone: "0912345678" },
      shipping: SYNTHETIC_SHIPPING,
      agreementAccepted: true,
    },
    jar,
    timeoutMs: CHECKOUT_TIMEOUT_MS,
  });
  if (checkout.outcome === "ok") counters.checkoutsPaymentFormIssued += 1;
  else counters.checkoutsFailed += 1;
}

async function runRegistration({ request, fixture, shardIndex, index, counters }) {
  counters.registrationsAttempted += 1;
  const result = await request("form-submission", "POST", "/api/form-submissions", {
    body: {
      formId: fixture.formId,
      liveId: fixture.liveId,
      payload: { name: `壓測報名 ${shardIndex}-${index}`, email: syntheticEmail(fixture.runId, "reg", shardIndex, index) },
    },
    jar: new CookieJar(),
  });
  if (result.outcome === "ok") counters.registrationsAccepted += 1;
  else counters.registrationsFailed += 1;
}

// ---------------------------------------------------------------- one shard

export function emptyShardReceipt({ kind, runId, shard, shardCount, scenario }) {
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "shard",
    target: kind,
    runId,
    sourceSha: null,
    clientIpTrust: null,
    shard: { index: shard.index, count: shardCount, viewers: shard.viewers, checkouts: shard.checkouts, registrations: shard.registrations },
    scenario,
    startedAt: null,
    lateStartMs: 0,
    elapsedMs: 0,
    requestBudget: 0,
    stopReason: "NOT_STARTED",
    // UNCHANGED, CHANGED (another deployment answered during or after the run) or UNVERIFIED.
    deploymentCheck: null,
    counters: {
      viewersStarted: 0, viewersAdmitted: 0, viewersNotAdmitted: 0,
      checkoutsAttempted: 0, checkoutsPaymentFormIssued: 0, checkoutsFailed: 0,
      registrationsAttempted: 0, registrationsAccepted: 0, registrationsFailed: 0,
    },
    requests: 0,
    endpoints: {},
    // The runner never submits a payment, refund or provider form and contacts no host but the target.
    sideEffects: { paymentSubmissions: 0, refundSubmissions: 0, otherHostsContacted: 0 },
  };
}

/** Pseudo-random in [0, 1) from a seed, so a shard's schedule is reproducible. */
export function seededRandom(seed) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4_294_967_296;
  };
}

export async function runShard({ kind, origin, fixture, shardIndex, scenario: scenarioInput, startAt, fetchImpl = fetch, log = () => {}, healthRecheckMs = HEALTH_RECHECK_MS }) {
  const plan = planShards(scenarioInput);
  const { scenario } = plan;
  if (!Number.isInteger(shardIndex) || shardIndex < 0 || shardIndex >= plan.shardCount) throw new Error("--shard-index is outside the plan");
  const shard = plan.shards[shardIndex];
  const receipt = emptyShardReceipt({ kind, runId: fixture.runId, shard, shardCount: plan.shardCount, scenario });
  const budget = shardRequestBudget(shard, scenario);
  receipt.requestBudget = budget;
  const stats = new LoadStats({ budget, stopErrorRate: scenario.stopErrorRate, stop429Rate: scenario.stop429Rate });
  const controller = new AbortController();
  const request = createRequester({ origin, stats, fetchImpl, signal: controller.signal });

  // Health checks are not counted in the budget or the endpoint stats.
  const fetchHealth = async () => {
    try {
      const response = await fetchImpl(assertSameOrigin(origin, "/api/health"), { headers: { "User-Agent": USER_AGENT }, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      let body = null;
      try { body = await response.json(); } catch { body = null; }
      return checkHealth(kind, response.status, body);
    } catch {
      return { ok: false, reason: "HEALTH_UNREACHABLE" };
    }
  };
  const health = await fetchHealth();
  if (!health.ok) {
    receipt.stopReason = `PREFLIGHT_${health.reason}`;
    return receipt;
  }
  receipt.sourceSha = health.sourceSha;
  receipt.clientIpTrust = health.clientIpTrust;

  const now = Date.now();
  const waitMs = Math.min(LIMITS.startWaitMs, Math.max(0, startAt - now));
  if (startAt - now > LIMITS.startWaitMs) {
    receipt.stopReason = "START_TOO_FAR";
    return receipt;
  }
  await sleep(waitMs);
  const started = Date.now();
  receipt.startedAt = new Date(started).toISOString();
  receipt.lateStartMs = Math.max(0, started - startAt);
  const rampMs = scenario.rampSeconds * 1_000;
  const deadline = started + rampMs + scenario.durationSeconds * 1_000;
  const hardStop = setTimeout(() => { stats.stop("DEADLINE"); controller.abort(); }, deadline - started + 60_000);
  const watcher = setInterval(() => { if (stats.stopReason) controller.abort(); }, 250);
  // A merge to master redeploys staging (and may migrate it): mixed versions make the numbers meaningless.
  let deploymentChanged = false;
  let checkingHealth = false;
  const healthWatcher = setInterval(async () => {
    if (checkingHealth || controller.signal.aborted) return;
    checkingHealth = true;
    if (compareDeployment(health, await fetchHealth()) === "CHANGED") {
      deploymentChanged = true;
      stats.stop("DEPLOYMENT_CHANGED");
    }
    checkingHealth = false;
  }, healthRecheckMs);
  const random = seededRandom(Number.parseInt(fixture.runId.slice(0, 8), 16) + shardIndex);
  const tasks = [];

  for (let index = 0; index < shard.viewers; index += 1) {
    const offset = shard.viewers > 1 ? Math.floor((rampMs * index) / shard.viewers) : 0;
    const asksQuestions = random() < VIEWER_CADENCE.questionShare;
    tasks.push(sleep(offset, controller.signal).then(() => (controller.signal.aborted ? undefined
      : runViewer({ request, fixture, deadline, signal: controller.signal, asksQuestions, counters: receipt.counters, random }))));
  }
  // Every shard fires its checkouts at the same wall-clock moment (startAt is shared), once viewers are in.
  const checkoutAt = startAt + rampMs + Math.min(30_000, (scenario.durationSeconds * 1_000) / 3);
  for (let index = 0; index < shard.checkouts; index += 1) {
    tasks.push(sleep(checkoutAt - Date.now(), controller.signal).then(() => (controller.signal.aborted ? undefined
      : runBuyer({ request, fixture, shardIndex, index, counters: receipt.counters }))));
  }
  for (let index = 0; index < shard.registrations; index += 1) {
    const at = startAt + rampMs + Math.floor(((index + 1) * scenario.durationSeconds * 1_000) / (shard.registrations + 2));
    tasks.push(sleep(at - Date.now(), controller.signal).then(() => (controller.signal.aborted ? undefined
      : runRegistration({ request, fixture, shardIndex, index, counters: receipt.counters }))));
  }
  log(`shard ${shardIndex + 1}/${plan.shardCount}: ${shard.viewers} viewers, ${shard.checkouts} checkouts, ${shard.registrations} registrations`);
  await Promise.allSettled(tasks);
  clearTimeout(hardStop);
  clearInterval(watcher);
  clearInterval(healthWatcher);
  receipt.elapsedMs = Date.now() - started;
  // Postflight: the same deployment must still answer (a few tries, health can lag right after the load).
  let after = deploymentChanged ? "CHANGED" : null;
  for (let attempt = 0; after === null && attempt < 3; attempt += 1) {
    if (attempt > 0) await sleep(2_000);
    after = compareDeployment(health, await fetchHealth());
  }
  receipt.deploymentCheck = after ?? "UNVERIFIED";
  receipt.stopReason = stats.stopReason ?? "COMPLETED";
  receipt.requests = stats.requests;
  receipt.endpoints = stats.toJSON();
  receipt.serverErrorSamples = stats.serverErrorSamples;
  return receipt;
}

// ---------------------------------------------------------------- report

function mergeEndpoints(receipts) {
  const merged = new Map();
  for (const receipt of receipts) {
    for (const [label, entry] of Object.entries(receipt.endpoints ?? {})) {
      const target = merged.get(label) ?? { requests: 0, outcomes: emptyOutcomes(), histogram: new LatencyHistogram() };
      target.requests += entry.requests;
      for (const outcome of OUTCOMES) target.outcomes[outcome] += entry.outcomes?.[outcome] ?? 0;
      target.histogram.merge(LatencyHistogram.fromJSON(entry.histogram));
      merged.set(label, target);
    }
  }
  return merged;
}

/**
 * Combines shard receipts into one verdict:
 * - FAIL: server errors (5xx, timeouts, network) above MAX_SERVER_ERROR_RATE
 *   overall or on one endpoint (at least MIN_ENDPOINT_FAILURES of them),
 *   retryable 503s ("temporarily_unavailable", not counted as server errors)
 *   above MAX_TEMPORARILY_UNAVAILABLE_RATE overall or on one endpoint,
 *   any rate-limit-provider 503 (the A8-02 fallback did not hold), a p95 over
 *   its target, or a shard stopped by the error rate;
 * - INCONCLUSIVE: a shard is missing, failed its preflight, stopped on 429s,
 *   its budget or a deployment change, started more than
 *   LATE_START_TOLERANCE_MS late, could not confirm the same deployment after
 *   the run, or no viewer was admitted; the shards ran different commits; or
 *   the shards' full-load windows overlapped for less than
 *   MIN_PEAK_OVERLAP_SHARE of the duration (the planned concurrency never
 *   happened at once);
 * - PASS otherwise.
 */
export function buildReport(receipts, { expectedShards = null } = {}) {
  const shards = receipts.filter((receipt) => receipt?.schemaVersion === SCHEMA_VERSION && receipt.kind === "shard")
    .sort((a, b) => a.shard.index - b.shard.index);
  const merged = mergeEndpoints(shards);
  const endpoints = {};
  let requests = 0;
  let serverFailures = 0;
  let rateLimited = 0;
  let providerUnavailable = 0;
  let temporarilyUnavailable = 0;
  let edgeBlocked = 0;
  for (const [label, entry] of [...merged.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const failures = Object.entries(entry.outcomes).filter(([outcome]) => isServerFailure(outcome)).reduce((sum, [, count]) => sum + count, 0);
    requests += entry.requests;
    serverFailures += failures;
    rateLimited += entry.outcomes.rate_limited;
    providerUnavailable += entry.outcomes.rate_limit_provider_unavailable;
    temporarilyUnavailable += entry.outcomes.temporarily_unavailable;
    edgeBlocked += entry.outcomes.edge_blocked;
    endpoints[label] = {
      requests: entry.requests,
      latencyMs: entry.histogram.summary(),
      p95TargetMs: P95_TARGETS_MS[label] ?? null,
      serverErrorRate: entry.requests ? Number((failures / entry.requests).toFixed(4)) : 0,
      rateLimitedRate: entry.requests ? Number((entry.outcomes.rate_limited / entry.requests).toFixed(4)) : 0,
      outcomes: entry.outcomes,
    };
  }
  const counters = {};
  for (const receipt of shards) for (const [key, value] of Object.entries(receipt.counters ?? {})) counters[key] = (counters[key] ?? 0) + value;

  const failures = [];
  const doubts = [];
  const shardCount = expectedShards ?? shards[0]?.shard.count ?? 0;
  if (shards.length === 0 || shards.length < shardCount) doubts.push("SHARD_MISSING");
  const started = [];
  for (const receipt of shards) {
    const name = `SHARD_${receipt.shard.index}`;
    if (receipt.stopReason.startsWith("PREFLIGHT_") || receipt.stopReason === "START_TOO_FAR" || receipt.stopReason === "NOT_STARTED") {
      doubts.push(`${name}_${receipt.stopReason}`);
      continue;
    }
    if (receipt.stopReason === "ERROR_RATE") failures.push(`${name}_STOPPED_ON_ERRORS`);
    else if (receipt.stopReason !== "COMPLETED") doubts.push(`${name}_${receipt.stopReason}`);
    if (receipt.deploymentCheck === "CHANGED") doubts.push(`${name}_DEPLOYMENT_CHANGED`);
    else if (receipt.deploymentCheck !== "UNCHANGED") doubts.push(`${name}_DEPLOYMENT_UNVERIFIED`);
    if ((receipt.lateStartMs ?? 0) > LATE_START_TOLERANCE_MS) doubts.push(`${name}_LATE_START`);
    const at = Date.parse(receipt.startedAt ?? "");
    if (Number.isFinite(at)) started.push(at);
    else doubts.push(`${name}_START_UNKNOWN`);
  }
  if (new Set(shards.map((receipt) => receipt.sourceSha).filter(Boolean)).size > 1) doubts.push("SHARDS_RAN_DIFFERENT_COMMITS");
  // Each shard holds full load from startedAt + ramp for the duration; the planned total only exists where all overlap.
  const scenarioForPeak = shards[0]?.scenario;
  let peakOverlapMs = null;
  if (scenarioForPeak && started.length > 0) {
    const durationMs = scenarioForPeak.durationSeconds * 1_000;
    peakOverlapMs = Math.max(0, Math.min(...started) + durationMs - Math.max(...started));
    if (peakOverlapMs < durationMs * MIN_PEAK_OVERLAP_SHARE) doubts.push("PEAKS_NOT_OVERLAPPING");
  }
  const serverErrorRate = requests ? serverFailures / requests : 0;
  if (serverErrorRate > MAX_SERVER_ERROR_RATE) failures.push("SERVER_ERROR_RATE");
  if (requests && temporarilyUnavailable / requests > MAX_TEMPORARILY_UNAVAILABLE_RATE) failures.push("TEMPORARILY_UNAVAILABLE_RATE");
  if (providerUnavailable > 0) failures.push("RATE_LIMIT_PROVIDER_UNAVAILABLE");
  for (const [label, entry] of Object.entries(endpoints)) {
    if (entry.p95TargetMs !== null && entry.latencyMs.p95 !== null && entry.latencyMs.p95 > entry.p95TargetMs) failures.push(`P95_${label}`);
    // One endpoint can fail its users while the total stays low (e.g. admission renewals among many polls).
    const endpointFailures = Math.round(entry.serverErrorRate * entry.requests);
    if (entry.serverErrorRate > MAX_SERVER_ERROR_RATE && endpointFailures >= MIN_ENDPOINT_FAILURES) failures.push(`SERVER_ERRORS_${label}`);
    const busy = entry.outcomes.temporarily_unavailable ?? 0;
    if (entry.requests && busy / entry.requests > MAX_TEMPORARILY_UNAVAILABLE_RATE && busy >= MIN_ENDPOINT_FAILURES) failures.push(`TEMPORARILY_UNAVAILABLE_${label}`);
  }
  if ((counters.viewersStarted ?? 0) > 0 && (counters.viewersAdmitted ?? 0) === 0) doubts.push("NO_VIEWER_ADMITTED");
  if (edgeBlocked > 0) doubts.push("EDGE_BLOCKED");
  const uniqueDoubts = [...new Set(doubts)];
  const verdict = failures.length ? "FAIL" : uniqueDoubts.length ? "INCONCLUSIVE" : "PASS";

  const target = shards[0]?.target ?? null;
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "report",
    target,
    sourceSha: shards.find((receipt) => receipt.sourceSha)?.sourceSha ?? null,
    scenario: shards[0]?.scenario ?? null,
    shards: {
      expected: shardCount,
      received: shards.length,
      stopReasons: shards.map((receipt) => receipt.stopReason),
      maxLateStartMs: Math.max(0, ...shards.map((receipt) => receipt.lateStartMs ?? 0)),
      peakOverlapMs,
      deploymentChecks: shards.map((receipt) => receipt.deploymentCheck ?? null),
    },
    verdict,
    failures,
    doubts: uniqueDoubts,
    totals: {
      requests,
      serverErrorRate: Number(serverErrorRate.toFixed(4)),
      rateLimitedRate: requests ? Number((rateLimited / requests).toFixed(4)) : 0,
      rateLimitProviderUnavailable: providerUnavailable,
      temporarilyUnavailable,
      edgeBlocked,
    },
    counters,
    endpoints,
    // First failed answers per shard (UTC time, path, status, request id) for searching the Vercel logs.
    serverErrorSamples: shards.flatMap((receipt) => (receipt.serverErrorSamples ?? []).map((sample) => ({ shard: receipt.shard.index, ...sample }))).slice(0, MAX_SERVER_ERROR_SAMPLES * 4),
    sideEffects: {
      paymentSubmissions: shards.reduce((sum, receipt) => sum + (receipt.sideEffects?.paymentSubmissions ?? 0), 0),
      refundSubmissions: shards.reduce((sum, receipt) => sum + (receipt.sideEffects?.refundSubmissions ?? 0), 0),
    },
  };
}

const ENDPOINT_NAMES = Object.freeze({
  "live-updates": "聊天與互動更新（每 2～3 秒）",
  "live-admission": "觀眾入場與續期（每 30 秒）",
  "live-admission-release": "觀眾離場",
  "live-playback-source": "取得播放來源",
  "stream-usage": "觀看分鐘回報（每 60 秒）",
  "live-question": "觀眾提問",
  "checkout-admission": "結帳前取號",
  checkout: "建立結帳（到付款頁為止）",
  "form-submission": "報名送出",
});

const VERDICT_TEXT = Object.freeze({
  PASS: "通過：這個規模下延遲與錯誤率都在門檻內。",
  FAIL: "不通過：有錯誤率或延遲超過門檻，請看下面的原因。",
  INCONCLUSIVE: "無法判定：有測試機沒跑完、被限流擋下、太晚開始、各台高峰沒有重疊、測試站中途換了版本，或沒有觀眾成功入場，數字不能代表系統容量。",
});

export function renderMarkdown(report) {
  const lines = [
    "# 測試站壓力測試結果",
    "",
    `- 結論：**${report.verdict}**。${VERDICT_TEXT[report.verdict]}`,
    `- 目標：${report.target ?? "未知"}；版本：${report.sourceSha ?? "未知"}`,
    report.scenario ? `- 規模：觀眾 ${report.scenario.viewers}、結帳 ${report.scenario.checkouts}、報名 ${report.scenario.registrations}；進場 ${report.scenario.rampSeconds} 秒後持續 ${report.scenario.durationSeconds} 秒；Upstash 已確認與正式站分開：${report.scenario.upstashIsolatedConfirmed ? "是" : "否（觀眾上限 50）"}` : "- 規模：未知",
    `- 測試機：預期 ${report.shards.expected} 台、收到 ${report.shards.received} 台；結束原因 ${report.shards.stopReasons.join("、") || "無"}；最晚開始延遲 ${Math.round(report.shards.maxLateStartMs / 1_000)} 秒；各台滿載重疊 ${report.shards.peakOverlapMs === null ? "未知" : `${Math.round(report.shards.peakOverlapMs / 1_000)} 秒`}；結束後部署版本 ${report.shards.deploymentChecks.map((check) => check ?? "未檢查").join("、") || "無"}`,
    `- 總請求 ${report.totals.requests}；伺服器錯誤率 ${(report.totals.serverErrorRate * 100).toFixed(2)}%；被限流（429）比例 ${(report.totals.rateLimitedRate * 100).toFixed(2)}%；限流服務無法使用（503）${report.totals.rateLimitProviderUnavailable} 次；暫時無法服務（503，可重試）${report.totals.temporarilyUnavailable ?? 0} 次`,
    `- 觀眾：開始 ${report.counters.viewersStarted ?? 0}、成功入場 ${report.counters.viewersAdmitted ?? 0}；結帳：送出 ${report.counters.checkoutsAttempted ?? 0}、拿到付款頁 ${report.counters.checkoutsPaymentFormIssued ?? 0}；報名：送出 ${report.counters.registrationsAttempted ?? 0}、成功 ${report.counters.registrationsAccepted ?? 0}`,
    report.failures.length ? `- 不通過原因：${report.failures.join("、")}` : "- 不通過原因：無",
    report.doubts.length ? `- 無法判定原因：${report.doubts.join("、")}` : "- 無法判定原因：無",
    "",
    "| 項目 | 請求數 | p50 | p95（門檻） | p99 | 伺服器錯誤率 | 429 比例 |",
    "|---|---:|---:|---:|---:|---:|---:|",
  ];
  for (const [label, entry] of Object.entries(report.endpoints)) {
    const target = entry.p95TargetMs === null ? "" : `（${entry.p95TargetMs}）`;
    lines.push(`| ${ENDPOINT_NAMES[label] ?? label} | ${entry.requests} | ${entry.latencyMs.p50 ?? "-"} | ${entry.latencyMs.p95 ?? "-"}${target} | ${entry.latencyMs.p99 ?? "-"} | ${(entry.serverErrorRate * 100).toFixed(2)}% | ${(entry.rateLimitedRate * 100).toFixed(2)}% |`);
  }
  if (report.serverErrorSamples?.length) {
    lines.push("", "## 失敗請求樣本（用來查 Vercel 紀錄）", "", "| 時間（UTC） | 測試機 | 路徑 | 狀態 | 分類 | 請求編號 |", "|---|---:|---|---:|---|---|");
    for (const sample of report.serverErrorSamples) {
      lines.push(`| ${sample.at} | ${sample.shard} | ${sample.path} | ${sample.status ?? "無回應"} | ${sample.outcome} | ${sample.requestId ?? "無"} |`);
    }
  }
  lines.push("", "延遲單位為毫秒；判讀方式見 docs/runbooks/staging-load-test.md。", "");
  return lines.join("\n");
}

// ---------------------------------------------------------------- CLI

const SCENARIO_FLAGS = Object.freeze({
  "--viewers": "viewers",
  "--checkouts": "checkouts",
  "--registrations": "registrations",
  "--duration-seconds": "durationSeconds",
  "--ramp-seconds": "rampSeconds",
  "--stop-error-rate": "stopErrorRate",
  "--stop-429-rate": "stop429Rate",
});
const SCENARIO_SWITCHES = Object.freeze({ "--upstash-isolated-confirmed": "upstashIsolatedConfirmed" });

export function parseCommandLine(argv) {
  const [command, ...rest] = argv;
  if (!["plan", "run", "report"].includes(command)) throw new Error("command must be plan, run or report");
  const options = { command, scenario: {} };
  for (let index = 0; index < rest.length; index += 1) {
    const name = rest[index];
    if (name === "--github-output") { options.githubOutput = true; continue; }
    const value = rest[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`missing value for ${name}`);
    index += 1;
    if (SCENARIO_FLAGS[name]) options.scenario[SCENARIO_FLAGS[name]] = Number(value);
    else if (SCENARIO_SWITCHES[name]) options.scenario[SCENARIO_SWITCHES[name]] = value; // "true" or "false", checked by parseScenario
    else if (name === "--target") options.target = value;
    else if (name === "--port") options.port = Number(value);
    else if (name === "--fixture-file") options.fixtureFile = value;
    else if (name === "--shard-index") options.shardIndex = Number(value);
    else if (name === "--start-at") options.startAt = Number(value);
    else if (name === "--out") options.out = value;
    else if (name === "--dir") options.dir = value;
    else if (name === "--out-json") options.outJson = value;
    else if (name === "--out-md") options.outMd = value;
    else if (name === "--expected-shards") options.expectedShards = Number(value);
    else throw new Error(`unknown argument ${name}`);
  }
  return options;
}

function writeFile(file, text) {
  fs.writeFileSync(path.resolve(file), text, { encoding: "utf8", mode: 0o600 });
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseCommandLine(argv);
  if (options.command === "plan") {
    const plan = planShards(options.scenario);
    const output = { schemaVersion: SCHEMA_VERSION, kind: "plan", ...plan };
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    if (options.githubOutput) {
      if (!env.GITHUB_OUTPUT) throw new Error("GITHUB_OUTPUT is not set");
      fs.appendFileSync(env.GITHUB_OUTPUT, `shard_indexes=${JSON.stringify(plan.shards.map((shard) => shard.index))}\nshard_count=${plan.shardCount}\n`);
    }
    return output;
  }
  if (options.command === "run") {
    const { kind, origin } = resolveTarget(options.target, options.port);
    let fixtureText;
    try {
      fixtureText = fs.readFileSync(path.resolve(options.fixtureFile ?? ""), "utf8");
    } catch {
      throw new Error("--fixture-file could not be read");
    }
    const fixture = parseFixture(fixtureText);
    if (!Number.isInteger(options.startAt)) throw new Error("--start-at must be an epoch millisecond integer");
    if (!options.out) throw new Error("--out is required");
    const receipt = await runShard({ kind, origin, fixture, shardIndex: options.shardIndex, scenario: options.scenario, startAt: options.startAt, log: (line) => console.error(line) });
    writeFile(options.out, `${JSON.stringify(receipt, null, 2)}\n`);
    console.error(`stop reason: ${receipt.stopReason}; requests: ${receipt.requests}`);
    if (receipt.stopReason.startsWith("PREFLIGHT_") || receipt.stopReason === "START_TOO_FAR") process.exitCode = 2;
    return receipt;
  }
  if (!options.dir || !options.outJson || !options.outMd) throw new Error("report needs --dir, --out-json and --out-md");
  const receipts = [];
  for (const entry of fs.readdirSync(path.resolve(options.dir), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      receipts.push(JSON.parse(fs.readFileSync(path.join(entry.parentPath ?? entry.path, entry.name), "utf8")));
    } catch {
      // An unreadable receipt counts as a missing shard.
    }
  }
  const report = buildReport(receipts, { expectedShards: Number.isInteger(options.expectedShards) ? options.expectedShards : null });
  writeFile(options.outJson, `${JSON.stringify(report, null, 2)}\n`);
  writeFile(options.outMd, renderMarkdown(report));
  process.stdout.write(`verdict: ${report.verdict}\n`);
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[staging-load-test] ${error instanceof Error ? error.message : "failed"}`);
    process.exitCode = 1;
  });
}
