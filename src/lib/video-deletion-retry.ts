import { Prisma, type PrismaClient } from "@prisma/client";
import { writeAuditLog, auditSnapshot } from "@/lib/audit";
import { cloudflareStreamConfigured, type deleteStreamVideo } from "@/lib/cloudflare-stream";
import { utcTimestamp } from "@/lib/delayed-step-runs";
import { captureOperationalError } from "@/lib/monitoring";
import { permanentlyDeleteVideo } from "@/lib/video-deletion";
import { VIDEO_DELETE_FIRST_AUTO_DELAY_MS, VIDEO_DELETE_LEASE_MS } from "@/lib/video-deletion-lease";
import { VIDEO_DELETING_STATUS } from "@/lib/video-deletion-status";

/**
 * A9-06（A8-09 MINOR-3）：卡在「刪除中」的影片自動重試。
 *
 * - 資格：影片狀態是 `deleting`，而且（還沒有重試紀錄、進入刪除超過 1 小時）或
 *   （有重試紀錄、尚未用盡、`nextAttemptAt` 已到、沒有未到期的租約）。
 * - 搶佔：以單一條件式 UPDATE ... RETURNING 把次數加一，並把 `nextAttemptAt` 與 `leaseUntil`
 *   推到租約之後；只有搶到的那一個 run 會呼叫 Cloudflare。商家手動重試呼叫 Cloudflare 前也要先取得
 *   同一個租約（`video-deletion-lease.ts`，不加次數），所以排程與手動不會同時呼叫。
 * - 退避：第 n 次失敗後等 1h × 2^(n-1)（上限 24h）；第 6 次失敗後標記 `exhaustedAt`，
 *   寫稽核紀錄並送營運告警（固定 fingerprint），不再自動重試。商家在影片列表看得到
 *   「自動重試已停止」，仍可手動按「重試永久刪除」。
 * - Cloudflare 沒設定（缺 token 或帳號）是部署問題：整輪略過、不搶佔、不消耗次數，只送一則告警。
 * - 每一條查詢與寫入都綁該影片自己的 vendorId；不接受呼叫端傳入的商家或影片 ID。
 */
export const VIDEO_DELETE_RETRY_MIN_AGE_MS = VIDEO_DELETE_FIRST_AUTO_DELAY_MS;
export const VIDEO_DELETE_RETRY_BASE_DELAY_MS = 60 * 60_000;
export const VIDEO_DELETE_RETRY_MAX_DELAY_MS = 24 * 60 * 60_000;
export const VIDEO_DELETE_RETRY_MAX_ATTEMPTS = 6;
/** 搶佔後的租約：期間內不會再被排程或手動重試挑中（程式在呼叫途中中斷時，租約到期後才會再試）。 */
export const VIDEO_DELETE_RETRY_LEASE_MS = VIDEO_DELETE_LEASE_MS;
export const VIDEO_DELETE_RETRY_BATCH_LIMIT = 20;
export const VIDEO_DELETE_RETRY_SCAN_LIMIT = 200;
/** 超過這段時間後不再開始新的 Cloudflare 呼叫，其餘留給下次排程。 */
export const VIDEO_DELETE_RETRY_DEADLINE_MS = 40_000;

type RetryDb = Pick<
  PrismaClient,
  "$transaction" | "$queryRaw" | "$executeRaw" | "video" | "videoDeletionRetry" | "live" | "registrationForm"
>;

