import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

/** shadcn/ui 的 class 合併工具：後面的 class 會覆蓋前面同一屬性的 class。 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
