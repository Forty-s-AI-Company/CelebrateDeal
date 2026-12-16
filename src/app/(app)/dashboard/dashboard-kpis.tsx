import { cache } from "react";
import { Eye, HandCoins, ShoppingCart, Users, Wallet } from "lucide-react";
import { SectionCard } from "@/components/ds/section-card";
import { StatTile, StatTileGrid, type StatTileChange } from "@/components/ds/stat-tile";
import { MetricHelp } from "@/components/metric-help";
import type { MetricKey } from "@/lib/metric-definitions";
import { calculateAnalyticsFunnel } from "@/lib/analytics-funnel";
import { getDb } from "@/lib/db";
import { formatCurrency } from "@/lib/format";
import {
  createDashboardMeasurement,
  dashboardMeasurementAttributes,
  emitDashboardMeasurement,
  readDashboardEmailCounts,
} from "@/lib/dashboard-read-model";
import {
  DASHBOARD_PERIOD_DAYS,
  dashboardPeriodWindows,
  readDashboardAnalyticsWindows,
  readDashboardHeadlineMetrics,
} from "@/lib/dashboard-overview-read-model";
import { realViewerMessageWhere, scheduledMessageEventWhere } from "@/lib/live-chat-analytics";

type DashboardPeriodNumbers = {
  registrations: number;
  views: number;
  paidOrders: number;
  revenueCents: number;
  /** 只有財務角色（owner／admin／accountant）會查；其他角色為 null，不顯示佣金磚。 */
  commissionCents: number | null;
};

export type DashboardKpiData = {
  /** 沒有任何直播、本期與前一期也都沒有任何數字：新商家，顯示空狀態而不是一排 0。 */
  brandNew: boolean;
  current: DashboardPeriodNumbers & {
    verifiedRegistrations: number;
    ordersCreated: number;
    productClicks: number;
  };
  previous: DashboardPeriodNumbers;
  viewerMessageCount: number;
  scheduledMessageCount: number;
  emailSentCount: number;
  emailFailedCount: number;
  funnel: ReturnType<typeof calculateAnalyticsFunnel>;
};

type DashboardKpiLoadResult = {
  data: DashboardKpiData | null;
  measurement: ReturnType<typeof createDashboardMeasurement>;
};

async function loadDashboardKpis(vendorId: string, diagnosticFailureScope: string | null, includeCommission: boolean): Promise<DashboardKpiLoadResult> {
  const db = getDb();
  const measurement = createDashboardMeasurement();
  const now = new Date();
  const { currentStart } = dashboardPeriodWindows(now);

  try {
    // Five reads in two bounded groups (peak three concurrent connections).
    const [headline, viewerMessageCount, scheduledMessageCount] = await Promise.all([
      measurement.measure("headline.aggregate", () => readDashboardHeadlineMetrics(db, vendorId, now, { includeCommission })),
      measurement.measure("viewer-message.count", () => db.liveChatMessage.count({ where: realViewerMessageWhere({ vendorId, createdAtGte: currentStart }) })),
      measurement.measure("scheduled-message.count", () => db.interactionEvent.count({ where: scheduledMessageEventWhere({ vendorId }) })),
    ]);
    if (diagnosticFailureScope === "analytics") throw new Error("dashboard_diagnostic_analytics_failure");
    const [analytics, emailCounts] = await Promise.all([
      measurement.measure("analytics.aggregate", () => readDashboardAnalyticsWindows(db, vendorId, now)),
      measurement.measure("email.grouped-count", () => readDashboardEmailCounts(db, vendorId, currentStart)),
    ]);
    const funnel = calculateAnalyticsFunnel({
      views: analytics.currentViews,
      productClicks: analytics.currentProductClicks,
      ctaClicks: analytics.currentCtaClicks,
      submissions: headline.current.verifiedRegistrations,
    });
    const current = {
      registrations: headline.current.registrations,
      verifiedRegistrations: headline.current.verifiedRegistrations,
      views: analytics.currentViews,
      paidOrders: headline.current.paidOrders,
      revenueCents: headline.current.revenueCents,
      commissionCents: headline.current.commissionCents,
      ordersCreated: headline.current.ordersCreated,
      productClicks: analytics.currentProductClicks,
    };
    const previous = {
      registrations: headline.previous.registrations,
      views: analytics.previousViews,
      paidOrders: headline.previous.paidOrders,
      revenueCents: headline.previous.revenueCents,
      commissionCents: headline.previous.commissionCents,
    };
    const anyActivity = [...Object.values(current), ...Object.values(previous)].some((value) => value !== 0 && value !== null)
      || viewerMessageCount !== 0 || emailCounts.sent !== 0 || emailCounts.failed !== 0;

    return {
      measurement,
      data: {
        brandNew: !headline.hasLive && !anyActivity,
        current,
        previous,
        viewerMessageCount,
        scheduledMessageCount,
        emailSentCount: emailCounts.sent,
        emailFailedCount: emailCounts.failed,
        funnel,
      },
    };
  } catch {
    return { measurement, data: null };
  }
}