export type VideoDeletionRetrySummary = {
  scanned: number;
  attempted: number;
  deleted: number;
  failed: number;
  /** 本次用盡最後一次機會、已停止自動重試的影片數。 */
  exhausted: number;
  /** 不需要（或不能）再處理：影片已不在刪除中、別的 run 或手動重試已搶走。 */
  skipped: number;
  errors: number;
  /** 還有符合條件的影片沒處理（批次上限或時間到）。 */
  remaining: boolean;
  /** 沒有執行的原因；目前只有 Cloudflare 尚未設定。 */
  skippedReason?: "not_configured";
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

/**
 * 這些影片裡，哪些已用盡自動重試（商家畫面要顯示「已停止自動重試」）。
 * 只看目前商家、而且影片仍在刪除中的紀錄；影片刪除成功後重試紀錄會被清掉，提示自然消失。
 */
export async function findExhaustedDeletionVideoIds(
  db: Pick<PrismaClient, "videoDeletionRetry">,
  vendorId: string,
  videoIds: readonly string[],
): Promise<Set<string>> {
  if (videoIds.length === 0) return new Set();
  const rows = await db.videoDeletionRetry.findMany({
    where: { vendorId, videoId: { in: [...videoIds] }, exhaustedAt: { not: null }, video: { vendorId, status: VIDEO_DELETING_STATUS } },
    select: { videoId: true },
  });
  return new Set(rows.map((row) => row.videoId));
}

type Candidate = { id: string; vendorId: string };

function candidateWhere(now: Date, vendorIds: readonly string[] | undefined): Prisma.VideoWhereInput {
  const cutoff = new Date(now.getTime() - VIDEO_DELETE_RETRY_MIN_AGE_MS);
  return {
    status: VIDEO_DELETING_STATUS,
    ...(vendorIds ? { vendorId: { in: [...vendorIds] } } : {}),
    OR: [
      { deletionRetry: { is: null }, updatedAt: { lte: cutoff } },
      {
        deletionRetry: {
          is: {
            exhaustedAt: null,
            nextAttemptAt: { lte: now },
            OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
          },
        },
      },
    ],
  };
}

/**
 * 搶佔一次嘗試，回傳這次是第幾次；沒搶到（別人先搶、還沒到時間、已用盡、手動重試持有租約）回 null。
 * 沒有重試紀錄的舊影片先補一列（已到期），再用同一條 UPDATE 搶佔。
 */
async function claimAttempt(db: RetryDb, candidate: Candidate, now: Date): Promise<{ attempts: number; lease: Date } | null> {
  await db.videoDeletionRetry.createMany({
    data: [{ vendorId: candidate.vendorId, videoId: candidate.id, nextAttemptAt: now }],
    skipDuplicates: true,
  });
  const lease = new Date(now.getTime() + VIDEO_DELETE_RETRY_LEASE_MS);
  const rows = await db.$queryRaw<Array<{ attempts: number }>>(Prisma.sql`
    UPDATE "VideoDeletionRetry"
    SET "attempts" = "attempts" + 1, "lastAttemptAt" = ${utcTimestamp(now)}, "nextAttemptAt" = ${utcTimestamp(lease)},
        "leaseUntil" = ${utcTimestamp(lease)}, "updatedAt" = ${utcTimestamp(now)}
    WHERE "vendorId" = ${candidate.vendorId} AND "videoId" = ${candidate.id}
      AND "exhaustedAt" IS NULL AND "nextAttemptAt" <= ${utcTimestamp(now)}
      AND ("leaseUntil" IS NULL OR "leaseUntil" <= ${utcTimestamp(now)})
    RETURNING "attempts"
  `);
  const row = rows.length === 1 ? rows[0] : undefined;
  return row ? { attempts: Number(row.attempts), lease } : null;
}

async function markExhausted(db: RetryDb, candidate: Candidate, attempts: number, errorCode: string, now: Date) {
  const updated = await db.videoDeletionRetry.updateMany({
    where: { vendorId: candidate.vendorId, videoId: candidate.id, exhaustedAt: null },
    data: { exhaustedAt: now, lastErrorCode: errorCode.slice(0, 64), leaseUntil: null },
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
  // 只有搶到「標記用盡」的那一個 run 會走到這裡，所以每部影片只報一次；事件不含商家或影片資料。
  alert("exhausted", ["video-delete-retry-exhausted"], "failed", "error");
}

/** 固定 source／operation 與 fingerprint 的營運告警；告警失敗不能影響排程回應。 */
function alert(operation: string, fingerprint: string[], status = "failed", level: "warning" | "error" = "warning") {
  try {
    captureOperationalError(
      new Error(`video_delete_retry_${operation}`),
      { source: "video_deletion_retry_job", operation, status },
      { level, fingerprint },
    );
  } catch {
    // 稽核紀錄與商家畫面已經留下狀態。
  }
}

/** 錯誤種類：Prisma 錯誤碼（P2034 之類）或錯誤類別名稱，只取固定字元。 */
function errorKind(error: unknown) {
  const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
  const name = error instanceof Error ? error.name : "unknown";
  const raw = /^P\d{4}$/.test(code) ? code : name;
  return raw.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 40) || "unknown";
}

type Outcome = "deleted" | "failed" | "exhausted" | "skipped";

/** Cloudflare 沒設定是部署問題，不是影片的問題：退回這次搶佔，不消耗次數、不標記用盡。 */
async function refundAttempt(db: RetryDb, candidate: Candidate, now: Date, lease: Date) {
  await db.videoDeletionRetry.updateMany({
    where: { vendorId: candidate.vendorId, videoId: candidate.id, exhaustedAt: null, attempts: { gt: 0 }, leaseUntil: lease },
    data: {
      attempts: { decrement: 1 },
      leaseUntil: null,
      nextAttemptAt: new Date(now.getTime() + VIDEO_DELETE_RETRY_BASE_DELAY_MS),
      lastErrorCode: "configuration",
    },
  });
}

async function retryOne(
  db: RetryDb,
  candidate: Candidate,
  now: Date,
  deleteFromStream: typeof deleteStreamVideo | undefined,
): Promise<Outcome> {
  const claim = await claimAttempt(db, candidate, now);
  if (claim === null) return "skipped";
  const { attempts } = claim;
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
    if (result.alreadyDeleted) {
      // 掃描後被別人刪完：沒有要重試的東西，清掉剛補的紀錄。
      await db.videoDeletionRetry.deleteMany({ where: { vendorId: candidate.vendorId, videoId: candidate.id } });
      return "skipped";
    }
    await writeAuditLog({
      vendorId: candidate.vendorId,
      actorLabel: "scheduled_retry",
      action: "video_deleted",
      targetType: "Video",
      targetId: candidate.id,
      before: auditSnapshot({ status: VIDEO_DELETING_STATUS }),
      after: auditSnapshot({ status: "deleted", provider: result.provider, attempts }),
    });
    return "deleted";
  }
  if (result.reason !== "provider_failed" && result.reason !== "referenced") {
    // 影片不見了、狀態被改走：不是 Cloudflare 的問題，重試紀錄沒有用了。
    await db.videoDeletionRetry.deleteMany({ where: { vendorId: candidate.vendorId, videoId: candidate.id } });
    return "skipped";
  }

  const errorCode = result.reason === "provider_failed" ? result.providerCode : "referenced";
  if (errorCode === "configuration") {
    await refundAttempt(db, candidate, now, claim.lease);
    return "skipped";
  }
  if (attempts >= VIDEO_DELETE_RETRY_MAX_ATTEMPTS) {
    await markExhausted(db, candidate, attempts, errorCode, now);
    return "exhausted";
  }
  await db.videoDeletionRetry.updateMany({
    where: { vendorId: candidate.vendorId, videoId: candidate.id, exhaustedAt: null, leaseUntil: claim.lease },
    data: {
      nextAttemptAt: new Date(now.getTime() + videoDeleteRetryDelayMs(attempts)),
      lastErrorCode: errorCode.slice(0, 64),
      leaseUntil: null,
    },
  });
  return "failed";
}

export async function runVideoDeletionRetry(input: {
  db: RetryDb;
  now?: () => Date;
  deleteFromStream?: typeof deleteStreamVideo;
  batchLimit?: number;
  deadlineMs?: number;
  /** 只處理這些商家的影片（測試隔離用；排程不傳，掃全部商家）。 */
  vendorIds?: readonly string[];
  /** 測試用：覆寫「Cloudflare 是否已設定」的判斷。 */
  providerConfigured?: boolean;
}): Promise<VideoDeletionRetrySummary> {
  const { db } = input;
  const clock = input.now ?? (() => new Date());
  const startedAt = Date.now();
  const batchLimit = input.batchLimit ?? VIDEO_DELETE_RETRY_BATCH_LIMIT;
  const deadlineMs = input.deadlineMs ?? VIDEO_DELETE_RETRY_DEADLINE_MS;

  const summary: VideoDeletionRetrySummary = {
    scanned: 0,
    attempted: 0,
    deleted: 0,
    failed: 0,
    exhausted: 0,
    skipped: 0,
    errors: 0,
    remaining: false,
  };

  const candidates = await db.video.findMany({
    where: candidateWhere(clock(), input.vendorIds),
    select: { id: true, vendorId: true },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: VIDEO_DELETE_RETRY_SCAN_LIMIT,
  });
  summary.scanned = candidates.length;

  // Cloudflare 沒設定：不搶佔、不消耗次數；有影片在等時才記一次可觀測的跳過。
  const configured = input.providerConfigured ?? (input.deleteFromStream ? true : cloudflareStreamConfigured());
  if (!configured) {
    if (candidates.length > 0) alert("not_configured", ["video-delete-retry-not-configured"]);
    return { ...summary, skippedReason: "not_configured" };
  }
  const errorKinds = new Map<string, number>();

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
      const kind = errorKind(error);
      errorKinds.set(kind, (errorKinds.get(kind) ?? 0) + 1);
    }
  }
  // 整輪只送一則彙總告警（固定 fingerprint），帶錯誤種類與數量（只有類別名稱與計數，不含訊息）。
  if (summary.errors > 0) {
    const status = [...errorKinds].map(([kind, count]) => `${kind}:${count}`).join("+").slice(0, 80);
    alert("retry", ["video-delete-retry-errors"], status);
  }
  return summary;
}
