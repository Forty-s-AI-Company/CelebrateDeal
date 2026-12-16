import { Prisma, type PrismaClient } from "@prisma/client";

/**
 * 後台首頁（營運總覽）改版用的彙總查詢（2026-12）。
 *
 * 每個查詢都在資料庫內聚合，只回傳數字，不把原始資料列帶進應用程式記憶體；每一張表都以
 * 目前商家的 vendorId 篩選（報名經 RegistrationForm.vendorId，佣金分錄與佣金兩邊都帶 vendorId）。
 *
 * 口徑（沿用既有定義，不自創）：
 * - 報名：送出報名表的筆數（與 readDashboardRegistrationCounts 同一條件：報名表屬於本商家）。
 * - 觀看：成功進入直播間（trustLevel = ADMITTED_LIVE_SESSION）的不重複瀏覽器數，與
 *   readDashboardAnalyticsCounts、單場報表 loadLiveOverviewCounts 同一條件。trustLevel 直接和
 *   enum 字面值比較（不轉 text），(vendorId, trustLevel, eventType, createdAt) 索引才用得上。
 * - 數字磚的下單／營收：期間內建立、狀態為 paid（部分退款與全額退款都不算）、幣別 TWD 的訂單筆數與
 *   totalAmountCents 加總，條件與 readDashboardOrderSummary 相同，另外排除 isTestOrder（不扣款的
 *   測試結帳，與付款完成自動化、追單通知等既有路徑一致）。
 * - 各場圖表與成效排行的下單／營收（readDashboardLivePerformance）用單場分析頁的成交口徑：
 *   付款交易仍是 paid 的直播來源訂單。任何退款（含部分退款）都會把付款交易改成 partially_refunded
 *   或 refunded（PayUni 退款執行與對帳、webhook、手動退款），所以有退款的訂單兩頁都不算，退款的
 *   處理與數字磚相同；點進單場時筆數對得上。金額是新台幣訂單的 totalAmountCents。
 * - 佣金（只有財務角色會查）：期間內產生（attributedAt）的推廣佣金，金額取不可變分錄
 *   AffiliateCommissionLedgerEntry 的淨額（入帳加上退款／拒付沖回），與夥伴對帳單
 *   getAffiliatePortalStatement、月結 calculateSettlement 一樣只看分錄、不排除 void，
 *   不看歷史的 commissionAmountCents。作廢前都會先補沖回分錄，所以作廢的佣金淨額是 0。
 */

type OverviewDb = Pick<PrismaClient, "$queryRaw">;

const DAY_MS = 24 * 60 * 60 * 1000;

/** 首頁數字磚的期間（天）。 */
export const DASHBOARD_PERIOD_DAYS = 7;
/** 報名來源佔比的期間（天）。 */
export const DASHBOARD_SOURCE_PERIOD_DAYS = 30;
/** 「各場報名／觀看／下單」圖表顯示的場數。 */
export const DASHBOARD_LIVE_CHART_SIZE = 8;
/** 成效排行與圖表用同一批場次：只查圖表需要的最近幾場，不多查（審查 m-1）。 */
export const DASHBOARD_LIVE_POOL_SIZE = DASHBOARD_LIVE_CHART_SIZE;

/** 目前期間 [currentStart, now] 與前一期間 [previousStart, currentStart)。 */
export function dashboardPeriodWindows(now: Date, days = DASHBOARD_PERIOD_DAYS) {
  return {
    currentStart: new Date(now.getTime() - days * DAY_MS),
    previousStart: new Date(now.getTime() - 2 * days * DAY_MS),
  };
}

const toCount = (value: bigint | number | null | undefined) => Number(value ?? 0);

export type DashboardHeadlineWindow = {
  registrations: number;
  verifiedRegistrations: number;
  ordersCreated: number;
  paidOrders: number;
  revenueCents: number;
  /** 沒有要求佣金（非財務角色）時為 null，SQL 也不會讀佣金表。 */
  commissionCents: number | null;
};

export type DashboardHeadlineMetrics = {
  /** 商家是否建立過任何直播；沒有時首頁顯示空狀態，不用 0 冒充資料。 */
  hasLive: boolean;
  current: DashboardHeadlineWindow;
  previous: DashboardHeadlineWindow;
};

type HeadlineRow = {
  currentRegistrations: bigint | number;
  currentVerified: bigint | number;
  previousRegistrations: bigint | number;
  previousVerified: bigint | number;
  currentCreated: bigint | number;
  previousCreated: bigint | number;
  currentPaid: bigint | number;
  previousPaid: bigint | number;
  currentRevenue: bigint | number | null;
  previousRevenue: bigint | number | null;
  currentCommission?: bigint | number | null;
  previousCommission?: bigint | number | null;
  hasLive: boolean;
};

