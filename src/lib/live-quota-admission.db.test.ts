import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A12-05 on the disposable PostgreSQL database: admission renewals run Read
// Committed and only extend their own unexpired row, while first entries keep
// the viewer cap (A14-08: Read Committed under each Live's seat advisory lock,
// no longer Serializable). Vendors, Lives and viewer sessions are real;
// the route runs end to end. Synthetic: monitoring (recorded, never sent),
// and rate limiting lets everything through except where a test switches on
// the real in-memory limiter. No provider, e-mail or LINE call.
/**
 * A15-04 review MINOR-2: an explicit pool size for this file, instead of
 * Prisma's default (physical CPUs × 2 + 1, about 9 on a developer machine),
 * so local runs and CI get the same pool, and it exceeds what any race below
 * holds at once (MAJOR-1: lock holder + pg_locks poller + 6 entries' reads +
 * the other Live's entry). Set before the shared client is created.
 */
const LIVE_ADMISSION_DB_TEST_CONNECTION_LIMIT = vi.hoisted(() => {
  const limit = 20;
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set("connection_limit", String(limit));
  process.env.DATABASE_URL = url.toString();
  return limit;
});
const limiter = vi.hoisted(() => ({ real: false }));
vi.mock("@/lib/rate-limit", async (original) => {
  const actual = await original<typeof import("@/lib/rate-limit")>();
  return {
    ...actual,
    checkRateLimit: vi.fn((...args: Parameters<typeof actual.checkRateLimit>) => (
      limiter.real ? actual.checkRateLimit(...args) : Promise.resolve(null)
    )),
    // A14-02: renewals check their three limits as one batch.
    checkRateLimits: vi.fn((...args: Parameters<typeof actual.checkRateLimits>) => (
      limiter.real ? actual.checkRateLimits(...args) : Promise.resolve(null)
    )),
  };
});
vi.mock("@/lib/monitoring", async (original) => ({
  ...await original<typeof import("@/lib/monitoring")>(),
  captureOperationalError: vi.fn(),
}));

import { POST } from "@/app/api/live-admission/route";
import { getDb } from "@/lib/db";
import {
  admitLiveViewer,
  hashLiveViewerToken,
  LIVE_ADMISSION_SEAT_LOCK_TIMEOUT_MS,
  LIVE_ADMISSION_SEAT_TIMEOUT_MS,
  liveAdmissionSeatLockKey,
  liveAdmissionSeatQueueCountForTests,
  liveAdmissionSeatQueueWaitersForTests,
  liveViewerSessionCookieName,
} from "@/lib/live-quota-admission";
import { captureOperationalError } from "@/lib/monitoring";
import { resetOperationalErrorThrottleForTests } from "@/lib/operational-error-throttle";
import { resetInMemoryRateLimitForTests } from "@/lib/rate-limit";
import { createLiveViewerPass, liveViewerPassCookieName } from "@/lib/live-viewer-pass";

const db = getDb();
const vendorIds: string[] = [];
const MINUTE = 60_000;
const APP_URL = "https://admission-renewal.example.test";
const fromNow = (ms: number) => new Date(Date.now() + ms);

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "admission-renewal-disposable-secret-longer-than-32-bytes");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", APP_URL);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  limiter.real = false;
  vi.mocked(captureOperationalError).mockClear();
  resetOperationalErrorThrottleForTests();
  await db.vendor.deleteMany({ where: { id: { in: vendorIds.splice(0) } } });
});

/** A publish-ready VOD Live playing now (started 10 minutes ago, one hour long) with a viewer cap. */
async function playingLive(maxConcurrentViewers: number) {
  const key = randomUUID().slice(0, 12);
  const vendor = await db.vendor.create({
    data: { name: `續期測試 ${key}`, slug: `renewal-${key}`, email: `vendor-${key}@example.test`, timezone: "Asia/Taipei" },
  });
  vendorIds.push(vendor.id);
  const form = await db.registrationForm.create({
    data: {
      vendorId: vendor.id,
      name: "報名表",
      slug: `renewal-form-${key}`,
      headline: "報名",
      fields: [{ key: "name", label: "姓名", type: "text", required: true }, { key: "email", label: "Email", type: "email", required: true }],
    },
  });
  const video = await db.video.create({
    data: { vendorId: vendor.id, title: "預錄影片", sourceType: "url", videoUrl: "https://media.example.test/renewal.m3u8", durationSec: 3_600, status: "ready" },
  });
  const confirmation = await db.messageTemplate.create({
    data: { vendorId: vendor.id, name: "報名成功", channel: "email", trigger: "registration_confirmed", subject: "報名成功 {{live_title}}", body: "{{name}} {{live_url}}\n{{unsubscribe_url}}", isActive: true },
  });
  const live = await db.live.create({
    data: {
      vendorId: vendor.id,
      formId: form.id,
      videoId: video.id,
      messageTemplateId: confirmation.id,
      title: "續期測試直播",
      slug: `renewal-live-${key}`,
      scheduledAt: fromNow(-10 * MINUTE),
      status: "scheduled",
      streamMode: "vod",
      quotaPolicy: { version: 1, affiliateMode: "enabled", maxConcurrentViewers },
    },
  });
  return { vendorId: vendor.id, liveId: live.id };
}

