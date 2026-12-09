import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const monitoring = vi.hoisted(() => ({ capture: vi.fn() }));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: monitoring.capture }));

import { CloudflareStreamError } from "@/lib/cloudflare-stream";
import { utcTimestamp } from "@/lib/delayed-step-runs";
import { permanentlyDeleteVideo } from "./video-deletion";
import {
  findExhaustedDeletionVideoIds,
  recordManualDeletionFailure,
  runVideoDeletionRetry,
  VIDEO_DELETE_RETRY_BASE_DELAY_MS,
  VIDEO_DELETE_RETRY_LEASE_MS,
  VIDEO_DELETE_RETRY_MAX_ATTEMPTS,
  VIDEO_DELETE_RETRY_MIN_AGE_MS,
  videoDeleteRetryDelayMs,
} from "./video-deletion-retry";

// A9-06：真實 PostgreSQL；Cloudflare 以 mock 取代，不會呼叫任何真的 API。
// 時間用注入的時鐘推進，不用等待。
const db = new PrismaClient();
const vendors: string[] = [];
const deleteFromStream = vi.fn();
const HOUR = 60 * 60_000;

async function tenant() {
  const id = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `Tenant ${id.slice(0, 6)}`, slug: id, email: `${id}@example.test` } });
  vendors.push(vendor.id);
  return vendor.id;
}

async function video(vendorId: string, data: Partial<{ status: string; cloudflareStreamUid: string | null; sourceType: string }> = {}) {
  const key = randomUUID();
  return db.video.create({
    data: {
      vendorId,
      title: `影片 ${key.slice(0, 6)}`,
      sourceType: data.sourceType ?? "cloudflare_stream",
      status: data.status ?? "deleting",
      videoUrl: `https://videodelivery.net/${key}/manifest/video.m3u8`,
      cloudflareStreamUid: data.cloudflareStreamUid === undefined ? `uid-${key}` : data.cloudflareStreamUid,
      cloudflareReadyToStream: true,
    },
  });
}

/** 讓影片「進入刪除中」的時間（updatedAt）停在過去，以符合「超過 1 小時」。 */
async function enteredDeletingAt(videoId: string, at: Date) {
  await db.$executeRaw(Prisma.sql`UPDATE "Video" SET "updatedAt" = ${utcTimestamp(at)} WHERE "id" = ${videoId}`);
}

const t0 = new Date("2030-01-01T00:00:00.000Z");
const at = (offsetMs: number) => () => new Date(t0.getTime() + offsetMs);
function run(offsetMs: number, extra: Partial<Parameters<typeof runVideoDeletionRetry>[0]> = {}) {
  return runVideoDeletionRetry({ db, now: at(offsetMs), deleteFromStream, vendorIds: [vendorA, vendorB], ...extra });
}
const retryRow = (videoId: string) => db.videoDeletionRetry.findFirst({ where: { videoId } });
const statusOf = async (id: string) => (await db.video.findUniqueOrThrow({ where: { id } })).status;
const countOf = (summary: { scanned: number }) => summary.scanned;

let vendorA = "";
let vendorB = "";
beforeEach(async () => {
  deleteFromStream.mockReset().mockResolvedValue("deleted");
  monitoring.capture.mockReset();
  vendorA = await tenant();
  vendorB = await tenant();
});
afterEach(async () => {
  const ids = vendors.splice(0);
  await db.auditLog.deleteMany({ where: { vendorId: { in: ids } } });
  await db.vendor.deleteMany({ where: { id: { in: ids } } });
});
afterAll(async () => db.$disconnect());

describe("videoDeleteRetryDelayMs", () => {
  it("doubles from one hour and caps at one day", () => {
    expect([1, 2, 3, 4, 5].map((n) => videoDeleteRetryDelayMs(n) / HOUR)).toEqual([1, 2, 4, 8, 16]);
    expect(videoDeleteRetryDelayMs(6) / HOUR).toBe(24);
    expect(videoDeleteRetryDelayMs(50) / HOUR).toBe(24);
    expect(videoDeleteRetryDelayMs(0)).toBe(VIDEO_DELETE_RETRY_BASE_DELAY_MS);
  });
});

