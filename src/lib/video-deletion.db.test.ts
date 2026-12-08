import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudflareStreamError } from "@/lib/cloudflare-stream";
import { liveReadyVideoWhere } from "./live-video-readiness";
import { liveWaitingVideoWhere } from "./live-waiting-video";
import { permanentlyDeleteVideo } from "./video-deletion";

// A8-09：真實 PostgreSQL；Cloudflare 以 mock 取代，不會呼叫任何真的 API。
const db = new PrismaClient();
const vendors: string[] = [];
const deleteFromStream = vi.fn();

async function tenant() {
  const id = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `Tenant ${id.slice(0, 6)}`, slug: id, email: `${id}@example.test` } });
  vendors.push(vendor.id);
  return vendor.id;
}

async function video(vendorId: string, data: Partial<{ status: string; title: string; sourceType: string; cloudflareStreamUid: string | null }> = {}) {
  const key = randomUUID();
  return db.video.create({
    data: {
      vendorId,
      title: data.title ?? `影片 ${key.slice(0, 6)}`,
      sourceType: data.sourceType ?? "cloudflare_stream",
      status: data.status ?? "archived",
      videoUrl: `https://videodelivery.net/${key}/manifest/video.m3u8`,
      cloudflareStreamUid: data.cloudflareStreamUid === undefined ? `uid-${key}` : data.cloudflareStreamUid,
      cloudflareReadyToStream: true,
      durationSec: 60,
    },
  });
}

function run(vendorId: string, target: { id: string; title: string }, confirmTitle = target.title) {
  return permanentlyDeleteVideo({ db, vendorId, videoId: target.id, confirmTitle, deleteFromStream });
}

let vendorA = "";
let vendorB = "";
beforeEach(async () => {
  deleteFromStream.mockReset().mockResolvedValue("deleted");
  vendorA = await tenant();
  vendorB = await tenant();
});
afterEach(async () => { await db.vendor.deleteMany({ where: { id: { in: vendors.splice(0) } } }); });
afterAll(async () => db.$disconnect());

