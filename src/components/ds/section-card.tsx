import { useId, type ReactNode } from "react";
import { cn } from "./utils";

/**
 * 白色圓角卡片＋標題列（標題、可選描述、右上動作）。
 * 內容放 children；卡片裡不要再放 SectionCard／Card。
 */
export function SectionCard({
  title,
  description,
  action,
  children,
  headingLevel = 2,
  className,
  contentClassName,
  id,
}: {
  title: string;
  description?: string;
  /** 右上角的動作，例如 PillToggle 或「查看全部」連結。 */
  action?: ReactNode;
  children: ReactNode;
  headingLevel?: 2 | 3;
  className?: string;
  contentClassName?: string;
  id?: string;
}) {
  const generatedId = useId();
  const headingId = `${id ?? generatedId}-title`;
  const Heading = headingLevel === 3 ? "h3" : "h2";
  return (
    <section
      id={id}
      aria-labelledby={headingId}
      data-slot="section-card"
      className={cn("flex min-w-0 flex-col gap-4 rounded-2xl border border-border bg-white p-5 shadow-xs", className)}
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Heading id={headingId} className="text-base font-semibold text-slate-950 [overflow-wrap:anywhere]">{title}</Heading>
          {description ? <p className="mt-0.5 text-sm text-muted [overflow-wrap:anywhere]">{description}</p> : null}
        </div>
        {action ? <div className="flex shrink-0 flex-wrap items-center gap-2">{action}</div> : null}
      </div>
      <div className={cn("min-w-0", contentClassName)}>{children}</div>
    </section>
  );
}
