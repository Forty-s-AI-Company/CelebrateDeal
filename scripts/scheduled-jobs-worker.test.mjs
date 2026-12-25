// 契約測試：Cloudflare Worker 的 cron 與 job 對應必須與 runner 一致，且日誌不含密鑰。
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import {
  SCHEDULE_DAILY,
  SCHEDULE_FREQUENT,
  SCHEDULED_JOBS,
  STAGING_ALIAS,
  UNSCHEDULED_ENDPOINTS,
} from "./scheduled-jobs-runner.mjs";
import {
  CRON_DAILY,
  CRON_FREQUENT,
  DAILY_JOBS,
  FREQUENT_JOBS,
  callJob,
  jobsForCron,
  runScheduled,
} from "../ops/cloudflare/scheduled-jobs-worker/src/index.js";

const SECRET = "test-secret-value-1234";
const env = { JOB_SECRET: SECRET, TARGET_ORIGIN: `https://${STAGING_ALIAS}`, SCHEDULED_JOBS_PAUSED: "false" };

test("cron 表達式與 runner 相同", () => {
  assert.equal(CRON_FREQUENT, SCHEDULE_FREQUENT);
  assert.equal(CRON_DAILY, SCHEDULE_DAILY);
  const toml = readFileSync(new URL("../ops/cloudflare/scheduled-jobs-worker/wrangler.toml", import.meta.url), "utf8");
  assert.ok(toml.includes(`crons = ["${CRON_FREQUENT}", "${CRON_DAILY}"]`));
  assert.ok(toml.includes(STAGING_ALIAS));
  assert.doesNotMatch(toml, /JOB_SECRET\s*=/);
});

test("job 清單等於 runner 中預設啟用（無 optInVariable）的 job", () => {
  const defaults = (cadence) =>
    SCHEDULED_JOBS.filter((job) => job.cadence === cadence && !job.optInVariable).map((job) => `${job.name} ${job.path}`);
  const worker = (jobs) => jobs.map((job) => `${job.name} ${job.path}`);
  assert.deepEqual(worker(FREQUENT_JOBS), defaults("frequent"));
  assert.deepEqual(worker(DAILY_JOBS), defaults("daily"));
  assert.deepEqual(jobsForCron("unknown"), []);
});

