import { BarChart3, Eye, Plus } from "lucide-react";
import { SalesScopeNotice } from "@/components/sales-scope-notice";
import { Badge, ButtonLink, Card, EmptyState, PageHeader } from "@/components/ui";
import { requireVendorManagerContext } from "@/lib/auth";
import { isFeatureEnabled } from "@/lib/feature-gates";
import { getDb } from "@/lib/db";
import { formatDateTime } from "@/lib/format";
import { getSalesProjectScope } from "@/lib/sales-project-scope";
import { statusLabel } from "@/lib/status-labels";

export default async function LivesPage() {
  const { auth, vendor } = await requireVendorManagerContext();
  const scope = await getSalesProjectScope(auth.user.id, vendor.id);
  const createHref = "/lives/new";
  const browserLive = isFeatureEnabled(vendor, "browser_live");
  const db = getDb();
  // 編輯、控制台、分析、講師排版只開放所選專案的直播，列表用同一個條件，點進去才不會 404。
  // 全部專案總覽與舊帳號（沒有專案偏好）維持列出全部。
  const [lives, otherProjectLiveCount] = await Promise.all([
    db.live.findMany({
      where: { vendorId: vendor.id, ...(scope.projectId ? { projectId: scope.projectId } : {}) },
      orderBy: { scheduledAt: "desc" },
      include: { video: true, form: true, products: true },
    }),
    scope.projectId
      ? db.live.count({ where: { vendorId: vendor.id, OR: [{ projectId: null }, { projectId: { not: scope.projectId } }] } })
      : Promise.resolve(0),
  ]);
  const otherProjectsHint = scope.projectName && otherProjectLiveCount > 0
    ? `另有 ${otherProjectLiveCount} 場直播在其他專案，切換到「全部專案總覽」即可查看。`
    : null;
  const scopeDetail = scope.projectName ? `目前只顯示「${scope.projectName}」的直播。${otherProjectsHint ?? ""}` : null;

  return (
    <>
      <PageHeader title="直播間" description="管理每一場直播頁的播放素材、商品、表單與公開連結。" action={<ButtonLink href={createHref} tone="cta"><Plus size={16} />建立直播</ButtonLink>} />
      <SalesScopeNotice workspaceName={vendor.name} scope={scope} detail={scopeDetail} />
      {lives.length === 0 ? (
        <EmptyState
          title={scope.projectName ? "這個專案還沒有直播間" : "還沒有直播間"}
          description={`${scope.projectName ? `「${scope.projectName}」目前沒有直播。${otherProjectsHint ?? ""}` : ""}用步驟精靈建立第一場直播，把影片、商品與報名表串起來。`}
          action={<ButtonLink href={createHref} tone="cta">建立直播</ButtonLink>}
        />
      ) : (
        <Card>
          <div className="grid gap-3">
            {lives.map((live) => (
              <div key={live.id} className="grid gap-3 rounded-lg border border-border p-4 lg:grid-cols-[1fr_auto] lg:items-center">
                <div>
                  <h2 className="font-semibold text-slate-950">{live.title}</h2>
                  <p className="mt-1 text-sm text-slate-500">{formatDateTime(live.scheduledAt)} · /live/{live.slug}</p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Badge tone="blue">{statusLabel("live", live.status)}</Badge>
                    <Badge tone={live.video ? "green" : "gray"}>{live.video ? "已綁影片" : "無影片"}</Badge>
                    <Badge tone={live.form ? "orange" : "gray"}>{live.form ? "已綁表單" : "無表單"}</Badge>
                    <Badge tone="gray">{live.products.length} 商品</Badge>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <ButtonLink href={`/lives/${live.id}/edit`} tone="secondary">編輯</ButtonLink>
                  {browserLive ? <ButtonLink href={`/lives/${live.id}/presenter`} tone="secondary">講師排版</ButtonLink> : null}
                  <ButtonLink href={`/lives/${live.id}/chat`} tone="secondary">直播控制台</ButtonLink>
                  <ButtonLink href={`/lives/${live.id}/preview`} tone="secondary"><Eye size={16} />預覽</ButtonLink>
                  <ButtonLink href={`/lives/${live.id}/analytics`} tone="secondary"><BarChart3 size={16} />分析</ButtonLink>
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}
    </>
  );
}
