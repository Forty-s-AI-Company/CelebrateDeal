import { Prisma, type PrismaClient } from "@prisma/client";
import { CloudflareStreamError, deleteStreamVideo } from "@/lib/cloudflare-stream";
import { VIDEO_DELETED_STATUS, VIDEO_DELETING_STATUS } from "@/lib/video-deletion-status";

/**
 * A8-09（R-20）：商家永久刪除「已封存且沒有任何引用」的影片。
 *
 * 狀態流程：archived -> deleting（先標記，之後不能被新直播／報名頁引用）
 *   -> 呼叫 Cloudflare Stream 刪除 -> deleted（保留資料列供稽核與統計）。
 * Cloudflare 失敗時留在 deleting，商家可以再按一次重試；404 視為已刪除。
 */
export type VideoReference = { id: string; title: string };
export type VideoReferences = {
  lives: VideoReference[];
  waitingRoomLives: VideoReference[];
  registrationForms: VideoReference[];
};

export type VideoDeleteFailureReason =
  | "not_found"
  | "not_archived"
  | "title_mismatch"
  | "referenced"
  | "provider_failed";

export type VideoDeleteResult =
  | { ok: true; alreadyDeleted: boolean; provider: "deleted" | "not_found" | "skipped" }
  | { ok: false; reason: Exclude<VideoDeleteFailureReason, "referenced" | "provider_failed"> }
  | { ok: false; reason: "referenced"; references: VideoReferences }
  | { ok: false; reason: "provider_failed"; providerCode: string; providerStatus: number | null };

type Db = Pick<PrismaClient, "$transaction" | "video">;

const REFERENCE_LIST_LIMIT = 20;

/** 目前商家內引用此影片的直播（正片、等待室）與報名頁；每一條都綁 vendorId。 */
export async function findVideoReferences(
  db: Pick<PrismaClient, "live" | "registrationForm">,
  vendorId: string,
  videoId: string,
): Promise<VideoReferences> {
  const [lives, waitingRoomLives, registrationForms] = await Promise.all([
    db.live.findMany({
      where: { vendorId, videoId },
      select: { id: true, title: true },
      orderBy: { createdAt: "desc" },
      take: REFERENCE_LIST_LIMIT,
    }),
    db.live.findMany({
      where: { vendorId, waitingVideoId: videoId },
      select: { id: true, title: true },
      orderBy: { createdAt: "desc" },
      take: REFERENCE_LIST_LIMIT,
    }),
    db.registrationForm.findMany({
      where: { vendorId, promoVideoId: videoId },
      select: { id: true, name: true },
      orderBy: { createdAt: "desc" },
      take: REFERENCE_LIST_LIMIT,
    }),
  ]);
  return {
    lives,
    waitingRoomLives,
    registrationForms: registrationForms.map((form) => ({ id: form.id, title: form.name })),
  };
}

export function hasVideoReferences(references: VideoReferences) {
  return references.lives.length + references.waitingRoomLives.length + references.registrationForms.length > 0;
}

type Claimed =
  | { kind: "claimed"; streamUid: string | null }
  | { kind: "already_deleted" }
  | { kind: "failure"; result: Extract<VideoDeleteResult, { ok: false }> };

export async function permanentlyDeleteVideo(input: {
  db: Db & Pick<PrismaClient, "live" | "registrationForm">;
  vendorId: string;
  videoId: string;
  /** 商家輸入的影片名稱，必須與目前名稱完全相同。 */
  confirmTitle: string;
  deleteFromStream?: typeof deleteStreamVideo;
}): Promise<VideoDeleteResult> {
  const { db, vendorId, videoId } = input;
  const deleteFromStream = input.deleteFromStream ?? deleteStreamVideo;

  // 1) 鎖列、確認狀態與引用，標記為「刪除中」。
  const claimed = await db.$transaction(async (tx): Promise<Claimed> => {
    const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id" FROM "Video"
      WHERE "id" = ${videoId} AND "vendorId" = ${vendorId}
      FOR UPDATE
    `);
    if (rows.length === 0) return { kind: "failure", result: { ok: false, reason: "not_found" } };
    const video = await tx.video.findFirst({
      where: { id: videoId, vendorId },
      select: { id: true, title: true, status: true, sourceType: true, cloudflareStreamUid: true },
    });
    if (!video) return { kind: "failure", result: { ok: false, reason: "not_found" } };
    if (video.status === VIDEO_DELETED_STATUS) return { kind: "already_deleted" };
    if (video.status !== "archived" && video.status !== VIDEO_DELETING_STATUS) {
      return { kind: "failure", result: { ok: false, reason: "not_archived" } };
    }
    if (input.confirmTitle.trim() !== video.title.trim() || video.title.trim().length === 0) {
      return { kind: "failure", result: { ok: false, reason: "title_mismatch" } };
    }
    const references = await findVideoReferences(tx, vendorId, videoId);
    if (hasVideoReferences(references)) {
      return { kind: "failure", result: { ok: false, reason: "referenced", references } };
    }
    if (video.status !== VIDEO_DELETING_STATUS) {
      const updated = await tx.video.updateMany({
        where: { id: videoId, vendorId, status: "archived" },
        data: { status: VIDEO_DELETING_STATUS },
      });
      if (updated.count !== 1) return { kind: "failure", result: { ok: false, reason: "not_archived" } };
    }
    return {
      kind: "claimed",
      streamUid: video.sourceType === "cloudflare_stream" ? video.cloudflareStreamUid : null,
    };
  });

  if (claimed.kind === "failure") return claimed.result;
  if (claimed.kind === "already_deleted") return { ok: true, alreadyDeleted: true, provider: "skipped" };

  // 2) Cloudflare Stream：失敗就停在「刪除中」，之後可以重試。
  let provider: "deleted" | "not_found" | "skipped" = "skipped";
  if (claimed.streamUid) {
    try {
      provider = await deleteFromStream(claimed.streamUid);
    } catch (error) {
      if (error instanceof CloudflareStreamError) {
        return { ok: false, reason: "provider_failed", providerCode: error.code, providerStatus: error.providerStatus };
      }
      return { ok: false, reason: "provider_failed", providerCode: "unknown", providerStatus: null };
    }
  }

  // 3) 標記已刪除；保留資料列與 Stream uid 供稽核與統計，但不再視為可播放。
  await db.video.updateMany({
    where: { id: videoId, vendorId, status: VIDEO_DELETING_STATUS },
    data: { status: VIDEO_DELETED_STATUS, cloudflareReadyToStream: false },
  });
  return { ok: true, alreadyDeleted: false, provider };
}
