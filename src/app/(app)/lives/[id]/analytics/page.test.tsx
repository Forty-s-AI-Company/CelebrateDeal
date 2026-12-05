import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendor: vi.fn(),
  requireVendorManagerContext: vi.fn(),
  getSalesProjectScope: vi.fn(),
  liveFindFirst: vi.fn(),
  analyticsFindMany: vi.fn(),
  formSubmissionCount: vi.fn(),
  liveChatMessageCount: vi.fn(),
  interactionEventCount: vi.fn(),
  paymentTransactionCount: vi.fn(),
  paymentTransactionAggregate: vi.fn(),
  emailDeliveryGroupBy: vi.fn(),
  liveInteractionRunFindMany: vi.fn(),
  liveInteractionResponseGroupBy: vi.fn(),
  liveInteractionResponseFindMany: vi.fn(),
  liveQuestionGroupBy: vi.fn(),
  liveQuestionFindMany: vi.fn(),
  queryRaw: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  requireVendorManager: mocks.requireVendor,
  requireVendorManagerContext: mocks.requireVendorManagerContext,
}));
vi.mock("@/lib/sales-project-scope", () => ({ getSalesProjectScope: mocks.getSalesProjectScope }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    live: { findFirst: mocks.liveFindFirst },
    analyticsEvent: { findMany: mocks.analyticsFindMany },
    formSubmission: { count: mocks.formSubmissionCount },
    liveChatMessage: { count: mocks.liveChatMessageCount },
    interactionEvent: { count: mocks.interactionEventCount },
    paymentTransaction: {
      count: mocks.paymentTransactionCount,
      aggregate: mocks.paymentTransactionAggregate,
    },
    liveInteractionRun: { findMany: mocks.liveInteractionRunFindMany },
    liveInteractionResponse: {
      groupBy: mocks.liveInteractionResponseGroupBy,
      findMany: mocks.liveInteractionResponseFindMany,
    },
    liveQuestion: {
      groupBy: mocks.liveQuestionGroupBy,
      findMany: mocks.liveQuestionFindMany,
    },
    emailDelivery: { groupBy: mocks.emailDeliveryGroupBy },
    $queryRaw: mocks.queryRaw,
  }),
}));

import LiveAnalyticsPage from "./page";

const live = {
  id: "live-current",
  title: "夏季直播",
  interactionScript: { id: "script-current", vendorId: "vendor-current", status: "published" },
  affiliateClicks: [{
    id: "affiliate-click-1",
    referralCode: "summer-partner",
    convertedAt: null,
    createdAt: new Date("2026-07-30T12:00:00.000Z"),
  }],
};

const recentEvents = Array.from({ length: 30 }, (_, index) => ({
  id: `recent-${index + 1}`,
  eventType: "page_view",
  visitorId: `visitor-${index + 1}`,
  trustLevel: "ADMITTED_LIVE_SESSION",
  createdAt: new Date(`2026-07-${String(30 - index).padStart(2, "0")}T12:00:00.000Z`),
}));
const verifiedAnalyticsSessions = [
  ...Array.from({ length: 40 }, (_, index) => ({ eventType: "page_view", visitorId: `view-session-${index}` })),
  ...Array.from({ length: 8 }, (_, index) => ({ eventType: "product_click", visitorId: `product-session-${index}` })),
  ...Array.from({ length: 6 }, (_, index) => ({ eventType: "cta_click", visitorId: `cta-session-${index}` })),
  ...Array.from({ length: 5 }, (_, index) => ({ eventType: "play_progress", visitorId: `progress-session-${index}` })),
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireVendor.mockResolvedValue({ id: "vendor-current" });
  mocks.requireVendorManagerContext.mockResolvedValue({
    auth: { user: { id: "user-current" } },
    vendor: { id: "vendor-current", timezone: "Asia/Taipei" },
  });
  mocks.getSalesProjectScope.mockResolvedValue({ projectId: null });
  mocks.liveFindFirst.mockResolvedValue(live);
  mocks.formSubmissionCount.mockResolvedValueOnce(6).mockResolvedValueOnce(4);
  mocks.liveChatMessageCount.mockResolvedValue(3);
  mocks.interactionEventCount.mockResolvedValue(7);
  mocks.paymentTransactionCount.mockResolvedValue(2);
  mocks.paymentTransactionAggregate.mockResolvedValue({
    _count: { _all: 0 },
    _sum: { grossAmountCents: null },
  });
  mocks.liveInteractionRunFindMany.mockResolvedValue([]);
  mocks.liveInteractionResponseGroupBy.mockResolvedValue([]);
  mocks.liveInteractionResponseFindMany.mockResolvedValue([]);
  mocks.liveQuestionGroupBy.mockResolvedValue([]);
  mocks.liveQuestionFindMany.mockResolvedValue([]);
  mocks.queryRaw.mockResolvedValue([{
    attributionKey: "summer-partner",
    name: "summer-partner",
    clicks: 1,
    registrations: 0,
    confirmedOrders: 0,
    pendingOrders: 0,
    confirmedGrossCents: 0,
  }]);
  mocks.emailDeliveryGroupBy.mockResolvedValue([
    { status: "sent", _count: { _all: 12 } },
    { status: "failed", _count: { _all: 1 } },
    { status: "exhausted", _count: { _all: 2 } },
  ]);
  mocks.analyticsFindMany
    .mockResolvedValueOnce(verifiedAnalyticsSessions)
    .mockResolvedValueOnce(recentEvents)
    .mockResolvedValue([]);
});

