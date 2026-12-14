import assert from "node:assert/strict";
import test from "node:test";
import {
  ADMISSION_REJECTION_STOP,
  assertSameOrigin,
  buildReport,
  checkHealth,
  classifyOutcome,
  compareDeployment,
  CookieJar,
  createRequester,
  estimateLoad,
  HISTOGRAM_BOUNDS,
  LatencyHistogram,
  LIMITS,
  LoadStats,
  parseCommandLine,
  parseFixture,
  parseScenario,
  planShards,
  renderMarkdown,
  resolveTarget,
  runShard,
  shardRequestBudget,
  STAGING_ORIGIN,
  syntheticEmail,
} from "./staging-load-test.mjs";

const SHA = "a".repeat(40);
const STAGING_HEALTH = { ok: true, deployment: { commitSha: SHA, deploymentId: "dpl_first", vercelUrl: "celebrate-deal-staging-abc123-team.vercel.app" }, clientIpTrust: "vercel-edge" };
const REDEPLOYED_HEALTH = { ...STAGING_HEALTH, deployment: { ...STAGING_HEALTH.deployment, deploymentId: "dpl_second", vercelUrl: "celebrate-deal-staging-def456-team.vercel.app" } };
const CONFIRMED = { upstashIsolatedConfirmed: true };
const FIXTURE = {
  schemaVersion: "celebratedeal-staging-load-test-fixture/v1",
  runId: "0123456789ab",
  vendorId: "cmvendor0000000000000001",
  liveId: "cmlive00000000000000001",
  liveSlug: "synthetic-loadtest-0123456789ab-live",
  formId: "cmform00000000000000001",
  productId: "cmproduct000000000000001",
};

test("the only remote target is the fixed staging alias", () => {
  assert.equal(STAGING_ORIGIN, "https://celebrate-deal-staging.carry-digital-nomad.in.net");
  assert.deepEqual(resolveTarget("staging"), { kind: "staging", origin: STAGING_ORIGIN });
  assert.deepEqual(resolveTarget("local", 31477), { kind: "local", origin: "http://127.0.0.1:31477" });
  for (const target of ["production", "prod", "https://celebratedeal.com", "celebrate-deal.vercel.app", STAGING_ORIGIN, "", undefined]) {
    assert.throws(() => resolveTarget(target, undefined), /--target must be staging or local/u, String(target));
  }
  assert.throws(() => resolveTarget("staging", 443), /only valid with --target local/u);
  assert.throws(() => resolveTarget("local", 80), /1024-65535/u);
  assert.throws(() => resolveTarget("local", undefined), /1024-65535/u);
});

test("every request must stay on the target origin", () => {
  assert.equal(assertSameOrigin(STAGING_ORIGIN, "/api/live-updates?x=1").pathname, "/api/live-updates");
  for (const escape of [
    "https://api.payuni.com.tw/api/upp",
    "//evil.example/api",
    "http://celebrate-deal-staging.carry-digital-nomad.in.net/api/health",
    "https://celebrate-deal-staging.carry-digital-nomad.in.net:8443/api/health",
    "https://user:pass@celebrate-deal-staging.carry-digital-nomad.in.net/api/health",
    "https://celebrate-deal-staging-abc.vercel.app/api/health",
  ]) {
    assert.throws(() => assertSameOrigin(STAGING_ORIGIN, escape), /left the load test target/u, escape);
  }
  assert.throws(() => assertSameOrigin("http://127.0.0.1:31477", "http://localhost:31477/"), /left the load test target/u);
});

test("staging preflight demands a staging Preview deployment; production identity is refused", () => {
  const first = checkHealth("staging", 200, STAGING_HEALTH);
  assert.deepEqual({ ...first, deploymentKey: undefined }, { ok: true, sourceSha: SHA, clientIpTrust: "vercel-edge", deploymentKey: undefined });
  // Production and local runs report no deployment identity.
  assert.equal(checkHealth("staging", 200, { ...STAGING_HEALTH, deployment: { commitSha: null, vercelUrl: null } }).reason, "NOT_A_PREVIEW_DEPLOYMENT");
  assert.equal(checkHealth("staging", 200, { ...STAGING_HEALTH, deployment: { commitSha: SHA, vercelUrl: "celebrate-deal-abc.vercel.app" } }).reason, "NOT_THE_STAGING_PROJECT");
  assert.equal(checkHealth("staging", 200, { ...STAGING_HEALTH, clientIpTrust: "none" }).reason, "CLIENT_IP_TRUST_NOT_VERCEL_EDGE");
  assert.equal(checkHealth("staging", 503, { ...STAGING_HEALTH, ok: false }).reason, "HEALTH_NOT_OK");
  assert.equal(checkHealth("local", 200, { ok: true, clientIpTrust: "local-forwarded" }).ok, true);
  assert.equal(checkHealth("local", 500, null).ok, false);
});

