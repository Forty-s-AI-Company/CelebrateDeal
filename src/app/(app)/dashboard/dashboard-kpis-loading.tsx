import { Skeleton } from "@/components/ds/skeleton";
import { cn } from "@/components/ds/utils";

/**
 * 與數字磚同一排版的骨架，載入完成時版面不會跳動。財務角色五格（含佣金），其他角色四格。
 */
export default function DashboardKpisLoading({ tiles = 5 }: { tiles?: 4 | 5 }) {
  const five = tiles === 5;
  return (
    <section data-dashboard-scope="kpis-shell" aria-busy="true" aria-live="polite" aria-label="正在載入營運總覽關鍵指標">
      <div aria-hidden="true">
        <Skeleton className="mb-3 h-5 w-20" />
        <div className={cn("grid grid-cols-2 gap-2 sm:gap-3", five ? "md:grid-cols-3 xl:grid-cols-5" : "xl:grid-cols-4")}>
          {Array.from({ length: tiles }, (_, index) => (
            <div key={index} className={cn("flex flex-col gap-2 rounded-2xl border border-border bg-white p-3 sm:gap-3 sm:p-5", five && "last:col-span-2 md:last:col-span-1")}>
              <div className="flex items-center gap-2.5">
                <Skeleton className="size-8 rounded-lg" />
                <Skeleton className="h-4 w-12" />
              </div>
              <Skeleton className="h-8 w-24" />
              <Skeleton className="h-3.5 w-20" />
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
