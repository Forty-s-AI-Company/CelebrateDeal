import { randomUUID } from "node:crypto";
import { CopyObjectCommand, DeleteObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

export const IMAGE_UPLOAD_EXPIRES_IN_SECONDS = 10 * 60;
export const MAX_IMAGE_UPLOAD_BYTES = 15 * 1024 * 1024;
export const ALLOWED_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
] as const;

type ImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

export type R2ImageConfig = {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  publicBaseUrl: string;
};

type R2RuntimeEnvironment = {
  CLOUDFLARE_R2_ACCOUNT_ID?: string;
  CLOUDFLARE_R2_ACCESS_KEY_ID?: string;
  CLOUDFLARE_R2_SECRET_ACCESS_KEY?: string;
  CLOUDFLARE_R2_BUCKET?: string;
  CLOUDFLARE_R2_PUBLIC_BASE_URL?: string;
};

export type R2ObjectHead = {
  contentLength: number | undefined;
  contentType: string | undefined;
};

const extensionForMimeType: Record<ImageMimeType, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

function validAccountId(value: string) {
  return /^[a-zA-Z0-9-]{1,128}$/.test(value);
}

function validBucket(value: string) {
  return /^[a-z0-9][a-z0-9.-]{0,61}[a-z0-9]$|^[a-z0-9]$/.test(value);
}

function validPublicBaseUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && !url.username
      && !url.password
      && !url.search
      && !url.hash;
  } catch {
    return false;
  }
}

/** Reads only R2 runtime configuration. Callers must not log this object. */
export function getR2ImageConfig(runtimeEnv: R2RuntimeEnvironment = process.env as R2RuntimeEnvironment): R2ImageConfig | null {
  const accountId = runtimeEnv.CLOUDFLARE_R2_ACCOUNT_ID?.trim();
  const accessKeyId = runtimeEnv.CLOUDFLARE_R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = runtimeEnv.CLOUDFLARE_R2_SECRET_ACCESS_KEY?.trim();
  const bucket = runtimeEnv.CLOUDFLARE_R2_BUCKET?.trim();
  const publicBaseUrl = runtimeEnv.CLOUDFLARE_R2_PUBLIC_BASE_URL?.trim();

  if (
    !accountId || !accessKeyId || !secretAccessKey || !bucket || !publicBaseUrl
    || !validAccountId(accountId) || !validBucket(bucket) || !validPublicBaseUrl(publicBaseUrl)
  ) {
    return null;
  }

  return { accountId, accessKeyId, secretAccessKey, bucket, publicBaseUrl };
}

export function isSupportedImageUpload(mimeType: string, sizeBytes: number): mimeType is ImageMimeType {
  return ALLOWED_IMAGE_MIME_TYPES.includes(mimeType as ImageMimeType)
    && Number.isInteger(sizeBytes)
    && sizeBytes >= 1
    && sizeBytes <= MAX_IMAGE_UPLOAD_BYTES;
}

/**
 * SEC-07: the browser only ever receives a signed PUT for a key under
 * `uploads/`. The image people see lives under `images/` and is written by the
 * server alone (a copy made at completion), so a signed URL that is still
 * valid cannot overwrite a confirmed, referenced image. Both keys share one
 * server-generated UUID and deliberately contain no vendor or client-controlled
 * path segment.
 */
export const IMAGE_UPLOAD_KEY_PREFIX = "uploads/";
export const IMAGE_PUBLISHED_KEY_PREFIX = "images/";

const UPLOAD_KEY_PATTERN = /^uploads\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(jpg|png|webp|gif|avif)$/;

export function createImageObjectKeys(mimeType: ImageMimeType) {
  const name = `${randomUUID()}.${extensionForMimeType[mimeType]}`;
  return {
    uploadKey: `${IMAGE_UPLOAD_KEY_PREFIX}${name}`,
    publishedKey: `${IMAGE_PUBLISHED_KEY_PREFIX}${name}`,
  };
}

/**
 * The published key for a server-generated upload key, or null for anything
 * else (a legacy `images/` key, or a value createImageObjectKeys did not
 * produce). Never maps a key onto itself.
 */
export function publishedKeyForUploadKey(uploadKey: string) {
  const match = UPLOAD_KEY_PATTERN.exec(uploadKey);
  return match ? `${IMAGE_PUBLISHED_KEY_PREFIX}${match[1]}.${match[2]}` : null;
}

