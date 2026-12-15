import { Skeleton } from "@/components/ds/skeleton";

/** 與五格數字磚同一排版的骨架，載入完成時版面不會跳動。 */
export default function DashboardKpisLoading() {
  return (
    <section data-dashboard-scope="kpis-shell" aria-busy="true" aria-live="polite" aria-label="正在載入營運總覽關鍵指標">
      <div aria-hidden="true">
        <Skeleton className="mb-3 h-5 w-20" />
        <div className="grid grid-cols-2 gap-2 sm:gap-3 md:grid-cols-3 xl:grid-cols-5">
          {Array.from({ length: 5 }, (_, index) => (
            <div key={index} className="flex flex-col gap-2 rounded-2xl border border-border bg-white p-3 last:col-span-2 sm:gap-3 sm:p-5 md:last:col-span-1">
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
