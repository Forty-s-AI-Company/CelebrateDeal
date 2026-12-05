import { Card } from "@/components/ui";
import { MetricHelp } from "@/components/metric-help";
import type { MetricKey } from "@/lib/metric-definitions";
import { calculateAnalyticsFunnel } from "@/lib/analytics-funnel";
import { getDb } from "@/lib/db";
import { formatCurrency } from "@/lib/format";
import {
  createDashboardMeasurement,
  dashboardMeasurementAttributes,
  emitDashboardMeasurement,
  readDashboardAnalyticsCounts,
  readDashboardEmailCounts,
  readDashboardOrderSummary,
  readDashboardRegistrationCounts,
} from "@/lib/dashboard-read-model";
import { realViewerMessageWhere, scheduledMessageEventWhere } from "@/lib/live-chat-analytics";

function getDateDaysAgo(days: number) {
  return new Date(Date.now() - 1000 * 60 * 60 * 24 * days);
}

type DashboardKpiData = {
  registrationCount: number;
  verifiedRegistrationCount: number;
  viewerMessageCount: number;
  scheduledMessageCount: number;
  orderCreatedCount: number;
  paidOrderCount: number;
  paidAmountCents: number;
  emailSentCount: number;
  emailFailedCount: number;
  viewCount: number;
  productClicks: number;
  funnel: ReturnType<typeof calculateAnalyticsFunnel>;
};

type DashboardKpiLoadResult = {
  data: DashboardKpiData | null;
  measurement: ReturnType<typeof createDashboardMeasurement>;
};

async function loadDashboardKpis(vendorId: string, diagnosticFailureScope: string | null): Promise<DashboardKpiLoadResult> {
  const db = getDb();
  const measurement = createDashboardMeasurement();
  const sevenDaysAgo = getDateDaysAgo(7);

  try {
    // Keep database concurrency bounded while avoiding six serial round trips.
    const [registrationCounts, viewerMessageCount, scheduledMessageCount] = await Promise.all([
      measurement.measure("registration.grouped-count", () => readDashboardRegistrationCounts(db, vendorId, sevenDaysAgo)),
      measurement.measure("viewer-message.count", () => db.liveChatMessage.count({ where: realViewerMessageWhere({ vendorId, createdAtGte: sevenDaysAgo }) })),
      measurement.measure("scheduled-message.count", () => db.interactionEvent.count({ where: scheduledMessageEventWhere({ vendorId }) })),
    ]);
    if (diagnosticFailureScope === "analytics") throw new Error("dashboard_diagnostic_analytics_failure");
    const [analyticsCounts, orderSummary, emailCounts] = await Promise.all([
      measurement.measure("analytics.aggregate", () => readDashboardAnalyticsCounts(db, vendorId, sevenDaysAgo)),
      measurement.measure("order.grouped-summary", () => readDashboardOrderSummary(db, vendorId, sevenDaysAgo)),
      measurement.measure("email.grouped-count", () => readDashboardEmailCounts(db, vendorId, sevenDaysAgo)),
    ]);
    const funnel = calculateAnalyticsFunnel({
      views: analyticsCounts.views,
      productClicks: analyticsCounts.productClicks,
      ctaClicks: analyticsCounts.ctaClicks,
      submissions: registrationCounts.verified,
    });

    return {
      measurement,
      data: {
        registrationCount: registrationCounts.total,
        verifiedRegistrationCount: registrationCounts.verified,
        viewerMessageCount,
        scheduledMessageCount,
        orderCreatedCount: orderSummary.created,
        paidOrderCount: orderSummary.paidOrders,
        paidAmountCents: orderSummary.paidAmountCents,
        emailSentCount: emailCounts.sent,
        emailFailedCount: emailCounts.failed,
        viewCount: analyticsCounts.views,
        productClicks: analyticsCounts.productClicks,
        funnel,
      },
    };
  } catch {
    return { measurement, data: null };
  }
}

function DashboardMetricError() {
  return (
    <section role="alert" className="rounded-xl border border-orange-200 bg-orange-50 p-5 text-sm text-orange-900">
      Dashboard KPI 暫時無法載入，明細資料不會因此重新送出。請稍後重新整理。
    </section>
  );
}

