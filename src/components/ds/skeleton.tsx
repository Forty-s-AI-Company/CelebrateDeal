import type { ComponentProps } from "react";
import { cn } from "./utils";

/** 載入中的佔位方塊，對輔助科技隱藏；動畫在 reduced motion 時關閉。 */
export function Skeleton({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="skeleton" aria-hidden="true" className={cn("animate-pulse rounded-md bg-surface-muted motion-reduce:animate-none", className)} {...props} />;
}
