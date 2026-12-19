import Link from "next/link";
import { redirect } from "next/navigation";
import { FormSubmitButton } from "@/components/form-submit-button";
import { parseSalesWorkspaceQuestionnaire } from "@/lib/sales-workspace";
import { PersonalizedOnboardingQuestionnaire, type QuestionnaireAnswers } from "@/components/personalized-onboarding-questionnaire";
import { completePersonalizedOnboardingAction, saveOnboardingAnswerAction, skipPersonalizedOnboardingAction } from "@/app/actions/sales-workspace-actions";
import { requireVendorManagerContext } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { CsrfField } from "@/components/csrf-field";
import { maskEmailRecipient } from "@/lib/email-delivery-pii";
import { MERCHANT_EMAIL_VERIFICATION_TTL_HOURS } from "@/lib/merchant-email-verification-token";

export default async function WelcomePage() {
  // The path brings a new merchant back here after the MFA or 封測協議 gate.
  const { auth, vendor } = await requireVendorManagerContext("/welcome");
  const preference = await getDb().userOnboardingPreference.findUnique({ where: { userId_vendorId: { userId: auth.user.id, vendorId: vendor.id } } });
  if (preference?.questionnaireDoneAt) redirect("/dashboard");
  const answers = parseSalesWorkspaceQuestionnaire(preference?.questionnaireAnswers ?? {});
  async function save(_step: number, next: QuestionnaireAnswers) { "use server"; await saveOnboardingAnswerAction(next); }
  async function complete() { "use server"; await completePersonalizedOnboardingAction(); }
  return <main className="min-h-screen bg-background px-4 py-8 sm:py-12">
    <div className="mx-auto mb-8 max-w-4xl text-center"><p className="text-sm font-semibold text-primary">CelebrateDeal</p><h1 className="mt-3 text-3xl font-bold tracking-tight text-slate-950 sm:text-4xl">歡迎加入 CelebrateDeal</h1><p className="mx-auto mt-3 max-w-2xl text-base leading-7 text-slate-600">花 60 秒告訴我們你的銷售方式，我們會替你準備最適合的工作空間。</p></div>
    {auth.user.emailVerifiedAt ? null : <p role="status" data-email-verification="pending" className="mx-auto mb-6 max-w-4xl rounded-xl border border-blue-200 bg-blue-50 p-4 text-sm leading-6 text-slate-700">我們已寄一封驗證信到 <strong className="break-all">{maskEmailRecipient(auth.user.email)}</strong>，請在 {MERCHANT_EMAIL_VERIFICATION_TTL_HOURS} 小時內開啟信中的連結完成驗證。幾分鐘內沒收到，請先查看垃圾郵件匣；還是沒有的話，可以到「<Link href="/verify-email" className="font-semibold text-blue-700 hover:underline">驗證 Email</Link>」頁重新寄送。</p>}
    <PersonalizedOnboardingQuestionnaire initialStep={Math.min(preference?.questionnaireStep ?? 0, 3)} initialAnswers={answers} saveAnswer={save} complete={complete} />
    <form action={skipPersonalizedOnboardingAction} className="mx-auto mt-5 max-w-4xl text-center"><CsrfField /><FormSubmitButton pendingChildren="處理中…" pendingMessage="正在處理，請勿重複送出。" className="min-h-11 rounded-lg px-4 text-sm font-semibold text-slate-600 underline underline-offset-4 hover:text-slate-950">稍後再填</FormSubmitButton><p className="mt-1 text-sm text-slate-700">我們會先替你建立一個預設專案，之後可從「上線導引」重新開始填寫問卷。</p></form>
  </main>;
}
