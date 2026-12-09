import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";

/**
 * A10-02 (A8-06 recheck NIT-A): the 24-hour limit on wrong e-mail one-time
 * codes of an account (`src/lib/mfa-enrollment-email.ts`) is a sliding
 * window. Each wrong code is one `AccountEmailCodeFailure` row stamped with
 * the database clock, and a try counts the account's rows of the last 24
 * hours, itself included: any 24 hours with 20 wrong codes lock the account.
 * (The fixed counter it replaces restarted when its window ended, so about
 * 39 wrong codes fitted into 24 hours across the edge of two windows.)
 *
 * Writers run in the verification transaction after the `User` row lock, so
 * the tries of one account are counted one after another: two concurrent
 * tries cannot both miss each other. Under READ COMMITTED each statement
 * after the lock sees the rows the previous holder committed.
 *
 * Kept apart from `mfa-enrollment-email.ts` so the retention sweep does not
 * pull in the mail and audit modules.
 */
export const ACCOUNT_EMAIL_CODE_DAILY_FAILURE_LIMIT = 20;
export const ACCOUNT_EMAIL_CODE_FAILURE_WINDOW_MS = 24 * 60 * 60_000;
/**
 * Rows this much older than the window are deleted (the account's own on its
 * next wrong code, every account's by the retention sweep). The margin keeps
 * those deletes away from the rows a reset deletes (inside the window), so a
 * sweep and a reset of the same account never wait on each other's rows.
 */
export const ACCOUNT_EMAIL_CODE_FAILURE_PURGE_MARGIN_MS = 60 * 60_000;
const PURGE_AGE_MS = ACCOUNT_EMAIL_CODE_FAILURE_WINDOW_MS + ACCOUNT_EMAIL_CODE_FAILURE_PURGE_MARGIN_MS;

type RawClient = Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw">;

function requireUserId(userId: string) {
  if (!userId) throw new Error("account e-mail code failure user is required");
}

/** Wrong codes of the account within the last 24 hours (database clock). */
export async function countAccountEmailCodeFailures(db: RawClient, userId: string) {
  requireUserId(userId);
  const rows = await db.$queryRaw<Array<{ count: number }>>`
    SELECT COUNT(*)::int AS "count"
      FROM "AccountEmailCodeFailure"
     WHERE "userId" = ${userId}
       AND "failedAt" > (now() AT TIME ZONE 'UTC') - (${ACCOUNT_EMAIL_CODE_FAILURE_WINDOW_MS}::double precision * interval '1 millisecond')`;
  return Number(rows[0]?.count ?? 0);
}

/**
 * Records one wrong code and returns the account's wrong codes within the
 * last 24 hours, this one included. Call only inside a transaction that holds
 * the account's `User` row lock.
 */
export async function recordAccountEmailCodeFailure(tx: RawClient, userId: string) {
  requireUserId(userId);
  // Truncated, never rounded up, to the column's millisecond precision.
  await tx.$executeRaw`
    INSERT INTO "AccountEmailCodeFailure" ("id", "userId", "failedAt")
    VALUES (${randomUUID()}, ${userId}, date_trunc('milliseconds', now() AT TIME ZONE 'UTC'))`;
  // The account's long-past rows go too. SKIP LOCKED: rows the retention sweep
  // is deleting right now are left to it, so this never waits on the sweep.
  await tx.$executeRaw`
    DELETE FROM "AccountEmailCodeFailure"
     WHERE "id" IN (
       SELECT "id" FROM "AccountEmailCodeFailure"
        WHERE "userId" = ${userId}
          AND "failedAt" < (now() AT TIME ZONE 'UTC') - (${PURGE_AGE_MS}::double precision * interval '1 millisecond')
        FOR UPDATE SKIP LOCKED
     )`;
  return countAccountEmailCodeFailures(tx, userId);
}

/**
 * Forgets the account's wrong codes within the window: a correct code, the
 * 24-hour lock (the count starts from zero once it ends) and a completed
 * password reset. Older rows count towards nothing and are left to the purges.
 */
export async function clearAccountEmailCodeFailures(tx: RawClient, userId: string) {
  requireUserId(userId);
  await tx.$executeRaw`
    DELETE FROM "AccountEmailCodeFailure"
     WHERE "userId" = ${userId}
       AND "failedAt" > (now() AT TIME ZONE 'UTC') - (${ACCOUNT_EMAIL_CODE_FAILURE_WINDOW_MS}::double precision * interval '1 millisecond')`;
}

/**
 * Deletes rows older than the window plus the margin for every account,
 * oldest first, at most `maxBatches` x `batchSize`; `remaining` says the cap
 * was hit. Global by design: the rows belong to users, not vendors.
 */
export async function purgeExpiredAccountEmailCodeFailures(
  db: Pick<Prisma.TransactionClient, "$executeRaw">,
  options: { now: Date; batchSize: number; maxBatches: number },
) {
  // `failedAt` holds UTC without a zone; compare in UTC whatever the session time zone.
  const cutoff = new Date(options.now.getTime() - PURGE_AGE_MS).toISOString();
  let deleted = 0;
  for (let batch = 0; batch < options.maxBatches; batch += 1) {
    const affected = await db.$executeRaw`
      DELETE FROM "AccountEmailCodeFailure"
       WHERE "id" IN (
         SELECT "id" FROM "AccountEmailCodeFailure"
          WHERE "failedAt" < (${cutoff}::timestamptz AT TIME ZONE 'UTC')
          ORDER BY "failedAt", "id"
          LIMIT ${options.batchSize}
       )`;
    deleted += affected;
    if (affected < options.batchSize) return { deleted, remaining: false };
  }
  return { deleted, remaining: true };
}
