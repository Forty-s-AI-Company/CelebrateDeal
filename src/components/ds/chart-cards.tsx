"use client";

import { useId, type ReactNode } from "react";
import { ChartColumn, ChartPie } from "lucide-react";
import { Bar, BarChart, CartesianGrid, Cell, Pie, PieChart, Tooltip, XAxis, YAxis } from "recharts";
import { ChartContainer, ChartLegend, ChartTooltipContent, chartColor, usePrefersReducedMotion, type ChartConfig } from "./chart";
import { EmptyState } from "./empty-state";
import { SectionCard } from "./section-card";
import { Skeleton } from "./skeleton";
import { cn } from "./utils";

const defaultFormat = (value: number) => value.toLocaleString("zh-TW");

type CommonChartCardProps = {
  title: string;
  description?: string;
  /** 右上角的動作，例如 PillToggle。 */
  action?: ReactNode;
  loading?: boolean;
  /** 讀取失敗時的訊息；有值就顯示錯誤，不畫圖。 */
  error?: string | null;
  emptyTitle?: string;
  emptyDescription?: string;
  /** 數值顯示格式（tooltip、圖例、資料表共用），例如金額加 NT$。 */
  valueFormatter?: (value: number) => string;
  /** 給螢幕閱讀器的一句話摘要，例如「12 月 3 日場次報名最多」。資料表一定會提供。 */
  summary?: string;
  className?: string;
  headingLevel?: 2 | 3;
};

function ChartStatus({ loading, error, empty, emptyTitle, emptyDescription, emptyIcon, heightClass }: {
  loading?: boolean;
  error?: string | null;
  empty: boolean;
  emptyTitle: string;
  emptyDescription: string;
  emptyIcon: typeof ChartColumn;
  heightClass: string;
}) {
  if (loading && emptyIcon === ChartPie) {
    return (
      <div className={cn("grid place-items-center", heightClass)} aria-busy="true">
        <Skeleton className="aspect-square h-full rounded-full" />
        <span className="sr-only">圖表載入中</span>
      </div>
    );
  }
  if (loading) {
    return (
      <div className={cn("flex items-end gap-3 px-2", heightClass)} aria-busy="true">
        {[45, 70, 55, 85, 60, 40].map((height, index) => <Skeleton key={index} className="flex-1 rounded-t-md" style={{ height: `${height}%` }} />)}
        <span className="sr-only">圖表載入中</span>
      </div>
    );
  }
  if (error) {
    return (
      <div role="alert" className={cn("grid place-items-center rounded-xl border border-red-200 bg-red-50 px-4 text-center text-sm font-medium text-red-800", heightClass)}>
        {error}
      </div>
    );
  }
  if (empty) return <EmptyState variant="plain" headingLevel={3} icon={emptyIcon} title={emptyTitle} description={emptyDescription} />;
  return null;
}

export type BarChartSeries = { key: string; label: string; color?: string };

/**
 * 長條圖卡片：一個類別軸（例如場次、日期）＋一到多個數值系列（例如報名、觀看、下單）。
 * 顏色預設依序取 --chart-1～5；有 tooltip、HTML 圖例、給螢幕閱讀器的資料表，reduced motion 時不做動畫。
 */
