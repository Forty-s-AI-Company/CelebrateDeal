import { MailCheck } from "lucide-react";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { MfaReturnField } from "@/components/mfa-return-field";
import { MFA_ENROLLMENT_EMAIL_CODE_TTL_MINUTES, type AccountEmailCodePurpose, type MfaEnrollmentEmailState } from "@/lib/mfa-enrollment-email";

function taipeiTime(value: Date) {
  return new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", hour: "2-digit", minute: "2-digit", hour12: false }).format(value);
}

const COPY: Record<AccountEmailCodePurpose, { why: string; ready: string; codeLabel: string }> = {
  mfa_enrollment: {
    why: "只知道密碼、收不到這個信箱的人，無法替你的帳號設定驗證碼 App。",
    ready: "可以開始設定。",
    codeLabel: "登記雙重驗證：Email 裡的 6 位數驗證碼",
  },
  email_change: {
    why: "只知道密碼、收不到這個信箱的人，無法把你的帳號改到別的 Email。",
    ready: "可以送出變更。",
    codeLabel: "變更登入 Email：Email 裡的 6 位數驗證碼",
  },
};

/**
 * A9-b ② (SEC-01): before an account without a factor enrols one (or, review
 * M-1, asks to change its login email), it types a code e-mailed to its
 * current login address in this same sign-in. Shared by /mfa/setup,
 * /settings/security and the login email change card; the forms are native
 * POSTs like the other enrolment steps and name only the purpose, never an
 * address (the server always uses the account's own login email).
 */
export function MfaEnrollmentEmailStep({ state, nextPath, purpose = "mfa_enrollment" }: { state: MfaEnrollmentEmailState; nextPath?: string; purpose?: AccountEmailCodePurpose }) {
  if (state.status === "not_required") return null;
  const copy = COPY[purpose];
  const headingId = `${purpose}-email-step-heading`;
  const inputId = `${purpose}-email-code`;
  const hidden = (
    <>
      <CsrfField />
      <MfaReturnField nextPath={nextPath} />
      <input type="hidden" name="purpose" value={purpose} />
    </>
  );
  if (state.status === "verified") {
    return (
      <p role="status" className="flex items-start gap-2 rounded-xl border border-emerald-100 bg-emerald-50/70 p-4 text-sm leading-6 text-emerald-900">
        <MailCheck className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <span>已確認登入 Email（{state.maskedEmail}）是你本人使用，{copy.ready}</span>
      </p>
    );
  }

  return (
    <section aria-labelledby={headingId} className="rounded-xl border border-blue-200 bg-blue-50/70 p-4">
      <h3 id={headingId} className="flex items-center gap-2 text-base font-semibold text-slate-950">
        <MailCheck className="size-5 text-blue-600" aria-hidden="true" />
        開始前：確認這是你的 Email
      </h3>
      <p className="mt-2 text-sm leading-6 text-slate-700">
        為了確定是你本人在操作，我們會寄一組 6 位數驗證碼到你目前的登入 Email（{state.maskedEmail}）。{copy.why}
      </p>
      {state.status === "code_sent" ? (
        <>
          <p className="mt-3 text-sm leading-6 text-slate-700">
            驗證碼已寄出，請在 {taipeiTime(state.expiresAt)} 前輸入，還可以輸入 {state.attemptsLeft} 次。找不到信的話，請看一下垃圾郵件匣。
          </p>
          <form action="/api/settings/security/mfa/email-code/verify" method="post" className="mt-3 grid gap-3">
            {hidden}
            <label htmlFor={inputId} className="grid gap-1.5 text-sm font-medium text-slate-700">
              {copy.codeLabel}
              <input
                id={inputId}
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
            {hidden}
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
          {hidden}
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
