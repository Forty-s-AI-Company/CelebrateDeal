import { permitsWp4SyntheticPlan, wp4FinanceUserId } from "@/lib/wp4-runtime-boundary";
import { WP4_SANDBOX_FIXTURE } from "@/lib/wp4-sandbox-fixture";
import { Badge, Card, PageHeader } from "@/components/ui";
import { StepUpMfaNotice } from "@/components/step-up-mfa-notice";
import { recentMfaStatus } from "@/lib/recent-mfa";
import type { BillingPlan } from "@prisma/client";
import { cookies } from "next/headers";
import { requireVendorFinance } from "@/lib/auth";
import { getCsrfToken } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { formatCurrency } from "@/lib/format";
import {
  PLATFORM_REFERRAL_COOKIE,
  platformReferralDiscountBps,
  resolvePlatformReferralClick,
  type PlatformReferralClickStatus,
} from "@/lib/platform-referral";
import { firstPaymentCents } from "@/lib/plan-first-payment";
import { formatReferralDiscount } from "@/lib/platform-referral-program";
import { allowedPaymentUrl, checkoutSessionFromMetadata, metadataObject } from "@/lib/payment-checkout-presentation";
import { ExternalPaymentForm } from "@/components/external-payment-form";
import { BillingPlanCheckoutForm } from "@/components/billing-plan-checkout-form";
import { payUniStagingPlanRetryPermit, payUniStagingPlanTestAllowed, payUniStagingPlanTestAvailability, PAYUNI_PRODUCTION_UPP_URL } from "@/lib/payuni-staging-plan-test";
import { requireFeatureOrNotFound } from "@/lib/feature-gates";
import { openPlanSupersededPayments } from "@/lib/platform-payment-work-items";
import { isPlanDowngrade, nextPlanMonthStart } from "@/lib/plan-downgrade";
import { SCHEDULED_PLAN_STATUS } from "@/lib/scheduled-plan-change";
import { CheaperPlanForm, PlanStartedNotice, ScheduledPlanNotice } from "./scheduled-plan";

function formatPlanCurrency(cents: number) {
  return formatCurrency(cents);
}

// `referral=1` may still arrive from /r/<code> and old links; it is ignored:
// the referral comes only from the HttpOnly cookie (M-1).
type BillingPlansSearchParams = { status?: string | string[]; error?: string | string[]; transactionId?: string | string[]; referral?: string | string[] };

type BillingPlansPageProps = {
  searchParams?: Promise<BillingPlansSearchParams>;
};

function planVisibility(plans: BillingPlan[], vendorId: string, syntheticPermit = false) {
  const livePreview = process.env.VERCEL_ENV === "preview" && process.env.PAYUNI_ENV === "production";
  if (!livePreview) return { unavailable: false, plans: plans.filter((plan) => plan.id === WP4_SANDBOX_FIXTURE.planId ? syntheticPermit && plan.code === WP4_SANDBOX_FIXTURE.planCode && plan.monthlyPriceCents === 100 : plan.isActive) };
  const matching = plans.filter((plan) => payUniStagingPlanTestAllowed(vendorId, plan));
  return { unavailable: matching.length !== 3, plans: matching.length === 3 ? matching : [] };
}

function syntheticPlanPermit(owner: boolean, vendorId: string, userId: string | undefined) {
  return owner && permitsWp4SyntheticPlan(vendorId, userId ?? "", WP4_SANDBOX_FIXTURE.planId);
}
function ordinaryPlanQuery(syntheticPermit: boolean) {
  return { OR: [{ isActive: true, id: { not: WP4_SANDBOX_FIXTURE.planId } }, ...(syntheticPermit ? [{ id: WP4_SANDBOX_FIXTURE.planId }] : [])] };
}

function planDescription(plan: BillingPlan) {
  if (plan.id === WP4_SANDBOX_FIXTURE.planId) return "固定 Sandbox 合成驗證方案。";
  return plan.isActive ? plan.description : "僅供指定測試商家驗證正式金流的短期方案。";
}

function queryValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function hasAcknowledgedRetry(canManageBilling: boolean, visible: ReturnType<typeof planVisibility>, vendorId: string) {
  return canManageBilling && !visible.unavailable
    && visible.plans.some((plan) => payUniStagingPlanRetryPermit(vendorId, plan));
}

