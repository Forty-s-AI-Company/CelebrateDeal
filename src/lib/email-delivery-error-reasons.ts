import { EMAIL_DAILY_LIMIT_DEFERRED_CODE } from "@/lib/email-delivery-limits";

/**
 * WO-B10: `EmailDelivery.lastErrorCode` in words a merchant understands. The
 * delivery log shows only these sentences, never the raw code or the name of
 * the e-mail provider. Client-safe: no server imports.
 */
export const EMAIL_DELIVERY_UNKNOWN_ERROR_REASON = "寄送服務回報錯誤，請聯絡客服。";

const REASONS: Readonly<Record<string, string>> = {
  configuration: "寄送服務尚未完成設定，系統會自動重試；若持續發生請聯絡客服。",
  network: "寄送服務連線暫時失敗，系統會自動重試。",
  provider_rejected: "寄送服務拒絕請求。請確認收件資訊或寄送設定；永久拒絕不開放直接重試。",
  invalid_response: "寄送服務回應異常。可稍後重新排程。",
  internal: "系統處理失敗。請稍後重試，若持續發生請聯絡客服。",
  stale_delivery_lease: "先前的寄送工作中斷，系統已回收並準備重試。",
  recipient_suppressed: "收件者已退訂，此信不會寄送。",
  recipient_blacklisted: "收件者在本商家黑名單中，此信（含學員登入信）不會寄送。",
  config_superseded: "直播或模板設定已更新，舊排程不會寄送。",
  config_not_deliverable: "直播或模板設定已更新，舊排程不會寄送。",
  cutover_superseded: "提醒已改用新的通知規則寄送，舊排程不會寄送。",
  reconciliation_cancelled: "直播時間或提醒設定已更新，舊提醒不會寄送。",
  verification_superseded: "驗證已完成、連結已過期或已有新版驗證信。",
  schedule_superseded: "直播排程已更新，舊提醒不會寄送。",
  lifecycle_superseded: "直播狀態已改變（例如已開播、已結束或已開啟常青場），舊排程不會寄送。",
  sequence_superseded: "這封追銷序列信不會寄送：可能排隊太久（建立超過 6 小時未寄出）、追銷序列功能已關閉、序列已暫停或刪除、這一封或它的模板已修改、收件者已停止接收序列，或收件者報名後已購買（序列開啟「買了就停」）。",
  sequence_recipient_purchased: "收件者報名後已在你這裡買了商品，這條序列開啟了「買了就停」，所以這封和剩下的追銷序列信都不會寄送。",
  automation_step_superseded: "這封自動化延遲信不會寄送：排隊太久（建立超過 6 小時未寄出），或自動化延遲步驟功能已關閉。",
  [EMAIL_DAILY_LIMIT_DEFERRED_CODE]: "今天的寄信量已達每日上限，這封信會在明天（台灣時間 0 點後）自動寄出。這不算寄送失敗，也不會用掉重試次數。",
};

/** The merchant-facing reason for a delivery's last error code; null when there is none. */
export function describeEmailDeliveryError(code: string | null | undefined): string | null {
  if (!code) return null;
  return Object.hasOwn(REASONS, code) ? REASONS[code]! : EMAIL_DELIVERY_UNKNOWN_ERROR_REASON;
}

/** A deferral by the daily limit is shown as information, not as an error. */
export function isDailyLimitDeferral(code: string | null | undefined) {
  return code === EMAIL_DAILY_LIMIT_DEFERRED_CODE;
}
