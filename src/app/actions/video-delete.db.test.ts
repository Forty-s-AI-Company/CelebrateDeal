import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A8-09：真實 PostgreSQL、兩個商家。只有 session／CSRF 邊界與 Cloudflare 是假的；
// 角色檢查沿用 requireVendorManagerContext（owner／admin），這裡讓它依角色拒絕。
const runtime = vi.hoisted(() => ({ vendorId: "", role: "owner" }));
const stream = vi.hoisted(() => ({ delete: vi.fn() }));
vi.mock("@/lib/auth", () => ({
  requireVendorManager: async () => ({ id: runtime.vendorId }),
  requireVendorManagerContext: async () => {
    if (runtime.role !== "owner" && runtime.role !== "admin") throw new Error("redirect:/dashboard?error=insufficient_role");
    return {
      auth: { user: { id: "synthetic-user" }, member: { id: "synthetic-member", role: runtime.role } },
      vendor: { id: runtime.vendorId, name: "Synthetic tenant" },
    };
  },
}));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => {
    throw new Error(`redirect:${url}`);
  },
}));
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock("@/lib/cloudflare-stream", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cloudflare-stream")>()),
  deleteStreamVideo: stream.delete,
}));

import { CloudflareStreamError } from "@/lib/cloudflare-stream";
import { waitForLockWaiter } from "@/test/db-lock-wait";
import { deleteVideoPermanentlyAction, restoreVideoAction } from "./webinar-resource-actions";

const db = new PrismaClient();
const vendors: string[] = [];

async function tenant() {
  const id = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `Tenant ${id.slice(0, 6)}`, slug: id, email: `${id}@example.test` } });
  vendors.push(vendor.id);
  return vendor.id;
}

async function archivedVideo(vendorId: string, title = "舊直播素材") {
  const key = randomUUID();
  return db.video.create({
    data: {
      vendorId,
      title,
      sourceType: "cloudflare_stream",
      status: "archived",
      videoUrl: `https://videodelivery.net/${key}/manifest/video.m3u8`,
      cloudflareStreamUid: `uid-${key}`,
      cloudflareReadyToStream: true,
    },
  });
}

function form(id: string, confirmTitle: string) {
  const data = new FormData();
  data.set("id", id);
  data.set("confirmTitle", confirmTitle);
  return data;
}

async function statusOf(id: string) {
  return (await db.video.findUniqueOrThrow({ where: { id } })).status;
}

let vendorA = "";
let vendorB = "";
beforeEach(async () => {
  stream.delete.mockReset().mockResolvedValue("deleted");
  vendorA = await tenant();
  vendorB = await tenant();
  runtime.vendorId = vendorA;
  runtime.role = "owner";
});
afterEach(async () => { await db.vendor.deleteMany({ where: { id: { in: vendors.splice(0) } } }); });
afterAll(async () => db.$disconnect());

