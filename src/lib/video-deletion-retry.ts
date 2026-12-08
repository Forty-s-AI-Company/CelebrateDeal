import { Prisma, type PrismaClient } from "@prisma/client";
import { writeAuditLog, auditSnapshot } from "@/lib/audit";
import type { deleteStreamVideo } from "@/lib/cloudflare-stream";
import { captureOperationalError } from "@/lib/monitoring";
import { permanentlyDeleteVideo } from "@/lib/video-deletion";
import { VIDEO_DELETING_STATUS } from "@/lib/video-deletion-status";

/**
 * A9-06（A8-09 MINOR-3）：卡在「刪除中」的影片自動重試。
 *
 * - 資格：影片狀態是 `deleting`，而且（還沒有重試紀錄、進入刪除超過 1 小時）或
 *   （有重試紀錄、尚未用盡、`nextAttemptAt` 已到）。
 * - 搶佔：以單一條件式 UPDATE ... RETURNING 把 `nextAttemptAt` 推到租約之後並把次數加一，
 *   只有搶到的那一個 run 會呼叫 Cloudflare；同時進來的 run 或商家手動重試不會讓同一次
 *   排程嘗試重複送出。
 * - 退避：第 n 次失敗後等 1h × 2^(n-1)（上限 24h）；第 6 次失敗後標記 `exhaustedAt`，
 *   寫稽核紀錄並送營運告警，不再自動重試。商家在影片列表看得到「自動重試已停止」，
 *   仍可手動按「重試永久刪除」。
 * - 每一條查詢與寫入都綁該影片自己的 vendorId；不接受呼叫端傳入的商家或影片 ID。
 */
export const VIDEO_DELETE_RETRY_MIN_AGE_MS = 60 * 60_000;
export const VIDEO_DELETE_RETRY_BASE_DELAY_MS = 60 * 60_000;
export const VIDEO_DELETE_RETRY_MAX_DELAY_MS = 24 * 60 * 60_000;
export const VIDEO_DELETE_RETRY_MAX_ATTEMPTS = 6;
/** 搶佔後的租約：期間內不會再被排程挑中（程式在呼叫途中中斷時，租約到期後才會再試）。 */
export const VIDEO_DELETE_RETRY_LEASE_MS = 15 * 60_000;
export const VIDEO_DELETE_RETRY_BATCH_LIMIT = 20;
export const VIDEO_DELETE_RETRY_SCAN_LIMIT = 200;
/** 超過這段時間後不再開始新的 Cloudflare 呼叫，其餘留給下次排程。 */
export const VIDEO_DELETE_RETRY_DEADLINE_MS = 40_000;

type RetryDb = Pick<PrismaClient, "$transaction" | "$queryRaw" | "video" | "videoDeletionRetry" | "live" | "registrationForm">;

export type VideoDeletionRetrySummary = {
  scanned: number;
  attempted: number;
  deleted: number;
  failed: number;
  /** 本次用盡最後一次機會、已停止自動重試的影片數。 */
  exhausted: number;
  /** 不需要（或不能）再處理：影片已不在刪除中、或別的 run 已搶走。 */
  skipped: number;
  errors: number;
  /** 還有符合條件的影片沒處理（批次上限或時間到）。 */
  remaining: boolean;
};

/** 第 `attempts` 次失敗之後要等多久才能再試。 */
export function videoDeleteRetryDelayMs(attempts: number) {
  const exponent = Math.max(0, Math.min(attempts, 30) - 1);
  return Math.min(VIDEO_DELETE_RETRY_BASE_DELAY_MS * 2 ** exponent, VIDEO_DELETE_RETRY_MAX_DELAY_MS);
}

/** 商家手動重試失敗時留下紀錄，之後的自動重試從「1 小時後」開始；不增加自動重試的次數。 */
export async function recordManualDeletionFailure(
  db: Pick<PrismaClient, "videoDeletionRetry">,
  input: { vendorId: string; videoId: string; errorCode: string; now?: Date },
) {
  const now = input.now ?? new Date();
  const errorCode = input.errorCode.slice(0, 64);
  await db.videoDeletionRetry.upsert({
    where: { vendorId_videoId: { vendorId: input.vendorId, videoId: input.videoId } },
    create: {
      vendorId: input.vendorId,
      videoId: input.videoId,
      nextAttemptAt: new Date(now.getTime() + VIDEO_DELETE_RETRY_MIN_AGE_MS),
      lastErrorCode: errorCode,
    },
    update: { lastErrorCode: errorCode },
  });
}

type Candidate = { id: string; vendorId: string };

function candidateWhere(now: Date): Prisma.VideoWhereInput {
  const cutoff = new Date(now.getTime() - VIDEO_DELETE_RETRY_MIN_AGE_MS);
  return {
    status: VIDEO_DELETING_STATUS,
    OR: [
      { deletionRetry: { is: null }, updatedAt: { lte: cutoff } },
      { deletionRetry: { is: { exhaustedAt: null, nextAttemptAt: { lte: now } } } },
    ],
  };
}

/**
 * 搶佔一次嘗試，回傳這次是第幾次；沒搶到（別人先搶、還沒到時間、已用盡）回 null。
 * 沒有重試紀錄的舊影片先補一列（已到期），再用同一條 UPDATE 搶佔。
 */
