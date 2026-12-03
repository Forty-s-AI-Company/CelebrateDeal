import { notFound } from "next/navigation";
import { publishSalesProjectAction } from "@/app/actions/sales-workspace-actions";
import { CsrfField } from "@/components/csrf-field";
import { CopyUrlButton } from "@/components/copy-url-button";
import { Badge, ButtonLink, Card, PageHeader, SubmitButton } from "@/components/ui";
import { getCanonicalAppUrl } from "@/lib/app-url";
import { requireVendorManagerContext } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { loadProjectShareLinks, PROJECT_PUBLISH_ITEM_DEFINITIONS, parseProjectPublishMissingCodes, type ProjectShareLink } from "@/lib/project-publish-readiness";

const SHARE_KIND_LABELS: Record<ProjectShareLink["kind"], string> = { live: "直播", landing_page: "一頁式網站", form: "報名頁" };

export default async function ProjectPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ error?: string; published?: string; missing?: string | string[] }> }) {
  const { vendor } = await requireVendorManagerContext(); const { id } = await params;
  const query = await searchParams;
  const db = getDb();
  const project = await db.salesProject.findFirst({ where: { id, vendorId: vendor.id }, include: { _count: { select: { products: true, customers: true, forms: true, lives: true, consultations: true, orders: true } } } });
  if (!project) notFound();
  // Only whitelisted codes are mapped back to text; anything else in the URL is ignored.
  const missingCodes = query.error === "not_ready" ? parseProjectPublishMissingCodes(query.missing) : [];
  const shareLinks = project.status === "published" && query.published ? await loadProjectShareLinks(db, { vendorId: vendor.id, projectId: project.id }) : [];
  const appUrl = shareLinks.length ? getCanonicalAppUrl() : "";
  return <><PageHeader title={project.name} description={`目前資料範圍：${vendor.name} / ${project.name}`} action={<Badge tone={project.status === "published" ? "green" : "blue"}>{project.status === "published" ? "已發布" : "草稿"}</Badge>} />
    {query.error === "not_ready" ? <div role="alert" className="mb-4 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
      {missingCodes.length ? <>
        <p className="font-semibold">還不能發布，請先補齊下列項目：</p>
        <ul className="mt-2 grid gap-2">{missingCodes.map((code) => { const item = PROJECT_PUBLISH_ITEM_DEFINITIONS[code]; return <li key={code} className="flex flex-wrap items-center gap-3"><span>{item.label}</span><ButtonLink href={item.href} tone="secondary">{item.linkLabel}</ButtonLink></li>; })}</ul>
      </> : <p>發布前請完成有效價格商品、報名表單、付款方式，以及目前專案的直播或可預約諮詢流程。</p>}
    </div> : null}
    {query.published && project.status === "published" ? shareLinks.length ? <section role="status" className="mb-4 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800">
      <p className="font-semibold">專案已發布。這個專案的公開連結：</p>
      <ul className="mt-2 grid gap-2">{shareLinks.map((link) => { const url = `${appUrl}${link.path}`; return <li key={`${link.kind}:${link.path}`} className="flex flex-wrap items-center gap-3"><span>{SHARE_KIND_LABELS[link.kind]}「{link.title}」</span><a href={url} target="_blank" rel="noreferrer" className="break-all font-mono text-xs underline">{url}</a><CopyUrlButton url={url} /></li>; })}</ul>
    </section> : <p role="status" className="mb-4 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800">專案已發布；目前沒有可分享的公開頁，請先到直播、報名表或一頁式網站完成設定並公開。</p> : null}
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">{[["商品與方案",project._count.products,"/products"],["專案客戶",project._count.customers,"/customers"],["報名表單",project._count.forms,"/forms"],["直播",project._count.lives,"/lives"],["預約服務",project._count.consultations,"/consultations"],["訂單",project._count.orders,"/orders"]].map(([label,value,href]) => <Card key={String(label)}><p className="text-sm text-slate-500">{label}</p><p className="mt-2 text-3xl font-bold text-slate-950">{value}</p><ButtonLink href={String(href)} tone="secondary">開啟</ButtonLink></Card>)}</div>
    {project.status !== "published" ? <Card className="mt-6"><h2 className="font-semibold text-slate-950">準備發布</h2><p className="mt-2 text-sm text-slate-600">系統會再次檢查商品、報名表單、付款與主要銷售流程，不會用手動勾選冒充完成。直播流程需要至少一場已排程、影片可播放的直播，草稿直播觀眾打不開，不算數。</p><form action={publishSalesProjectAction} className="mt-4"><CsrfField /><input type="hidden" name="projectId" value={project.id} /><SubmitButton pendingChildren="檢查並發布中…">檢查並發布</SubmitButton></form></Card> : null}</>;
}
