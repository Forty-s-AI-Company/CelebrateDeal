"use client";

import { useState } from "react";
import { Eye, HandCoins, Info, MessageCircle, Package, ShoppingBag, Users, Wallet } from "lucide-react";
import { Badge as UiBadge, ButtonLink, Card as UiCard, EmptyState as UiEmptyState } from "@/components/ui";
import { Badge } from "@/components/ds/badge";
import { BarChartCard, DonutChartCard } from "@/components/ds/chart-cards";
import { EmptyState } from "@/components/ds/empty-state";
import { LiveBadge } from "@/components/ds/live-badge";
import { PillToggle } from "@/components/ds/pill-toggle";
import { SectionCard } from "@/components/ds/section-card";
import { Separator } from "@/components/ds/separator";
import { Skeleton } from "@/components/ds/skeleton";
import { StatTile, StatTileGrid } from "@/components/ds/stat-tile";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ds/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ds/tooltip";
import { Toast, useToast } from "@/components/toast";
import { formatCurrency } from "@/lib/format";

// 合成資料，只用於展示。
const liveRows = [
  { live: "12/1 場", signup: 182, watch: 121, order: 24 },
  { live: "12/4 場", signup: 143, watch: 96, order: 15 },
  { live: "12/8 場", signup: 226, watch: 168, order: 37 },
  { live: "12/11 場", signup: 98, watch: 61, order: 8 },
  { live: "12/15 場", signup: 205, watch: 139, order: 29 },
];
const sourceSlices = [
  { key: "line", label: "LINE 官方帳號", value: 412 },
  { key: "facebook", label: "Facebook 廣告", value: 236 },
  { key: "affiliate", label: "推廣夥伴", value: 148 },
  { key: "email", label: "電子報", value: 37 },
  { key: "direct", label: "直接進入", value: 21 },
];
const metricOptions = [
  { value: "signup", label: "報名" },
  { value: "watch", label: "觀看" },
  { value: "order", label: "下單" },
] as const;
type Metric = (typeof metricOptions)[number]["value"];

const tokens = [
  ["--background", "頁面底色"],
  ["--card", "卡片"],
  ["--surface-muted", "淺灰底（分頁軌道、骨架）"],
  ["--primary", "主色"],
  ["--primary-soft", "主色淺底"],
  ["--cta", "轉換／特價"],
  ["--cta-soft", "轉換淺底"],
  ["--live", "LIVE 標籤"],
  ["--stage", "直播間頂列"],
  ["--chart-1", "圖表 1"],
  ["--chart-2", "圖表 2"],
  ["--chart-3", "圖表 3"],
  ["--chart-4", "圖表 4"],
  ["--chart-5", "圖表 5"],
] as const;

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="grid gap-3">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-600">{title}</h2>
      {children}
    </section>
  );
}