describe("deleteVideoPermanentlyAction", () => {
  it.each(["owner", "admin"])("lets a %s delete an archived, unreferenced video and writes an audit record", async (role) => {
    runtime.role = role;
    const target = await archivedVideo(vendorA);
    await expect(deleteVideoPermanentlyAction(form(target.id, target.title))).rejects.toThrow("redirect:/videos?notice=video_deleted");

    expect(stream.delete).toHaveBeenCalledWith(target.cloudflareStreamUid);
    expect(await statusOf(target.id)).toBe("deleted");
    const logs = await db.auditLog.findMany({ where: { vendorId: vendorA, targetId: target.id } });
    expect(logs.map((log) => log.action)).toEqual(["video_deleted"]);
    expect(logs[0]).toMatchObject({ actorId: "synthetic-user", actorLabel: role, targetType: "Video" });
  });

  it.each(["accountant", "support", "partner"])("refuses a %s before touching the database or Cloudflare", async (role) => {
    runtime.role = role;
    const target = await archivedVideo(vendorA);
    await expect(deleteVideoPermanentlyAction(form(target.id, target.title))).rejects.toThrow("insufficient_role");
    expect(stream.delete).not.toHaveBeenCalled();
    expect(await statusOf(target.id)).toBe("archived");
    expect(await db.auditLog.count({ where: { targetId: target.id } })).toBe(0);
  });

  it("refuses another tenant's video as if it did not exist", async () => {
    const foreign = await archivedVideo(vendorB);
    await expect(deleteVideoPermanentlyAction(form(foreign.id, foreign.title))).rejects.toThrow("redirect:/videos?error=not_found");
    expect(stream.delete).not.toHaveBeenCalled();
    expect(await statusOf(foreign.id)).toBe("archived");
    expect(await db.auditLog.count({ where: { targetId: foreign.id } })).toBe(0);
  });

  it("refuses a referenced video", async () => {
    const target = await archivedVideo(vendorA);
    await db.live.create({ data: { vendorId: vendorA, title: "仍在使用", slug: randomUUID(), scheduledAt: new Date("2099-01-01T00:00:00.000Z"), videoId: target.id } });
    await expect(deleteVideoPermanentlyAction(form(target.id, target.title))).rejects.toThrow("redirect:/videos?error=video_delete_referenced");
    expect(stream.delete).not.toHaveBeenCalled();
    expect(await statusOf(target.id)).toBe("archived");
  });

  it("refuses a wrong confirmation name and a video that is not archived", async () => {
    const target = await archivedVideo(vendorA);
    await expect(deleteVideoPermanentlyAction(form(target.id, "別的名稱"))).rejects.toThrow("redirect:/videos?error=video_delete_title_mismatch");
    const ready = await archivedVideo(vendorA, "上線中");
    await db.video.update({ where: { id: ready.id }, data: { status: "ready" } });
    await expect(deleteVideoPermanentlyAction(form(ready.id, ready.title))).rejects.toThrow("redirect:/videos?error=video_delete_not_archived");
    expect(stream.delete).not.toHaveBeenCalled();
  });

  it("keeps the video in deleting with a plain error and an audit record when Cloudflare fails, then retries", async () => {
    const target = await archivedVideo(vendorA);
    stream.delete.mockRejectedValueOnce(new CloudflareStreamError("network"));
    await expect(deleteVideoPermanentlyAction(form(target.id, target.title))).rejects.toThrow("redirect:/videos?error=video_delete_provider_failed");
    expect(await statusOf(target.id)).toBe("deleting");
    expect((await db.auditLog.findMany({ where: { targetId: target.id } })).map((log) => log.action)).toEqual(["video_delete_failed"]);
    // A9-06：失敗留下自動重試紀錄（不增加自動重試次數），成功刪除後清掉。
    await expect(db.videoDeletionRetry.findFirst({ where: { vendorId: vendorA, videoId: target.id } })).resolves.toMatchObject({ attempts: 0, lastErrorCode: "network", exhaustedAt: null });

    await expect(deleteVideoPermanentlyAction(form(target.id, target.title))).rejects.toThrow("redirect:/videos?notice=video_deleted");
    expect(await statusOf(target.id)).toBe("deleted");
    expect(await db.videoDeletionRetry.count({ where: { videoId: target.id } })).toBe(0);
  });

  it("answers with a neutral in-progress message and does not call Cloudflare while the scheduler holds the lease (A9-06)", async () => {
    const target = await archivedVideo(vendorA);
    await db.video.update({ where: { id: target.id }, data: { status: "deleting" } });
    await db.videoDeletionRetry.create({
      data: { vendorId: vendorA, videoId: target.id, nextAttemptAt: new Date(), leaseUntil: new Date(Date.now() + 10 * 60_000) },
    });
    await expect(deleteVideoPermanentlyAction(form(target.id, target.title))).rejects.toThrow("redirect:/videos?error=video_delete_in_progress");
    expect(stream.delete).not.toHaveBeenCalled();
    expect(await statusOf(target.id)).toBe("deleting");
    expect(await db.auditLog.count({ where: { targetId: target.id } })).toBe(0);
  });

  it("a restore that read the video as archived cannot undo a deletion that committed first", async () => {
    const target = await archivedVideo(vendorA);
    await db.videoArchiveState.create({ data: { vendorId: vendorA, videoId: target.id, previousStatus: "ready" } });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const holder = db.$transaction(async (tx) => {
      await tx.video.update({ where: { id: target.id }, data: { status: "deleting" } });
      entered();
      await gate;
    }, { timeout: 20_000 });
    await ready;
    const restore = restoreVideoAction(form(target.id, ""));
    await waitForLockWaiter(db, restore);
    release();
    await holder;
    await expect(restore).rejects.toThrow("redirect:/videos");

    expect(await statusOf(target.id)).toBe("deleting");
    expect(await db.auditLog.count({ where: { targetId: target.id, action: "video_restored" } })).toBe(0);
  });

  it("does not audit a second deleted record when the video is already deleted", async () => {
    const target = await archivedVideo(vendorA);
    await expect(deleteVideoPermanentlyAction(form(target.id, target.title))).rejects.toThrow("video_deleted");
    // NIT-C：重按時用中性訊息，不能說「沒有刪除影片服務上的檔案」。
    await expect(deleteVideoPermanentlyAction(form(target.id, target.title))).rejects.toThrow("redirect:/videos?notice=video_already_deleted");
    expect(await db.auditLog.count({ where: { targetId: target.id, action: "video_deleted" } })).toBe(1);
  });

  it("says the platform record only was removed when no Stream file was involved", async () => {
    const target = await archivedVideo(vendorA, "外部網址影片");
    await db.video.update({ where: { id: target.id }, data: { sourceType: "url", cloudflareStreamUid: null } });
    await expect(deleteVideoPermanentlyAction(form(target.id, target.title))).rejects.toThrow("redirect:/videos?notice=video_deleted_record_only");
    expect(stream.delete).not.toHaveBeenCalled();
  });
});