describe("runVideoDeletionRetry selection", () => {
  it("picks only deleting videos that have been stuck for more than an hour", async () => {
    const stuck = await video(vendorA);
    const fresh = await video(vendorA);
    const archived = await video(vendorA, { status: "archived" });
    const ready = await video(vendorA, { status: "ready" });
    const deleted = await video(vendorA, { status: "deleted" });
    const old = new Date(t0.getTime() - 2 * HOUR);
    for (const row of [stuck, archived, ready, deleted]) await enteredDeletingAt(row.id, old);
    await enteredDeletingAt(fresh.id, new Date(t0.getTime() - 10 * 60_000));

    const summary = await run(0);

    expect(summary).toMatchObject({ scanned: 1, attempted: 1, deleted: 1, failed: 0, exhausted: 0, errors: 0, remaining: false });
    expect(deleteFromStream).toHaveBeenCalledTimes(1);
    expect(deleteFromStream).toHaveBeenCalledWith(stuck.cloudflareStreamUid);
    expect(await statusOf(stuck.id)).toBe("deleted");
    expect(await statusOf(fresh.id)).toBe("deleting");
    expect(await statusOf(archived.id)).toBe("archived");
    expect(await statusOf(ready.id)).toBe("ready");
    expect(await statusOf(deleted.id)).toBe("deleted");
  });

  it("is not due at exactly one hour minus a moment and is due at one hour", async () => {
    const target = await video(vendorA);
    await enteredDeletingAt(target.id, t0);
    expect(countOf(await run(VIDEO_DELETE_RETRY_MIN_AGE_MS - 1))).toBe(0);
    expect(countOf(await run(VIDEO_DELETE_RETRY_MIN_AGE_MS))).toBe(1);
  });

  it("a manual failure record delays the first automatic attempt by an hour and does not count as an attempt", async () => {
    const target = await video(vendorA);
    await enteredDeletingAt(target.id, new Date(t0.getTime() - 5 * HOUR));
    await recordManualDeletionFailure(db, { vendorId: vendorA, videoId: target.id, errorCode: "network", now: t0 });
    expect(await retryRow(target.id)).toMatchObject({ attempts: 0, lastErrorCode: "network", exhaustedAt: null });

    expect(countOf(await run(30 * 60_000))).toBe(0);
    expect(deleteFromStream).not.toHaveBeenCalled();
    expect(await run(HOUR)).toMatchObject({ attempted: 1, deleted: 1 });
  });

  it("stops at the batch limit and reports that more remain", async () => {
    const rows = [await video(vendorA), await video(vendorA), await video(vendorA)];
    for (const row of rows) await enteredDeletingAt(row.id, new Date(t0.getTime() - 2 * HOUR));
    const first = await run(0, { batchLimit: 2 });
    expect(first).toMatchObject({ scanned: 3, attempted: 2, deleted: 2, remaining: true });
    const second = await run(0, { batchLimit: 2 });
    expect(second).toMatchObject({ scanned: 1, attempted: 1, deleted: 1, remaining: false });
    expect(deleteFromStream).toHaveBeenCalledTimes(3);
  });
});