function testAvailabilityMessage(availability: ReturnType<typeof payUniStagingPlanTestAvailability> | null) {
  switch (availability) {
    case "expired_permit": return "正式金流測試許可已到期，暫不開放方案付款。";
    case "deployment_changed": return "網站已更新，正式金流測試許可尚未綁定目前版本，暫不開放方案付款。";
    case "missing_permit": return "正式金流測試許可尚未啟用，暫不開放方案付款。";
    default: return "此測試站的正式金流方案設定尚未通過檢查，暫不開放方案付款。";
  }
}

function checkoutErrorMessage(error: string, unresolvedLivePayment: boolean) {
  if (error === "unavailable") return "方案不存在或已停止銷售，請重新整理後再選擇。";
  if (error === "provider_not_configured") return "平台付款服務尚未完成設定，方案尚未啟用，請聯絡客服。";
  if (error === "price_changed") return "方案金額有變動，沒有建立付款。請看下方最新的金額，確認後再選擇一次方案。";
  if (error === "confirm_price") return "剛才的頁面不是最新的，沒有建立付款。請確認下方的金額，再選擇一次方案。";
  if (error === "checkout") return "付款頁建立失敗，方案尚未啟用，請稍後再試。";
  // A21-02: the merchant pressed again for a payment that is still undecided.
  if (error === "confirming") return "上一筆付款還在確認中，請稍後再試。若您已完成付款，請不要重複付款。";
  if (error === "manual_review") return "上一筆付款正在由平台人工確認，確認完成前請不要重複付款。";
  if (error === "query_failed") return "目前無法向金流確認上一筆付款的結果，沒有建立新付款。請稍後再試。";
  if (error === "conflict" && unresolvedLivePayment) return "舊 PAYUNi 付款結果尚未確認，請先核對該筆結果，避免重複付款。";
  return "方案更新發生衝突，請稍後再試。";
}

async function unresolvedStagingCheckoutCount(livePreview: boolean, owner: boolean, vendorId: string) {
  if (!livePreview || !owner) return 0;
  // A local pending row does not establish that PAYUNi received a payment.
  return getDb().paymentTransaction.count({
    where: { vendorId, providerName: "payuni", paymentMode: "platform", status: "pending" },
  });
}

/** A21-02: collected plan payments that activated nothing, until platform finance settles them. */
function PaymentsNeedingPlatformNotice({ payments }: { payments: Awaited<ReturnType<typeof openPlanSupersededPayments>> }) {
  if (payments.length === 0) return null;
  return (
    <Card className="mb-4 border-amber-200 bg-amber-50">
      <p className="text-sm font-semibold text-amber-950">這筆付款需要平台處理</p>
      <p className="mt-1 text-sm text-amber-900">
        已收到以下款項，但沒有用來開通方案：可能是付款完成前您已改選其他方案，或同一個方案付了兩次。平台已收到通知，會與您確認並處理退款，您不需要重複付款。
      </p>
      <ul className="mt-2 grid gap-1 text-sm text-amber-950">
        {payments.map((payment) => (
          <li key={payment.id} className="[overflow-wrap:anywhere]">訂單編號 {payment.orderNumber ?? "-"}：{formatCurrency(payment.grossAmountCents, payment.currency)}</li>
        ))}
      </ul>
    </Card>
  );
}

type PlatformReferralPresentation = {
  status: PlatformReferralClickStatus;
  /** The cookie's click, submitted with the plan form; null when the referral was carried over from an unpaid selection. */
  clickId: string | null;
  /** Discount on the first plan payment (A21-10); 0 without one. */
  discountBps: number;
};

const NO_REFERRAL = { clickId: null, discountBps: 0 } as const;

/**
 * Reads the referral cookie on every visit, not only right after /r/<code>:
 * a new friend signs up or logs in first, and an owner may pass the MFA
 * step-up, before choosing a plan (M-1). The cookie holds only a click id;
 * the click's 30-day expiry, the code and the self-referral and first-purchase
 * rules are all checked in the database. The checkout resolves the referral
 * and the discount again the same way (resolvePlatformReferralClick,
 * platformReferralDiscountBps) and only starts a payment of the amount shown
 * here (plan-first-payment.ts). The referrer is never named (m-3).
 */
