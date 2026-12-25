// CelebrateDeal 背景工作觸發器（Cloudflare Worker）。
// 呼叫的 job 與 scripts/scheduled-jobs-runner.mjs 的預設啟用項目一致。
// 日誌只輸出 job 名稱、HTTP 狀態與耗時；不輸出標頭、回應內容或密鑰。

export const CRON_FREQUENT = "*/5 * * * *";
export const CRON_DAILY = "22 17 * * *";
export const REQUEST_TIMEOUT_MS = 120_000;

// 不要加入 live-media、billing-cycle、data-retention（封測期間不啟用，見文件 §2）。
export const FREQUENT_JOBS = Object.freeze([
  Object.freeze({ name: "email-deliveries", path: "/api/jobs/email-deliveries" }),
  Object.freeze({ name: "line-notifications", path: "/api/cron/line-notifications" }),
  Object.freeze({ name: "webhook-retry", path: "/api/jobs/webhook-retry" }),
  Object.freeze({ name: "payment-reconcile", path: "/api/jobs/payment-reconcile" }),
  Object.freeze({ name: "stream-ready-sync", path: "/api/jobs/stream-ready-sync" }),
]);
export const DAILY_JOBS = Object.freeze([
  Object.freeze({ name: "electronic-invoices", path: "/api/jobs/electronic-invoices" }),
  Object.freeze({ name: "video-deletion-retry", path: "/api/jobs/video-deletion-retry" }),
  Object.freeze({ name: "platform-referral-tiers", path: "/api/jobs/platform-referral-tiers" }),
]);

// 停擺告警的 ping 逾時；ping 失敗不影響工作本身，也不拋錯。
export const HEARTBEAT_TIMEOUT_MS = 10_000;

// SCHEDULED_JOBS_EXCLUDE：以逗號分隔的 job 名稱，部署時從清單剔除（預設空＝全部執行）。
export function excludedJobNames(env = {}) {
  return new Set(
    String(env.SCHEDULED_JOBS_EXCLUDE ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
  );
}

export function jobsForCron(cron, env = {}) {
  let jobs = [];
  if (cron === CRON_FREQUENT) jobs = FREQUENT_JOBS;
  else if (cron === CRON_DAILY) jobs = DAILY_JOBS;
  const excluded = excludedJobNames(env);
  return excluded.size === 0 ? jobs : jobs.filter((job) => !excluded.has(job.name));
}

// 每條 cron 對應一個外部「停擺監控」的 ping 網址（Healthchecks.io 風格的 dead-man's switch）。
// 網址本身是密鑰（secret），只在這裡讀取，從不寫入日誌。
export function heartbeatUrlFor(cron, env) {
  const value = cron === CRON_FREQUENT ? env.HEARTBEAT_URL_FREQUENT : cron === CRON_DAILY ? env.HEARTBEAT_URL_DAILY : "";
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * 全部工作成功才 ping 成功網址；任何工作失敗（或設定缺漏）就 ping `/fail`。
 * 監控服務在「收到失敗 ping」或「超過寬限時間沒收到成功 ping」時通知負責人，
 * 所以 Worker 本身停擺也會被發現。沒設定網址就略過。
 */
export async function sendHeartbeat(cron, env, healthy, deps = {}) {
  const url = heartbeatUrlFor(cron, env);
  if (!url) return "skipped";
  const fetchImpl = deps.fetch ?? fetch;
  const log = deps.log ?? console.log;
  const logError = deps.logError ?? console.error;
  const target = new URL(url.toString());
  if (!healthy) target.pathname = `${target.pathname.replace(/\/+$/, "")}/fail`;
  try {
    const response = await fetchImpl(target.toString(), {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(HEARTBEAT_TIMEOUT_MS),
    });
    try {
      await response.body?.cancel();
    } catch {
      // 已讀完或已關閉
    }
    const sent = response.status >= 200 && response.status < 300;
    (sent ? log : logError)(`scheduled-heartbeat healthy=${healthy} outcome=${sent ? "sent" : "rejected"}`);
    return sent ? "sent" : "rejected";
  } catch {
    logError(`scheduled-heartbeat healthy=${healthy} outcome=network_error`);
    return "network_error";
  }
}

export function classifyStatus(status) {
  if (status >= 200 && status < 300) return "ok";
  if (status === 401 || status === 403) return "unauthorized";
  if (status >= 300 && status < 400) return "redirected";
  if (status === 404 || status === 405) return "route_missing";
  if (status === 503) return "job_reported_failure";
  return "unexpected_status";
}

export async function callJob(env, job, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const log = deps.log ?? console.log;
  const logError = deps.logError ?? console.error;
  const now = deps.now ?? Date.now;
  const started = now();
  let status = 0;
  let outcome;
  try {
    const response = await fetchImpl(new URL(job.path, env.TARGET_ORIGIN).toString(), {
      method: "POST",
      headers: { Authorization: `Bearer ${env.JOB_SECRET}`, "Cache-Control": "no-store" },
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    status = response.status;
    outcome = classifyStatus(status);
    // 釋放連線，不讀取也不記錄回應內容（可能含付款事件資訊）。
    try {
      await response.body?.cancel();
    } catch {
      // 已讀完或已關閉
    }
  } catch (error) {
    const timedOut = error && typeof error === "object" && (error.name === "TimeoutError" || error.name === "AbortError");
    outcome = timedOut ? "timeout" : "network_error";
  }
  const line = `scheduled-job name=${job.name} http=${status} outcome=${outcome} ms=${now() - started}`;
  (outcome === "ok" ? log : logError)(line);
  return { name: job.name, status, outcome };
}

export async function runScheduled(cron, env, deps = {}) {
  const log = deps.log ?? console.log;
  const logError = deps.logError ?? console.error;
  if (String(env.SCHEDULED_JOBS_PAUSED).trim().toLowerCase() === "true") {
    log("scheduled-job outcome=paused");
    return [];
  }
  if (!env.JOB_SECRET || !env.TARGET_ORIGIN) {
    logError("scheduled-job outcome=missing_configuration");
    await sendHeartbeat(cron, env, false, deps);
    return [];
  }
  const results = [];
  // 依序呼叫，避免同時佔用同一個資料庫連線池。
  for (const job of jobsForCron(cron, env)) results.push(await callJob(env, job, deps));
  if (results.length > 0) await sendHeartbeat(cron, env, results.every((r) => r.outcome === "ok"), deps);
  return results;
}

const worker = {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(event.cron, env));
  },
};

export default worker;
