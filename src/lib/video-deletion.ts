import { Prisma, type PrismaClient } from "@prisma/client";
import { CloudflareStreamError, deleteStreamVideo } from "@/lib/cloudflare-stream";
import { VIDEO_DELETED_STATUS, VIDEO_DELETING_STATUS } from "@/lib/video-deletion-status";
import { acquireVideoDeletionLease, releaseVideoDeletionLease } from "@/lib/video-deletion-lease";

/**
 * A8-09（R-20）：商家永久刪除「已封存且沒有任何引用」的影片。
 *
 * 狀態流程：archived -> deleting（先標記，之後不能被新直播／報名頁引用）
 *   -> 呼叫 Cloudflare Stream 刪除 -> deleted（保留資料列供稽核與統計）。
 * Cloudflare 失敗時留在 deleting，商家可以再按一次重試，排程也會自動重試
 * （`video-deletion-retry.ts`，A9-06）；只有帶「影片不存在」錯誤碼的 404 視為已刪除。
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
  | "state_conflict"
  | "provider_failed"
  /** 排程或另一個重試正在呼叫影片服務；稍後再看結果即可。 */
  | "in_progress";

export type VideoDeleteResult =
  /** `shared`：另有其他影片列使用同一個 Stream uid，所以沒有呼叫 Cloudflare，只標記本列已刪除。 */
  | { ok: true; alreadyDeleted: boolean; provider: "deleted" | "not_found" | "skipped" | "shared" }
  | { ok: false; reason: Exclude<VideoDeleteFailureReason, "referenced" | "provider_failed"> }
  | { ok: false; reason: "referenced"; references: VideoReferences }
  | { ok: false; reason: "provider_failed"; providerCode: string; providerStatus: number | null };

type Db = Pick<PrismaClient, "$transaction" | "video" | "videoDeletionRetry" | "$executeRaw">;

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

/** 清單頁用：一次查出多支影片的引用名稱（每個查詢都綁 vendorId），回傳 videoId -> 名稱清單。 */
export async function findVideoReferenceNames(
  db: Pick<PrismaClient, "live" | "registrationForm">,
  vendorId: string,
  videoIds: readonly string[],
): Promise<Map<string, Array<{ id: string; label: string }>>> {
  const names = new Map<string, Array<{ id: string; label: string }>>(videoIds.map((id) => [id, []]));
  if (videoIds.length === 0) return names;
  const ids = [...videoIds];
  const [lives, waiting, forms] = await Promise.all([
    db.live.findMany({ where: { vendorId, videoId: { in: ids } }, select: { id: true, title: true, videoId: true } }),
    db.live.findMany({ where: { vendorId, waitingVideoId: { in: ids } }, select: { id: true, title: true, waitingVideoId: true } }),
    db.registrationForm.findMany({ where: { vendorId, promoVideoId: { in: ids } }, select: { id: true, name: true, promoVideoId: true } }),
  ]);
  for (const live of lives) if (live.videoId) names.get(live.videoId)?.push({ id: `live-${live.id}`, label: `直播：${live.title}` });
  for (const live of waiting) if (live.waitingVideoId) names.get(live.waitingVideoId)?.push({ id: `waiting-${live.id}`, label: `直播等待室：${live.title}` });
  for (const form of forms) if (form.promoVideoId) names.get(form.promoVideoId)?.push({ id: `form-${form.id}`, label: `報名頁：${form.name}` });
  return names;
}

export function hasVideoReferences(references: VideoReferences) {
  return references.lives.length + references.waitingRoomLives.length + references.registrationForms.length > 0;
}

/**
 * Stream uid 沒有 unique 約束。若任何商家的另一列（未刪除）也使用同一個 uid，
 * 刪除 Cloudflare 檔案會弄壞別人的影片，所以改成只標記本列。
 * 這裡刻意不綁 vendorId，但只回傳「有沒有」，不洩漏其他商家的任何資料。
 */
export async function streamUidUsedElsewhere(tx: Pick<PrismaClient, "video">, videoId: string, uid: string) {
  const other = await tx.video.findFirst({
    where: {
      id: { not: videoId },
      status: { not: VIDEO_DELETED_STATUS },
      OR: [{ cloudflareStreamUid: uid }, { cloudflarePlaybackId: uid }, { cloudflareLiveInputUid: uid }],
    },
    select: { id: true },
  });
  return other !== null;
}

