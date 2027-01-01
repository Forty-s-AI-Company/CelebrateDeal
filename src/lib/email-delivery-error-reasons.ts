import {
  EMAIL_DAILY_LIMIT_DEFERRED_CODE,
  EMAIL_DAILY_LIMIT_SKIPPED_CODE,
  EMAIL_MONTHLY_LIMIT_DEFERRED_CODE,
  EMAIL_MONTHLY_LIMIT_EXPIRED_CODE,
  EMAIL_MONTHLY_LIMIT_RESUMED_CODE,
  failureBeforeDailyLimitDeferral,
  isDailyLimitDeferredCode,
  isLimitDeferredCode,
  isMonthlyLimitResumedCode,
  REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE,
  underlyingDeliveryErrorCode,
} from "@/lib/email-delivery-limits";
import {
  EMAIL_PROVIDER_BOUNCED_PERMANENT_CODE,
  EMAIL_PROVIDER_BOUNCED_TEMPORARY_CODE,
  EMAIL_PROVIDER_COMPLAINED_CODE,
  EMAIL_PROVIDER_DELIVERY_DELAYED_CODE,
  EMAIL_PROVIDER_FAILED_CODE,
  EMAIL_PROVIDER_SUPPRESSED_CODE,
} from "@/lib/email-delivery-status";

/**
 * WO-B10: `EmailDelivery.lastErrorCode` in words a merchant understands. The
 * delivery log shows only these sentences, never the raw code or the name of
 * the e-mail provider. Client-safe: no server imports.
 */
export const EMAIL_DELIVERY_UNKNOWN_ERROR_REASON = "寄送服務回報錯誤，請聯絡客服。";

/**
 * How the log presents a reason (review m3):
 * - `error`: a sending problem the merchant may need to act on (red).
 * - `info`: held back by the daily or monthly limit, sent later (blue).
 * - `warning`: not sent because of one of them (orange).
 * - `neutral`: a normal outcome, e.g. replaced by newer settings or the
 *   recipient opted out; nothing went wrong (grey).
 */
export type EmailDeliveryReasonTone = "error" | "info" | "warning" | "neutral";

type Reason = { text: string; tone: EmailDeliveryReasonTone };

const error = (text: string): Reason => ({ text, tone: "error" });
const neutral = (text: string): Reason => ({ text, tone: "neutral" });

const REASONS: Readonly<Record<string, Reason>> = {
  configuration: error("寄送服務尚未完成設定，系統會自動重試；若持續發生請聯絡客服。"),
  network: error("寄送服務連線暫時失敗，系統會自動重試。"),
  provider_rejected: error("寄送服務拒絕請求。請確認收件資訊或寄送設定；永久拒絕不開放直接重試。"),
  invalid_response: error("寄送服務回應異常。可稍後重新排程。"),
  internal: error("系統處理失敗。請稍後重試，若持續發生請聯絡客服。"),
  stale_delivery_lease: error("先前的寄送工作中斷，系統已回收並準備重試。"),
  // WO-D4 (review m3): the stop list holds unsubscribes, hard bounces and
  // spam complaints alike, so the text names all three.
  recipient_suppressed: neutral("收件者在停止寄送名單中（退訂、退信或被回報為垃圾信），此信不會寄送。"),
  recipient_blacklisted: neutral("收件者在本商家黑名單中，此信（含學員登入信）不會寄送。"),
  config_superseded: neutral("直播或模板設定已更新，舊排程不會寄送。"),
  config_not_deliverable: neutral("直播或模板設定已更新，舊排程不會寄送。"),
  cutover_superseded: neutral("提醒已改用新的通知規則寄送，舊排程不會寄送。"),
  reconciliation_cancelled: neutral("直播時間或提醒設定已更新，舊提醒不會寄送。"),
  verification_superseded: neutral("驗證已完成、連結已過期或已有新版驗證信。"),
  schedule_superseded: neutral("直播排程已更新，舊提醒不會寄送。"),
  lifecycle_superseded: neutral("直播狀態已改變（例如已開播、已結束或已開啟常青場），舊排程不會寄送。"),
  session_cancelled: neutral("場次已取消，舊提醒不會寄送。"),
  session_changed: neutral("學員已改報其他場次，舊提醒不會寄送。"),
  sequence_superseded: neutral("這封追銷序列信不會寄送：可能排隊太久（建立超過 6 小時未寄出）、追銷序列功能已關閉、序列已暫停或刪除、這一封或它的模板已修改、收件者已停止接收序列，或收件者報名後已購買（序列開啟「買了就停」）。"),
  sequence_recipient_purchased: neutral("收件者報名後已在你這裡買了商品，這條序列開啟了「買了就停」，所以這封和剩下的追銷序列信都不會寄送。"),
  // B5 (#781) writes it when a delayed automation step stops on purchase; same wording as B5.
  automation_recipient_purchased: neutral("收件者報名後已在你這裡買了商品，這條自動化規則設定了「購買即停止」，所以這封和之後的延遲步驟都不會寄送。"),
  automation_step_superseded: neutral("這封自動化延遲信不會寄送：排隊太久（建立超過 6 小時未寄出），或自動化延遲步驟功能已關閉。"),
  // WO-D4: reported by the e-mail provider after the message was sent.
  [EMAIL_PROVIDER_DELIVERY_DELAYED_CODE]: { text: "收件端暫時沒有接收這封信，寄信服務會繼續嘗試送達，不需要處理。", tone: "info" },
  [EMAIL_PROVIDER_BOUNCED_TEMPORARY_CODE]: {
    text: "這封信被退回，可能是收件信箱已滿或暫時無法收信。這個地址之後的信仍會照常寄出。",
    tone: "warning",
  },
  [EMAIL_PROVIDER_BOUNCED_PERMANENT_CODE]: error("這封信被退回：收件地址不存在或無法收信。之後不會再寄到這個地址。"),
  [EMAIL_PROVIDER_COMPLAINED_CODE]: error("收件者把這封信回報為垃圾信。之後不會再寄到這個地址。"),
  // A9-05: the provider could not send it, or skipped an address on its own list.
  [EMAIL_PROVIDER_FAILED_CODE]: error("寄送服務未能寄出這封信（例如寄送額度已滿或寄送設定有問題），系統不會自動重寄。請確認寄送設定，或聯絡客服。"),
  [EMAIL_PROVIDER_SUPPRESSED_CODE]: error("寄送服務判斷這個收件地址無法寄達（先前曾退信或被回報為垃圾信），這封信沒有寄出。請確認地址是否正確。"),
  // A7-02 (SEC-09): the platform-wide cap per mailbox, not this merchant's limit.
  [REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE]: {
    text: "平台防濫用保護，這封暫未寄出。報名仍然有效；對方稍後再送出一次同樣的報名就會寄出，或可在這裡按「補寄一次」。",
    tone: "warning",
  },
  [EMAIL_DAILY_LIMIT_SKIPPED_CODE]: {
    text: "因每日上限未寄出：今天的寄信量已達上限，這封提醒過了時間就沒有意義，所以不會補寄。",
    tone: "warning",
  },
  [EMAIL_MONTHLY_LIMIT_DEFERRED_CODE]: {
    text: "本月寄信量已達方案上限，這封行銷信暫停寄送；下個月或改用較高的方案後會自動寄出，暫停超過 7 天就不再寄。",
    tone: "info",
  },
  // Recheck NIT-N3: let go, waiting its turn; there is no requeue button, so the log says it goes out by itself.
  [EMAIL_MONTHLY_LIMIT_RESUMED_CODE]: {
    text: "本月寄信量已有空間，這封行銷信已解除暫停，正在排隊，會自動寄出。",
    tone: "info",
  },
  [EMAIL_MONTHLY_LIMIT_EXPIRED_CODE]: {
    text: "本月寄信量已達方案上限，這封行銷信暫停超過 7 天，不會再寄出。",
    tone: "warning",
  },
};

