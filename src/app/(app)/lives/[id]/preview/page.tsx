import Link from "next/link";
import { liveOrientation } from "@/lib/presenter-layout";
import { notFound } from "next/navigation";
import { Badge, ButtonLink, Card, PageHeader } from "@/components/ui";
import { EvergreenPreviewPlayer } from "@/components/evergreen-preview-player";
import { requireVendorManager } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { signedVideoUrlOrNull, type SignableVideo } from "@/lib/cloudflare-stream-signing";
import { productEventBeyondVideoSec } from "@/lib/live-video-timing";
import { CopyLinkButton } from "@/components/copy-link-button";
import { MetricHelp } from "@/components/metric-help";
import type { MetricKey } from "@/lib/metric-definitions";
import { getCanonicalAppUrl } from "@/lib/app-url";
import {
  deriveLiveOverviewState,
  liveOverviewRequirements,
  loadLiveOverviewCounts,
  registrationPageBlockedByProject,
  type LiveOverviewCounts,
  type LiveOverviewState,
} from "@/lib/live-overview";

const PREVIEW_SCHEDULE_MODE_LABELS: Record<string, string> = {
  just_in_time: "即時入場（依間隔湊場）",
  recurring_daily: "每日固定場次",
  on_demand: "隨選播放",
};

/** 發布檢查項目的白話說明；缺哪項就列哪項，並帶到可以補齊的編輯頁。 */
const REQUIREMENT_COPY: Record<string, { label: string; action: string }> = {
  media: { label: "準備可播放的影片或即時直播", action: "選擇影片" },
  products: { label: "綁定可販售的商品", action: "選擇商品" },
  registration_form: { label: "綁定有效的報名表單", action: "選擇報名表單" },
  registration_email: { label: "啟用報名成功 Email", action: "選擇 Email" },
  interaction_script: { label: "發布互動腳本（建議，不擋發布）", action: "選擇互動腳本" },
};

function ProductTimingWarning({ durationSec, events }: { durationSec: number | undefined; events: { eventType: string; triggerSec: number }[] }) {
  const firstProductSec = productEventBeyondVideoSec(durationSec, events);
  if (firstProductSec === null) return null;
  return (
    <p role="alert" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-amber-900">
      商品出現時間超過影片長度：第一個商品在第 {firstProductSec} 秒出現，但影片只有 {durationSec} 秒，觀眾看完影片也看不到商品。請調整互動腳本的商品秒數或更換影片。
    </p>
  );
}

/** F-093: the evergreen preview plays the vendor's own video through a short-lived token. */
function evergreenPreviewUrl(
  live: { isEvergreen: boolean; evergreenPreviewEnabled: boolean; video: SignableVideo | null },
  vendorId: string,
) {
  if (!live.isEvergreen || !live.evergreenPreviewEnabled || !live.video?.videoUrl || live.video.vendorId !== vendorId) return null;
  return signedVideoUrlOrNull(live.video, { vendorId });
}

function OverviewActions({ liveId, slug, state, needsProjectPublish, projectId }: {
  liveId: string;
  slug: string;
  state: LiveOverviewState;
  needsProjectPublish: boolean;
  projectId: string | null;
}) {
  const editHref = `/lives/${liveId}/edit`;
  // 草稿或專案未發布時才需要「前往發布」；專案未發布時帶到專案頁，其他情況回到編輯頁完成發布。
  const publishHref = needsProjectPublish && projectId ? `/projects/${projectId}` : editHref;
  const showPublish = state.key === "draft" || needsProjectPublish;
  return (
    <div className="flex flex-wrap gap-2">
      <ButtonLink href={editHref} tone="primary">繼續編輯</ButtonLink>
      {showPublish ? <ButtonLink href={publishHref} tone="cta">前往發布</ButtonLink> : null}
      {state.isPublic ? (
        <ButtonLink href={`/live/${slug}`} tone="secondary" prefetch={false}>開啟公開頁</ButtonLink>
      ) : (
        <button type="button" disabled aria-disabled="true" className="inline-flex h-10 cursor-not-allowed items-center rounded-md bg-slate-200 px-4 text-sm font-semibold text-slate-600">開啟公開頁</button>
      )}
    </div>
  );
}

function stateTone(state: LiveOverviewState) {
  if (state.key === "live") return "green" as const;
  if (state.key === "draft" || state.key === "archived") return "gray" as const;
  if (state.key === "scheduled_project_unpublished") return "orange" as const;
  return "blue" as const;
}

