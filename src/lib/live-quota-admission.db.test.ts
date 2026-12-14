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
 * A16-04: a setup admission that must succeed. On a failure it shows what the route reported,
 * instead of a later "cannot read properties of undefined" when its cookie is missing.
 */
async function admitted(live: Live) {
  const result = await admit(live);
  expect(result.status, reportedDetails()).toBe(200);
  return result;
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
    // A16-04: the file's first admission would otherwise open the pool's first connections
    // inside its seat transaction's 2 s maxWait (a cold Docker Desktop port forward).
    await warmConnectionPool(16);
    const first = await admit(live);
    expect(first.status, reportedDetails()).toBe(200);
    const token = tokenOf(live, first.cookies);
    const before = await sessionOf(token);

    const [renewals, entries] = await Promise.all([
      Promise.all(Array.from({ length: 8 }, () => admit(live, first.cookies))),
      Promise.all(Array.from({ length: 6 }, () => admit(live))),
    ]);

    // Renewals never conflict with the first entries (nor wait for their seat lock): all of them keep playing.
    expect(renewals.map((renewal) => renewal.status), reportedDetails()).toEqual(Array.from({ length: 8 }, () => 200));
    expect(renewals.every((renewal) => tokenOf(live, renewal.cookies) === token)).toBe(true);
    // At most the two free seats go to new viewers; the rest are refused or told to retry.
    let admitted = entries.filter((entry) => entry.status === 200).length;
    expect(admitted, reportedDetails()).toBeLessThanOrEqual(2);
    for (const entry of entries.filter((candidate) => candidate.status !== 200)) {
      expect([[429, false], [503, true]], reportedDetails()).toContainEqual([entry.status, entry.retryable]);
    }
    // The race really took place: the head of the seat queue decided under the seat lock.
    expect(entries.filter((entry) => entry.status === 200 || entry.status === 429).length, reportedDetails()).toBeGreaterThanOrEqual(1);
    // No unexpected error: a 500 here would show its Prisma code (review m-3). A16-04 (assertion
    // relaxed on purpose): since A14-08 a first entry that the seat queue or lock keeps waiting
    // on a slow machine answers the retryable 503 allowed above and is reported as busy
    // (throttled); the report and the 503 are one event. Only a seat-lock or queue wait, never a
    // busy pool (every renewal answered 200 above). The queue never fills with six entries.
    expect(reportedFailures(), reportedDetails()).toEqual([]);
    expect(reportedErrorCodes().every((code) => ["LOCK_TIMEOUT", "QUEUE_TIMEOUT"].includes(code)), reportedDetails()).toBe(true);
    if (reportedErrorCodes().length > 0) expect(entries.some((entry) => entry.status === 503), reportedDetails()).toBe(true);
    // A16-04 review MINOR-1: a retryable answer is retried like the viewer page does (as in the
    // burst test below), so exactly the two free seats end up taken, none lost, none oversold.
    const retryable = entries.filter((entry) => entry.status === 503).length;
    for (let retry = 0; retry < retryable; retry += 1) {
      const retried = await admit(live);
      expect([200, 429], reportedDetails()).toContain(retried.status);
      if (retried.status === 200) admitted += 1;
    }
    expect(admitted, reportedDetails()).toBe(2);
    expect(await activeSessions(live)).toBe(3);
    expect(await db.liveViewerSession.count({ where: live })).toBe(3);
    const after = await sessionOf(token);
    expect(after.id).toBe(before.id);
    expect(after.expiresAt.getTime()).toBeGreaterThanOrEqual(before.expiresAt.getTime());
  });

  it("does not let a renewal revive its own expired session past a full Live", async () => {
    const live = await playingLive(3);
    const viewer = await admitted(live);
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
    const viewer = await admitted(live);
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
    const viewer = await admitted(ownLive);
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
    const viewer = await admitted(live);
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
    const viewer = await admitted(live);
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
    const viewer = await admitted(live);
    const before = await sessionOf(tokenOf(live, viewer.cookies));
    await db.live.update({ where: { id: live.liveId }, data: { status: "ended", endedAt: new Date(), replayEnabled: false } });

    const renewal = await admit(live, viewer.cookies);

    expect(renewal).toMatchObject({ status: 404, retryable: false, clearedPass: true });
    expect((await sessionOf(tokenOf(live, viewer.cookies))).expiresAt).toEqual(before.expiresAt);
  });

  it("refuses a renewal at once when the vendor's entitlement has just been revoked (review m-5)", async () => {
    const live = await playingLive(3);
    const viewer = await admitted(live);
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
    const viewer = await admitted(live);
    const other = await admitted(live);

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

/**
 * A16-04 (A15-04 review MINOR-2): how far the database's wall clock moved against this
 * process's monotonic clock while a test held a Live's seat lock.
 *
 * PostgreSQL times `lock_timeout` on its wall clock: its timer handler compares
 * GetCurrentTimestamp() with the deadline and re-arms for whatever looks left. When the
 * database host's wall clock steps back during the wait (a Docker Desktop VM resyncing its
 * clock with the host), the real wait grows by the step; past the seat transaction's 4 s
 * timeout, which Prisma times on a monotonic clock, the route answers P2028 ("N ms passed")
 * instead of LOCK_TIMEOUT. That is not admission behaviour, so a test that measures lock waits
 * reads the clock around them (retryWhenDatabaseClockSteps). Only a step back counts (review
 * NIT-2): a step forward does not shorten the wait (the alarm itself counts real time), so it is
 * only shown in the failure message.
 *
 * Read in the lock holder's own transaction: `clock_timestamp() - now()` is its age on the
 * database's wall clock, set against `performance.now()` here (taken mid round trip).
 */
type DatabaseClockReading = { dbAgeMs: number; monotonicMs: number };
const DATABASE_CLOCK_STEP_TOLERANCE_MS = 250;

class DatabaseClockWatch {
  start: DatabaseClockReading | null = null;
  end: DatabaseClockReading | null = null;

  /** Database wall-clock time minus monotonic time over the held lock; null until both were read. */
  stepMs() {
    if (!this.start || !this.end) return null;
    return (this.end.dbAgeMs - this.start.dbAgeMs) - (this.end.monotonicMs - this.start.monotonicMs);
  }

  /** Whether the database clock stepped back far enough to lengthen a lock wait by more than the tolerance. */
  steppedBack() {
    const step = this.stepMs();
    return step !== null && step <= -DATABASE_CLOCK_STEP_TOLERANCE_MS;
  }

  describe() {
    if (!this.start || !this.end) return "database clock: not read (the lock was not held and released)";
    const dbMs = this.end.dbAgeMs - this.start.dbAgeMs;
    const monotonicMs = this.end.monotonicMs - this.start.monotonicMs;
    return `database clock over the held lock: wall (clock_timestamp() - now()) ${dbMs.toFixed(0)} ms, `
      + `monotonic (performance.now()) ${monotonicMs.toFixed(0)} ms, step ${this.stepMs()!.toFixed(0)} ms `
      + `(a step back of ${DATABASE_CLOCK_STEP_TOLERANCE_MS} ms or more lengthens lock waits)`;
  }
}

async function readDatabaseClock(tx: Prisma.TransactionClient): Promise<DatabaseClockReading> {
  const before = performance.now();
  const [row] = await tx.$queryRaw<Array<{ age_ms: number }>>`SELECT (extract(epoch FROM clock_timestamp() - now()) * 1000)::float8 AS age_ms`;
  return { dbAgeMs: Number(row!.age_ms), monotonicMs: (before + performance.now()) / 2 };
}

/**
 * Holds `live`'s seat lock in a transaction of its own, as a slow first entry would, until
 * released. With `clock`, reads the database clock right after taking the lock and right
 * before releasing it.
 */
async function holdSeatLock(live: Live, clock?: DatabaseClockWatch) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let acquired!: () => void;
  const ready = new Promise<void>((resolve) => { acquired = resolve; });
  let holderTx!: Prisma.TransactionClient;
  const holder = db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${liveAdmissionSeatLockKey(live.vendorId, live.liveId)}, 0))`;
    holderTx = tx;
    if (clock) clock.start = await readDatabaseClock(tx);
    acquired();
    await released;
  }, { timeout: 30_000 });
  // Review NIT-4: a holder that fails (its lock or its clock read) rolls back, which frees the
  // lock, and fails the test here instead of leaving it waiting for `ready`.
  await Promise.race([ready, holder]);
  return async () => {
    try {
      if (clock) clock.end = await readDatabaseClock(holderTx);
    } finally {
      release();
      await holder;
    }
  };
}

const DATABASE_CLOCK_ATTEMPTS = 3;
/**
 * Review NIT-3: a test that may run its scenario three times (each up to about 10 s when a
 * step back stretched its waits) gets 60 s instead of the shared 30 s, so a timeout never
 * hides the last attempt's clock reading.
 */
const DATABASE_CLOCK_TEST_TIMEOUT_MS = 60_000;

/**
 * Runs `attempt` (its whole scenario and every assertion) and, only when it failed while the
 * database's wall clock stepped back over its held lock, runs it again, at most
 * DATABASE_CLOCK_ATTEMPTS times in all. Each attempt has fresh data and a clean monitoring
 * mock. A failure without a clock step fails at once; every failure carries the clock reading
 * (and the assertion's own message), so a stray P2028 names its cause.
 */
async function retryWhenDatabaseClockSteps(attempt: (clock: DatabaseClockWatch) => Promise<void>) {
  for (let run = 1; ; run += 1) {
    const clock = new DatabaseClockWatch();
    try {
      await attempt(clock);
      return;
    } catch (error) {
      const reading = `attempt ${run}/${DATABASE_CLOCK_ATTEMPTS}: ${clock.describe()}`;
      if (clock.steppedBack() && run < DATABASE_CLOCK_ATTEMPTS) {
        // Straight to stderr: console output of this file did not show in local runs.
        process.stderr.write(`The database clock stepped back during a lock wait; running the scenario again. ${reading}\n${String(error)}\n`);
        vi.mocked(captureOperationalError).mockClear();
        resetOperationalErrorThrottleForTests();
        continue;
      }
      if (error instanceof Error) {
        error.message = `${error.message}\n${reading}${clock.steppedBack() ? " — the database clock stepped back on every attempt" : ""}`;
      }
      throw error;
    }
  }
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
    // A16-04: run again only if it failed while the database clock stepped (DatabaseClockWatch).
    await retryWhenDatabaseClockSteps(async (clock) => {
      const [busyLive, otherLive] = await Promise.all([playingLive(5), playingLive(5)]);
      // A15-04 review MINOR-2: more than this test ever holds at once (lock holder, the busy
      // entry's seat transaction, the pg_locks check, the other Live's entry, the direct call).
      await warmConnectionPool(8);
      const releaseLock = await holdSeatLock(busyLive, clock);
      let busy: Awaited<ReturnType<typeof admit>>;
      let other: Awaited<ReturnType<typeof admit>>;
      let direct: unknown;
      let busyElapsedMs: number;
      let directElapsedMs: number;
      let busyDoneAt: number;
      let otherDoneAt: number;
      let busyEntry: Promise<Awaited<ReturnType<typeof admit>>> | undefined;
      try {
        const started = performance.now();
        busyEntry = admit(busyLive).then((result) => {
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
        // The library answers the same wait as admission_busy (asserted below, with the timings).
        const directStarted = performance.now();
        direct = await admitLiveViewer(db, busyLive).then(() => "admitted", (error: unknown) => error);
        directElapsedMs = performance.now() - directStarted;
      } finally {
        await releaseLock();
        // An attempt that failed early still lets its busy entry finish before any next attempt.
        await busyEntry?.catch(() => undefined);
      }
      // A16-04: on failure, the measured waits next to the reported errors and the clock reading.
      const details = () => `busy entry answered after ${busyElapsedMs!.toFixed(0)} ms (monotonic), the direct call after ${directElapsedMs!.toFixed(0)} ms; ${reportedDetails()}; ${clock.describe()}`;

      // The waiting one gave up after the lock_timeout, kept its cookies and wrote nothing.
      expect(busy!, details()).toMatchObject({ status: 503, retryable: true, clearedPass: false, cookies: [] });
      expect(busyElapsedMs!, details()).toBeGreaterThanOrEqual(LIVE_ADMISSION_SEAT_LOCK_TIMEOUT_MS * 0.9);
      expect(busyElapsedMs!, details()).toBeLessThan(LIVE_ADMISSION_SEAT_LOCK_TIMEOUT_MS + LIVE_ADMISSION_SEAT_TIMEOUT_MS);
      expect(direct, details()).toMatchObject({ code: "admission_busy" });
      // Another Live (another vendor) never waits on this Live's lock nor in its queue. The lock
      // stays held until both answered, so waiting for it would have ended in a 503; queueing
      // behind the busy entry would have started only after it gave up. A15-04 (review NIT-4):
      // an order (it answered while the busy one still waited), not a fraction of the busy wait.
      expect(other!.status, details()).toBe(200);
      expect(otherDoneAt!, details()).toBeLessThan(busyDoneAt!);
      // Review MINOR-2: reported as a busy seat lock (throttled: once for both), not as an unexpected error.
      expect(reportedFailures(), details()).toEqual([]);
      expect(reportedErrorCodes(), details()).toEqual(["LOCK_TIMEOUT"]);
      expect(await db.liveViewerSession.count({ where: busyLive })).toBe(0);
      // Once the lock is free the same Live admits again.
      expect((await admit(busyLive)).status, reportedDetails()).toBe(200);
    });
  }, DATABASE_CLOCK_TEST_TIMEOUT_MS);

  it("lets a viewer already holding its seat re-enter and renew at once while the Live's seat lock is held (review MINOR-3)", async () => {
    const live = await playingLive(5);
    const viewer = await admitted(live);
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
    const viewer = await admitted(live);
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
    // A16-04: its head waits out the lock_timeout too, so it reads the database clock the same way.
    await retryWhenDatabaseClockSteps(async (clock) => {
      const [busyLive, otherLive] = await Promise.all([playingLive(10), playingLive(10)]);
      // A15-04 review MINOR-2: more than the race holds at once (lock holder, pg_locks poller,
      // the six entries' reads and seat transaction, the other Live's entry).
      await warmConnectionPool(12);
      const releaseLock = await holdSeatLock(busyLive, clock);
      let polling = true;
      let mostWaiting = 0;
      const poller = (async () => {
        while (polling) {
          const [row] = await db.$queryRaw<Array<{ waiting: bigint }>>`SELECT count(*) AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
          mostWaiting = Math.max(mostWaiting, Number(row!.waiting));
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      })();
      let burst: Array<Awaited<ReturnType<typeof admit>> & { elapsedMs: number }>;
      let other: Awaited<ReturnType<typeof admit>>;
      try {
        const started = performance.now();
        const burstEntries = Array.from({ length: 6 }, () => admit(busyLive).then((result) => ({ ...result, elapsedMs: performance.now() - started })));
        // Started meanwhile: the queued entries of the busy Live hold no connection it would need.
        const otherEntry = new Promise((resolve) => setTimeout(resolve, 300)).then(() => admit(otherLive));
        // Review NIT-4: every request has ended before anything is judged (or run again), so no
        // late answer or report of this attempt reaches the next one.
        const settled = await Promise.allSettled([...burstEntries, otherEntry]);
        const rejected = settled.find((outcome) => outcome.status === "rejected");
        if (rejected) throw rejected.reason;
        burst = await Promise.all(burstEntries);
        other = await otherEntry;
      } finally {
        polling = false;
        await poller;
        await releaseLock();
      }
      // A16-04: on failure, every entry's answer and wait (monotonic) next to the reported errors and the clock reading.
      const details = () => `burst: ${JSON.stringify(burst!.map(({ status, elapsedMs }) => ({ status, elapsedMs: Math.round(elapsedMs) })))}; ${reportedDetails()}; ${clock.describe()}`;

      expect(mostWaiting, details()).toBe(1);
      expect(other!.status, details()).toBe(200);
      for (const entry of burst!) expect(entry, details()).toMatchObject({ status: 503, retryable: true, clearedPass: false });
      expect(reportedFailures(), details()).toEqual([]);
      expect(new Set(reportedErrorCodes()), details()).toEqual(new Set(["LOCK_TIMEOUT", "QUEUE_TIMEOUT"]));
      expect(liveAdmissionSeatQueueCountForTests()).toBe(0);
      expect(await db.liveViewerSession.count({ where: busyLive })).toBe(0);
      expect((await admit(busyLive)).status, reportedDetails()).toBe(200);
    });
  }, DATABASE_CLOCK_TEST_TIMEOUT_MS);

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