test("a new staging deployment is noticed, a slow health answer is not mistaken for one", () => {
  const before = checkHealth("staging", 200, STAGING_HEALTH);
  assert.equal(compareDeployment(before, checkHealth("staging", 200, STAGING_HEALTH)), "UNCHANGED");
  assert.equal(compareDeployment(before, checkHealth("staging", 200, REDEPLOYED_HEALTH)), "CHANGED");
  // The same commit redeployed is still another deployment.
  assert.equal(compareDeployment(before, checkHealth("staging", 200, { ...STAGING_HEALTH, deployment: { ...STAGING_HEALTH.deployment, deploymentId: "dpl_other" } })), "CHANGED");
  // The alias answering for something that is not the staging Preview is a change too.
  assert.equal(compareDeployment(before, checkHealth("staging", 200, { ...STAGING_HEALTH, deployment: { commitSha: null, vercelUrl: null } })), "CHANGED");
  assert.equal(compareDeployment(before, checkHealth("staging", 503, { ok: false })), null);
  assert.equal(compareDeployment(before, { ok: false, reason: "HEALTH_UNREACHABLE" }), null);
});

test("scenario sizes are capped and validated", () => {
  assert.deepEqual(parseScenario({}), { viewers: 50, checkouts: 10, registrations: 0, durationSeconds: 180, rampSeconds: 60, stopErrorRate: 0.1, stop429Rate: 0.5, upstashIsolatedConfirmed: false });
  assert.equal(parseScenario({ viewers: 300, checkouts: 30, registrations: 10, durationSeconds: 600, rampSeconds: 300, ...CONFIRMED }).viewers, 300);
  for (const bad of [
    { viewers: 301 }, { checkouts: 31 }, { registrations: 11 }, { durationSeconds: 601 }, { durationSeconds: 29 },
    { rampSeconds: 301 }, { viewers: 1.5 }, { viewers: Number.NaN }, { viewers: -1 }, { stopErrorRate: 0.9 }, { stop429Rate: 0 },
    { viewers: 0, checkouts: 0, registrations: 0 }, { upstashIsolatedConfirmed: "yes" }, { upstashIsolatedConfirmed: 1 },
  ]) {
    assert.throws(() => parseScenario(bad), undefined, JSON.stringify(bad));
  }
});

test("more than 50 viewers need the owner's confirmation that staging has its own Upstash database", () => {
  assert.equal(LIMITS.viewersWithoutUpstashConfirmation, 50);
  assert.equal(parseScenario({ viewers: 50 }).viewers, 50);
  for (const unconfirmed of [{}, { upstashIsolatedConfirmed: false }, { upstashIsolatedConfirmed: "false" }]) {
    assert.throws(() => parseScenario({ viewers: 51, ...unconfirmed }), /upstash-isolated-confirmed true/u, JSON.stringify(unconfirmed));
    assert.throws(() => planShards({ viewers: 200, ...unconfirmed }), /different Upstash databases/u);
  }
  assert.equal(parseScenario({ viewers: 51, upstashIsolatedConfirmed: "true" }).viewers, 51);
  assert.equal(planShards({ viewers: 200, upstashIsolatedConfirmed: "true" }).shardCount, 5);
  // Checkouts and registrations are not viewers: the small first run keeps its full buyer load.
  assert.equal(parseScenario({ viewers: 50, checkouts: 30, registrations: 10 }).checkouts, 30);
});

test("shards keep each runner inside the per-IP limits", () => {
  const plan = planShards({ viewers: 300, checkouts: 30, registrations: 10, ...CONFIRMED });
  assert.equal(plan.shardCount, 8);
  assert.equal(plan.shards.reduce((sum, shard) => sum + shard.viewers, 0), 300);
  assert.equal(plan.shards.reduce((sum, shard) => sum + shard.checkouts, 0), 30);
  assert.equal(plan.shards.reduce((sum, shard) => sum + shard.registrations, 0), 10);
  for (const shard of plan.shards) {
    assert.ok(shard.viewers <= LIMITS.viewersPerShard);
    assert.ok(shard.checkouts <= LIMITS.checkoutsPerShard);
    assert.ok(shard.registrations <= LIMITS.registrationsPerShard);
    assert.ok(shardRequestBudget(shard, plan.scenario) <= LIMITS.requestsPerShard);
  }
  assert.equal(planShards({ viewers: 50, checkouts: 10 }).shardCount, 3);
  assert.equal(planShards({ viewers: 1, checkouts: 0 }).shardCount, 1);
  const estimate = estimateLoad(parseScenario({ viewers: 200, checkouts: 20, durationSeconds: 300, rampSeconds: 60, ...CONFIRMED }));
  assert.ok(estimate.requests > 30_000 && estimate.requests < 40_000, String(estimate.requests));
  assert.ok(estimate.upstashCommands > estimate.requests);
});

test("histograms give nearest-rank percentiles that survive merging", () => {
  assert.equal(HISTOGRAM_BOUNDS.length, 230);
  const a = new LatencyHistogram();
  const b = new LatencyHistogram();
  for (let ms = 1; ms <= 100; ms += 1) (ms % 2 ? a : b).record(ms * 10 - 5);
  const merged = new LatencyHistogram().merge(a).merge(b);
  assert.equal(merged.total, 100);
  assert.deepEqual(merged.summary(), { p50: 500, p95: 950, p99: 990, max: 995 });
  assert.deepEqual(LatencyHistogram.fromJSON(JSON.parse(JSON.stringify(merged))).summary(), merged.summary());
  const slow = new LatencyHistogram();
  slow.record(45_000);
  assert.deepEqual(slow.summary(), { p50: 45_000, p95: 45_000, p99: 45_000, max: 45_000 });
  assert.equal(new LatencyHistogram().percentile(95), null);
});