test("以 POST 呼叫並帶 Bearer、不跟隨轉址；日誌不含密鑰", async () => {
  const lines = [];
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(`{"leak":"${SECRET}"}`, { status: 200 });
  };
  const deps = { fetch: fetchImpl, log: (l) => lines.push(l), logError: (l) => lines.push(l) };
  const results = await runScheduled(CRON_FREQUENT, env, deps);
  assert.equal(results.length, 5);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${SECRET}`);
  assert.ok(calls[0].init.signal);
  assert.match(lines[0], /^scheduled-job name=email-deliveries http=200 outcome=ok ms=\d+$/);
  assert.ok(lines.every((line) => !line.includes(SECRET) && !line.includes("leak")));
});

test("3xx、401、網路錯誤與逾時都判為失敗且不洩漏", async () => {
  const lines = [];
  const deps = (fetchImpl) => ({ fetch: fetchImpl, log: (l) => lines.push(l), logError: (l) => lines.push(l) });
  const job = FREQUENT_JOBS[0];
  assert.equal((await callJob(env, job, deps(async () => new Response(null, { status: 302 })))).outcome, "redirected");
  assert.equal((await callJob(env, job, deps(async () => new Response(null, { status: 401 })))).outcome, "unauthorized");
  assert.equal(
    (await callJob(env, job, deps(async () => { throw new Error(`boom ${SECRET}`); }))).outcome,
    "network_error",
  );
  const timeout = Object.assign(new Error("t"), { name: "TimeoutError" });
  assert.equal((await callJob(env, job, deps(async () => { throw timeout; }))).outcome, "timeout");
  assert.ok(lines.every((line) => !line.includes(SECRET)));
});

test("暫停或缺少設定時不發出任何請求", async () => {
  let called = 0;
  const deps = {
    fetch: async () => {
      called += 1;
      return new Response(null, { status: 200 });
    },
    log: () => {},
    logError: () => {},
  };
  assert.deepEqual(await runScheduled(CRON_FREQUENT, { ...env, SCHEDULED_JOBS_PAUSED: "true" }, deps), []);
  assert.deepEqual(await runScheduled(CRON_FREQUENT, { ...env, JOB_SECRET: "" }, deps), []);
  assert.equal(called, 0);
});

test("production Worker：獨立名稱與網址、cron 與 staging 相同、不含任何密鑰", () => {
  const toml = readFileSync(new URL("../ops/cloudflare/scheduled-jobs-worker/wrangler.toml", import.meta.url), "utf8");
  const split = toml.indexOf("[env.production]");
  assert.ok(split > 0);
  const production = toml.slice(split);
  assert.match(production, /name = "celebratedeal-scheduler-production"/);
  assert.match(production, /TARGET_ORIGIN = "https:\/\/celebratedeal\.carry-digital-nomad\.in\.net"/);
  assert.ok(production.includes(`crons = ["${CRON_FREQUENT}", "${CRON_DAILY}"]`));
  assert.ok(!production.includes(STAGING_ALIAS));
  assert.doesNotMatch(toml, /(JOB_SECRET|HEARTBEAT_URL_\w+)\s*=/);
  // staging（檔案前半）維持原樣。
  const staging = toml.slice(0, split);
  assert.match(staging, /name = "celebratedeal-scheduler-staging"/);
  assert.ok(staging.includes(STAGING_ALIAS));
});

test("每個 App 的 /api/jobs 與 /api/cron 路由不是已排程就是明列為不排程", () => {
  const found = [];
  for (const group of ["jobs", "cron"]) {
    const root = new URL(`../src/app/api/${group}/`, import.meta.url);
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) found.push(`/api/${group}/${entry.name}`);
    }
  }
  const runnerKnown = new Set(SCHEDULED_JOBS.map((job) => job.path));
  const unscheduled = new Set(UNSCHEDULED_ENDPOINTS.map((e) => e.path.replace(/\/runtime-binding$/, "")));
  for (const path of found) {
    assert.ok(runnerKnown.has(path) || unscheduled.has(path), `${path} 未列入 runner 的排程或不排程清單`);
  }
  assert.ok(DAILY_JOBS.some((job) => job.path === "/api/jobs/video-deletion-retry"));
});

test("SCHEDULED_JOBS_EXCLUDE 可從清單剔除指定工作，預設不剔除", () => {
  assert.deepEqual(jobsForCron(CRON_FREQUENT, {}), FREQUENT_JOBS);
  assert.deepEqual(jobsForCron(CRON_FREQUENT, { SCHEDULED_JOBS_EXCLUDE: "" }), FREQUENT_JOBS);
  const names = jobsForCron(CRON_FREQUENT, { SCHEDULED_JOBS_EXCLUDE: " webhook-retry , x " }).map((j) => j.name);
  assert.ok(!names.includes("webhook-retry"));
  assert.equal(names.length, FREQUENT_JOBS.length - 1);
});

test("停擺告警：全部成功 ping 成功網址，任一失敗 ping /fail，網址不進日誌", async () => {
  const HB = "https://hc-ping.example.test/abc-secret-uuid";
  const lines = [];
  const pings = [];
  const make = (jobStatus) => ({
    fetch: async (url, init) => {
      if (String(url).startsWith("https://hc-ping.example.test")) {
        pings.push({ url: String(url), init });
        return new Response("OK", { status: 200 });
      }
      return new Response(null, { status: jobStatus });
    },
    log: (l) => lines.push(l),
    logError: (l) => lines.push(l),
  });
  const hbEnv = { ...env, HEARTBEAT_URL_FREQUENT: HB };
  await runScheduled(CRON_FREQUENT, hbEnv, make(200));
  assert.deepEqual(pings.map((p) => p.url), [HB]);
  assert.equal(pings[0].init.redirect, "manual");
  pings.length = 0;
  await runScheduled(CRON_FREQUENT, hbEnv, make(503));
  assert.deepEqual(pings.map((p) => p.url), [`${HB}/fail`]);
  pings.length = 0;
  // 缺少 JOB_SECRET 也算失敗。
  await runScheduled(CRON_FREQUENT, { ...hbEnv, JOB_SECRET: "" }, make(200));
  assert.deepEqual(pings.map((p) => p.url), [`${HB}/fail`]);
  pings.length = 0;
  // 沒設網址、非 https、暫停、每日 cron 沒設 HEARTBEAT_URL_DAILY 都不 ping。
  await runScheduled(CRON_FREQUENT, env, make(200));
  await runScheduled(CRON_FREQUENT, { ...hbEnv, HEARTBEAT_URL_FREQUENT: "http://insecure.example.test/x" }, make(200));
  await runScheduled(CRON_FREQUENT, { ...hbEnv, SCHEDULED_JOBS_PAUSED: "true" }, make(200));
  await runScheduled(CRON_DAILY, hbEnv, make(200));
  assert.equal(pings.length, 0);
  assert.ok(lines.every((line) => !line.includes("abc-secret-uuid") && !line.includes(SECRET)));
});

test("ping 失敗不影響工作結果也不拋錯", async () => {
  const deps = {
    fetch: async (url) => {
      if (String(url).includes("hc-ping")) throw new Error("down");
      return new Response(null, { status: 200 });
    },
    log: () => {},
    logError: () => {},
  };
  const results = await runScheduled(CRON_DAILY, { ...env, HEARTBEAT_URL_DAILY: "https://hc-ping.example.test/x" }, deps);
  assert.equal(results.length, DAILY_JOBS.length);
  assert.ok(results.every((r) => r.outcome === "ok"));
});
