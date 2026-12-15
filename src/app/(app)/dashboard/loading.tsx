import { Skeleton } from "@/components/ds/skeleton";

export default function DashboardLoading() {
  return (
    <main data-dashboard-scope="route-shell" aria-busy="true" aria-live="polite" aria-labelledby="dashboard-loading-title" className="grid gap-6">
      <div>
        <h1 id="dashboard-loading-title" className="text-2xl font-semibold text-slate-950">正在載入營運總覽</h1>
        <p className="mt-2 text-sm text-slate-500">正在整理報名、觀看、訂單與 Email 寄送狀態。</p>
      </div>
      <span role="status" className="sr-only">正在載入營運總覽，請稍候。</span>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5" aria-hidden="true">
        {Array.from({ length: 5 }, (_, index) => (
          <div key={index} className="flex flex-col gap-3 rounded-2xl border border-border bg-white p-4 last:col-span-2 sm:p-5 md:last:col-span-1">
            <Skeleton className="h-4 w-16" />
            <Skeleton className="h-8 w-24" />
          </div>
        ))}
      </div>
      <div className="grid gap-6 lg:grid-cols-3" aria-hidden="true">
        <Skeleton className="h-72 rounded-2xl lg:col-span-2" />
        <Skeleton className="h-72 rounded-2xl" />
      </div>
    </main>
  );
}