describe("runVideoDeletionRetry back-off and attempt cap", () => {
  it("backs off after each failure and succeeds once Cloudflare recovers", async () => {
    const target = await video(vendorA);
    await enteredDeletingAt(target.id, new Date(t0.getTime() - 2 * HOUR));
    deleteFromStream.mockRejectedValue(new CloudflareStreamError("provider_rejected", 500));

    expect(await run(0)).toMatchObject({ attempted: 1, failed: 1, deleted: 0 });
    expect(await retryRow(target.id)).toMatchObject({
      attempts: 1,
      lastErrorCode: "provider_rejected",
      exhaustedAt: null,
      nextAttemptAt: new Date(t0.getTime() + 1 * HOUR),
    });
    expect(await statusOf(target.id)).toBe("deleting");

    // 退避期間內不會被挑中，也不會再呼叫 Cloudflare。
    expect(countOf(await run(HOUR - 1))).toBe(0);
    expect(deleteFromStream).toHaveBeenCalledTimes(1);

    expect(await run(HOUR)).toMatchObject({ attempted: 1, failed: 1 });
    expect(await retryRow(target.id)).toMatchObject({ attempts: 2, nextAttemptAt: new Date(t0.getTime() + HOUR + 2 * HOUR) });
    expect(countOf(await run(3 * HOUR - 1))).toBe(0);

    deleteFromStream.mockResolvedValue("deleted");
    expect(await run(3 * HOUR)).toMatchObject({ attempted: 1, deleted: 1, failed: 0 });
    expect(await statusOf(target.id)).toBe("deleted");
    expect(await retryRow(target.id)).toBeNull();
    const logs = await db.auditLog.findMany({ where: { targetId: target.id } });
    expect(logs.map((log) => [log.action, log.actorLabel])).toEqual([["video_deleted", "scheduled_retry"]]);
  });

  it("stops after the attempt limit, leaves an alert state, and never calls Cloudflare again", async () => {
    const target = await video(vendorA);
    await enteredDeletingAt(target.id, new Date(t0.getTime() - 2 * HOUR));
    deleteFromStream.mockRejectedValue(new CloudflareStreamError("network"));

    let offset = 0;
    for (let attempt = 1; attempt <= VIDEO_DELETE_RETRY_MAX_ATTEMPTS; attempt += 1) {
      const summary = await run(offset);
      expect(summary).toMatchObject({ attempted: 1, failed: attempt < VIDEO_DELETE_RETRY_MAX_ATTEMPTS ? 1 : 0, exhausted: attempt < VIDEO_DELETE_RETRY_MAX_ATTEMPTS ? 0 : 1 });
      offset += videoDeleteRetryDelayMs(attempt);
    }
    expect(deleteFromStream).toHaveBeenCalledTimes(VIDEO_DELETE_RETRY_MAX_ATTEMPTS);
    const row = await retryRow(target.id);
    expect(row).toMatchObject({ attempts: VIDEO_DELETE_RETRY_MAX_ATTEMPTS, lastErrorCode: "network" });
    expect(row?.exhaustedAt).toBeInstanceOf(Date);
    expect(await statusOf(target.id)).toBe("deleting");

    const exhaustedLogs = await db.auditLog.findMany({ where: { targetId: target.id, action: "video_delete_retry_exhausted" } });
    expect(exhaustedLogs).toHaveLength(1);
    expect(exhaustedLogs[0]).toMatchObject({ vendorId: vendorA, actorLabel: "scheduled_retry" });

    // 之後怎麼跑都不再碰這支影片。
    expect(countOf(await run(offset + 400 * HOUR))).toBe(0);
    expect(deleteFromStream).toHaveBeenCalledTimes(VIDEO_DELETE_RETRY_MAX_ATTEMPTS);

    // 商家手動重試仍然可用，成功後清掉重試紀錄。
    deleteFromStream.mockResolvedValue("deleted");
    const title = (await db.video.findUniqueOrThrow({ where: { id: target.id } })).title;
    await expect(permanentlyDeleteVideo({ db, vendorId: vendorA, videoId: target.id, confirmTitle: title, deleteFromStream }))
      .resolves.toMatchObject({ ok: true, alreadyDeleted: false });
    expect(await statusOf(target.id)).toBe("deleted");
    expect(await retryRow(target.id)).toBeNull();
  });

  it("marks a row exhausted without calling Cloudflare when an earlier run died during the last attempt", async () => {
    const target = await video(vendorA);
    await db.videoDeletionRetry.create({
      data: { vendorId: vendorA, videoId: target.id, attempts: VIDEO_DELETE_RETRY_MAX_ATTEMPTS, nextAttemptAt: t0 },
    });
    expect(await run(0)).toMatchObject({ attempted: 1, exhausted: 1 });
    expect(deleteFromStream).not.toHaveBeenCalled();
    expect((await retryRow(target.id))?.exhaustedAt).toBeInstanceOf(Date);
    expect(await db.auditLog.count({ where: { targetId: target.id, action: "video_delete_retry_exhausted" } })).toBe(1);
  });

  it("a video that became referenced is not deleted and counts as a failed attempt", async () => {
    const target = await video(vendorA);
    await enteredDeletingAt(target.id, new Date(t0.getTime() - 2 * HOUR));
    await db.live.create({ data: { vendorId: vendorA, title: "後來綁上的直播", slug: randomUUID(), scheduledAt: new Date("2099-01-01T00:00:00.000Z"), videoId: target.id } });
    expect(await run(0)).toMatchObject({ attempted: 1, failed: 1 });
    expect(deleteFromStream).not.toHaveBeenCalled();
    expect(await retryRow(target.id)).toMatchObject({ attempts: 1, lastErrorCode: "referenced" });
    expect(await statusOf(target.id)).toBe("deleting");
  });

  it("only a 404 with the not-found code is treated as deleted; any other provider answer keeps the video deleting", async () => {
    const gone = await video(vendorA);
    const other404 = await video(vendorA);
    for (const row of [gone, other404]) await enteredDeletingAt(row.id, new Date(t0.getTime() - 2 * HOUR));
    deleteFromStream.mockImplementation(async (uid: string) => {
      if (uid === gone.cloudflareStreamUid) return "not_found";
      throw new CloudflareStreamError("provider_rejected", 404);
    });
    expect(await run(0)).toMatchObject({ attempted: 2, deleted: 1, failed: 1 });
    expect(await statusOf(gone.id)).toBe("deleted");
    expect(await statusOf(other404.id)).toBe("deleting");
  });

  it("never pushes an archived video into deletion (system retry needs the deleting state)", async () => {
    const archived = await video(vendorA, { status: "archived" });
    await expect(permanentlyDeleteVideo({ db, vendorId: vendorA, videoId: archived.id, confirmTitle: null, deleteFromStream }))
      .resolves.toEqual({ ok: false, reason: "not_archived" });
    expect(await statusOf(archived.id)).toBe("archived");
    expect(deleteFromStream).not.toHaveBeenCalled();
  });
});