type Live = Awaited<ReturnType<typeof playingLive>>;

async function admit(live: Live, cookies: string[] = [], signal?: AbortSignal) {
  const response = await POST(new Request(`${APP_URL}/api/live-admission`, {
    method: "POST",
    ...(signal ? { signal } : {}),
    headers: {
      "content-type": "application/json",
      origin: APP_URL,
      "x-celebratedeal-client": "web",
      ...(cookies.length > 0 ? { cookie: cookies.join("; ") } : {}),
    },
    body: JSON.stringify(live),
  }));
  const body = await response.json() as { retryable?: boolean };
  const setCookies = response.headers.getSetCookie().map((header) => header.split(";")[0]!);
  return {
    status: response.status,
    retryable: body.retryable,
    // The admission and pass cookies it set, as the browser sends them back.
    cookies: setCookies.filter((cookie) => !cookie.endsWith("=")),
    clearedPass: setCookies.includes(`${liveViewerPassCookieName(live.liveId)}=`),
  };
}

/**
 * Opens the connection pool before a race (review m-3). On a cold pool, every
 * racing request opens its own PostgreSQL connection at the same moment, and
 * the Docker Desktop port forward on a developer machine now and then fails
 * one of those connects (Prisma P1001, answered as a retryable 500). The race
 * is about admission transactions, not about opening connections.
 */
async function warmConnectionPool(connections: number) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await Promise.all(Array.from({ length: connections }, () => db.$queryRaw`SELECT 1 AS opened FROM pg_sleep(0.05)`));
      return;
    } catch (error) {
      if (attempt >= 3 || (error as { code?: unknown }).code !== "P1001") throw error;
    }
  }
}

