import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A13-02：真實 PostgreSQL；只有 Cloudflare 是假的（global fetch）。刪除走正式的
// deleteStreamVideo／permanentlyDeleteVideo，確認 smoke 只動 runner 自己建立的影片。
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()) }));

import { runStreamDeleteSmoke, STREAM_DELETE_SMOKE_TITLE_PREFIX } from "./stream-delete-smoke";

const db = new PrismaClient();
const vendors: string[] = [];
const ACCOUNT = "acct-fixture";
const env = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_STREAM_TOKEN: "synthetic-stream-token" };

type Call = { url: string; method: string };
function cloudflare(handlers: { firstDelete?: () => Response; repeatDelete?: () => Response; read?: () => Response; wrongAccount?: () => Response } = {}) {
  const calls: Call[] = [];
  let ownDeletes = 0;
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method });
    if (url.includes(`/accounts/${ACCOUNT}/`) && method === "DELETE") {
      ownDeletes += 1;
      return ownDeletes === 1
        ? (handlers.firstDelete?.() ?? new Response(null, { status: 200 }))
        : (handlers.repeatDelete?.() ?? Response.json({ success: false, errors: [{ code: 10003, message: "Not Found" }] }, { status: 404 }));
    }
    if (url.includes(`/accounts/${ACCOUNT}/`) && method === "GET") {
      return handlers.read?.() ?? Response.json({ success: false, errors: [{ code: 10003, message: "Not Found" }] }, { status: 404 });
    }
    return handlers.wrongAccount?.() ?? Response.json({ success: false, errors: [{ code: 9109, message: "Unauthorized" }] }, { status: 403 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

async function tenant() {
  const id = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `Tenant ${id.slice(0, 6)}`, slug: id, email: `${id}@example.test` } });
  vendors.push(vendor.id);
  return vendor.id;
}

function streamUid() {
  return randomUUID().replaceAll("-", "");
}

async function smokeVideo(vendorId: string, overrides: { title?: string; uid?: string; createdAt?: Date; sourceType?: string; status?: string } = {}) {
  const uid = overrides.uid ?? streamUid();
  const video = await db.video.create({
    data: {
      vendorId,
      title: overrides.title ?? `${STREAM_DELETE_SMOKE_TITLE_PREFIX}${randomUUID()}`,
      sourceType: overrides.sourceType ?? "cloudflare_stream",
      status: overrides.status ?? "ready",
      videoUrl: `https://videodelivery.net/${uid}/manifest/video.m3u8`,
      cloudflareStreamUid: uid,
      cloudflarePlaybackId: uid,
      cloudflareReadyToStream: true,
      ...(overrides.createdAt ? { createdAt: overrides.createdAt } : {}),
    },
  });
  return { video, uid };
}

type FindFirstArgs = { where?: unknown; select?: Record<string, boolean> };
/**
 * The same client, except that each top-level `video.findFirst` first runs `hook` (1-based call count).
 * A returned object replaces that read's answer; transactions still use the real client.
 */
