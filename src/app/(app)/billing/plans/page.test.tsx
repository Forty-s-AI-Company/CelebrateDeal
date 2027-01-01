import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Joins the text between tags, so a sentence split by markup can be matched whole.
function visibleText(markup: string) {
  return markup.split(/<[^>]*>/u).join("");
}

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  subscriptionFindFirst: vi.fn(),
  requireVendorFinance: vi.fn(),
  getCsrfToken: vi.fn(),
  paymentTransactionFindFirst: vi.fn(),
  paymentTransactionCount: vi.fn(),
  paymentTransactionFindMany: vi.fn(),
  webhookEventFindMany: vi.fn(),
  platformReferralClickFindUnique: vi.fn(),
  platformReferralAttributionFindFirst: vi.fn(),
  platformReferralMonthlyTierFindUnique: vi.fn(),
  cookies: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  getDb: () => ({
    billingPlan: { findMany: mocks.findMany },
    vendorSubscription: { findFirst: mocks.subscriptionFindFirst },
    paymentTransaction: { findFirst: mocks.paymentTransactionFindFirst, count: mocks.paymentTransactionCount, findMany: mocks.paymentTransactionFindMany },
    webhookEvent: { findMany: mocks.webhookEventFindMany },
    platformReferralClick: { findUnique: mocks.platformReferralClickFindUnique },
    platformReferralAttribution: { findFirst: mocks.platformReferralAttributionFindFirst },
    platformReferralMonthlyTier: { findUnique: mocks.platformReferralMonthlyTierFindUnique },
    platformReferralNegotiatedTerms: { findUnique: async () => null },
  }),
}));
vi.mock("@/lib/auth", () => ({ requireVendorFinance: mocks.requireVendorFinance }));
vi.mock("@/lib/csrf", () => ({ getCsrfToken: mocks.getCsrfToken }));
vi.mock("next/headers", () => ({ cookies: mocks.cookies }));

import BillingPlansPage from "./page";
import { PAYUNI_STAGING_RETRY_VENDOR_ID, PAYUNI_STAGING_RETRY_TRANSACTION_ID, PAYUNI_STAGING_RETRY_MERCHANT_ID } from "@/lib/payuni-staging-plan-test";

const plans = [
  {
    id: "plan-active",
    code: "ACTIVE",
    name: "可用方案",
    description: "仍可購買的方案",
    isActive: true,
    monthlyPriceCents: 9900,
    includedStreamMinutes: 6000,
    includedEvents: 10,
    includedAffiliates: 50,
    includedStorageMinutes: 1200,
    includedEmails: 10_000,
    includedCredits: 500,
    paymentServiceFeeCents: 300,
    transactionFeeRateBps: 250,
    overflowWatchHourPriceCents: 500,
    overflowEventUnitPriceCents: 1000,
    overflowAffiliateUnitPriceCents: 200,
    overflowStorageMinutePriceCents: 3,
  },
  {
    id: "plan-retired",
    code: "RETIRED",
    name: "停售方案",
    description: "已停止銷售的方案",
    isActive: false,
    monthlyPriceCents: 4900,
    includedStreamMinutes: 3000,
    includedEvents: 5,
    includedAffiliates: 20,
    includedStorageMinutes: 600,
    includedEmails: 0,
    includedCredits: 200,
    paymentServiceFeeCents: 100,
    transactionFeeRateBps: 300,
    overflowWatchHourPriceCents: 300,
    overflowEventUnitPriceCents: 800,
    overflowAffiliateUnitPriceCents: 100,
    overflowStorageMinutePriceCents: 2,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findMany.mockImplementation(async (query) =>
    plans.filter((plan) => !query.where?.isActive || plan.isActive),
  );
  mocks.subscriptionFindFirst.mockResolvedValue(null);
  mocks.paymentTransactionFindFirst.mockResolvedValue(null);
  mocks.paymentTransactionCount.mockResolvedValue(0);
  mocks.webhookEventFindMany.mockResolvedValue([]);
  mocks.platformReferralAttributionFindFirst.mockResolvedValue(null);
  mocks.platformReferralClickFindUnique.mockResolvedValue(null);
  mocks.cookies.mockResolvedValue({ get: () => undefined });
  mocks.getCsrfToken.mockResolvedValue("csrf-test-token");
  mocks.requireVendorFinance.mockResolvedValue({
    vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-current" },
    member: { id: "member-owner", role: "owner", status: "active" },
  });
});