/**
 * 頁首的數字磚與頁尾的「其他指標」讀同一份資料；React `cache()` 讓同一個請求只查一次。
 * 參數都是字串／null／布林，cache 才能比對。
 */
const loadDashboardKpisOnce = cache(loadDashboardKpis);

const PERIOD_LABEL = `較前 ${DASHBOARD_PERIOD_DAYS} 天`;
const formatCount = (value: number) => value.toLocaleString("zh-TW");
const formatTwd = (cents: number) => formatCurrency(cents, "TWD");

/**
 * 與前一期比較：前一期有數字時用百分比，前一期是 0 時改寫增加的數量（百分比沒有意義）。
 * 分母取絕對值：佣金淨額可能因拒付暫時為負，用負數當分母會把增減方向算反（審查 N-3）。
 */
export function periodChange(current: number, previous: number, format: (value: number) => string = formatCount): StatTileChange {
  if (previous === 0) {
    if (current === 0) return { value: "±0", direction: "flat", label: PERIOD_LABEL };
    return current > 0
      ? { value: `+${format(current)}`, direction: "up", label: PERIOD_LABEL }
      : { value: `-${format(-current)}`, direction: "down", label: PERIOD_LABEL };
  }
  const percent = Math.round(((current - previous) / Math.abs(previous)) * 100);
  if (percent === 0) return { value: "±0%", direction: "flat", label: PERIOD_LABEL };
  return { value: `${percent > 0 ? "+" : ""}${percent}%`, direction: percent > 0 ? "up" : "down", label: PERIOD_LABEL };
}

function DashboardMetricError() {
  return (
    <section role="alert" className="rounded-2xl border border-orange-200 bg-orange-50 p-5 text-sm text-orange-900">
      Dashboard KPI 暫時無法載入，明細資料不會因此重新送出。請稍後重新整理。
    </section>
  );
}

type HeadlineTile = {
  metric: MetricKey;
  label: string;
  icon: typeof Users;
  tone: "blue" | "teal" | "amber" | "rose" | "slate";
  current: number;
  previous: number;
  format: (value: number) => string;
  sentiment?: StatTileChange["sentiment"];
};

function DashboardHeadlineTiles({ data }: { data: DashboardKpiData }) {
  const empty = data.brandNew;
  const tiles: HeadlineTile[] = [
    { metric: "registrations", label: "報名", icon: Users, tone: "blue", current: data.current.registrations, previous: data.previous.registrations, format: formatCount },
    { metric: "views", label: "觀看", icon: Eye, tone: "teal", current: data.current.views, previous: data.previous.views, format: formatCount },
    { metric: "paidOrders", label: "下單", icon: ShoppingCart, tone: "amber", current: data.current.paidOrders, previous: data.previous.paidOrders, format: formatCount },
    { metric: "paidAmount", label: "營收", icon: Wallet, tone: "rose", current: data.current.revenueCents, previous: data.previous.revenueCents, format: formatTwd },
  ];
  // 佣金只給財務角色看（與 /affiliates/commissions 的 requireVendorFinance 同一份角色清單），其他角色只有四格。
  // 佣金是商家付給推廣夥伴的費用，增減不標示好壞。
  const currentCommission = data.current.commissionCents;
  const previousCommission = data.previous.commissionCents;
  const showCommission = currentCommission !== null && previousCommission !== null;
  if (showCommission) {
    tiles.push({ metric: "commission", label: "佣金", icon: HandCoins, tone: "slate", current: currentCommission, previous: previousCommission, format: formatTwd, sentiment: "neutral" });
  }
  return (
    <section aria-labelledby="dashboard-headline-title">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id="dashboard-headline-title" className="text-base font-semibold text-slate-950">近 {DASHBOARD_PERIOD_DAYS} 天</h2>
        <p className="text-xs text-slate-600">
          {empty ? "建立第一場直播後開始統計。" : `箭頭為${PERIOD_LABEL}的變化；${showCommission ? "營收與佣金" : "營收"}為新台幣。`}
        </p>
      </div>
      <StatTileGrid
        label={`近 ${DASHBOARD_PERIOD_DAYS} 天重點數字`}
        // 五格：手機兩欄、最後一格跨兩欄；四格：手機與平板 2×2，大螢幕一排四格。
        className={showCommission ? "max-sm:gap-2" : "max-sm:gap-2 md:grid-cols-2 xl:grid-cols-4"}
      >
        {tiles.map((tile) => (
          <StatTile
            key={tile.metric}
            label={tile.label}
            icon={tile.icon}
            tone={tile.tone}
            value={empty ? null : tile.format(tile.current)}
            emptyDescription="還沒有直播資料"
            change={empty ? undefined : { ...periodChange(tile.current, tile.previous, tile.format), ...(tile.sentiment ? { sentiment: tile.sentiment } : {}) }}
            footer={<MetricHelp metric={tile.metric} className="-ml-1.5" />}
            // 手機較緊湊，讓首屏放得下第一排數字。
            className={showCommission ? "last:col-span-2 max-sm:gap-2 max-sm:p-3 md:last:col-span-1" : "max-sm:gap-2 max-sm:p-3"}
          />
        ))}
      </StatTileGrid>
    </section>
  );
}