async function loadPlatformReferralPresentation(
  session: { userId: string | undefined; vendorId: string },
): Promise<PlatformReferralPresentation> {
  const now = new Date();
  const { status, click, carried } = await resolvePlatformReferralClick(getDb(), {
    cookieClickId: (await cookies()).get(PLATFORM_REFERRAL_COOKIE)?.value ?? null,
    buyer: { userId: session.userId ?? "", vendorId: session.vendorId },
    now,
  });
  if (status !== "recorded" || !click) return { status, ...NO_REFERRAL };
  return {
    status,
    clickId: carried ? null : click.id,
    discountBps: await platformReferralDiscountBps(getDb(), { click, now, store: false }),
  };
}

/**
 * What the merchant should know about the referral link they used; null when
 * there is nothing to say. Their own link ("self") changes nothing: the page
 * shows the list price without a word about the referral (A22-01).
 */
function referralMessage({ status, discountBps }: PlatformReferralPresentation) {
  switch (status) {
    case "recorded": return `你是透過朋友的推薦連結來的。${discountBps > 0 ? "第一次購買的第一期有折扣。" : ""}`;
    case "expired": return "推薦連結已過期或已停用。要使用推薦，請再點一次朋友給你的推薦連結。";
    case "ineligible": return "推薦只算第一次購買。你的商家已經買過平台方案，方案可以照常選購。";
    case "used": return "這個推薦連結已經用在另一筆購買。要使用推薦，請再點一次朋友給你的推薦連結。";
    default: return null;
  }
}

function ReferralNotice({ presentation }: { presentation: PlatformReferralPresentation }) {
  const message = referralMessage(presentation);
  return message ? <p className="mb-4 rounded-lg border border-violet-200 bg-violet-50 px-4 py-3 text-sm text-violet-950">{message}</p> : null;
}

/** The Sandbox test plan has a fixed price (platform-plan-checkout.ts). */
function planDiscountBps(plan: BillingPlan, presentation: PlatformReferralPresentation) {
  return plan.id === WP4_SANDBOX_FIXTURE.planId ? 0 : presentation.discountBps;
}

/** "第一期 95 折：NT$2,831（原價 NT$2,980），之後每月 NT$2,980"; nothing without a discount. */
function FirstPaymentDiscount({ plan, discountBps }: { plan: Pick<BillingPlan, "isActive" | "monthlyPriceCents">; discountBps: number }) {
  const discountedCents = firstPaymentCents(plan, discountBps);
  if (discountedCents === plan.monthlyPriceCents) return null;
  const listPrice = formatPlanCurrency(plan.monthlyPriceCents);
  return (
    <p className="-mt-2 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm font-semibold leading-6 text-emerald-900">
      {`第一期 ${formatReferralDiscount(discountBps)}：${formatPlanCurrency(discountedCents)}（原價 ${listPrice}），之後每月 ${listPrice}`}
    </p>
  );
}

/** The amount the payment form charges, from the payment itself; null for a checkout at the list price. */
function checkoutDiscount(metadata: Record<string, unknown>, amountCents: number) {
  const { referralDiscountBps: discountBps, referralListPriceCents: listPriceCents } = metadata;
  if (typeof discountBps !== "number" || typeof listPriceCents !== "number" || amountCents >= listPriceCents) return null;
  return { discountBps, listPriceCents, amountCents };
}