/**
 * 報名、訂單、營收的本期與前一期，一次查詢；`includeCommission` 為 true（財務角色）時同一次查詢
 * 也算佣金，否則完全不讀佣金表，佣金回傳 null。
 */
export async function readDashboardHeadlineMetrics(
  db: OverviewDb,
  vendorId: string,
  now: Date,
  { includeCommission }: { includeCommission: boolean },
): Promise<DashboardHeadlineMetrics> {
  const { currentStart, previousStart } = dashboardPeriodWindows(now);
  const commissionCte = includeCommission
    ? Prisma.sql`, commission AS (
      SELECT
        COALESCE(SUM(le."amountCents") FILTER (WHERE c."attributedAt" >= ${currentStart}), 0) AS "currentCommission",
        COALESCE(SUM(le."amountCents") FILTER (WHERE c."attributedAt" < ${currentStart}), 0) AS "previousCommission"
      FROM "AffiliateCommissionLedgerEntry" le
      INNER JOIN "AffiliateCommission" c
        ON c."vendorId" = le."vendorId" AND c."id" = le."affiliateCommissionId"
      WHERE le."vendorId" = ${vendorId}
        AND c."vendorId" = ${vendorId}
        AND c."attributedAt" >= ${previousStart}
    )`
    : Prisma.empty;
  const rows = await db.$queryRaw<HeadlineRow[]>(Prisma.sql`
    WITH regs AS (
      SELECT
        COUNT(*) FILTER (WHERE fs."createdAt" >= ${currentStart}) AS "currentRegistrations",
        COUNT(*) FILTER (WHERE fs."createdAt" >= ${currentStart} AND fs."verificationStatus" = 'VERIFIED') AS "currentVerified",
        COUNT(*) FILTER (WHERE fs."createdAt" < ${currentStart}) AS "previousRegistrations",
        COUNT(*) FILTER (WHERE fs."createdAt" < ${currentStart} AND fs."verificationStatus" = 'VERIFIED') AS "previousVerified"
      FROM "FormSubmission" fs
      INNER JOIN "RegistrationForm" rf ON rf."id" = fs."formId" AND rf."vendorId" = ${vendorId}
      WHERE fs."createdAt" >= ${previousStart}
    ), orders AS (
      SELECT
        COUNT(*) FILTER (WHERE co."createdAt" >= ${currentStart}) AS "currentCreated",
        COUNT(*) FILTER (WHERE co."createdAt" < ${currentStart}) AS "previousCreated",
        COUNT(*) FILTER (WHERE co."createdAt" >= ${currentStart} AND co."status" = 'paid' AND co."currency" = 'TWD') AS "currentPaid",
        COUNT(*) FILTER (WHERE co."createdAt" < ${currentStart} AND co."status" = 'paid' AND co."currency" = 'TWD') AS "previousPaid",
        COALESCE(SUM(co."totalAmountCents") FILTER (WHERE co."createdAt" >= ${currentStart} AND co."status" = 'paid' AND co."currency" = 'TWD'), 0) AS "currentRevenue",
        COALESCE(SUM(co."totalAmountCents") FILTER (WHERE co."createdAt" < ${currentStart} AND co."status" = 'paid' AND co."currency" = 'TWD'), 0) AS "previousRevenue"
      FROM "CommerceOrder" co
      WHERE co."vendorId" = ${vendorId}
        AND co."isTestOrder" = false
        AND co."createdAt" >= ${previousStart}
    )${commissionCte}
    SELECT regs.*, orders.*${includeCommission ? Prisma.sql`, commission.*` : Prisma.empty},
      EXISTS (SELECT 1 FROM "Live" l WHERE l."vendorId" = ${vendorId}) AS "hasLive"
    FROM regs, orders${includeCommission ? Prisma.sql`, commission` : Prisma.empty}
  `);
  const row = rows[0];
  const commission = (value: bigint | number | null | undefined) => (includeCommission ? toCount(value) : null);
  return {
    hasLive: Boolean(row?.hasLive),
    current: {
      registrations: toCount(row?.currentRegistrations),
      verifiedRegistrations: toCount(row?.currentVerified),
      ordersCreated: toCount(row?.currentCreated),
      paidOrders: toCount(row?.currentPaid),
      revenueCents: toCount(row?.currentRevenue),
      commissionCents: commission(row?.currentCommission),
    },
    previous: {
      registrations: toCount(row?.previousRegistrations),
      verifiedRegistrations: toCount(row?.previousVerified),
      ordersCreated: toCount(row?.previousCreated),
      paidOrders: toCount(row?.previousPaid),
      revenueCents: toCount(row?.previousRevenue),
      commissionCents: commission(row?.previousCommission),
    },
  };
}

export type DashboardAnalyticsWindows = {
  currentViews: number;
  previousViews: number;
  currentProductClicks: number;
  currentCtaClicks: number;
};