describe("runVideoDeletionRetry tenant isolation", () => {
  it("handles each vendor's videos with that vendor's own rows and never touches other videos", async () => {
    const a = await video(vendorA);
    const b = await video(vendorB);
    const bArchived = await video(vendorB, { status: "archived" });
    for (const row of [a, b]) await enteredDeletingAt(row.id, new Date(t0.getTime() - 2 * HOUR));
    deleteFromStream.mockImplementation(async (uid: string) => {
      if (uid === b.cloudflareStreamUid) throw new CloudflareStreamError("network");
      return "deleted";
    });

    expect(await run(0)).toMatchObject({ scanned: 2, attempted: 2, deleted: 1, failed: 1 });

    expect(await statusOf(a.id)).toBe("deleted");
    expect(await retryRow(a.id)).toBeNull();
    expect(await statusOf(b.id)).toBe("deleting");
    expect(await retryRow(b.id)).toMatchObject({ vendorId: vendorB, attempts: 1 });
    expect(await statusOf(bArchived.id)).toBe("archived");
    expect(await db.auditLog.count({ where: { vendorId: vendorA, targetId: a.id, action: "video_deleted" } })).toBe(1);
    expect(await db.auditLog.count({ where: { vendorId: vendorB } })).toBe(0);
    expect(await db.auditLog.count({ where: { vendorId: vendorA, targetId: b.id } })).toBe(0);
  });

  it("does not call Cloudflare for a Stream uid that another vendor's live row still uses", async () => {
    const a = await video(vendorA);
    await video(vendorB, { status: "ready", cloudflareStreamUid: a.cloudflareStreamUid });
    await enteredDeletingAt(a.id, new Date(t0.getTime() - 2 * HOUR));
    expect(await run(0)).toMatchObject({ attempted: 1, deleted: 1 });
    expect(deleteFromStream).not.toHaveBeenCalled();
    expect(await statusOf(a.id)).toBe("deleted");
  });

  it("a retry row cannot be created for a video of another vendor (composite foreign key)", async () => {
    const b = await video(vendorB);
    await expect(db.videoDeletionRetry.create({ data: { vendorId: vendorA, videoId: b.id, nextAttemptAt: t0 } })).rejects.toThrow();
  });
});

