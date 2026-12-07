import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * SEC-07 end to end on PostgreSQL: presign → (browser) PUT → complete, with R2
 * replaced by an in-memory bucket. A PUT on the presigned URL can only write
 * the key that URL was issued for; this test models exactly that.
 */
const bucket = vi.hoisted(() => new Map<string, { bytes: string; size: number; type: string }>());
const mocks = vi.hoisted(() => ({
  actor: { vendorId: "", memberId: "" },
  afterCallbacks: [] as Array<() => unknown>,
  signed: [] as Array<{ objectKey: string; sizeBytes: number; mimeType: string }>,
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (callback: () => unknown) => { mocks.afterCallbacks.push(callback); },
}));
vi.mock("@/lib/merchant-api-security", () => ({
  requireMerchantApiActor: async () => ({ actor: { ...mocks.actor } }),
}));
vi.mock("@/lib/r2-images", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/r2-images")>();
  return {
    ...actual,
    getR2ImageConfig: () => ({ accountId: "a", accessKeyId: "k", secretAccessKey: "s", bucket: "media", publicBaseUrl: "https://assets.example.test" }),
    createImagePutPresignedUrl: async (input: { objectKey: string; sizeBytes: number; mimeType: string }) => {
      mocks.signed.push({ objectKey: input.objectKey, sizeBytes: input.sizeBytes, mimeType: input.mimeType });
      return { uploadUrl: `https://media.example.r2.cloudflarestorage.com/${input.objectKey}?X-Amz-Signature=synthetic`, expiresIn: 600 };
    },
    headImageObject: async (_config: unknown, key: string) => {
      const object = bucket.get(key);
      if (!object) throw Object.assign(new Error("NotFound"), { name: "NotFound" });
      return { contentLength: object.size, contentType: object.type };
    },
    publishImageObject: async (_config: unknown, uploadKey: string) => {
      const publishedKey = actual.publishedKeyForUploadKey(uploadKey);
      const object = bucket.get(uploadKey);
      if (!publishedKey || !object) throw new Error("copy failed");
      bucket.set(publishedKey, { ...object });
      return publishedKey;
    },
    deleteImageObject: async (_config: unknown, key: string) => { bucket.delete(key); },
  };
});

import { getDb } from "@/lib/db";
import { accountRateLimitKeyHash } from "@/lib/account-rate-limit";
import { IMAGE_UPLOAD_STALE_AFTER_MS } from "@/lib/image-upload-lifecycle";
import { POST as complete } from "./complete/route";
import { POST as presign } from "./presign/route";

const db = getDb();
const vendorIds: string[] = [];
const rateLimitKeys: string[] = [];