function StatusSection({ state, blocked, projectId, projectName }: { state: LiveOverviewState; blocked: boolean; projectId: string | null; projectName: string | null }) {
  return (
    <Card className="mb-4">
      <h2 className="text-base font-semibold text-slate-950">目前狀態</h2>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Badge tone={stateTone(state)}>{state.label}</Badge>
        <p className="text-sm leading-6 text-slate-700">{state.description}</p>
      </div>
      {blocked ? (
        <div role="alert" className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-amber-900">
          <p className="font-semibold">報名頁尚未公開：專案還沒發布</p>
          <p className="mt-1">{projectName ? `「${projectName}」` : "這場直播所屬的專案"}還沒發布，觀眾打開報名頁會看到找不到頁面。發布專案後報名頁才會對外開放。</p>
          {projectId ? <div className="mt-3"><ButtonLink href={`/projects/${projectId}`} tone="cta">前往發布專案</ButtonLink></div> : null}
        </div>
      ) : null}
    </Card>
  );
}

function LinksSection({ liveSlug, isPublic, publicUrl, registration }: {
  liveSlug: string;
  isPublic: boolean;
  publicUrl: string;
  registration: { url: string; blocked: boolean } | null;
}) {
  return (
    <Card className="mb-4">
      <h2 className="text-base font-semibold text-slate-950">公開連結</h2>
      <div className="mt-3 grid gap-4 md:grid-cols-2">
        <div>
          <p className="text-sm font-semibold text-slate-700">直播頁</p>
          {isPublic ? <Link className="mt-2 block break-all text-primary" href={`/live/${liveSlug}`} prefetch={false}>{publicUrl}</Link> : <p className="mt-2 break-all text-sm text-slate-600">{publicUrl}</p>}
          {isPublic ? null : <p className="mt-1 text-sm text-slate-600">目前觀眾打不開，發布後這個連結才會生效。</p>}
          <div className="mt-2"><CopyLinkButton value={publicUrl} /></div>
        </div>
        {registration ? (
          <div>
            <p className="text-sm font-semibold text-slate-700">報名頁</p>
            <p className="mt-2 break-all text-sm text-slate-600">{registration.url}</p>
            {registration.blocked ? <p className="mt-1 text-sm text-amber-900">專案還沒發布，這個連結目前打不開。</p> : null}
            <div className="mt-2"><CopyLinkButton value={registration.url} /></div>
          </div>
        ) : null}
      </div>
    </Card>
  );
}

