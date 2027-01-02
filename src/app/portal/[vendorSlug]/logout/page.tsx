import type { Metadata } from "next";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { logoutStudentPortalAction } from "@/app/actions/student-portal-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { STUDENT_PORTAL_SESSION_COOKIE } from "@/lib/student-portal-auth";
import { StudentPortalSlugInput } from "@/lib/student-portal-slug";
import { resolveStudentPortalLocale } from "@/lib/student-portal-locale";
import { portalText } from "@/lib/student-portal-translations";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { robots: { index: false, follow: false } };

/**
 * Follow-up review MINOR-1: a learner whose sign-out token expired lands here
 * still signed in. The page renders a fresh token and asks once more. It reads
 * no vendor or learner data; it only checks whether this browser still holds a
 * learner-portal session cookie. The slug is only echoed back, format-checked.
 */
export default async function StudentPortalLogoutConfirmPage({ params }: { params: Promise<{ vendorSlug: string }> }) {
  // The same slug rule as logoutStudentPortalAction, which redirects here.
  const slug = StudentPortalSlugInput.safeParse((await params).vendorSlug);
  if (!slug.success) notFound();
  const vendorSlug = slug.data;
  const locale = await resolveStudentPortalLocale();
  const t = (text: string) => portalText(locale, text);
  const signedIn = Boolean((await cookies()).get(STUDENT_PORTAL_SESSION_COOKIE)?.value);
  const loginHref = `/portal/${encodeURIComponent(vendorSlug)}/login`;

  return (
    <main className="min-h-screen bg-slate-100 px-4 py-10 sm:py-16">
      <section className="mx-auto max-w-md rounded-2xl bg-white p-6 shadow-[0_8px_8px_rgba(15,23,42,0.06)] sm:p-9">
        {signedIn ? (
          <>
            <h1 className="text-2xl font-bold tracking-[-0.025em] text-slate-950">{t("確認登出")}</h1>
            <p role="alert" className="mt-4 rounded-xl bg-orange-50 p-4 text-sm leading-6 text-orange-950">
              {t("頁面停留太久，為了安全，剛才的登出沒有完成，你目前仍是登入狀態。請按下方的「安全登出」再送出一次。")}
            </p>
            <form action={logoutStudentPortalAction} className="mt-6 grid">
              <CsrfField /><input type="hidden" name="vendorSlug" value={vendorSlug} />
              <FormSubmitButton pendingChildren={t("登出中…")} pendingMessage={t("正在登出，請勿重複送出。")} className="inline-flex min-h-12 w-full items-center justify-center rounded-xl bg-slate-900 px-5 text-base font-bold text-white hover:bg-slate-800">
                {t("安全登出")}
              </FormSubmitButton>
            </form>
          </>
        ) : (
          <>
            <h1 className="text-2xl font-bold tracking-[-0.025em] text-slate-950">{t("你已經登出了")}</h1>
            <p className="mt-3 text-sm leading-6 text-slate-700">{t("這個瀏覽器目前沒有登入中的學員帳號。")}</p>
            <p className="mt-6 text-sm"><a href={loginHref} className="font-semibold text-blue-700 underline underline-offset-2">{t("回到學員登入頁")}</a></p>
          </>
        )}
      </section>
    </main>
  );
}
