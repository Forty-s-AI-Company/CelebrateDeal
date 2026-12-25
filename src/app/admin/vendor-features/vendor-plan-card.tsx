import { applyBetaPlanAction, endBetaPlanAction } from "@/app/actions/beta-plan-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { BETA_PLAN_CODE, BETA_PLAN_END_REASON_MAX_LENGTH } from "@/lib/beta-plan";
import type { VendorPlanOverview } from "@/lib/vendor-plan-overview";

export type PlanFeedback = { message: string; isError: boolean };

const PLAN_MESSAGES: Record<string, string> = {
  applied: "已套用封測方案，每月分鐘上限立即生效。",
  already_applied: "這個商家已經套用封測方案，沒有重複建立。",
  ended: "已結束封測方案，這個商家的直播分鐘不設上限。",
};

const PLAN_ERRORS: Record<string, string> = {
  invalid: "資料格式不正確，未做任何變更。",
  reason_required: `請填寫結束原因（1–${BETA_PLAN_END_REASON_MAX_LENGTH} 字），未做任何變更。`,
  not_found: "找不到這個商家，未做任何變更。",
  other_plan_active: "這個商家已經有進行中的其他方案，不能用封測方案取代，未做任何變更。",
  plan_invalid: "資料庫裡的封測方案設定不正確（應為免費、不販售、有分鐘上限），未做任何變更。請聯絡工程端。",
  not_applied: "這個商家目前不是封測方案，未做任何變更。",
  busy: "這個商家的方案剛好有其他變更在處理，未做任何變更，請稍後再試一次。",
};

/** Unknown codes in the URL show nothing (`plan`) or the generic refusal (`planError`), never the raw value. */
export function planFeedback(params: { plan?: string; planError?: string }): PlanFeedback | null {
  if (params.plan) {
    const message = Object.hasOwn(PLAN_MESSAGES, params.plan) ? PLAN_MESSAGES[params.plan] : undefined;
    return message ? { message, isError: false } : null;
  }
  if (!params.planError) return null;
  const known = Object.hasOwn(PLAN_ERRORS, params.planError) ? PLAN_ERRORS[params.planError] : undefined;
  return { message: known ?? PLAN_ERRORS.invalid!, isError: true };
}

export function PlanFeedbackText({ feedback, className = "" }: { feedback: PlanFeedback; className?: string }) {
  return (
    <p role={feedback.isError ? "alert" : "status"} className={`text-sm font-semibold ${feedback.isError ? "text-red-700" : "text-emerald-700"} ${className}`}>
      {feedback.message}
    </p>
  );
}

function minutes(value: number) {
  return `${value.toLocaleString("zh-TW")} 分鐘`;
}

function PlanStatus({ overview }: { overview: VendorPlanOverview }) {
  const { plan, revoked, streamMinutesLimit: limit, streamMinutesUsed: used } = overview;
  if (!plan && !revoked && limit === null) {
    return <p className="mt-1 text-sm font-semibold text-amber-800">沒有方案，直播分鐘不設上限。本月已用 {minutes(used)}。</p>;
  }
  return (
    <>
      <dl className="mt-1 flex flex-wrap gap-x-6 gap-y-1 text-sm text-slate-700">
        <div><dt className="inline">目前方案：</dt><dd className="inline font-semibold text-slate-950">{plan?.name ?? "沒有方案"}</dd></div>
        <div><dt className="inline">每月分鐘上限：</dt><dd className="inline font-semibold text-slate-950">{limit === null ? "不設上限" : minutes(limit)}</dd></div>
        <div><dt className="inline">本月已用：</dt><dd className="inline font-semibold text-slate-950">{minutes(used)}</dd></div>
      </dl>
      {revoked ? <p className="mt-1 text-sm font-semibold text-red-700">方案付款已全額退款，直播目前停止播放。</p>
        : limit !== null && used >= limit ? <p className="mt-1 text-sm font-semibold text-red-700">本月分鐘已用完，直播目前停止播放。</p> : null}
    </>
  );
}

