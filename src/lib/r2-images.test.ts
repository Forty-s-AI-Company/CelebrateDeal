import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  getSignedUrl: vi.fn(),
  s3Client: vi.fn(),
}));

vi.mock("@aws-sdk/client-s3", () => {
  class Command {
    input: unknown;
    constructor(input: unknown) { this.input = input; }
  }
  return {
    S3Client: class {
      constructor(options: unknown) {
        mocks.s3Client(options);
        return { send: mocks.send };
      }
    },
    PutObjectCommand: class PutObjectCommand extends Command {},
    HeadObjectCommand: class HeadObjectCommand extends Command {},
    CopyObjectCommand: class CopyObjectCommand extends Command {},
    DeleteObjectCommand: class DeleteObjectCommand extends Command {},
  };
});
vi.mock("@aws-sdk/s3-request-presigner", () => ({ getSignedUrl: mocks.getSignedUrl }));

import {
  MAX_IMAGE_UPLOAD_BYTES,
  createImageObjectKeys,
  createImagePutPresignedUrl,
  deleteImageObject,
  getR2ImageConfig,
  headImageObject,
  isSupportedImageUpload,
  publicUrlForObject,
  publishImageObject,
  publishedKeyForUploadKey,
} from "./r2-images";

const runtimeConfig = {
  CLOUDFLARE_R2_ACCOUNT_ID: "account-123",
  CLOUDFLARE_R2_ACCESS_KEY_ID: "fixture-access-key",
  CLOUDFLARE_R2_SECRET_ACCESS_KEY: "fixture-secret-key",
  CLOUDFLARE_R2_BUCKET: "media-assets",
  CLOUDFLARE_R2_PUBLIC_BASE_URL: "https://assets.example.test/media",
};
const uploadKey = "uploads/12345678-1234-1234-1234-123456789abc.png";
const publishedKey = "images/12345678-1234-1234-1234-123456789abc.png";

