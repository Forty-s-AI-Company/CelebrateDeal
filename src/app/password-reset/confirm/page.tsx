import { confirmPasswordResetAction } from "@/app/actions/auth-security-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { PASSWORD_HINT, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, PASSWORD_POLICY_MESSAGES } from "@/lib/password-policy";

const errorMessages: Record<string, string> = {
  ...PASSWORD_POLICY_MESSAGES,
  mismatch: "兩次輸入的密碼不一致。",
  expired: "這個重設連結已失效，請重新申請。",
  rate_limited: "嘗試次數過多，請稍候再試。",
  temporarily_unavailable: "目前無法處理，請稍候再試。",
  form_expired: "頁面停留太久，為了安全已經失效。請重新輸入新密碼再送出一次。",
};

export default async function PasswordResetConfirmPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string; error?: string }>;
}) {
  const params = await searchParams;

  return (
    <main className="grid min-h-screen place-items-center bg-background px-4">
      <section className="w-full max-w-md rounded-lg border border-border bg-white p-6 shadow-sm">
        <div className="mb-6">
          <p className="text-sm font-semibold text-primary">CelebrateDeal</p>
          <h1 className="mt-2 text-2xl font-semibold text-slate-950">設定新密碼</h1>
          <p className="mt-2 text-sm text-slate-500">請輸入新的登入密碼；成功後所有舊的登入狀態都會失效。</p>
        </div>
        {params.error ? <p role="alert" className="mb-4 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{errorMessages[params.error] ?? "無法重設密碼。"}</p> : null}
        <form action={confirmPasswordResetAction} className="grid gap-4">
          <CsrfField />
          <input type="hidden" name="token" value={params.token ?? ""} />
          <div className="grid gap-1.5">
            <label className="grid gap-1.5 text-sm font-medium text-slate-700">
              新密碼
              <input name="password" type="password" autoComplete="new-password" minLength={PASSWORD_MIN_LENGTH} maxLength={PASSWORD_MAX_LENGTH} required aria-describedby="password-reset-hint" className="h-10 rounded-md border border-border px-3" />
            </label>
            <span id="password-reset-hint" className="text-xs font-normal text-slate-600">{PASSWORD_HINT}</span>
          </div>
          <label className="grid gap-1.5 text-sm font-medium text-slate-700">
            確認密碼
            <input name="confirmPassword" type="password" autoComplete="new-password" minLength={PASSWORD_MIN_LENGTH} maxLength={PASSWORD_MAX_LENGTH} required className="h-10 rounded-md border border-border px-3" />
          </label>
          <FormSubmitButton
            pendingChildren="更新中…"
            pendingMessage="正在更新密碼並結束舊的登入狀態，請勿重複送出。"
            className="h-10 rounded-md bg-primary text-sm font-semibold text-white hover:bg-primary-dark"
          >
            更新密碼
          </FormSubmitButton>
        </form>
      </section>
    </main>
  );
}