afterEach(() => vi.unstubAllEnvs());

function enableLiveStagingPlans() {
  vi.stubEnv("VERCEL_ENV", "preview");
  vi.stubEnv("VERCEL_PROJECT_ID", "prj_3d4ib8cXrF3f3HsqdSwfabpBWvZn");
  vi.stubEnv("VERCEL_GIT_COMMIT_REF", "codex/prelaunch-engineering-20260929");
  vi.stubEnv("PAYUNI_ENV", "production");
  vi.stubEnv("PAYMENT_PROVIDER", "payuni");
  vi.stubEnv("PAYUNI_STAGING_PLAN_TEST_ENABLED", "true");
  vi.stubEnv("PAYUNI_STAGING_PLAN_TEST_VENDOR_ID", "vendor-current");
  vi.stubEnv("VERCEL_URL", "staging-test.vercel.app");
  vi.stubEnv("PAYUNI_MERCHANT_ID", "TESTMER");
  vi.stubEnv("PAYUNI_HASH_KEY", "12345678901234567890123456789012");
  vi.stubEnv("PAYUNI_HASH_IV", "1234567890123456");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://celebrate-deal-staging.carry-digital-nomad.in.net");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://ocbugvgojrunvenozsbx.supabase.co");
  vi.stubEnv("DATABASE_URL", "postgresql:" + "//postgres.ocbugvgojrunvenozsbx:synthetic@aws-0-ap-northeast-1.pooler.supabase.com/postgres");
  vi.stubEnv("DIRECT_URL", "postgresql:" + "//postgres:synthetic@db.ocbugvgojrunvenozsbx.supabase.co/postgres");
  vi.stubEnv("STAGING_DATABASE_URL", "postgresql:" + "//postgres:synthetic@db.ocbugvgojrunvenozsbx.supabase.co/postgres");
}

