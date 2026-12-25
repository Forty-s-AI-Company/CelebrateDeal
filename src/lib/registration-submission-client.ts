import { TURNSTILE_RESPONSE_FIELD } from "@/lib/turnstile-constants";

/** Shared browser transport: keep attribution payloads intact and never expose server errors. */
export async function postRegistrationSubmission(body: Record<string, unknown>): Promise<Response> {
  const response = await fetch("/api/form-submissions", {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/json", "X-CelebrateDeal-Client": "web" },
    body: JSON.stringify(body),
  });
  if (!response.ok) return response;
  // 只接受 API 明確回覆；代理錯誤頁或重新導向不能冒充報名成功。
  try {
    if (!response.redirected && /^application\/json(?:\s*;|$)/iu.test(response.headers.get("content-type") ?? "")) {
      const result: unknown = await response.clone().json();
      if (result && typeof result === "object" && "ok" in result && result.ok === true && "verificationRequired" in result && result.verificationRequired === true) return response;
    }
  } catch { /* 回應格式不符時保留欄位，不向使用者顯示伺服器內容。 */ }
  return new Response(null, { status: 503 });
}

/** `error` of the 429 that asks for the Turnstile check (src/lib/registration-human-check.ts). */
export const REGISTRATION_VERIFICATION_REQUIRED_ERROR = "Human verification required";
export const REGISTRATION_VERIFICATION_REQUIRED_MESSAGE = "這次送出還沒有確認你是真人，內容仍保留。請完成表單下方的「確認你是真人」驗證後再送出一次；如果沒有看到驗證，請稍候幾秒直接再送出，或重新整理頁面，仍無法送出時請約 10 分鐘後再試。";

/** The token the widget wrote into this form, for a JSON submission; no key when there is none. */
export function registrationTurnstilePayload(formData: FormData): { turnstileToken?: string } {
  const token = formData.get(TURNSTILE_RESPONSE_FIELD);
  return typeof token === "string" && token ? { turnstileToken: token } : {};
}

/** `error` of the 400 that asks which live the visitor is registering for. */
export const LIVE_SELECTION_REQUIRED_ERROR = "Live session selection required";
export const LIVE_SELECTION_REQUIRED_MESSAGE = "請先選擇要參加的直播場次。";
/** The same refusal on a form that shows no live to choose (a one-page site whose settings or deadline moved). */
export const LIVE_SELECTION_UNAVAILABLE_MESSAGE = "這個頁面的設定已變更或報名已截止，請重新整理後再試。";
const liveSelectionMessage = (liveChoice: boolean | undefined) => liveChoice ? LIVE_SELECTION_REQUIRED_MESSAGE : LIVE_SELECTION_UNAVAILABLE_MESSAGE;

/**
 * The message for a refusal the visitor can act on (human check, live not
 * chosen), or null for any other response. `liveChoice`: this form shows lives
 * to choose from.
 */
export async function registrationRefusalMessage(response: Response, options?: { liveChoice?: boolean }): Promise<string | null> {
  if (response.status !== 429 && response.status !== 400) return null;
  try {
    const body: unknown = await response.clone().json();
    if (!body || typeof body !== "object" || !("error" in body)) return null;
    if (response.status === 429 && body.error === REGISTRATION_VERIFICATION_REQUIRED_ERROR) return REGISTRATION_VERIFICATION_REQUIRED_MESSAGE;
    if (response.status === 400 && body.error === LIVE_SELECTION_REQUIRED_ERROR) return liveSelectionMessage(options?.liveChoice);
  } catch { /* not JSON: an ordinary refusal */ }
  return null;
}

/** Native retry of a fixed-session form that the same email already holds another session of (the registration's own browser). */
export const ALREADY_REGISTERED_RETRY_MESSAGE = "你已經報名其他場次，這次沒有更換；請查看確認信中的場次時間。";

/**
 * `fixedSessions`: the form asks for a live session. A native retry carries
 * the server's `reason` for a 409, so "already registered" is not shown as a
 * full or closed slot.
 */
export function formSubmissionErrorMessage(status?: number, options?: { fixedSessions?: boolean; liveChoice?: boolean; reason?: "already_registered" | "session_unavailable" | "verification_required" | "session_required" }) {
  if (status === 400 && options?.reason === "session_required") return liveSelectionMessage(options.liveChoice);
  if (status === 429 && options?.reason === "verification_required") return REGISTRATION_VERIFICATION_REQUIRED_MESSAGE;
  if (status === 409 && options?.reason === "already_registered") return ALREADY_REGISTERED_RETRY_MESSAGE;
  if (status === 409 && options?.fixedSessions) return "此時段已額滿或已截止，請改選其他時段";
  if (status === 429 && options?.fixedSessions) return "報名次數過多，請稍後再試";
  if (status === 400) return "請確認必填欄位與資料格式後再送出。";
  if (status === 403) return "這次送出未通過安全檢查，請稍候再試；若仍失敗，請重新開啟活動頁。";
  if (status === 429) return "送出次數太頻繁，請稍候一分鐘再試。";
  if (status === 404 || status === 503) return "這張表單目前無法接收資料，請稍後再試。";
  // 已收到 HTTP 回應時，不把伺服器拒絕或故障誤指為網路問題。
  if (status !== undefined) return "資料暫時無法送出；內容仍保留，請稍後再試。";
  return "送出失敗；內容仍保留，請檢查網路後再試。";
}

export const FORM_SUBMISSION_VERIFICATION_MESSAGE = "請到 Email 開啟確認連結；完成確認後才會列入正式名單。";