/** Every code the delivery log can explain (a test keeps it in step with the codes the code base writes). */
export const EMAIL_DELIVERY_DESCRIBED_CODES: readonly string[] = [...Object.keys(REASONS), EMAIL_DAILY_LIMIT_DEFERRED_CODE];

const DEFERRAL_TEXT = "今天的寄信量已達每日上限，這封信延後寄送，會在「預計處理」的時間後自動寄出。這不算寄送失敗，也不會用掉重試次數。";

export type EmailDeliveryReason = {
  text: string;
  tone: EmailDeliveryReasonTone;
  /** For a deferred delivery that had already failed once: that earlier reason (review m4). */
  earlier?: { text: string; tone: EmailDeliveryReasonTone };
};

function reasonFor(code: string): Reason {
  return Object.hasOwn(REASONS, code) ? REASONS[code]! : error(EMAIL_DELIVERY_UNKNOWN_ERROR_REASON);
}

/**
 * The merchant-facing reason for a delivery's last error code; null when there
 * is none. A released delayed-step e-mail (review R-m1) shows only the failure
 * it carries after its release marker, and nothing while it has none.
 */
export function describeEmailDeliveryReason(code: string | null | undefined): EmailDeliveryReason | null {
  if (!code) return null;
  if (isDailyLimitDeferredCode(code)) {
    const previous = underlyingDeliveryErrorCode(failureBeforeDailyLimitDeferral(code));
    return { text: DEFERRAL_TEXT, tone: "info", ...(previous ? { earlier: reasonFor(previous) } : {}) };
  }
  const failure = underlyingDeliveryErrorCode(code);
  if (isLimitDeferredCode(code) || isMonthlyLimitResumedCode(code)) {
    const reason = reasonFor(isMonthlyLimitResumedCode(code) ? EMAIL_MONTHLY_LIMIT_RESUMED_CODE : EMAIL_MONTHLY_LIMIT_DEFERRED_CODE);
    return { ...reason, ...(failure ? { earlier: reasonFor(failure) } : {}) };
  }
  return failure ? reasonFor(failure) : null;
}

/** The reason as one sentence (kept for callers that only need the text). */
export function describeEmailDeliveryError(code: string | null | undefined): string | null {
  return describeEmailDeliveryReason(code)?.text ?? null;
}

/** A deferral by the daily limit is shown as information, not as an error. */
export function isDailyLimitDeferral(code: string | null | undefined) {
  return isDailyLimitDeferredCode(code);
}
