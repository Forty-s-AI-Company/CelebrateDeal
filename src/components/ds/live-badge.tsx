import { cn } from "./utils";

/**
 * 直播中標籤：紅底白字「LIVE」＋白色小圓點。
 * 圓點只在使用者沒有開「減少動態效果」時脈動；螢幕閱讀器讀 `srLabel`。
 */
export function LiveBadge({
  label = "LIVE",
  srLabel = "直播中",
  pulse = true,
  size = "md",
  className,
}: {
  label?: string;
  srLabel?: string;
  pulse?: boolean;
  size?: "sm" | "md";
  className?: string;
}) {
  return (
    <span
      data-slot="live-badge"
      className={cn(
        "inline-flex w-fit shrink-0 items-center gap-1.5 rounded-md bg-live font-bold uppercase tracking-wide text-white",
        size === "sm" ? "px-1.5 py-0.5 text-[11px]" : "px-2 py-1 text-xs",
        className,
      )}
    >
      <span aria-hidden="true" data-live-dot="" className={cn("size-1.5 rounded-full bg-white", pulse && "animate-pulse motion-reduce:animate-none")} />
      <span aria-hidden="true">{label}</span>
      <span className="sr-only">{srLabel}</span>
    </span>
  );
}
