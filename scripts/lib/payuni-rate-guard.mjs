import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 本機 QA 腳本打 PayUni 的頻率保護。
 *
 * 背景：腳本重跑、重試或 Playwright 流程太密集時，PayUni 前面的 AWS WAF 會封鎖來源 IP
 * （HTTP 403，Server: awselb/2.0）。這個模組讓每一支會連到 PayUni 的腳本：
 *   1. 每次連線前先等到距離上一次至少 minIntervalMs（跨執行持久化，連續跑兩次也會隔開）；
 *   2. 超過單次執行上限或一小時滾動上限時，在送出前就丟錯，不連線；
 *   3. 收到 PayUni 的 403 / 429 就記下冷卻期（預設 60 分鐘），冷卻期內任何腳本都不再連線，也絕不重試。
 *
 * 狀態檔只存時間戳記、次數與冷卻截止時間；不存金鑰、訂單、交易資料或網址。
 */

export const PAYUNI_LOCAL_RATE_LIMIT_CODE = "PAYUNI_LOCAL_RATE_LIMIT";

export const PAYUNI_GUARD_DEFAULTS = Object.freeze({
  minIntervalMs: 5_000,
  maxPerRun: 20,
  maxPerHour: 60,
  cooldownMs: 60 * 60 * 1_000,
});

/** 下限：避免被誤設成 0 而等於關閉保護。 */
export const PAYUNI_GUARD_FLOORS = Object.freeze({
  minIntervalMs: 1_000,
  maxPerRun: 1,
  maxPerHour: 1,
  cooldownMs: 60_000,
});

const HOUR_MS = 60 * 60 * 1_000;
const MAX_WAIT_ROUNDS = 20;
const BLOCKING_STATUSES = new Set([403, 429]);

export class PayuniRateLimitError extends Error {
  /**
   * @param {"COOLDOWN"|"PER_RUN"|"PER_HOUR"|"HTTP_403"|"HTTP_429"|"CONTENTION"} reason
   * @param {number} retryAfterMs 0 表示本次執行內不會再開放。
   */
  constructor(reason, retryAfterMs) {
    super(describeRateLimit(reason, retryAfterMs));
    this.name = "PayuniRateLimitError";
    this.code = PAYUNI_LOCAL_RATE_LIMIT_CODE;
    this.reason = reason;
    this.retryAfterMs = Math.max(0, Math.ceil(retryAfterMs));
  }
}

function minutesText(milliseconds) {
  const minutes = Math.max(1, Math.ceil(milliseconds / 60_000));
  return `${minutes} 分鐘`;
}

function describeRateLimit(reason, retryAfterMs) {
  const head = `[${PAYUNI_LOCAL_RATE_LIMIT_CODE}] 為避免 IP 被 PayUni 封鎖，本機已在送出前停止，沒有連到 PayUni。`;
  switch (reason) {
    case "COOLDOWN":
      return `${head}PayUni 先前回應過 403/429，冷卻中，請至少再等 ${minutesText(retryAfterMs)} 再執行。`;
    case "HTTP_403":
    case "HTTP_429":
      return `${head}PayUni 回應了 ${reason === "HTTP_403" ? "403" : "429"}（疑似被封鎖或限流），已停止且不會重試；請等 ${minutesText(retryAfterMs)} 後再執行。`;
    case "PER_RUN":
      return `${head}這次執行連 PayUni 的次數已達上限，請確認腳本沒有重複執行，再重新執行。`;
    case "PER_HOUR":
      return `${head}最近一小時連 PayUni 的次數已達上限，請至少再等 ${minutesText(retryAfterMs)} 再執行。`;
    default:
      return `${head}多個腳本同時在連 PayUni，請稍後再執行。`;
  }
}

export function isPayuniHostname(hostname) {
  const host = String(hostname ?? "").toLowerCase();
  return host === "payuni.com.tw" || host.endsWith(".payuni.com.tw");
}

export function isPayuniUrl(rawUrl) {
  try {
    const url = new URL(String(rawUrl));
    return url.protocol === "https:" && isPayuniHostname(url.hostname);
  } catch {
    return false;
  }
}

