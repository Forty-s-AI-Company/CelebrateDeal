import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  PAYUNI_GUARD_DEFAULTS,
  PAYUNI_LOCAL_RATE_LIMIT_CODE,
  PayuniRateLimitError,
  admitPayuniNavigation,
  createPayuniRateGuard,
  defaultPayuniGuardStatePath,
  isPayuniUrl,
  watchPayuniResponses,
} from "./lib/payuni-rate-guard.mjs";

function fixture(options = {}) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "payuni-guard-"));
  const statePath = path.join(directory, "nested", "state.json");
  const clock = { at: 1_800_000_000_000 };
  const waits = [];
  const make = (extra = {}) => createPayuniRateGuard({
    statePath,
    env: {},
    now: () => clock.at,
    wait: async (milliseconds) => { waits.push(milliseconds); clock.at += milliseconds; },
    ...options,
    ...extra,
  });
  return { directory, statePath, clock, waits, make, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

test("defaults match the agreed budget and the state file lives outside the repo", () => {
  assert.deepEqual({ ...PAYUNI_GUARD_DEFAULTS }, { minIntervalMs: 5_000, maxPerRun: 20, maxPerHour: 60, cooldownMs: 3_600_000 });
  assert.equal(defaultPayuniGuardStatePath({}), path.join(os.homedir(), ".celebratedeal", "payuni-rate-guard.json"));
  const f = fixture();
  try {
    const guard = createPayuniRateGuard({ statePath: f.statePath, env: {} });
    assert.equal(guard.config.minIntervalMs, 5_000);
    assert.equal(guard.config.maxPerRun, 20);
    assert.equal(guard.config.maxPerHour, 60);
    assert.equal(guard.config.cooldownMs, 3_600_000);
  } finally { f.cleanup(); }
});

test("the first request passes at once and the next one waits for the minimum interval", async () => {
  const f = fixture();
  try {
    const guard = f.make();
    await guard.beforeRequest("a");
    assert.deepEqual(f.waits, []);
    f.clock.at += 1_000;
    await guard.beforeRequest("b");
    assert.deepEqual(f.waits, [4_000]);
    f.clock.at += 10_000;
    await guard.beforeRequest("c");
    assert.deepEqual(f.waits, [4_000]);
    assert.equal(guard.runCount, 3);
  } finally { f.cleanup(); }
});

test("a second run right after the first is spaced out through the state file", async () => {
  const f = fixture();
  try {
    await f.make().beforeRequest("run-1");
    f.clock.at += 2_000;
    await f.make().beforeRequest("run-2");
    assert.deepEqual(f.waits, [3_000]);
  } finally { f.cleanup(); }
});

test("the per-run cap stops before sending", async () => {
  const f = fixture();
  try {
    const guard = f.make({ maxPerRun: 3 });
    for (let index = 0; index < 3; index += 1) await guard.beforeRequest("x");
    await assert.rejects(() => guard.beforeRequest("x"), (error) => {
      assert.ok(error instanceof PayuniRateLimitError);
      assert.equal(error.code, PAYUNI_LOCAL_RATE_LIMIT_CODE);
      assert.equal(error.reason, "PER_RUN");
      assert.match(error.message, /PAYUNI_LOCAL_RATE_LIMIT/);
      return true;
    });
    assert.equal(guard.runCount, 3);
  } finally { f.cleanup(); }
});

test("the rolling hourly cap is shared by two guard instances and reports how long to wait", async () => {
  const f = fixture();
  try {
    const first = f.make({ maxPerHour: 4 });
    const second = f.make({ maxPerHour: 4 });
    await first.beforeRequest("a");
    await first.beforeRequest("b");
    await second.beforeRequest("c");
    await second.beforeRequest("d");
    await assert.rejects(() => first.beforeRequest("e"), (error) => {
      assert.equal(error.reason, "PER_HOUR");
      assert.match(error.message, /分鐘/);
      assert.ok(error.retryAfterMs > 0 && error.retryAfterMs <= 3_600_000);
      return true;
    });
    // 超過一小時後最舊的紀錄滑出視窗，又可以送出。
    f.clock.at += 3_600_001;
    await second.beforeRequest("f");
    assert.equal(second.runCount, 3);
  } finally { f.cleanup(); }
});

test("a 403 records a cooldown, throws, and blocks the next run until it expires", async () => {
  const f = fixture();
  try {
    const guard = f.make();
    await guard.beforeRequest("upp");
    assert.throws(() => guard.recordResponse(403, "upp"), (error) => {
      assert.equal(error.code, PAYUNI_LOCAL_RATE_LIMIT_CODE);
      assert.equal(error.reason, "HTTP_403");
      assert.match(error.message, /403/);
      assert.match(error.message, /60 分鐘/);
      return true;
    });
    assert.equal(guard.tripped?.reason, "HTTP_403");

    const next = f.make();
    f.clock.at += 10 * 60_000;
    await assert.rejects(() => next.beforeRequest("upp"), (error) => {
      assert.equal(error.reason, "COOLDOWN");
      assert.match(error.message, /50 分鐘/);
      return true;
    });
    assert.equal(next.runCount, 0);

    f.clock.at += 50 * 60_000 + 1;
    await next.beforeRequest("upp");
    assert.equal(next.runCount, 1);
  } finally { f.cleanup(); }
});

test("a 429 also records the cooldown, other statuses do nothing", async () => {
  const f = fixture();
  try {
    const guard = f.make();
    assert.doesNotThrow(() => guard.recordResponse(200));
    assert.doesNotThrow(() => guard.recordResponse(500));
    assert.doesNotThrow(() => guard.recordResponse(404));
    assert.throws(() => guard.recordResponse(429), (error) => error.reason === "HTTP_429");
    await assert.rejects(() => f.make().beforeRequest("x"), (error) => error.reason === "COOLDOWN");
  } finally { f.cleanup(); }
});

test("environment overrides apply but can never go below the floor", () => {
  const f = fixture();
  try {
    const raised = createPayuniRateGuard({
      statePath: f.statePath,
      env: { PAYUNI_GUARD_MIN_INTERVAL_MS: "9000", PAYUNI_GUARD_MAX_PER_RUN: "5", PAYUNI_GUARD_MAX_PER_HOUR: "7", PAYUNI_GUARD_COOLDOWN_MS: "7200000" },
    });
    assert.deepEqual({ ...raised.config, statePath: undefined },
      { minIntervalMs: 9_000, maxPerRun: 5, maxPerHour: 7, cooldownMs: 7_200_000, statePath: undefined });
    const floored = createPayuniRateGuard({
      statePath: f.statePath,
      minIntervalMs: 1,
      env: { PAYUNI_GUARD_MIN_INTERVAL_MS: "0", PAYUNI_GUARD_MAX_PER_RUN: "-3", PAYUNI_GUARD_MAX_PER_HOUR: "1", PAYUNI_GUARD_COOLDOWN_MS: "5" },
    });
    assert.equal(floored.config.minIntervalMs, 1_000, "0 is not a valid override; the option 1 is lifted to the floor");
    assert.equal(floored.config.maxPerRun, 20);
    assert.equal(floored.config.maxPerHour, 1);
    assert.equal(floored.config.cooldownMs, 60_000, "a tiny cooldown is lifted to the floor");
    const tiny = createPayuniRateGuard({ statePath: f.statePath, minIntervalMs: 1, env: { PAYUNI_GUARD_MIN_INTERVAL_MS: "5" } });
    assert.equal(tiny.config.minIntervalMs, 1_000);
  } finally { f.cleanup(); }
});

test("a corrupt or missing state file is treated as empty and is replaced atomically", async () => {
  const f = fixture();
  try {
    const guard = f.make();
    await guard.beforeRequest("fresh");
    writeFileSync(f.statePath, "{not json", "utf8");
    f.clock.at += 10_000;
    await f.make().beforeRequest("after-corrupt");
    const saved = JSON.parse(readFileSync(f.statePath, "utf8"));
    assert.equal(saved.version, 1);
    assert.deepEqual(Object.keys(saved).sort(), ["cooldownUntil", "hits", "version"]);
    assert.equal(saved.hits.length, 1);
    writeFileSync(f.statePath, JSON.stringify({ hits: ["x", null, 1], cooldownUntil: "never" }), "utf8");
    await f.make().beforeRequest("after-garbage");
  } finally { f.cleanup(); }
});

test("an unwritable state path still enforces interval, cap and cooldown inside the run", async () => {
  const f = fixture();
  try {
    const blocker = path.join(f.directory, "blocker");
    writeFileSync(blocker, "not a directory", "utf8");
    const guard = f.make({ statePath: path.join(blocker, "state.json"), maxPerRun: 2 });
    await guard.beforeRequest("a");
    assert.equal(guard.persistFailed, true);
    f.clock.at += 1_000;
    await guard.beforeRequest("b");
    assert.deepEqual(f.waits, [4_000], "the interval is still kept from the in-memory record");
    await assert.rejects(() => guard.beforeRequest("c"), (error) => error.reason === "PER_RUN");
    assert.throws(() => guard.recordResponse(429), (error) => error.reason === "HTTP_429");
    const hourly = f.make({ statePath: path.join(blocker, "state.json"), maxPerRun: 5 });
    await hourly.beforeRequest("fresh instance has no memory, so it is allowed");
  } finally { f.cleanup(); }
});

test("watchPayuniResponses records a 403 from a PayUni host only and stops the flow", () => {
  const f = fixture();
  try {
    const guard = f.make();
    const handlers = [];
    const page = { on: (event, handler) => handlers.push([event, handler]) };
    let stopped = null;
    const watch = watchPayuniResponses(page, guard, (error) => { stopped = error; });
    const [event, handler] = handlers[0];
    assert.equal(event, "response");
    handler({ url: () => "https://example.com/x", status: () => 403 });
    assert.equal(watch.tripped(), null);
    handler({ url: () => "https://sandbox-api.payuni.com.tw/api/upp", status: () => 200 });
    assert.equal(watch.tripped(), null);
    handler({ url: () => "https://sandbox-api.payuni.com.tw/api/upp", status: () => 403 });
    assert.equal(watch.tripped()?.reason, "HTTP_403");
    assert.equal(stopped?.code, PAYUNI_LOCAL_RATE_LIMIT_CODE);
    assert.equal(watchPayuniResponses(page, null).tripped(), null);
  } finally { f.cleanup(); }
});

test("admitPayuniNavigation counts navigations to PayUni, not sub-resources or other hosts", async () => {
  const f = fixture();
  try {
    const guard = f.make({ maxPerRun: 1 });
    const request = (url, navigation) => ({ url: () => url, isNavigationRequest: () => navigation });
    assert.equal(await admitPayuniNavigation(guard, request("https://sandbox-api.payuni.com.tw/app.js", false)), true);
    assert.equal(await admitPayuniNavigation(guard, request("https://example.com/", true)), true);
    assert.equal(guard.runCount, 0);
    assert.equal(await admitPayuniNavigation(guard, request("https://sandbox-api.payuni.com.tw/api/upp", true)), true);
    assert.equal(guard.runCount, 1);
    let blocked = null;
    assert.equal(await admitPayuniNavigation(guard, request("https://sandbox-api.payuni.com.tw/api/upp", true), (error) => { blocked = error; }), false);
    assert.equal(blocked?.reason, "PER_RUN");
    assert.equal(isPayuniUrl("http://www.payuni.com.tw/"), false);
    assert.equal(isPayuniUrl("https://evilpayuni.com.tw/"), false);
  } finally { f.cleanup(); }
});