async function loadPendingPlanCheckout(vendorId: string, transactionId: string | undefined, canManageBilling: boolean) {
  if (!canManageBilling || !transactionId || transactionId.length > 64) return null;
  const db = getDb();
  const transaction = await db.paymentTransaction.findFirst({
    where: {
      id: transactionId,
      vendorId,
      paymentMode: "platform",
      status: "pending",
    },
    select: { id: true, metadata: true, grossAmountCents: true },
  });
  if (!transaction) return null;

  const metadata = metadataObject(transaction.metadata);
  const subscriptionId = typeof metadata.platformSubscriptionId === "string" ? metadata.platformSubscriptionId : "";
  const billingPlanId = typeof metadata.billingPlanId === "string" ? metadata.billingPlanId : "";
  if (
    metadata.billingPurpose !== "platform_subscription_checkout"
    || !subscriptionId
    || subscriptionId.length > 64
    || !billingPlanId
    || billingPlanId.length > 64
  ) {
    return null;
  }

  const subscription = await db.vendorSubscription.findFirst({
    where: {
      id: subscriptionId,
      vendorId,
      planId: billingPlanId,
      status: "pending_payment",
    },
    select: { id: true, plan: { select: { code: true, monthlyPriceCents: true, isActive: true, description: true } } },
  });
  if (!subscription) return null;
  const session = checkoutSessionFromMetadata(metadata);
  if (process.env.VERCEL_ENV === "preview" && process.env.PAYUNI_ENV === "production") {
    if (!payUniStagingPlanTestAllowed(vendorId, subscription.plan)
      || transaction.grossAmountCents !== subscription.plan.monthlyPriceCents
      || metadata.stagingPayUniPlanPermit !== subscription.plan.description
      || session?.formAction !== PAYUNI_PRODUCTION_UPP_URL) return null;
  }
  return { ...session, discount: checkoutDiscount(metadata, transaction.grossAmountCents) };
}

