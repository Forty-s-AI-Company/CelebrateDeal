import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readJsonBody: vi.fn(),
  imageAssetFindFirst: vi.fn(),
  imageAssetUpdateMany: vi.fn(),
  requireMerchantApiActor: vi.fn(),
  getR2ImageConfig: vi.fn(),
  headImageObject: vi.fn(),
  publishImageObject: vi.fn(),
  deleteImageObject: vi.fn(),
}));

vi.mock("@/lib/api-security", () => ({ readJsonBody: mocks.readJsonBody }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ imageAsset: {
  findFirst: mocks.imageAssetFindFirst,
  updateMany: mocks.imageAssetUpdateMany,
} }) }));
vi.mock("@/lib/merchant-api-security", () => ({ requireMerchantApiActor: mocks.requireMerchantApiActor }));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: vi.fn() }));
vi.mock("@/lib/r2-images", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/r2-images")>()),
  getR2ImageConfig: mocks.getR2ImageConfig,
  headImageObject: mocks.headImageObject,
  publishImageObject: mocks.publishImageObject,
  deleteImageObject: mocks.deleteImageObject,
}));

import { POST } from "./route";

const uploadKey = "uploads/12345678-1234-1234-1234-123456789abc.png";
const publishedKey = "images/12345678-1234-1234-1234-123456789abc.png";
const config = { bucket: "media-assets" };
const post = () => POST(new Request("https://app.example.test/api/media/images/complete", { method: "POST" }));
const updates = () => mocks.imageAssetUpdateMany.mock.calls.map(([args]) => args as { where: Record<string, unknown>; data: Record<string, unknown> });
const pendingAsset = () => ({
  id: "asset-1",
  objectKey: uploadKey,
  mimeType: "image/png",
  sizeBytes: 1_024,
  status: "pending",
  publicUrl: `https://assets.example.test/${publishedKey}`,
  createdAt: new Date(),
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireMerchantApiActor.mockResolvedValue({ actor: { vendorId: "session-vendor", memberId: "member-1" } });
  mocks.readJsonBody.mockResolvedValue({ assetId: "asset-1" });
  mocks.imageAssetFindFirst.mockResolvedValue(pendingAsset());
  mocks.getR2ImageConfig.mockReturnValue(config);
  mocks.headImageObject.mockResolvedValue({ contentLength: 1_024, contentType: "image/png" });
  mocks.publishImageObject.mockResolvedValue(publishedKey);
  mocks.deleteImageObject.mockResolvedValue(undefined);
  mocks.imageAssetUpdateMany.mockResolvedValue({ count: 1 });
});

