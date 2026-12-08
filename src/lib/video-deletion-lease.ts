import { Prisma, type PrismaClient } from "@prisma/client";
import { utcTimestamp } from "@/lib/delayed-step-runs";
import { VIDEO_DELETING_STATUS } from "@/lib/video-deletion-status";

/**
 * A9-06：同一支「刪除中」影片同一時間只讓一方（排程或商家手動重試）呼叫 Cloudflare。
 * 租約存在 `VideoDeletionRetry.leaseUntil`，用單一條件式 UPDATE 取得；對方遇到未到期的租約就退讓。
 * 程式在呼叫途中中斷時，租約到期後才會再被取得。
 *
 * 租約只能在影片仍是 `deleting` 時取得（INSERT 與 UPDATE 都帶這個條件）：排程剛好刪完、
 * 重試列被清掉之後，手動不會重新建一列再多送一次 DELETE，也不會留下孤兒紀錄。
 * 釋放租約時只釋放自己取得的那一個（比對 `leaseUntil` 值），租約過期後被別人接手的不會被誤清。
 */
export const VIDEO_DELETE_LEASE_MS = 15 * 60_000;
/** 沒有重試紀錄的影片（商家手動重試）建立紀錄時，排程第一次自動重試排在這之後。 */
export const VIDEO_DELETE_FIRST_AUTO_DELAY_MS = 60 * 60_000;

type LeaseDb = Pick<PrismaClient, "$executeRaw">;

export type VideoDeletionLease =
  | { status: "acquired"; leaseUntil: Date }
  /** 沒取得：對方持有未到期的租約，或影片已不是「刪除中」（例如排程剛好刪完）；呼叫端要重讀狀態。 */
  | { status: "unavailable" };

/** 取得租約（不增加 `attempts`）。 */
export async function acquireVideoDeletionLease(
  db: LeaseDb,
  input: { vendorId: string; videoId: string; now?: Date },
): Promise<VideoDeletionLease> {
  const now = input.now ?? new Date();
  const lease = new Date(now.getTime() + VIDEO_DELETE_LEASE_MS);
  const firstAuto = new Date(now.getTime() + VIDEO_DELETE_FIRST_AUTO_DELAY_MS);
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "VideoDeletionRetry" ("id", "vendorId", "videoId", "nextAttemptAt", "updatedAt")
    SELECT gen_random_uuid()::text, v."vendorId", v."id", ${utcTimestamp(firstAuto)}, ${utcTimestamp(now)}
    FROM "Video" v
    WHERE v."id" = ${input.videoId} AND v."vendorId" = ${input.vendorId} AND v."status" = ${VIDEO_DELETING_STATUS}
    ON CONFLICT ("vendorId", "videoId") DO NOTHING
  `);
  const updated = await db.$executeRaw(Prisma.sql`
    UPDATE "VideoDeletionRetry" r
    SET "leaseUntil" = ${utcTimestamp(lease)}, "updatedAt" = ${utcTimestamp(now)}
    WHERE r."vendorId" = ${input.vendorId} AND r."videoId" = ${input.videoId}
      AND (r."leaseUntil" IS NULL OR r."leaseUntil" <= ${utcTimestamp(now)})
      AND EXISTS (
        SELECT 1 FROM "Video" v
        WHERE v."id" = r."videoId" AND v."vendorId" = r."vendorId" AND v."status" = ${VIDEO_DELETING_STATUS}
      )
  `);
  if (updated === 1) return { status: "acquired", leaseUntil: lease };
  return { status: "unavailable" };
}

/** 只釋放自己取得的租約。 */
export async function releaseVideoDeletionLease(
  db: Pick<PrismaClient, "videoDeletionRetry">,
  input: { vendorId: string; videoId: string; leaseUntil: Date },
) {
  await db.videoDeletionRetry.updateMany({
    where: { vendorId: input.vendorId, videoId: input.videoId, leaseUntil: input.leaseUntil },
    data: { leaseUntil: null },
  });
}