/** Polls `condition` every 10 ms until it holds; fails after `timeoutMs`. */
async function waitFor(condition: () => Promise<boolean>, timeoutMs = 1_500) {
  const deadline = performance.now() + timeoutMs;
  while (!(await condition())) {
    if (performance.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Codes of the unexpected errors the route reported (and answered as a retryable 500). */
const reportedErrorCodes = () => vi.mocked(captureOperationalError).mock.calls
  .map(([error]) => String((error as { code?: unknown } | null)?.code ?? (error as Error | null)?.name));

/**
 * A15-04 review MINOR-2: every reported error with the first 120 characters of
 * its message, shown only when an assertion on the reported codes fails, so a
 * stray P2028 tells whether the transaction could not start within `maxWait`
 * or ran past its `timeout`. Synthetic data only: no id or cookie is in them.
 */
const reportedDetails = () => `reported: ${JSON.stringify(vi.mocked(captureOperationalError).mock.calls.map(([error, context]) => ({
  code: String((error as { code?: unknown } | null)?.code ?? (error as Error | null)?.name),
  status: (context as { status?: unknown } | undefined)?.status,
  message: String((error as Error | null)?.message ?? "").slice(0, 400),
})))}`;

/** Codes of the errors the route answered as an unexpected, retryable 500 (not a busy pool). */
const reportedFailures = () => vi.mocked(captureOperationalError).mock.calls
  .filter(([, context]) => (context as { status?: unknown } | undefined)?.status !== "busy")
  .map(([error]) => String((error as { code?: unknown } | null)?.code ?? (error as Error | null)?.name));

const tokenOf = (live: Live, cookies: string[]) => cookies
  .find((cookie) => cookie.startsWith(`${liveViewerSessionCookieName(live.liveId)}=`))!
  .split("=")[1]!;

function sessionOf(token: string) {
  return db.liveViewerSession.findUniqueOrThrow({ where: { tokenHash: hashLiveViewerToken(token) } });
}

function activeSessions(live: Live) {
  return db.liveViewerSession.count({ where: { ...live, expiresAt: { gt: new Date() } } });
}

describe("admission renewals on PostgreSQL (A12-05)", () => {
  it("keeps renewing an admitted viewer while new viewers race for the last seats, and never exceeds the cap", async () => {
    const live = await playingLive(3);
    const first = await admit(live);
    expect(first.status).toBe(200);
    const token = tokenOf(live, first.cookies);
    const before = await sessionOf(token);
    await warmConnectionPool(16);

    const [renewals, entries] = await Promise.all([
      Promise.all(Array.from({ length: 8 }, () => admit(live, first.cookies))),
      Promise.all(Array.from({ length: 6 }, () => admit(live))),
    ]);

    // Renewals never conflict with the first entries (nor wait for their seat lock): all of them keep playing.
    expect(renewals.map((renewal) => renewal.status)).toEqual(Array.from({ length: 8 }, () => 200));
    expect(renewals.every((renewal) => tokenOf(live, renewal.cookies) === token)).toBe(true);
    // At most the two free seats go to new viewers; the rest are refused or told to retry.
    const admitted = entries.filter((entry) => entry.status === 200);
    expect(admitted.length).toBeLessThanOrEqual(2);
    // No unexpected error: a 500 here would show its Prisma code (review m-3).
    expect(reportedErrorCodes()).toEqual([]);
    for (const entry of entries.filter((candidate) => candidate.status !== 200)) {
      expect([[429, false], [503, true]]).toContainEqual([entry.status, entry.retryable]);
    }
    expect(await activeSessions(live)).toBeLessThanOrEqual(3);
    const after = await sessionOf(token);
    expect(after.id).toBe(before.id);
    expect(after.expiresAt.getTime()).toBeGreaterThanOrEqual(before.expiresAt.getTime());
  });

  it("does not let a renewal revive its own expired session past a full Live", async () => {
    const live = await playingLive(3);
    const viewer = await admit(live);
    expect((await admit(live)).status).toBe(200);
    expect((await admit(live)).status).toBe(200);
    // The viewer's row expires (it stopped renewing); a new viewer takes the freed seat.
    await db.liveViewerSession.update({ where: { tokenHash: hashLiveViewerToken(tokenOf(live, viewer.cookies)) }, data: { expiresAt: fromNow(-1_000) } });
    expect((await admit(live)).status).toBe(200);

    // Its pass is still signed and unexpired, but the session row is not: a counted first entry, refused.
    const renewal = await admit(live, viewer.cookies);
    expect(renewal).toMatchObject({ status: 429, retryable: false });
    expect(await activeSessions(live)).toBe(3);
    expect((await sessionOf(tokenOf(live, viewer.cookies))).expiresAt.getTime()).toBeLessThan(Date.now());
  });

  it("revives that expired session, keeping its token, once a seat is free", async () => {
    const live = await playingLive(2);
    const viewer = await admit(live);
    const token = tokenOf(live, viewer.cookies);
    await db.liveViewerSession.update({ where: { tokenHash: hashLiveViewerToken(token) }, data: { expiresAt: fromNow(-1_000) } });

    const renewal = await admit(live, viewer.cookies);
    expect(renewal.status).toBe(200);
    expect(tokenOf(live, renewal.cookies)).toBe(token);
    expect((await sessionOf(token)).expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(await db.liveViewerSession.count({ where: live })).toBe(1);
  });

  it("never extends another Live's or another vendor's session through a renewal", async () => {
    const ownLive = await playingLive(5);
    const otherLive = await playingLive(5);
    const viewer = await admit(ownLive);
    const token = tokenOf(ownLive, viewer.cookies);
    const own = await sessionOf(token);
    // A correctly signed pass for the other Live that names this viewer's own session and token.
    const crafted = [
      `${liveViewerSessionCookieName(otherLive.liveId)}=${token}`,
      `${liveViewerPassCookieName(otherLive.liveId)}=${createLiveViewerPass({
        ...otherLive, viewerSessionId: own.id, admissionToken: token, sessionExpiresAt: fromNow(60_000),
      })}`,
    ];

    const response = await admit(otherLive, crafted);

    // The renewal finds no row of that Live: it becomes a first entry there with a new session and token.
    expect(response.status).toBe(200);
    expect(tokenOf(otherLive, response.cookies)).not.toBe(token);
    expect(await db.liveViewerSession.count({ where: otherLive })).toBe(1);
    const unchanged = await sessionOf(token);
    expect(unchanged.liveId).toBe(ownLive.liveId);
    expect(unchanged.expiresAt).toEqual(own.expiresAt);
  });
  it("does not extend a session that ended while its renewal was on the way, once its seat went to someone else (review m-1)", async () => {
    const live = await playingLive(2);
    const viewer = await admit(live);
    expect((await admit(live)).status).toBe(200);
    const token = tokenOf(live, viewer.cookies);
    const row = await sessionOf(token);
    // The viewer's row ended a moment ago; a new viewer takes the freed seat.
    const endedAt = fromNow(-200);
    await db.liveViewerSession.update({ where: { id: row.id }, data: { expiresAt: endedAt } });
    expect((await admit(live)).status).toBe(200);

    // The renewal started while the row was alive (its request time is before
    // the end) but reaches the database only now.
    const startedAt = new Date(endedAt.getTime() - 300);
    await expect(admitLiveViewer(db, { ...live, token, renewal: { viewerSessionId: row.id }, now: startedAt, clock: () => new Date() }))
      .rejects.toMatchObject({ code: "renewal_session_missing" });
    expect((await sessionOf(token)).expiresAt).toEqual(endedAt);

    // The route then counts it as a first entry: the Live is full, so it is refused.
    expect(await admit(live, viewer.cookies)).toMatchObject({ status: 429, retryable: false, clearedPass: true });
    expect(await activeSessions(live)).toBe(2);
  });

  it("lets a viewer whose session is about to end keep its seat when it is its own (review m-1)", async () => {
    const live = await playingLive(2);
    const viewer = await admit(live);
    expect((await admit(live)).status).toBe(200);
    const token = tokenOf(live, viewer.cookies);
    // Within the safety margin: not extended as a holder, but its own seat is not counted against it.
    await db.liveViewerSession.update({ where: { tokenHash: hashLiveViewerToken(token) }, data: { expiresAt: fromNow(2_000) } });

    const renewal = await admit(live, viewer.cookies);

    expect(renewal.status).toBe(200);
    expect(tokenOf(live, renewal.cookies)).toBe(token);
    expect((await sessionOf(token)).expiresAt.getTime()).toBeGreaterThan(Date.now() + 60_000);
    expect(await activeSessions(live)).toBe(2);
  });

  it("refuses a renewal at once when the Live has just ended, clearing the pass and not extending the row (review m-5)", async () => {
    const live = await playingLive(3);
    const viewer = await admit(live);
    const before = await sessionOf(tokenOf(live, viewer.cookies));
    await db.live.update({ where: { id: live.liveId }, data: { status: "ended", endedAt: new Date(), replayEnabled: false } });

    const renewal = await admit(live, viewer.cookies);

    expect(renewal).toMatchObject({ status: 404, retryable: false, clearedPass: true });
    expect((await sessionOf(tokenOf(live, viewer.cookies))).expiresAt).toEqual(before.expiresAt);
  });

  it("refuses a renewal at once when the vendor's entitlement has just been revoked (review m-5)", async () => {
    const live = await playingLive(3);
    const viewer = await admit(live);
    const before = await sessionOf(tokenOf(live, viewer.cookies));
    await db.vendorUsageLimit.create({ data: { vendorId: live.vendorId, entitlementStatus: "revoked", resetAt: fromNow(30 * 24 * 60 * MINUTE) } });

    const renewal = await admit(live, viewer.cookies);

    expect(renewal).toMatchObject({ status: 429, retryable: false, clearedPass: true });
    expect((await sessionOf(tokenOf(live, viewer.cookies))).expiresAt).toEqual(before.expiresAt);
  });

  it("holds one session to 12 renewals a minute with the real in-memory limiter, keeping its seat and cookies (review m-5)", async () => {
    vi.stubEnv("RATE_LIMIT_PROVIDER", "memory");
    resetInMemoryRateLimitForTests();
    limiter.real = true;
    const live = await playingLive(3);
    const viewer = await admit(live);
    const other = await admit(live);

    for (let renewal = 0; renewal < 12; renewal += 1) {
      expect((await admit(live, viewer.cookies)).status).toBe(200);
    }
    const limited = await admit(live, viewer.cookies);

    expect(limited).toMatchObject({ status: 429, retryable: true, clearedPass: false, cookies: [] });
    expect((await sessionOf(tokenOf(live, viewer.cookies))).expiresAt.getTime()).toBeGreaterThan(Date.now());
    // Another viewer of the same network keeps renewing; the seats are unchanged.
    expect((await admit(live, other.cookies)).status).toBe(200);
    expect(await activeSessions(live)).toBe(2);
  });
});

/** Holds `live`'s seat lock in a transaction of its own, as a slow first entry would, until released. */
async function holdSeatLock(live: Live) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let acquired!: () => void;
  const ready = new Promise<void>((resolve) => { acquired = resolve; });
  const holder = db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${liveAdmissionSeatLockKey(live.vendorId, live.liveId)}, 0))`;
    acquired();
    await released;
  }, { timeout: 30_000 });
  await ready;
  return async () => {
    release();
    await holder;
  };
}

describe("first entries under each Live's seat lock on PostgreSQL (A14-08)", () => {
  it("runs on the explicit pool size this file sets, not Prisma's per-machine default (A15-04 review MINOR-2)", async () => {
    await warmConnectionPool(LIVE_ADMISSION_DB_TEST_CONNECTION_LIMIT);
    const [row] = await db.$queryRaw<Array<{ open: bigint }>>`SELECT count(*) AS open FROM pg_stat_activity WHERE datname = current_database() AND backend_type = 'client backend'`;
    expect(Number(row!.open)).toBeGreaterThanOrEqual(LIVE_ADMISSION_DB_TEST_CONNECTION_LIMIT);
  });

  it("admits exactly N of 3N simultaneous first entries on each of two Lives, refusing the rest as full", async () => {
    const seats = 10;
    const lives = await Promise.all([playingLive(seats), playingLive(seats)]);
    await warmConnectionPool(16);

    const bursts = await Promise.all(lives.map((live) => Promise.all(Array.from({ length: 3 * seats }, () => admit(live)))));

    for (const [index, live] of lives.entries()) {
      const burst = bursts[index]!;
      // Never more than N, and no conflict ever surfaces as a 500 (it would be reported below).
      expect(burst.filter((entry) => entry.status === 200).length).toBeLessThanOrEqual(seats);
      for (const entry of burst.filter((candidate) => candidate.status !== 200)) {
        expect([[429, false], [503, true]]).toContainEqual([entry.status, entry.retryable]);
      }
      // A retryable answer (a busy pool on a slow machine) is retried like the viewer page does:
      // exactly N seats end up taken, none lost, none oversold.
      let admitted = burst.filter((entry) => entry.status === 200).length;
      const retryable = burst.filter((entry) => entry.status === 503).length;
      for (let retry = 0; retry < retryable; retry += 1) {
        const retried = await admit(live);
        expect([200, 429]).toContain(retried.status);
        if (retried.status === 200) admitted += 1;
      }
      expect(admitted).toBe(seats);
      expect(await activeSessions(live)).toBe(seats);
      expect(await db.liveViewerSession.count({ where: live })).toBe(seats);
    }
    // No unexpected error (a 500): on a slow machine at most a busy pool (A13-09) or a busy
    // seat (lock or in-memory queue wait), each reported as busy and answered with a retryable 503.
    expect(reportedFailures()).toEqual([]);
    expect(reportedErrorCodes().every((code) => ["P2028", "P2024", "LOCK_TIMEOUT", "QUEUE_TIMEOUT", "QUEUE_FULL"].includes(code))).toBe(true);
  });

  it("answers a first entry that waits past the lock timeout with a retryable 503, while another Live admits at once", async () => {
    const [busyLive, otherLive] = await Promise.all([playingLive(5), playingLive(5)]);
    // A15-04 review MINOR-2: more than this test ever holds at once (lock holder, the busy
    // entry's seat transaction, the pg_locks check, the other Live's entry, the direct call).
    // PostgreSQL times lock_timeout on its wall clock: a database host whose clock steps back
    // (a Docker Desktop VM resyncing, ~1-2 s every half minute) stretches the real wait past the
    // 4 s transaction timeout, and the P2028 shown below then says "N ms passed" with N > 4000.
    await warmConnectionPool(8);
    const releaseLock = await holdSeatLock(busyLive);
    let busy: Awaited<ReturnType<typeof admit>>;
    let other: Awaited<ReturnType<typeof admit>>;
    let busyElapsedMs: number;
    let busyDoneAt: number;
    let otherDoneAt: number;
    try {
      const started = performance.now();
      const busyEntry = admit(busyLive).then((result) => {
        busyDoneAt = performance.now();
        busyElapsedMs = busyDoneAt - started;
        return result;
      });
      // Review MINOR-2: the other Live starts only once the busy entry waits for the held lock
      // in the database, so the two never compete to open their transactions.
      await waitFor(async () => {
        const [row] = await db.$queryRaw<Array<{ waiting: bigint }>>`SELECT count(*) AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
        return Number(row!.waiting) === 1;
      });
      other = await admit(otherLive);
      otherDoneAt = performance.now();
      busy = await busyEntry;
      // The library answers the same wait as admission_busy.
      await expect(admitLiveViewer(db, busyLive)).rejects.toMatchObject({ code: "admission_busy" });
    } finally {
      await releaseLock();
    }

    // The waiting one gave up after the lock_timeout, kept its cookies and wrote nothing.
    expect(busy!, reportedDetails()).toMatchObject({ status: 503, retryable: true, clearedPass: false, cookies: [] });
    expect(busyElapsedMs!).toBeGreaterThanOrEqual(LIVE_ADMISSION_SEAT_LOCK_TIMEOUT_MS * 0.9);
    expect(busyElapsedMs!).toBeLessThan(LIVE_ADMISSION_SEAT_LOCK_TIMEOUT_MS + LIVE_ADMISSION_SEAT_TIMEOUT_MS);
    // Another Live (another vendor) never waits on this Live's lock nor in its queue. The lock
    // stays held until both answered, so waiting for it would have ended in a 503; queueing
    // behind the busy entry would have started only after it gave up. A15-04 (review NIT-4):
    // an order (it answered while the busy one still waited), not a fraction of the busy wait.
    expect(other!.status, reportedDetails()).toBe(200);
    expect(otherDoneAt!).toBeLessThan(busyDoneAt!);
    // Review MINOR-2: reported as a busy seat lock (throttled: once for both), not as an unexpected error.
    expect(reportedFailures(), reportedDetails()).toEqual([]);
    expect(reportedErrorCodes(), reportedDetails()).toEqual(["LOCK_TIMEOUT"]);
    expect(await db.liveViewerSession.count({ where: busyLive })).toBe(0);
    // Once the lock is free the same Live admits again.
    expect((await admit(busyLive)).status).toBe(200);
  });

  it("lets a viewer already holding its seat re-enter and renew at once while the Live's seat lock is held (review MINOR-3)", async () => {
    const live = await playingLive(5);
    const viewer = await admit(live);
    expect(viewer.status).toBe(200);
    const token = tokenOf(live, viewer.cookies);
    const before = await sessionOf(token);
    const admissionCookieOnly = viewer.cookies.filter((cookie) => cookie.startsWith(`${liveViewerSessionCookieName(live.liveId)}=`));
    await warmConnectionPool(4);
    const releaseLock = await holdSeatLock(live);
    let reentry: Awaited<ReturnType<typeof admit>> & { elapsedMs: number };
    let renewal: Awaited<ReturnType<typeof admit>> & { elapsedMs: number };
    try {
      const started = performance.now();
      // A reload without the pass (first entry), and a renewal with it.
      reentry = await admit(live, admissionCookieOnly).then((result) => ({ ...result, elapsedMs: performance.now() - started }));
      const renewedAt = performance.now();
      renewal = await admit(live, viewer.cookies).then((result) => ({ ...result, elapsedMs: performance.now() - renewedAt }));
    } finally {
      await releaseLock();
    }

    expect(reentry!.status).toBe(200);
    expect(renewal!.status).toBe(200);
    expect(tokenOf(live, reentry!.cookies)).toBe(token);
    expect(tokenOf(live, renewal!.cookies)).toBe(token);
    // Neither waited for the held lock: the lock is held throughout, so any wait for it lasts
    // the whole lock_timeout and answers 503. A15-04 (review NIT-4): that bound itself, not a
    // fraction of it, so a slow machine cannot fail it while it still catches every wait.
    expect(reentry!.elapsedMs).toBeLessThan(LIVE_ADMISSION_SEAT_LOCK_TIMEOUT_MS);
    expect(renewal!.elapsedMs).toBeLessThan(LIVE_ADMISSION_SEAT_LOCK_TIMEOUT_MS);
    expect((await sessionOf(token)).expiresAt.getTime()).toBeGreaterThan(before.expiresAt.getTime());
    expect(reportedErrorCodes()).toEqual([]);
    expect(await activeSessions(live)).toBe(1);
  });

  it("opens one transaction per first entry of a returning viewer: none before queueing when its cookie holds no seat (A15-04 NIT-A)", async () => {
    const live = await playingLive(5);
    const cookieOf = (cookies: string[]) => cookies.filter((cookie) => cookie.startsWith(`${liveViewerSessionCookieName(live.liveId)}=`));
    const viewer = await admit(live);
    const token = tokenOf(live, viewer.cookies);
    const spy = vi.spyOn(db, "$transaction");
    try {
      // A released cookie: no row any more. Only the seat transaction, with a new token.
      await db.liveViewerSession.deleteMany({ where: { tokenHash: hashLiveViewerToken(token) } });
      const released = await admit(live, cookieOf(viewer.cookies));
      expect(released.status).toBe(200);
      const newToken = tokenOf(live, released.cookies);
      expect(newToken).not.toBe(token);
      expect(spy).toHaveBeenCalledOnce();

      // Its row expired: revived in the seat transaction alone, keeping its token.
      await db.liveViewerSession.update({ where: { tokenHash: hashLiveViewerToken(newToken) }, data: { expiresAt: fromNow(-1_000) } });
      spy.mockClear();
      const revived = await admit(live, cookieOf(released.cookies));
      expect(revived.status).toBe(200);
      expect(tokenOf(live, revived.cookies)).toBe(newToken);
      expect(spy).toHaveBeenCalledOnce();

      // Its row holds its seat: extended in the one short transaction of its own.
      spy.mockClear();
      const kept = await admit(live, cookieOf(revived.cookies));
      expect(kept.status).toBe(200);
      expect(tokenOf(live, kept.cookies)).toBe(newToken);
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
    expect(reportedErrorCodes()).toEqual([]);
    expect(await activeSessions(live)).toBe(1);
    expect(await db.liveViewerSession.count({ where: live })).toBe(1);
  });

  it("lets a first entry whose client leaves while it waits in memory leave at once and never take a seat (A15-04 NIT-B)", async () => {
    const live = await playingLive(5);
    await warmConnectionPool(4);
    // A15-04 review MINOR-1: the head's turn is held by a gate the test opens, in front of its
    // seat transaction, instead of a held database lock. It holds no lock and no connection,
    // so no lock_timeout or machine speed decides the outcome; the leaver queues behind it.
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    let headAtGate!: () => void;
    const headWaiting = new Promise<void>((resolve) => { headAtGate = resolve; });
    const original = db.$transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(db, "$transaction").mockImplementationOnce((async (...args: unknown[]) => {
      headAtGate();
      await gate;
      return original(...args);
    }) as never);
    const controller = new AbortController();
    let head: Promise<Awaited<ReturnType<typeof admit>>>;
    let leaver: Awaited<ReturnType<typeof admit>>;
    let waitingBeforeAbort: number;
    let waitingAfterAbort: number;
    let transactionsWhileQueued: number;
    try {
      head = admit(live);
      await headWaiting;
      // The next one waits in memory behind the head, then its client goes away.
      const leaving = admit(live, [], controller.signal);
      // Bounded well below the head's lease (LIVE_ADMISSION_SEAT_LEASE_MS, 7 s).
      await waitFor(async () => liveAdmissionSeatQueueWaitersForTests() === 1, 5_000);
      waitingBeforeAbort = liveAdmissionSeatQueueWaitersForTests();
      controller.abort();
      waitingAfterAbort = liveAdmissionSeatQueueWaitersForTests();
      leaver = await leaving;
      transactionsWhileQueued = spy.mock.calls.length;
    } finally {
      openGate();
    }
    const headResult = await head!;
    spy.mockRestore();

    // Removed from the queue as the signal aborted, answered without the head moving.
    expect(waitingBeforeAbort!).toBe(1);
    expect(waitingAfterAbort!).toBe(0);
    expect(leaver!).toMatchObject({ status: 503, retryable: true, cookies: [] });
    // It never opened a seat transaction: the only one so far is the head's, still at its gate.
    expect(transactionsWhileQueued!).toBe(1);
    // Once the gate opens the head takes its seat; the leaver took none.
    expect(headResult, reportedDetails()).toMatchObject({ status: 200 });
    expect(await db.liveViewerSession.count({ where: live })).toBe(1);
    // A closed tab is not load: nothing reported for it.
    expect(reportedErrorCodes(), reportedDetails()).toEqual([]);
    expect(liveAdmissionSeatQueueCountForTests()).toBe(0);
  });

  it("keeps at most one first entry per Live waiting in the database, the rest in memory (review MAJOR-1)", async () => {
    const [busyLive, otherLive] = await Promise.all([playingLive(10), playingLive(10)]);
    // A15-04 review MINOR-2: more than the race holds at once (lock holder, pg_locks poller,
    // the six entries' reads and seat transaction, the other Live's entry).
    await warmConnectionPool(12);
    const releaseLock = await holdSeatLock(busyLive);
    let polling = true;
    let mostWaiting = 0;
    const poller = (async () => {
      while (polling) {
        const [row] = await db.$queryRaw<Array<{ waiting: bigint }>>`SELECT count(*) AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
        mostWaiting = Math.max(mostWaiting, Number(row!.waiting));
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    })();
    let burst: Array<Awaited<ReturnType<typeof admit>>>;
    let other: Awaited<ReturnType<typeof admit>>;
    try {
      [burst, other] = await Promise.all([
        Promise.all(Array.from({ length: 6 }, () => admit(busyLive))),
        // Started meanwhile: the queued entries of the busy Live hold no connection it would need.
        new Promise((resolve) => setTimeout(resolve, 300)).then(() => admit(otherLive)),
      ]);
    } finally {
      polling = false;
      await poller;
      await releaseLock();
    }

    expect(mostWaiting).toBe(1);
    expect(other!.status, reportedDetails()).toBe(200);
    for (const entry of burst!) expect(entry, reportedDetails()).toMatchObject({ status: 503, retryable: true, clearedPass: false });
    expect(reportedFailures(), reportedDetails()).toEqual([]);
    expect(new Set(reportedErrorCodes()), reportedDetails()).toEqual(new Set(["LOCK_TIMEOUT", "QUEUE_TIMEOUT"]));
    expect(liveAdmissionSeatQueueCountForTests()).toBe(0);
    expect(await db.liveViewerSession.count({ where: busyLive })).toBe(0);
    expect((await admit(busyLive)).status).toBe(200);
  });

  it("holds only its Live's advisory lock, Read Committed, and never a predicate (SIRead) lock (design risk 4)", async () => {
    const live = await playingLive(200);
    // Viewers already watching, so every count reads many rows of this Live.
    await db.liveViewerSession.createMany({
      data: Array.from({ length: 120 }, () => ({
        ...live, tokenHash: hashLiveViewerToken(randomUUID()), lastSeenAt: new Date(), expiresAt: fromNow(60_000),
      })),
    });
    await warmConnectionPool(16);
    const original = db.$transaction.bind(db) as (callback: (tx: Prisma.TransactionClient) => Promise<unknown>, options?: object) => Promise<unknown>;
    const observed: Array<{ isolation: string; locks: Array<{ locktype: string; mode: string }> }> = [];
    const spy = vi.spyOn(db, "$transaction").mockImplementation(((callback: (tx: Prisma.TransactionClient) => Promise<unknown>, options?: object) => original(async (tx) => {
      const result = await callback(tx);
      // Right before COMMIT, from inside the admission transaction itself.
      const [setting] = await tx.$queryRaw<Array<{ isolation: string }>>`SELECT current_setting('transaction_isolation') AS isolation`;
      const locks = await tx.$queryRaw<Array<{ locktype: string; mode: string }>>`SELECT locktype, mode FROM pg_locks WHERE pid = pg_backend_pid()`;
      observed.push({ isolation: setting!.isolation, locks });
      return result;
    }, options)) as never);
    let polling = true;
    let siReadLocksSeen = 0;
    const poller = (async () => {
      while (polling) {
        const [row] = await db.$queryRaw<Array<{ count: bigint }>>`SELECT count(*) AS count FROM pg_locks WHERE mode = 'SIReadLock'`;
        siReadLocksSeen += Number(row!.count);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    })();
    try {
      // Fewer than the pool (the poller holds one connection), so no entry waits for a connection.
      const results = await Promise.all(Array.from({ length: 6 }, () => admitLiveViewer(db, live)));
      expect(results.every((result) => !result.reused)).toBe(true);
    } finally {
      polling = false;
      await poller;
      spy.mockRestore();
    }

    for (const transaction of observed) {
      expect(transaction.locks.filter((lock) => lock.mode === "SIReadLock")).toEqual([]);
      expect(transaction.isolation).toBe("read committed");
      expect(transaction.locks).toContainEqual({ locktype: "advisory", mode: "ExclusiveLock" });
    }
    expect(siReadLocksSeen).toBe(0);
    // One seat transaction per entry: none was aborted and re-run.
    expect(observed).toHaveLength(6);
    expect(await activeSessions(live)).toBe(126);
  });
});