export default async function BillingPlansPage({ searchParams }: BillingPlansPageProps) {
  const queryPromise = searchParams ?? Promise.resolve<BillingPlansSearchParams>({});
  const finance = await requireVendorFinance("/billing/plans");
  requireFeatureOrNotFound(finance.vendor, "billing");
  const { vendor, member } = finance;
  const userId = wp4FinanceUserId(finance);
  const canManageBilling = member.role === "owner";
  const query = await queryPromise;
  const transactionId = queryValue(query.transactionId);
  const referralPresentationPromise = loadPlatformReferralPresentation({ userId, vendorId: vendor.id });
  const livePreview = process.env.VERCEL_ENV === "preview" && process.env.PAYUNI_ENV === "production";
  const [plans, currentSubscription, scheduledSubscription, pendingCheckout, csrfToken, referralPresentation, unresolvedCount, paymentsNeedingPlatform] = await Promise.all([
    getDb().billingPlan.findMany({
      where: livePreview ? {
        OR: [
          { isActive: true },
          { isActive: false, code: { in: ["staging-payuni-starter", "staging-payuni-growth", "staging-payuni-team-pro"] } },
        ],
      } : ordinaryPlanQuery(syntheticPlanPermit(canManageBilling, vendor.id, userId)),
      orderBy: { monthlyPriceCents: "asc" },
    }),
    getDb().vendorSubscription.findFirst({
      where: { vendorId: vendor.id, status: "active" },
      include: { plan: true },
      orderBy: { startedAt: "desc" },
    }),
    getDb().vendorSubscription.findFirst({
      where: { vendorId: vendor.id, status: SCHEDULED_PLAN_STATUS },
      select: { startedAt: true, plan: { select: { name: true } } },
      orderBy: { startedAt: "desc" },
    }),
    loadPendingPlanCheckout(vendor.id, transactionId, canManageBilling),
    canManageBilling ? getCsrfToken() : Promise.resolve(""),
    referralPresentationPromise,
    unresolvedStagingCheckoutCount(livePreview, canManageBilling, vendor.id),
    openPlanSupersededPayments(getDb(), vendor.id),
  ]);
  // Show no purchasable plans until all three database prices are exact.
  const visible = planVisibility(plans, vendor.id, syntheticPlanPermit(canManageBilling, vendor.id, userId));
  const testAvailability = livePreview ? payUniStagingPlanTestAvailability(vendor.id, plans) : null;
  const acknowledgedRetry = hasAcknowledgedRetry(canManageBilling, visible, vendor.id);
  const status = queryValue(query.status);
  const error = queryValue(query.error);
  const checkout = pendingCheckout;
  const formAction = checkout?.mode === "form_post" ? allowedPaymentUrl(checkout.formAction) : null;
  const checkoutUrl = checkout?.mode === "redirect" ? allowedPaymentUrl(checkout.checkoutUrl) : null;
  const nextMonth = nextPlanMonthStart(new Date());
  // A22-03: a cheaper plan starts next month, without a payment or a first-purchase discount.
  const startsNextMonth = (plan: BillingPlan) => isPlanDowngrade(plan, currentSubscription);

  return (
    <>
       <PageHeader title="方案" description="平台只收月費與超量費；影片服務包含額度用完後會暫停新播放，目前不會自動超額扣款。" />
      {canManageBilling ? <div className="mb-4"><StepUpMfaNotice status={recentMfaStatus(finance)} nextPath="/billing/plans" operation="選擇付費方案" /></div> : null}
      <PaymentsNeedingPlatformNotice payments={paymentsNeedingPlatform} />
      {status === "paid" ? (
        <p role="status" className="mb-4 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm font-medium text-blue-800">
          已確認上一筆付款成功，沒有建立新的付款。目前方案請見下方。
        </p>
      ) : null}
      {status === "changed" ? (
        <p role="status" className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-medium text-emerald-800">
          方案已更新，新的月費與額度會套用到既有月結流程。
        </p>
      ) : null}
      <PlanStartedNotice status={status} />
      {status === "current" ? (
        <p role="status" className="mb-4 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm font-medium text-blue-800">
          這已經是目前方案，沒有建立重複訂閱。
        </p>
      ) : null}
      {status === "checkout" && checkout ? (
        <Card className="mb-4 border-amber-200 bg-amber-50">
          <p role="status" className="text-sm font-medium text-amber-900">方案付款已建立，請完成付款以啟用新方案。</p>
          {checkout.discount ? (
            <p className="mt-1 text-sm text-amber-900">
              {`本次付款 ${formatPlanCurrency(checkout.discount.amountCents)}（第一期 ${formatReferralDiscount(checkout.discount.discountBps)}），之後每月 ${formatPlanCurrency(checkout.discount.listPriceCents)}。`}
            </p>
          ) : null}
          <p className="mt-1 text-xs text-amber-800">這筆付款只用於您選的方案。金流確認收到款項後，方案與額度才會啟用。</p>
          {formAction && Object.keys(checkout.formPayload).length > 0 ? (
            <ExternalPaymentForm action={formAction} payload={checkout.formPayload} />
          ) : checkoutUrl ? (
            <a href={checkoutUrl} className="mt-4 inline-flex h-10 items-center justify-center rounded-md bg-slate-950 px-4 text-sm font-semibold text-white hover:bg-slate-800">
              前往安全付款頁
            </a>
          ) : (
            <p className="mt-3 text-sm text-amber-800">目前的付款服務還沒有提供外部付款頁面；交易會保持待付款，不會誤啟用方案。</p>
          )}
        </Card>
      ) : null}
      {status === "checkout" && !checkout && canManageBilling ? (
        <p role="alert" className="mb-4 rounded-lg border border-orange-200 bg-orange-50 px-4 py-3 text-sm font-medium text-orange-800">
          找不到可安全繼續的方案付款。交易可能已完成、失效或不屬於目前的方案變更，系統沒有送出付款資料。
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-medium text-red-800">
          {checkoutErrorMessage(error, livePreview && unresolvedCount > 0)}
        </p>
      ) : null}
      <Card className="mb-4 bg-blue-50/60">
        <p className="text-sm font-medium text-slate-600">目前方案</p>
        <p className="mt-1 text-xl font-semibold text-slate-950">{currentSubscription?.plan.name ?? "尚未選擇"}</p>
        <ScheduledPlanNotice csrfToken={csrfToken} scheduled={scheduledSubscription} canCancel={canManageBilling} />
        <p className="mt-1 text-sm text-slate-500">
          平台方案付款會建立一筆綁定方案的待付款交易；收到可信的已付款通知前，不會啟用新方案。
        </p>
      </Card>
      {visible.unavailable ? (
        <p role="alert" className="mb-4 rounded-lg border border-orange-200 bg-orange-50 px-4 py-3 text-sm font-medium text-orange-800">
          {testAvailabilityMessage(testAvailability)}
        </p>
      ) : null}
      {unresolvedCount > 0 ? (
        <p role="status" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          尚有待確認的 PAYUNi 付款紀錄。這是系統內的結帳紀錄，不代表 PAYUNi 已收到交易或付款成功。
          {acknowledgedRetry
            ? "本次許可依您的同意，允許保留原紀錄並重新選擇方案建立一筆新付款。原交易仍可能成功，可能出現兩筆付款；新付款建立後，請沿用該筆結果，無法再換方案重開。"
            : "請先核對原付款結果；系統會保留紀錄，不會自動取消、重送或建立替代付款。"}
        </p>
      ) : null}
      <ReferralNotice presentation={referralPresentation} />
      <div className="grid gap-4 lg:grid-cols-3">
        {visible.plans.map((plan) => (
          <Card key={plan.id} className="grid gap-4 bg-gradient-to-br from-white to-slate-50">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 data-user-content className="text-lg font-semibold text-slate-950">{plan.name}</h2>
                <p className="mt-1 text-sm text-slate-500">{planDescription(plan)}</p>
              </div>
              <Badge tone={plan.isActive ? "blue" : "gray"}>{plan.isActive ? plan.code : plan.code.replace("staging-payuni-", "")}</Badge>
            </div>
            <p className="text-3xl font-bold text-slate-950">{formatPlanCurrency(plan.monthlyPriceCents)}</p>
            {currentSubscription?.planId === plan.id || startsNextMonth(plan) ? null : <FirstPaymentDiscount plan={plan} discountBps={planDiscountBps(plan, referralPresentation)} />}
            <div className="grid gap-2 text-sm text-slate-600">
              <PlanRow label="內含播放" value={`${Math.round(plan.includedStreamMinutes / 60).toLocaleString()} 小時 / 月`} />
              <PlanRow label="內含活動" value={`${plan.includedEvents.toLocaleString()} 場 / 月`} />
              <PlanRow label="內含推廣者" value={`${plan.includedAffiliates.toLocaleString()} 人`} />
              <PlanRow label="儲存額度" value={`${plan.includedStorageMinutes.toLocaleString()} 分鐘`} />
              <PlanRow label="內含寄信" value={plan.includedEmails > 0 ? `${plan.includedEmails.toLocaleString()} 封 / 月` : "不限"} />
              <PlanRow label="金流手續費" value="由統一金流收取" />
            </div>
            <div className="rounded-lg bg-white p-3 text-xs text-slate-500 shadow-sm">
              <p>超額：影片服務包含額度用完後暫停新播放；月結帳單會依實際用量產生，目前未啟用自動超額扣款。</p>
              <p className="mt-1">月結參考單價：播放每 100 小時 {formatPlanCurrency(plan.overflowWatchHourPriceCents)}、活動每 10 場 {formatPlanCurrency(plan.overflowEventUnitPriceCents)}、推廣者每 10 人 {formatPlanCurrency(plan.overflowAffiliateUnitPriceCents)}、儲存每 100 分鐘 {formatPlanCurrency(plan.overflowStorageMinutePriceCents * 100)}。帳單可從帳單頁手動完成付款。</p>
            </div>
            {currentSubscription?.planId === plan.id ? (
              <button type="button" disabled className="inline-flex h-10 w-full items-center justify-center rounded-md bg-slate-200 px-4 text-sm font-semibold text-slate-600">
                目前方案
              </button>
            ) : canManageBilling && currentSubscription && startsNextMonth(plan) ? (
              <CheaperPlanForm csrfToken={csrfToken} plan={plan} currentPlanName={currentSubscription.plan.name} startsAt={nextMonth} />
            ) : canManageBilling ? (
              <BillingPlanCheckoutForm
                csrfToken={csrfToken}
                planId={plan.id}
                firstPaymentCents={firstPaymentCents(plan, planDiscountBps(plan, referralPresentation))}
                referralClickId={referralPresentation.clickId}
                label={currentSubscription ? "變更方案" : "選擇方案"}
              />
            ) : (
              <button type="button" disabled className="inline-flex h-10 w-full items-center justify-center rounded-md bg-slate-100 px-4 text-sm font-semibold text-slate-500">
                僅限商店擁有者異動
              </button>
            )}
          </Card>
        ))}
      </div>
    </>
  );
}

function PlanRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-md bg-white px-3 py-2">
      <span>{label}</span>
      <b className="text-slate-950">{value}</b>
    </div>
  );
}