type AnalyticsWindowRow = Record<keyof DashboardAnalyticsWindows, bigint | number | null>;

/** 觀看（本期與前一期）、商品點擊與按鈕點擊（本期），一次查詢。 */
export async function readDashboardAnalyticsWindows(
  db: OverviewDb,
  vendorId: string,
  now: Date,
): Promise<DashboardAnalyticsWindows> {
  const { currentStart, previousStart } = dashboardPeriodWindows(now);
  const rows = await db.$queryRaw<AnalyticsWindowRow[]>(Prisma.sql`
    SELECT
      COUNT(DISTINCT "visitorId") FILTER (WHERE "eventType" = 'page_view' AND "createdAt" >= ${currentStart}) AS "currentViews",
      COUNT(DISTINCT "visitorId") FILTER (WHERE "eventType" = 'page_view' AND "createdAt" < ${currentStart}) AS "previousViews",
      COUNT(DISTINCT "visitorId") FILTER (WHERE "eventType" = 'product_click' AND "createdAt" >= ${currentStart}) AS "currentProductClicks",
      COUNT(DISTINCT "visitorId") FILTER (WHERE "eventType" = 'cta_click' AND "createdAt" >= ${currentStart}) AS "currentCtaClicks"
    FROM "AnalyticsEvent"
    WHERE "vendorId" = ${vendorId}
      AND "trustLevel" = 'ADMITTED_LIVE_SESSION'::"AnalyticsTrustLevel"
      AND "eventType" IN ('page_view', 'product_click', 'cta_click')
      AND "createdAt" >= ${previousStart}
  `);
  const row = rows[0];
  return {
    currentViews: toCount(row?.currentViews),
    previousViews: toCount(row?.previousViews),
    currentProductClicks: toCount(row?.currentProductClicks),
    currentCtaClicks: toCount(row?.currentCtaClicks),
  };
}

export type DashboardLivePerformance = {
  id: string;
  title: string;
  /** 直播所屬的銷售專案（未歸屬為 null）；只用來決定排行連結是否會通到需專案範圍的頁面，不影響任何數字。 */
  projectId: string | null;
  scheduledAt: Date;
  registrations: number;
  views: number;
  /**
   * 從這場直播頁面結帳、已成交的訂單：付款交易仍是 paid（與單場分析頁「直播來源已付款訂單」同一口徑；
   * 另外排除不扣款的測試訂單）。有任何退款的訂單付款交易已不是 paid，所以全額與部分退款都不算。
   * 筆數不分幣別（與單場分析頁相同），營收只算新台幣。
   */
  paidOrders: number;
  /** 上述訂單中新台幣訂單的 totalAmountCents 加總（沒有退款，不必扣）。 */
  revenueCents: number;
};

type LivePerformanceRow = {
  id: string;
  title: string;
  projectId: string | null;
  scheduledAt: Date;
  registrations: bigint | number | null;
  views: bigint | number | null;
  paidOrders: bigint | number | null;
  revenueCents: bigint | number | null;
};

/**
 * 最近幾場排定時間已到（狀態為已排程、直播中或已結束）的直播，各自的報名、觀看、下單與營收。
 * 直播與訂單的對應與成交口徑都沿用單場分析頁：付款交易 metadata.sourceLiveId 是這場（伺服器在結帳時
 * 寫入）、付款交易仍是 paid、訂單為 paid 或 partially_refunded（與分析頁相同的訂單條件；付款交易是
 * paid 時訂單實際上只會是 paid），兩邊都屬於本商家。新到舊排序。
 */
