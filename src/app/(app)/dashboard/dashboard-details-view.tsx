import Link from "next/link";
import { CalendarClock } from "lucide-react";
import { BarChartCard, DonutChartCard } from "@/components/ds/chart-cards";
import { EmptyState } from "@/components/ds/empty-state";
import { SectionCard } from "@/components/ds/section-card";
import { DEFAULT_DISPLAY_TIME_ZONE, formatDateTime } from "@/lib/format";
import { formatLiveCountdown } from "@/lib/live-countdown";
import {
  DASHBOARD_LIVE_CHART_SIZE,
  DASHBOARD_SOURCE_PERIOD_DAYS,
  type DashboardLivePerformance,
  type DashboardRegistrationSources,
} from "@/lib/dashboard-overview-read-model";
import type { DashboardDetailsData } from "./dashboard-details";
import { DashboardLiveRanking } from "./dashboard-live-ranking";

const monthDay = new Intl.DateTimeFormat("zh-TW", { timeZone: DEFAULT_DISPLAY_TIME_ZONE, month: "numeric", day: "numeric" });
const count = (value: number) => value.toLocaleString("zh-TW");

function shortTitle(title: string, max = 6) {
  const characters = [...title];
  return characters.length > max ? `${characters.slice(0, max).join("")}…` : title;
}

/** 圖表的類別文字：「12/8 標題前幾字」；同名時加序號，避免兩場合併成同一根長條。 */
export function liveChartRows(lives: ReadonlyArray<DashboardLivePerformance>) {
  const seen = new Map<string, number>();
  return lives.slice(0, DASHBOARD_LIVE_CHART_SIZE).reverse().map((live) => {
    const base = `${monthDay.format(live.scheduledAt)} ${shortTitle(live.title)}`;
    const used = (seen.get(base) ?? 0) + 1;
    seen.set(base, used);
    return {
      live: used > 1 ? `${base} (${used})` : base,
      registrations: live.registrations,
      views: live.views,
      orders: live.paidOrders,
    };
  });
}

function liveChartSummary(lives: ReadonlyArray<DashboardLivePerformance>) {
  const shown = lives.slice(0, DASHBOARD_LIVE_CHART_SIZE);
  if (shown.length === 0) return undefined;
  const top = shown.reduce((best, live) => (live.registrations > best.registrations ? live : best));
  const orders = shown.reduce((sum, live) => sum + live.paidOrders, 0);
  return `最近 ${shown.length} 場直播共 ${count(orders)} 筆下單；報名最多的是「${top.title}」，${count(top.registrations)} 人。`;
}

const SOURCE_SLICES: ReadonlyArray<{ key: keyof DashboardRegistrationSources; label: string; color: string }> = [
  { key: "promo", label: "推廣夥伴", color: "var(--chart-1)" },
  { key: "utm", label: "廣告／連結參數", color: "var(--chart-3)" },
  { key: "direct", label: "直接或未標記", color: "var(--chart-5)" },
];

function sourceSummary(sources: DashboardRegistrationSources) {
  const total = sources.promo + sources.utm + sources.direct;
  if (total === 0) return undefined;
  const top = SOURCE_SLICES.reduce((best, slice) => (sources[slice.key] > sources[best.key] ? slice : best));
  return `近 ${DASHBOARD_SOURCE_PERIOD_DAYS} 天共 ${count(total)} 筆報名，最多來自${top.label}（${count(sources[top.key])} 筆）。`;
}

function UsageCard({ usageLimit }: { usageLimit: DashboardDetailsData["usageLimit"] }) {
  return (
    <SectionCard title="用量 / 配額" description={usageLimit ? `方案：${usageLimit.billingPlan?.name ?? "未指定方案"}` : undefined}>
      {usageLimit ? (() => {
        const percent = usageLimit.creditsLimit > 0 ? Math.min(100, Math.round((usageLimit.creditsUsed / usageLimit.creditsLimit) * 100)) : 0;
        const remaining = Math.max(0, usageLimit.creditsLimit - usageLimit.creditsUsed);
        return (
          <div>
            <p className="text-sm text-slate-600">本期已用點數</p>
            <p className="mt-1 text-2xl font-semibold text-slate-950 tabular-nums">
              {count(usageLimit.creditsUsed)} 點
              <span className="ml-2 text-sm font-normal text-slate-600">／ 共 {count(usageLimit.creditsLimit)} 點</span>
            </p>
            <div className="mt-3 h-2 overflow-hidden rounded-full bg-surface-muted" aria-hidden="true">
              <div className="h-full rounded-full bg-primary" style={{ width: `${percent}%` }} />
            </div>
            <p className="mt-2 text-sm text-slate-600 tabular-nums">已用 {percent}%，剩餘 {count(remaining)} 點</p>
          </div>
        );
      })() : <p className="text-sm text-slate-600">尚未設定方案。</p>}
    </SectionCard>
  );
}