export function publicUrlForObject(config: R2ImageConfig, objectKey: string) {
  const baseUrl = config.publicBaseUrl.endsWith("/") ? config.publicBaseUrl : `${config.publicBaseUrl}/`;
  return new URL(objectKey, baseUrl).toString();
}

/**
 * A7-01 review MINOR-3: every server-side R2 call (HEAD, Copy, Delete) gives
 * up instead of hanging until the platform kills the function, so complete
 * always reaches its catch and hands a claimed asset back to pending. The
 * request timeout only throws with throwOnRequestTimeout (otherwise the SDK
 * merely logs a warning). Two attempts at most keep the worst case of one
 * call near 50 s, well inside the platform's 300 s default.
 */
export const R2_CLIENT_TIMEOUTS = {
  connectionTimeout: 5_000,
  requestTimeout: 20_000,
} as const;
export const R2_CLIENT_MAX_ATTEMPTS = 2;

/** S3 client options for R2; `timeouts` is overridable for tests only. */
export function r2ClientConfig(
  config: R2ImageConfig,
  timeouts: { connectionTimeout: number; requestTimeout: number } = R2_CLIENT_TIMEOUTS,
): S3ClientConfig {
  return {
    region: "auto",
    // 瀏覽器直傳的簽章網址不能夾帶空檔的 CRC32 checksum，否則 R2 會拒絕實際檔案。
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    endpoint: `https://${config.accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    maxAttempts: R2_CLIENT_MAX_ATTEMPTS,
    requestHandler: { ...timeouts, throwOnRequestTimeout: true },
  };
}

function createR2Client(config: R2ImageConfig) {
  return new S3Client(r2ClientConfig(config));
}

/**
 * Signs one PUT of exactly `sizeBytes` bytes of `mimeType` to an upload key.
 * Content-Length and Content-Type are both signed headers (the presigner
 * leaves Content-Type unsigned unless asked), so R2 refuses a body of another
 * size or type. The browser sets Content-Length from the File itself and sends
 * the Content-Type the presign response names, so no extra CORS-allowed
 * header is needed. No checksum is signed (#739): the browser cannot send one.
 */
export async function createImagePutPresignedUrl(input: {
  config: R2ImageConfig;
  objectKey: string;
  mimeType: ImageMimeType;
  sizeBytes: number;
}) {
  if (publishedKeyForUploadKey(input.objectKey) === null) {
    throw new Error("Only server-generated upload keys may be presigned.");
  }
  if (!isSupportedImageUpload(input.mimeType, input.sizeBytes)) {
    throw new Error("Unsupported image upload.");
  }
  const command = new PutObjectCommand({
    Bucket: input.config.bucket,
    Key: input.objectKey,
    ContentType: input.mimeType,
    ContentLength: input.sizeBytes,
  });
  const uploadUrl = await getSignedUrl(createR2Client(input.config), command, {
    expiresIn: IMAGE_UPLOAD_EXPIRES_IN_SECONDS,
    signableHeaders: new Set(["content-length", "content-type"]),
  });
  return { uploadUrl, expiresIn: IMAGE_UPLOAD_EXPIRES_IN_SECONDS };
}

export async function headImageObject(config: R2ImageConfig, objectKey: string): Promise<R2ObjectHead> {
  const response = await createR2Client(config).send(new HeadObjectCommand({
    Bucket: config.bucket,
    Key: objectKey,
  }));
  return {
    contentLength: response.ContentLength,
    contentType: response.ContentType,
  };
}

/**
 * Server-side copy from an upload key to its published key; the copy keeps
 * the source's Content-Type. The published key is never presigned, so only
 * this call writes it.
 */
export async function publishImageObject(config: R2ImageConfig, uploadKey: string) {
  const publishedKey = publishedKeyForUploadKey(uploadKey);
  if (!publishedKey) throw new Error("Only server-generated upload keys may be published.");
  await createR2Client(config).send(new CopyObjectCommand({
    Bucket: config.bucket,
    Key: publishedKey,
    CopySource: `${config.bucket}/${uploadKey}`,
    MetadataDirective: "COPY",
  }));
  return publishedKey;
}

/** Deleting a missing key succeeds (S3 and R2 answer 204), so a retry is safe. */
export async function deleteImageObject(config: R2ImageConfig, objectKey: string) {
  await createR2Client(config).send(new DeleteObjectCommand({
    Bucket: config.bucket,
    Key: objectKey,
  }));
}
