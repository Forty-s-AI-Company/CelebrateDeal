import { changeAccountLoginEmailBySupportAction, lookupAccountForLoginEmailChangeAction } from "@/app/actions/account-login-email-support-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import {
  ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MAX_LENGTH,
  ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MIN_LENGTH,
  type AccountLoginEmailSupportTarget,
} from "@/lib/account-login-email-support";

const INPUT = "h-10 w-full rounded-md border border-border bg-white px-3 text-sm";
const NOTE_LENGTH = `${ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MIN_LENGTH}–${ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MAX_LENGTH} 字`;

const ERRORS: Record<string, string> = {
  not_found: "找不到這個登入 Email 的帳號，未做任何變更。",
  not_active: "這個帳號不是使用中狀態，未做任何變更。暫停中的帳號請依客服手冊處理。",
  self: "不能變更自己帳號的登入 Email，未做任何變更。",
  platform_role: "平台管理員帳號不能用這個工具，未做任何變更。",
  has_mfa: "這個帳號已設定兩步驟驗證，請本人通過驗證後自行變更登入 Email，未做任何變更。",
  actor_not_allowed: "你的帳號目前不能執行這個操作，未做任何變更。",
  confirmation_mismatch: "確認欄位與遮罩後的目前 Email 不一致，未做任何變更。",
  invalid_reason: `請填寫處理原因（${NOTE_LENGTH}），未做任何變更。`,
  invalid_note: `請填寫工單編號與身分核對方式（${NOTE_LENGTH}），未做任何變更。`,
  invalid_email: "新的登入 Email 格式不正確，未做任何變更。",
  email_mismatch: "兩次輸入的新登入 Email 不一致，未做任何變更。",
  same_email: "新的登入 Email 與目前相同，未做任何變更。",
  email_taken: "新的登入 Email 已被其他帳號使用或保留，未做任何變更。",
  retry: "系統忙碌，未做任何變更，請重新查詢後再試一次。",
};

function statusLabel(status: string) {
  if (status === "active") return "使用中";
  if (status === "security_hold") return "安全暫停";
  return "停用";
}

/** Why the form is not offered for this account, or null when it is. */
function blockedReason(target: AccountLoginEmailSupportTarget, ownAccount: boolean) {
  if (ownAccount) return "這是你自己的帳號，不能用這個工具變更登入 Email。";
  if (target.isPlatformAdmin) return "平台管理員帳號不能用這個工具。";
  if (target.status !== "active") return "這個帳號不是使用中狀態，不能用這個工具。";
  if (target.hasMfaFactor) return "這個帳號已設定兩步驟驗證，請本人通過驗證後自行變更登入 Email。";
  return null;
}

/**
 * A9-02 客服變更登入 Email, on the account support page. Platform admins only
 * (the page and both actions check it); only masked addresses are shown, and
 * nothing on the page holds a code, a hash or a full address.
 */
