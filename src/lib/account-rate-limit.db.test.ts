import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/lib/db";
import {
  ACCOUNT_LOCKS,
  ACCOUNT_RATE_LIMITS,
  accountLockRemainingSeconds,
  accountRateLimitKeyHash,
  clearAccountLimits,
  lockAccount,
  checkAccountRateLimit,
  consumeAccountRateLimit,
  refundAccountRateLimit,
} from "@/lib/account-rate-limit";
import { checkRateLimit } from "@/lib/rate-limit";

// F-028 / B02-05: account limits count in PostgreSQL and ignore
// RATE_LIMIT_PROVIDER and the caller's IP.
const keys: string[] = [];

function subject(label: string) {
  const value = `${label}-${randomUUID()}`;
  return value;
}

function track(scope: keyof typeof ACCOUNT_RATE_LIMITS | keyof typeof ACCOUNT_LOCKS, value: string) {
  keys.push(accountRateLimitKeyHash(scope, value));
  return value;
}

// A8-06 recheck NIT-D: the code compares bucket times with the database
// clock, so tests move them back on that clock too (no host/VM clock skew).
// `idle` also backdates `updatedAt`, which the idle-bucket sweep reads.
function backdateBucket(keyHash: string, ms: number, { idle = false } = {}) {
  const at = Prisma.sql`(now() AT TIME ZONE 'UTC') - (${ms}::double precision * interval '1 millisecond')`;
  return idle
    ? getDb().$executeRaw`UPDATE "AccountRateLimitBucket" SET "windowStartedAt" = ${at}, "updatedAt" = ${at} WHERE "keyHash" = ${keyHash}`
    : getDb().$executeRaw`UPDATE "AccountRateLimitBucket" SET "windowStartedAt" = ${at} WHERE "keyHash" = ${keyHash}`;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await getDb().accountRateLimitBucket.deleteMany({ where: { keyHash: { in: keys.splice(0) } } });
});

