import Link from "next/link";
import { Plus } from "lucide-react";
import { archiveVideoAction, deleteVideoPermanentlyAction, restoreVideoAction } from "@/app/actions/webinar-resource-actions";
import { CsrfField } from "@/components/csrf-field";
import { Badge, ButtonLink, Card, EmptyState, PageHeader } from "@/components/ui";
import { VideoLifecycleActions } from "@/components/video-lifecycle-actions";
import { VideoPermanentDelete } from "@/components/video-permanent-delete";
import { VideoThumbnail } from "@/components/video-thumbnail";
import { requireVendorManager } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { signedVideoUrlOrNull } from "@/lib/cloudflare-stream-signing";
import { findVideoReferenceNames } from "@/lib/video-deletion";
import { findExhaustedDeletionVideoIds } from "@/lib/video-deletion-retry";
import { applyE2eLoadingDelay } from "@/lib/e2e-loading-diagnostic";

const videoStatuses = ["ready", "processing", "error", "archived", "deleting"] as const;
type VideoStatus = (typeof videoStatuses)[number];

const statusLabels: Record<VideoStatus, string> = {
  ready: "可播放",
  processing: "處理中",
  error: "處理失敗",
  archived: "已封存",
  deleting: "刪除中",
};

const pageMessages: Record<string, { tone: "success" | "error"; text: string }> = {
  video_deleted: { tone: "success", text: "影片已永久刪除，影片服務上的檔案也已移除。" },
  video_deleted_record_only: { tone: "success", text: "影片已從本平台永久移除；沒有刪除影片服務上的任何檔案。" },
  video_already_deleted: { tone: "success", text: "這支影片已經永久刪除。" },
  video_delete_in_progress: { tone: "error", text: "系統正在處理這支影片的刪除，請稍後重新整理確認結果。" },
  video_delete_conflict: { tone: "error", text: "影片狀態剛好被其他操作改動，沒有完成刪除。請重新整理後再確認。" },
  video_delete_referenced: { tone: "error", text: "這支影片仍被直播或報名頁使用，請先解除綁定再刪除。" },
  video_delete_not_archived: { tone: "error", text: "只有已封存的影片可以永久刪除，請先封存。" },
  video_delete_title_mismatch: { tone: "error", text: "輸入的影片名稱與目前名稱不符，沒有刪除任何東西。" },
  video_delete_provider_failed: { tone: "error", text: "影片服務暫時沒有回應，檔案尚未刪除。影片已停止使用，請稍後在該影片上按「重試永久刪除」。" },
  not_found: { tone: "error", text: "找不到這支影片。" },
};

function firstQueryValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function parseStatus(value: string | string[] | undefined): VideoStatus | null {
  const candidate = firstQueryValue(value);
  return videoStatuses.includes(candidate as VideoStatus) ? candidate as VideoStatus : null;
}

