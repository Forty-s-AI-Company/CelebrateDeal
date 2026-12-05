export default function LiveOverviewLoading() {
  return (
    <div aria-busy="true" className="grid min-w-0 content-start gap-4">
      <span role="status" className="sr-only">正在載入活動總覽，請稍候。</span>
      <div className="h-8 w-56 max-w-full animate-pulse motion-reduce:animate-none rounded bg-slate-200" aria-hidden="true" />
      <div className="h-28 w-full animate-pulse motion-reduce:animate-none rounded-lg border border-slate-200 bg-white" aria-hidden="true" />
      <div className="h-28 w-full animate-pulse motion-reduce:animate-none rounded-lg border border-slate-200 bg-white" aria-hidden="true" />
    </div>
  );
}