describe("permanentlyDeleteVideo", () => {
  it("deletes the Stream asset and keeps a deleted row for audit", async () => {
    const target = await video(vendorA);
    await expect(run(vendorA, target)).resolves.toEqual({ ok: true, alreadyDeleted: false, provider: "deleted" });

    expect(deleteFromStream).toHaveBeenCalledTimes(1);
    expect(deleteFromStream).toHaveBeenCalledWith(target.cloudflareStreamUid);
    const row = await db.video.findUniqueOrThrow({ where: { id: target.id } });
    expect(row).toMatchObject({ status: "deleted", cloudflareReadyToStream: false, cloudflareStreamUid: target.cloudflareStreamUid });
  });

  it("treats a Stream 404 as already deleted", async () => {
    const target = await video(vendorA);
    deleteFromStream.mockResolvedValue("not_found");
    await expect(run(vendorA, target)).resolves.toEqual({ ok: true, alreadyDeleted: false, provider: "not_found" });
    expect((await db.video.findUniqueOrThrow({ where: { id: target.id } })).status).toBe("deleted");
  });

  it("does not call Stream for a video that has no Stream asset", async () => {
    const target = await video(vendorA, { sourceType: "url", cloudflareStreamUid: null });
    await expect(run(vendorA, target)).resolves.toEqual({ ok: true, alreadyDeleted: false, provider: "skipped" });
    expect(deleteFromStream).not.toHaveBeenCalled();
    expect((await db.video.findUniqueOrThrow({ where: { id: target.id } })).status).toBe("deleted");
  });

  it("stays in deleting after an API failure and succeeds on retry", async () => {
    const target = await video(vendorA);
    deleteFromStream.mockRejectedValueOnce(new CloudflareStreamError("provider_rejected", 500));
    await expect(run(vendorA, target)).resolves.toEqual({ ok: false, reason: "provider_failed", providerCode: "provider_rejected", providerStatus: 500 });
    expect((await db.video.findUniqueOrThrow({ where: { id: target.id } })).status).toBe("deleting");

    deleteFromStream.mockRejectedValueOnce(new CloudflareStreamError("network"));
    await expect(run(vendorA, target)).resolves.toMatchObject({ ok: false, reason: "provider_failed", providerCode: "network" });
    expect((await db.video.findUniqueOrThrow({ where: { id: target.id } })).status).toBe("deleting");

    await expect(run(vendorA, target)).resolves.toEqual({ ok: true, alreadyDeleted: false, provider: "deleted" });
    expect((await db.video.findUniqueOrThrow({ where: { id: target.id } })).status).toBe("deleted");
    expect(deleteFromStream).toHaveBeenCalledTimes(3);
  });

  it("is idempotent once deleted", async () => {
    const target = await video(vendorA, { status: "deleted" });
    await expect(run(vendorA, target)).resolves.toEqual({ ok: true, alreadyDeleted: true, provider: "skipped" });
    expect(deleteFromStream).not.toHaveBeenCalled();
  });

  it("refuses another tenant's video without touching Stream or the row", async () => {
    const foreign = await video(vendorB);
    await expect(run(vendorA, foreign)).resolves.toEqual({ ok: false, reason: "not_found" });
    expect(deleteFromStream).not.toHaveBeenCalled();
    expect((await db.video.findUniqueOrThrow({ where: { id: foreign.id } })).status).toBe("archived");
  });

  it("refuses a video that is not archived", async () => {
    const ready = await video(vendorA, { status: "ready" });
    await expect(run(vendorA, ready)).resolves.toEqual({ ok: false, reason: "not_archived" });
    expect(deleteFromStream).not.toHaveBeenCalled();
    expect((await db.video.findUniqueOrThrow({ where: { id: ready.id } })).status).toBe("ready");
  });

  it("refuses a wrong confirmation title", async () => {
    const target = await video(vendorA, { title: "年度大會" });
    await expect(run(vendorA, target, "年度大會 ")).resolves.toMatchObject({ ok: true });
    const other = await video(vendorA, { title: "年度大會" });
    await expect(run(vendorA, other, "別的名稱")).resolves.toEqual({ ok: false, reason: "title_mismatch" });
    await expect(run(vendorA, other, "")).resolves.toEqual({ ok: false, reason: "title_mismatch" });
    expect((await db.video.findUniqueOrThrow({ where: { id: other.id } })).status).toBe("archived");
  });

  it("refuses and names every live, waiting-room live and registration form that references the video", async () => {
    const target = await video(vendorA);
    const at = new Date("2099-01-01T00:00:00.000Z");
    await db.live.create({ data: { vendorId: vendorA, title: "正片直播", slug: randomUUID(), scheduledAt: at, videoId: target.id } });
    await db.live.create({ data: { vendorId: vendorA, title: "等待室直播", slug: randomUUID(), scheduledAt: at, waitingVideoId: target.id } });
    await db.registrationForm.create({
      data: { vendorId: vendorA, name: "宣傳報名頁", slug: randomUUID(), headline: "報名", fields: [], isActive: true, promoVideoId: target.id },
    });

    const result = await run(vendorA, target);
    expect(result).toMatchObject({ ok: false, reason: "referenced" });
    if (result.ok || result.reason !== "referenced") throw new Error("unexpected");
    expect(result.references.lives.map((item) => item.title)).toEqual(["正片直播"]);
    expect(result.references.waitingRoomLives.map((item) => item.title)).toEqual(["等待室直播"]);
    expect(result.references.registrationForms.map((item) => item.title)).toEqual(["宣傳報名頁"]);
    expect(deleteFromStream).not.toHaveBeenCalled();
    expect((await db.video.findUniqueOrThrow({ where: { id: target.id } })).status).toBe("archived");
  });

  it("a deleting video can no longer be bound to a new live, waiting room or registration form", async () => {
    const target = await video(vendorA, { status: "deleting" });
    await expect(db.video.findFirst({ where: liveReadyVideoWhere(vendorA, target.id) })).resolves.toBeNull();
    await expect(db.video.findFirst({ where: liveWaitingVideoWhere(vendorA, target.id) })).resolves.toBeNull();

    const liveInput = await video(vendorA, { status: "deleting", sourceType: "cloudflare_live" });
    await db.video.update({ where: { id: liveInput.id }, data: { cloudflareLiveInputUid: "input-1", liveInputStatus: "created" } });
    await expect(db.video.findFirst({ where: liveReadyVideoWhere(vendorA, liveInput.id) })).resolves.toBeNull();
  });

  it("a deleting video that gets referenced is refused on retry instead of being deleted", async () => {
    const target = await video(vendorA);
    deleteFromStream.mockRejectedValueOnce(new CloudflareStreamError("network"));
    await run(vendorA, target);
    await db.live.create({ data: { vendorId: vendorA, title: "後來綁上的直播", slug: randomUUID(), scheduledAt: new Date("2099-01-01T00:00:00.000Z"), videoId: target.id } });
    await expect(run(vendorA, target)).resolves.toMatchObject({ ok: false, reason: "referenced" });
    expect(deleteFromStream).toHaveBeenCalledTimes(1);
  });
});
