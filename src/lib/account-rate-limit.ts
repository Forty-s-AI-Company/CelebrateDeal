import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";

/**
 * Account-level rate limits (F-028 / B02-05).
 *
 * `checkRateLimit` in `@/lib/rate-limit` is the IP layer: it keys on the
 * client address and is skipped entirely when RATE_LIMIT_PROVIDER is
 * `cloudflare_waf`, because the WAF counts per source IP in front of the app.
 * A WAF cannot count per account, so limits that protect one account or one
 * recipient (TOTP guessing, recovery-code regeneration, magic links, member
 * invitations, password reset mail) live here instead: a PostgreSQL counter
 * that ignores RATE_LIMIT_PROVIDER and the caller's IP.
 *
 * Keys are SHA-256 of scope + subject, so e-mail addresses never reach the
 * table in clear. Counting uses the database clock in a single atomic upsert
 * (fixed window). A database error fails closed (503).
 */
export const ACCOUNT_RATE_LIMITS = {
  mfa_verification: { limit: 5, windowMs: 60_000 },
  mfa_recovery_regeneration: { limit: 3, windowMs: 15 * 60_000 },
  payout_account_step_up: { limit: 5, windowMs: 15 * 60_000 },
  student_portal_magic_link: { limit: 3, windowMs: 15 * 60_000 },
  vendor_member_invitation_vendor: { limit: 5, windowMs: 60_000 },
  vendor_member_invitation_recipient: { limit: 3, windowMs: 60 * 60_000 },
  password_reset_request: { limit: 3, windowMs: 15 * 60_000 },
  // Verification mail per recipient address, the registration send included.
  merchant_email_verification: { limit: 3, windowMs: 60 * 60_000 },
  // Login email change: attempts per account (each one checks the current
  // password, so this also bounds password guessing from a stolen session);
  // verification mail per (account, new address), so one account cannot use
  // up another account's allowance for the same address; and a looser cap per
  // new address across all accounts, which only bounds mail-bombing one
  // mailbox from many accounts. Both recipient keys ignore whether the address
  // is taken, so their decisions reveal nothing about existing accounts.
  account_email_change_request: { limit: 5, windowMs: 60 * 60_000 },
  account_email_change_pair: { limit: 3, windowMs: 60 * 60_000 },
  account_email_change_recipient: { limit: 20, windowMs: 60 * 60_000 },
  login_account: { limit: 10, windowMs: 15 * 60_000 },
  // A9-b ② (SEC-01): e-mail codes for an account without an MFA factor,
  // per (user, session). The per-account daily cap (10 codes, so at most 50
  // guesses a day) is counted from UserMfaEnrollmentEmailChallenge rows
  // instead, so a password reset, which deletes them, lifts it.
  mfa_enrollment_email_code: { limit: 3, windowMs: 15 * 60_000 },
  // A8-06: wrong e-mail codes per account, all sessions and purposes
  // together. The tenth within 15 minutes (fixed window) locks code entry and
  // sending for an hour (`account_email_code_lock`). The 24-hour limit is not
  // counted here (A10-02): it is a sliding window over one row per wrong code
  // (`src/lib/account-email-code-failures.ts`), so any 24 hours with 20 wrong
  // codes lock them for 24 hours (`account_email_code_daily_lock`). A correct
  // code clears both counts.
  account_email_code_failures: { limit: 10, windowMs: 15 * 60_000 },
  // Failed TOTP/recovery-code verifications per account per day; beyond the
  // limit each further failure locks verification for an hour (#462 m3).
  mfa_verification_failures: { limit: 50, windowMs: 24 * 60 * 60_000 },
  // WO-D1: registrant, customer and order CSV downloads per account, shared
  // across the three exports (src/lib/personal-data-export.ts).
  personal_data_export: { limit: 5, windowMs: 60_000 },
  // A7-06, not an account limit: entries into one lucky draw run from one
  // network + browser (keyed by run and a hash of IP and User-Agent) for a
  // viewer with no verified registration. It bounds repeat entries after the
  // admission cookie is cleared, while still letting a few viewers behind one
  // NAT share it. Nothing but the hash is stored.
  live_draw_entry_source: { limit: 3, windowMs: 60 * 60_000 },
  // Looser cap on the same entries per run and network only (no User-Agent),
  // so changing the User-Agent per request does not lift the limit entirely.
  // Viewers behind one NAT share it, hence far above the per-browser cap.
  live_draw_entry_ip: { limit: 20, windowMs: 60 * 60_000 },
  // A7-01 (SEC-07): image upload presigns per member and per vendor
  // (src/lib/image-upload-lifecycle.ts). Generous for building a page with
  // many pictures, but bounds unconfirmed uploads and storage cost.
  image_upload_presign_member: { limit: 30, windowMs: 10 * 60_000 },
  image_upload_presign_vendor: { limit: 120, windowMs: 60 * 60_000 },
  // Not account limits: the Cloudflare Stream ready fallback
  // (src/lib/cloudflare-stream-ready-sync.ts) reuses this table as a
  // cross-instance throttle on its outbound `GET /stream/{uid}` calls, keyed
  // by video id. Scheduled job back-off by age since upload (the job runs
  // every 5 min, so each window sits just under a multiple of it):
  stream_ready_poll_fast: { limit: 1, windowMs: 4 * 60_000 },
  stream_ready_poll_medium: { limit: 1, windowMs: 25 * 60_000 },
  stream_ready_poll_slow: { limit: 1, windowMs: 115 * 60_000 },
  // Ops status endpoint: one provider call per video per 15 s, and at most
  // 12 per minute across all videos.
  stream_ready_poll_ops_video: { limit: 1, windowMs: 15_000 },
  stream_ready_poll_ops_global: { limit: 12, windowMs: 60_000 },
} as const satisfies Record<string, { limit: number; windowMs: number }>;

