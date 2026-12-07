import { NextResponse } from "next/server";
import { z } from "zod";
import { readJsonBody } from "@/lib/api-security";
import { getDb } from "@/lib/db";
import {
  IMAGE_ASSET_STATUS,
  IMAGE_UPLOAD_COMPLETE_WINDOW_MS,
  deleteImageObjectsQuietly,
} from "@/lib/image-upload-lifecycle";
import { requireMerchantApiActor } from "@/lib/merchant-api-security";
import {
  getR2ImageConfig,
  headImageObject,
  publishImageObject,
  publishedKeyForUploadKey,
  type R2ImageConfig,
  type R2ObjectHead,
} from "@/lib/r2-images";

export const runtime = "nodejs";

const requestSchema = z.object({
  assetId: z.string().trim().min(1).max(100),
}).strict();

type Asset = { id: string; objectKey: string; mimeType: string; sizeBytes: number };

function matchesAsset(head: R2ObjectHead, asset: Asset) {
  return head.contentLength === asset.sizeBytes && head.contentType === asset.mimeType;
}

/**
 * Verifies the browser's upload, copies it to its server-only published key
 * and marks the asset ready. Every database write is bound to the session
 * vendor and the asset's current status; every object key comes from the
 * stored row, never from the request.
 */
export async function POST(request: Request) {
  const authorization = await requireMerchantApiActor(request);
  if (authorization.response) return authorization.response;
  const { vendorId } = authorization.actor;

  const parsed = requestSchema.safeParse(await readJsonBody(request, 4 * 1024));
  if (!parsed.success) return error("INVALID_COMPLETE_REQUEST", 400);

  const db = getDb();
  let claimed: Asset | null = null;
  try {
    const asset = await db.imageAsset.findFirst({
      where: { id: parsed.data.assetId, vendorId },
      select: { id: true, objectKey: true, mimeType: true, sizeBytes: true, status: true, publicUrl: true, createdAt: true },
    });
    // Missing and foreign assets deliberately share the same response.
    if (!asset) return error("IMAGE_ASSET_NOT_FOUND", 404);
    // Idempotent: a retried completion (for example after the first response
    // was lost) gets the same answer and touches no object.
    if (asset.status === IMAGE_ASSET_STATUS.ready) return readyResponse(asset);
    if (asset.status !== IMAGE_ASSET_STATUS.pending) return error("IMAGE_ASSET_NOT_PENDING", 409);

    // A legacy `images/` key (presigned before SEC-07) or a late completion is
    // refused; the browser starts a new upload.
    const publishedKey = publishedKeyForUploadKey(asset.objectKey);
    if (!publishedKey || asset.createdAt.getTime() < Date.now() - IMAGE_UPLOAD_COMPLETE_WINDOW_MS) {
      return error("IMAGE_UPLOAD_EXPIRED", 409);
    }

    const config = getR2ImageConfig();
    if (!config) return error("MEDIA_STORAGE_UNAVAILABLE", 503);

    // One completion per asset: a concurrent request finds it no longer pending.
    const claim = await db.imageAsset.updateMany({
      where: { id: asset.id, vendorId, status: IMAGE_ASSET_STATUS.pending },
      data: { status: IMAGE_ASSET_STATUS.verifying },
    });
    if (claim.count !== 1) return error("IMAGE_ASSET_NOT_PENDING", 409);
    claimed = asset;

    if (!matchesAsset(await headImageObject(config, asset.objectKey), asset)) {
      await reject(config, vendorId, asset, [asset.objectKey]);
      claimed = null;
      return error("IMAGE_OBJECT_MISMATCH", 409);
    }

    await publishImageObject(config, asset.objectKey);
    // The published copy is checked again: it is what the public URL serves.
    if (!matchesAsset(await headImageObject(config, publishedKey), asset)) {
      await reject(config, vendorId, asset, [asset.objectKey, publishedKey]);
      claimed = null;
      return error("IMAGE_OBJECT_MISMATCH", 409);
    }

    const ready = await db.imageAsset.updateMany({
      where: { id: asset.id, vendorId, status: IMAGE_ASSET_STATUS.verifying },
      data: { status: IMAGE_ASSET_STATUS.ready, objectKey: publishedKey },
    });
    claimed = null;
    // Only a stale-upload sweep can take a claimed asset; it deletes the objects itself.
    if (ready.count !== 1) return error("IMAGE_ASSET_NOT_PENDING", 409);

    // The upload key is no longer needed. A PUT replayed on its still-valid
    // URL lands here, never on the published image; the bucket lifecycle rule
    // on `uploads/` removes whatever a failed delete or a replay leaves.
    await deleteImageObjectsQuietly(config, [asset.objectKey], "upload_key_delete");

    return readyResponse(asset);
  } catch {
    if (claimed) {
      // Hand the asset back so the same upload can be completed again; the
      // sweep removes it if nobody does.
      await db.imageAsset.updateMany({
        where: { id: claimed.id, vendorId, status: IMAGE_ASSET_STATUS.verifying },
        data: { status: IMAGE_ASSET_STATUS.pending },
      }).catch(() => undefined);
    }
    return error("IMAGE_VERIFICATION_FAILED", 502);
  }
}

async function reject(config: R2ImageConfig, vendorId: string, asset: Asset, objectKeys: string[]) {
  const rejected = await getDb().imageAsset.updateMany({
    where: { id: asset.id, vendorId, status: IMAGE_ASSET_STATUS.verifying },
    data: { status: IMAGE_ASSET_STATUS.rejected },
  });
  if (rejected.count === 1) await deleteImageObjectsQuietly(config, objectKeys, "rejected_upload_delete");
}

function readyResponse(asset: { id: string; publicUrl: string }) {
  return NextResponse.json({ assetId: asset.id, status: IMAGE_ASSET_STATUS.ready, publicUrl: asset.publicUrl });
}

function error(code: string, status: number) {
  return NextResponse.json({ error: { code } }, { status });
}
