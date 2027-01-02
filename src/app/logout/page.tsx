import type { Metadata } from "next";
import Link from "next/link";
import { cookies } from "next/headers";
import { logoutAction } from "@/app/actions/auth-security-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { readSessionCookieToken } from "@/lib/session-cookie";

export const metadata: Metadata = { title: "確認登出 | CelebrateDeal", robots: { index: false, follow: false } };

/**
 * Follow-up review MINOR-1: a sign-out whose CSRF token expired lands here and
 * is not yet signed out. The page renders a fresh token and asks once more.
 *
 * It is deliberately open to everyone who can still sign out (unverified MFA,
 * enrolment, beta-agreement and suspended-vendor sessions included), so it
 * uses no back-office guard and reads no account data: it only checks whether
 * this browser still holds a session cookie.
 */
export default async function LogoutConfirmPage() {
  const signedIn = Boolean(readSessionCookieToken(await cookies()));

  return (
    <main className="grid min-h-screen place-items-center bg-background px-4">
      <section className="w-full max-w-md rounded-lg border border-border bg-white p-6 shadow-sm">
        <p className="text-sm font-semibold text-primary">CelebrateDeal</p>
        {signedIn ? (
          <>
            <h1 className="mt-2 text-2xl font-semibold text-slate-950">確認登出</h1>
            <p role="alert" className="mt-4 rounded-md bg-amber-50 px-3 py-2 text-sm leading-6 text-amber-900">
              頁面停留太久，為了安全，剛才的登出沒有完成，你目前仍是登入狀態。請按下方的「登出」再送出一次。
            </p>
            <form action={logoutAction} className="mt-6 grid">
              <CsrfField />
              <FormSubmitButton
                pendingChildren="登出中…"
                pendingMessage="正在登出，請勿重複送出。"
                className="h-11 rounded-md bg-primary text-sm font-semibold text-white hover:bg-primary-dark"
              >
                登出
              </FormSubmitButton>
            </form>
          </>
        ) : (
          <>
            <h1 className="mt-2 text-2xl font-semibold text-slate-950">你已經登出了</h1>
            <p className="mt-2 text-sm leading-6 text-slate-600">這個瀏覽器目前沒有登入中的帳號。</p>
            <p className="mt-6 text-sm"><Link href="/login" className="font-semibold text-primary hover:underline">前往登入</Link></p>
          </>
        )}
      </section>
    </main>
  );
}