describe("POST /api/media/images/complete", () => {
  it("does not read a body before merchant authorization", async () => {
    mocks.requireMerchantApiActor.mockResolvedValue({
      response: NextResponse.json({ error: { code: "FORBIDDEN" } }, { status: 403 }),
    });

    const response = await post();

    expect(response.status).toBe(403);
    expect(mocks.readJsonBody).not.toHaveBeenCalled();
  });

  it("fails closed for an asset outside the session tenant and touches no object", async () => {
    mocks.imageAssetFindFirst.mockResolvedValue(null);

    const response = await post();

    expect(response.status).toBe(404);
    expect(mocks.imageAssetFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "asset-1", vendorId: "session-vendor" },
    }));
    expect(mocks.headImageObject).not.toHaveBeenCalled();
    expect(mocks.publishImageObject).not.toHaveBeenCalled();
    expect(mocks.deleteImageObject).not.toHaveBeenCalled();
    expect(mocks.imageAssetUpdateMany).not.toHaveBeenCalled();
  });

  it("answers a retried completion of the vendor's ready asset with the same result and never reprocesses it", async () => {
    mocks.imageAssetFindFirst.mockResolvedValue({ ...pendingAsset(), status: "ready", objectKey: publishedKey });

    const response = await post();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      assetId: "asset-1",
      status: "ready",
      publicUrl: `https://assets.example.test/${publishedKey}`,
    });
    expect(mocks.imageAssetFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "asset-1", vendorId: "session-vendor" },
    }));
    expect(mocks.getR2ImageConfig).not.toHaveBeenCalled();
    expect(mocks.headImageObject).not.toHaveBeenCalled();
    expect(mocks.publishImageObject).not.toHaveBeenCalled();
    expect(mocks.deleteImageObject).not.toHaveBeenCalled();
    expect(mocks.imageAssetUpdateMany).not.toHaveBeenCalled();
  });

  it.each(["verifying", "rejected", "expired"])("refuses a %s asset without touching R2", async (status) => {
    mocks.imageAssetFindFirst.mockResolvedValue({ ...pendingAsset(), status });

    const response = await post();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: { code: "IMAGE_ASSET_NOT_PENDING" } });
    expect(mocks.headImageObject).not.toHaveBeenCalled();
    expect(mocks.imageAssetUpdateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["a legacy images/ key", { objectKey: publishedKey }],
    ["a completion after the window", { createdAt: new Date(Date.now() - 31 * 60_000) }],
  ])("refuses %s as expired without touching R2", async (_label, override) => {
    mocks.imageAssetFindFirst.mockResolvedValue({ ...pendingAsset(), ...override });

    const response = await post();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: { code: "IMAGE_UPLOAD_EXPIRED" } });
    expect(mocks.headImageObject).not.toHaveBeenCalled();
    expect(mocks.imageAssetUpdateMany).not.toHaveBeenCalled();
  });

  it("lets only one concurrent completion claim the asset", async () => {
    mocks.imageAssetUpdateMany.mockResolvedValueOnce({ count: 0 });

    const response = await post();

    expect(response.status).toBe(409);
    expect(updates()[0]).toEqual({
      where: { id: "asset-1", vendorId: "session-vendor", status: "pending" },
      data: { status: "verifying" },
    });
    expect(mocks.headImageObject).not.toHaveBeenCalled();
  });

  it("rejects and deletes an upload whose size or type differs", async () => {
    mocks.headImageObject.mockResolvedValue({ contentLength: 200 * 1024 * 1024, contentType: "image/png" });

    const response = await post();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: { code: "IMAGE_OBJECT_MISMATCH" } });
    expect(mocks.publishImageObject).not.toHaveBeenCalled();
    expect(updates().at(-1)).toEqual({
      where: { id: "asset-1", vendorId: "session-vendor", status: "verifying" },
      data: { status: "rejected" },
    });
    expect(mocks.deleteImageObject).toHaveBeenCalledWith(config, uploadKey);
    expect(updates().some((update) => update.data.status === "ready")).toBe(false);
  });

  it("rejects and deletes both keys when the published copy does not match", async () => {
    mocks.headImageObject
      .mockResolvedValueOnce({ contentLength: 1_024, contentType: "image/png" })
      .mockResolvedValueOnce({ contentLength: 1_024, contentType: "text/html" });

    const response = await post();

    expect(response.status).toBe(409);
    expect(mocks.deleteImageObject.mock.calls).toEqual([[config, uploadKey], [config, publishedKey]]);
    expect(updates().at(-1)?.data).toEqual({ status: "rejected" });
  });

  it("publishes a server-side copy, verifies it, marks it ready and deletes the upload key", async () => {
    const response = await post();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      assetId: "asset-1",
      status: "ready",
      publicUrl: `https://assets.example.test/${publishedKey}`,
    });
    expect(mocks.headImageObject.mock.calls).toEqual([[config, uploadKey], [config, publishedKey]]);
    expect(mocks.publishImageObject).toHaveBeenCalledWith(config, uploadKey);
    expect(updates()).toEqual([
      { where: { id: "asset-1", vendorId: "session-vendor", status: "pending" }, data: { status: "verifying" } },
      { where: { id: "asset-1", vendorId: "session-vendor", status: "verifying" }, data: { status: "ready", objectKey: publishedKey } },
    ]);
    // The upload key is removed only after the asset is ready; the published key is never deleted.
    expect(mocks.deleteImageObject.mock.calls).toEqual([[config, uploadKey]]);
    expect(mocks.deleteImageObject.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.imageAssetUpdateMany.mock.invocationCallOrder[1]!);
  });

  it("still succeeds when deleting the upload key fails (left to the bucket lifecycle rule)", async () => {
    mocks.deleteImageObject.mockRejectedValue(new Error("r2 down"));

    const response = await post();

    expect(response.status).toBe(200);
  });

  it("does not delete the published copy when a sweep took the asset meanwhile", async () => {
    mocks.imageAssetUpdateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });

    const response = await post();

    expect(response.status).toBe(409);
    expect(mocks.deleteImageObject).not.toHaveBeenCalled();
  });

  it("hands the asset back to pending and hides raw R2 failures", async () => {
    mocks.headImageObject.mockRejectedValue(new Error("provider-secret-response"));

    const response = await post();
    const body = await response.text();

    expect(response.status).toBe(502);
    expect(body).toContain("IMAGE_VERIFICATION_FAILED");
    expect(body).not.toContain("provider-secret-response");
    expect(updates().at(-1)).toEqual({
      where: { id: "asset-1", vendorId: "session-vendor", status: "verifying" },
      data: { status: "pending" },
    });
  });

  it.each([
    ["the upload HEAD", () => mocks.headImageObject.mockRejectedValueOnce(Object.assign(new Error("socket hang"), { name: "TimeoutError" }))],
    ["the copy", () => mocks.publishImageObject.mockRejectedValueOnce(Object.assign(new Error("socket hang"), { name: "TimeoutError" }))],
    ["the published HEAD", () => mocks.headImageObject
      .mockResolvedValueOnce({ contentLength: 1_024, contentType: "image/png" })
      .mockRejectedValueOnce(Object.assign(new Error("socket hang"), { name: "TimeoutError" }))],
  ])("hands the asset back to pending when %s times out", async (_step, arrange) => {
    arrange();

    const response = await post();

    expect(response.status).toBe(502);
    expect(updates().some((update) => update.data.status === "ready")).toBe(false);
    expect(updates().at(-1)).toEqual({
      where: { id: "asset-1", vendorId: "session-vendor", status: "verifying" },
      data: { status: "pending" },
    });
  });

  it("does not expose raw database failures", async () => {
    mocks.imageAssetFindFirst.mockRejectedValue(new Error("database-secret-response"));

    const response = await post();
    const body = await response.text();

    expect(response.status).toBe(502);
    expect(body).toContain("IMAGE_VERIFICATION_FAILED");
    expect(body).not.toContain("database-secret-response");
    expect(mocks.imageAssetUpdateMany).not.toHaveBeenCalled();
  });
});