export async function readDashboardLivePerformance(
  db: OverviewDb,
  vendorId: string,
  now: Date,
  limit = DASHBOARD_LIVE_POOL_SIZE,
): Promise<DashboardLivePerformance[]> {
  const take = Math.max(1, Math.min(50, Math.floor(limit)));
  const rows = await db.$queryRaw<LivePerformanceRow[]>(Prisma.sql`
    WITH recent AS (
      SELECT l."id", l."title", l."projectId", l."scheduledAt"
      FROM "Live" l
      WHERE l."vendorId" = ${vendorId}
        AND l."status" IN ('scheduled', 'live', 'ended')
        AND l."scheduledAt" <= ${now}
      ORDER BY l."scheduledAt" DESC, l."id" DESC
      LIMIT ${take}
    ), regs AS (
      SELECT fs."liveId", COUNT(*) AS "registrations"
      FROM "FormSubmission" fs
      INNER JOIN "RegistrationForm" rf ON rf."id" = fs."formId" AND rf."vendorId" = ${vendorId}
      WHERE fs."liveId" IN (SELECT "id" FROM recent)
      GROUP BY fs."liveId"
    ), views AS (
      SELECT ae."liveId", COUNT(DISTINCT ae."visitorId") AS "views"
      FROM "AnalyticsEvent" ae
      WHERE ae."vendorId" = ${vendorId}
        AND ae."liveId" IN (SELECT "id" FROM recent)
        AND ae."trustLevel" = 'ADMITTED_LIVE_SESSION'::"AnalyticsTrustLevel"
        AND ae."eventType" = 'page_view'
      GROUP BY ae."liveId"
    ), orders AS (
      -- 從付款交易端查：每一場只讀 PaymentTransaction_vendorId_sourceLiveId_paid_idx 裡這場的已付款交易，
      -- 不再掃商家全部的已付款訂單。條件 pt."status" = 'paid' 與運算式必須和索引定義逐字相同。
      SELECT r."id" AS "liveId",
        COUNT(*) AS "paidOrders",
        COALESCE(SUM(co."totalAmountCents") FILTER (WHERE co."currency" = 'TWD'), 0) AS "revenueCents"
      FROM recent r
      INNER JOIN "PaymentTransaction" pt
        ON pt."vendorId" = ${vendorId}
        AND pt."status" = 'paid'
        AND pt."metadata"->>'sourceLiveId' = r."id"
      INNER JOIN "CommerceOrder" co
        ON co."vendorId" = ${vendorId} AND co."primaryPaymentTransactionId" = pt."id"
      WHERE co."status" IN ('paid', 'partially_refunded')
        AND co."isTestOrder" = false
      GROUP BY r."id"
    )
    SELECT r."id", r."title", r."projectId", r."scheduledAt",
      COALESCE(regs."registrations", 0) AS "registrations",
      COALESCE(views."views", 0) AS "views",
      COALESCE(orders."paidOrders", 0) AS "paidOrders",
      COALESCE(orders."revenueCents", 0) AS "revenueCents"
    FROM recent r
    LEFT JOIN regs ON regs."liveId" = r."id"
    LEFT JOIN views ON views."liveId" = r."id"
    LEFT JOIN orders ON orders."liveId" = r."id"
    ORDER BY r."scheduledAt" DESC, r."id" DESC
  `);
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    projectId: row.projectId ?? null,
    scheduledAt: row.scheduledAt,
    registrations: toCount(row.registrations),
    views: toCount(row.views),
    paidOrders: toCount(row.paidOrders),
    revenueCents: toCount(row.revenueCents),
  }));
}

export type DashboardRegistrationSourceKind = "promo" | "utm" | "direct";

export type DashboardRegistrationSources = Record<DashboardRegistrationSourceKind, number>;

/**
 * 近 N 天報名依來源分三類，每筆報名只算一類（與單場報表「來源成效」同一優先順序）：
 * 1. 推廣夥伴：報名帶有同商家的推廣點擊紀錄（FormSubmission.affiliateClickId → AffiliateClick，系統紀錄）。
 * 2. 連結參數：attribution.utm 的 source 或 campaign 是非空字串（瀏覽器自報，只作統計）。
 * 3. 其餘為直接或未標記。
 */
export async function readDashboardRegistrationSources(
  db: OverviewDb,
  vendorId: string,
  now: Date,
  days = DASHBOARD_SOURCE_PERIOD_DAYS,
): Promise<DashboardRegistrationSources> {
  const since = new Date(now.getTime() - days * DAY_MS);
  // JSON 路徑也以參數傳入（審查 N-5），即使之後 key 改成外部輸入也不會拼進 SQL 文字。
  const utmPresent = (key: "source" | "campaign") => {
    const path = ["utm", key];
    return Prisma.sql`(jsonb_typeof(fs."attribution" #> ${path}::text[]) = 'string' AND btrim(fs."attribution" #>> ${path}::text[]) <> '')`;
  };
  const rows = await db.$queryRaw<Array<{ kind: string; registrations: bigint | number }>>(Prisma.sql`
    SELECT
      CASE
        WHEN ac."id" IS NOT NULL THEN 'promo'
        WHEN ${utmPresent("source")} OR ${utmPresent("campaign")} THEN 'utm'
        ELSE 'direct'
      END AS "kind",
      COUNT(*) AS "registrations"
    FROM "FormSubmission" fs
    INNER JOIN "RegistrationForm" rf ON rf."id" = fs."formId" AND rf."vendorId" = ${vendorId}
    LEFT JOIN "AffiliateClick" ac ON ac."id" = fs."affiliateClickId" AND ac."vendorId" = ${vendorId}
    WHERE fs."createdAt" >= ${since}
    GROUP BY 1
  `);
  const result: DashboardRegistrationSources = { promo: 0, utm: 0, direct: 0 };
  for (const row of rows) {
    if (row.kind === "promo" || row.kind === "utm" || row.kind === "direct") result[row.kind] += toCount(row.registrations);
  }
  return result;
}
