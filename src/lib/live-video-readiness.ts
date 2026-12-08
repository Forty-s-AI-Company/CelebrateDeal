import { Prisma } from "@prisma/client";

export type LiveVideoReadiness = {
  sourceType: string;
  status: string;
  cloudflareReadyToStream: boolean;
  cloudflareLiveInputUid: string | null;
  liveInputStatus: string | null;
};

/** Shared fail-closed selector for every surface that can expose a live video. */
export function liveReadyVideoWhere(vendorId: string, id?: string): Prisma.VideoWhereInput {
  return {
    vendorId,
    ...(id ? { id } : {}),
    OR: [
      { sourceType: "url", status: "ready" },
      { sourceType: "cloudflare_stream", status: "ready", cloudflareReadyToStream: true },
      {
        sourceType: "cloudflare_live",
        status: { notIn: ["archived", "deleting", "deleted"] },
        cloudflareLiveInputUid: { not: null },
        liveInputStatus: "created",
      },
      { sourceType: "browser_live", status: "ready" },
    ],
  };
}

export function isLiveVideoReady(video: LiveVideoReadiness | null | undefined) {
  if (!video) return false;
  if (video.sourceType === "url") return video.status === "ready";
  if (video.sourceType === "cloudflare_stream") {
    return video.status === "ready" && video.cloudflareReadyToStream;
  }
  if (video.sourceType === "cloudflare_live") {
    return video.status !== "archived"
      && video.status !== "deleting"
      && video.status !== "deleted"
      && Boolean(video.cloudflareLiveInputUid)
      && video.liveInputStatus === "created";
  }
  if (video.sourceType === "browser_live") return video.status === "ready";
  return false;
}

/**
 * Existing Live and registration-page references may keep playing after a
 * soft archive. New bindings must continue using isLiveVideoReady above.
 */
export function isExistingLiveVideoReady(video: LiveVideoReadiness | null | undefined) {
  if (!video) return false;
  if (video.sourceType === "url") return video.status === "ready" || video.status === "archived";
  if (video.sourceType === "cloudflare_stream") {
    return (video.status === "ready" || video.status === "archived") && video.cloudflareReadyToStream;
  }
  if (video.sourceType === "cloudflare_live") {
    return video.status !== "deleting"
      && video.status !== "deleted"
      && Boolean(video.cloudflareLiveInputUid)
      && video.liveInputStatus === "created";
  }
  if (video.sourceType === "browser_live") return video.status === "ready";
  return false;
}

/**
 * A8-09：在「寫入綁定」的同一個交易內，對要綁定的影片列取 `FOR SHARE` 並重新確認狀態。
 * 永久刪除交易取的是 `FOR UPDATE`，兩者互斥：綁定先拿到鎖，刪除就看得到新引用；
 * 刪除先 commit，這裡會讀到 `deleting`／`deleted` 而回傳 false，呼叫端必須放棄寫入。
 * 空值與重複的 id 會被忽略；每個 id 都綁 vendorId。
 */
export async function lockVideosForBinding(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  vendorId: string,
  videoIds: ReadonlyArray<string | null | undefined>,
): Promise<boolean> {
  const ids = [...new Set(videoIds.filter((id): id is string => typeof id === "string" && id.length > 0))];
  if (ids.length === 0) return true;
  const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT "id" FROM "Video"
    WHERE "vendorId" = ${vendorId}
      AND "id" IN (${Prisma.join(ids)})
      AND "status" NOT IN ('deleting', 'deleted')
    FOR SHARE
  `);
  return rows.length === ids.length;
}

/** 影片在綁定前一刻已不可綁定（正在或已被永久刪除，或不屬於此商家）；丟出讓交易整個回復。 */
export class VideoUnavailableForBindingError extends Error {
  constructor() {
    super("video_unavailable_for_binding");
    this.name = "VideoUnavailableForBindingError";
  }
}

/** `lockVideosForBinding` 的丟例外版本：鎖定失敗時不能 commit 任何已寫入的列（例如已消耗的草稿）。 */
export async function requireBindableVideos(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  vendorId: string,
  videoIds: ReadonlyArray<string | null | undefined>,
): Promise<void> {
  if (!(await lockVideosForBinding(tx, vendorId, videoIds))) throw new VideoUnavailableForBindingError();
}