describe("runVideoDeletionRetry concurrency", () => {
  it("two simultaneous runs call Cloudflare once per video", async () => {
    const rows = [await video(vendorA), await video(vendorA), await video(vendorB), await video(vendorB)];
    for (const row of rows) await enteredDeletingAt(row.id, new Date(t0.getTime() - 2 * HOUR));
    deleteFromStream.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return "deleted";
    });

    const [first, second] = await Promise.all([run(0), run(0)]);

    expect(first.attempted + second.attempted).toBe(rows.length);
    expect(first.deleted + second.deleted).toBe(rows.length);
    expect(first.errors + second.errors).toBe(0);
    expect(deleteFromStream).toHaveBeenCalledTimes(rows.length);
    for (const row of rows) {
      expect(deleteFromStream.mock.calls.filter(([uid]) => uid === row.cloudflareStreamUid)).toHaveLength(1);
      expect(await statusOf(row.id)).toBe("deleted");
    }
  });

  it("two simultaneous failing runs count one attempt per video and set one lease", async () => {
    const target = await video(vendorA);
    await enteredDeletingAt(target.id, new Date(t0.getTime() - 2 * HOUR));
    deleteFromStream.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      throw new CloudflareStreamError("network");
    });
    await Promise.all([run(0), run(0), run(0)]);
    expect(deleteFromStream).toHaveBeenCalledTimes(1);
    expect(await retryRow(target.id)).toMatchObject({ attempts: 1, nextAttemptAt: new Date(t0.getTime() + HOUR) });
  });

  it("a run that is still in flight holds a lease, so a later run does not repeat the call", async () => {
    const target = await video(vendorA);
    await enteredDeletingAt(target.id, new Date(t0.getTime() - 2 * HOUR));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    deleteFromStream.mockImplementationOnce(async () => {
      entered();
      await gate;
      return "deleted";
    });

    const inFlight = run(0);
    await started;
    expect(await retryRow(target.id)).toMatchObject({ attempts: 1, nextAttemptAt: new Date(t0.getTime() + VIDEO_DELETE_RETRY_LEASE_MS) });
    expect(countOf(await run(60_000))).toBe(0);
    release();
    expect(await inFlight).toMatchObject({ deleted: 1 });
    expect(deleteFromStream).toHaveBeenCalledTimes(1);
  });

  it("an interrupted attempt is retried only after its lease expires", async () => {
    const target = await video(vendorA);
    await enteredDeletingAt(target.id, new Date(t0.getTime() - 2 * HOUR));
    await db.videoDeletionRetry.create({
      data: { vendorId: vendorA, videoId: target.id, attempts: 1, nextAttemptAt: new Date(t0.getTime() + VIDEO_DELETE_RETRY_LEASE_MS) },
    });
    expect(countOf(await run(VIDEO_DELETE_RETRY_LEASE_MS - 1))).toBe(0);
    expect(await run(VIDEO_DELETE_RETRY_LEASE_MS)).toMatchObject({ attempted: 1, deleted: 1 });
    expect(deleteFromStream).toHaveBeenCalledTimes(1);
  });
});

