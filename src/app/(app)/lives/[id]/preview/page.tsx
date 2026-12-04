import Link from "next/link";
import { liveOrientation } from "@/lib/presenter-layout";
import { notFound } from "next/navigation";
import { ButtonLink, Card, PageHeader } from "@/components/ui";
import { EvergreenPreviewPlayer } from "@/components/evergreen-preview-player";
import { requireVendorManager } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { signedVideoUrlOrNull, type SignableVideo } from "@/lib/cloudflare-stream-signing";
import { productEventBeyondVideoSec } from "@/lib/live-video-timing";
import { CopyLinkButton } from "@/components/copy-link-button";
import { getCanonicalAppUrl } from "@/lib/app-url";
import { requiresLivePublishReadiness } from "@/lib/live-publish-readiness";

const PREVIEW_STATUS_LABELS: Record<string, string> = {
  draft: "草稿（觀眾打不開）",
  scheduled: "已排程（已公開，等待開播）",
  live: "直播中",
  ended: "已結束",
  archived: "已封存",
};
const PREVIEW_STREAM_MODE_LABELS: Record<string, string> = { live: "即時直播", vod: "預錄影片", simulive: "擬真直播" };
const PREVIEW_SCHEDULE_MODE_LABELS: Record<string, string> = {
  just_in_time: "即時入場（依間隔湊場）",
  recurring_daily: "每日固定場次",
  on_demand: "隨選播放",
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

function PreviewActions({ liveId, slug, isPublic }: { liveId: string; slug: string; isPublic: boolean }) {
  // The studio has no deep link to its publish step yet, so both actions open the editor.
  const editHref = `/lives/${liveId}/edit`;
  return (
    <div className="flex flex-wrap gap-2">
      <ButtonLink href={editHref} tone="secondary">繼續編輯</ButtonLink>
      <ButtonLink href={editHref} tone={isPublic ? "secondary" : "cta"}>前往發布</ButtonLink>
      {isPublic ? (
        <ButtonLink href={`/live/${slug}`} tone="cta" prefetch={false}>開啟公開頁</ButtonLink>
      ) : (
        <button type="button" disabled aria-disabled="true" className="inline-flex h-10 cursor-not-allowed items-center rounded-md bg-slate-200 px-4 text-sm font-semibold text-slate-500">開啟公開頁</button>
      )}
    </div>
  );
}

function PrivateNotice({ status }: { status: string }) {
  return (
    <p className="mb-4 rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm leading-6 text-slate-700">
      {status === "draft" ? "這場直播還是草稿，觀眾打不開。到「前往發布」完成檢查後才會公開。" : "這場直播目前沒有對外公開（已結束且未開放回放，或已封存），觀眾打不開。"}
    </p>
  );
}

export default async function LivePreviewPage({ params }: { params: Promise<{ id: string }> }) {
  const vendor = await requireVendorManager();
  const { id } = await params;
  const live = await getDb().live.findFirst({ where: { id, vendorId: vendor.id }, include: { products: { include: { product: true } }, form: true, video: true, messageTemplate: true, liveReminderTemplate: true, interactionScript: { include: { events: { orderBy: { triggerSec: "asc" } } } } } });
  if (!live) notFound();
  const previewUrl = evergreenPreviewUrl(live, vendor.id);
  const isPublic = requiresLivePublishReadiness(live.status, live.replayEnabled);
  const publicUrl = `${getCanonicalAppUrl()}/live/${live.slug}`;

  return (
    <>
      <PageHeader title="直播預覽" description="確認公開頁資訊，並取得可分享連結。" action={<PreviewActions liveId={live.id} slug={live.slug} isPublic={isPublic} />} />
      {isPublic ? null : <PrivateNotice status={live.status} />}
      <ProductTimingWarning durationSec={live.video?.durationSec} events={live.interactionScript?.events ?? []} />
      <Card>
        <div className="grid gap-5 lg:grid-cols-[1.2fr_0.8fr]">
          <div>
            {previewUrl ? (
              <EvergreenPreviewPlayer
                videoUrl={previewUrl}
                playbackRate={live.evergreenPreviewRate}
                orientation={liveOrientation(live.presenterLayout)}
                events={(live.interactionScript?.events ?? []).map(({ id: eventId, triggerSec, title, eventType }) => ({ id: eventId, triggerSec, title, eventType }))}
              />
            ) : (
              <div className="rounded-lg bg-slate-100 bg-cover bg-center" style={{ aspectRatio: liveOrientation(live.presenterLayout) === "portrait" ? "9 / 16" : "16 / 9", backgroundImage: live.heroImageUrl ? `url(${live.heroImageUrl})` : undefined }} />
            )}
            <h2 className="mt-4 text-xl font-semibold text-slate-950">{live.title}</h2>
            <p className="mt-2 text-sm text-slate-500">{live.description}</p>
          </div>
          <div className="rounded-lg bg-slate-50 p-4">
            <p className="text-sm font-semibold text-slate-700">公開連結</p>
            {isPublic ? <Link className="mt-2 block break-all text-primary" href={`/live/${live.slug}`} prefetch={false}>{publicUrl}</Link> : <p className="mt-2 break-all text-slate-600">{publicUrl}</p>}
            <div className="mt-2"><CopyLinkButton value={publicUrl} /></div>
            <p className="mt-5 text-sm font-semibold text-slate-700">狀態</p>
            <p className="mt-2 text-sm text-slate-600">{PREVIEW_STATUS_LABELS[live.status] ?? "未知狀態"}</p>
            <p className="mt-5 text-sm font-semibold text-slate-700">綁定內容</p>
            <ul className="mt-2 space-y-2 text-sm text-slate-600">
              <li>影片：{live.video?.title ?? "未綁定"}</li>
              <li>串流模式：{PREVIEW_STREAM_MODE_LABELS[live.streamMode] ?? "未設定"}</li>
              <li>表單：{live.form?.name ?? "未綁定"}</li>
              <li>報名成功 Email：{live.messageTemplate?.name ?? "未綁定"}</li>
              <li>開播提醒 Email：{live.liveReminderTemplate?.name ?? "未綁定"}</li>
              <li>提醒時間：{live.liveReminderTemplate ? `提前 ${live.liveReminderOffsetMinutes} 分鐘` : "未啟用"}</li>
              <li>互動腳本：{live.interactionScript?.name ?? "未綁定"}</li>
              <li>常青模式：{live.isEvergreen ? (PREVIEW_SCHEDULE_MODE_LABELS[live.evergreenScheduleMode] ?? "已啟用") : "未啟用"}</li>
              <li>商品：{live.products.map((item) => item.product.name).join("、") || "未綁定"}</li>
            </ul>
          </div>
        </div>
      </Card>
    </>
  );
}