export default function DashboardDetailsContent({ data }: { data: DashboardDetailsData }) {
  const { now, livePerformance, registrationSources, upcomingLives, affiliates, usageLimit, isManager, scopeProjectId } = data;
  const chartRows = liveChartRows(livePerformance);

  return (
    <div className="grid gap-6">
      <div className="grid gap-6 lg:grid-cols-2">
        <BarChartCard
          title="各場報名、觀看與下單"
          description={`最近 ${DASHBOARD_LIVE_CHART_SIZE} 場排定時間已到的直播（舊到新）。下單是從該場頁面結帳、已付款而且沒有退款的訂單（有部分退款也不算），與單場分析頁相同。`}
          action={isManager ? <Link href="/lives" className="inline-flex min-h-11 items-center rounded-md px-2 text-sm font-semibold text-primary hover:underline">查看全部直播</Link> : undefined}
          data={chartRows}
          categoryKey="live"
          series={[
            { key: "registrations", label: "報名" },
            { key: "views", label: "觀看" },
            { key: "orders", label: "下單" },
          ]}
          summary={liveChartSummary(livePerformance)}
          emptyTitle="還沒有已開播的直播"
          emptyDescription="直播開播後，這裡會比較各場的報名、觀看與下單。"
        />
        <DonutChartCard
          title="報名來源佔比"
          description={`近 ${DASHBOARD_SOURCE_PERIOD_DAYS} 天的報名，每筆只算一個來源；推廣碼優先。`}
          centerLabel="報名"
          data={SOURCE_SLICES.map((slice) => ({ key: slice.key, label: slice.label, value: registrationSources[slice.key], color: slice.color }))}
          summary={sourceSummary(registrationSources)}
          emptyTitle={`近 ${DASHBOARD_SOURCE_PERIOD_DAYS} 天還沒有報名`}
          emptyDescription="有報名後，這裡會顯示來自推廣夥伴、廣告連結或直接進站的比例。"
        />
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <DashboardLiveRanking lives={livePerformance} isManager={isManager} scopeProjectId={scopeProjectId ?? null} />
        <SectionCard title="即將開播">
          {upcomingLives.length > 0 ? (
            <ul className="grid gap-2">
              {upcomingLives.map((live) => (
                <li key={live.id} className="rounded-xl border border-border px-3 py-2.5">
                  <p className="font-semibold text-slate-950 [overflow-wrap:anywhere]">{live.title}</p>
                  <p className="mt-0.5 text-sm text-slate-600">{formatDateTime(live.scheduledAt)}</p>
                  <p className="mt-1 text-sm font-medium text-primary">即將開播倒數：{formatLiveCountdown(live.scheduledAt, now) ?? "排程時間無效"}</p>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState
              variant="plain"
              headingLevel={3}
              icon={CalendarClock}
              title="目前沒有排定中的直播"
              description="排定下一場直播後，這裡會顯示開播倒數。"
              action={isManager ? <Link href="/lives/new" className="inline-flex min-h-11 items-center text-sm font-semibold text-primary hover:underline">建立直播</Link> : undefined}
            />
          )}
        </SectionCard>
      </div>

      <div className="grid gap-6 md:grid-cols-2">
        <SectionCard title="聯盟來源摘要" description="各推廣碼的累計點擊；成交與佣金請到聯盟夥伴頁查看。">
          {affiliates.length > 0 ? (
            // grid-cols-1 (minmax(0,1fr)) lets a long code or name truncate instead of widening the page on phones.
            <ul className="grid grid-cols-1 gap-2">
              {affiliates.map((affiliate) => (
                <li key={affiliate.code} className="flex min-w-0 items-center justify-between gap-3 rounded-xl border border-border px-3 py-2.5 text-sm">
                  <span className="min-w-0">
                    <b className="block truncate text-slate-950">{affiliate.code}</b>
                    <span className="block truncate text-slate-600">{affiliate.name}</span>
                  </span>
                  <span className="shrink-0 text-right">
                    <b className="block tabular-nums">{count(affiliate._count.clicks)}</b>
                    <span className="text-slate-600">點擊</span>
                  </span>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-slate-600">尚未建立聯盟來源。</p>}
        </SectionCard>
        <UsageCard usageLimit={usageLimit} />
      </div>
    </div>
  );
}