function RequirementsSection({ liveId, readiness }: { liveId: string; readiness: ReturnType<typeof liveOverviewRequirements> }) {
  const missing = [...readiness.missingRequired, ...readiness.missingRecommended];
  return (
    <Card className="mb-4">
      <h2 className="text-base font-semibold text-slate-950">還差什麼</h2>
      {missing.length === 0 ? (
        <p className="mt-3 text-sm leading-6 text-slate-700">已準備好：發布前需要的項目都完成了。</p>
      ) : (
        <>
          <p className="mt-3 text-sm leading-6 text-slate-700">
            {readiness.ready ? "必要項目都完成了，下面是建議補上的項目。" : "發布前還要補齊下面的項目。"}
          </p>
          <ul className="mt-3 grid gap-2">
            {missing.map((item) => {
              const copy = REQUIREMENT_COPY[item.code] ?? { label: "補齊必要設定", action: "前往編輯" };
              return (
                <li key={item.code} className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-slate-50 p-3 text-sm text-slate-800">
                  <span>{copy.label}</span>
                  <ButtonLink href={`/lives/${liveId}/edit`} tone="secondary">{copy.action}</ButtonLink>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Card>
  );
}

function CountsSection({ counts }: { counts: LiveOverviewCounts }) {
  const cells: { metric: MetricKey; label: string; value: number; note?: string }[] = [
    { metric: "registrations", label: "報名數", value: counts.registrations },
    { metric: "verifiedRegistrations", label: "已驗證報名數", value: counts.verifiedRegistrations },
    { metric: "views", label: "觀看人次", value: counts.views },
    { metric: "livePaidOrders", label: "已付款訂單數", value: counts.paidOrders, note: "只算已付款；不含直接開啟結帳頁的訂單。" },
  ];
  return (
    <Card className="mb-4">
      <h2 className="text-base font-semibold text-slate-950">數字</h2>
      <dl className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {cells.map((cell) => (
          <div key={cell.metric} className="rounded-lg bg-slate-50 p-4">
            <dt className="text-sm font-semibold text-slate-700">{cell.label}</dt>
            <dd className="mt-1">
              <span className="block text-2xl font-semibold text-slate-950">{cell.value.toLocaleString("zh-TW")}</span>
              {cell.note ? <p className="mt-1 text-xs leading-5 text-slate-600">{cell.note}</p> : null}
              <MetricHelp metric={cell.metric} className="mt-1" />
            </dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

function BoundContentList({ live }: { live: { video: { title: string } | null; form: { name: string } | null; messageTemplate: { name: string } | null; liveReminderTemplate: { name: string } | null; liveReminderOffsetMinutes: number; interactionScript: { name: string } | null; isEvergreen: boolean; evergreenScheduleMode: string; products: { product: { name: string } }[] } }) {
  return (
    <ul className="mt-2 space-y-2 text-sm text-slate-600">
      <li>影片：{live.video?.title ?? "未綁定"}</li>
      <li>表單：{live.form?.name ?? "未綁定"}</li>
      <li>報名成功 Email：{live.messageTemplate?.name ?? "未綁定"}</li>
      <li>開播提醒 Email：{live.liveReminderTemplate?.name ?? "未綁定"}</li>
      <li>提醒時間：{live.liveReminderTemplate ? `提前 ${live.liveReminderOffsetMinutes} 分鐘` : "未啟用"}</li>
      <li>互動腳本：{live.interactionScript?.name ?? "未綁定"}</li>
      <li>自動場次：{live.isEvergreen ? (PREVIEW_SCHEDULE_MODE_LABELS[live.evergreenScheduleMode] ?? "已啟用") : "未啟用"}</li>
      <li>商品：{live.products.map((item) => item.product.name).join("、") || "未綁定"}</li>
    </ul>
  );
}

function ContentCard({ live, previewUrl }: {
  live: Parameters<typeof BoundContentList>[0]["live"] & {
    title: string;
    description: string | null;
    presenterLayout: Parameters<typeof liveOrientation>[0];
    heroImageUrl: string | null;
    evergreenPreviewRate: number;
    interactionScript: { name: string; events: { id: string; triggerSec: number; title: string; eventType: string }[] } | null;
  };
  previewUrl: string | null;
}) {
  const events = live.interactionScript?.events ?? [];
  return (
    <Card>
      <div className="grid gap-5 lg:grid-cols-[1.2fr_0.8fr]">
        <div>
          {previewUrl ? (
            <EvergreenPreviewPlayer
              videoUrl={previewUrl}
              playbackRate={live.evergreenPreviewRate}
              orientation={liveOrientation(live.presenterLayout)}
              events={events.map(({ id: eventId, triggerSec, title, eventType }) => ({ id: eventId, triggerSec, title, eventType }))}
            />
          ) : (
            <div className="rounded-lg bg-slate-100 bg-cover bg-center" style={{ aspectRatio: liveOrientation(live.presenterLayout) === "portrait" ? "9 / 16" : "16 / 9", backgroundImage: live.heroImageUrl ? `url(${live.heroImageUrl})` : undefined }} />
          )}
          <h2 className="mt-4 text-xl font-semibold text-slate-950">{live.title}</h2>
          <p className="mt-2 text-sm text-slate-600">{live.description}</p>
        </div>
        <div className="rounded-lg bg-slate-50 p-4">
          <p className="text-sm font-semibold text-slate-700">綁定內容</p>
          <BoundContentList live={live} />
        </div>
      </div>
    </Card>
  );
}

export default async function LivePreviewPage({ params }: { params: Promise<{ id: string }> }) {
  const vendor = await requireVendorManager();
  const { id } = await params;
  const db = getDb();
  // 數字查詢本身也同時綁定 vendorId 與 liveId，所以可以和直播查詢並行；找不到直播時整頁回 404。
  const [live, counts] = await Promise.all([
    db.live.findFirst({
      where: { id, vendorId: vendor.id },
      include: {
        products: { include: { product: true } },
        form: { include: { salesProject: true } },
        salesProject: true,
        video: true,
        messageTemplate: true,
        liveReminderTemplate: true,
        interactionScript: { include: { events: { orderBy: { triggerSec: "asc" } } } },
      },
    }),
    loadLiveOverviewCounts(db, { vendorId: vendor.id, liveId: id }),
  ]);
  if (!live) notFound();
  const previewUrl = evergreenPreviewUrl(live, vendor.id);
  const appUrl = getCanonicalAppUrl();
  const publicUrl = `${appUrl}/live/${live.slug}`;
  // 報名頁對外是否打得開，取決於報名表單所屬專案（沒有時看直播所屬專案）是否已發布。
  const project = live.form?.salesProject ?? live.salesProject ?? null;
  const state = deriveLiveOverviewState({ status: live.status, replayEnabled: live.replayEnabled, project });
  const blocked = registrationPageBlockedByProject({ status: live.status, project });
  const readiness = liveOverviewRequirements(live);
  const registration = live.form?.isActive ? { url: `${appUrl}/form/${live.form.slug}`, blocked } : null;

  return (
    <>
      <PageHeader
        title="活動總覽"
        description={live.title}
        action={<OverviewActions liveId={live.id} slug={live.slug} state={state} needsProjectPublish={blocked} projectId={project?.id ?? null} />}
      />
      <StatusSection state={state} blocked={blocked} projectId={project?.id ?? null} projectName={project?.name ?? null} />
      <ProductTimingWarning durationSec={live.video?.durationSec} events={live.interactionScript?.events ?? []} />
      <LinksSection liveSlug={live.slug} isPublic={state.isPublic} publicUrl={publicUrl} registration={registration} />
      <RequirementsSection liveId={live.id} readiness={readiness} />
      <CountsSection counts={counts} />
      <ContentCard live={live} previewUrl={previewUrl} />
    </>
  );
}