describe("A9-06 review fixes", () => {
  async function singleConnectionClient(timeZone: string) {
    const url = new URL(process.env.DATABASE_URL ?? "");
    url.searchParams.set("connection_limit", "1");
    const client = new PrismaClient({ datasources: { db: { url: url.toString() } } });
    await client.$executeRawUnsafe(`SET TIME ZONE '${timeZone}'`);
    return client;
  }

  function manualDelete(target: { id: string; title: string }) {
    return permanentlyDeleteVideo({ db, vendorId: vendorA, videoId: target.id, confirmTitle: target.title, acquireLease: true, deleteFromStream });
  }

  function gate() {
    let release!: () => void;
    const open = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    return { release, open, entered, started };
  }

  it("keeps the lease at 15 minutes and stores UTC timestamps when the DB session is not in UTC (MINOR-1)", async () => {
    const target = await video(vendorA);
    await enteredDeletingAt(target.id, new Date(t0.getTime() - 2 * HOUR));
    const taipei = await singleConnectionClient("Asia/Taipei");
    try {
      let seen: { nextAttemptAt: Date; lastAttemptAt: Date | null; leaseUntil: Date | null } | null = null;
      deleteFromStream.mockImplementationOnce(async () => {
        seen = await db.videoDeletionRetry.findFirstOrThrow({ where: { videoId: target.id } });
        return "deleted";
      });
      const summary = await runVideoDeletionRetry({ db: taipei, now: at(0), deleteFromStream, vendorIds: [vendorA] });
      expect(summary).toMatchObject({ attempted: 1, deleted: 1 });
      expect(seen).toMatchObject({
        lastAttemptAt: t0,
        nextAttemptAt: new Date(t0.getTime() + VIDEO_DELETE_RETRY_LEASE_MS),
        leaseUntil: new Date(t0.getTime() + VIDEO_DELETE_RETRY_LEASE_MS),
      });
    } finally {
      await taipei.$disconnect();
    }
  });

  it("a merchant retry backs off while the scheduler holds the lease (MINOR-2)", async () => {
    const target = await video(vendorA);
    await enteredDeletingAt(target.id, new Date(t0.getTime() - 2 * HOUR));
    const g = gate();
    deleteFromStream.mockImplementationOnce(async () => {
      g.entered();
      await g.open;
      return "deleted";
    });
    const scheduled = run(0);
    await g.started;
    await expect(manualDelete(target)).resolves.toEqual({ ok: false, reason: "in_progress" });
    expect(deleteFromStream).toHaveBeenCalledTimes(1);
    g.release();
    expect(await scheduled).toMatchObject({ deleted: 1 });
    expect(deleteFromStream).toHaveBeenCalledTimes(1);
  });

  it("the scheduler skips a video while a merchant retry holds the lease, and the lease is released afterwards (MINOR-2)", async () => {
    const target = await video(vendorA);
    await enteredDeletingAt(target.id, new Date(t0.getTime() - 2 * HOUR));
    await db.videoDeletionRetry.create({ data: { vendorId: vendorA, videoId: target.id, nextAttemptAt: new Date(Date.now() - 60_000) } });
    const runNow = () => runVideoDeletionRetry({ db, deleteFromStream, vendorIds: [vendorA] });
    const g = gate();
    deleteFromStream.mockImplementationOnce(async () => {
      g.entered();
      await g.open;
      throw new CloudflareStreamError("network");
    });
    const manual = manualDelete(target);
    await g.started;
    expect(await retryRow(target.id)).toMatchObject({ attempts: 0 });
    expect((await retryRow(target.id))?.leaseUntil).toBeInstanceOf(Date);

    expect(await runNow()).toMatchObject({ scanned: 0, attempted: 0 });
    expect(deleteFromStream).toHaveBeenCalledTimes(1);

    g.release();
    await expect(manual).resolves.toMatchObject({ ok: false, reason: "provider_failed" });
    expect((await retryRow(target.id))?.leaseUntil).toBeNull();
    expect(await runNow()).toMatchObject({ attempted: 1, deleted: 1 });
  });

  it("a manual retry and a scheduled run started together call Cloudflare once", async () => {
    deleteFromStream.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return "deleted";
    });
    // 兩邊都用真實時鐘（NIT-B），重複幾輪讓兩種先後順序都有機會出現。
    for (let round = 0; round < 5; round += 1) {
      deleteFromStream.mockClear();
      const target = await video(vendorA);
      await enteredDeletingAt(target.id, new Date(Date.now() - 2 * HOUR));
      const [manual, scheduled] = await Promise.all([
        manualDelete(target),
        runVideoDeletionRetry({ db, deleteFromStream, vendorIds: [vendorA] }),
      ]);
      expect(deleteFromStream).toHaveBeenCalledTimes(1);
      expect(await statusOf(target.id)).toBe("deleted");
      expect(manual.ok || scheduled.deleted === 1).toBe(true);
      if (!manual.ok) expect(manual).toEqual({ ok: false, reason: "in_progress" });
      expect(await retryRow(target.id)).toBeNull();
    }
  });

  it("a merchant retry that reaches the lease after the scheduler already finished does not call Cloudflare again or leave a retry row (MINOR-A)", async () => {
    const target = await video(vendorA);
    await enteredDeletingAt(target.id, new Date(Date.now() - 2 * HOUR));
    const g = gate();
    deleteFromStream.mockImplementationOnce(async () => {
      g.entered();
      await g.open;
      return "deleted";
    });
    // 手動的 step 1 完成後，停在取租約之前。
    const hold = gate();
    const manualDb = new Proxy(db, {
      get(source, property) {
        if (property === "$executeRaw") {
          return async (...args: unknown[]) => {
            hold.entered();
            await hold.open;
            return (source.$executeRaw as unknown as (...rest: unknown[]) => Promise<number>)(...args);
          };
        }
        const value = Reflect.get(source, property, source);
        return typeof value === "function" ? value.bind(source) : value;
      },
    });
    const scheduled = runVideoDeletionRetry({ db, deleteFromStream, vendorIds: [vendorA] });
    await g.started;
    const manual = permanentlyDeleteVideo({ db: manualDb, vendorId: vendorA, videoId: target.id, confirmTitle: target.title, acquireLease: true, deleteFromStream });
    await hold.started;
    g.release();
    expect(await scheduled).toMatchObject({ deleted: 1 });
    hold.release();

    await expect(manual).resolves.toEqual({ ok: true, alreadyDeleted: true, provider: "skipped" });
    expect(deleteFromStream).toHaveBeenCalledTimes(1);
    expect(await retryRow(target.id)).toBeNull();
  });

  it("only releases the lease it holds (NIT-A)", async () => {
    const target = await video(vendorA);
    await db.videoDeletionRetry.create({ data: { vendorId: vendorA, videoId: target.id, nextAttemptAt: t0 } });
    const takenOver = new Date(Date.now() + HOUR);
    const g = gate();
    deleteFromStream.mockImplementationOnce(async () => {
      g.entered();
      await g.open;
      throw new CloudflareStreamError("network");
    });
    const manual = manualDelete(target);
    await g.started;
    // 手動超時、租約被別人接手：改成另一個到期時間。
    await db.videoDeletionRetry.updateMany({ where: { videoId: target.id }, data: { leaseUntil: takenOver } });
    g.release();
    await manual;
    expect((await retryRow(target.id))?.leaseUntil).toEqual(takenOver);
  });

  it("does not alert about missing configuration when no video is waiting (NIT-D)", async () => {
    expect(await run(0, { providerConfigured: false })).toMatchObject({ skippedReason: "not_configured", scanned: 0 });
    expect(monitoring.capture).not.toHaveBeenCalled();
  });

  it("the per-run error alert carries error kinds and counts only (NIT-E)", async () => {
    const first = await video(vendorA);
    const second = await video(vendorA);
    for (const row of [first, second]) await enteredDeletingAt(row.id, new Date(t0.getTime() - 2 * HOUR));
    const broken = new Proxy(db, {
      get(source, property) {
        if (property === "videoDeletionRetry") {
          return { ...source.videoDeletionRetry, createMany: async () => { throw Object.assign(new Error("secret detail"), { code: "P2034" }); } };
        }
        const value = Reflect.get(source, property, source);
        return typeof value === "function" ? value.bind(source) : value;
      },
    });
    expect(await run(0, { db: broken })).toMatchObject({ errors: 2, attempted: 0 });
    expect(monitoring.capture).toHaveBeenCalledTimes(1);
    const [error, context, options] = monitoring.capture.mock.calls[0];
    expect(context).toEqual({ source: "video_deletion_retry_job", operation: "retry", status: "P2034:2" });
    expect(options).toEqual({ level: "warning", fingerprint: ["video-delete-retry-errors"] });
    expect(JSON.stringify([error.message, context])).not.toContain("secret detail");
  });

  it("a configuration error on the last allowed attempt is refunded back to five and never exhausts (NIT-C)", async () => {
    const target = await video(vendorA);
    await db.videoDeletionRetry.create({
      data: { vendorId: vendorA, videoId: target.id, attempts: VIDEO_DELETE_RETRY_MAX_ATTEMPTS - 1, nextAttemptAt: t0 },
    });
    deleteFromStream.mockRejectedValue(new CloudflareStreamError("configuration"));
    expect(await run(0)).toMatchObject({ exhausted: 0, skipped: 1 });
    expect(await retryRow(target.id)).toMatchObject({ attempts: VIDEO_DELETE_RETRY_MAX_ATTEMPTS - 1, exhaustedAt: null, leaseUntil: null });
    expect(monitoring.capture).not.toHaveBeenCalled();
  });

  it("an expired lease no longer blocks a merchant retry, and an exhausted video can still be retried by hand", async () => {
    const target = await video(vendorA);
    await db.videoDeletionRetry.create({
      data: { vendorId: vendorA, videoId: target.id, attempts: VIDEO_DELETE_RETRY_MAX_ATTEMPTS, nextAttemptAt: t0, exhaustedAt: t0, leaseUntil: new Date(Date.now() - 60_000) },
    });
    await expect(manualDelete(target)).resolves.toMatchObject({ ok: true, alreadyDeleted: false });
    expect(await retryRow(target.id)).toBeNull();
  });

  it("sends the exhausted alert with a fixed fingerprint (MINOR-3)", async () => {
    const target = await video(vendorA);
    await db.videoDeletionRetry.create({
      data: { vendorId: vendorA, videoId: target.id, attempts: VIDEO_DELETE_RETRY_MAX_ATTEMPTS - 1, nextAttemptAt: t0 },
    });
    deleteFromStream.mockRejectedValue(new CloudflareStreamError("network"));
    expect(await run(0)).toMatchObject({ exhausted: 1 });
    expect(monitoring.capture).toHaveBeenCalledTimes(1);
    expect(monitoring.capture.mock.calls[0][2]).toEqual({ level: "error", fingerprint: ["video-delete-retry-exhausted"] });
    // 事件只有固定文字與分類，不含商家、影片 ID 或標題。
    const [error, context] = monitoring.capture.mock.calls[0];
    expect(JSON.stringify({ message: (error as Error).message, context })).not.toMatch(new RegExp(`${vendorA}|${target.id}|${target.title}`));
  });

  it("reports the exhausted event only once per video, even if a later manual retry fails (A10-08)", async () => {
    const target = await video(vendorA);
    await db.videoDeletionRetry.create({
      data: { vendorId: vendorA, videoId: target.id, attempts: VIDEO_DELETE_RETRY_MAX_ATTEMPTS - 1, nextAttemptAt: t0 },
    });
    deleteFromStream.mockRejectedValue(new CloudflareStreamError("network"));
    expect(await run(0)).toMatchObject({ exhausted: 1 });
    expect(await run(48 * HOUR)).toMatchObject({ attempted: 0 });
    expect(monitoring.capture).toHaveBeenCalledTimes(1);
  });

  it("shows the exhausted state only to the owning vendor and clears it after a successful manual retry (A10-08)", async () => {
    const target = await video(vendorA);
    const other = await video(vendorB);
    const healthy = await video(vendorA);
    await db.videoDeletionRetry.createMany({
      data: [
        { vendorId: vendorA, videoId: target.id, attempts: VIDEO_DELETE_RETRY_MAX_ATTEMPTS, nextAttemptAt: t0, exhaustedAt: t0 },
        { vendorId: vendorB, videoId: other.id, attempts: VIDEO_DELETE_RETRY_MAX_ATTEMPTS, nextAttemptAt: t0, exhaustedAt: t0 },
        { vendorId: vendorA, videoId: healthy.id, attempts: 2, nextAttemptAt: t0 },
      ],
    });
    const ids = [target.id, other.id, healthy.id];
    expect([...(await findExhaustedDeletionVideoIds(db, vendorA, ids))]).toEqual([target.id]);
    expect([...(await findExhaustedDeletionVideoIds(db, vendorB, ids))]).toEqual([other.id]);
    expect((await findExhaustedDeletionVideoIds(db, vendorA, [])).size).toBe(0);

    // 手動重試仍失敗：提示還在。
    deleteFromStream.mockRejectedValueOnce(new CloudflareStreamError("network"));
    await expect(manualDelete(target)).resolves.toMatchObject({ ok: false });
    expect([...(await findExhaustedDeletionVideoIds(db, vendorA, ids))]).toEqual([target.id]);

    // 手動重試成功：影片與重試紀錄都清掉，提示消失。
    await expect(manualDelete(target)).resolves.toMatchObject({ ok: true });
    expect((await findExhaustedDeletionVideoIds(db, vendorA, ids)).size).toBe(0);
  });

  it("does not claim, count an attempt or mark exhausted when Cloudflare is not configured (MINOR-4)", async () => {
    const target = await video(vendorA);
    await enteredDeletingAt(target.id, new Date(t0.getTime() - 2 * HOUR));
    for (let day = 0; day < 10; day += 1) {
      expect(await run(day * 24 * HOUR, { providerConfigured: false })).toMatchObject({ skippedReason: "not_configured", scanned: 1, attempted: 0 });
    }
    expect(deleteFromStream).not.toHaveBeenCalled();
    expect(await retryRow(target.id)).toBeNull();
    expect(monitoring.capture).toHaveBeenCalledTimes(10);
    expect(monitoring.capture.mock.calls[0][2]).toEqual({ level: "warning", fingerprint: ["video-delete-retry-not-configured"] });
  });

  it("a configuration error from the provider layer refunds the attempt and never exhausts the video (MINOR-4)", async () => {
    const target = await video(vendorA);
    await enteredDeletingAt(target.id, new Date(t0.getTime() - 2 * HOUR));
    deleteFromStream.mockRejectedValue(new CloudflareStreamError("configuration"));
    for (let day = 0; day < VIDEO_DELETE_RETRY_MAX_ATTEMPTS + 2; day += 1) {
      expect(await run(day * 24 * HOUR)).toMatchObject({ exhausted: 0, failed: 0 });
    }
    expect(await retryRow(target.id)).toMatchObject({ attempts: 0, exhaustedAt: null, leaseUntil: null, lastErrorCode: "configuration" });
    expect(await db.auditLog.count({ where: { targetId: target.id } })).toBe(0);
    expect(await statusOf(target.id)).toBe("deleting");
  });

  it("clears the retry row and reports skipped when the video was deleted by someone else after the scan (NIT-1)", async () => {
    const target = await video(vendorA);
    await enteredDeletingAt(target.id, new Date(t0.getTime() - 2 * HOUR));
    deleteFromStream.mockImplementationOnce(async () => {
      await db.video.update({ where: { id: target.id }, data: { status: "deleted" } });
      return "deleted";
    });
    expect(await run(0)).toMatchObject({ attempted: 0, deleted: 0, skipped: 1 });
    expect(await retryRow(target.id)).toBeNull();
    expect(await db.auditLog.count({ where: { targetId: target.id } })).toBe(0);
  });
});
