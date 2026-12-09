import type { Prisma } from "@prisma/client";
import { purgeExpiredAccountEmailCodeFailures } from "@/lib/account-email-code-failures";

/**
 * A8-06: when an e-mail code row (`UserMfaEnrollmentEmailChallenge`, A9-b ②)
 * can go. A row only matters while it can still be used (10 minutes to enter
 * it, then 30 minutes to use a verified one) and while the per-account daily
 * cap counts it (created within the last 24 hours). A row created more than a
 * day ago that also expired more than a day ago is past both, whether it was
 * used, superseded, closed or abandoned.
 *
 * Kept apart from `mfa-enrollment-email.ts` so the retention sweep does not
 * pull in the mail and audit modules.
 */
export const ACCOUNT_EMAIL_CODE_RETENTION_MS = 24 * 60 * 60_000;
export const ACCOUNT_EMAIL_CODE_PURGE_BATCH_SIZE = 1_000;
export const ACCOUNT_EMAIL_CODE_PURGE_MAX_BATCHES = 20;

/** Rows that no longer matter (see above). */
export function retiredAccountEmailCodeWhere(now: Date) {
  const cutoff = new Date(now.getTime() - ACCOUNT_EMAIL_CODE_RETENTION_MS);
  return { createdAt: { lt: cutoff }, expiresAt: { lt: cutoff } } satisfies Prisma.UserMfaEnrollmentEmailChallengeWhereInput;
}

/**
 * Deletes retired rows of every account, oldest expiry first, at most
 * `maxBatches` x `batchSize` per run; `remaining` says the cap was hit.
 * Global by design: the rows belong to users, not vendors, and only their age
 * decides. Accepts a client or an interactive transaction.
 *
 * A10-02: then the accounts' wrong-code records (`AccountEmailCodeFailure`)
 * older than the sliding window plus its margin, under the same caps;
 * `deleted` counts both kinds of rows.
 */
export async function purgeExpiredAccountEmailCodes(
  db: Pick<Prisma.TransactionClient, "$executeRaw">,
  options: { now?: Date; batchSize?: number; maxBatches?: number } = {},
) {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? ACCOUNT_EMAIL_CODE_PURGE_BATCH_SIZE;
  const maxBatches = options.maxBatches ?? ACCOUNT_EMAIL_CODE_PURGE_MAX_BATCHES;
  const { createdAt, expiresAt } = retiredAccountEmailCodeWhere(now);
  let deleted = 0;
  let remaining = true;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const affected = await db.$executeRaw`
      DELETE FROM "UserMfaEnrollmentEmailChallenge"
       WHERE "id" IN (
         SELECT "id" FROM "UserMfaEnrollmentEmailChallenge"
          WHERE "expiresAt" < ${expiresAt.lt}
            AND "createdAt" < ${createdAt.lt}
          ORDER BY "expiresAt", "id"
          LIMIT ${batchSize}
       )`;
    deleted += affected;
    if (affected < batchSize) {
      remaining = false;
      break;
    }
  }
  // A10-02: the account wrong-code records past the sliding window, same caps.
  const failures = await purgeExpiredAccountEmailCodeFailures(db, { now, batchSize, maxBatches });
  return { deleted: deleted + failures.deleted, remaining: remaining || failures.remaining };
}
