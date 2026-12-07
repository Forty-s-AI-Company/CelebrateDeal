import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readJsonBody: vi.fn(),
  imageAssetCreate: vi.fn(),
  requireMerchantApiActor: vi.fn(),
  consumeAccountRateLimit: vi.fn(),
  getR2ImageConfig: vi.fn(),
  createImageObjectKeys: vi.fn(),
  createImagePutPresignedUrl: vi.fn(),
  publicUrlForObject: vi.fn(),
  sweepStaleImageUploads: vi.fn(),
  after: vi.fn(),
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: mocks.after,
}));
vi.mock("@/lib/api-security", () => ({ readJsonBody: mocks.readJsonBody }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ imageAsset: { create: mocks.imageAssetCreate } }) }));
vi.mock("@/lib/merchant-api-security", () => ({ requireMerchantApiActor: mocks.requireMerchantApiActor }));
vi.mock("@/lib/account-rate-limit", () => ({ consumeAccountRateLimit: mocks.consumeAccountRateLimit }));
vi.mock("@/lib/image-upload-lifecycle", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/image-upload-lifecycle")>()),
  sweepStaleImageUploads: mocks.sweepStaleImageUploads,
}));
vi.mock("@/lib/r2-images", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/r2-images")>()),
  getR2ImageConfig: mocks.getR2ImageConfig,
  createImageObjectKeys: mocks.createImageObjectKeys,
  createImagePutPresignedUrl: mocks.createImagePutPresignedUrl,
  publicUrlForObject: mocks.publicUrlForObject,
}));

import { POST } from "./route";

const validPayload = {
  fileName: "banner.png",
  mimeType: "image/png",
  sizeBytes: 1_024,
};
const keys = {
  uploadKey: "uploads/12345678-1234-1234-1234-123456789abc.png",
  publishedKey: "images/12345678-1234-1234-1234-123456789abc.png",
};
const post = () => POST(new Request("https://app.example.test/api/media/images/presign", { method: "POST" }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireMerchantApiActor.mockResolvedValue({ actor: { vendorId: "session-vendor", memberId: "member-1" } });
  mocks.consumeAccountRateLimit.mockResolvedValue({ allowed: true, count: 1, retryAfterSeconds: 600 });
  mocks.readJsonBody.mockResolvedValue(validPayload);
  mocks.getR2ImageConfig.mockReturnValue({ bucket: "media-assets" });
  mocks.createImageObjectKeys.mockReturnValue(keys);
  mocks.publicUrlForObject.mockImplementation((_config: unknown, key: string) => `https://assets.example.test/${key}`);
  mocks.imageAssetCreate.mockResolvedValue({ id: "asset-1" });
  mocks.createImagePutPresignedUrl.mockResolvedValue({ uploadUrl: "https://r2.example.test/signed", expiresIn: 600 });
});