export function defaultPayuniGuardStatePath(env = process.env) {
  const override = typeof env?.PAYUNI_GUARD_STATE_PATH === "string" ? env.PAYUNI_GUARD_STATE_PATH.trim() : "";
  return override !== "" ? override : path.join(os.homedir(), ".celebratedeal", "payuni-rate-guard.json");
}

function positiveInteger(value) {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === "string" && /^[0-9]{1,15}$/u.test(value.trim())) {
    const parsed = Number(value.trim());
    return parsed > 0 ? parsed : null;
  }
  return null;
}

function resolveSetting(name, option, env, envName) {
  const fromEnv = positiveInteger(env?.[envName]);
  const fromOption = positiveInteger(option);
  const value = fromEnv ?? fromOption ?? PAYUNI_GUARD_DEFAULTS[name];
  return Math.max(PAYUNI_GUARD_FLOORS[name], value);
}

function readState(statePath, nowMs) {
  const empty = { hits: [], cooldownUntil: 0 };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(statePath, "utf8"));
  } catch {
    return empty;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return empty;
  const hits = Array.isArray(parsed.hits)
    ? parsed.hits.filter((value) => typeof value === "number" && Number.isFinite(value) && value > nowMs - HOUR_MS)
    : [];
  const cooldownUntil = typeof parsed.cooldownUntil === "number" && Number.isFinite(parsed.cooldownUntil) ? parsed.cooldownUntil : 0;
  return { hits, cooldownUntil };
}