describe("/lives/[id]/analytics route", () => {
  it("uses full live-scoped event totals for KPIs and the conversion funnel when more than 30 events exist", async () => {
    const html = renderToStaticMarkup(await LiveAnalyticsPage({ params: Promise.resolve({ id: live.id }) }));

    expect(mocks.analyticsFindMany).toHaveBeenNthCalledWith(1, {
      where: {
        vendorId: "vendor-current",
        liveId: live.id,
        trustLevel: "ADMITTED_LIVE_SESSION",
        eventType: { in: ["page_view", "product_click", "cta_click", "play_progress"] },
      },
      select: { eventType: true, visitorId: true },
      distinct: ["eventType", "visitorId"],
    });
    expect(mocks.formSubmissionCount).toHaveBeenNthCalledWith(1, { where: { liveId: live.id, form: { vendorId: "vendor-current" } } });
    expect(mocks.formSubmissionCount).toHaveBeenNthCalledWith(2, { where: { liveId: live.id, verificationStatus: "VERIFIED", form: { vendorId: "vendor-current" } } });
    expect(html).toMatch(/觀看人次<\/p><p[^>]*>40<\/p>/);
    expect(html).toMatch(/商品點擊<\/p><p[^>]*>8<\/p>/);
    expect(html).toMatch(/按鈕點擊<\/p><p[^>]*>6<\/p>/);
    expect(html).toMatch(/播放進度<\/p><p[^>]*>5<\/p>/);
    expect(html).toContain('aria-label="商品點擊：8，相對觀看轉換率 20%"');
    expect(html).toContain('aria-label="按鈕點擊：6，相對觀看轉換率 15%"');
    expect(html).toMatch(/報名<\/p><p[^>]*>6<\/p>/);
    expect(html).toMatch(/Email 已驗證<\/p><p[^>]*>4<\/p>/);
    expect(html).toContain('aria-label="名單：4，相對觀看轉換率 10%"');
    expect(mocks.liveChatMessageCount).toHaveBeenCalledWith({ where: {
      vendorId: "vendor-current",
      liveId: live.id,
      source: "viewer",
      isSimulated: false,
      status: "visible",
      formSubmissionId: { not: null },
      roleId: null,
    } });
    expect(mocks.interactionEventCount).toHaveBeenCalledWith({ where: {
      eventType: { in: ["chat_message", "reminder"] },
      message: { not: null },
      isSimulated: true,
      script: { id: "script-current", vendorId: "vendor-current", status: "published" },
      role: { is: { vendorId: "vendor-current", isActive: true, isScheduled: true } },
    } });
    expect(html).toMatch(/真實觀眾留言<\/p><p[^>]*>3<\/p>/);
    expect(mocks.paymentTransactionCount).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-current",
        primaryCommerceOrder: { isNot: null },
        metadata: { path: ["sourceLiveId"], equals: live.id },
      },
    });
    expect(html).toMatch(/直播來源訂單（含待付款、已付款、失敗）<\/p><p[^>]*>2<\/p>/);
    expect(html).not.toContain("建立待付款訂單");
    expect(mocks.emailDeliveryGroupBy).toHaveBeenCalledWith({
      by: ["status"],
      where: { vendorId: "vendor-current", sourceLiveId: live.id },
      _count: { _all: true },
    });
    expect(html).toMatch(/Email 成功<\/p><p[^>]*>12<\/p>/);
    expect(html).toMatch(/Email 失敗<\/p><p[^>]*>3<\/p>/);
    expect(html).toMatch(/排程留言腳本<\/p><p[^>]*>7<\/p>/);
    expect(html).toContain("設定數，不列入轉換率");
    for (const name of ["觀看人次", "報名", "完成 Email 驗證", "商品點擊", "按鈕點擊", "播放進度", "真實留言", "直播來源訂單", "直播來源已付款訂單", "直播來源未付款訂單", "Email 寄送成功", "Email 寄送失敗", "排程留言腳本"]) {
      expect(html).toContain(`aria-label="${name}怎麼算"`);
    }
    expect(html).toContain("不是「還沒付款的訂單」");
    expect(html).toContain(`href="/lives/${live.id}/analytics/messages/export"`);
  });

  it("splits live-source orders into total, paid and unpaid, scoped to the current vendor", async () => {
    // paid 1 + pending 1 + failed 1 = 3 total
    mocks.paymentTransactionCount.mockImplementation(async ({ where }: { where: { status?: string } }) => (where.status === "paid" ? 1 : 3));

    const html = renderToStaticMarkup(await LiveAnalyticsPage({ params: Promise.resolve({ id: live.id }) }));

    expect(html).toMatch(/直播來源訂單（含待付款、已付款、失敗）<\/p><p[^>]*>3<\/p>/);
    expect(html).toMatch(/直播來源已付款訂單<\/p><p[^>]*>1<\/p>/);
    expect(html).toMatch(/直播來源未付款訂單<\/p><p[^>]*>2<\/p>/);
    for (const [arg] of mocks.paymentTransactionCount.mock.calls.slice(0, 2)) {
      expect(arg.where.vendorId).toBe("vendor-current");
      expect(arg.where.metadata).toEqual({ path: ["sourceLiveId"], equals: live.id });
    }
  });

  it("counts a paid sale and its revenue only when the order was fulfilled, never an oversold payment (A7 PR ③)", async () => {
    mocks.liveFindFirst.mockResolvedValue({ ...live, endedAt: new Date("2026-07-31T00:00:00.000Z") });
    await LiveAnalyticsPage({ params: Promise.resolve({ id: live.id }) });
    const fulfilled = { is: { vendorId: "vendor-current", status: { in: ["paid", "partially_refunded"] } } };
    const paidCount = mocks.paymentTransactionCount.mock.calls.map(([arg]) => arg.where).find((where) => where.status === "paid");
    expect(paidCount).toEqual({ vendorId: "vendor-current", status: "paid", primaryCommerceOrder: fulfilled, metadata: { path: ["sourceLiveId"], equals: live.id } });
    expect(mocks.paymentTransactionAggregate).toHaveBeenCalledTimes(2);
    for (const [arg] of mocks.paymentTransactionAggregate.mock.calls) {
      expect(arg.where).toMatchObject({ vendorId: "vendor-current", status: "paid", primaryCommerceOrder: fulfilled });
    }
  });
  it("returns 404 when the live belongs to another vendor", async () => {
    mocks.liveFindFirst.mockResolvedValue(null);
    await expect(LiveAnalyticsPage({ params: Promise.resolve({ id: "live-of-other-vendor" }) })).rejects.toThrow();
    expect(mocks.liveFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "live-of-other-vendor", vendorId: "vendor-current" }),
    }));
  });

  it("keeps the recent-event list limited to 30 live-scoped events", async () => {
    const html = renderToStaticMarkup(await LiveAnalyticsPage({ params: Promise.resolve({ id: live.id }) }));

    expect(mocks.analyticsFindMany).toHaveBeenNthCalledWith(2, {
      where: {
        vendorId: "vendor-current",
        liveId: live.id,
        OR: [
          { trustLevel: "ADMITTED_LIVE_SESSION" },
          { trustLevel: "VERIFIED_FORM_SUBMISSION", eventType: "lead_submit" },
        ],
      },
      orderBy: { createdAt: "desc" },
      take: 30,
    });
    expect(html).toContain("visitor-1");
    expect(html).toContain("visitor-30");
    expect(html).toContain("summer-partner");
  });

  it("shows an empty state when there are no recent events", async () => {
    mocks.analyticsFindMany
      .mockReset()
      .mockResolvedValueOnce(verifiedAnalyticsSessions)
      .mockResolvedValueOnce([])
      .mockResolvedValue([]);

    const html = renderToStaticMarkup(await LiveAnalyticsPage({ params: Promise.resolve({ id: live.id }) }));

    expect(html).toContain("目前沒有最近事件。");
    expect(html).not.toContain("visitor-1");
  });

  it("shows an empty state when there are no affiliate sources", async () => {
    mocks.liveFindFirst.mockResolvedValue({ ...live, affiliateClicks: [] });
    mocks.queryRaw.mockResolvedValue([]);

    const html = renderToStaticMarkup(await LiveAnalyticsPage({ params: Promise.resolve({ id: live.id }) }));

    expect(html).toContain("目前沒有推廣夥伴歸因資料。");
    expect(html).not.toContain("summer-partner");
  });
});