describe("POST /api/media/images/presign", () => {
  it("does not read a body or count a limit when merchant authorization fails", async () => {
    mocks.requireMerchantApiActor.mockResolvedValue({
      response: NextResponse.json({ error: { code: "UNAUTHORIZED" } }, { status: 401 }),
    });

    const response = await post();

    expect(response.status).toBe(401);
    expect(mocks.consumeAccountRateLimit).not.toHaveBeenCalled();
    expect(mocks.readJsonBody).not.toHaveBeenCalled();
    expect(mocks.imageAssetCreate).not.toHaveBeenCalled();
  });

  it("rejects invalid image bodies without creating an asset", async () => {
    mocks.readJsonBody.mockResolvedValue({ ...validPayload, mimeType: "image/svg+xml" });

    const response = await post();

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: { code: "INVALID_IMAGE_UPLOAD" } });
    expect(mocks.imageAssetCreate).not.toHaveBeenCalled();
  });

  it("rejects a declared size over 15 MB before anything is signed", async () => {
    mocks.readJsonBody.mockResolvedValue({ ...validPayload, sizeBytes: 15 * 1024 * 1024 + 1 });

    const response = await post();

    expect(response.status).toBe(400);
    expect(mocks.imageAssetCreate).not.toHaveBeenCalled();
    expect(mocks.createImagePutPresignedUrl).not.toHaveBeenCalled();
  });

  it("returns 503 without persistence when R2 configuration is unavailable", async () => {
    mocks.getR2ImageConfig.mockReturnValue(null);

    const response = await post();

    expect(response.status).toBe(503);
    expect(mocks.imageAssetCreate).not.toHaveBeenCalled();
  });

  it("counts every attempt per member and per vendor before reading the body", async () => {
    await post();

    expect(mocks.consumeAccountRateLimit.mock.calls).toEqual([
      ["image_upload_presign_member", "member-1"],
      ["image_upload_presign_vendor", "session-vendor"],
    ]);
    expect(mocks.consumeAccountRateLimit.mock.invocationCallOrder[1]).toBeLessThan(mocks.readJsonBody.mock.invocationCallOrder[0]!);
  });

  it.each([
    ["member", 0],
    ["vendor", 1],
  ])("answers 429 with a plain message when the %s limit is used up", async (_label, blockedCall) => {
    mocks.consumeAccountRateLimit.mockImplementation(async () => (
      mocks.consumeAccountRateLimit.mock.calls.length - 1 === blockedCall
        ? { allowed: false, count: 31, retryAfterSeconds: 125 }
        : { allowed: true, count: 1, retryAfterSeconds: 600 }
    ));

    const response = await post();

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("125");
    await expect(response.json()).resolves.toEqual({
      error: { code: "IMAGE_UPLOAD_RATE_LIMITED", message: "圖片上傳次數太多，請 3 分鐘後再試。" },
    });
    expect(mocks.readJsonBody).not.toHaveBeenCalled();
    expect(mocks.imageAssetCreate).not.toHaveBeenCalled();
    expect(mocks.createImagePutPresignedUrl).not.toHaveBeenCalled();
  });

  it("fails closed with 503 when the limit counter cannot be read", async () => {
    mocks.consumeAccountRateLimit.mockRejectedValue(new Error("database down"));

    const response = await post();

    expect(response.status).toBe(503);
    const body = await response.text();
    expect(body).toContain("IMAGE_UPLOAD_UNAVAILABLE");
    expect(body).not.toContain("database down");
    expect(mocks.imageAssetCreate).not.toHaveBeenCalled();
  });

  it("signs the upload key for the declared size while the public URL names the published key", async () => {
    const response = await post();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mocks.imageAssetCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        vendorId: "session-vendor",
        status: "pending",
        objectKey: keys.uploadKey,
        sizeBytes: 1_024,
        mimeType: "image/png",
        publicUrl: `https://assets.example.test/${keys.publishedKey}`,
      }),
    }));
    expect(mocks.createImagePutPresignedUrl).toHaveBeenCalledWith({
      config: { bucket: "media-assets" },
      objectKey: keys.uploadKey,
      mimeType: "image/png",
      sizeBytes: 1_024,
    });
    expect(body).toEqual({
      assetId: "asset-1",
      uploadUrl: "https://r2.example.test/signed",
      publicUrl: `https://assets.example.test/${keys.publishedKey}`,
      method: "PUT",
      headers: { "content-type": "image/png" },
      expiresIn: 600,
    });
    expect(JSON.stringify(body)).not.toContain("secret");
  });

  it("sweeps only the session vendor's stale uploads after the response", async () => {
    await post();

    expect(mocks.after).toHaveBeenCalledTimes(1);
    expect(mocks.sweepStaleImageUploads).not.toHaveBeenCalled();
    await mocks.after.mock.calls[0]![0]();
    expect(mocks.sweepStaleImageUploads).toHaveBeenCalledWith(expect.objectContaining({
      vendorId: "session-vendor",
      config: { bucket: "media-assets" },
    }));
  });

  it("does not expose raw signer failures", async () => {
    mocks.createImagePutPresignedUrl.mockRejectedValue(new Error("signer-secret-response"));

    const response = await post();
    const body = await response.text();

    expect(response.status).toBe(502);
    expect(body).toContain("IMAGE_UPLOAD_SETUP_FAILED");
    expect(body).not.toContain("signer-secret-response");
    expect(mocks.after).not.toHaveBeenCalled();
  });
});