export function LoginEmailChangeSection({
  target,
  ownAccount,
  changed,
  error,
}: {
  target: AccountLoginEmailSupportTarget | null;
  ownAccount: boolean;
  changed: boolean;
  error: string | null;
}) {
  const message = changed
    ? "已變更登入 Email、停用密碼並登出該帳號所有裝置，新舊信箱都會收到通知。請對方到登入頁用「忘記密碼」（寄到新信箱）設定密碼，登入後再設定兩步驟驗證。"
    : error ? ERRORS[error] ?? ERRORS.not_found : null;
  const blocked = target ? blockedReason(target, ownAccount) : null;

  return (
    <section id="login-email-change" aria-labelledby="login-email-change-title" className="mt-8 rounded-lg border border-border bg-white p-4 sm:p-6">
      <h2 id="login-email-change-title" className="text-lg font-semibold text-slate-950">客服變更登入 Email</h2>
      <p className="mt-1 text-sm leading-6 text-slate-600">
        給登入信箱已經收不到信、而且沒有設定兩步驟驗證的使用中帳號。依客服手冊確認本人身分後才能操作；會把登入 Email 改成新信箱、停用密碼、登出所有裝置、作廢未完成的變更與還原連結，並寄沒有連結的通知到新舊信箱；對方之後只能用「忘記密碼」從新信箱重新設定密碼。不能用在自己的帳號、平台管理員帳號或已設定兩步驟驗證的帳號。
      </p>
      {message ? <p role={changed ? "status" : "alert"} className={`mt-4 rounded-md px-3 py-2 text-sm ${changed ? "bg-emerald-50 text-emerald-700" : "bg-red-50 text-red-700"}`}>{message}</p> : null}

      <form action={lookupAccountForLoginEmailChangeAction} className="mt-4 grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
        <CsrfField />
        <label className="grid gap-1 text-sm text-slate-700">
          <span className="font-semibold">目前的登入 Email</span>
          <input type="email" name="email" required autoComplete="off" maxLength={254} className={INPUT} />
        </label>
        <FormSubmitButton
          pendingChildren="查詢中…"
          pendingMessage="正在查詢帳號。"
          className="h-10 rounded-md border border-border px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50"
        >
          查詢帳號
        </FormSubmitButton>
      </form>

      {target ? (
        <div className="mt-6 grid gap-4 border-t border-border pt-4">
          <dl className="grid gap-2 text-sm sm:grid-cols-2">
            <div><dt className="text-slate-500">目前登入 Email（遮罩）</dt><dd className="font-mono text-slate-900">{target.maskedEmail}</dd></div>
            <div><dt className="text-slate-500">帳號 ID</dt><dd className="break-all font-mono text-slate-900">{target.userId}</dd></div>
            <div><dt className="text-slate-500">狀態</dt><dd className="text-slate-900">{statusLabel(target.status)}{target.isPlatformAdmin ? "（平台管理員）" : ""}</dd></div>
            <div><dt className="text-slate-500">兩步驟驗證</dt><dd className="text-slate-900">{target.hasMfaFactor ? "已設定" : "未設定"}</dd></div>
          </dl>
          {blocked ? (
            <p role="alert" className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900">{blocked}</p>
          ) : (
            <form action={changeAccountLoginEmailBySupportAction} className="grid gap-3">
              <CsrfField />
              <input type="hidden" name="userId" value={target.userId} />
              <label className="grid gap-1 text-sm text-slate-700">
                <span className="font-semibold">新的登入 Email</span>
                <input type="email" name="newEmail" required autoComplete="off" maxLength={320} spellCheck={false} className={INPUT} />
              </label>
              <label className="grid gap-1 text-sm text-slate-700">
                <span className="font-semibold">再輸入一次新的登入 Email</span>
                <input type="email" name="newEmailRepeat" required autoComplete="off" maxLength={320} spellCheck={false} className={INPUT} />
              </label>
              <label className="grid gap-1 text-sm text-slate-700">
                <span className="font-semibold">處理原因（會寫入稽核紀錄，不要填完整 Email、密碼或驗證碼）</span>
                <textarea
                  name="reason"
                  required
                  minLength={ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MIN_LENGTH}
                  maxLength={ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MAX_LENGTH}
                  rows={3}
                  className="w-full rounded-md border border-border bg-white px-3 py-2 text-sm"
                />
              </label>
              <label className="grid gap-1 text-sm text-slate-700">
                <span className="font-semibold">工單編號與身分核對方式（會寫入稽核紀錄，只寫比對了哪些項目，不寫完整個資）</span>
                <textarea
                  name="verificationNote"
                  required
                  minLength={ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MIN_LENGTH}
                  maxLength={ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MAX_LENGTH}
                  rows={3}
                  className="w-full rounded-md border border-border bg-white px-3 py-2 text-sm"
                />
              </label>
              <label className="grid gap-1 text-sm text-slate-700">
                <span className="font-semibold">請輸入上方遮罩後的目前 Email 確認：<span className="font-mono">{target.maskedEmail}</span></span>
                <input type="text" name="confirmation" required autoComplete="off" spellCheck={false} className={INPUT} />
              </label>
              <FormSubmitButton
                pendingChildren="變更中…"
                pendingMessage="正在變更登入 Email，請勿重複送出。"
                className="h-10 rounded-md bg-red-600 px-4 text-sm font-semibold text-white hover:bg-red-700"
              >
                確認身分後變更登入 Email
              </FormSubmitButton>
            </form>
          )}
        </div>
      ) : null}
    </section>
  );
}