export type AccountRateLimitScope = keyof typeof ACCOUNT_RATE_LIMITS;

/** Time-boxed locks set after a limit is exceeded (same table, own scope). */
export const ACCOUNT_LOCKS = {
  mfa_verification_lock: { durationMs: 60 * 60_000 },
  // A8-06: e-mail code entry and sending for an account without a factor,
  // after `account_email_code_failures` (1 h) or 20 wrong codes within any 24
  // hours (24 h, A10-02) were reached. A password reset lifts both. No lock
  // may outlast the idle-bucket sweep age (`STALE_BUCKET_MS`), or the sweep
  // would delete it early; a unit test asserts this for every lock.
  account_email_code_lock: { durationMs: 60 * 60_000 },
  account_email_code_daily_lock: { durationMs: 24 * 60 * 60_000 },
  // Not an account lock: the Cloudflare Stream ready job stops asking about a
  // video for 6 h after Cloudflare answered 404 (upload never finished, or
  // the direct-upload URL expired).
  stream_ready_poll_not_found: { durationMs: 6 * 60 * 60_000 },
} as const satisfies Record<string, { durationMs: number }>;

export type AccountLockScope = keyof typeof ACCOUNT_LOCKS;

// Buckets idle for a day are deleted a few at a time whenever a new bucket is
// created, so the table cannot grow without bound from random subjects.
export const STALE_BUCKET_MS = 24 * 60 * 60_000;
const STALE_BUCKET_SWEEP = 50;

export type AccountRateLimitDecision = { allowed: boolean; count: number; retryAfterSeconds: number };

type RawClient = Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw">;

export function accountRateLimitKeyHash(scope: AccountRateLimitScope | AccountLockScope, subject: string) {
  return createHash("sha256").update(`celebratedeal:account-rate-limit:v1\u0000${scope}\u0000${subject}`).digest("hex");
}

/**
 * Counts one attempt for `subject` and reports whether it is within the limit.
 * `sweepStale: false` skips the best-effort sweep of idle buckets, for callers
 * inside an interactive transaction: the sweep would hold other keys' rows
 * until commit, and a failed statement there would abort the transaction.
 */
