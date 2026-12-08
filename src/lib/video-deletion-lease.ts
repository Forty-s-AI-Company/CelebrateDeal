import { Prisma, type PrismaClient } from "@prisma/client";
import { utcTimestamp } from "@/lib/delayed-step-runs";

/**
 * A9-06：同一支「刪除中」影片同一時間只讓一方（排程或商家手動重試）呼叫 Cloudflare。
 * 租約存在 `VideoDeletionRetry.leaseUntil`，用單一條件式 UPDATE 取得；對方遇到未到期的租約就退讓。
 * 程式在呼叫途中中斷時，租約到期後才會再被取得。
 */
export const VIDEO_DELETE_LEASE_MS = 15 * 60_000;
/** 沒有重試紀錄的影片（商家手動重試）建立紀錄時，排程第一次自動重試排在這之後。 */
export const VIDEO_DELETE_FIRST_AUTO_DELAY_MS = 60 * 60_000;

type LeaseDb = Pick<PrismaClient, "videoDeletionRetry" | "$executeRaw">;

/** 取得租約（不增加 `attempts`）；已有人持有未到期的租約回 false。 */
export async function acquireVideoDeletionLease(
  db: LeaseDb,
  input: { vendorId: string; videoId: string; now?: Date },
) {
  const now = input.now ?? new Date();
  await db.videoDeletionRetry.createMany({
    data: [{ vendorId: input.vendorId, videoId: input.videoId, nextAttemptAt: new Date(now.getTime() + VIDEO_DELETE_FIRST_AUTO_DELAY_MS) }],
    skipDuplicates: true,
  });
  const lease = new Date(now.getTime() + VIDEO_DELETE_LEASE_MS);
  const updated = await db.$executeRaw(Prisma.sql`
    UPDATE "VideoDeletionRetry"
    SET "leaseUntil" = ${utcTimestamp(lease)}, "updatedAt" = ${utcTimestamp(now)}
    WHERE "vendorId" = ${input.vendorId} AND "videoId" = ${input.videoId}
      AND ("leaseUntil" IS NULL OR "leaseUntil" <= ${utcTimestamp(now)})
  `);
  return updated === 1;
}

export async function releaseVideoDeletionLease(db: Pick<PrismaClient, "videoDeletionRetry">, input: { vendorId: string; videoId: string }) {
  await db.videoDeletionRetry.updateMany({
    where: { vendorId: input.vendorId, videoId: input.videoId },
    data: { leaseUntil: null },
  });
}