function formatDuration(durationSec: number) {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return "尚未提供時長";

  const totalSeconds = Math.floor(durationSec);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function statusTone(status: string): "blue" | "orange" | "gray" | "green" | "red" {
  if (status === "ready") return "green";
  if (status === "processing") return "orange";
  if (status === "error") return "red";
  return "gray";
}

export default async function VideosPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string | string[]; status?: string | string[]; error?: string | string[]; notice?: string | string[] }>;
}) {
  await applyE2eLoadingDelay();
  const vendor = await requireVendorManager();
  const query = await searchParams;
  const search = (firstQueryValue(query.q)?.trim() ?? "").slice(0, 128);
  const status = parseStatus(query.status);
  const videos = await getDb().video.findMany({
    where: {
      vendorId: vendor.id,
      ...(search ? {
        OR: [
          { title: { contains: search, mode: "insensitive" } },
          { description: { contains: search, mode: "insensitive" } },
        ],
      } : {}),
      // 已永久刪除的影片只留稽核紀錄，不出現在清單。
      ...(status ? { status } : { status: { not: "deleted" } }),
    },
    orderBy: { createdAt: "desc" },
    take: 100,
    include: {
      _count: {
        select: {
          lives: true,
          registrationFormPromoVideos: true,
        },
      },
    },
  });
  const hasFilters = Boolean(search || status);
  const message = pageMessages[firstQueryValue(query.error) ?? firstQueryValue(query.notice) ?? ""];
  const exhaustedVideoIds = await findExhaustedDeletionVideoIds(
    getDb(),
    vendor.id,
    videos.filter((video) => video.status === "deleting").map((video) => video.id),
  );
  const retiredReferences = await findVideoReferenceNames(
    getDb(),
    vendor.id,
    videos.filter((video) => video.status === "archived" || video.status === "deleting").map((video) => video.id),
  );

  return (
    <>
      <PageHeader title="影片素材" description="管理直播回放、預錄影片與可綁定到直播間的播放素材。" action={<ButtonLink href="/videos/new"><Plus size={16} />新增影片</ButtonLink>} />
      {message ? <div role={message.tone === "error" ? "alert" : "status"} className={`mb-5 rounded-md border px-3 py-2 text-sm font-medium ${message.tone === "error" ? "border-red-200 bg-red-50 text-red-800" : "border-green-200 bg-green-50 text-green-800"}`}>{message.text}</div> : null}
      <Card className="mb-5">
        <form method="get" className="grid gap-3 md:grid-cols-[minmax(0,1fr)_220px_auto_auto] md:items-end">
          <label className="grid gap-1.5 text-sm font-medium text-slate-700">
            搜尋影片
            <input
              name="q"
              defaultValue={search}
              maxLength={128}
              placeholder="搜尋名稱或描述"
              className="h-11 rounded-md border border-border bg-white px-3 text-sm outline-none transition focus:border-primary focus:ring-2 focus:ring-blue-100"
            />
          </label>
          <label className="grid gap-1.5 text-sm font-medium text-slate-700">
            影片狀態
            <select
              name="status"
              defaultValue={status ?? ""}
              className="h-11 rounded-md border border-border bg-white px-3 text-sm outline-none transition focus:border-primary focus:ring-2 focus:ring-blue-100"
            >
              <option value="">全部狀態</option>
              {videoStatuses.map((value) => <option key={value} value={value}>{statusLabels[value]}</option>)}
            </select>
          </label>
          <button type="submit" className="inline-flex min-h-11 items-center justify-center rounded-md bg-primary px-4 text-sm font-semibold text-white transition hover:bg-primary-dark">套用篩選</button>
          {hasFilters ? <Link href="/videos" className="inline-flex min-h-11 items-center justify-center rounded-md border border-border bg-white px-4 text-sm font-semibold text-slate-700 transition hover:bg-slate-50">清除篩選</Link> : null}
        </form>
      </Card>
      {videos.length === 0 ? (
        <EmptyState
          title={hasFilters ? "找不到符合條件的影片" : "還沒有影片"}
          description={hasFilters ? "請調整搜尋文字或狀態條件後再試。" : "先新增一支影片，直播間就能綁定播放內容。"}
          action={hasFilters ? <Link href="/videos" className="inline-flex min-h-11 items-center justify-center rounded-md border border-border px-4 text-sm font-semibold text-slate-700">清除篩選</Link> : <ButtonLink href="/videos/new">新增影片</ButtonLink>}
        />
      ) : (
        <Card>
          <div className="grid gap-3">
            {videos.map((video) => {
              const knownStatus = parseStatus(video.status);
              return (
                <article key={video.id} className="grid gap-4 rounded-lg border border-border p-4 sm:grid-cols-[minmax(160px,220px)_minmax(0,1fr)_auto] sm:items-center">
                  <VideoThumbnail title={video.title} thumbnailUrl={signedVideoUrlOrNull(video, { vendorId: vendor.id, kind: "thumbnail" })} />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 data-user-content className="font-semibold text-slate-950 [overflow-wrap:anywhere]">{video.title}</h2>
                      <Badge tone={statusTone(video.status)}>{knownStatus ? statusLabels[knownStatus] : "未知狀態"}</Badge>
                    </div>
                    <dl className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-sm text-slate-500">
                      <div><dt className="inline">影片長度：</dt><dd className="inline">{formatDuration(video.durationSec)}</dd></div>
                      <div><dt className="inline">來源：</dt><dd className="inline">{video.sourceType === "cloudflare_stream" ? "Cloudflare 影片服務" : "外部影片"}</dd></div>
                    </dl>
                    {video.status === "deleting" ? (
                      <p role="status" className={`mt-2 text-sm ${exhaustedVideoIds.has(video.id) ? "font-medium text-red-700" : "text-slate-600"}`}>
                        {exhaustedVideoIds.has(video.id)
                          ? "這部影片自動刪除失敗，已停止自動重試。請按「重試永久刪除」，或聯絡我們。"
                          : "影片服務上的檔案尚未刪除完成，系統會自動重試；你也可以按「重試永久刪除」。"}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-2 sm:justify-end">
                    {video.status === "deleting" ? null : <><Link href={`/videos/${encodeURIComponent(video.id)}/edit`} className="inline-flex min-h-10 items-center justify-center rounded-md bg-primary px-3 text-sm font-semibold text-white transition hover:bg-primary-dark">編輯</Link>
                    <Link href={`/videos/${encodeURIComponent(video.id)}/preview`} className="inline-flex min-h-10 items-center justify-center rounded-md border border-border bg-white px-3 text-sm font-semibold text-slate-700 transition hover:bg-slate-50">預覽</Link></>}
                    {video.status === "deleting" ? null : <VideoLifecycleActions
                      archiveAction={archiveVideoAction}
                      restoreAction={restoreVideoAction}
                      csrfField={<CsrfField />}
                      id={video.id}
                      title={video.title}
                      archived={video.status === "archived"}
                      references={{
                        liveCount: video._count.lives,
                        registrationPageCount: video._count.registrationFormPromoVideos,
                      }}
                    />}
                  </div>
                  {video.status === "archived" || video.status === "deleting" ? (
                    <div className="sm:col-span-3">
                      <VideoPermanentDelete
                        deleteAction={deleteVideoPermanentlyAction}
                        csrfField={<CsrfField />}
                        id={video.id}
                        title={video.title}
                        sourceType={video.sourceType}
                        references={retiredReferences.get(video.id) ?? []}
                        retrying={video.status === "deleting"}
                      />
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        </Card>
      )}
    </>
  );
}