function DashboardKpiContent({ data }: { data: DashboardKpiData }) {
  // 分子（不重複報名）與分母（觀看人次）不是同一群人，比例可能超過 100%；超過時不顯示會誤導的數字。
  const conversionRate = data.viewCount > 0
    ? Math.round((data.verifiedRegistrationCount / data.viewCount) * 1000) / 10
    : 0;
  const conversionDisplay = conversionRate > 100 ? "超過 100%（口徑不同）" : `${conversionRate}%`;
  const kpis: ReadonlyArray<{ metric: MetricKey; label: string; value: string | number; tone: string }> = [
    { metric: "views", label: "近 7 天觀看人次", value: data.viewCount, tone: "blue" },
    { metric: "registrations", label: "近 7 天報名", value: data.registrationCount, tone: "green" },
    { metric: "verifiedRegistrations", label: "完成 Email 驗證", value: data.verifiedRegistrationCount, tone: "green" },
    { metric: "productClicks", label: "商品點擊", value: data.productClicks, tone: "orange" },
    { metric: "ordersCreated", label: "近 7 天訂單建立", value: data.orderCreatedCount, tone: "orange" },
    { metric: "paidOrders", label: "近 7 天建立、完成付款且未退款的訂單", value: data.paidOrderCount, tone: "green" },
    { metric: "paidAmount", label: "近 7 天建立、完成付款且未退款的金額（TWD）", value: formatCurrency(data.paidAmountCents, "TWD"), tone: "green" },
    { metric: "emailSent", label: "Email 寄送成功", value: data.emailSentCount, tone: "green" },
    { metric: "emailFailed", label: "Email 寄送失敗（含重試用盡）", value: data.emailFailedCount, tone: "orange" },
    { metric: "viewToRegistrationRatio", label: "已驗證報名數 ÷ 觀看人次（約略比例，兩者不是同一群人）", value: conversionDisplay, tone: "gray" },
    { metric: "viewerMessages", label: "近 7 天真實留言", value: data.viewerMessageCount, tone: "green" },
    { metric: "scheduledMessages", label: "排程留言腳本（設定數）", value: data.scheduledMessageCount, tone: "gray" },
  ];

  // Zero activity is a display state, not evidence that the merchant is new.
  // Preserve every metric behind a keyboard-accessible native disclosure.
  const hasActivity = kpis.some((kpi) => typeof kpi.value === "number" && kpi.value !== 0)
    || data.funnel.some((step) => step.count !== 0);
  const metrics = (
    <>
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        {kpis.map((kpi) => (
          <Card key={kpi.label}>
            <p className="text-sm text-slate-600">{kpi.label}</p>
            <p className="mt-3 text-3xl font-semibold text-slate-950">{kpi.value}</p>
            <MetricHelp metric={kpi.metric} className="mt-2" />
          </Card>
        ))}
      </div>
      <section className="mt-6" aria-labelledby="dashboard-conversion-funnel-title">
        <Card>
          <div className="mb-5">
            <h2 id="dashboard-conversion-funnel-title" className="text-lg font-semibold text-slate-950">近 7 天轉換漏斗</h2>
            <p className="mt-1 text-sm text-slate-500">觀看與點擊只計入已成功進入直播間的不重複觀看人次；報名只計完成 Email 驗證的正式名單。</p>
          </div>
          <ol className="grid gap-4 md:grid-cols-4">
            {data.funnel.map((step) => (
              <li key={step.key} aria-label={`${step.label}：${step.count}，相對觀看轉換率 ${step.percentage}%`} className="rounded-md border border-border bg-slate-50 p-4">
                <div className="flex items-baseline justify-between gap-3"><span className="font-medium text-slate-700">{step.label}</span><span className="text-sm text-slate-500">{step.percentage}%</span></div>
                <p className="mt-2 text-2xl font-semibold text-slate-950">{step.count}</p>
                <div className="mt-3 h-2 overflow-hidden rounded-full bg-slate-200" aria-hidden="true"><div className="h-full rounded-full bg-primary" style={{ width: `${Math.min(step.percentage, 100)}%` }} /></div>
              </li>
            ))}
          </ol>
        </Card>
      </section>
    </>
  );
  if (hasActivity) return metrics;
  return (
    <details className="rounded-xl border border-slate-200 bg-white p-4">
      <summary className="min-h-11 cursor-pointer rounded-md py-3 font-semibold text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-blue-700">
        目前指標尚無活動資料，展開查看全部指標
      </summary>
      <div className="mt-3">{metrics}</div>
    </details>
  );
}

export default async function DashboardKpis({ vendorId, diagnosticFailureScope = null }: { vendorId: string; diagnosticFailureScope?: string | null }) {
  const result = await loadDashboardKpis(vendorId, diagnosticFailureScope);
  const measurement = result.measurement.snapshot();
  emitDashboardMeasurement("kpis", measurement);
  return (
    <div data-dashboard-scope="kpis" {...dashboardMeasurementAttributes(measurement)}>
      {result.data ? <DashboardKpiContent data={result.data} /> : <DashboardMetricError />}
    </div>
  );
}
