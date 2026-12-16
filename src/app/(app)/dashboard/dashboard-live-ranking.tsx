"use client";

import { useState } from "react";
import Link from "next/link";
import { Trophy } from "lucide-react";
import { EmptyState } from "@/components/ds/empty-state";
import { PillToggle } from "@/components/ds/pill-toggle";
import { SectionCard } from "@/components/ds/section-card";
import { cn } from "@/components/ds/utils";
import { formatCurrency, formatDateTime } from "@/lib/format";
import type { DashboardLivePerformance } from "@/lib/dashboard-overview-read-model";

export type LiveRankingMetric = "orders" | "revenue" | "conversion";

const OPTIONS: ReadonlyArray<{ value: LiveRankingMetric; label: string }> = [
  { value: "orders", label: "下單數" },
  { value: "revenue", label: "營收" },
  { value: "conversion", label: "報名轉換率" },
];

// 下單與營收與單場分析頁同一口徑：付款仍是已付款的訂單；任何退款（含部分退款）都會改掉付款狀態，所以不算。
const DESCRIPTIONS: Record<LiveRankingMetric, string> = {
  orders: "依已成交訂單數排序（已付款而且沒有退款，部分退款也不算，與單場分析頁相同）。",
  revenue: "依上述訂單的金額排序（新台幣）。",
  conversion: "報名轉換率＝下單數 ÷ 報名數，只列有報名的場次。下單的人不一定有報名，所以這是約略比例；超過 100% 的場次不顯示數字，排在最後。",
};

const EMPTY: Record<LiveRankingMetric, { title: string; description: string }> = {
  orders: { title: "還沒有下單的場次", description: "直播頁面帶來成交的訂單後，這裡會依下單數排出前 5 名。" },
  revenue: { title: "還沒有營收的場次", description: "直播頁面帶來成交的訂單後，這裡會依營收排出前 5 名。" },
  conversion: { title: "還沒有可計算的場次", description: "場次同時有報名與下單後，這裡會依報名轉換率排出前 5 名。" },
};

/** 報名轉換率（%，一位小數）；沒有報名時為 null。 */
export function conversionPercent(live: Pick<DashboardLivePerformance, "registrations" | "paidOrders">) {
  if (live.registrations <= 0) return null;
  return Math.round((live.paidOrders / live.registrations) * 1000) / 10;
}

/**
 * 分子（直播來源訂單）與分母（報名）不是同一群人：下單的人不一定報名、同一人可買多筆，所以比例
 * 可能超過 100%。沿用舊版 KPI 的保護（審查 m-5）：超過時不顯示數字，也不讓它排第一。
 */
const CONVERSION_CEILING = 100;
export const CONVERSION_OVER_CEILING_LABEL = "超過 100%（口徑不同）";

function metricValue(live: DashboardLivePerformance, metric: LiveRankingMetric): number | null {
  if (metric === "orders") return live.paidOrders;
  if (metric === "revenue") return live.revenueCents;
  return conversionPercent(live);
}

/** 超過 100% 的轉換率排在所有可比較的場次之後，彼此之間只依新舊排（比大小沒有意義）。 */
function rankBucket(metric: LiveRankingMetric, value: number) {
  return metric === "conversion" && value > CONVERSION_CEILING ? 1 : 0;
}

/** 依指標取前 5 名；0 或無法計算的場次不列入，同分時較新的場次在前（輸入已是新到舊）。 */
export function rankLives(lives: ReadonlyArray<DashboardLivePerformance>, metric: LiveRankingMetric, size = 5) {
  return lives
    .map((live, order) => ({ live, order, value: metricValue(live, metric) }))
    .filter((entry): entry is { live: DashboardLivePerformance; order: number; value: number } => entry.value !== null && entry.value > 0)
    .sort((left, right) => {
      const bucket = rankBucket(metric, left.value) - rankBucket(metric, right.value);
      if (bucket !== 0) return bucket;
      if (rankBucket(metric, left.value) === 1) return left.order - right.order;
      return right.value - left.value || left.order - right.order;
    })
    .slice(0, size);
}

export function formatRankingMetric(metric: LiveRankingMetric, value: number) {
  if (metric === "revenue") return formatCurrency(value, "TWD");
  if (metric === "conversion") return value > CONVERSION_CEILING ? CONVERSION_OVER_CEILING_LABEL : `${value}%`;
  return `${value.toLocaleString("zh-TW")} 筆`;
}

const medal = ["bg-amber-100 text-amber-800", "bg-slate-200 text-slate-800", "bg-orange-100 text-orange-800"];

/** 「成效排行 TOP 5」：右上角膠囊切換排序指標；管理者可點進單場分析。 */
export function DashboardLiveRanking({ lives, isManager, scopeProjectId = null }: { lives: ReadonlyArray<DashboardLivePerformance>; isManager: boolean; scopeProjectId?: string | null }) {
  const [metric, setMetric] = useState<LiveRankingMetric>("orders");
  const ranked = rankLives(lives, metric);
  return (
    <SectionCard
      title="成效排行 TOP 5"
      description={`${lives.length > 0 ? `最近 ${lives.length} 場排定時間已到的直播（與「各場報名、觀看與下單」圖表相同）。` : ""}${DESCRIPTIONS[metric]}`}
      action={<PillToggle label="排行指標" options={OPTIONS} value={metric} onValueChange={setMetric} size="sm" />}
      className="lg:col-span-2"
    >
      {ranked.length === 0 ? (
        <EmptyState variant="plain" headingLevel={3} icon={Trophy} title={EMPTY[metric].title} description={EMPTY[metric].description} />
      ) : (
        <ol className="grid gap-2" aria-label={`依${OPTIONS.find((option) => option.value === metric)!.label}排序的前 ${ranked.length} 場`}>
          {ranked.map(({ live, value }, index) => {
            const title = <span className="block truncate font-semibold text-slate-950">{live.title}</span>;
            return (
              <li key={live.id} className="flex min-w-0 items-center gap-3 rounded-xl border border-border px-3 py-2.5">
                <span className={cn("grid size-8 shrink-0 place-items-center rounded-full text-sm font-bold tabular-nums", medal[index] ?? "bg-surface-muted text-slate-700")}>
                  <span className="sr-only">第 </span>{index + 1}<span className="sr-only"> 名</span>
                </span>
                <span className="min-w-0 flex-1">
                  {/* 單場分析頁在選了專案時只開放該專案的直播；其他直播只顯示文字，避免點進去 404。 */}
                  {isManager && (!scopeProjectId || live.projectId === scopeProjectId) ? (
                    <Link href={`/lives/${live.id}/analytics`} className="block min-w-0 rounded-sm hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700">
                      {title}
                    </Link>
                  ) : title}
                  <span className="block text-xs text-slate-600 tabular-nums">
                    {formatDateTime(live.scheduledAt)}・報名 {live.registrations.toLocaleString("zh-TW")}・下單 {live.paidOrders.toLocaleString("zh-TW")}
                  </span>
                </span>
                <span className={cn("shrink-0 text-right font-semibold tabular-nums", metric === "conversion" && value > CONVERSION_CEILING ? "text-sm text-slate-600" : "text-base text-slate-950")}>{formatRankingMetric(metric, value)}</span>
              </li>
            );
          })}
        </ol>
      )}
    </SectionCard>
  );
}
