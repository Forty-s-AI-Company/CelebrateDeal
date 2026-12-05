import { MailCheck } from "lucide-react";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { MfaReturnField } from "@/components/mfa-return-field";
import { MFA_ENROLLMENT_EMAIL_CODE_TTL_MINUTES, type MfaEnrollmentEmailState } from "@/lib/mfa-enrollment-email";

function taipeiTime(value: Date) {
  return new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", hour: "2-digit", minute: "2-digit", hour12: false }).format(value);
}

/**
 * A9-b ② (SEC-01): before an account without a factor sees a QR code, it
 * types a code e-mailed to its login address in this same sign-in. Shared by
 * /mfa/setup and /settings/security; both forms are native POSTs like the
 * other enrolment steps, and neither carries an address (the server always
 * uses the account's own login email).
 */
export function MfaEnrollmentEmailStep({ state, nextPath }: { state: MfaEnrollmentEmailState; nextPath?: string }) {
  if (state.status === "not_required") return null;
  if (state.status === "verified") {
    return (
      <p role="status" className="flex items-start gap-2 rounded-xl border border-emerald-100 bg-emerald-50/70 p-4 text-sm leading-6 text-emerald-900">
        <MailCheck className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <span>已確認登入 Email（{state.maskedEmail}）是你本人使用，可以開始設定。</span>
      </p>
    );
  }

  return (
    <section aria-labelledby="mfa-email-step-heading" className="rounded-xl border border-blue-200 bg-blue-50/70 p-4">
      <h3 id="mfa-email-step-heading" className="flex items-center gap-2 text-base font-semibold text-slate-950">
        <MailCheck className="size-5 text-blue-600" aria-hidden="true" />
        開始前：確認這是你的 Email
      </h3>
      <p className="mt-2 text-sm leading-6 text-slate-700">
        為了確定是你本人在設定，我們會寄一組 6 位數驗證碼到你的登入 Email（{state.maskedEmail}）。只知道密碼、收不到這個信箱的人，無法替你的帳號設定驗證碼 App。
      </p>
      {state.status === "code_sent" ? (
        <>
          <p className="mt-3 text-sm leading-6 text-slate-700">
            驗證碼已寄出，請在 {taipeiTime(state.expiresAt)} 前輸入，還可以輸入 {state.attemptsLeft} 次。找不到信的話，請看一下垃圾郵件匣。
          </p>
          <form action="/api/settings/security/mfa/email-code/verify" method="post" className="mt-3 grid gap-3">
            <CsrfField />
            <MfaReturnField nextPath={nextPath} />
            <label className="grid gap-1.5 text-sm font-medium text-slate-700">
              Email 裡的 6 位數驗證碼
              <input
                name="emailCode"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]{6}"
                maxLength={6}
                required
                className="h-11 rounded-md border border-border bg-white px-3 tracking-[0.2em]"
                placeholder="123456"
              />
            </label>
            <FormSubmitButton
              className="min-h-11 rounded-xl bg-blue-600 px-4 text-sm font-semibold text-white shadow-sm shadow-blue-200 transition-colors hover:bg-blue-700"
              pendingChildren="確認中…"
              pendingMessage="正在確認 Email 驗證碼。"
            >
              確認 Email 驗證碼
            </FormSubmitButton>
          </form>
          <form action="/api/settings/security/mfa/email-code/send" method="post" className="mt-2">
            <CsrfField />
            <MfaReturnField nextPath={nextPath} />
            <FormSubmitButton
              className="inline-flex min-h-11 items-center text-sm font-semibold text-blue-700 underline underline-offset-4"
              pendingChildren="重新寄送中…"
              pendingMessage="正在重新寄送 Email 驗證碼。"
            >
              沒收到？重新寄一組（舊的會失效）
            </FormSubmitButton>
          </form>
        </>
      ) : (
        <form action="/api/settings/security/mfa/email-code/send" method="post" className="mt-3 grid gap-2">
          <CsrfField />
          <MfaReturnField nextPath={nextPath} />
          <FormSubmitButton
            className="min-h-11 rounded-xl bg-blue-600 px-4 text-sm font-semibold text-white shadow-sm shadow-blue-200 transition-colors hover:bg-blue-700"
            pendingChildren="寄送中…"
            pendingMessage="正在寄送 Email 驗證碼。"
          >
            寄驗證碼到我的 Email
          </FormSubmitButton>
          <p className="text-xs leading-5 text-slate-600">驗證碼 {MFA_ENROLLMENT_EMAIL_CODE_TTL_MINUTES} 分鐘內有效，只能在這個登入畫面使用一次。</p>
        </form>
      )}
    </section>
  );
}
