export type LiveCountdownInput = Date | string | null | undefined;

function toTimestamp(value: LiveCountdownInput) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") return Date.parse(value);
  return Number.NaN;
}

/**
 * Formats a live's remaining time from two explicit inputs so the result is
 * deterministic for server rendering and unit tests.
 */
export function formatLiveCountdown(scheduledAt: LiveCountdownInput, now: LiveCountdownInput) {
  const scheduledAtMs = toTimestamp(scheduledAt);
  const nowMs = toTimestamp(now);

  if (!Number.isFinite(scheduledAtMs) || !Number.isFinite(nowMs)) return null;

  const remainingMs = scheduledAtMs - nowMs;
  if (remainingMs <= 0) return "已開始";

  const remainingMinutes = Math.ceil(remainingMs / (1000 * 60));
  const days = Math.floor(remainingMinutes / (24 * 60));
  const hours = Math.floor((remainingMinutes % (24 * 60)) / 60);
  const minutes = remainingMinutes % 60;
  const parts = [
    days > 0 ? `${days} 天` : null,
    hours > 0 ? `${hours} 小時` : null,
    minutes > 0 ? `${minutes} 分鐘` : null,
  ].filter((part): part is string => part !== null);

  return parts.join(" ");
}

/**
 * 觀眾端等候室倒數：剩餘毫秒 → 「HH:MM:SS」，超過 24 小時為「N 天 HH:MM:SS」。
 * 小於等於 0 或非有限數值一律視為 0（不會出現負數）；呼叫端在 0 時改顯示既有文字。
 * 只做格式化，時間以伺服器開播時間與 serverNow 校正後的剩餘毫秒為準。
 */
export function formatCountdownClock(remainingMs: number) {
  const total = Number.isFinite(remainingMs) ? Math.max(0, Math.floor(remainingMs / 1000)) : 0;
  const days = Math.floor(total / 86_400);
  const pad = (value: number) => String(value).padStart(2, "0");
  const clock = `${pad(Math.floor((total % 86_400) / 3_600))}:${pad(Math.floor((total % 3_600) / 60))}:${pad(total % 60)}`;
  return days > 0 ? `${days} 天 ${clock}` : clock;
}
