import { NextResponse } from "next/server";
import { consumeAccountRateLimit } from "@/lib/account-rate-limit";
import type { getDb } from "@/lib/db";
import { captureOperationalError } from "@/lib/monitoring";
import {
  deleteImageObject,
  publishedKeyForUploadKey,
  type R2ImageConfig,
} from "@/lib/r2-images";

/**
 * SEC-07 image upload lifecycle (presign → browser PUT → complete).
 *
 * ImageAsset.status:
 * - pending:   presigned; objectKey is the `uploads/` key the browser may PUT.
 * - verifying: one complete request holds the asset (no second completion).
 * - ready:     verified and copied; objectKey is the server-only `images/` key.
 * - rejected:  R2 held another size or type; the objects were deleted.
 * - expired:   never completed; swept and the objects were deleted.
 *
 * Only `ready` assets can be referenced (resolveReadyImageAsset).
 */
export const IMAGE_ASSET_STATUS = {
  pending: "pending",
  verifying: "verifying",
  ready: "ready",
  rejected: "rejected",
  expired: "expired",
} as const;

/**
 * Completion must come soon after the presign: the signed URL lives 10 min and
 * the browser PUT times out after 10 more. Anything older is refused.
 */
export const IMAGE_UPLOAD_COMPLETE_WINDOW_MS = 30 * 60_000;
/**
 * Unfinished uploads older than this are swept. It stays far past the
 * completion window (tested), so a sweep cannot race a completion.
 */
export const IMAGE_UPLOAD_STALE_AFTER_MS = 2 * 60 * 60_000;
/** Stale uploads swept per presign, so the sweep stays small and bounded. */
export const IMAGE_UPLOAD_SWEEP_LIMIT = 5;

type ImageAssetDb = Pick<ReturnType<typeof getDb>, "imageAsset">;

/**
 * Presign limits per member (one person in one vendor) and per vendor, counted
 * in PostgreSQL so they hold across instances and whatever RATE_LIMIT_PROVIDER
 * says. Returns null when allowed, a 429 with a plain message when over, and
 * a 503 when the counter cannot be read (fail closed).
 */
export async function limitImagePresign(actor: { vendorId: string; memberId: string }) {
  try {
    for (const [scope, subject] of [
      ["image_upload_presign_member", actor.memberId],
      ["image_upload_presign_vendor", actor.vendorId],
    ] as const) {
      const decision = await consumeAccountRateLimit(scope, subject);
      if (!decision.allowed) {
        const minutes = Math.max(1, Math.ceil(decision.retryAfterSeconds / 60));
        return NextResponse.json(
          { error: { code: "IMAGE_UPLOAD_RATE_LIMITED", message: `圖片上傳次數太多，請 ${minutes} 分鐘後再試。` } },
          { status: 429, headers: { "Retry-After": String(decision.retryAfterSeconds) } },
        );
      }
    }
    return null;
  } catch {
    return NextResponse.json(
      { error: { code: "IMAGE_UPLOAD_UNAVAILABLE", message: "暫時無法建立圖片上傳，請稍後再試。" } },
      { status: 503, headers: { "Retry-After": "30" } },
    );
  }
}

/**
 * Both keys an unfinished asset may have written: its upload key and its
 * published copy. A legacy row (an `images/` key presigned before SEC-07) gets
 * none: its object is left in place rather than risk deleting a URL that was
 * used some other way.
 */
export function objectKeysForUnfinishedAsset(objectKey: string) {
  const publishedKey = publishedKeyForUploadKey(objectKey);
  return publishedKey ? [objectKey, publishedKey] : [];
}

/** Best effort: a failed delete is logged and left to the bucket lifecycle rule on `uploads/`. */
export async function deleteImageObjectsQuietly(config: R2ImageConfig, objectKeys: string[], operation: string) {
  for (const objectKey of objectKeys) {
    try {
      await deleteImageObject(config, objectKey);
    } catch (error) {
      captureOperationalError(error, { source: "image_upload", operation }, { level: "warning" });
    }
  }
}

/**
 * Sweeps a few of this vendor's unfinished uploads (pending or a stuck
 * verifying) older than IMAGE_UPLOAD_STALE_AFTER_MS: each row is claimed as
 * expired first, by vendor, id and the same conditions, and only then are its
 * objects deleted. A ready asset is never touched. Runs after a presign
 * response, so it needs no schedule of its own; it never throws.
 */
export async function sweepStaleImageUploads(input: {
  db: ImageAssetDb;
  config: R2ImageConfig;
  vendorId: string;
  now?: Date;
  limit?: number;
}) {
  const cutoff = new Date((input.now ?? new Date()).getTime() - IMAGE_UPLOAD_STALE_AFTER_MS);
  const unfinished = { in: [IMAGE_ASSET_STATUS.pending, IMAGE_ASSET_STATUS.verifying] };
  let swept = 0;
  try {
    const stale = await input.db.imageAsset.findMany({
      where: { vendorId: input.vendorId, status: unfinished, createdAt: { lt: cutoff } },
      select: { id: true, objectKey: true },
      orderBy: { createdAt: "asc" },
      take: input.limit ?? IMAGE_UPLOAD_SWEEP_LIMIT,
    });
    for (const asset of stale) {
      const claimed = await input.db.imageAsset.updateMany({
        where: { id: asset.id, vendorId: input.vendorId, status: unfinished, createdAt: { lt: cutoff } },
        data: { status: IMAGE_ASSET_STATUS.expired },
      });
      if (claimed.count !== 1) continue;
      await deleteImageObjectsQuietly(input.config, objectKeysForUnfinishedAsset(asset.objectKey), "stale_upload_delete");
      swept += 1;
    }
  } catch (error) {
    captureOperationalError(error, { source: "image_upload", operation: "stale_upload_sweep" }, { level: "warning" });
  }
  return swept;
}