export function DesignSystemShowcase() {
  const [metric, setMetric] = useState<Metric>("signup");
  const [rankMetric, setRankMetric] = useState<"download" | "watch" | "convert">("convert");
  const { toast, showToast, dismissToast } = useToast();
  const metricLabel = metricOptions.find((option) => option.value === metric)!.label;

  return (
    <main className="mx-auto grid max-w-7xl gap-8 px-4 py-8 sm:px-6">
      <header>
        <p className="text-xs font-semibold text-slate-600">browser-qa（只在開發環境開啟）</p>
        <h1 className="mt-1 text-2xl font-semibold text-slate-950">設計系統展示</h1>
        <p className="mt-1 max-w-2xl text-sm text-slate-600">src/components/ds 的所有零件與狀態。資料全部是合成資料。用 Tab 鍵可以看到焦點樣式。</p>
      </header>

      <Section title="Token">
        <ul className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
          {tokens.map(([name, label]) => (
            <li key={name} className="flex items-center gap-2 rounded-xl border border-border bg-white p-2">
              <span aria-hidden="true" className="size-8 shrink-0 rounded-lg border border-border" style={{ background: `var(${name})` }} />
              <span className="min-w-0 text-xs">
                <span className="block font-mono text-slate-950">{name}</span>
                <span className="block text-slate-600">{label}</span>
              </span>
            </li>
          ))}
        </ul>
      </Section>

      <Section title="StatTile／StatTileGrid（預設、可點、變化量）">
        <StatTileGrid label="近 7 天重點數字">
          <StatTile label="報名" value="854" icon={Users} tone="blue" change={{ value: "+12%", direction: "up", label: "較前 7 天" }} href="#charts" />
          <StatTile label="觀看" value="585" icon={Eye} tone="teal" hint="近 7 天" change={{ value: "-3%", direction: "down", label: "較前 7 天" }} />
          <StatTile label="下單" value="113" icon={ShoppingBag} tone="amber" hint="近 7 天" />
          <StatTile label="營收" value={formatCurrency(12_840_000)} icon={Wallet} tone="rose" change={{ value: "持平", direction: "flat" }} />
          <StatTile label="佣金" value={formatCurrency(986_000)} icon={HandCoins} tone="slate" hint="待結算" />
        </StatTileGrid>
      </Section>

      <Section title="StatTile 狀態（loading、無資料）">
        <StatTileGrid>
          <StatTile label="報名" value="0" icon={Users} loading />
          <StatTile label="佣金" value={null} icon={HandCoins} tone="slate" emptyDescription="還沒有推廣成交" />
          <StatTile label="退款" value="3" icon={Wallet} tone="rose" change={{ value: "+2", direction: "up", sentiment: "negative", label: "較上週" }} />
        </StatTileGrid>
      </Section>

      <div id="charts" className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <BarChartCard
          title="各場報名、觀看與下單"
          description="最近 5 場直播"
          data={liveRows}
          categoryKey="live"
          series={[{ key: "signup", label: "報名" }, { key: "watch", label: "觀看" }, { key: "order", label: "下單" }]}
          summary="12/8 場的報名、觀看與下單都最多。"
          action={<ButtonLink href="#charts" tone="secondary">查看全部</ButtonLink>}
        />
        <DonutChartCard title="報名來源佔比" description="近 30 天" data={sourceSlices} centerLabel="報名" summary="LINE 官方帳號帶來近一半報名。" />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <BarChartCard
          title={`單一指標：${metricLabel}`}
          data={liveRows}
          categoryKey="live"
          series={[{ key: metric, label: metricLabel }]}
          action={<PillToggle label="圖表指標" options={metricOptions} value={metric} onValueChange={setMetric} size="sm" />}
          headingLevel={3}
        />
        <BarChartCard title="載入中" data={[]} categoryKey="live" series={[]} loading headingLevel={3} />
        <BarChartCard title="讀取失敗" data={[]} categoryKey="live" series={[]} error="資料讀取失敗，請重新整理頁面。" headingLevel={3} />
        <BarChartCard title="無資料" data={[]} categoryKey="live" series={[{ key: "signup", label: "報名" }]} emptyTitle="還沒有場次" emptyDescription="開第一場直播後，這裡會顯示每場的報名人數。" headingLevel={3} />
        <DonutChartCard title="無資料（甜甜圈）" data={sourceSlices.map((slice) => ({ ...slice, value: 0 }))} headingLevel={3} />
        <DonutChartCard title="載入中（甜甜圈）" data={[]} loading headingLevel={3} />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <SectionCard
          title="SectionCard：成效最好的場次"
          description="右上角放 PillToggle（selected 狀態）"
          action={<PillToggle label="排行指標" options={[{ value: "download", label: "下載率" }, { value: "watch", label: "觀看率" }, { value: "convert", label: "報名轉換率" }]} value={rankMetric} onValueChange={setRankMetric} size="sm" />}
        >
          <ol className="grid gap-2 text-sm">
            {["12/8 場：年終保養講座", "12/15 場：新手入門", "12/1 場：會員限定"].map((name, index) => (
              <li key={name} className="flex items-center gap-3 rounded-xl px-2 py-2 hover:bg-surface-muted">
                <span className="grid size-7 shrink-0 place-items-center rounded-full bg-primary-soft text-xs font-bold text-primary-dark tabular-nums">{index + 1}</span>
                <span className="min-w-0 flex-1 text-slate-900">{name}</span>
                <span className="font-semibold text-slate-950 tabular-nums">{[16.4, 14.1, 12.8][index]}%</span>
              </li>
            ))}
          </ol>
        </SectionCard>

        <SectionCard title="Tabs：聊天／商品" description="方向鍵切換分頁">
          <Tabs defaultValue="products">
            <TabsList className="w-full">
              <TabsTrigger value="chat"><MessageCircle aria-hidden="true" />即時訊息</TabsTrigger>
              <TabsTrigger value="products"><Package aria-hidden="true" />商品</TabsTrigger>
              <TabsTrigger value="disabled" disabled>停用</TabsTrigger>
            </TabsList>
            <TabsContent value="chat">
              <p className="rounded-xl bg-surface-muted px-3 py-2 text-sm text-slate-600">（聊天內容由直播間改版實作）</p>
            </TabsContent>
            <TabsContent value="products">
              <EmptyState variant="plain" headingLevel={3} icon={Package} title="此時段尚無商品" description="主持人推送商品後，會出現在這裡。" />
            </TabsContent>
          </Tabs>
        </SectionCard>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <SectionCard title="Badge／LiveBadge">
          <div className="grid gap-4">
            <div className="flex flex-wrap gap-2">
              <UiBadge>進行中</UiBadge>
              <UiBadge tone="orange">限時優惠</UiBadge>
              <UiBadge tone="green">已付款</UiBadge>
              <UiBadge tone="red">付款失敗</UiBadge>
              <UiBadge tone="gray">草稿</UiBadge>
              <Badge tone="live" size="sm">直播中</Badge>
            </div>
            <Separator />
            <div className="flex items-center gap-3 rounded-xl bg-stage px-3 py-2 text-sm font-semibold text-white">
              <LiveBadge />
              <span className="min-w-0 truncate">直播間頂列示意（深色中性底）</span>
            </div>
            <div className="flex items-center gap-3">
              <LiveBadge size="sm" />
              <LiveBadge pulse={false} />
            </div>
          </div>
        </SectionCard>

        <SectionCard title="Tooltip／Toast／Skeleton">
          <div className="grid gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <Tooltip>
                <TooltipTrigger asChild>
                  <button type="button" className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-border bg-white px-3 text-sm font-semibold text-slate-700 hover:bg-slate-50">
                    <Info size={16} aria-hidden="true" />什麼是報名轉換率？
                  </button>
                </TooltipTrigger>
                <TooltipContent>報名人數除以到達報名頁的人數。</TooltipContent>
              </Tooltip>
              <button type="button" onClick={() => showToast("已儲存場次設定。")} className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-dark">
                顯示成功提示
              </button>
              <button type="button" onClick={() => showToast("商品已上架：年終保養組", { tone: "info" })} className="inline-flex min-h-11 items-center rounded-md border border-border bg-white px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50">
                顯示資訊提示
              </button>
            </div>
            <div className="grid gap-2">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-4 w-1/2" />
            </div>
          </div>
        </SectionCard>
      </div>

      <Section title="EmptyState（ui.tsx 舊 API，新樣式）">
        <UiEmptyState title="還沒有直播場次" description="建立第一場直播，報名頁和提醒信會一起準備好。" action={<ButtonLink href="#charts">建立直播</ButtonLink>} />
      </Section>

      <Section title="ui.tsx Card（舊 API，新樣式）">
        <UiCard>
          <p className="text-sm text-slate-700">既有頁面的 Card 改為 16px 圓角、極淡陰影，用法不變。</p>
        </UiCard>
      </Section>

      <Toast toast={toast} onDismiss={dismissToast} />
    </main>
  );
}