function writeState(statePath, state) {
  mkdirSync(path.dirname(statePath), { recursive: true });
  const temporary = `${statePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  const body = `${JSON.stringify({ version: 1, hits: state.hits, cooldownUntil: state.cooldownUntil })}\n`;
  try {
    writeFileSync(temporary, body, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, statePath);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* 暫存檔可能不存在。 */ }
    throw error;
  }
}

/**
 * @param {{
 *   minIntervalMs?: number, maxPerRun?: number, maxPerHour?: number, cooldownMs?: number,
 *   statePath?: string, now?: () => number, wait?: (milliseconds: number) => Promise<void>,
 *   env?: Record<string, string | undefined>,
 * }} [options]
 */
export function createPayuniRateGuard(options = {}) {
  const env = options.env ?? process.env;
  const minIntervalMs = resolveSetting("minIntervalMs", options.minIntervalMs, env, "PAYUNI_GUARD_MIN_INTERVAL_MS");
  const maxPerRun = resolveSetting("maxPerRun", options.maxPerRun, env, "PAYUNI_GUARD_MAX_PER_RUN");
  const maxPerHour = resolveSetting("maxPerHour", options.maxPerHour, env, "PAYUNI_GUARD_MAX_PER_HOUR");
  const cooldownMs = resolveSetting("cooldownMs", options.cooldownMs, env, "PAYUNI_GUARD_COOLDOWN_MS");
  const statePath = options.statePath ?? defaultPayuniGuardStatePath(env);
  const now = options.now ?? (() => Date.now());
  const wait = options.wait ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  let runCount = 0;
  let tripped = null;
  // 狀態檔寫不進去（例如 CI 的 HOME 唯讀）時，這個 process 內仍用記憶體裡的紀錄守住間隔、上限與冷卻。
  const memory = { hits: [], cooldownUntil: 0 };
  let persistFailed = false;
  const load = (current) => {
    const state = readState(statePath, current);
    for (const hit of memory.hits) if (hit > current - HOUR_MS && !state.hits.includes(hit)) state.hits.push(hit);
    state.cooldownUntil = Math.max(state.cooldownUntil, memory.cooldownUntil);
    return state;
  };
  const save = (state) => {
    memory.hits = [...state.hits];
    memory.cooldownUntil = state.cooldownUntil;
    try {
      writeState(statePath, state);
      persistFailed = false;
    } catch {
      persistFailed = true;
    }
  };

  return {
    config: Object.freeze({ minIntervalMs, maxPerRun, maxPerHour, cooldownMs, statePath }),
    /** 這次執行已經放行的連線數。 */
    get runCount() { return runCount; },
    /** 這次執行內收到 403/429 時的錯誤；沒有則 null。 */
    get tripped() { return tripped; },
    /** 最近一次寫狀態檔是否失敗（失敗時只在本次執行內生效，不會跨執行保護）。 */
    get persistFailed() { return persistFailed; },

    /**
     * 每次真的要連 PayUni 之前呼叫（導覽、表單送出、API 呼叫；不含子資源）。
     * 超過預算或冷卻中會在送出前丟 PayuniRateLimitError。
     * 呼叫端傳入的 label（例如 "upp-post"）只是方便閱讀，不寫進狀態檔。
     */
    async beforeRequest() {
      for (let round = 0; round < MAX_WAIT_ROUNDS; round += 1) {
        const current = now();
        const state = load(current);
        if (state.cooldownUntil > current) throw new PayuniRateLimitError("COOLDOWN", state.cooldownUntil - current);
        if (runCount >= maxPerRun) throw new PayuniRateLimitError("PER_RUN", 0);
        if (state.hits.length >= maxPerHour) {
          throw new PayuniRateLimitError("PER_HOUR", Math.min(...state.hits) + HOUR_MS - current);
        }
        const last = state.hits.length > 0 ? Math.max(...state.hits) : null;
        const remaining = last === null ? 0 : Math.min(minIntervalMs, minIntervalMs - (current - last));
        if (remaining > 0) {
          await wait(remaining);
          continue;
        }
        state.hits.push(current);
        save(state);
        runCount += 1;
        return;
      }
      throw new PayuniRateLimitError("CONTENTION", 0);
    },

    /**
     * 每次收到 PayUni 主機的回應就呼叫。403/429 會寫入冷卻並丟錯；其他狀態不處理。
     * 呼叫端收到錯誤後必須停止，不得重試。
     * @param {number} status
     */
    recordResponse(status) {
      if (!BLOCKING_STATUSES.has(status)) return;
      const current = now();
      const state = load(current);
      state.cooldownUntil = Math.max(state.cooldownUntil, current + cooldownMs);
      save(state);
      tripped = new PayuniRateLimitError(status === 403 ? "HTTP_403" : "HTTP_429", cooldownMs);
      throw tripped;
    },
  };
}

let defaultGuard = null;

/** 整個 process 共用一個預設 guard，讓同一次執行內的所有呼叫共用「單次執行上限」。 */
export function getDefaultPayuniRateGuard() {
  defaultGuard ??= createPayuniRateGuard();
  return defaultGuard;
}

export function isPayuniRateLimitError(error) {
  return error?.code === PAYUNI_LOCAL_RATE_LIMIT_CODE;
}

/**
 * 監看 Playwright 頁面上 PayUni 主機的回應；403/429 時記錄冷卻，並呼叫 onTrip（例如關閉 context 以停止流程）。
 * 回傳 { tripped() }，供流程在 catch 裡判斷是不是被保護停下來的。
 */
export function watchPayuniResponses(page, guard, onTrip = () => {}) {
  let trip = null;
  if (!guard) return { tripped: () => null };
  page.on("response", (response) => {
    if (trip) return;
    try {
      if (!isPayuniUrl(response.url())) return;
      guard.recordResponse(response.status(), "page-response");
    } catch (error) {
      if (!isPayuniRateLimitError(error)) return;
      trip = error;
      try { onTrip(error); } catch { /* 停止流程失敗也不能蓋掉原因。 */ }
    }
  });
  return { tripped: () => trip ?? guard.tripped };
}

/**
 * 給 route handler 用：PayUni 主機的導覽請求（含表單 POST 導覽）先過 guard；子資源不計。
 * 回傳 true 表示可以放行；guard 丟錯時回傳 false 並把錯誤交給 onBlocked。
 */
export async function admitPayuniNavigation(guard, request, onBlocked = () => {}) {
  if (!guard) return true;
  try {
    if (!isPayuniUrl(request.url()) || !request.isNavigationRequest()) return true;
    await guard.beforeRequest("navigation");
    return true;
  } catch (error) {
    if (!isPayuniRateLimitError(error)) throw error;
    try { onBlocked(error); } catch { /* 只是通知。 */ }
    return false;
  }
}
