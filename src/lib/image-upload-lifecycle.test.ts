import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  deleteImageObject: vi.fn(),
  captureOperationalError: vi.fn(),
  consumeAccountRateLimit: vi.fn(),
}));

vi.mock("@/lib/r2-images", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/r2-images")>()),
  deleteImageObject: mocks.deleteImageObject,
}));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.captureOperationalError }));
vi.mock("@/lib/account-rate-limit", () => ({ consumeAccountRateLimit: mocks.consumeAccountRateLimit }));

import {
  IMAGE_UPLOAD_COMPLETE_WINDOW_MS,
  IMAGE_UPLOAD_STALE_AFTER_MS,
  limitImagePresign,
  objectKeysForUnfinishedAsset,
  sweepStaleImageUploads,
} from "./image-upload-lifecycle";
import { IMAGE_UPLOAD_EXPIRES_IN_SECONDS, type R2ImageConfig } from "./r2-images";

const config = { bucket: "media-assets" } as R2ImageConfig;
const uploadKey = "uploads/12345678-1234-1234-1234-123456789abc.png";
const publishedKey = "images/12345678-1234-1234-1234-123456789abc.png";
const now = new Date("2026-12-08T03:00:00.000Z");

function fakeDb(stale: Array<{ id: string; objectKey: string }>, claimCounts: number[] = []) {
  return {
    imageAsset: {
      findMany: vi.fn().mockResolvedValue(stale),
      updateMany: vi.fn().mockImplementation(async () => ({ count: claimCounts.length ? claimCounts.shift() : 1 })),
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.deleteImageObject.mockResolvedValue(undefined);
});

describe("image upload lifecycle", () => {
  it("keeps the sweep window far past every possible completion", () => {
    expect(IMAGE_UPLOAD_COMPLETE_WINDOW_MS).toBeGreaterThan(2 * IMAGE_UPLOAD_EXPIRES_IN_SECONDS * 1000);
    expect(IMAGE_UPLOAD_STALE_AFTER_MS).toBeGreaterThanOrEqual(2 * IMAGE_UPLOAD_COMPLETE_WINDOW_MS);
  });

  it("names both keys an unfinished upload may have written, and none for a legacy images/ row", () => {
    expect(objectKeysForUnfinishedAsset(uploadKey)).toEqual([uploadKey, publishedKey]);
    expect(objectKeysForUnfinishedAsset(publishedKey)).toEqual([]);
  });

  it("expires a stale legacy row without deleting its object", async () => {
    const db = fakeDb([{ id: "legacy", objectKey: publishedKey }]);

    await expect(sweepStaleImageUploads({ db: db as never, config, vendorId: "vendor-1", now })).resolves.toBe(1);
    expect(db.imageAsset.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "expired" } }));
    expect(mocks.deleteImageObject).not.toHaveBeenCalled();
  });

  it("sweeps only the given vendor's stale unfinished uploads, claiming each before deleting it", async () => {
    const db = fakeDb([{ id: "asset-1", objectKey: uploadKey }]);

    await expect(sweepStaleImageUploads({ db: db as never, config, vendorId: "vendor-1", now })).resolves.toBe(1);

    const cutoff = new Date(now.getTime() - IMAGE_UPLOAD_STALE_AFTER_MS);
    const unfinished = { in: ["pending", "verifying"] };
    expect(db.imageAsset.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { vendorId: "vendor-1", status: unfinished, createdAt: { lt: cutoff } },
      take: 5,
    }));
    expect(db.imageAsset.updateMany).toHaveBeenCalledWith({
      where: { id: "asset-1", vendorId: "vendor-1", status: unfinished, createdAt: { lt: cutoff } },
      data: { status: "expired" },
    });
    expect(mocks.deleteImageObject.mock.calls).toEqual([[config, uploadKey], [config, publishedKey]]);
    expect(mocks.deleteImageObject.mock.invocationCallOrder[0]).toBeGreaterThan(db.imageAsset.updateMany.mock.invocationCallOrder[0]!);
  });

  it("deletes nothing for a row it could not claim (completed or swept meanwhile)", async () => {
    const db = fakeDb([{ id: "asset-1", objectKey: uploadKey }], [0]);

    await expect(sweepStaleImageUploads({ db: db as never, config, vendorId: "vendor-1", now })).resolves.toBe(0);
    expect(mocks.deleteImageObject).not.toHaveBeenCalled();
  });

  it("never throws: R2 and database failures are logged", async () => {
    mocks.deleteImageObject.mockRejectedValue(new Error("r2 down"));
    const db = fakeDb([{ id: "asset-1", objectKey: uploadKey }]);
    await expect(sweepStaleImageUploads({ db: db as never, config, vendorId: "vendor-1", now })).resolves.toBe(1);

    const broken = { imageAsset: { findMany: vi.fn().mockRejectedValue(new Error("db down")), updateMany: vi.fn() } };
    await expect(sweepStaleImageUploads({ db: broken as never, config, vendorId: "vendor-1", now })).resolves.toBe(0);
    expect(mocks.captureOperationalError).toHaveBeenCalled();
  });

  it("allows a presign only while both the member and the vendor are within their limits", async () => {
    mocks.consumeAccountRateLimit.mockResolvedValue({ allowed: true, count: 1, retryAfterSeconds: 600 });
    await expect(limitImagePresign({ vendorId: "vendor-1", memberId: "member-1" })).resolves.toBeNull();

    mocks.consumeAccountRateLimit
      .mockResolvedValueOnce({ allowed: true, count: 1, retryAfterSeconds: 600 })
      .mockResolvedValueOnce({ allowed: false, count: 121, retryAfterSeconds: 30 });
    const limited = await limitImagePresign({ vendorId: "vendor-1", memberId: "member-1" });
    expect(limited?.status).toBe(429);
    await expect(limited?.json()).resolves.toEqual({
      error: { code: "IMAGE_UPLOAD_RATE_LIMITED", message: "圖片上傳次數太多，請 1 分鐘後再試。" },
    });
  });
});