export async function consumeAccountRateLimit(
  scope: AccountRateLimitScope,
  subject: string,
  db: RawClient = getDb(),
  options: { sweepStale?: boolean } = {},
): Promise<AccountRateLimitDecision> {
  if (!subject) throw new Error("account rate limit subject is required");
  const { limit, windowMs } = ACCOUNT_RATE_LIMITS[scope];
  const keyHash = accountRateLimitKeyHash(scope, subject);
  // Prisma maps DateTime to timestamp(3) holding UTC, so the database clock is
  // read in UTC. EXCLUDED carries the statement's "now" into the update arm.
  // The clock is truncated to milliseconds: storing raw now() in timestamp(3)
  // rounds to the nearest millisecond, which can place the stored start up to
  // 0.5 ms in the future and stretch a window or lock past its duration.
  const rows = await db.$queryRaw<Array<{ count: number; retryAfterSeconds: number; created: boolean }>>`
    INSERT INTO "AccountRateLimitBucket" AS bucket ("keyHash", "scope", "windowStartedAt", "count", "updatedAt")
    VALUES (${keyHash}, ${scope}, date_trunc('milliseconds', now() AT TIME ZONE 'UTC'), 1, date_trunc('milliseconds', now() AT TIME ZONE 'UTC'))
    ON CONFLICT ("keyHash") DO UPDATE SET
      "count" = CASE
        WHEN bucket."windowStartedAt" <= EXCLUDED."windowStartedAt" - (${windowMs}::double precision * interval '1 millisecond')
          THEN 1
        ELSE bucket."count" + 1
      END,
      "windowStartedAt" = CASE
        WHEN bucket."windowStartedAt" <= EXCLUDED."windowStartedAt" - (${windowMs}::double precision * interval '1 millisecond')
          THEN EXCLUDED."windowStartedAt"
        ELSE bucket."windowStartedAt"
      END,
      "updatedAt" = EXCLUDED."updatedAt"
    RETURNING
      "count",
      EXTRACT(EPOCH FROM ("windowStartedAt" + (${windowMs}::double precision * interval '1 millisecond') - "updatedAt"))::double precision AS "retryAfterSeconds",
      (xmax = 0) AS "created"`;
  const row = rows[0];
  if (!row) throw new Error("account rate limit returned no row");
  const count = Number(row.count);

  if (row.created && options.sweepStale !== false) {
    try {
      // The idle condition is repeated outside the subquery (A8-06 review
      // MINOR-2): when a row picked from the old snapshot was just re-locked
      // by a transaction this DELETE waited for, READ COMMITTED re-checks only
      // the outer WHERE against the new row version, which then keeps it.
      await db.$executeRaw`
        DELETE FROM "AccountRateLimitBucket"
         WHERE "updatedAt" < (now() AT TIME ZONE 'UTC') - (${STALE_BUCKET_MS}::double precision * interval '1 millisecond')
           AND "keyHash" IN (
           SELECT "keyHash" FROM "AccountRateLimitBucket"
            WHERE "updatedAt" < (now() AT TIME ZONE 'UTC') - (${STALE_BUCKET_MS}::double precision * interval '1 millisecond')
            ORDER BY "updatedAt"
            LIMIT ${STALE_BUCKET_SWEEP}
         )`;
    } catch {
      // Best effort; a failed sweep never changes the decision.
    }
  }

  return {
    allowed: count <= limit,
    count,
    retryAfterSeconds: Math.max(1, Math.ceil(Number(row.retryAfterSeconds))),
  };
}

/**
 * The only scopes `refundAccountRateLimit` accepts: the two lucky-draw entry
 * caps, whose attempts are meant to count entries that happened, not tries.
 * Never add a security limit (login, MFA, recovery, magic links ...) here:
 * refunding would let failed attempts go uncounted (A7-06 recheck NIT-1).
 */
export const REFUNDABLE_ACCOUNT_RATE_LIMIT_SCOPES = ["live_draw_entry_source", "live_draw_entry_ip"] as const satisfies readonly AccountRateLimitScope[];
export type RefundableAccountRateLimitScope = (typeof REFUNDABLE_ACCOUNT_RATE_LIMIT_SCOPES)[number];

/**
 * Gives back one attempt counted by `consumeAccountRateLimit`, for work that
 * was counted up front but did not complete (best effort). A bucket that held
 * a single attempt is removed (CHECK "count" >= 1 rules out keeping it at 0).
 *
 * Atomic as one short transaction, not one statement: it locks the bucket row
 * (`FOR UPDATE`, which under READ COMMITTED returns the newest committed
 * count), then deletes it or takes one off. Concurrent refunds of one bucket
 * therefore apply one after another and none is lost (the former pair of
 * unlocked statements could skip one). A single statement cannot do both arms
 * against the newest row version without relying on data-modifying CTEs
 * touching the same row, which PostgreSQL leaves unspecified.
 */