type DashboardKpisProps = {
  vendorId: string;
  diagnosticFailureScope?: string | null;
  /** 目前成員是財務角色（isVendorFinanceRole）時才為 true；預設不查也不顯示佣金。 */
  showCommission?: boolean;
};

/**
 * 頁首的數字磚（報名、觀看、下單、營收；財務角色另有佣金），帶讀取量測屬性。
 * 數字磚與「其他指標」要傳同一組參數，React cache 才會共用同一次讀取。
 */
export default async function DashboardKpis({ vendorId, diagnosticFailureScope = null, showCommission = false }: DashboardKpisProps) {
  const result = await loadDashboardKpisOnce(vendorId, diagnosticFailureScope, showCommission);
  const measurement = result.measurement.snapshot();
  emitDashboardMeasurement("kpis", measurement);
  return (
    <div data-dashboard-scope="kpis" {...dashboardMeasurementAttributes(measurement)}>
      {result.data ? <DashboardHeadlineTiles data={result.data} /> : <DashboardMetricError />}
    </div>
  );
}

function SecondaryMetricsContent({ data }: { data: DashboardKpiData }) {
  // 分子（不重複報名）與分母（觀看人次）不是同一群人，比例可能超過 100%；超過時不顯示會誤導的數字。
  const conversionRate = data.current.views > 0
    ? Math.round((data.current.verifiedRegistrations / data.current.views) * 1000) / 10
    : 0;
  const conversionDisplay = conversionRate > 100 ? "超過 100%（口徑不同）" : `${conversionRate}%`;
  const metrics: ReadonlyArray<{ metric: MetricKey; label: string; value: string }> = [
    { metric: "verifiedRegistrations", label: "完成 Email 驗證", value: formatCount(data.current.verifiedRegistrations) },
    { metric: "ordersCreated", label: "訂單建立（含未付款）", value: formatCount(data.current.ordersCreated) },
    { metric: "productClicks", label: "商品點擊", value: formatCount(data.current.productClicks) },
    { metric: "viewToRegistrationRatio", label: "已驗證報名數 ÷ 觀看人次（約略比例，兩者不是同一群人）", value: conversionDisplay },
    { metric: "emailSent", label: "Email 寄送成功", value: formatCount(data.emailSentCount) },
    { metric: "emailFailed", label: "Email 寄送失敗（含重試用盡）", value: formatCount(data.emailFailedCount) },
    { metric: "viewerMessages", label: "真實留言", value: formatCount(data.viewerMessageCount) },
    { metric: "scheduledMessages", label: "排程留言腳本（設定數，不限期間）", value: formatCount(data.scheduledMessageCount) },
  ];
  return (
    <SectionCard
      title="其他指標"
      description={`近 ${DASHBOARD_PERIOD_DAYS} 天，與上方數字同一期間；排程留言腳本是目前的設定數。`}
    >
      <dl className="grid gap-x-6 sm:grid-cols-2 xl:grid-cols-4">
        {metrics.map((item) => (
          <div key={item.metric} className="flex min-w-0 items-start justify-between gap-3 border-b border-border py-2.5">
            <dt className="min-w-0 text-sm text-slate-600 [overflow-wrap:anywhere]">
              {item.label}
              <MetricHelp metric={item.metric} className="-ml-1.5" />
            </dt>
            <dd className="shrink-0 text-base font-semibold text-slate-950 tabular-nums">{item.value}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-5">
        <h3 className="text-sm font-semibold text-slate-950">轉換漏斗</h3>
        <p className="mt-0.5 text-xs text-slate-600">觀看與點擊只計入已成功進入直播間的不重複觀看人次；報名只計完成 Email 驗證的正式名單。</p>
        <ol className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {data.funnel.map((step) => (
            <li key={step.key} aria-label={`${step.label}：${step.count}，相對觀看轉換率 ${step.percentage}%`} className="rounded-xl bg-surface-muted px-3 py-2.5">
              <div className="flex items-baseline justify-between gap-3 text-sm">
                <span className="text-slate-700">{step.label}</span>
                <span className="text-xs text-slate-600 tabular-nums">{step.percentage}%</span>
              </div>
              <p className="mt-1 text-lg font-semibold text-slate-950 tabular-nums">{formatCount(step.count)}</p>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-slate-200" aria-hidden="true">
                <div className="h-full rounded-full bg-primary" style={{ width: `${Math.min(step.percentage, 100)}%` }} />
              </div>
            </li>
          ))}
        </ol>
      </div>
    </SectionCard>
  );
}

/**
 * 頁尾的「其他指標」：Email、留言、點擊與漏斗等次要數字，和數字磚共用同一次讀取。
 * 讀取失敗時頁首已顯示錯誤，這裡不重複；新商家沒有任何資料時也不顯示一排 0。
 */
export async function DashboardSecondaryMetrics({ vendorId, diagnosticFailureScope = null, showCommission = false }: DashboardKpisProps) {
  const result = await loadDashboardKpisOnce(vendorId, diagnosticFailureScope, showCommission);
  if (!result.data || result.data.brandNew) return null;
  return <div className="mt-6"><SecondaryMetricsContent data={result.data} /></div>;
}