test("answers map to fixed outcome categories", () => {
  assert.equal(classifyOutcome({ status: 200 }), "ok");
  assert.equal(classifyOutcome({ status: 201 }), "ok");
  assert.equal(classifyOutcome({ status: 307 }), "redirect");
  assert.equal(classifyOutcome({ status: 401 }), "unauthorized");
  assert.equal(classifyOutcome({ status: 429 }), "rate_limited");
  assert.equal(classifyOutcome({ status: 503, errorText: "Rate limit provider unavailable" }), "rate_limit_provider_unavailable");
  // A13-04: the route now answers 503 with `retryable`; the text is no longer read for it.
  assert.equal(classifyOutcome({ status: 503, errorText: "Playback temporarily unavailable", retryable: true }), "temporarily_unavailable");
  assert.equal(classifyOutcome({ status: 503, errorText: "Playback temporarily unavailable", retryable: false }), "server_error");
  assert.equal(classifyOutcome({ status: 503 }), "server_error");
  assert.equal(classifyOutcome({ status: 500, retryable: true }), "server_error");
  assert.equal(classifyOutcome({ status: 500 }), "server_error");
  assert.equal(classifyOutcome({ status: 403, mitigated: true }), "edge_blocked");
  assert.equal(classifyOutcome({ failure: "timeout" }), "timeout");
  assert.equal(classifyOutcome({ failure: "network" }), "network");
  assert.equal(classifyOutcome({ status: 418 }), "client_other");
});

test("the rolling window stops a shard on server errors, on 429s and on its budget", () => {
  let now = 0;
  const errors = new LoadStats({ budget: 1_000, stopErrorRate: 0.1, stop429Rate: 0.5, now: () => now });
  const busyOnly = new LoadStats({ budget: 1_000, stopErrorRate: 0.1, stop429Rate: 0.5, now: () => now });
  for (let index = 0; index < 100; index += 1) busyOnly.record("live-admission", "temporarily_unavailable", 10);
  assert.equal(busyOnly.stopReason, null, "retryable 503s never stop a shard");
  for (let index = 0; index < 49; index += 1) errors.record("live-updates", "server_error", 10);
  assert.equal(errors.stopReason, null, "fewer than 50 requests never stop");
  errors.record("live-updates", "ok", 10);
  assert.equal(errors.stopReason, "ERROR_RATE");
  assert.equal(errors.reserve(), false);

  const limited = new LoadStats({ budget: 1_000, stopErrorRate: 0.1, stop429Rate: 0.5, now: () => now });
  for (let index = 0; index < 60; index += 1) limited.record("live-admission", index % 3 ? "rate_limited" : "ok", 10);
  assert.equal(limited.stopReason, "RATE_LIMITED");

  // A refused admission followed by its 401 poll is exactly half: reaching the rate stops.
  const readmission = new LoadStats({ budget: 1_000, stopErrorRate: 0.1, stop429Rate: 0.5, now: () => now });
  for (let index = 0; index < 25; index += 1) {
    readmission.record("live-admission", "rate_limited", 10);
    readmission.record("live-updates", "unauthorized", 10);
  }
  assert.equal(readmission.stopReason, "RATE_LIMITED");

  // Backing-off viewers send too few requests for the window; consecutive refused admissions still stop the shard.
  const refused = new LoadStats({ budget: 1_000, stopErrorRate: 0.1, stop429Rate: 1, now: () => now });
  for (let index = 0; index < ADMISSION_REJECTION_STOP - 1; index += 1) refused.record("live-admission", "rate_limited", 10);
  refused.record("live-admission", "ok", 10);
  for (let index = 0; index < ADMISSION_REJECTION_STOP - 1; index += 1) refused.record("live-admission", "rate_limited", 10);
  assert.equal(refused.stopReason, null, "an admitted viewer resets the count");
  refused.record("live-admission", "rate_limited", 10);
  assert.equal(refused.stopReason, "ADMISSION_RATE_LIMITED");

  const aged = new LoadStats({ budget: 1_000, stopErrorRate: 0.1, stop429Rate: 0.5, now: () => now });
  for (let index = 0; index < 40; index += 1) aged.record("live-updates", "server_error", 10);
  now = 31_000;
  for (let index = 0; index < 60; index += 1) aged.record("live-updates", "ok", 10);
  assert.equal(aged.stopReason, null, "errors older than 30 s leave the window");

  const budget = new LoadStats({ budget: 2, stopErrorRate: 0.1, stop429Rate: 0.5 });
  assert.equal(budget.reserve(), true);
  assert.equal(budget.reserve(), true);
  assert.equal(budget.reserve(), false);
  assert.equal(budget.stopReason, "REQUEST_BUDGET");
});

