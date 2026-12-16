"use client";

import type { ComponentProps } from "react";
import { ToggleGroup as ToggleGroupPrimitive } from "radix-ui";
import { cn } from "./utils";

/*
 * shadcn/ui ToggleGroup 的膠囊版本。type="single" 時 Radix 輸出
 * role="radiogroup" + role="radio"／aria-checked；type="multiple" 時是
 * role="toolbar" + aria-pressed。一般單選切換請直接用 PillToggle。
 */
export function ToggleGroup({ className, ...props }: ComponentProps<typeof ToggleGroupPrimitive.Root>) {
  return (
    <ToggleGroupPrimitive.Root
      data-slot="toggle-group"
      className={cn("inline-flex w-fit max-w-full flex-wrap items-center gap-1 rounded-full bg-surface-muted p-1", className)}
      {...props}
    />
  );
}

export function ToggleGroupItem({ className, ...props }: ComponentProps<typeof ToggleGroupPrimitive.Item>) {
  return (
    <ToggleGroupPrimitive.Item
      data-slot="toggle-group-item"
      className={cn(
        "inline-flex min-h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-3.5 text-sm font-semibold text-slate-600 transition-colors hover:bg-white/70 hover:text-slate-950 disabled:pointer-events-none disabled:opacity-50 data-[state=on]:bg-white data-[state=on]:text-primary-dark data-[state=on]:shadow-xs data-[state=on]:ring-1 data-[state=on]:ring-blue-200 [&_svg]:size-4 [&_svg]:shrink-0",
        className,
      )}
      {...props}
    />
  );
}
