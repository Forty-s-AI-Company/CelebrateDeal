"use client";

import { useSyncExternalStore, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { ResponsiveContainer } from "recharts";
import { cn } from "./utils";

/*
 * shadcn/ui chart 的精簡版（recharts 3）。差異：
 * - 系列顏色用 style 屬性設定 `--color-<key>`，不注入 <style> 元素（app 頁面的
 *   CSP style-src-elem 預覽政策要求 <style> 帶 nonce）。
 * - 顏色預設依序取 --chart-1～--chart-5。
 */

/** 依序使用的圖表色（對白底皆 ≥ 3:1，見 globals-contrast.test.ts）。 */
export const CHART_COLORS = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)"] as const;

export function chartColor(index: number) {
  return CHART_COLORS[((index % CHART_COLORS.length) + CHART_COLORS.length) % CHART_COLORS.length]!;
}

export type ChartConfig = Record<string, { label: string; color?: string }>;

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function subscribeReducedMotion(onChange: () => void) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(REDUCED_MOTION_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/** 使用者設定「減少動態效果」時回傳 true；伺服器端與不支援時視為 true（不做動畫）。 */
export function usePrefersReducedMotion() {
  return useSyncExternalStore(
    subscribeReducedMotion,
    () => typeof window.matchMedia !== "function" || window.matchMedia(REDUCED_MOTION_QUERY).matches,
    () => true,
  );
}

/** 固定高度的圖表容器；把 config 裡的顏色變成 `--color-<key>` 給 recharts 使用。 */
export function ChartContainer({
  config,
  className,
  children,
}: {
  config: ChartConfig;
  className?: string;
  /** 一個 recharts 圖表元素，例如 <BarChart>。 */
  children: ReactElement;
}) {
  const style: Record<string, string> = {};
  Object.entries(config).forEach(([key, item], index) => {
    style[`--color-${key}`] = item.color ?? chartColor(index);
  });
  return (
    <div
      data-slot="chart"
      style={style as CSSProperties}
      className={cn(
        "h-64 w-full min-w-0 text-xs [&_.recharts-cartesian-axis-tick_text]:fill-slate-600 [&_.recharts-cartesian-grid_line]:stroke-slate-200 [&_.recharts-rectangle.recharts-tooltip-cursor]:fill-slate-100 [&_.recharts-surface]:outline-none",
        className,
      )}
    >
      <ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 320, height: 200 }}>
        {children}
      </ResponsiveContainer>
    </div>
  );
}

export type ChartTooltipItem = {
  name?: string | number;
  value?: unknown;
  dataKey?: unknown;
  color?: string;
  payload?: unknown;
};

/** 白卡樣式的 tooltip 內容。數值用 tabular-nums。 */
export function ChartTooltipContent({
  active,
  payload,
  label,
  config,
  valueFormatter = (value) => String(value),
}: {
  active?: boolean;
  payload?: ReadonlyArray<ChartTooltipItem>;
  label?: ReactNode;
  config: ChartConfig;
  valueFormatter?: (value: number) => string;
}) {
  if (!active || !payload?.length) return null;
  return (
    <div className="grid min-w-36 gap-1.5 rounded-xl border border-border bg-white px-3 py-2 text-xs shadow-md">
      {label !== undefined && label !== "" ? <p className="font-semibold text-slate-950">{label}</p> : null}
      <ul className="grid gap-1">
        {payload.map((item, index) => {
          const key = String(item.dataKey ?? item.name ?? index);
          const entry = config[key];
          return (
            <li key={key} className="flex items-center justify-between gap-3">
              <span className="flex items-center gap-1.5 text-slate-600">
                <span aria-hidden="true" className="size-2.5 shrink-0 rounded-sm" style={{ background: item.color ?? `var(--color-${key})` }} />
                {entry?.label ?? item.name}
              </span>
              <span className="font-semibold text-slate-950 tabular-nums">{typeof item.value === "number" ? valueFormatter(item.value) : String(item.value ?? "")}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** HTML 圖例（不用 recharts Legend，方便換行與縮放）。 */
export function ChartLegend({ items, className }: { items: ReadonlyArray<{ key: string; label: string; color: string; value?: string }>; className?: string }) {
  return (
    <ul className={cn("flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-slate-600", className)}>
      {items.map((item) => (
        <li key={item.key} className="flex items-center gap-1.5">
          <span aria-hidden="true" className="size-2.5 shrink-0 rounded-sm" style={{ background: item.color }} />
          <span>{item.label}</span>
          {item.value ? <span className="font-semibold text-slate-950 tabular-nums">{item.value}</span> : null}
        </li>
      ))}
    </ul>
  );
}