test("the cookie jar keeps name=value pairs and drops cleared cookies", () => {
  const jar = new CookieJar();
  jar.store(new Headers([["set-cookie", "a=1; Path=/; HttpOnly; Secure"], ["set-cookie", "b=2; Max-Age=90"]]));
  assert.equal(jar.header(), "a=1; b=2");
  jar.store(new Headers([["set-cookie", "a=; Max-Age=0; Path=/"]]));
  assert.equal(jar.header(), "b=2");
});

test("the requester sends trusted-client headers, never follows redirects and records no body", async () => {
  const calls = [];
  const stats = new LoadStats({ budget: 10, stopErrorRate: 0.5, stop429Rate: 1 });
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ error: "Rate limit provider unavailable" }), { status: 503, headers: { "set-cookie": "s=1" } });
  };
  const request = createRequester({ origin: STAGING_ORIGIN, stats, fetchImpl, signal: new AbortController().signal });
  const jar = new CookieJar();
  const result = await request("live-admission", "POST", "/api/live-admission", { body: { vendorId: "v" }, jar });
  assert.equal(result.outcome, "rate_limit_provider_unavailable");
  assert.equal(result.json, null);
  assert.equal(calls[0].url, `${STAGING_ORIGIN}/api/live-admission`);
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal(calls[0].init.headers.Origin, STAGING_ORIGIN);
  assert.equal(calls[0].init.headers["X-CelebrateDeal-Client"], "web");
  assert.equal(jar.header(), "s=1");
  await assert.rejects(request("checkout", "POST", "https://api.payuni.com.tw/api/upp"), /left the load test target/u);
  assert.equal(calls.length, 1);
  const json = JSON.stringify(stats.toJSON());
  assert.doesNotMatch(json, /vendorId|Rate limit provider|s=1/u);
});

test("a retryable 503 is temporary unavailability and a failed answer leaves log-search details without secrets", async () => {
  const stats = new LoadStats({ budget: 10, stopErrorRate: 0.5, stop429Rate: 1, now: () => Date.UTC(2026, 11, 12, 3, 4, 5) });
  const answers = [
    () => new Response(JSON.stringify({ error: "Playback temporarily unavailable", retryable: true }), { status: 503, headers: { "x-vercel-id": "hkg1::iad1::abcde-1765508645-0123456789ab", "set-cookie": "secret=1" } }),
    () => new Response("boom", { status: 500, headers: { "x-vercel-id": "bad id with spaces" } }),
    () => new Response("{}", { status: 200, headers: { "x-vercel-id": "iad1::ok" } }),
  ];
  const fetchImpl = async () => answers.shift()();
  const request = createRequester({ origin: STAGING_ORIGIN, stats, fetchImpl, signal: new AbortController().signal });
  const jar = new CookieJar();
  const busy = await request("live-admission", "POST", "/api/live-admission?token=SECRET", { body: { vendorId: "v" }, jar });
  assert.equal(busy.outcome, "temporarily_unavailable");
  assert.equal((await request("live-admission", "POST", "/api/live-admission", { jar })).outcome, "server_error");
  assert.equal((await request("live-admission", "POST", "/api/live-admission", { jar })).outcome, "ok");
  assert.deepEqual(stats.serverErrorSamples, [
    { at: "2026-12-12T03:04:05.000Z", path: "/api/live-admission", status: 503, requestId: "hkg1::iad1::abcde-1765508645-0123456789ab", outcome: "temporarily_unavailable" },
    { at: "2026-12-12T03:04:05.000Z", path: "/api/live-admission", status: 500, requestId: null, outcome: "server_error" },
  ]);
  const json = JSON.stringify(stats.serverErrorSamples);
  assert.doesNotMatch(json, /SECRET|secret=1|cookie|vendorId/iu);

  const report = buildReport([shardReceipt(0, 1, { "live-admission": { values: Array(100).fill(50), outcomes: { ok: 97, temporarily_unavailable: 3 } } }, { serverErrorSamples: stats.serverErrorSamples })]);
  assert.equal(report.totals.temporarilyUnavailable, 3);
  assert.equal(report.failures.includes("SERVER_ERROR_RATE"), false, "retryable 503 is not a server error");
  assert.equal(report.totals.serverErrorRate, 0);
  assert.equal(report.serverErrorSamples[0].shard, 0);
  const markdown = renderMarkdown(report);
  assert.match(markdown, /2026-12-12T03:04:05\.000Z \| 0 \| \/api\/live-admission \| 503 \| temporarily_unavailable \| hkg1::iad1/u);
  assert.doesNotMatch(markdown, /SECRET|secret=1/u);
});

