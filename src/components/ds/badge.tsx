import type { ComponentProps } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "./utils";

/** 膠囊標籤。每個 tone 的文字色對其淺底都 ≥ 4.5:1；live 是紅底白字。 */
export const badgeVariants = cva(
  "inline-flex w-fit shrink-0 items-center gap-1 whitespace-nowrap rounded-full font-semibold ring-1 ring-inset [&>svg]:size-3.5 [&>svg]:shrink-0",
  {
    variants: {
      tone: {
        blue: "bg-primary-soft text-blue-700 ring-blue-200",
        orange: "bg-cta-soft text-orange-800 ring-orange-200",
        green: "bg-emerald-50 text-emerald-700 ring-emerald-200",
        red: "bg-red-50 text-red-700 ring-red-200",
        gray: "bg-surface-muted text-slate-600 ring-slate-200",
        live: "bg-live text-white ring-transparent",
      },
      size: {
        sm: "px-2 py-0.5 text-xs",
        md: "px-2.5 py-1 text-xs",
      },
    },
    defaultVariants: { tone: "blue", size: "md" },
  },
);

export type BadgeTone = NonNullable<VariantProps<typeof badgeVariants>["tone"]>;

export function Badge({ className, tone, size, ...props }: ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return <span data-slot="badge" className={cn(badgeVariants({ tone, size }), className)} {...props} />;
}
