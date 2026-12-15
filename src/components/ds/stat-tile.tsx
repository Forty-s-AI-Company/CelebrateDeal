import Link from "next/link";
import type { ReactNode } from "react";
import { ArrowDownRight, ArrowRight, ArrowUpRight, type LucideIcon } from "lucide-react";
import { Skeleton } from "./skeleton";
import { cn } from "./utils";

export type StatTileTone = "blue" | "teal" | "amber" | "rose" | "slate";

/** 圖示色塊：淺底＋圖表序列色，順序與 --chart-1～5 相同。 */
const toneClass: Record<StatTileTone, string> = {
  blue: "bg-primary-soft text-chart-1",
  teal: "bg-teal-50 text-teal-700",
  amber: "bg-amber-50 text-amber-700",
  rose: "bg-rose-50 text-rose-700",
  slate: "bg-surface-muted text-slate-600",
};

export type StatTileChange = {
  /** 已格式化的變化量，例如「+12%」。 */
  value: string;
  direction: "up" | "down" | "flat";
  /** 預設上升是好事；像「退款數」上升是壞事時傳 negative。 */
  sentiment?: "positive" | "negative" | "neutral";
  /** 比較基準，例如「較前 7 天」。 */
  label?: string;
};

const directionText = { up: "增加", down: "減少", flat: "持平" } as const;
const directionIcon = { up: ArrowUpRight, down: ArrowDownRight, flat: ArrowRight } as const;

function ChangeLine({ change }: { change: StatTileChange }) {
  const sentiment = change.sentiment ?? (change.direction === "up" ? "positive" : change.direction === "down" ? "negative" : "neutral");
  const Icon = directionIcon[change.direction];
  return (
    <p className="flex flex-wrap items-center gap-x-1 text-xs">
      <span
        className={cn(
          "inline-flex items-center gap-0.5 font-semibold tabular-nums",
          sentiment === "positive" && "text-emerald-700",
          sentiment === "negative" && "text-red-700",
          sentiment === "neutral" && "text-slate-600",
        )}
      >
        <Icon size={14} aria-hidden="true" />
        <span className="sr-only">{directionText[change.direction]}</span>
        {change.value}
      </span>
      {change.label ? <span className="text-slate-600">{change.label}</span> : null}
    </p>
  );
}

/**
 * 數字磚：白卡＋左上角小色塊圖示＋標題＋大數字。
 * `value` 傳已格式化的字串；沒有資料時傳 null，會顯示「—」與 `emptyDescription`，不會用 0 冒充。
 * 有 `href` 時整塊可點。`loading` 時顯示骨架。
 * `footer` 放在磚底部（例如「怎麼算」說明鈕）；有 `href` 的磚不要放按鈕或連結，避免互動元素巢狀。
 */
export function StatTile({
  label,
  value,
  icon: Icon,
  tone = "blue",
  hint,
  change,
  href,
  loading = false,
  emptyDescription = "尚無資料",
  footer,
  className,
}: {
  label: string;
  value: string | null;
  icon?: LucideIcon;
  tone?: StatTileTone;
  /** 次要說明，例如「近 7 天」。 */
  hint?: string;
  change?: StatTileChange;
  href?: string;
  loading?: boolean;
  emptyDescription?: string;
  /** 磚底部的附加內容，例如 MetricHelp；載入中不顯示。 */
  footer?: ReactNode;
  className?: string;
}) {
  const empty = !loading && value === null;
  const body: ReactNode = (
    <>
      <div className="flex min-w-0 items-center gap-2.5">
        {Icon ? (
          <span aria-hidden="true" className={cn("grid size-8 shrink-0 place-items-center rounded-lg", toneClass[tone])}>
            <Icon size={18} strokeWidth={2} />
          </span>
        ) : null}
        <span className="min-w-0 text-sm font-medium text-slate-600 [overflow-wrap:anywhere]">{label}</span>
      </div>
      {loading ? (
        <div className="grid gap-2" data-stat-tile-loading="">
          <Skeleton className="h-8 w-24" />
          <Skeleton className="h-3.5 w-16" />
          <span className="sr-only">載入中</span>
        </div>
      ) : (
        <div className="grid gap-1">
          <p className={cn("text-xl font-semibold leading-tight tabular-nums [overflow-wrap:anywhere] sm:text-2xl", empty ? "text-slate-500" : "text-slate-950")}>
            {empty ? (
              <>
                <span aria-hidden="true">—</span>
                <span className="sr-only">無資料</span>
              </>
            ) : value}
          </p>
          {empty ? <p className="text-xs text-slate-600">{emptyDescription}</p> : null}
          {!empty && change ? <ChangeLine change={change} /> : null}
          {hint ? <p className="text-xs text-slate-600">{hint}</p> : null}
        </div>
      )}
      {footer && !loading ? <div className="mt-auto">{footer}</div> : null}
    </>
  );
  const shell = "flex min-w-0 flex-col gap-3 rounded-2xl border border-border bg-white p-4 shadow-xs sm:p-5";
  if (href && !loading) {
    return (
      <Link
        href={href}
        data-slot="stat-tile"
        className={cn(shell, "transition-colors hover:border-blue-300 hover:bg-primary-soft/40", className)}
      >
        {body}
      </Link>
    );
  }
  return (
    <div data-slot="stat-tile" aria-busy={loading || undefined} className={cn(shell, className)}>
      {body}
    </div>
  );
}

/** 數字磚排列：手機 2 欄、平板 3 欄、桌機 5 欄。 */
export function StatTileGrid({ children, className, label }: { children: ReactNode; className?: string; label?: string }) {
  return (
    <div data-slot="stat-tile-grid" role={label ? "group" : undefined} aria-label={label} className={cn("grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5", className)}>
      {children}
    </div>
  );
}