test("a busy live-interactions question (503, code busy, retryable) is temporary unavailability, not a server error (A14-01)", async () => {
  const stats = new LoadStats({ budget: 10, stopErrorRate: 0.5, stop429Rate: 1 });
  const answers = [
    () => new Response(JSON.stringify({ error: "Interaction busy, retry", code: "busy", retryable: true }), { status: 503, headers: { "retry-after": "1" } }),
    // The pre-A14-01 answer had no `retryable`: it stays a server error so the gap can never hide again.
    () => new Response(JSON.stringify({ error: "Interaction busy, retry", code: "busy" }), { status: 503 }),
  ];
  const fetchImpl = async () => answers.shift()();
  const request = createRequester({ origin: STAGING_ORIGIN, stats, fetchImpl, signal: new AbortController().signal });
  const jar = new CookieJar();
  const body = { action: "ask_question", vendorId: "v", liveId: "l", body: "q" };
  assert.equal((await request("live-question", "POST", "/api/live-interactions", { body, jar })).outcome, "temporarily_unavailable");
  assert.equal((await request("live-question", "POST", "/api/live-interactions", { body, jar })).outcome, "server_error");
});

test("an early stop cancels requests in flight without counting them as timeouts", async () => {
  const stats = new LoadStats({ budget: 10, stopErrorRate: 0.5, stop429Rate: 1 });
  const controller = new AbortController();
  const fetchImpl = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
  });
  const request = createRequester({ origin: STAGING_ORIGIN, stats, fetchImpl, signal: controller.signal });
  const pending = request("live-updates", "GET", "/api/live-updates", { timeoutMs: 60_000 });
  controller.abort();
  assert.deepEqual(await pending, { outcome: "skipped", status: null, json: null });
  assert.deepEqual(stats.toJSON(), {});

  // Its own timeout is still a timeout. (AbortSignal.timeout does not hold the event loop open; a real socket would.)
  const keepAlive = setTimeout(() => {}, 5_000);
  const timed = createRequester({ origin: STAGING_ORIGIN, stats, fetchImpl, signal: new AbortController().signal });
  assert.equal((await timed("live-updates", "GET", "/api/live-updates", { timeoutMs: 20 })).outcome, "timeout");
  clearTimeout(keepAlive);
  assert.equal(stats.toJSON()["live-updates"].outcomes.timeout, 1);
});

test("fixtures are validated before use", () => {
  assert.equal(parseFixture(JSON.stringify(FIXTURE)).liveId, FIXTURE.liveId);
  assert.throws(() => parseFixture({ ...FIXTURE, schemaVersion: "x" }), /schema/u);
  assert.throws(() => parseFixture({ ...FIXTURE, runId: "ZZ" }), /run id/u);
  assert.throws(() => parseFixture({ ...FIXTURE, vendorId: "a/../b" }), /vendorId/u);
  assert.throws(() => parseFixture({ ...FIXTURE, liveSlug: "Bad Slug" }), /slug/u);
  assert.match(syntheticEmail("0123456789ab", "buyer", 1, 2), /^delivered\+cdlt-buyer-0123456789ab-1-2@resend\.dev$/u);
});

test("the command line rejects unknown flags and missing values", () => {
  assert.deepEqual(parseCommandLine(["plan", "--viewers", "200", "--github-output"]), { command: "plan", scenario: { viewers: 200 }, githubOutput: true });
  assert.deepEqual(parseCommandLine(["plan", "--viewers", "200", "--upstash-isolated-confirmed", "true"]).scenario, { viewers: 200, upstashIsolatedConfirmed: "true" });
  assert.throws(() => parseCommandLine(["attack"]), /command/u);
  assert.throws(() => parseCommandLine(["run", "--host", "example.com"]), /unknown argument/u);
  assert.throws(() => parseCommandLine(["run", "--target"]), /missing value/u);
  assert.throws(() => parseCommandLine(["run", "--target", "--port"]), /missing value/u);
});

function fakeServer({ healthBody = STAGING_HEALTH, healthAfter = null, admission = 200, updates = 200 } = {}) {
  const seen = [];
  let healthCalls = 0;
  const fetchImpl = async (url, init = {}) => {
    const { pathname } = new URL(url);
    seen.push({ method: init.method ?? "GET", pathname, origin: new URL(url).origin });
    const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
    if (pathname === "/api/health") {
      healthCalls += 1;
      return json(healthCalls > 1 && healthAfter ? healthAfter : healthBody);
    }
    if (pathname === "/api/live-admission") return init.method === "DELETE" ? json({ ok: true }) : json({ ok: admission === 200 }, admission, admission === 200 ? { "set-cookie": "celebratedeal_live_viewer_x=t; Path=/" } : {});
    if (pathname === "/api/live-updates") return updates === 200 ? json({ cursor: "c1", nextPollMs: 2_000, chat: { hiddenSince: 5 } }) : json({ error: "Unauthorized" }, updates);
    if (pathname === "/api/payments/checkout/admission") return json({ admissionToken: "ca1.x.y" });
    if (pathname === "/api/payments/checkout") return json({ formAction: "https://sandbox-api.payuni.com.tw/api/upp", formPayload: {} });
    return json({ ok: true });
  };
  return { seen, fetchImpl };
}