describe("/billing/plans route", () => {
  it("identifies plan amounts as TWD without changing their values", async () => {
    const html = renderToStaticMarkup(await BillingPlansPage({}));
    expect(html).toContain("NT$99");
    expect(html).toContain("NT$3");
  });

  it("tells the merchant about a collected payment that activated nothing (A21-02)", async () => {
    mocks.webhookEventFindMany.mockResolvedValue([{ eventId: "manual:plan-superseded:payment-1" }]);
    mocks.paymentTransactionFindMany.mockResolvedValue([{ id: "payment-1", orderNumber: "CD-REPLACED-1", grossAmountCents: 9900, currency: "TWD" }]);

    const html = renderToStaticMarkup(await BillingPlansPage({}));

    expect(html).toContain("這筆付款需要平台處理");
    expect(html).toContain("CD-REPLACED-1");
    expect(mocks.webhookEventFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { vendorId: "vendor-current", status: "needs_manual_reconciliation", eventId: { startsWith: "manual:plan-superseded:" } },
    }));
    expect(mocks.paymentTransactionFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { vendorId: "vendor-current", id: { in: ["payment-1"] } } }));
  });

  it.each([
    [{ error: "confirming" }, "上一筆付款還在確認中"],
    [{ error: "manual_review" }, "正在由平台人工確認"],
    [{ error: "query_failed" }, "目前無法向金流確認上一筆付款的結果"],
    [{ status: "paid" }, "已確認上一筆付款成功"],
  ])("explains the outcome of asking PayUni about the earlier payment (%o)", async (query, message) => {
    const html = renderToStaticMarkup(await BillingPlansPage({ searchParams: Promise.resolve(query) }));
    expect(html).toContain(message);
    expect(html).not.toContain("這筆付款需要平台處理");
  });

  it("explains the acknowledged one-order retry while preserving the duplicate payment warning", async () => {
    enableLiveStagingPlans();
    vi.stubEnv("PAYUNI_MERCHANT_ID", PAYUNI_STAGING_RETRY_MERCHANT_ID);
    mocks.requireVendorFinance.mockResolvedValue({ vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: PAYUNI_STAGING_RETRY_VENDOR_ID }, member: { role: "owner" } });
    mocks.paymentTransactionCount.mockResolvedValue(1);
    const description = `staging-payuni-plan-v1:${JSON.stringify({
      deploymentHost: "staging-test.vercel.app", merchantId: PAYUNI_STAGING_RETRY_MERCHANT_ID, vendorId: PAYUNI_STAGING_RETRY_VENDOR_ID,
      expiresAt: "2099-01-01T00:00:00.000Z", retryAttemptId: "00000000-0000-4000-8000-000000000001", acknowledgedPendingTransactionId: PAYUNI_STAGING_RETRY_TRANSACTION_ID,
    })}`;
    mocks.findMany.mockResolvedValue([100, 200, 300].map((cents, index) => ({
      ...plans[0], id: `retry-plan-${index}`, code: ["staging-payuni-starter", "staging-payuni-growth", "staging-payuni-team-pro"][index],
      monthlyPriceCents: cents, isActive: false, description,
    })));
    const html = renderToStaticMarkup(await BillingPlansPage({}));
    expect(html).toContain("依您的同意");
    expect(html).toContain("建立一筆新付款");
    expect(html).toContain("可能出現兩筆付款");
    expect(html).toContain("無法再換方案重開");
    expect(html).not.toContain("不會自動取消、重送或建立替代付款");
    expect(html).not.toContain(PAYUNI_STAGING_RETRY_TRANSACTION_ID);
    expect(html).not.toContain('action="https://api.payuni.com.tw/api/upp"');
  });

  it("reports unresolved local checkouts only to the tenant owner without exposing or sending a form", async () => {
    enableLiveStagingPlans();
    mocks.paymentTransactionCount.mockResolvedValue(1);
    const html = renderToStaticMarkup(await BillingPlansPage({}));
    expect(html).toContain("不代表 PAYUNi 已收到交易或付款成功");
    expect(html).not.toContain('action="https://api.payuni.com.tw/api/upp"');
    expect(mocks.paymentTransactionCount).toHaveBeenCalledWith({ where: {
      vendorId: "vendor-current", providerName: "payuni", paymentMode: "platform", status: "pending",
    } });
    mocks.paymentTransactionCount.mockClear();
    mocks.requireVendorFinance.mockResolvedValue({ vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-current" }, member: { role: "finance" } });
    expect(renderToStaticMarkup(await BillingPlansPage({}))).not.toContain("尚有待確認的 PAYUNi 付款紀錄");
    expect(mocks.paymentTransactionCount).not.toHaveBeenCalled();
  });
  it("does not attribute a general concurrency conflict to a payment when none is pending", async () => {
    enableLiveStagingPlans();
    const query = { searchParams: Promise.resolve({ error: "conflict" }) };
    const noPending = renderToStaticMarkup(await BillingPlansPage(query));
    expect(noPending).toContain("方案更新發生衝突");
    expect(noPending).not.toContain("舊 PAYUNi 付款結果");
    mocks.paymentTransactionCount.mockResolvedValue(1);
    const pending = renderToStaticMarkup(await BillingPlansPage(query));
    expect(pending).toContain("舊 PAYUNi 付款結果尚未確認");
    expect(pending).not.toContain("方案更新發生衝突");
  });
  it("shows 1, 2 and 3 TWD only when all scoped staging prices are ready", async () => {
    enableLiveStagingPlans();
    const description = `staging-payuni-plan-v1:${JSON.stringify({ deploymentHost: "staging-test.vercel.app", merchantId: "TESTMER", vendorId: "vendor-current", expiresAt: "2099-01-01T00:00:00.000Z" })}`;
    mocks.findMany.mockResolvedValue([
      { ...plans[0], id: "starter", code: "staging-payuni-starter", name: "Starter", monthlyPriceCents: 100, isActive: false, description },
      { ...plans[0], id: "growth", code: "staging-payuni-growth", name: "Growth", monthlyPriceCents: 200, isActive: false, description },
      { ...plans[0], id: "team", code: "staging-payuni-team-pro", name: "Team / Pro", monthlyPriceCents: 300, isActive: false, description },
    ]);
    const ready = renderToStaticMarkup(await BillingPlansPage({}));
    expect(ready).toContain("NT$1");
    expect(ready).toContain("NT$2");
    expect(ready).toContain("NT$3");
    expect(ready).not.toContain("設定尚未通過檢查");
    mocks.findMany.mockResolvedValue([{ ...plans[0], code: "starter", monthlyPriceCents: 298000 }]);
    const blocked = renderToStaticMarkup(await BillingPlansPage({}));
    expect(blocked).toContain("設定尚未通過檢查");
    expect(blocked).not.toContain("NT$2,980");
  });

  it("hides an existing production payment form when the staging test switch is closed", async () => {
    enableLiveStagingPlans();
    vi.stubEnv("PAYUNI_STAGING_PLAN_TEST_ENABLED", "false");
    mocks.paymentTransactionFindFirst.mockResolvedValue({
      id: "pending-transaction", grossAmountCents: 100,
      metadata: {
        billingPurpose: "platform_subscription_checkout",
        platformSubscriptionId: "pending-subscription",
        billingPlanId: "starter-id",
        checkoutSession: { provider: "payuni", mode: "form_post", nextAction: "submit_payuni_upp_form", formMethod: "POST", formAction: "https://api.payuni.com.tw/api/upp", formPayload: { MerID: "TESTMER", Version: "2.0", EncryptInfo: "synthetic", HashInfo: "synthetic" } },
      },
    });
    mocks.subscriptionFindFirst.mockImplementation(async (query) => query.where?.status === "pending_payment"
      ? { id: "pending-subscription", plan: { code: "starter", monthlyPriceCents: 100 } }
      : null);
    const html = renderToStaticMarkup(await BillingPlansPage({ searchParams: Promise.resolve({ status: "checkout", transactionId: "pending-transaction" }) }));
    expect(html).toContain("找不到可安全繼續的方案付款");
    expect(html).not.toContain('action="https://api.payuni.com.tw/api/upp"');
  });
  it("renders only a pending form whose permit matches the current deployment and plan", async () => {
    enableLiveStagingPlans();
    const permit = `staging-payuni-plan-v1:${JSON.stringify({ deploymentHost: "staging-test.vercel.app", merchantId: "TESTMER", vendorId: "vendor-current", expiresAt: "2099-01-01T00:00:00.000Z" })}`;
    mocks.paymentTransactionFindFirst.mockResolvedValue({
      id: "pending-transaction", grossAmountCents: 100,
      metadata: {
        billingPurpose: "platform_subscription_checkout", platformSubscriptionId: "pending-subscription",
        billingPlanId: "starter-id", stagingPayUniPlanPermit: permit,
        checkoutSession: { provider: "payuni", mode: "form_post", nextAction: "submit_payuni_upp_form", formMethod: "POST", formAction: "https://api.payuni.com.tw/api/upp", formPayload: { MerID: "TESTMER", Version: "2.0", EncryptInfo: "synthetic", HashInfo: "synthetic" } },
      },
    });
    mocks.subscriptionFindFirst.mockImplementation(async (query) => query.where?.status === "pending_payment"
      ? { id: "pending-subscription", plan: { code: "staging-payuni-starter", monthlyPriceCents: 100, isActive: false, description: permit } }
      : null);
    const query = { searchParams: Promise.resolve({ status: "checkout", transactionId: "pending-transaction" }) };
    const ready = renderToStaticMarkup(await BillingPlansPage(query));
    expect(ready).toContain('action="https://api.payuni.com.tw/api/upp"');
    mocks.paymentTransactionFindFirst.mockResolvedValueOnce({
      id: "pending-transaction", grossAmountCents: 100,
      metadata: { billingPurpose: "platform_subscription_checkout", platformSubscriptionId: "pending-subscription", billingPlanId: "starter-id", stagingPayUniPlanPermit: "old-permit", checkoutSession: { provider: "payuni", mode: "form_post", nextAction: "submit_payuni_upp_form", formMethod: "POST", formAction: "https://api.payuni.com.tw/api/upp", formPayload: { MerID: "TESTMER", Version: "2.0", EncryptInfo: "synthetic", HashInfo: "synthetic" } } },
    });
    const stale = renderToStaticMarkup(await BillingPlansPage(query));
    expect(stale).not.toContain('action="https://api.payuni.com.tw/api/upp"');
  });
  it("queries only active ordinary plans and excludes global synthetic fixtures", async () => {
    await BillingPlansPage({});

    expect(mocks.findMany).toHaveBeenCalledWith({
      where: { OR: [{ isActive: true, id: { not: "wp4_synthetic_plan_v1" } }] },
      orderBy: { monthlyPriceCents: "asc" },
    });
    expect(mocks.subscriptionFindFirst).toHaveBeenCalledWith({
      where: { vendorId: "vendor-current", status: "active" },
      include: { plan: true },
      orderBy: { startedAt: "desc" },
    });
  });

  it("renders active plans while preserving their prices and quotas", async () => {
    const html = renderToStaticMarkup(await BillingPlansPage({}));

    expect(html).toContain("可用方案");
    expect(html).toContain("仍可購買的方案");
    expect(html).toContain("NT$99");
    expect(html).toContain("100 小時 / 月");
    expect(html).toContain("10 場 / 月");
    expect(html).toContain("50 人");
    expect(html).toMatch(/內含寄信<\/span><b[^>]*>10,000 封 \/ 月<\/b>/u);
    expect(html).toMatch(/金流手續費<\/span><b[^>]*>由統一金流收取<\/b>/u);
    for (const cancelled of ["平台金流月費", "交易服務費", "管理費", "2.5%"]) expect(html).not.toContain(cancelled);
    expect(html).not.toContain("停售方案");
    expect(html).not.toContain("已停止銷售的方案");
    expect(html).not.toContain("RETIRED");
    expect(html).toContain("選擇方案");
    expect(html).toContain('name="planId" value="plan-active"');
    expect(html).toContain('name="_csrf" value="csrf-test-token"');
    expect(html).toContain("待付款交易");
    expect(html).toContain("影片服務包含額度用完後會暫停新播放");
    expect(html).toContain("未啟用自動超額扣款");
    expect(html).toContain("儲存每 100 分鐘 NT$3");
  });

  it("marks the active subscription and does not render another purchase action", async () => {
    mocks.subscriptionFindFirst.mockImplementation(async (query) => (query.where?.status === "active"
      ? { id: "subscription-current", planId: "plan-active", plan: plans[0] }
      : null));

    const html = renderToStaticMarkup(await BillingPlansPage({}));

    expect(html).toContain("目前方案");
    expect(html).not.toContain("變更方案");
    expect(html).not.toContain("取消更換");
  });

  describe("a cheaper plan from next month (A22-03)", () => {
    const team = { ...plans[0]!, id: "plan-team", code: "TEAM", name: "Team / Pro", monthlyPriceCents: 1_280_000 };
    const checkoutForm = (planId: string) => `action="/api/billing/plans/select" method="post"><input type="hidden" name="_csrf" value="csrf-test-token"/><input type="hidden" name="planId" value="${planId}"/>`;
    const current = (scheduled: object | null, plan: object = team) => mocks.subscriptionFindFirst.mockImplementation(async (query) => {
      if (query.where?.status === "scheduled") return scheduled;
      return query.where?.status === "active" ? { id: "subscription-current", planId: "plan-team", plan } : null;
    });
    beforeEach(() => { mocks.findMany.mockResolvedValue([plans[0], team, { ...team, id: "plan-business", name: "Business", monthlyPriceCents: 2_000_000 }]); });

    it("offers no payment for the cheaper plan, and the normal checkout for a dearer one", async () => {
      current(null);
      const html = renderToStaticMarkup(await BillingPlansPage({}));
      expect(html).not.toContain(checkoutForm("plan-active"));
      expect(html).toContain('name="planId" value="plan-active"/><input type="hidden" name="shownMonthlyPriceCents" value="9900"/><input type="hidden" name="shownStartsAt"');
      expect(html).toContain(checkoutForm("plan-business"));
      expect(html).not.toContain("取消更換");
    });

    it("keeps the normal checkout while the current plan costs nothing", async () => {
      current(null, { ...team, monthlyPriceCents: 0 });
      expect(renderToStaticMarkup(await BillingPlansPage({}))).toContain(checkoutForm("plan-active"));
    });

    it("shows the scheduled plan next to the current one; only the owner can take it back", async () => {
      current({ startedAt: new Date("2099-01-01T00:00:00.000Z"), plan: { name: "Starter" } });
      const owner = renderToStaticMarkup(await BillingPlansPage({}));
      expect(visibleText(owner)).toContain("1 月 1 日起改成 Starter");
      expect(owner).toContain("取消更換");
      expect(mocks.subscriptionFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { vendorId: "vendor-current", status: "scheduled" } }));

      mocks.requireVendorFinance.mockResolvedValue({ vendor: { betaFeatureGrants: ["billing"], id: "vendor-current" }, member: { id: "member-accountant", role: "accountant", status: "active" } });
      const accountant = renderToStaticMarkup(await BillingPlansPage({}));
      expect(visibleText(accountant)).toContain("1 月 1 日起改成 Starter");
      expect(accountant).not.toContain("取消更換");
      expect(accountant).not.toContain('name="planId"');
    });

    it("offers no way back once the month of the change has begun", async () => {
      current({ startedAt: new Date("2020-01-01T00:00:00.000Z"), plan: { name: "Starter" } });
      const html = renderToStaticMarkup(await BillingPlansPage({}));
      expect(visibleText(html)).toContain("1 月 1 日起改成 Starter");
      expect(html).not.toContain("取消更換");
    });

    it("says that the change already started when 取消更換 came too late", async () => {
      current(null);
      const html = renderToStaticMarkup(await BillingPlansPage({ searchParams: Promise.resolve({ status: "plan_started" }) }));
      expect(html).toContain("方案已經更換，來不及取消。");
    });
  });

  it("allows non-owners to view prices but not change the subscription", async () => {
    mocks.requireVendorFinance.mockResolvedValue({
      vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-current" },
      member: { id: "member-accountant", role: "accountant", status: "active" },
    });

    const html = renderToStaticMarkup(await BillingPlansPage({}));

    expect(html).toContain("可用方案");
    expect(html).toContain("僅限商店擁有者異動");
    expect(html).not.toContain('name="planId"');
    expect(mocks.getCsrfToken).not.toHaveBeenCalled();
  });

  it("renders success and unavailable feedback from safe query states", async () => {
    const successHtml = renderToStaticMarkup(await BillingPlansPage({
      searchParams: Promise.resolve({ status: "changed" }),
    }));
    const errorHtml = renderToStaticMarkup(await BillingPlansPage({
      searchParams: Promise.resolve({ error: "unavailable" }),
    }));
    const providerHtml = renderToStaticMarkup(await BillingPlansPage({
      searchParams: Promise.resolve({ error: "provider_not_configured" }),
    }));

    expect(successHtml).toContain("方案已更新");
    expect(errorHtml).toContain("方案不存在或已停止銷售");
    expect(providerHtml).toContain("平台付款服務尚未完成設定");
  });

  const referralClick = (overrides: { ownerUserId?: string; memberships?: { id: string }[]; selfServeOwnerUserId?: string | null; code?: string; id?: string } = {}) => ({
    id: overrides.id ?? "click-platform-1",
    expiresAt: new Date(Date.now() + 60_000),
    referralCode: {
      id: "code-1",
      code: overrides.code ?? "AFF-A001",
      commissionRateBps: 2000,
      isActive: true,
      ownerUserId: overrides.ownerUserId ?? "user-referrer",
      selfServeOwnerUserId: overrides.selfServeOwnerUserId ?? null,
      owner: { name: "王小明", status: "active", memberships: overrides.memberships ?? [] },
    },
    attribution: null,
  });

  it("shows a server-validated readonly platform referrer from the cookie alone and carries it into checkout (M-1)", async () => {
    mocks.cookies.mockResolvedValue({ get: () => ({ value: "click-platform-1" }) });
    mocks.platformReferralClickFindUnique.mockResolvedValue(referralClick());

    // No ?referral=1: the friend came back after signing up / logging in / MFA.
    const html = renderToStaticMarkup(await BillingPlansPage({}));

    // One plain sentence for the friend: no code, name, attribution state or commission rules.
    expect(html).toContain("你是透過朋友的推薦連結來的。");
    expect(html).not.toMatch(/AFF-A001|王小明|推薦人 ID|歸因|佣金|第一期有折扣/u);
    expect(html).toContain('name="shownFirstPaymentCents" value="9900"');
    expect(html).toContain('name="platformReferralClickId" value="click-platform-1"');
    // The role lookup is bound to the current vendor only.
    expect(mocks.platformReferralClickFindUnique).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({
        referralCode: { select: expect.objectContaining({
          owner: { select: expect.objectContaining({ memberships: { where: { vendorId: "vendor-current", role: { in: ["owner", "admin", "accountant"] } }, select: { id: true }, take: 1 } }) },
        }) },
      }),
    }));
  });

  it("shows a plan without an email limit as 不限", async () => {
    mocks.findMany.mockResolvedValue([{ ...plans[0], includedEmails: 0 }]);

    expect(renderToStaticMarkup(await BillingPlansPage({}))).toMatch(/內含寄信<\/span><b[^>]*>不限<\/b>/u);
  });

  it("does not show a self-serve referrer's name on the plan page (m-3)", async () => {
    mocks.cookies.mockResolvedValue({ get: () => ({ value: "click-platform-1" }) });
    mocks.platformReferralClickFindUnique.mockResolvedValue(referralClick({ code: "k7p3mx9qrt", selfServeOwnerUserId: "user-referrer" }));
    mocks.platformReferralMonthlyTierFindUnique.mockResolvedValue({ tier: "novice", source: "tier", discountBps: 500 });

    const html = renderToStaticMarkup(await BillingPlansPage({ searchParams: Promise.resolve({ referral: "1" }) }));

    expect(html).toContain("你是透過朋友的推薦連結來的。第一次購買的第一期有折扣。");
    expect(html).not.toMatch(/k7p3mx9qrt|王小明|佣金/u);
    // The amount shown is the amount the form carries: NT$99 x 0.95 rounded up.
    expect(html).toContain("第一期 95 折：NT$95（原價 NT$99）");
    expect(html).toContain('name="shownFirstPaymentCents" value="9500"');
    expect(html).toContain('name="platformReferralClickId" value="click-platform-1"');
  });

  it("does not offer the referral to a vendor that already paid for a plan (m-2)", async () => {
    mocks.cookies.mockResolvedValue({ get: () => ({ value: "click-platform-1" }) });
    mocks.platformReferralClickFindUnique.mockResolvedValue(referralClick());
    mocks.paymentTransactionFindFirst.mockImplementation(async (query) => (query.where?.OR ? { id: "paid-before" } : null));

    const html = renderToStaticMarkup(await BillingPlansPage({}));

    expect(html).toContain("推薦只算第一次購買");
    expect(html).not.toContain("AFF-A001");
    expect(html).not.toContain("click-platform-1");
  });

  it("ignores a referral query parameter without a cookie", async () => {
    const html = renderToStaticMarkup(await BillingPlansPage({ searchParams: Promise.resolve({ referral: "1" }) }));

    expect(html).not.toContain("推薦");
    expect(html).not.toContain('name="platformReferralClickId" value="');
    expect(mocks.platformReferralClickFindUnique).not.toHaveBeenCalled();
  });

  it.each([
    ["the signed-in user's own code", "user-owner", []],
    ["a code owned by a finance role of this vendor", "user-accountant", [{ id: "member-accountant" }]],
  ])("shows the list price and nothing about a referral for %s (A22-01)", async (_label, ownerUserId, memberships) => {
    mocks.requireVendorFinance.mockResolvedValue({
      vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-current" },
      member: { role: "owner" },
      user: { id: "user-owner" },
    });
    mocks.cookies.mockResolvedValue({ get: () => ({ value: "click-self-1" }) });
    mocks.platformReferralClickFindUnique.mockResolvedValue(referralClick({ id: "click-self-1", code: "selfcode22", ownerUserId, memberships }));

    const html = renderToStaticMarkup(await BillingPlansPage({}));

    expect(html).not.toContain("推薦");
    expect(html).not.toContain("第一期");
    expect(html).toContain("NT$99");
    expect(html).toContain('name="shownFirstPaymentCents" value="9900"');
    expect(html).not.toContain("selfcode22");
    expect(html).not.toContain("click-self-1");
  });
});
