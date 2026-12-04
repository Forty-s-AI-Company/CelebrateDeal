/**
 * 直播生命週期瀏覽器測試的封閉格式診斷：暱稱步驟之前就載入了影片來源時，
 * 只輸出 HTTP 狀態碼與相對時間（毫秒）；不輸出網址、Cookie、回應本文或原始錯誤文字。
 */
export type LiveLifecycleTimedStatus = { status: number; atMs: number };

const MAX_ITEMS = 4;
const MAX_MS = 999_999;

const clampMs = (value: number) => Math.max(-MAX_MS, Math.min(MAX_MS, Math.round(value)));

function list(items: readonly LiveLifecycleTimedStatus[]) {
  const safe = items
    .filter((item) => Number.isInteger(item.status) && item.status >= 100 && item.status <= 599 && Number.isFinite(item.atMs))
    .slice(0, MAX_ITEMS)
    .map((item) => `${item.status}@${clampMs(item.atMs)}`);
  return safe.length > 0 ? safe.join(",") : "-";
}

/** 測試端組出斷言訊息的第一行；格式固定，才能通過 CI reporter 的白名單。 */
export function liveLifecycleEarlySourceMessage(input: {
  profile: readonly LiveLifecycleTimedStatus[];
  source: readonly LiveLifecycleTimedStatus[];
  /** 第一個來源回應的時間減去 scheduledAt 的時間（毫秒）；負數代表開播時間前。 */
  sourceMinusScheduledMs: number | null;
}) {
  const late = input.sourceMinusScheduledMs === null || !Number.isFinite(input.sourceMinusScheduledMs)
    ? "-"
    : String(clampMs(input.sourceMinusScheduledMs));
  return `LIVE_LIFECYCLE:EARLY_SOURCE:P=${list(input.profile)}:S=${list(input.source)}:LATE=${late}`;
}

const item = "[1-5][0-9]{2}@-?[0-9]{1,6}";
const itemList = `(?:-|${item}(?:,${item}){0,${MAX_ITEMS - 1}})`;
const pattern = new RegExp(`^(?:Error: )?LIVE_LIFECYCLE:EARLY_SOURCE:P=(${itemList}):S=(${itemList}):LATE=(-|-?[0-9]{1,6})$`, "u");

export function classifyLiveLifecycleDiagnostic(value: unknown) {
  if (typeof value !== "string" || value.length > 160) return null;
  const match = pattern.exec(value);
  if (!match) return null;
  return `live_lifecycle early_source profile=${match[1]} source=${match[2]} late_ms=${match[3]}`;
}