test("a shard refuses to load a deployment that is not staging", async () => {
  const server = fakeServer({ healthBody: { ok: true, deployment: { commitSha: null, vercelUrl: null }, clientIpTrust: "vercel-edge" } });
  const receipt = await runShard({ kind: "staging", origin: STAGING_ORIGIN, fixture: parseFixture(FIXTURE), shardIndex: 0, scenario: { viewers: 1, checkouts: 0, durationSeconds: 30, rampSeconds: 0 }, startAt: Date.now(), fetchImpl: server.fetchImpl });
  assert.equal(receipt.stopReason, "PREFLIGHT_NOT_A_PREVIEW_DEPLOYMENT");
  assert.deepEqual(server.seen.map((call) => call.pathname), ["/api/health"]);
  assert.equal(receipt.requests, 0);
});

test("a shard rejects a shard index outside the plan and a start too far ahead", async () => {
  const server = fakeServer();
  await assert.rejects(runShard({ kind: "staging", origin: STAGING_ORIGIN, fixture: parseFixture(FIXTURE), shardIndex: 3, scenario: { viewers: 1, checkouts: 0 }, startAt: Date.now(), fetchImpl: server.fetchImpl }), /outside the plan/u);
  const receipt = await runShard({ kind: "staging", origin: STAGING_ORIGIN, fixture: parseFixture(FIXTURE), shardIndex: 0, scenario: { viewers: 1, checkouts: 0 }, startAt: Date.now() + LIMITS.startWaitMs + 60_000, fetchImpl: server.fetchImpl });
  assert.equal(receipt.stopReason, "START_TOO_FAR");
});

test("a short shard runs viewers and buyers only against the target and never submits the payment form", { timeout: 60_000 }, async () => {
  const server = fakeServer();
  const receipt = await runShard({
    kind: "staging",
    origin: STAGING_ORIGIN,
    fixture: parseFixture(FIXTURE),
    shardIndex: 0,
    scenario: { viewers: 2, checkouts: 1, registrations: 1, durationSeconds: 30, rampSeconds: 0 },
    startAt: Date.now() - 40_000, // already late: no waiting, checkouts fire at once
    fetchImpl: server.fetchImpl,
  });
  assert.equal(receipt.stopReason, "COMPLETED");
  assert.equal(receipt.deploymentCheck, "UNCHANGED");
  assert.equal(receipt.sourceSha, SHA);
  assert.ok(receipt.lateStartMs >= 40_000);
  assert.ok(server.seen.every((call) => call.origin === STAGING_ORIGIN));
  assert.equal(server.seen.filter((call) => call.pathname === "/api/payments/checkout").length, 1);
  assert.equal(receipt.counters.viewersAdmitted, 2);
  assert.equal(receipt.counters.checkoutsPaymentFormIssued, 1);
  assert.equal(receipt.counters.registrationsAccepted, 1);
  assert.ok(receipt.endpoints["live-updates"].requests >= 2 * 10);
  assert.equal(receipt.endpoints["live-admission-release"].requests, 2);
  assert.deepEqual(receipt.sideEffects, { paymentSubmissions: 0, refundSubmissions: 0, otherHostsContacted: 0 });
  const text = JSON.stringify(receipt);
  for (const leaked of [FIXTURE.vendorId, FIXTURE.liveId, FIXTURE.productId, FIXTURE.formId, "resend.dev", "ca1.x.y", "payuni", "celebratedeal_live_viewer", "vercel.app", "dpl_"]) {
    assert.equal(text.includes(leaked), false, leaked);
  }
});

test("a shard stops when staging is redeployed under it", { timeout: 30_000 }, async () => {
  const server = fakeServer({ healthAfter: REDEPLOYED_HEALTH });
  const started = Date.now();
  const receipt = await runShard({
    kind: "staging", origin: STAGING_ORIGIN, fixture: parseFixture(FIXTURE), shardIndex: 0,
    scenario: { viewers: 2, checkouts: 0, durationSeconds: 120, rampSeconds: 0 }, startAt: Date.now(), fetchImpl: server.fetchImpl, healthRecheckMs: 500,
  });
  assert.equal(receipt.stopReason, "DEPLOYMENT_CHANGED");
  assert.equal(receipt.deploymentCheck, "CHANGED");
  assert.ok(Date.now() - started < 10_000, "stopped long before the 120 s duration");
  assert.equal(buildReport([receipt]).verdict, "INCONCLUSIVE");
});

test("a pass that is refused right after each admission backs off instead of spinning", { timeout: 60_000 }, async () => {
  const server = fakeServer({ updates: 401 });
  const receipt = await runShard({
    kind: "staging", origin: STAGING_ORIGIN, fixture: parseFixture(FIXTURE), shardIndex: 0,
    scenario: { viewers: 1, checkouts: 0, durationSeconds: 30, rampSeconds: 0 }, startAt: Date.now(), fetchImpl: server.fetchImpl,
  });
  // Admit and poll at once, then retry after 5, 10 and 20 s: a handful of requests in 30 s, not thousands.
  const admissions = server.seen.filter((call) => call.pathname === "/api/live-admission" && call.method === "POST").length;
  assert.ok(admissions >= 3 && admissions <= 6, String(admissions));
  assert.equal(server.seen.filter((call) => call.pathname === "/api/live-updates").length, admissions);
  assert.equal(receipt.counters.viewersAdmitted, 1);
});

