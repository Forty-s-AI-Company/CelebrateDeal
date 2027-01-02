import Link from "next/link";
import { loginAction } from "@/app/actions/auth-security-actions";
import { AnnouncementGate } from "@/components/announcement-gate";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { PublicResourceLinks } from "@/components/public-policy";
import { registrationMode } from "@/lib/registration-mode";
import { safeInternalPath } from "@/lib/safe-internal-path";

const errorMessages: Record<string, string> = {
  "1": "帳號或密碼不正確。",
  rate_limited: "登入失敗次數過多，請 15 分鐘後再試，或請平台管理員協助重設。",
  temporarily_unavailable: "登入保護服務暫時無法使用，請稍後再試。",
  no_vendor: "此帳號目前沒有可用的商家權限。",
  mfa_required: "此帳號已啟用多因子驗證，請完成驗證後繼續。",
  expired: "頁面停留太久，為了安全已經失效。請重新輸入 Email 和密碼再登入一次。",
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; revoked?: string; reset?: string; password_changed?: string; registered?: string; invited?: string; next?: string }>;
}) {
  const params = await searchParams;
  const showDemoHint = process.env.NODE_ENV !== "production";
  // Only an invitation acceptance link may ride through sign-in (#462 M1).
  const safeNext = safeInternalPath(params.next);
  const invitationNext = safeNext?.startsWith("/invitations/accept") ? safeNext : undefined;
  // Closed beta: /register shows the invite-only notice unless registration is open.
  const inviteOnlyRegistration = registrationMode() === "invite";

  return (
    <main className="grid min-h-screen place-items-center bg-background px-4">
      <section className="w-full max-w-md rounded-lg border border-border bg-white p-6 shadow-sm">
        {params.registered === "1" ? <p role="status" className="mb-4 text-sm text-slate-700">帳戶已建立，請使用剛才設定的 Email 與密碼登入。</p> : null}
        <div className="mb-6">
          <p className="text-sm font-semibold text-primary">CelebrateDeal</p>
          <h1 className="mt-2 text-2xl font-semibold text-slate-950">登入直播商務後台</h1>
          <p className="mt-2 text-sm text-slate-500">
            {showDemoHint ? "Demo 帳號：demo@celebratedeal.local / demo1234" : "請使用已開通的管理員或商家帳號登入。"}
          </p>
        </div>
        {params.revoked ? <p role="status" aria-live="polite" className="mb-4 rounded-md bg-blue-50 px-3 py-2 text-sm text-blue-700">所有登入狀態已結束，請重新登入。</p> : null}
        {params.invited ? <p role="status" aria-live="polite" className="mb-4 rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-700">帳號已建立並加入商家，請用剛設定的密碼登入。</p> : null}
        {params.reset ? <p role="status" aria-live="polite" className="mb-4 rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-700">密碼已重設，請用新密碼登入。</p> : null}
        {params.password_changed ? <p role="status" aria-live="polite" className="mb-4 rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-700">密碼已更新，所有舊的登入狀態已結束，請重新登入。</p> : null}
        {params.error ? <p role="alert" className="mb-4 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{errorMessages[params.error] ?? "登入失敗，請稍後再試。"}</p> : null}
        <form action={loginAction} className="grid gap-4">
          <CsrfField />
          {invitationNext ? <input type="hidden" name="next" value={invitationNext} /> : null}
          <label className="grid gap-1.5 text-sm font-medium text-slate-700">
            Email
            <input name="email" type="email" autoComplete="email" spellCheck={false} required defaultValue={showDemoHint ? "demo@celebratedeal.local" : ""} className="h-11 rounded-md border border-border px-3" />
          </label>
          <label className="grid gap-1.5 text-sm font-medium text-slate-700">
            密碼
            <input name="password" type="password" autoComplete="current-password" required defaultValue={showDemoHint ? "demo1234" : ""} className="h-11 rounded-md border border-border px-3" />
          </label>
          <FormSubmitButton
            pendingChildren="登入中…"
            pendingMessage="正在驗證帳號並登入，請勿重複送出。"
            className="h-11 rounded-md bg-primary text-sm font-semibold text-white hover:bg-primary-dark"
          >
            登入
          </FormSubmitButton>
        </form>
        <div className="mt-4 flex items-center justify-between text-sm">
          <Link href="/password-reset/request" className="font-semibold text-primary hover:underline">忘記密碼</Link>
          <Link href="/dashboard" className="font-medium text-slate-600 hover:text-slate-800">返回首頁</Link>
        </div>
        <div className="mt-6 border-t border-border pt-5">
          <p className="mb-3 text-center text-xs font-semibold text-slate-500">公開資訊與客服</p>
          <PublicResourceLinks compact />
        </div>
        {inviteOnlyRegistration
          ? <p className="mt-4 text-center text-sm text-slate-600">封測期間僅限受邀商家。 <Link href="/register" className="font-semibold text-primary hover:underline">受邀商家註冊</Link></p>
          : <p className="mt-4 text-center text-sm text-slate-600">第一次使用？ <Link href="/register" className="font-semibold text-primary hover:underline">建立商家工作區</Link></p>}
      </section>
      <AnnouncementGate />
    </main>
  );
}
