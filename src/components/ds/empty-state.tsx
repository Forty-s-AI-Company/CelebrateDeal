import type { ReactNode } from "react";
import { Inbox, type LucideIcon } from "lucide-react";
import { cn } from "./utils";

/**
 * 空狀態：圖示＋標題＋說明＋可選動作。
 * - variant="card"：自己是一張白卡（整頁沒有資料時）。
 * - variant="plain"：放在既有卡片裡（例如圖表、清單沒有資料時），不會變成巢狀卡片。
 */
export function EmptyState({
  title,
  description,
  action,
  icon: Icon = Inbox,
  variant = "card",
  headingLevel = 2,
  className,
}: {
  title: string;
  description: string;
  action?: ReactNode;
  icon?: LucideIcon;
  variant?: "card" | "plain";
  headingLevel?: 2 | 3;
  className?: string;
}) {
  const Heading = headingLevel === 3 ? "h3" : "h2";
  return (
    <div
      data-slot="empty-state"
      className={cn(
        "flex flex-col items-center justify-center text-center",
        variant === "card" ? "rounded-2xl border border-border bg-white px-5 py-12 shadow-xs" : "px-4 py-8",
        className,
      )}
    >
      <span aria-hidden="true" className="grid size-12 place-items-center rounded-2xl bg-surface-muted text-slate-500">
        <Icon size={24} strokeWidth={1.75} />
      </span>
      <Heading className={cn("mt-4 font-semibold text-slate-900", variant === "card" ? "text-lg" : "text-base")}>{title}</Heading>
      <p className="mt-1.5 max-w-md text-sm leading-6 text-slate-600">{description}</p>
      {action ? <div className="mt-5 flex flex-wrap justify-center gap-2">{action}</div> : null}
    </div>
  );
}