test("a shard whose admissions are all rate limited backs off and stops instead of polling on", { timeout: 30_000 }, async () => {
  const server = fakeServer({ admission: 429 });
  const started = Date.now();
  const receipt = await runShard({
    kind: "staging", origin: STAGING_ORIGIN, fixture: parseFixture(FIXTURE), shardIndex: 0,
    scenario: { viewers: 12, checkouts: 0, durationSeconds: 120, rampSeconds: 0 }, startAt: Date.now(), fetchImpl: server.fetchImpl,
  });
  assert.equal(receipt.stopReason, "ADMISSION_RATE_LIMITED");
  assert.ok(Date.now() - started < 25_000);
  // Refused viewers never poll, report usage or release a pass they do not hold.
  assert.deepEqual(server.seen.filter((call) => call.pathname !== "/api/health" && call.pathname !== "/api/live-admission"), []);
  const refusedAdmissions = receipt.endpoints["live-admission"].outcomes.rate_limited;
  assert.ok(refusedAdmissions >= ADMISSION_REJECTION_STOP && refusedAdmissions <= ADMISSION_REJECTION_STOP + 12, String(refusedAdmissions));
  assert.deepEqual(
    { started: receipt.counters.viewersStarted, admitted: receipt.counters.viewersAdmitted, notAdmitted: receipt.counters.viewersNotAdmitted },
    { started: 12, admitted: 0, notAdmitted: 12 },
  );
  const report = buildReport([receipt]);
  assert.equal(report.verdict, "INCONCLUSIVE");
  assert.ok(report.doubts.includes("SHARD_0_ADMISSION_RATE_LIMITED") && report.doubts.includes("NO_VIEWER_ADMITTED"));
});

function shardReceipt(index, count, endpoints, overrides = {}) {
  const histogram = (values) => {
    const h = new LatencyHistogram();
    for (const value of values) h.record(value);
    return h.toJSON();
  };
  const built = {};
  for (const [label, { values, outcomes }] of Object.entries(endpoints)) {
    built[label] = { requests: values.length, outcomes: { ...Object.fromEntries(["ok", "redirect", "bad_request", "unauthorized", "forbidden", "not_found", "conflict", "client_other", "rate_limited", "rate_limit_provider_unavailable", "temporarily_unavailable", "server_error", "edge_blocked", "timeout", "network"].map((key) => [key, 0])), ok: values.length, ...outcomes }, histogram: histogram(values) };
  }
  return {
    schemaVersion: "celebratedeal-staging-load-test/v1", kind: "shard", target: "staging", runId: "0123456789ab", sourceSha: SHA,
    shard: { index, count }, scenario: parseScenario({}), startedAt: "2026-12-12T00:00:00.000Z", lateStartMs: 0, stopReason: "COMPLETED", deploymentCheck: "UNCHANGED",
    counters: { viewersStarted: 10, viewersAdmitted: 10 }, endpoints: built, sideEffects: { paymentSubmissions: 0, refundSubmissions: 0 },
    ...overrides,
  };
}