function jsonRequest(path: string, body: unknown) {
  return new Request(`https://app.example.test${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

/** Signed-URL semantics: only the presigned key, only the signed size and type. */
function browserPut(uploadUrl: string, body: { bytes: string; type: string }) {
  const key = new URL(uploadUrl).pathname.slice(1);
  const grant = mocks.signed.find((entry) => entry.objectKey === key);
  if (!grant || grant.sizeBytes !== body.bytes.length || grant.mimeType !== body.type) return 403;
  bucket.set(key, { bytes: body.bytes, size: body.bytes.length, type: body.type });
  return 200;
}

async function vendorWithMember(label: string) {
  const suffix = `${label}-${randomUUID()}`;
  const vendor = await db.vendor.create({
    data: { name: `Synthetic ${label}`, slug: `a701-${suffix}`, email: `a701-${suffix}@example.test`, passwordHash: "synthetic-only" },
  });
  vendorIds.push(vendor.id);
  const memberId = `member-${suffix}`;
  rateLimitKeys.push(
    accountRateLimitKeyHash("image_upload_presign_member", memberId),
    accountRateLimitKeyHash("image_upload_presign_vendor", vendor.id),
  );
  return { vendorId: vendor.id, memberId };
}

async function startUpload(bytes: string, mimeType = "image/png") {
  const response = await presign(jsonRequest("/api/media/images/presign", { fileName: "banner.png", mimeType, sizeBytes: bytes.length }));
  expect(response.status).toBe(200);
  return await response.json() as { assetId: string; uploadUrl: string; publicUrl: string; headers: Record<string, string> };
}

beforeEach(() => {
  bucket.clear();
  mocks.signed.length = 0;
  mocks.afterCallbacks.length = 0;
});

afterAll(async () => {
  await db.accountRateLimitBucket.deleteMany({ where: { keyHash: { in: rateLimitKeys } } });
  await db.imageAsset.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.vendor.deleteMany({ where: { id: { in: vendorIds } } });
});

describe("image upload lifecycle (PostgreSQL)", () => {
  it("publishes a server-side copy that a replayed PUT on the still-valid URL cannot overwrite", async () => {
    Object.assign(mocks.actor, await vendorWithMember("overwrite"));
    const original = "P".repeat(64);
    const provision = await startUpload(original);

    expect(new URL(provision.uploadUrl).pathname).toMatch(/^\/uploads\//);
    expect(new URL(provision.publicUrl).pathname).toMatch(/^\/images\//);
    expect(browserPut(provision.uploadUrl, { bytes: original, type: provision.headers["content-type"]! })).toBe(200);

    const done = await complete(jsonRequest("/api/media/images/complete", { assetId: provision.assetId }));
    expect(done.status).toBe(200);
    await expect(done.json()).resolves.toMatchObject({ status: "ready", publicUrl: provision.publicUrl });

    const asset = await db.imageAsset.findUniqueOrThrow({ where: { id: provision.assetId } });
    const publishedKey = new URL(provision.publicUrl).pathname.slice(1);
    expect(asset).toMatchObject({ status: "ready", objectKey: publishedKey, vendorId: mocks.actor.vendorId });
    expect(bucket.get(publishedKey)?.bytes).toBe(original);
    // The upload key was removed after publishing.
    expect(bucket.has(new URL(provision.uploadUrl).pathname.slice(1))).toBe(false);

    // Within the URL's 10 minutes, the same PUT with other bytes of the same
    // size and type lands on the upload key only; the published image stays.
    const swapped = "X".repeat(64);
    expect(browserPut(provision.uploadUrl, { bytes: swapped, type: "image/png" })).toBe(200);
    expect(bucket.get(publishedKey)?.bytes).toBe(original);
    // A retried completion is idempotent: same answer, nothing republished.
    const again = await complete(jsonRequest("/api/media/images/complete", { assetId: provision.assetId }));
    expect(again.status).toBe(200);
    await expect(again.json()).resolves.toMatchObject({ status: "ready", publicUrl: provision.publicUrl });
    expect(bucket.get(publishedKey)?.bytes).toBe(original);
    // And the signed URL never names the published key.
    expect(mocks.signed.some((grant) => grant.objectKey === publishedKey)).toBe(false);
  });

  it("refuses a body larger than the declared size at the signed PUT", async () => {
    Object.assign(mocks.actor, await vendorWithMember("size"));
    const provision = await startUpload("p".repeat(10));

    expect(browserPut(provision.uploadUrl, { bytes: "p".repeat(10 * 1024 * 1024), type: "image/png" })).toBe(403);
    expect(browserPut(provision.uploadUrl, { bytes: "p".repeat(10), type: "text/html" })).toBe(403);
  });

  it("never completes, publishes or deletes another vendor's upload", async () => {
    const owner = await vendorWithMember("owner");
    Object.assign(mocks.actor, owner);
    const provision = await startUpload("o".repeat(32));
    browserPut(provision.uploadUrl, { bytes: "o".repeat(32), type: "image/png" });
    const uploadKey = new URL(provision.uploadUrl).pathname.slice(1);

    Object.assign(mocks.actor, await vendorWithMember("intruder"));
    const response = await complete(jsonRequest("/api/media/images/complete", { assetId: provision.assetId }));

    expect(response.status).toBe(404);
    expect(bucket.has(uploadKey)).toBe(true);
    expect(bucket.size).toBe(1);
    await expect(db.imageAsset.findUniqueOrThrow({ where: { id: provision.assetId } })).resolves.toMatchObject({ status: "pending", vendorId: owner.vendorId });
  });

  it("answers 429 with a plain message once a member has used up the presign limit", async () => {
    Object.assign(mocks.actor, await vendorWithMember("limit"));
    for (let attempt = 0; attempt < 30; attempt += 1) await startUpload("l".repeat(8));

    const limited = await presign(jsonRequest("/api/media/images/presign", { fileName: "x.png", mimeType: "image/png", sizeBytes: 8 }));

    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    const body = await limited.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe("IMAGE_UPLOAD_RATE_LIMITED");
    expect(body.error.message).toMatch(/^圖片上傳次數太多，請 \d+ 分鐘後再試。$/);
    expect(await db.imageAsset.count({ where: { vendorId: mocks.actor.vendorId } })).toBe(30);
  });

  it("sweeps the vendor's abandoned uploads after a later presign, and leaves ready images and other vendors alone", async () => {
    const other = await vendorWithMember("other");
    Object.assign(mocks.actor, other);
    const othersAbandoned = await startUpload("q".repeat(16));
    browserPut(othersAbandoned.uploadUrl, { bytes: "q".repeat(16), type: "image/png" });

    Object.assign(mocks.actor, await vendorWithMember("sweep"));
    const ready = await startUpload("r".repeat(16));
    browserPut(ready.uploadUrl, { bytes: "r".repeat(16), type: "image/png" });
    expect((await complete(jsonRequest("/api/media/images/complete", { assetId: ready.assetId }))).status).toBe(200);
    const abandoned = await startUpload("a".repeat(16));
    browserPut(abandoned.uploadUrl, { bytes: "a".repeat(16), type: "image/png" });

    const old = new Date(Date.now() - IMAGE_UPLOAD_STALE_AFTER_MS - 60_000);
    await db.imageAsset.updateMany({ where: { id: { in: [ready.assetId, abandoned.assetId, othersAbandoned.assetId] } }, data: { createdAt: old } });

    mocks.afterCallbacks.length = 0;
    await startUpload("n".repeat(16));
    expect(mocks.afterCallbacks).toHaveLength(1);
    await mocks.afterCallbacks[0]!();

    await expect(db.imageAsset.findUniqueOrThrow({ where: { id: abandoned.assetId } })).resolves.toMatchObject({ status: "expired" });
    expect(bucket.has(new URL(abandoned.uploadUrl).pathname.slice(1))).toBe(false);
    await expect(db.imageAsset.findUniqueOrThrow({ where: { id: ready.assetId } })).resolves.toMatchObject({ status: "ready" });
    expect(bucket.has(new URL(ready.publicUrl).pathname.slice(1))).toBe(true);
    await expect(db.imageAsset.findUniqueOrThrow({ where: { id: othersAbandoned.assetId } })).resolves.toMatchObject({ status: "pending" });
    expect(bucket.has(new URL(othersAbandoned.uploadUrl).pathname.slice(1))).toBe(true);

    // A completion that arrives after the sweep is refused.
    const late = await complete(jsonRequest("/api/media/images/complete", { assetId: abandoned.assetId }));
    expect(late.status).toBe(409);
  });
});