async function claimAttempt(db: RetryDb, candidate: Candidate, now: Date): Promise<number | null> {
  await db.videoDeletionRetry.createMany({
    data: [{ vendorId: candidate.vendorId, videoId: candidate.id, nextAttemptAt: now }],
    skipDuplicates: true,
  });
  const lease = new Date(now.getTime() + VIDEO_DELETE_RETRY_LEASE_MS);
  const rows = await db.$queryRaw<Array<{ attempts: number }>>(Prisma.sql`
    UPDATE "VideoDeletionRetry"
    SET "attempts" = "attempts" + 1, "lastAttemptAt" = ${now}, "nextAttemptAt" = ${lease}, "updatedAt" = ${now}
    WHERE "vendorId" = ${candidate.vendorId} AND "videoId" = ${candidate.id}
      AND "exhaustedAt" IS NULL AND "nextAttemptAt" <= ${now}
    RETURNING "attempts"
  `);
  return rows.length === 1 ? Number(rows[0].attempts) : null;
}

async function markExhausted(db: RetryDb, candidate: Candidate, attempts: number, errorCode: string, now: Date) {
  const updated = await db.videoDeletionRetry.updateMany({
    where: { vendorId: candidate.vendorId, videoId: candidate.id, exhaustedAt: null },
    data: { exhaustedAt: now, lastErrorCode: errorCode.slice(0, 64) },
  });
  if (updated.count !== 1) return;
  await writeAuditLog({
    vendorId: candidate.vendorId,
    actorLabel: "scheduled_retry",
    action: "video_delete_retry_exhausted",
    targetType: "Video",
    targetId: candidate.id,
    before: auditSnapshot({ status: VIDEO_DELETING_STATUS }),
    after: auditSnapshot({ status: VIDEO_DELETING_STATUS, attempts, errorCode }),
  });
  try {
    captureOperationalError(new Error("video_delete_retry_exhausted"), {
      source: "video_deletion_retry_job",
      operation: "exhausted",
      status: "failed",
    });
  } catch {
    // 告警失敗不能讓排程回應變成失敗；稽核紀錄與商家畫面已經留下狀態。
  }
}

type Outcome = "deleted" | "failed" | "exhausted" | "skipped";

async function retryOne(
  db: RetryDb,
  candidate: Candidate,
  now: Date,
  deleteFromStream: typeof deleteStreamVideo | undefined,
): Promise<Outcome> {
  const attempts = await claimAttempt(db, candidate, now);
  if (attempts === null) return "skipped";
  if (attempts > VIDEO_DELETE_RETRY_MAX_ATTEMPTS) {
    // 上一輪在最後一次嘗試途中中斷：沒有結果也不再呼叫，直接標記用盡。
    await markExhausted(db, candidate, attempts - 1, "interrupted", now);
    return "exhausted";
  }

  const result = await permanentlyDeleteVideo({
    db,
    vendorId: candidate.vendorId,
    videoId: candidate.id,
    confirmTitle: null,
    deleteFromStream,
  });

  if (result.ok) {
    if (!result.alreadyDeleted) {
      await writeAuditLog({
        vendorId: candidate.vendorId,
        actorLabel: "scheduled_retry",
        action: "video_deleted",
        targetType: "Video",
        targetId: candidate.id,
        before: auditSnapshot({ status: VIDEO_DELETING_STATUS }),
        after: auditSnapshot({ status: "deleted", provider: result.provider, attempts }),
      });
    }
    return "deleted";
  }
  if (result.reason !== "provider_failed" && result.reason !== "referenced") {
    // 影片不見了、狀態被改走：不是 Cloudflare 的問題，重試紀錄沒有用了。
    await db.videoDeletionRetry.deleteMany({ where: { vendorId: candidate.vendorId, videoId: candidate.id } });
    return "skipped";
  }

  const errorCode = result.reason === "provider_failed" ? result.providerCode : "referenced";
  if (attempts >= VIDEO_DELETE_RETRY_MAX_ATTEMPTS) {
    await markExhausted(db, candidate, attempts, errorCode, now);
    return "exhausted";
  }
  await db.videoDeletionRetry.updateMany({
    where: { vendorId: candidate.vendorId, videoId: candidate.id, exhaustedAt: null },
    data: { nextAttemptAt: new Date(now.getTime() + videoDeleteRetryDelayMs(attempts)), lastErrorCode: errorCode.slice(0, 64) },
  });
  return "failed";
}

export async function runVideoDeletionRetry(input: {
  db: RetryDb;
  now?: () => Date;
  deleteFromStream?: typeof deleteStreamVideo;
  batchLimit?: number;
  deadlineMs?: number;
}): Promise<VideoDeletionRetrySummary> {
  const { db } = input;
  const clock = input.now ?? (() => new Date());
  const startedAt = Date.now();
  const batchLimit = input.batchLimit ?? VIDEO_DELETE_RETRY_BATCH_LIMIT;
  const deadlineMs = input.deadlineMs ?? VIDEO_DELETE_RETRY_DEADLINE_MS;

  const candidates = await db.video.findMany({
    where: candidateWhere(clock()),
    select: { id: true, vendorId: true },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: VIDEO_DELETE_RETRY_SCAN_LIMIT,
  });

  const summary: VideoDeletionRetrySummary = {
    scanned: candidates.length,
    attempted: 0,
    deleted: 0,
    failed: 0,
    exhausted: 0,
    skipped: 0,
    errors: 0,
    remaining: false,
  };
  for (const [index, candidate] of candidates.entries()) {
    if (summary.attempted >= batchLimit || Date.now() - startedAt >= deadlineMs) {
      summary.remaining = candidates.length - index > 0;
      break;
    }
    try {
      const outcome = await retryOne(db, candidate, clock(), input.deleteFromStream);
      if (outcome === "skipped") {
        summary.skipped += 1;
        continue;
      }
      summary.attempted += 1;
      summary[outcome] += 1;
    } catch (error) {
      summary.errors += 1;
      try {
        captureOperationalError(error, { source: "video_deletion_retry_job", operation: "retry", status: "failed" });
      } catch {
        // 監控不可用時仍然繼續處理下一支影片。
      }
    }
  }
  return summary;
}
