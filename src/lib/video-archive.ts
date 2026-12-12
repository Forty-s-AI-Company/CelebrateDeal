import type { Prisma } from "@prisma/client";
import { isVideoInDeletion } from "@/lib/video-deletion-status";

export type VideoArchiveOutcome =
  | { kind: "noop" }
  | { kind: "updated"; previousStatus: string; nextStatus: "archived" };

/**
 * 封存一支已在交易內讀到的影片（商家「封存」按鈕與 A13-02 staging 刪除 smoke 共用）。
 *
 * A8-09：只在狀態仍是剛讀到的（且不是 archived／deleting／deleted）時才寫入；
 * 讀取之後剛好進入永久刪除流程的影片不能被封存蓋回，0 筆就當作沒有動作。
 * 呼叫端負責用 `{ id, vendorId }` 讀出影片，這裡的每個寫入也都綁 vendorId。
 */
export async function archiveLoadedVideo(
  tx: Pick<Prisma.TransactionClient, "video" | "videoArchiveState">,
  vendorId: string,
  video: { id: string; status: string },
): Promise<VideoArchiveOutcome> {
  if (video.status === "archived" || isVideoInDeletion(video.status)) return { kind: "noop" };

  const archived = await tx.video.updateMany({
    where: { id: video.id, vendorId, status: video.status },
    data: { status: "archived" },
  });
  if (archived.count !== 1) return { kind: "noop" };
  await tx.videoArchiveState.upsert({
    where: { vendorId_videoId: { vendorId, videoId: video.id } },
    create: {
      vendorId,
      videoId: video.id,
      previousStatus: video.status,
    },
    update: { previousStatus: video.status },
  });
  return { kind: "updated", previousStatus: video.status, nextStatus: "archived" };
}
