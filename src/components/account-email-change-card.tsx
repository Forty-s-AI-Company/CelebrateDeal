import { requestAccountEmailChangeAction } from "@/app/actions/account-email-change-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { MfaEnrollmentEmailStep } from "@/components/mfa-enrollment-email-step";
import { StepUpMfaNotice } from "@/components/step-up-mfa-notice";
import { Card, Field } from "@/components/ui";
import { ACCOUNT_EMAIL_CHANGE_TTL_MINUTES, ACCOUNT_EMAIL_REVERT_TTL_DAYS, ACCOUNT_EMAIL_REVERT_WINDOW_NOTICE, LOGIN_EMAIL_MAX_LENGTH } from "@/lib/account-email-change-token";
import type { MfaEnrollmentEmailState } from "@/lib/mfa-enrollment-email";
import type { RecentMfaStatus } from "@/lib/recent-mfa";

/**
 * 「變更登入 Email」 on the security page. The form names no user; the action
 * takes the account from the session. Pending requests are deliberately not
 * shown here: a request for an address another account uses stores nothing,
 * so listing pending ones would reveal which addresses are taken.
 *
 * A9-b ② (review M-1): an account without a factor first types a code
 * e-mailed to its current address (`emailCode`, purpose `email_change`); the
 * form appears once this sign-in verified it. The action and the change
 * transaction check it again, so this only decides what to render.
 */
export function AccountEmailChangeCard({ currentEmail, mfaStatus, platformRole, emailCode = { status: "not_required" } }: { currentEmail: string; mfaStatus: RecentMfaStatus; platformRole: string; emailCode?: MfaEnrollmentEmailState }) {
  // Same rule as the action: a platform role always needs a recent factor
  // (enrolling first if it has none); other accounts re-verify only when they
  // have a factor and are never asked to enrol.
  const stepUp = mfaStatus === "verification_required" || (platformRole !== "none" && mfaStatus === "setup_required");
  const emailCodeReady = stepUp || emailCode.status === "not_required" || emailCode.status === "verified";
  return (
    <Card>
      <h2 className="mb-2 text-lg font-semibold text-slate-950">變更登入 Email</h2>
      <p className="mb-4 text-sm text-slate-500">目前的登入 Email：<strong className="break-all font-semibold text-slate-700">{currentEmail}</strong></p>
      {stepUp ? <div className="mb-4"><StepUpMfaNotice status={mfaStatus} nextPath="/settings/security" operation="變更登入 Email" /></div> : null}
      {stepUp ? null : <div className="mb-4 empty:hidden"><MfaEnrollmentEmailStep state={emailCode} purpose="email_change" /></div>}
      {emailCodeReady ? <form action={requestAccountEmailChangeAction} className="grid gap-4">
        <CsrfField />
        <Field label="新的 Email" name="newEmail" type="email" autoComplete="email" maxLength={LOGIN_EMAIL_MAX_LENGTH} placeholder="name@example.com" required />
        <Field label="目前密碼" name="currentPassword" type="password" autoComplete="current-password" required />
        <p className="text-xs text-slate-500">我們會寄驗證連結到新的 Email（{ACCOUNT_EMAIL_CHANGE_TTL_MINUTES} 分鐘內有效），並通知目前的 Email；通知信附有「不是我操作，還原 Email」連結，變更完成後 {ACCOUNT_EMAIL_REVERT_TTL_DAYS} 天內可用。開啟驗證連結後才會變更，所有裝置也會登出，之後請用新的 Email 登入。</p>
        <p className="text-xs text-slate-500">{ACCOUNT_EMAIL_REVERT_WINDOW_NOTICE}。</p>
        <FormSubmitButton
          pendingChildren="寄送中…"
          pendingMessage="正在送出變更登入 Email 的要求，請勿重複送出。"
          className="h-10 rounded-md bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-dark"
        >
          寄送驗證信到新的 Email
        </FormSubmitButton>
      </form> : null}
    </Card>
  );
}