describe("R2 image uploads", () => {
  it("fails closed for incomplete or unsafe runtime configuration", () => {
    expect(getR2ImageConfig({ ...runtimeConfig, CLOUDFLARE_R2_SECRET_ACCESS_KEY: "" })).toBeNull();
    expect(getR2ImageConfig({ ...runtimeConfig, CLOUDFLARE_R2_PUBLIC_BASE_URL: "javascript:alert(1)" })).toBeNull();
    expect(getR2ImageConfig({ ...runtimeConfig, CLOUDFLARE_R2_PUBLIC_BASE_URL: "http://assets.example.test" })).toBeNull();
  });

  it("accepts only the supported image MIME types and 1..15 MiB sizes", () => {
    expect(isSupportedImageUpload("image/avif", 1)).toBe(true);
    expect(isSupportedImageUpload("image/svg+xml", 100)).toBe(false);
    expect(isSupportedImageUpload("image/png", 0)).toBe(false);
    expect(isSupportedImageUpload("image/png", MAX_IMAGE_UPLOAD_BYTES + 1)).toBe(false);
  });

  it("creates a server-only upload key and a separate published key with the same UUID", () => {
    const keys = createImageObjectKeys("image/jpeg");

    expect(keys.uploadKey).toMatch(/^uploads\/[0-9a-f-]{36}\.jpg$/);
    expect(keys.publishedKey).toBe(keys.uploadKey.replace(/^uploads\//, "images/"));
    expect(keys.uploadKey).not.toContain("vendor");
    expect(keys.uploadKey).not.toContain("..");
    expect(createImageObjectKeys("image/jpeg").uploadKey).not.toBe(keys.uploadKey);
  });

  it("maps only server-generated upload keys to published keys", () => {
    expect(publishedKeyForUploadKey(uploadKey)).toBe(publishedKey);
    expect(publishedKeyForUploadKey(publishedKey)).toBeNull();
    expect(publishedKeyForUploadKey("uploads/../images/12345678-1234-1234-1234-123456789abc.png")).toBeNull();
    expect(publishedKeyForUploadKey("uploads/12345678-1234-1234-1234-123456789abc.svg")).toBeNull();
    expect(publishedKeyForUploadKey(`${uploadKey}/x`)).toBeNull();
  });

  it("signs Content-Length and Content-Type for an upload key and never exposes configuration values", async () => {
    const config = getR2ImageConfig(runtimeConfig)!;
    mocks.getSignedUrl.mockResolvedValue("https://r2.example.test/presigned");

    const result = await createImagePutPresignedUrl({ config, objectKey: uploadKey, mimeType: "image/png", sizeBytes: 1_024 });

    expect(result).toEqual({ uploadUrl: "https://r2.example.test/presigned", expiresIn: 600 });
    const [, command, options] = mocks.getSignedUrl.mock.calls.at(-1)!;
    expect(command).toMatchObject({
      input: { Bucket: "media-assets", Key: uploadKey, ContentType: "image/png", ContentLength: 1_024 },
    });
    expect(options).toEqual({ expiresIn: 600, signableHeaders: new Set(["content-length", "content-type"]) });
    expect(JSON.stringify(result)).not.toContain("fixture-secret-key");
    expect(publicUrlForObject(config, publishedKey)).toBe(`https://assets.example.test/media/${publishedKey}`);
  });

  it("never presigns a published key, a foreign key or an unsupported size", async () => {
    const config = getR2ImageConfig(runtimeConfig)!;
    mocks.getSignedUrl.mockClear();

    await expect(createImagePutPresignedUrl({ config, objectKey: publishedKey, mimeType: "image/png", sizeBytes: 10 })).rejects.toThrow();
    await expect(createImagePutPresignedUrl({ config, objectKey: "uploads/anything.png", mimeType: "image/png", sizeBytes: 10 })).rejects.toThrow();
    await expect(createImagePutPresignedUrl({ config, objectKey: uploadKey, mimeType: "image/png", sizeBytes: MAX_IMAGE_UPLOAD_BYTES + 1 })).rejects.toThrow();
    await expect(createImagePutPresignedUrl({ config, objectKey: uploadKey, mimeType: "image/png", sizeBytes: 0 })).rejects.toThrow();
    expect(mocks.getSignedUrl).not.toHaveBeenCalled();
  });

  it("returns only HEAD metadata needed for exact completion checks", async () => {
    const config = getR2ImageConfig(runtimeConfig)!;
    mocks.send.mockResolvedValue({ ContentLength: 123, ContentType: "image/webp", ETag: "ignored" });

    await expect(headImageObject(config, "images/object.webp")).resolves.toEqual({
      contentLength: 123,
      contentType: "image/webp",
    });
  });

  it("publishes by a server-side copy from the upload key to its published key only", async () => {
    const config = getR2ImageConfig(runtimeConfig)!;
    mocks.send.mockReset().mockResolvedValue({});

    await expect(publishImageObject(config, uploadKey)).resolves.toBe(publishedKey);
    const command = mocks.send.mock.calls.at(-1)?.[0] as { constructor: { name: string }; input: unknown };
    expect(command.constructor.name).toBe("CopyObjectCommand");
    expect(command.input).toEqual({
      Bucket: "media-assets",
      Key: publishedKey,
      CopySource: `media-assets/${uploadKey}`,
      MetadataDirective: "COPY",
    });

    mocks.send.mockClear();
    await expect(publishImageObject(config, publishedKey)).rejects.toThrow();
    await expect(publishImageObject(config, "uploads/../secret.png")).rejects.toThrow();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("deletes one key in the configured bucket", async () => {
    const config = getR2ImageConfig(runtimeConfig)!;
    mocks.send.mockReset().mockResolvedValue({});

    await deleteImageObject(config, uploadKey);
    const command = mocks.send.mock.calls.at(-1)?.[0] as { constructor: { name: string }; input: unknown };
    expect(command.constructor.name).toBe("DeleteObjectCommand");
    expect(command.input).toEqual({ Bucket: "media-assets", Key: uploadKey });
  });

  it("presigns browser uploads without an empty-body checksum", async () => {
    const config = getR2ImageConfig(runtimeConfig)!;
    mocks.s3Client.mockClear();
    mocks.getSignedUrl.mockResolvedValue("https://r2.example.test/presigned");
    await createImagePutPresignedUrl({ config, objectKey: uploadKey, mimeType: "image/png", sizeBytes: 1_024 });

    const options = mocks.s3Client.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(options).toMatchObject({
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
  });

  it("gives every server-side R2 call a connection and request timeout that throws", async () => {
    const config = getR2ImageConfig(runtimeConfig)!;
    mocks.s3Client.mockClear();
    mocks.send.mockReset().mockResolvedValue({ ContentLength: 1, ContentType: "image/png" });

    await headImageObject(config, uploadKey);
    await publishImageObject(config, uploadKey);
    await deleteImageObject(config, uploadKey);

    expect(mocks.s3Client).toHaveBeenCalledTimes(3);
    for (const [options] of mocks.s3Client.mock.calls) {
      expect(options).toMatchObject({
        maxAttempts: 2,
        requestHandler: { connectionTimeout: 5_000, requestTimeout: 20_000, throwOnRequestTimeout: true },
      });
    }
  });
});
