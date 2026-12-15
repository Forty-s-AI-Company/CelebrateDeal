"use client";

import type { LucideIcon } from "lucide-react";
import { ToggleGroup, ToggleGroupItem } from "./toggle-group";
import { cn } from "./utils";

export type PillToggleOption<T extends string> = {
  value: T;
  label: string;
  icon?: LucideIcon;
  disabled?: boolean;
};

/**
 * 膠囊單選切換（例如圖表或排行的「報名／觀看／下單」指標）。
 * 語意是 radiogroup + radio（aria-checked），方向鍵在選項間移動，Space／Enter 選取。
 * 一定有一個選項被選取：再點一次已選的選項不會取消。
 */
export function PillToggle<T extends string>({
  label,
  options,
  value,
  onValueChange,
  size = "md",
  className,
}: {
  /** 給螢幕閱讀器的群組名稱，例如「排行指標」。 */
  label: string;
  options: ReadonlyArray<PillToggleOption<T>>;
  value: T;
  onValueChange: (value: T) => void;
  size?: "sm" | "md";
  className?: string;
}) {
  return (
    <ToggleGroup
      type="single"
      aria-label={label}
      value={value}
      onValueChange={(next) => {
        const option = options.find((item) => item.value === next);
        if (option) onValueChange(option.value);
      }}
      className={className}
    >
      {options.map(({ value: optionValue, label: optionLabel, icon: Icon, disabled }) => (
        <ToggleGroupItem
          key={optionValue}
          value={optionValue}
          disabled={disabled}
          className={cn(size === "sm" && "min-h-8 px-3 text-xs")}
        >
          {Icon ? <Icon aria-hidden="true" /> : null}
          {optionLabel}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