test("the report passes, fails and doubts on the documented rules", () => {
  const fast = { "live-updates": { values: Array(100).fill(120) }, checkout: { values: Array(10).fill(900) } };
  const pass = buildReport([shardReceipt(0, 2, fast), shardReceipt(1, 2, fast)]);
  assert.equal(pass.verdict, "PASS");
  assert.equal(pass.totals.requests, 220);
  assert.equal(pass.endpoints["live-updates"].latencyMs.p95, 120);

  const slow = buildReport([shardReceipt(0, 1, { "live-updates": { values: Array(100).fill(2_400) } })]);
  assert.equal(slow.verdict, "FAIL");
  assert.deepEqual(slow.failures, ["P95_live-updates"]);

  const provider = buildReport([shardReceipt(0, 1, { "live-admission": { values: Array(10).fill(50), outcomes: { ok: 9, rate_limit_provider_unavailable: 1 } } })]);
  assert.ok(provider.failures.includes("RATE_LIMIT_PROVIDER_UNAVAILABLE"));

  const errors = buildReport([shardReceipt(0, 1, { "live-updates": { values: Array(100).fill(50), outcomes: { ok: 97, server_error: 3 } } })]);
  assert.deepEqual(errors.failures, ["SERVER_ERROR_RATE", "SERVER_ERRORS_live-updates"]);

  // Two failed admissions among many polls: the total stays under 1 %, the endpoint does not.
  const admissions = buildReport([shardReceipt(0, 1, {
    "live-updates": { values: Array(1_000).fill(50) },
    "live-admission": { values: Array(100).fill(80), outcomes: { ok: 98, server_error: 2 } },
  })]);
  assert.equal(admissions.totals.serverErrorRate < 0.01, true);
  assert.deepEqual(admissions.failures, ["SERVER_ERRORS_live-admission"]);
  const single = buildReport([shardReceipt(0, 1, { "live-admission": { values: Array(30).fill(80), outcomes: { ok: 29, server_error: 1 } } })]);
  assert.equal(single.failures.includes("SERVER_ERRORS_live-admission"), false, "one failure is noise");

  // A15-01: a few retryable 503s are not server errors; a flood of them fails on its own threshold.
  const busy = buildReport([shardReceipt(0, 1, {
    "live-updates": { values: Array(3_000).fill(50) },
    "live-admission": { values: Array(300).fill(80), outcomes: { ok: 295, temporarily_unavailable: 5 } },
  })]);
  assert.equal(busy.totals.temporarilyUnavailable, 5);
  assert.equal(busy.totals.serverErrorRate, 0);
  assert.deepEqual(busy.failures, []);
  assert.equal(busy.verdict, "PASS");
  const flooded = buildReport([shardReceipt(0, 1, {
    "live-updates": { values: Array(3_000).fill(50) },
    "live-admission": { values: Array(100).fill(80), outcomes: { ok: 90, temporarily_unavailable: 10 } },
  })]);
  assert.deepEqual(flooded.failures, ["TEMPORARILY_UNAVAILABLE_live-admission"]);
  assert.equal(flooded.totals.serverErrorRate, 0);
  const floodedAll = buildReport([shardReceipt(0, 1, { "live-admission": { values: Array(100).fill(80), outcomes: { ok: 95, temporarily_unavailable: 5 } } })]);
  assert.deepEqual(floodedAll.failures, ["TEMPORARILY_UNAVAILABLE_RATE", "TEMPORARILY_UNAVAILABLE_live-admission"]);
  const oneBusy = buildReport([shardReceipt(0, 1, { "live-admission": { values: Array(10).fill(80), outcomes: { ok: 9, temporarily_unavailable: 1 } } })]);
  assert.equal(oneBusy.failures.includes("TEMPORARILY_UNAVAILABLE_live-admission"), false, "one busy answer is noise");
  // Real 500s still count as server errors next to the busy ones.
  const mixed = buildReport([shardReceipt(0, 1, {
    "live-updates": { values: Array(3_000).fill(50) },
    "live-admission": { values: Array(300).fill(80), outcomes: { ok: 291, temporarily_unavailable: 5, server_error: 4 } },
  })]);
  assert.deepEqual(mixed.failures, ["SERVER_ERRORS_live-admission"]);
  assert.equal(mixed.totals.serverErrorRate, 0.0012);

  const missing = buildReport([shardReceipt(0, 3, fast)]);
  assert.equal(missing.verdict, "INCONCLUSIVE");
  assert.ok(missing.doubts.includes("SHARD_MISSING"));

  const limited = buildReport([shardReceipt(0, 1, fast, { stopReason: "RATE_LIMITED" })]);
  assert.deepEqual(limited.doubts, ["SHARD_0_RATE_LIMITED"]);
  const preflight = buildReport([shardReceipt(0, 1, {}, { stopReason: "PREFLIGHT_NOT_A_PREVIEW_DEPLOYMENT" })]);
  assert.equal(preflight.verdict, "INCONCLUSIVE");
  assert.equal(buildReport([]).verdict, "INCONCLUSIVE");
  assert.equal(buildReport([shardReceipt(0, 1, fast)], { expectedShards: 2 }).verdict, "INCONCLUSIVE");

  // Late runners: one shard's full load ends before another's begins.
  const at = (seconds) => new Date(Date.parse("2026-12-12T00:00:00.000Z") + seconds * 1_000).toISOString();
  const lateBy = (seconds) => shardReceipt(1, 2, fast, { startedAt: at(seconds), lateStartMs: seconds * 1_000 });
  assert.equal(buildReport([shardReceipt(0, 2, fast), lateBy(20)]).verdict, "PASS", "20 s late out of 180 s still overlaps");
  const apart = buildReport([shardReceipt(0, 2, fast), lateBy(150)]);
  assert.equal(apart.verdict, "INCONCLUSIVE");
  assert.deepEqual(apart.doubts, ["SHARD_1_LATE_START", "PEAKS_NOT_OVERLAPPING"]);
  assert.equal(apart.shards.peakOverlapMs, 30_000);

  // Another deployment answered, or nobody could tell.
  assert.deepEqual(buildReport([shardReceipt(0, 1, fast, { deploymentCheck: "CHANGED" })]).doubts, ["SHARD_0_DEPLOYMENT_CHANGED"]);
  assert.deepEqual(buildReport([shardReceipt(0, 1, fast, { deploymentCheck: "UNVERIFIED" })]).doubts, ["SHARD_0_DEPLOYMENT_UNVERIFIED"]);
  assert.deepEqual(buildReport([shardReceipt(0, 1, fast, { stopReason: "DEPLOYMENT_CHANGED", deploymentCheck: "CHANGED" })]).doubts, ["SHARD_0_DEPLOYMENT_CHANGED"]);
  assert.deepEqual(buildReport([shardReceipt(0, 2, fast), shardReceipt(1, 2, fast, { sourceSha: "b".repeat(40) })]).doubts, ["SHARDS_RAN_DIFFERENT_COMMITS"]);

  const markdown = renderMarkdown(pass);
  assert.match(markdown, /結論：\*\*PASS\*\*/u);
  assert.match(markdown, /建立結帳（到付款頁為止）/u);
});
