import { after, NextResponse } from "next/server";
import { z } from "zod";
import { readJsonBody } from "@/lib/api-security";
import { getDb } from "@/lib/db";
import { IMAGE_ASSET_STATUS, limitImagePresign, sweepStaleImageUploads } from "@/lib/image-upload-lifecycle";
import { requireMerchantApiActor } from "@/lib/merchant-api-security";
import {
  ALLOWED_IMAGE_MIME_TYPES,
  createImageObjectKeys,
  createImagePutPresignedUrl,
  getR2ImageConfig,
  isSupportedImageUpload,
  publicUrlForObject,
} from "@/lib/r2-images";

export const runtime = "nodejs";
// The stale-upload sweep runs in after() within this limit (at most 5 rows,
// two R2 deletes each); same literal as the other after() entries.
export const maxDuration = 60;

const requestSchema = z.object({
  fileName: z.string().trim().min(1).max(255).refine((value) => !/[\u0000-\u001f]/.test(value)),
  mimeType: z.enum(ALLOWED_IMAGE_MIME_TYPES),
  sizeBytes: z.number().int().positive(),
}).strict();

export async function POST(request: Request) {
  const authorization = await requireMerchantApiActor(request);
  if (authorization.response) return authorization.response;
  const { vendorId } = authorization.actor;

  // Counted before the body is read, so malformed requests use up the limit too.
  const limited = await limitImagePresign(authorization.actor);
  if (limited) return limited;

  const parsed = requestSchema.safeParse(await readJsonBody(request, 8 * 1024));
  if (!parsed.success || !isSupportedImageUpload(parsed.data.mimeType, parsed.data.sizeBytes)) {
    return error("INVALID_IMAGE_UPLOAD", 400);
  }

  const config = getR2ImageConfig();
  if (!config) return error("MEDIA_STORAGE_UNAVAILABLE", 503);

  // The browser is signed for the upload key only; the public URL names the
  // published key, which only completion writes (server-side copy).
  const { uploadKey, publishedKey } = createImageObjectKeys(parsed.data.mimeType);
  const publicUrl = publicUrlForObject(config, publishedKey);

  try {
    const db = getDb();
    const asset = await db.imageAsset.create({
      data: {
        vendorId,
        objectKey: uploadKey,
        originalFilename: parsed.data.fileName,
        mimeType: parsed.data.mimeType,
        sizeBytes: parsed.data.sizeBytes,
        publicUrl,
        status: IMAGE_ASSET_STATUS.pending,
      },
      select: { id: true },
    });
    const signed = await createImagePutPresignedUrl({
      config,
      objectKey: uploadKey,
      mimeType: parsed.data.mimeType,
      sizeBytes: parsed.data.sizeBytes,
    });
    // This vendor's abandoned uploads are cleaned up here instead of on a schedule.
    after(() => sweepStaleImageUploads({ db, config, vendorId }));

    return NextResponse.json({
      assetId: asset.id,
      uploadUrl: signed.uploadUrl,
      publicUrl,
      method: "PUT",
      // The browser adds Content-Length from the file; both are signed.
      headers: { "content-type": parsed.data.mimeType },
      expiresIn: signed.expiresIn,
    });
  } catch {
    // Database and signer failures remain indistinguishable to the browser.
    return error("IMAGE_UPLOAD_SETUP_FAILED", 502);
  }
}

function error(code: string, status: number) {
  return NextResponse.json({ error: { code } }, { status });
}
