import { updateVendorBetaFeatureGrantsAction } from "@/app/actions/vendor-beta-feature-actions";
import { releaseHeldEntitlementsAction, resumeVendorAction, suspendVendorAction } from "@/app/actions/vendor-suspension-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { StepUpMfaNotice } from "@/components/step-up-mfa-notice";
import { EmptyState, PageHeader } from "@/components/ui";
import { requireFinanceAdmin } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { formatDateTime } from "@/lib/format";
import { recentMfaStatus } from "@/lib/recent-mfa";
import { BETA_FEATURE_LABELS, BETA_GATED_FEATURES, normalizeBetaFeatureGrants } from "@/lib/vendor-feature-toggles";
import { captureOperationalError } from "@/lib/monitoring";
import { formatMilestoneElapsed, loadActivationTrackingSince, loadVendorActivationSummary, milestoneElapsedMs, type VendorActivationSummary } from "@/lib/vendor-activation-milestones";
import { betaPlanStreamMinutes, countVendorsWithoutPlan, loadVendorPlanOverviews } from "@/lib/vendor-plan-overview";
import { countHeldEntitlements } from "@/lib/vendor-suspension";
import { VENDOR_SUSPENSION_REASON_MAX_LENGTH } from "@/lib/vendor-suspension-state";
import { planFeedback, PlanFeedbackText, VendorPlanCard } from "./vendor-plan-card";

const ADMIN_PATH = "/admin/vendor-features";

const MESSAGES: Record<string, string> = {
  invalid: "設定格式不正確，未做任何變更。",
  not_found: "找不到這個商家，未做任何變更。",
  conflict: "設定在你送出前已被其他人更新，請重新整理後再試。",
};

const SUSPENSION_MESSAGES: Record<string, string> = {
  suspended: "已凍結商家：後台只顯示「商家已暫停」，公開頁不再顯示，學員登入已全部撤銷。",
  resumed: "已解除凍結：商家恢復使用，暫停期間已付款但未開通的權限已開通。",
  released: "已開通暫停期間已付款但未開通的權限。",
};

const SUSPENSION_ERRORS: Record<string, string> = {
  invalid: "資料格式不正確，未做任何變更。",
  reason_required: `請填寫凍結原因（1–${VENDOR_SUSPENSION_REASON_MAX_LENGTH} 字），未做任何變更。`,
  confirm_required: "請先勾選確認凍結，未做任何變更。",
  release_incomplete: "商家已解除凍結，但部分暫停期間的付款權限尚未開通，請按「開通暫停期間的付款」重試。",
  not_found: "找不到這個商家，未做任何變更。",
  already_suspended: "這個商家已經是凍結狀態，未做任何變更。",
  not_suspended: "這個商家目前沒有凍結，未做任何變更。",
  conflict: "狀態在你送出前已被其他人更新，請重新整理後再試。",
};

function elapsedText(ms: number | null) {
  return ms === null ? "—" : formatMilestoneElapsed(ms);
}

/**
 * 全體商家（不受下方清單 100 家的限制）的上線成效：審查報告 11.3 的前兩項指標。
 * 中位數只算紀錄開始之後註冊的商家；之前註冊的時間是回填或補記的，只列人數。
 */
function ActivationSummary({ summary }: { summary: VendorActivationSummary }) {
  return (
    <section aria-label="上線成效" className="mb-4 rounded-lg border border-border bg-white p-4 text-sm text-slate-700 shadow-sm">
      <h2 className="font-semibold text-slate-950">上線成效（{formatDateTime(summary.since)} 起註冊的 {summary.trackedTotal} 家商家）</h2>
      <p className="mt-1">已首次發布 {summary.publishedCount} 家；從註冊到首次發布的中位數：{elapsedText(summary.medianToFirstPublishMs)}。</p>
      <p className="mt-1">已完成上線導引 {summary.onboardingCompletedCount} 家；從註冊到完成的中位數：{elapsedText(summary.medianToOnboardingCompletedMs)}。</p>
      {summary.untrackedTotal > 0 ? <p className="mt-1">另有 {summary.untrackedTotal} 家在紀錄開始前註冊，不列入上面的統計。</p> : null}
      <p className="mt-2 text-xs text-slate-500">統計涵蓋全部商家，不受下方清單只列 100 家的限制。首次發布指專案、可公開的一頁式網站或直播第一次對外公開；之後取消發布也不會清除。上線導引完成時間是商家的管理者在後台第一次看到全部完成時記錄，依當時選的專案計算。紀錄開始前註冊的商家，首次發布時間取自專案的發布時間、可能比實際晚，導引完成時間則是紀錄開始後第一次開啟後台的時間，所以不列入中位數。</p>
    </section>
  );
}