function withVideoReadHook(client: PrismaClient, hook: (args: FindFirstArgs, read: number) => unknown) {
  let reads = 0;
  const video = new Proxy(client.video, {
    get(target, property, receiver) {
      if (property !== "findFirst") return Reflect.get(target, property, receiver);
      return async (args: FindFirstArgs) => {
        reads += 1;
        const replaced = await hook(args, reads);
        return replaced ?? target.findFirst(args as never);
      };
    },
  });
  return new Proxy(client, {
    get(target, property, receiver) {
      if (property === "video") return video;
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as PrismaClient;
}

let vendorId = "";
beforeEach(async () => {
  // deleteStreamVideo reads the deployment's credentials from process.env.
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", env.CLOUDFLARE_ACCOUNT_ID);
  vi.stubEnv("CLOUDFLARE_STREAM_TOKEN", env.CLOUDFLARE_STREAM_TOKEN);
  vendorId = await tenant();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await db.vendor.deleteMany({ where: { id: { in: vendors.splice(0) } } });
});
afterAll(async () => db.$disconnect());

describe("runStreamDeleteSmoke", () => {
  it("archives and deletes the runner's own video through the A8-09 path, then probes only that uid", async () => {
    const { video, uid } = await smokeVideo(vendorId);
    const { calls } = cloudflare();

    const result = await runStreamDeleteSmoke({ db, vendorId, videoId: video.id, expectedUid: uid, env });

    expect(result).toEqual({
      ok: true,
      archive: "archived",
      deletion: { outcome: "deleted", provider: "deleted", alreadyDeleted: false },
      firstDelete: { httpStatus: 200, bodyKind: "empty", success: null, errorCodes: [], resultKind: "absent", interpretedAs: "deleted" },
      db: { status: "deleted", readyCleared: true, retryRowsCleared: true, uidRetained: true },
      probes: {
        repeatDelete: { httpStatus: 404, bodyKind: "json", success: false, errorCodes: [10003], resultKind: "absent", interpretedAs: "not_found" },
        read: { httpStatus: 404, bodyKind: "json", success: false, errorCodes: [10003], resultKind: "absent" },
        wrongAccountDelete: { httpStatus: 403, bodyKind: "json", success: false, errorCodes: [9109], resultKind: "absent", interpretedAs: "error" },
      },
      probesSkipped: null,
    });
    // Every Cloudflare call targets this run's uid; only the wrong-account probe uses another account id.
    expect(calls).toHaveLength(4);
    for (const call of calls) expect(call.url.endsWith(`/stream/${uid}`)).toBe(true);
    expect(calls.map((call) => call.method)).toEqual(["DELETE", "DELETE", "GET", "DELETE"]);
    expect(calls[3]?.url).toContain(`/accounts/${"0".repeat(32)}/stream/`);
    expect(JSON.stringify(result)).not.toContain(uid);

    const audits = await db.auditLog.findMany({ where: { vendorId, targetId: video.id }, orderBy: { createdAt: "asc" } });
    expect(audits.map((audit) => [audit.action, audit.actorLabel])).toEqual([
      ["video_archived", "ops:stream_delete_smoke"],
      ["video_deleted", "ops:stream_delete_smoke"],
    ]);
    const archiveState = await db.videoArchiveState.findUnique({ where: { vendorId_videoId: { vendorId, videoId: video.id } } });
    expect(archiveState?.previousStatus).toBe("ready");
  });

  it("records Cloudflare's JSON success envelope as parsed by the app", async () => {
    const { video, uid } = await smokeVideo(vendorId);
    cloudflare({ firstDelete: () => Response.json({ result: null, success: true, errors: [], messages: [] }) });
    const result = await runStreamDeleteSmoke({ db, vendorId, videoId: video.id, expectedUid: uid, env });
    expect(result.ok && result.firstDelete).toEqual({ httpStatus: 200, bodyKind: "json", success: true, errorCodes: [], resultKind: "null", interpretedAs: "deleted" });
  });

  it("reports a wrong-account 404 that the app would not treat as deleted", async () => {
    const { video, uid } = await smokeVideo(vendorId);
    cloudflare({ wrongAccount: () => Response.json({ success: false, errors: [{ code: 7003, message: "Could not route" }] }, { status: 404 }) });
    const result = await runStreamDeleteSmoke({ db, vendorId, videoId: video.id, expectedUid: uid, env });
    expect(result.ok && result.probes?.wrongAccountDelete).toMatchObject({ httpStatus: 404, errorCodes: [7003], interpretedAs: "error" });
  });

  it.each([
    ["a non-smoke title", { title: "商家真實影片" }],
    ["a smoke prefix without a run id", { title: `${STREAM_DELETE_SMOKE_TITLE_PREFIX}manual` }],
    ["an old video", { createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000) }],
    ["a URL video", { sourceType: "url" }],
  ])("refuses %s without archiving, deleting or calling Cloudflare", async (_name, overrides) => {
    const { video, uid } = await smokeVideo(vendorId, overrides);
    const { fetchMock } = cloudflare();
    expect(await runStreamDeleteSmoke({ db, vendorId, videoId: video.id, expectedUid: uid, env })).toEqual({ ok: false, reason: "not_smoke_video" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await db.video.findUniqueOrThrow({ where: { id: video.id } })).status).toBe("ready");
  });

  it("refuses when the stored uid differs from the one the runner recorded", async () => {
    const { video } = await smokeVideo(vendorId);
    const { fetchMock } = cloudflare();
    expect(await runStreamDeleteSmoke({ db, vendorId, videoId: video.id, expectedUid: streamUid(), env })).toEqual({ ok: false, reason: "not_smoke_video" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await db.video.findUniqueOrThrow({ where: { id: video.id } })).status).toBe("ready");
  });

  it("never reaches another vendor's video, even a smoke-shaped one", async () => {
    const otherVendor = await tenant();
    const { video, uid } = await smokeVideo(otherVendor);
    const { fetchMock } = cloudflare();
    expect(await runStreamDeleteSmoke({ db, vendorId, videoId: video.id, expectedUid: uid, env })).toEqual({ ok: false, reason: "not_found" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await db.video.findUniqueOrThrow({ where: { id: video.id } })).status).toBe("ready");
  });

  it("does not call Cloudflare without credentials", async () => {
    const { video, uid } = await smokeVideo(vendorId);
    const { fetchMock } = cloudflare();
    expect(await runStreamDeleteSmoke({ db, vendorId, videoId: video.id, expectedUid: uid, env: {} })).toEqual({ ok: false, reason: "not_configured" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("leaves a failed delete in deleting with a retry row, and a second run (cleanup) finishes it", async () => {
    const { video, uid } = await smokeVideo(vendorId);
    cloudflare({ firstDelete: () => Response.json({ success: false, errors: [{ code: 10000 }] }, { status: 500 }) });
    const failed = await runStreamDeleteSmoke({ db, vendorId, videoId: video.id, expectedUid: uid, env });
    expect(failed).toMatchObject({
      ok: true,
      deletion: { outcome: "failed", reason: "provider_failed", providerCode: "provider_rejected", providerStatus: 500 },
      firstDelete: { httpStatus: 500, errorCodes: [10000], interpretedAs: "error" },
      db: { status: "deleting", retryRowsCleared: false },
      probes: null,
    });
    expect(await db.videoDeletionRetry.count({ where: { vendorId, videoId: video.id } })).toBe(1);

    cloudflare();
    const cleanup = await runStreamDeleteSmoke({ db, vendorId, videoId: video.id, expectedUid: uid, env });
    expect(cleanup).toMatchObject({
      ok: true,
      archive: "unchanged",
      deletion: { outcome: "deleted", provider: "deleted", alreadyDeleted: false },
      db: { status: "deleted", retryRowsCleared: true },
    });
  });

  it("re-runs the full guard inside the archive transaction: a uid swapped after the first read is refused", async () => {
    const { video, uid } = await smokeVideo(vendorId);
    const swapped = streamUid();
    await db.video.update({ where: { id: video.id }, data: { cloudflareStreamUid: swapped, cloudflarePlaybackId: swapped } });
    // The first (unlocked) read still sees the uid the runner recorded.
    const stale = withVideoReadHook(db, (args, read) => (read === 1 ? { ...video, cloudflareStreamUid: uid } : undefined));
    const { fetchMock } = cloudflare();
    expect(await runStreamDeleteSmoke({ db: stale, vendorId, videoId: video.id, expectedUid: uid, env })).toEqual({ ok: false, reason: "not_smoke_video" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await db.video.findUniqueOrThrow({ where: { id: video.id } })).status).toBe("ready");
    expect(await db.videoDeletionRetry.count({ where: { vendorId, videoId: video.id } })).toBe(0);
  });

  it("if the uid still changes after archiving, the second guard returns the row to archived without a retry row", async () => {
    const { video, uid } = await smokeVideo(vendorId);
    // Swap the uid right before permanentlyDeleteVideo (the `before` status read follows the archive).
    const racing = withVideoReadHook(db, async (args) => {
      if (JSON.stringify(args.select) === JSON.stringify({ status: true })) {
        await db.video.update({ where: { id: video.id }, data: { cloudflareStreamUid: streamUid() } });
      }
      return undefined;
    });
    const { fetchMock } = cloudflare();
    expect(await runStreamDeleteSmoke({ db: racing, vendorId, videoId: video.id, expectedUid: uid, env })).toEqual({ ok: false, reason: "not_smoke_video" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await db.video.findUniqueOrThrow({ where: { id: video.id } })).status).toBe("archived");
    expect(await db.videoDeletionRetry.count({ where: { vendorId, videoId: video.id } })).toBe(0);
    expect(await db.auditLog.count({ where: { vendorId, targetId: video.id, action: "video_delete_failed" } })).toBe(0);
    const conflict = await db.auditLog.findFirstOrThrow({ where: { vendorId, targetId: video.id, action: "video_delete_conflict" } });
    expect(conflict.actorLabel).toBe("ops:stream_delete_smoke");
    expect(conflict.after).toMatchObject({ status: "archived", reason: "smoke_uid_guard", removedLeaseRow: true });
  });

  it("keeps a retry row that existed before the call when the second guard reverts the delete", async () => {
    const { video, uid } = await smokeVideo(vendorId);
    const exhaustedAt = new Date(Date.now() - 60_000);
    await db.videoDeletionRetry.create({ data: { vendorId, videoId: video.id, attempts: 2, lastErrorCode: "provider_rejected",
      nextAttemptAt: new Date(Date.now() - 1000), lastAttemptAt: exhaustedAt } });
    const racing = withVideoReadHook(db, async (args) => {
      if (JSON.stringify(args.select) === JSON.stringify({ status: true })) {
        await db.video.update({ where: { id: video.id }, data: { cloudflareStreamUid: streamUid() } });
      }
      return undefined;
    });
    const { fetchMock } = cloudflare();
    expect(await runStreamDeleteSmoke({ db: racing, vendorId, videoId: video.id, expectedUid: uid, env })).toEqual({ ok: false, reason: "not_smoke_video" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await db.video.findUniqueOrThrow({ where: { id: video.id } })).status).toBe("archived");
    const retry = await db.videoDeletionRetry.findUniqueOrThrow({ where: { vendorId_videoId: { vendorId, videoId: video.id } } });
    expect(retry).toMatchObject({ attempts: 2, lastErrorCode: "provider_rejected", leaseUntil: null });
    const conflict = await db.auditLog.findFirstOrThrow({ where: { vendorId, targetId: video.id, action: "video_delete_conflict" } });
    expect(conflict.after).toMatchObject({ removedLeaseRow: false });
  });

  it("does not touch the retry row or write an audit when the row is no longer deleting", async () => {
    const { video, uid } = await smokeVideo(vendorId);
    // Swap the uid, and when the guard trips, someone else already finished the row (deleted).
    const racing = withVideoReadHook(db, async (args) => {
      if (JSON.stringify(args.select) === JSON.stringify({ status: true })) {
        await db.video.update({ where: { id: video.id }, data: { cloudflareStreamUid: streamUid() } });
      }
      return undefined;
    });
    const stream = vi.fn(async () => {
      throw new Error("must not be called");
    });
    let transactions = 0;
    const finishing = new Proxy(racing, {
      get(target, property, receiver) {
        if (property !== "$transaction") return Reflect.get(target, property, receiver);
        return async (fn: (tx: unknown) => Promise<unknown>) => {
          // The revert is the third transaction: archive, permanentlyDeleteVideo's claim, then the revert.
          transactions += 1;
          if (transactions === 3) await db.video.update({ where: { id: video.id }, data: { status: "deleted" } });
          return db.$transaction(fn as never);
        };
      },
    }) as PrismaClient;
    cloudflare();
    expect(await runStreamDeleteSmoke({ db: finishing, vendorId, videoId: video.id, expectedUid: uid, env, deleteFromStream: stream }))
      .toEqual({ ok: false, reason: "not_smoke_video" });
    expect(stream).not.toHaveBeenCalled();
    expect((await db.video.findUniqueOrThrow({ where: { id: video.id } })).status).toBe("deleted");
    expect(await db.videoDeletionRetry.count({ where: { vendorId, videoId: video.id } })).toBe(1);
    expect(await db.auditLog.count({ where: { vendorId, targetId: video.id, action: "video_delete_conflict" } })).toBe(0);
  });

  it("never sends a delete or probe for a uid another vendor's live row still uses", async () => {
    const { video, uid } = await smokeVideo(vendorId);
    const otherVendor = await tenant();
    await smokeVideo(otherVendor, { uid, title: "其他商家的影片" });
    const { fetchMock } = cloudflare();
    const result = await runStreamDeleteSmoke({ db, vendorId, videoId: video.id, expectedUid: uid, env });
    expect(result).toMatchObject({
      ok: true,
      deletion: { outcome: "deleted", provider: "shared" },
      db: { status: "deleted" },
      probes: null,
      probesSkipped: "shared_uid",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("skips probes when the uid became shared after an earlier delete", async () => {
    const { video, uid } = await smokeVideo(vendorId);
    cloudflare();
    await runStreamDeleteSmoke({ db, vendorId, videoId: video.id, expectedUid: uid, env });
    await smokeVideo(await tenant(), { uid, title: "後來共用的影片" });
    const { fetchMock } = cloudflare();
    expect(await runStreamDeleteSmoke({ db, vendorId, videoId: video.id, expectedUid: uid, env }))
      .toMatchObject({ ok: true, deletion: { alreadyDeleted: true }, probes: null, probesSkipped: "shared_uid" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("re-probes an already deleted video without a second app-path delete", async () => {
    const { video, uid } = await smokeVideo(vendorId);
    cloudflare();
    await runStreamDeleteSmoke({ db, vendorId, videoId: video.id, expectedUid: uid, env });
    const { calls } = cloudflare();
    const again = await runStreamDeleteSmoke({ db, vendorId, videoId: video.id, expectedUid: uid, env });
    expect(again).toMatchObject({
      ok: true,
      archive: "unchanged",
      deletion: { outcome: "deleted", provider: "skipped", alreadyDeleted: true },
      firstDelete: null,
      probes: { repeatDelete: { interpretedAs: "deleted" } },
    });
    // The repeat probe is the only own-account DELETE in the second run.
    expect(calls.filter((call) => call.method === "DELETE" && call.url.includes(`/accounts/${ACCOUNT}/`))).toHaveLength(1);
    const audits = await db.auditLog.count({ where: { vendorId, targetId: video.id, action: "video_deleted" } });
    expect(audits).toBe(1);
  });
});