type Claimed =
  | { kind: "claimed"; streamUid: string | null; shared: boolean }
  | { kind: "already_deleted" }
  | { kind: "failure"; result: Extract<VideoDeleteResult, { ok: false }> };

export async function permanentlyDeleteVideo(input: {
  db: Db & Pick<PrismaClient, "live" | "registrationForm">;
  vendorId: string;
  videoId: string;
  /**
   * 商家輸入的影片名稱，必須與目前名稱完全相同。
   * `null` 只給排程自動重試：商家早已確認過，這裡只接續「刪除中」的影片，
   * 不會把「已封存」的影片推進刪除流程。
   */
  confirmTitle: string | null;
  /** 商家手動重試用：呼叫 Cloudflare 前先取得與排程共用的租約（排程自己已持有租約，不需要）。 */
  acquireLease?: boolean;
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
    if (input.confirmTitle === null) {
      if (video.status !== VIDEO_DELETING_STATUS) return { kind: "failure", result: { ok: false, reason: "not_archived" } };
    } else if (input.confirmTitle.trim() !== video.title.trim() || video.title.trim().length === 0) {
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
    const streamUid = video.sourceType === "cloudflare_stream" ? video.cloudflareStreamUid : null;
    return { kind: "claimed", streamUid, shared: streamUid ? await streamUidUsedElsewhere(tx, videoId, streamUid) : false };
  });

  if (claimed.kind === "failure") return claimed.result;
  if (claimed.kind === "already_deleted") return { ok: true, alreadyDeleted: true, provider: "skipped" };

  // 商家手動重試與排程不同時呼叫 Cloudflare：先取得租約，對方持有時退讓。
  const needsProviderCall = Boolean(claimed.streamUid) && !claimed.shared;
  let lease: Date | null = null;
  if (input.acquireLease && needsProviderCall) {
    const acquired = await acquireVideoDeletionLease(db, { vendorId, videoId });
    if (acquired.status !== "acquired") {
      // 沒取得：可能是排程持有租約，也可能是排程剛好刪完。重讀狀態再決定。
      const latest = await db.video.findFirst({ where: { id: videoId, vendorId }, select: { status: true } });
      if (latest?.status === VIDEO_DELETED_STATUS) return { ok: true, alreadyDeleted: true, provider: "skipped" };
      if (latest?.status === VIDEO_DELETING_STATUS) return { ok: false, reason: "in_progress" };
      return { ok: false, reason: latest ? "state_conflict" : "not_found" };
    }
    lease = acquired.leaseUntil;
  }
  try {
    return await completeDeletion({ db, vendorId, videoId, claimed, deleteFromStream });
  } finally {
    if (lease) await releaseVideoDeletionLease(db, { vendorId, videoId, leaseUntil: lease });
  }
}

async function completeDeletion(input: {
  db: Db;
  vendorId: string;
  videoId: string;
  claimed: Extract<Claimed, { kind: "claimed" }>;
  deleteFromStream: typeof deleteStreamVideo;
}): Promise<VideoDeleteResult> {
  const { db, vendorId, videoId, claimed, deleteFromStream } = input;
  // 2) Cloudflare Stream：失敗就停在「刪除中」，之後可以重試。
  let provider: "deleted" | "not_found" | "skipped" | "shared" = claimed.shared ? "shared" : "skipped";
  if (claimed.streamUid && !claimed.shared) {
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
  const finished = await db.video.updateMany({
    where: { id: videoId, vendorId, status: VIDEO_DELETING_STATUS },
    data: { status: VIDEO_DELETED_STATUS, cloudflareReadyToStream: false },
  });
  // 寫入 0 筆代表狀態在途中被改走；不能回報「已刪除」。
  if (finished.count === 1) {
    // 自動重試的記錄已經用不到（影片列與 Stream uid 仍保留供稽核）。
    await db.videoDeletionRetry.deleteMany({ where: { vendorId, videoId } });
  } else {
    // 另一個同時送出的刪除請求先完成了：結果相同，只是稽核由它負責。
    const latest = await db.video.findFirst({ where: { id: videoId, vendorId }, select: { status: true } });
    if (latest?.status === VIDEO_DELETED_STATUS) return { ok: true, alreadyDeleted: true, provider: "skipped" };
    return { ok: false, reason: "state_conflict" };
  }
  return { ok: true, alreadyDeleted: false, provider };
}