type ActivationVendor = { createdAt?: Date | null; firstPublishedAt?: Date | null; onboardingCompletedAt?: Date | null };

/** One vendor's signup and milestones; vendors registered before `since` are marked as left out of the medians. */
function VendorActivationLine({ vendor, since }: { vendor: ActivationVendor; since: Date | null }) {
  if (!(vendor.createdAt instanceof Date)) return null;
  const createdAt = vendor.createdAt;
  const firstPublishedAt = vendor.firstPublishedAt instanceof Date ? vendor.firstPublishedAt : null;
  const onboardingCompletedAt = vendor.onboardingCompletedAt instanceof Date ? vendor.onboardingCompletedAt : null;
  const untracked = since !== null && createdAt < since;
  const toPublish = milestoneElapsedMs(createdAt, firstPublishedAt);
  const toOnboarded = milestoneElapsedMs(createdAt, onboardingCompletedAt);
  return (
    <p className="mt-1 text-sm text-slate-600">
      註冊：{formatDateTime(createdAt)}
      {untracked ? "（紀錄開始前註冊，不列入統計）" : null}
      <span aria-hidden="true">｜</span>
      首次發布：{firstPublishedAt && toPublish !== null ? `${formatDateTime(firstPublishedAt)}（註冊後 ${formatMilestoneElapsed(toPublish)}）` : "尚未發布"}
      <span aria-hidden="true">｜</span>
      上線導引完成：{onboardingCompletedAt && toOnboarded !== null ? `${formatDateTime(onboardingCompletedAt)}（註冊後 ${formatMilestoneElapsed(toOnboarded)}）` : "尚未完成"}
    </p>
  );
}

/** The aggregate is a read-only extra: a failure hides it instead of failing the vendor list. */
async function loadActivationSummarySafely() {
  try {
    const db = getDb();
    return await loadVendorActivationSummary(db, await loadActivationTrackingSince(db));
  } catch (error) {
    try {
      captureOperationalError(error, { source: "admin_vendor_features", operation: "activation_summary" }, { level: "warning" });
    } catch {
      // Monitoring must never break the admin page.
    }
    return null;
  }
}

type SearchParams = { q?: string; saved?: string; error?: string; vendor?: string; suspension?: string; suspensionError?: string; plan?: string; planError?: string };