export async function refundAccountRateLimit(scope: RefundableAccountRateLimitScope, subject: string, db: Pick<ReturnType<typeof getDb>, "$transaction"> = getDb()) {
  if (!subject) throw new Error("account rate limit subject is required");
  // Checked at run time too, so a cast cannot widen it to a security scope.
  if (!(REFUNDABLE_ACCOUNT_RATE_LIMIT_SCOPES as readonly string[]).includes(scope)) throw new Error("account rate limit scope is not refundable");
  const keyHash = accountRateLimitKeyHash(scope, subject);
  await db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ count: number }>>`
      SELECT "count" FROM "AccountRateLimitBucket" WHERE "keyHash" = ${keyHash} FOR UPDATE`;
    const current = rows[0];
    if (!current) return;
    if (Number(current.count) <= 1) {
      await tx.$executeRaw`DELETE FROM "AccountRateLimitBucket" WHERE "keyHash" = ${keyHash}`;
    } else {
      await tx.$executeRaw`UPDATE "AccountRateLimitBucket" SET "count" = "count" - 1 WHERE "keyHash" = ${keyHash}`;
    }
  });
}

/**
 * Clears A8-06 e-mail code failure counts and locks of one account: a
 * correct code clears the 15-minute count, a completed password reset all
 * three. Only these scopes: clearing any other security limit would let
 * failures go uncounted. (The 24-hour wrong codes are rows of their own,
 * cleared by `clearAccountEmailCodeFailures`.)
 */
export const ACCOUNT_EMAIL_CODE_LIMIT_SCOPES = [
  "account_email_code_failures",
  "account_email_code_lock",
  "account_email_code_daily_lock",
] as const;
export type ClearableAccountLimitScope = (typeof ACCOUNT_EMAIL_CODE_LIMIT_SCOPES)[number];

export async function clearAccountLimits(scopes: readonly ClearableAccountLimitScope[], subject: string, db: RawClient = getDb()) {
  if (!subject) throw new Error("account rate limit subject is required");
  if (scopes.length === 0) return;
  const keyHashes = scopes.map((scope) => accountRateLimitKeyHash(scope, subject));
  await db.$executeRaw`DELETE FROM "AccountRateLimitBucket" WHERE "keyHash" IN (${Prisma.join(keyHashes)})`;
}

/**
 * Starts (or restarts) a lock for `subject`; it expires on its own. The start
 * is truncated (never rounded up) to the column's millisecond precision, so
 * the remaining time never exceeds the lock duration.
 */
export async function lockAccount(scope: AccountLockScope, subject: string, db: RawClient = getDb()) {
  if (!subject) throw new Error("account lock subject is required");
  const keyHash = accountRateLimitKeyHash(scope, subject);
  await db.$executeRaw`
    INSERT INTO "AccountRateLimitBucket" ("keyHash", "scope", "windowStartedAt", "count", "updatedAt")
    VALUES (${keyHash}, ${scope}, date_trunc('milliseconds', now() AT TIME ZONE 'UTC'), 1, date_trunc('milliseconds', now() AT TIME ZONE 'UTC'))
    ON CONFLICT ("keyHash") DO UPDATE SET
      "windowStartedAt" = EXCLUDED."windowStartedAt",
      "count" = 1,
      "updatedAt" = EXCLUDED."updatedAt"`;
}

/** Seconds left on an active lock, or 0. */
export async function accountLockRemainingSeconds(scope: AccountLockScope, subject: string, db: RawClient = getDb()) {
  const { durationMs } = ACCOUNT_LOCKS[scope];
  const rows = await db.$queryRaw<Array<{ remaining: number }>>`
    SELECT EXTRACT(EPOCH FROM ("windowStartedAt" + (${durationMs}::double precision * interval '1 millisecond') - (now() AT TIME ZONE 'UTC')))::double precision AS "remaining"
      FROM "AccountRateLimitBucket"
     WHERE "keyHash" = ${accountRateLimitKeyHash(scope, subject)}`;
  const remaining = Number(rows[0]?.remaining ?? 0);
  return remaining > 0 ? Math.ceil(remaining) : 0;
}

/**
 * Same contract as `checkRateLimit`: `null` when allowed, a 429 response when
 * the account is over its limit, and a 503 response when the counter cannot
 * be read (fail closed).
 */
export async function checkAccountRateLimit(scope: AccountRateLimitScope, subject: string, db?: RawClient) {
  let decision: AccountRateLimitDecision;
  try {
    decision = await consumeAccountRateLimit(scope, subject, db);
  } catch {
    return NextResponse.json(
      { error: "Rate limit provider unavailable" },
      { status: 503, headers: { "Retry-After": "30" } },
    );
  }
  if (decision.allowed) return null;
  return NextResponse.json(
    { error: "Too many requests" },
    { status: 429, headers: { "Retry-After": String(decision.retryAfterSeconds) } },
  );
}