function ApplyForm({ vendor, overview, betaMinutes }: { vendor: { id: string; name: string }; overview: VendorPlanOverview; betaMinutes: number }) {
  const alreadyOver = overview.streamMinutesUsed >= betaMinutes;
  const consequence = alreadyOver
    ? `上限是每月 ${minutes(betaMinutes)}，本月已用 ${minutes(overview.streamMinutesUsed)}，套用後直播會立即暫停播放。`
    : `每月可播放 ${minutes(betaMinutes)}，超過後直播會暫停播放，下個月 1 日重新計算。`;
  return (
    <form action={applyBetaPlanAction} aria-label={`替 ${vendor.name} 套用封測方案`} className="mt-3">
      <CsrfField />
      <input type="hidden" name="vendorId" value={vendor.id} />
      {alreadyOver ? <p className="mb-2 text-sm text-red-700">{consequence}</p> : null}
      <FormSubmitButton
        className="min-h-11 rounded-md bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-dark"
        pendingChildren="套用中…"
        pendingMessage="正在套用封測方案，請勿重複送出。"
        confirmMessage={`要替「${vendor.name}」套用封測方案嗎？\n${consequence}封測方案不收費。`}
      >
        套用封測方案（每月 {minutes(betaMinutes)}）
      </FormSubmitButton>
    </form>
  );
}

function EndForm({ vendor, open }: { vendor: { id: string; name: string }; open: boolean }) {
  return (
    <details open={open} className="mt-3">
      <summary className="inline-flex min-h-11 cursor-pointer items-center text-sm font-semibold text-slate-700 underline">結束封測方案</summary>
      <form action={endBetaPlanAction} aria-label={`結束 ${vendor.name} 的封測方案`} className="mt-1">
        <CsrfField />
        <input type="hidden" name="vendorId" value={vendor.id} />
        <p className="text-sm text-slate-700">結束後直播分鐘不設上限，費用由平台負擔。有買家款的月份仍會照常月結、撥款，不收方案費用。</p>
        <label className="mt-2 block text-sm font-semibold text-slate-700">
          結束原因（平台內部紀錄）
          <textarea name="reason" required minLength={1} maxLength={BETA_PLAN_END_REASON_MAX_LENGTH} rows={2} className="mt-1 block w-full rounded-md border border-border px-3 py-2 font-normal" />
        </label>
        <FormSubmitButton
          className="mt-3 min-h-11 rounded-md bg-red-700 px-4 text-sm font-semibold text-white hover:bg-red-800"
          pendingChildren="結束中…"
          pendingMessage="正在結束封測方案，請勿重複送出。"
          confirmMessage={`要結束「${vendor.name}」的封測方案嗎？\n結束後直播分鐘不設上限，費用由平台負擔。有買家款的月份仍會照常月結、撥款，不收方案費用。`}
          confirmDestructive
        >
          結束封測方案
        </FormSubmitButton>
      </form>
    </details>
  );
}

/** O-22: one vendor's plan and live minutes, with the closed-beta plan's apply and end controls. */
export function VendorPlanCard({ vendor, overview, betaMinutes, feedback }: {
  vendor: { id: string; name: string };
  overview: VendorPlanOverview;
  betaMinutes: number;
  /** Set only on the card the last action was for. */
  feedback: PlanFeedback | null;
}) {
  const unlimited = !overview.plan && !overview.revoked && overview.streamMinutesLimit === null;
  return (
    <section id={`vendor-plan-${vendor.id}`} aria-label={`${vendor.name} 的方案與直播分鐘`} className={`scroll-mt-20 rounded-lg border bg-white p-4 shadow-sm ${unlimited ? "border-amber-300" : "border-border"}`}>
      <h3 className="text-sm font-semibold text-slate-950">{vendor.name}：方案與直播分鐘</h3>
      <PlanStatus overview={overview} />
      {feedback ? <PlanFeedbackText feedback={feedback} className="mt-2" /> : null}
      {!overview.plan ? <ApplyForm vendor={vendor} overview={overview} betaMinutes={betaMinutes} /> : null}
      {overview.plan?.code === BETA_PLAN_CODE ? <EndForm vendor={vendor} open={feedback?.isError ?? false} /> : null}
    </section>
  );
}