export default async function AdminVendorFeaturesPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { user, session } = await requireFinanceAdmin();
  const params = await searchParams;
  const search = (params.q ?? "").trim().slice(0, 120);
  const vendors = await getDb().vendor.findMany({
    where: search ? { OR: [{ name: { contains: search, mode: "insensitive" } }, { slug: { contains: search, mode: "insensitive" } }] } : {},
    orderBy: { createdAt: "asc" },
    take: 100,
    select: { id: true, name: true, slug: true, betaFeatureGrants: true, suspendedAt: true, suspendedReason: true, createdAt: true, firstPublishedAt: true, onboardingCompletedAt: true },
  });
  const activation = await loadActivationSummarySafely();
  const message = params.saved ? "已儲存，商家下次載入頁面即生效。" : params.error ? MESSAGES[params.error] ?? MESSAGES.invalid : null;
  const suspensionMessage = params.suspension ? SUSPENSION_MESSAGES[params.suspension] ?? null
    : params.suspensionError ? SUSPENSION_ERRORS[params.suspensionError] ?? SUSPENSION_ERRORS.invalid : null;
  const suspensionIsError = !params.suspension && Boolean(params.suspensionError);
  const planResult = planFeedback(params);
  // The vendor parameter is only honoured when it matches a card that is actually rendered.
  const focusedVendorId = typeof params.vendor === "string" && vendors.some((vendor) => vendor.id === params.vendor) ? params.vendor : null;
  const isError = !params.saved && Boolean(params.error);
  const mfaStatus = recentMfaStatus({ user, session });
  // F-036: paid access still held from a suspension whose release did not finish.
  const heldByVendor = await countHeldEntitlements(getDb(), vendors.filter((vendor) => !(vendor.suspendedAt instanceof Date)).map((vendor) => vendor.id));
  // O-22: a vendor without a plan streams without any limit, at the platform's cost.
  const planOverviews = await loadVendorPlanOverviews(getDb(), vendors.map((vendor) => vendor.id));
  const withoutPlanCount = await countVendorsWithoutPlan(getDb());
  const betaMinutes = await betaPlanStreamMinutes(getDb());

  return (
    <>
      <PageHeader title="商家封測模組、方案與凍結" description="課程、billing、平台服務綁卡、諮詢預約、瀏覽器直播與彈幕在封測期間預設關閉；只有平台管理員能逐商家開啟，伺服器端的頁面、操作與 API 都會依此設定放行。凍結商家會讓整個租戶暫停服務：後台只顯示「商家已暫停」、公開頁 404、排程不再寄信或推播 LINE；已付款的回呼仍會入帳，但不開通權限，解除凍結時才開通。沒有方案的商家直播分鐘不設上限，封測商家請套用封測方案。" />
      <div className="mb-4"><StepUpMfaNotice status={mfaStatus} nextPath={ADMIN_PATH} operation="凍結或解除凍結商家、套用或結束封測方案" /></div>
      {message && !focusedVendorId ? <p role="status" className="mb-4 text-sm font-semibold text-slate-700">{message}</p> : null}
      {suspensionMessage && !focusedVendorId ? <p role={suspensionIsError ? "alert" : "status"} className={`mb-4 text-sm font-semibold ${suspensionIsError ? "text-red-700" : "text-slate-700"}`}>{suspensionMessage}</p> : null}
      {planResult && !focusedVendorId ? <PlanFeedbackText feedback={planResult} className="mb-4" /> : null}
      <form method="get" className="mb-4 flex flex-wrap gap-3">
        <label className="text-sm font-semibold text-slate-700">搜尋商家<input name="q" defaultValue={search} maxLength={120} className="mt-1 block min-h-11 rounded-md border border-border px-3" /></label>
        <button className="min-h-11 self-end rounded-md border border-border px-4 text-sm font-semibold">搜尋</button>
      </form>
      {activation ? <ActivationSummary summary={activation} /> : null}
      <p className={`mb-4 rounded-lg border p-4 text-sm font-semibold ${withoutPlanCount > 0 ? "border-amber-300 bg-amber-50 text-amber-900" : "border-border bg-white text-slate-700"}`}>
        {withoutPlanCount > 0
          ? `全部商家中有 ${withoutPlanCount.toLocaleString("zh-TW")} 家還沒有方案（不含已凍結的商家）。沒有方案時直播分鐘不設上限，費用由平台負擔。`
          : "全部商家都已經有方案（不含已凍結的商家）。"}
      </p>
      {vendors.length === 0 ? <EmptyState title="沒有符合的商家" description="請換個關鍵字再搜尋。" /> : (
        <div className="grid gap-3">
          {vendors.map((vendor) => {
            const grants = normalizeBetaFeatureGrants(vendor.betaFeatureGrants);
            const focused = vendor.id === focusedVendorId;
            const suspendedAt = vendor.suspendedAt instanceof Date ? vendor.suspendedAt : null;
            return (
              <div key={vendor.id} className="grid gap-2">
                <form
                  id={`vendor-${vendor.id}`}
                  action={updateVendorBetaFeatureGrantsAction}
                  aria-label={`${vendor.name} 的封測模組`}
                  data-feedback={focused && message ? (isError ? "error" : "saved") : undefined}
                  className={`scroll-mt-4 rounded-lg border bg-white p-4 shadow-sm ${focused && message ? (isError ? "border-red-600" : "border-emerald-600 ring-2 ring-emerald-200") : "border-border"}`}
                >
                  <CsrfField />
                  <input type="hidden" name="vendorId" value={vendor.id} />
                  <h2 className="font-semibold text-slate-950">
                    {vendor.name} <span className="text-sm font-normal text-slate-500">／{vendor.slug}</span>
                    {suspendedAt ? <span className="ml-2 rounded bg-red-50 px-2 py-0.5 text-xs font-semibold text-red-700">已凍結</span> : null}
                  </h2>
                  <VendorActivationLine vendor={vendor} since={activation?.since ?? null} />
                  <fieldset className="mt-3 flex flex-wrap gap-x-5 gap-y-2">
                    <legend className="sr-only">開啟的模組</legend>
                    {BETA_GATED_FEATURES.map((feature) => (
                      <label key={feature} className="inline-flex min-h-11 items-center gap-2 text-sm text-slate-700">
                        <input type="checkbox" name="grants" value={feature} defaultChecked={grants.includes(feature)} className="h-4 w-4" />
                        {BETA_FEATURE_LABELS[feature]}
                      </label>
                    ))}
                  </fieldset>
                  <div className="mt-3 flex flex-wrap items-center gap-3">
                    <FormSubmitButton
                      className="min-h-11 rounded-md bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-dark"
                      pendingChildren="儲存中…"
                      pendingMessage="正在儲存，請勿重複送出。"
                    >
                      儲存設定
                    </FormSubmitButton>
                    {focused && message ? <p role="status" className={`text-sm font-semibold ${isError ? "text-red-700" : "text-emerald-700"}`}>{message}</p> : null}
                  </div>
                </form>
                <VendorPlanCard vendor={vendor} overview={planOverviews.get(vendor.id)!} betaMinutes={betaMinutes} feedback={focused ? planResult : null} />
                <form
                  id={`vendor-suspension-${vendor.id}`}
                  action={suspendedAt ? resumeVendorAction : suspendVendorAction}
                  aria-label={`${vendor.name} 的凍結狀態`}
                  className={`rounded-lg border bg-white p-4 shadow-sm ${suspendedAt ? "border-red-300" : "border-border"}`}
                >
                  <CsrfField />
                  <input type="hidden" name="vendorId" value={vendor.id} />
                  {suspendedAt ? (
                    <>
                      <p className="text-sm text-slate-700">凍結時間：{formatDateTime(suspendedAt)}</p>
                      {vendor.suspendedReason ? <p className="mt-1 whitespace-pre-wrap text-sm text-slate-700">原因：{vendor.suspendedReason}</p> : null}
                      <div className="mt-3 flex flex-wrap items-center gap-3">
                        <FormSubmitButton
                          className="min-h-11 rounded-md border border-border px-4 text-sm font-semibold text-slate-800"
                          pendingChildren="解除中…"
                          pendingMessage="正在解除凍結，請勿重複送出。"
                        >
                          解除凍結
                        </FormSubmitButton>
                        {focused && suspensionMessage ? <p role={suspensionIsError ? "alert" : "status"} className={`text-sm font-semibold ${suspensionIsError ? "text-red-700" : "text-emerald-700"}`}>{suspensionMessage}</p> : null}
                      </div>
                    </>
                  ) : (
                    <>
                      <label className="block text-sm font-semibold text-slate-700">
                        凍結原因（平台內部紀錄）
                        <textarea name="reason" required minLength={1} maxLength={VENDOR_SUSPENSION_REASON_MAX_LENGTH} rows={2} className="mt-1 block w-full rounded-md border border-border px-3 py-2 font-normal" />
                      </label>
                      <label className="mt-2 inline-flex min-h-11 items-center gap-2 text-sm text-slate-700">
                        <input type="checkbox" name="confirm" required className="h-4 w-4" />
                        我了解凍結後該商家後台與公開頁會立即停用、學員登入全部撤銷
                      </label>
                      <div className="mt-3 flex flex-wrap items-center gap-3">
                        <FormSubmitButton
                          className="min-h-11 rounded-md bg-red-700 px-4 text-sm font-semibold text-white hover:bg-red-800"
                          pendingChildren="凍結中…"
                          pendingMessage="正在凍結商家，請勿重複送出。"
                        >
                          凍結商家
                        </FormSubmitButton>
                        {focused && suspensionMessage ? <p role={suspensionIsError ? "alert" : "status"} className={`text-sm font-semibold ${suspensionIsError ? "text-red-700" : "text-emerald-700"}`}>{suspensionMessage}</p> : null}
                      </div>
                    </>
                  )}
                </form>
                {!suspendedAt && (heldByVendor.get(vendor.id) ?? 0) > 0 ? (
                  <form id={`vendor-release-${vendor.id}`} action={releaseHeldEntitlementsAction} aria-label={`${vendor.name} 暫停期間的付款`} className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4">
                    <CsrfField />
                    <input type="hidden" name="vendorId" value={vendor.id} />
                    <p className="text-sm text-amber-900">有 {heldByVendor.get(vendor.id)} 筆已付款但尚未開通的權限（解除凍結時未完成）。</p>
                    <FormSubmitButton
                      className="min-h-11 rounded-md border border-amber-400 bg-white px-4 text-sm font-semibold text-amber-900"
                      pendingChildren="開通中…"
                      pendingMessage="正在開通暫停期間的付款，請勿重複送出。"
                    >
                      開通暫停期間的付款
                    </FormSubmitButton>
                  </form>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
