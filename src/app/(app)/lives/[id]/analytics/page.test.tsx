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
  attendanceFindMany: vi.fn(),
  watchProgressFindMany: vi.fn(),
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
    liveRegistrationAttendance: { findMany: mocks.attendanceFindMany },
    liveWatchProgress: { findMany: mocks.watchProgressFindMany },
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

/**
 * Registration counts are recognised by their `where`, not by call order (D3 review nit-2):
 * all registrations → `all`, verified registrations → `verified`.
 */
function registrationCounts(all: number, verified: number) {
  mocks.formSubmissionCount.mockImplementation(async ({ where }: { where: { verificationStatus?: string } }) => (
    where.verificationStatus === "VERIFIED" ? verified : all
  ));
}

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

const affiliateRows = [{
  attributionKey: "summer-partner",
  name: "summer-partner",
  clicks: 1,
  registrations: 0,
  confirmedOrders: 0,
  pendingOrders: 0,
  confirmedGrossCents: 0,
}];
let sourceRows: Record<string, unknown>[] = [];

function sourceRow(partial: Record<string, unknown>) {
  return {
    kind: "direct",
    rank: null,
    promoKey: null,
    promoName: null,
    utmSource: null,
    utmCampaign: null,
    registrations: 0,
    verified: 0,
    attended: 0,
    paidOrders: 0,
    paidCents: 0,
    groupCount: 1,
    ...partial,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  sourceRows = [];
  mocks.requireVendor.mockResolvedValue({ id: "vendor-current" });
  mocks.requireVendorManagerContext.mockResolvedValue({
    auth: { user: { id: "user-current" } },
    vendor: { id: "vendor-current", timezone: "Asia/Taipei" },
  });
  mocks.getSalesProjectScope.mockResolvedValue({ projectId: null });
  mocks.liveFindFirst.mockResolvedValue(live);
  // 6 registrations, 4 verified; the verified count is queried once and shared with the attendance block.
  registrationCounts(6, 4);
  mocks.attendanceFindMany.mockResolvedValue([]);
  mocks.watchProgressFindMany.mockResolvedValue([]);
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
  // Two raw queries share $queryRaw: the affiliate table (scoped_clicks) and WO-D2 source performance.
  mocks.queryRaw.mockImplementation(async (query: { sql: string }) => (
    query.sql.includes("scoped_clicks") ? affiliateRows : sourceRows
  ));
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
    expect(mocks.formSubmissionCount).toHaveBeenCalledWith({ where: { liveId: live.id, form: { vendorId: "vendor-current" } } });
    expect(mocks.formSubmissionCount).toHaveBeenCalledWith({ where: { liveId: live.id, verificationStatus: "VERIFIED", form: { vendorId: "vendor-current" } } });
    // The verified count is shared by the「Email 已驗證」card and the attendance rate: two counts in total.
    expect(mocks.formSubmissionCount).toHaveBeenCalledTimes(2);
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
    // D3 review nit-3: another vendor's live never reaches the attendance queries.
    expect(mocks.formSubmissionCount).not.toHaveBeenCalled();
    expect(mocks.attendanceFindMany).not.toHaveBeenCalled();
    expect(mocks.watchProgressFindMany).not.toHaveBeenCalled();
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

  describe("來源成效（WO-D2）", () => {
    function sourceSection(html: string) {
      const match = html.match(/<section[^>]*aria-labelledby="source-performance-title"[\s\S]*?<\/section>/);
      expect(match).not.toBeNull();
      return match![0];
    }

    it("沒有報名時顯示「還沒有資料」，並附上怎麼算與可信度說明", async () => {
      const section = sourceSection(renderToStaticMarkup(await LiveAnalyticsPage({ params: Promise.resolve({ id: live.id }) })));

      expect(section).toContain("來源成效");
      expect(section).toContain("還沒有資料");
      expect(section).not.toContain("<table");
      expect(section).toContain('aria-label="來源成效怎麼算"');
      expect(section).toContain("連結參數是瀏覽器自己帶的字串");
    });

    it("來源列帶可信度標示、金額格式與合計；查詢綁目前商家與這場直播", async () => {
      sourceRows = [
        sourceRow({ kind: "promo", rank: 1, promoKey: "summer-partner", promoName: "summer-partner", registrations: 8, verified: 6, attended: 5, paidOrders: 2, paidCents: 300_000 }),
        sourceRow({ kind: "utm", rank: 2, utmSource: "newsletter", utmCampaign: "spring", registrations: 5, verified: 4, attended: 0, paidOrders: 1, paidCents: 100_000 }),
        sourceRow({ kind: "direct", registrations: 3, verified: 2, attended: 0 }),
      ];

      const html = renderToStaticMarkup(await LiveAnalyticsPage({ params: Promise.resolve({ id: live.id }) }));
      const section = sourceSection(html);

      const sourceQuery = mocks.queryRaw.mock.calls.map(([query]) => query as { sql: string; values: unknown[] }).find((query) => !query.sql.includes("scoped_clicks"));
      expect(sourceQuery?.values).toEqual(expect.arrayContaining(["vendor-current", live.id]));
      expect(section).toContain(">summer-partner</th>");
      expect(section).toContain("系統紀錄");
      expect(section).toContain(">newsletter / spring</th>");
      expect(section).toContain("依連結參數，可能不完整");
      expect(section).toContain(">直接或未標記</th>");
      expect(section).toContain("沒有來源資料");
      expect(section).toMatch(/<tfoot>[\s\S]*合計[\s\S]*>16<\/td>/);
      expect(section).toContain("NT$3,000");
      expect(section).toContain("NT$4,000");
    });

    it("連結參數含 HTML 或腳本時以文字顯示（被跳脫），不會變成標籤", async () => {
      sourceRows = [
        sourceRow({ kind: "utm", rank: 1, utmSource: "<img src=x onerror=alert(1)>", utmCampaign: "\"><script>alert(2)</script>", registrations: 1, verified: 1 }),
      ];

      const section = sourceSection(renderToStaticMarkup(await LiveAnalyticsPage({ params: Promise.resolve({ id: live.id }) })));

      expect(section).not.toContain("<img");
      expect(section).not.toContain("<script");
      expect(section).toContain("&lt;img src=x onerror=alert(1)&gt;");
    });

    it("出席被隱藏的來源不顯示人數（0 人也一樣），並說明原因；合併的來源與無法對應的訂單另有說明", async () => {
      sourceRows = [
        sourceRow({ kind: "promo", rank: 1, promoName: "tiny", registrations: 3, verified: 3, attended: 2 }),
        sourceRow({ kind: "direct", registrations: 20, verified: 15, attended: 9 }),
        sourceRow({ kind: "other", registrations: 4, verified: 2, attended: 0, groupCount: 3, utmGroups: 2 }),
        sourceRow({ kind: "unmatched", paidOrders: 1, paidCents: 50_000 }),
      ];

      const section = sourceSection(renderToStaticMarkup(await LiveAnalyticsPage({ params: Promise.resolve({ id: live.id }) })));

      expect(section.match(/人數太少，不顯示/g)).toHaveLength(3);
      expect(section).toContain("所以整欄出席都不顯示");
      expect(section).toContain("有來源人數太少時整欄不顯示");
      expect(section).not.toMatch(/為保護隱私不顯示/);
      expect(section).toContain("其他（3 個來源）");
      expect(section).toContain("多個來源合併，含連結參數");
      expect(section).toContain("無法對應報名的訂單");
      expect(section).toContain("訂單沒有對應報名");
      expect(section).toContain("整場出席見上方出席區塊");
      expect(section).toContain("其餘合併為「其他」");
      expect(section).toContain("0 人也一樣");
      expect(section).toContain("含「其他」與「直接或未標記」");
      expect(section).toContain("NT$500");
    });

    it("人數夠多的來源照常顯示出席人數", async () => {
      sourceRows = [
        sourceRow({ kind: "promo", rank: 1, promoName: "a", registrations: 14, verified: 12, attended: 6 }),
        sourceRow({ kind: "direct", registrations: 14, verified: 12, attended: 7 }),
      ];

      const section = sourceSection(renderToStaticMarkup(await LiveAnalyticsPage({ params: Promise.resolve({ id: live.id }) })));

      expect(section).not.toContain("人數太少，不顯示");
      expect(section).not.toContain("所以整欄出席都不顯示");
      expect(section).toMatch(/<td[^>]*>6<\/td>/);
      expect(section).toMatch(/<td[^>]*>7<\/td>/);
    });
  });

  describe("出席區塊（WO-D3）", () => {
    function attendanceSection(html: string) {
      const match = html.match(/<section[^>]*aria-labelledby="attendance-title"[\s\S]*?<\/section>/);
      expect(match).not.toBeNull();
      return match![0];
    }

    /** One attendance row per watch time; registrant fields on a row must never reach the HTML. */
    function attendeesWatching(seconds: number[]) {
      mocks.attendanceFindMany.mockResolvedValue(seconds.map((_, index) => ({
        formSubmissionId: `reg-${index + 1}`,
        ...(index === 0 ? { formSubmission: { name: "王小明", email: "ming@example.test" } } : {}),
      })));
      mocks.watchProgressFindMany.mockResolvedValue(seconds.map((watchedSeconds, index) => ({ formSubmissionId: `reg-${index + 1}`, watchedSeconds })));
    }

    it("顯示出席人數、出席率、平均與中位觀看時間、分布與固定附註，查詢都綁目前商家與這場直播", async () => {
      registrationCounts(30, 20);
      attendeesWatching([60, 120, 180, 240, 240, 1_800, 2_000, 2_400, 3_000, 3_600]);

      const html = renderToStaticMarkup(await LiveAnalyticsPage({ params: Promise.resolve({ id: live.id }) }));
      const section = attendanceSection(html);

      const registration = { liveId: live.id, verificationStatus: "VERIFIED", form: { vendorId: "vendor-current" } };
      expect(mocks.formSubmissionCount).toHaveBeenCalledWith({ where: registration });
      expect(mocks.formSubmissionCount).toHaveBeenCalledTimes(2);
      expect(mocks.attendanceFindMany).toHaveBeenCalledWith({
        where: { vendorId: "vendor-current", liveId: live.id, formSubmission: registration },
        select: { formSubmissionId: true },
      });
      expect(mocks.watchProgressFindMany).toHaveBeenCalledWith({
        where: { vendorId: "vendor-current", liveId: live.id, formSubmission: registration },
        select: { formSubmissionId: true, watchedSeconds: true },
      });
      expect(section).toMatch(/出席人數<\/p><p[^>]*>10<\/p>/);
      expect(section).toMatch(/出席率<\/p><p[^>]*>50%<\/p>/);
      expect(section).toContain("已驗證報名 20 人中");
      // Same single count as the「Email 已驗證」card.
      expect(html).toMatch(/Email 已驗證<\/p><p[^>]*>20<\/p>/);
      // average 13640 / 10 = 1364 s → 23 min; median (240 + 1800) / 2 = 1020 s → 17 min. Whole minutes only.
      expect(section).toMatch(/平均觀看時間<\/p><p[^>]*>約 23 分<\/p>/);
      expect(section).toMatch(/中位觀看時間<\/p><p[^>]*>約 17 分<\/p>/);
      expect(section).not.toMatch(/\d+ 秒/);
      expect(section).toContain('aria-label="0–5 分鐘：5 人"');
      expect(section).toContain('aria-label="5–15 分鐘：0 人"');
      expect(section).toContain('aria-label="15–30 分鐘：0 人"');
      expect(section).toContain('aria-label="30 分鐘以上：5 人"');
      expect(section).not.toContain("已和相鄰組別合併");
      expect(section).toContain("出席與觀看時間以報名時使用的瀏覽器為準；在其他裝置觀看的人不會被計入，實際數字可能較高。");
      for (const name of ["出席", "出席率", "觀看時間", "觀看時間分布"]) {
        expect(section).toContain(`aria-label="${name}怎麼算"`);
      }
      expect(section).not.toContain("王小明");
      expect(section).not.toMatch(/@example\.test|ming@/);
      expect(section).not.toMatch(/reg-\d/);
      expect(section).not.toContain("不分場次");
    });

    it("出席少於 5 人：只顯示出席人數與出席率，觀看時間與分布都不顯示", async () => {
      attendeesWatching([120, 750, 2_760, 3_000]);

      const section = attendanceSection(renderToStaticMarkup(await LiveAnalyticsPage({ params: Promise.resolve({ id: live.id }) })));

      expect(section).toMatch(/出席人數<\/p><p[^>]*>4<\/p>/);
      expect(section).toMatch(/出席率<\/p><p[^>]*>100%<\/p>/);
      expect(section).toContain("出席人數少於 5 人，為保護觀眾隱私不顯示觀看時間。");
      expect(section).not.toContain("平均觀看時間");
      expect(section).not.toContain("中位觀看時間");
      expect(section).not.toContain("觀看時間分布");
      expect(section).not.toMatch(/分鐘：\d+ 人/);
      expect(section).not.toMatch(/\d+ 分 \d+ 秒|\d+ 秒/);
      expect(section).toContain("出席與觀看時間以報名時使用的瀏覽器為準");
      expect(section).not.toContain("王小明");
    });

    it("分布中 1 到 4 人的組與相鄰組合併，並說明原因；不顯示小組的確切人數", async () => {
      registrationCounts(30, 20);
      attendeesWatching([...Array(5).fill(60), ...Array(6).fill(600), 1_200]);

      const section = attendanceSection(renderToStaticMarkup(await LiveAnalyticsPage({ params: Promise.resolve({ id: live.id }) })));

      expect(section).toMatch(/出席人數<\/p><p[^>]*>12<\/p>/);
      expect(section).toContain('aria-label="0–5 分鐘：5 人"');
      expect(section).toContain('aria-label="5 分鐘以上：7 人"');
      expect(section).not.toContain("15–30 分鐘");
      expect(section).not.toMatch(/：[1-4] 人/);
      expect(section).toContain("人數少於 5 人的組別已和相鄰組別合併，以保護觀眾隱私。");
    });

    it("沒有出席資料時顯示「還沒有資料」而不是 0%", async () => {
      const html = renderToStaticMarkup(await LiveAnalyticsPage({ params: Promise.resolve({ id: live.id }) }));
      const section = attendanceSection(html);

      expect(section).toContain("還沒有資料");
      expect(section).not.toContain("0%");
      expect(section).not.toContain("出席人數");
      expect(section).toContain("出席與觀看時間以報名時使用的瀏覽器為準");
    });

    it("指定場次或常青直播註明是所有場次的合計", async () => {
      mocks.liveFindFirst.mockResolvedValueOnce({ ...live, sessionMode: "fixed_sessions" });
      const fixed = attendanceSection(renderToStaticMarkup(await LiveAnalyticsPage({ params: Promise.resolve({ id: live.id }) })));
      expect(fixed).toContain("這場直播有多個場次，這裡是所有場次的合計，不分場次。");

      mocks.analyticsFindMany.mockResolvedValueOnce(verifiedAnalyticsSessions).mockResolvedValueOnce(recentEvents);
      mocks.liveFindFirst.mockResolvedValueOnce({ ...live, isEvergreen: true });
      const evergreen = attendanceSection(renderToStaticMarkup(await LiveAnalyticsPage({ params: Promise.resolve({ id: live.id }) })));
      expect(evergreen).toContain("不分場次");
    });
  });
});