export function BarChartCard<Row extends Record<string, string | number | null>>({
  title,
  description,
  action,
  data,
  categoryKey,
  series,
  stacked = false,
  loading,
  error,
  emptyTitle = "還沒有資料",
  emptyDescription = "有資料後這裡會顯示長條圖。",
  valueFormatter = defaultFormat,
  summary,
  className,
  headingLevel,
  heightClass = "h-64",
}: CommonChartCardProps & {
  data: ReadonlyArray<Row>;
  /** 類別欄位名稱（X 軸文字）。 */
  categoryKey: keyof Row & string;
  series: ReadonlyArray<BarChartSeries>;
  stacked?: boolean;
  heightClass?: string;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const tableId = useId();
  // recharts 的 dataKey 型別會從欄位名反推資料型別；這裡用一般字串即可。
  const categoryDataKey: string = categoryKey;
  const config: ChartConfig = Object.fromEntries(series.map((item, index) => [item.key, { label: item.label, color: item.color ?? chartColor(index) }]));
  const empty = data.length === 0 || data.every((row) => series.every((item) => !Number(row[item.key] ?? 0)));
  const status = ChartStatus({ loading, error, empty, emptyTitle, emptyDescription, emptyIcon: ChartColumn, heightClass });
  return (
    <SectionCard title={title} description={description} action={action} className={className} headingLevel={headingLevel}>
      {status ?? (
        <figure className="grid gap-3" aria-describedby={summary ? `${tableId}-summary` : undefined}>
          <div aria-hidden="true">
            <ChartContainer config={config} className={heightClass}>
              <BarChart data={[...data]} accessibilityLayer={false} margin={{ top: 4, right: 4, left: -12, bottom: 0 }}>
                <CartesianGrid vertical={false} />
                <XAxis dataKey={categoryDataKey} tickLine={false} axisLine={false} tickMargin={8} minTickGap={12} />
                <YAxis tickLine={false} axisLine={false} width={48} allowDecimals={false} tickFormatter={(value: number) => valueFormatter(value)} />
                <Tooltip
                  cursor={{ fill: "var(--surface-muted)" }}
                  isAnimationActive={!reducedMotion}
                  content={(props) => <ChartTooltipContent active={props.active} payload={props.payload} label={props.label} config={config} valueFormatter={valueFormatter} />}
                />
                {series.map((item, index) => (
                  <Bar
                    key={item.key}
                    dataKey={item.key}
                    name={item.label}
                    fill={`var(--color-${item.key})`}
                    stackId={stacked ? "stack" : undefined}
                    radius={stacked ? (index === series.length - 1 ? [4, 4, 0, 0] : 0) : [4, 4, 0, 0]}
                    maxBarSize={36}
                    isAnimationActive={!reducedMotion}
                  />
                ))}
              </BarChart>
            </ChartContainer>
          </div>
          <ChartLegend items={series.map((item) => ({ key: item.key, label: item.label, color: config[item.key]!.color! }))} />
          {summary ? <figcaption id={`${tableId}-summary`} className="sr-only">{summary}</figcaption> : null}
          <table className="sr-only">
            <caption>{title}資料表</caption>
            <thead>
              <tr>
                <th scope="col">項目</th>
                {series.map((item) => <th key={item.key} scope="col">{item.label}</th>)}
              </tr>
            </thead>
            <tbody>
              {data.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  <th scope="row">{String(row[categoryKey] ?? "")}</th>
                  {series.map((item) => <td key={item.key}>{valueFormatter(Number(row[item.key] ?? 0))}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </figure>
      )}
    </SectionCard>
  );
}

export type DonutSlice = { key: string; label: string; value: number; color?: string };

/**
 * 甜甜圈圖卡片：各部分佔整體的比例（例如來源佔比、直播狀態）。建議不超過 5 塊，其餘合併成「其他」。
 * 中間顯示總數；圖例附數值與百分比；給螢幕閱讀器的資料表。
 */
export function DonutChartCard({
  title,
  description,
  action,
  data,
  centerLabel = "合計",
  loading,
  error,
  emptyTitle = "還沒有資料",
  emptyDescription = "有資料後這裡會顯示佔比。",
  valueFormatter = defaultFormat,
  summary,
  className,
  headingLevel,
}: CommonChartCardProps & {
  data: ReadonlyArray<DonutSlice>;
  centerLabel?: string;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const tableId = useId();
  const slices = data.filter((slice) => slice.value > 0);
  const total = slices.reduce((sum, slice) => sum + slice.value, 0);
  const config: ChartConfig = Object.fromEntries(data.map((slice, index) => [slice.key, { label: slice.label, color: slice.color ?? chartColor(index) }]));
  const percent = (value: number) => (total > 0 ? `${Math.round((value / total) * 100)}%` : "0%");
  const status = ChartStatus({ loading, error, empty: total === 0, emptyTitle, emptyDescription, emptyIcon: ChartPie, heightClass: "h-52" });
  return (
    <SectionCard title={title} description={description} action={action} className={className} headingLevel={headingLevel}>
      {status ?? (
        <figure className="grid items-center gap-4 sm:grid-cols-[minmax(0,13rem)_1fr]" aria-describedby={summary ? `${tableId}-summary` : undefined}>
          <div aria-hidden="true" className="relative mx-auto w-full max-w-52">
            <ChartContainer config={config} className="aspect-square h-auto">
              <PieChart accessibilityLayer={false}>
                <Tooltip
                  isAnimationActive={!reducedMotion}
                  content={(props) => <ChartTooltipContent active={props.active} payload={props.payload} config={config} valueFormatter={valueFormatter} />}
                />
                <Pie data={slices} dataKey="value" nameKey="key" rootTabIndex={-1} innerRadius="62%" outerRadius="100%" paddingAngle={slices.length > 1 ? 2 : 0} stroke="#ffffff" strokeWidth={2} isAnimationActive={!reducedMotion}>
                  {slices.map((slice) => <Cell key={slice.key} fill={`var(--color-${slice.key})`} />)}
                </Pie>
              </PieChart>
            </ChartContainer>
            <div className="pointer-events-none absolute inset-0 grid place-content-center text-center">
              <span className="text-xs text-slate-600">{centerLabel}</span>
              <span className="text-xl font-semibold text-slate-950 tabular-nums">{valueFormatter(total)}</span>
            </div>
          </div>
          <ChartLegend
            className="grid gap-2 sm:grid-cols-1"
            items={data.map((slice) => ({ key: slice.key, label: slice.label, color: config[slice.key]!.color!, value: `${valueFormatter(slice.value)}（${percent(slice.value)}）` }))}
          />
          {summary ? <figcaption id={`${tableId}-summary`} className="sr-only">{summary}</figcaption> : null}
          <table className="sr-only">
            <caption>{title}資料表</caption>
            <thead>
              <tr><th scope="col">項目</th><th scope="col">數值</th><th scope="col">佔比</th></tr>
            </thead>
            <tbody>
              {data.map((slice) => (
                <tr key={slice.key}><th scope="row">{slice.label}</th><td>{valueFormatter(slice.value)}</td><td>{percent(slice.value)}</td></tr>
              ))}
            </tbody>
          </table>
        </figure>
      )}
    </SectionCard>
  );
}