describe("account rate limit (PostgreSQL)", () => {
  it("allows exactly the configured attempts per window, then blocks with a retry hint", async () => {
    const user = track("mfa_verification", subject("user"));
    const decisions = [];
    for (let attempt = 0; attempt < 7; attempt += 1) decisions.push(await consumeAccountRateLimit("mfa_verification", user));

    expect(decisions.map((decision) => decision.allowed)).toEqual([true, true, true, true, true, false, false]);
    expect(decisions.map((decision) => decision.count)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(decisions[6]!.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(decisions[6]!.retryAfterSeconds).toBeLessThanOrEqual(60);
  });

  it("still blocks per account when the IP layer is delegated to Cloudflare WAF", async () => {
    vi.stubEnv("RATE_LIMIT_PROVIDER", "cloudflare_waf");
    const user = track("mfa_verification", subject("waf"));
    for (let attempt = 0; attempt < 5; attempt += 1) {
      // Each attempt from a different source IP passes the IP layer.
      const request = new Request("https://app.example.test", { headers: { "cf-connecting-ip": `198.51.100.${attempt}` } });
      expect(await checkRateLimit(request, `mfa-verification:${user}`, 5, 60_000)).toBeNull();
      expect(await checkAccountRateLimit("mfa_verification", user)).toBeNull();
    }

    const blocked = await checkAccountRateLimit("mfa_verification", user);
    expect(blocked?.status).toBe(429);
    expect(Number(blocked?.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
  });

  it("starts a new window once the previous one has elapsed", async () => {
    const user = track("mfa_recovery_regeneration", subject("window"));
    for (let attempt = 0; attempt < 4; attempt += 1) await consumeAccountRateLimit("mfa_recovery_regeneration", user);
    expect((await consumeAccountRateLimit("mfa_recovery_regeneration", user)).allowed).toBe(false);

    expect(await backdateBucket(accountRateLimitKeyHash("mfa_recovery_regeneration", user), ACCOUNT_RATE_LIMITS.mfa_recovery_regeneration.windowMs + 1_000)).toBe(1);

    expect(await consumeAccountRateLimit("mfa_recovery_regeneration", user)).toMatchObject({ allowed: true, count: 1 });
  });

  it("keeps scopes and subjects independent", async () => {
    const user = track("mfa_verification", subject("independent"));
    track("payout_account_step_up", user);
    const other = track("mfa_verification", subject("other"));
    for (let attempt = 0; attempt < 6; attempt += 1) await consumeAccountRateLimit("mfa_verification", user);

    expect((await consumeAccountRateLimit("mfa_verification", user)).allowed).toBe(false);
    expect((await consumeAccountRateLimit("payout_account_step_up", user)).allowed).toBe(true);
    expect((await consumeAccountRateLimit("mfa_verification", other)).allowed).toBe(true);
  });

  it("counts concurrent attempts atomically", async () => {
    const user = track("mfa_verification", subject("concurrent"));
    const decisions = await Promise.all(Array.from({ length: 12 }, () => consumeAccountRateLimit("mfa_verification", user)));

    expect(decisions.map((decision) => decision.count).sort((left, right) => left - right)).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
    expect(decisions.filter((decision) => decision.allowed)).toHaveLength(5);
  });

  it("stores only a hash of the subject, never an e-mail address", async () => {
    const email = track("password_reset_request", `${subject("reset")}@example.test`);
    await consumeAccountRateLimit("password_reset_request", email);

    const rows = await getDb().$queryRaw<Array<{ row: string }>>`
      SELECT row_to_json(bucket)::text AS row FROM "AccountRateLimitBucket" AS bucket
       WHERE "keyHash" = ${accountRateLimitKeyHash("password_reset_request", email)}`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.row).not.toContain(email);
    expect(rows[0]!.row).not.toContain("@example.test");
  });

  it("sweeps buckets idle for more than a day when a new bucket is created", async () => {
    const stale = track("password_reset_request", subject("stale"));
    await consumeAccountRateLimit("password_reset_request", stale);
    expect(await backdateBucket(accountRateLimitKeyHash("password_reset_request", stale), 25 * 60 * 60_000, { idle: true })).toBe(1);

    await consumeAccountRateLimit("password_reset_request", track("password_reset_request", subject("fresh")));

    expect(await getDb().accountRateLimitBucket.count({ where: { keyHash: accountRateLimitKeyHash("password_reset_request", stale) } })).toBe(0);
  });

  it.each(["account_email_code_lock", "mfa_verification_lock"] as const)("A8-06 review MINOR-2: a sweep racing a re-lock of an idle %s row keeps the new lock", async (scope) => {
    const user = track(scope, subject("relock-race"));
    const keyHash = accountRateLimitKeyHash(scope, user);
    // A lock from more than a day ago: the row is still there and idle.
    await lockAccount(scope, user);
    expect(await backdateBucket(keyHash, 25 * 60 * 60_000, { idle: true })).toBe(1);

    // A new lock is written but not yet committed...
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const lockWritten = new Promise<void>((resolve) => { locked = resolve; });
    const relock = getDb().$transaction(async (tx) => {
      await lockAccount(scope, user, tx);
      locked();
      await gate;
    }, { timeout: 30_000 });
    await lockWritten;

    // ...while a new bucket elsewhere sweeps idle rows: its DELETE picked the
    // row from the old snapshot and waits for the lock's transaction.
    const sweep = consumeAccountRateLimit("password_reset_request", track("password_reset_request", subject("sweeper")));
    let waiting = false;
    for (let poll = 0; poll < 100 && !waiting; poll += 1) {
      const [row] = await getDb().$queryRaw<Array<{ count: number }>>`
        SELECT COUNT(*)::int AS "count" FROM pg_stat_activity
         WHERE "wait_event_type" = 'Lock' AND "query" LIKE '%DELETE FROM "AccountRateLimitBucket"%'`;
      waiting = (row?.count ?? 0) > 0;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(waiting).toBe(true);
    release();
    await relock;
    await sweep;

    expect(await getDb().accountRateLimitBucket.count({ where: { keyHash } })).toBe(1);
    expect(await accountLockRemainingSeconds(scope, user)).toBeGreaterThan(ACCOUNT_LOCKS[scope].durationMs / 1_000 - 60);
  });

  it("A8-06: sweepStale false leaves idle buckets alone", async () => {
    const stale = track("password_reset_request", subject("stale-kept"));
    await consumeAccountRateLimit("password_reset_request", stale);
    expect(await backdateBucket(accountRateLimitKeyHash("password_reset_request", stale), 25 * 60 * 60_000, { idle: true })).toBe(1);

    const user = track("account_email_code_failures", subject("no-sweep"));
    await expect(consumeAccountRateLimit("account_email_code_failures", user, getDb(), { sweepStale: false })).resolves.toMatchObject({ allowed: true, count: 1 });
    expect(await getDb().accountRateLimitBucket.count({ where: { keyHash: accountRateLimitKeyHash("password_reset_request", stale) } })).toBe(1);
  });

  it("A8-06: clearAccountLimits removes only the named scopes of one subject", async () => {
    const user = track("account_email_code_failures", subject("clear"));
    track("account_email_code_lock", user);
    track("mfa_verification_failures", user);
    const other = track("account_email_code_failures", subject("clear-other"));
    track("account_email_code_lock", other);
    for (const subjectId of [user, other]) {
      await consumeAccountRateLimit("account_email_code_failures", subjectId);
      await lockAccount("account_email_code_lock", subjectId);
    }
    await consumeAccountRateLimit("mfa_verification_failures", user);

    await clearAccountLimits(["account_email_code_failures"], user);
    expect(await getDb().accountRateLimitBucket.count({ where: { keyHash: accountRateLimitKeyHash("account_email_code_failures", user) } })).toBe(0);
    expect(await accountLockRemainingSeconds("account_email_code_lock", user)).toBeGreaterThan(0);

    await clearAccountLimits(["account_email_code_failures", "account_email_code_lock"], user);
    expect(await accountLockRemainingSeconds("account_email_code_lock", user)).toBe(0);
    // Other scopes of the same subject and the same scopes of another subject stay.
    expect((await consumeAccountRateLimit("mfa_verification_failures", user)).count).toBe(2);
    expect(await accountLockRemainingSeconds("account_email_code_lock", other)).toBeGreaterThan(0);
    expect((await consumeAccountRateLimit("account_email_code_failures", other)).count).toBe(2);
    await expect(clearAccountLimits(["account_email_code_lock"], "")).rejects.toThrow(/subject is required/u);
  });

  it("A7-06 recheck NIT-1: concurrent refunds each give back one attempt; the last one removes the bucket", async () => {
    const source = track("live_draw_entry_source", subject("refund"));
    const other = track("live_draw_entry_source", subject("refund-other"));
    for (let attempt = 0; attempt < 5; attempt += 1) await consumeAccountRateLimit("live_draw_entry_source", source);
    await consumeAccountRateLimit("live_draw_entry_source", other);
    const bucket = (value: string) => getDb().accountRateLimitBucket.findUnique({ where: { keyHash: accountRateLimitKeyHash("live_draw_entry_source", value) } });

    // Four refunds at once on separate connections: the row lock queues the
    // UPDATEs and each re-checks the newest count, so all four apply.
    await Promise.all(Array.from({ length: 4 }, () => refundAccountRateLimit("live_draw_entry_source", source)));
    expect((await bucket(source))?.count).toBe(1);
    // The fifth (two at once: one finds the row, the other finds it gone) removes it.
    await Promise.all([refundAccountRateLimit("live_draw_entry_source", source), refundAccountRateLimit("live_draw_entry_source", source)]);
    expect(await bucket(source)).toBeNull();
    // A missing bucket is no error and nothing is created.
    await expect(refundAccountRateLimit("live_draw_entry_ip", subject("refund-none"))).resolves.toBeUndefined();
    // Another subject's bucket is untouched; the removed one counts from one again.
    expect((await bucket(other))?.count).toBe(1);
    await expect(consumeAccountRateLimit("live_draw_entry_source", source)).resolves.toMatchObject({ allowed: true, count: 1 });
  });

  it("A7-06 recheck NIT-1: two refunds queued behind a writer both apply to the count it committed", async () => {
    // Deterministic interleaving: another transaction holds the row while it
    // sets the count to 2; both refunds start and wait on it. The first UPDATE
    // takes 2 to 1; the second re-checks `count > 1` against 1, changes
    // nothing, and its DELETE (a new statement, so it sees the 1) removes the
    // row. The pre-A10-02 order (DELETE first, then UPDATE) lost one here:
    // both DELETEs saw the old count and skipped.
    const source = track("live_draw_entry_source", subject("refund-queued"));
    for (let attempt = 0; attempt < 5; attempt += 1) await consumeAccountRateLimit("live_draw_entry_source", source);
    const keyHash = accountRateLimitKeyHash("live_draw_entry_source", source);
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let held!: () => void;
    const holding = new Promise<void>((resolve) => { held = resolve; });
    const writer = getDb().$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE "AccountRateLimitBucket" SET "count" = 2 WHERE "keyHash" = ${keyHash}`;
      held();
      await released;
    }, { timeout: 20_000 });
    await holding;
    const refunds = Promise.all([refundAccountRateLimit("live_draw_entry_source", source), refundAccountRateLimit("live_draw_entry_source", source)]);
    let waiters = 0;
    for (let poll = 0; poll < 200 && waiters < 2; poll += 1) {
      const [row] = await getDb().$queryRaw<Array<{ count: number }>>`
        SELECT COUNT(*)::int AS "count" FROM pg_stat_activity
         WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`;
      waiters = row?.count ?? 0;
      if (waiters < 2) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(waiters).toBe(2);
    release();
    await writer;
    await refunds;
    expect(await getDb().accountRateLimitBucket.findUnique({ where: { keyHash } })).toBeNull();
  });

  it("caps login attempts per address at 10 per 15 minutes (#462 m4)", async () => {
    const email = track("login_account", `${subject("login")}@example.test`);
    const decisions = [];
    for (let attempt = 0; attempt < 11; attempt += 1) decisions.push(await consumeAccountRateLimit("login_account", email));
    expect(decisions.filter((decision) => decision.allowed)).toHaveLength(10);
    expect(decisions.at(-1)?.allowed).toBe(false);
  });

  it("allows 50 failed MFA verifications a day, then a lock holds for one hour (#462 m3)", async () => {
    const user = track("mfa_verification_failures", subject("totp"));
    track("mfa_verification_lock", user);
    for (let attempt = 0; attempt < 50; attempt += 1) expect((await consumeAccountRateLimit("mfa_verification_failures", user)).allowed).toBe(true);
    expect((await consumeAccountRateLimit("mfa_verification_failures", user)).allowed).toBe(false);

    expect(await accountLockRemainingSeconds("mfa_verification_lock", user)).toBe(0);
    await lockAccount("mfa_verification_lock", user);
    const remaining = await accountLockRemainingSeconds("mfa_verification_lock", user);
    expect(remaining).toBeGreaterThan(3590);
    expect(remaining).toBeLessThanOrEqual(3600);

    // An expired lock no longer applies.
    expect(await backdateBucket(accountRateLimitKeyHash("mfa_verification_lock", user), ACCOUNT_LOCKS.mfa_verification_lock.durationMs + 1_000)).toBe(1);
    expect(await accountLockRemainingSeconds("mfa_verification_lock", user)).toBe(0);
  });

  it("never reports more than the lock duration, even when read in the same instant", async () => {
    // Within one transaction now() is constant, so any rounding of the stored
    // start up to timestamp(3) would surface as 3601 seconds. Repeat to make a
    // regression all but certain to fail.
    const user = track("mfa_verification_lock", subject("lock-instant"));
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const remaining = await getDb().$transaction(async (tx) => {
        await lockAccount("mfa_verification_lock", user, tx);
        return accountLockRemainingSeconds("mfa_verification_lock", user, tx);
      });
      expect(remaining).toBe(ACCOUNT_LOCKS.mfa_verification_lock.durationMs / 1_000);
    }
  });

  it("fails closed with 503 when the counter cannot be written", async () => {
    const broken = {
      $queryRaw: () => Promise.reject(new Error("synthetic database outage")),
      $executeRaw: () => Promise.reject(new Error("synthetic database outage")),
    } as unknown as Parameters<typeof checkAccountRateLimit>[2];

    const response = await checkAccountRateLimit("mfa_verification", subject("outage"), broken);
    expect(response?.status).toBe(503);
  });

  it("rejects writes that bypass the module's invariants", async () => {
    await expect(getDb().$executeRaw`
      INSERT INTO "AccountRateLimitBucket" ("keyHash", "scope", "windowStartedAt", "count", "updatedAt")
      VALUES ('not-a-hash', 'mfa_verification', now(), 1, now())`).rejects.toThrow();
    const keyHash = accountRateLimitKeyHash("mfa_verification", subject("zero"));
    await expect(getDb().$executeRaw`
      INSERT INTO "AccountRateLimitBucket" ("keyHash", "scope", "windowStartedAt", "count", "updatedAt")
      VALUES (${keyHash}, 'mfa_verification', now(), 0, now())`).rejects.toThrow();
  });
});
