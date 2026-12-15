import { Skeleton } from "@/components/ds/skeleton";

const card = "rounded-2xl border border-border bg-white p-5";

/** 與明細區（圖表、排行、即將開播、聯盟來源、用量）同一排版的骨架。 */
export default function DashboardDetailsLoading() {
  return (
    <div data-dashboard-scope="details-shell" role="status" aria-busy="true" aria-live="polite" aria-label="正在載入營運總覽明細" className="grid gap-6">
      <div className="grid gap-6 lg:grid-cols-2" aria-hidden="true">
        <div className={card}>
          <Skeleton className="h-5 w-40" />
          <div className="mt-6 flex h-56 items-end gap-3">
            {[45, 70, 55, 85, 60, 40, 65, 50].map((height, index) => <Skeleton key={index} className="flex-1 rounded-t-md" style={{ height: `${height}%` }} />)}
          </div>
        </div>
        <div className={card}>
          <Skeleton className="h-5 w-32" />
          <div className="mt-6 grid place-items-center"><Skeleton className="size-44 rounded-full" /></div>
        </div>
      </div>
      <div className="grid gap-6 lg:grid-cols-3" aria-hidden="true">
        <div className={`${card} h-64 lg:col-span-2`}><Skeleton className="h-5 w-32" /></div>
        <div className={`${card} h-64`}><Skeleton className="h-5 w-24" /></div>
      </div>
    </div>
  );
}
