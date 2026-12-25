import { Prisma, type PrismaClient } from "@prisma/client";
import { ensurePlatformReferralMonth } from "@/lib/platform-referral-tier";
import { isRetryableTransactionConflict, runSerializable } from "@/lib/serializable-retry";
import { utcMonthKey } from "@/lib/settlement-month-scope";

/** Referrers handled in one run; the next run continues with the rest. */
export const PLATFORM_REFERRAL_TIER_JOB_LIMIT = 200;

/**
 * Daily job (A21-10): stores the current month's level of every self-serve
 * referrer who has a referred payment or agreed rates and has no row for the
 * month yet. Runs every day and is a no-op once the month is complete, so a
 * missed first of the month is made up the day after; a checkout or payment in
 * between stores its own referrer's row with the same result
 * (ensurePlatformReferralMonth). Other referrers have no merchant to count:
 * their row is written when a friend first chooses a plan.
 */
export async function ensurePlatformReferralMonths(db: PrismaClient, input: { now: Date; limit?: number }) {
  const monthKey = utcMonthKey(input.now);
  const limit = input.limit ?? PLATFORM_REFERRAL_TIER_JOB_LIMIT;
  const missing = await db.$queryRaw<{ ownerUserId: string; total: number }[]>(Prisma.sql`
    SELECT code."selfServeOwnerUserId" AS "ownerUserId", (COUNT(*) OVER ())::int AS "total"
    FROM "PlatformReferralCode" code
    WHERE code."selfServeOwnerUserId" IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM "PlatformReferralMonthlyTier" month
        WHERE month."ownerUserId" = code."selfServeOwnerUserId" AND month."monthKey" = ${monthKey}
      )
      AND (
        EXISTS (SELECT 1 FROM "PlatformReferralCommission" c WHERE c."ownerUserId" = code."selfServeOwnerUserId" AND c."kind" = 'first_payment')
        OR EXISTS (SELECT 1 FROM "PlatformReferralNegotiatedTerms" terms WHERE terms."activeOwnerUserId" = code."selfServeOwnerUserId")
      )
    ORDER BY code."selfServeOwnerUserId"
    LIMIT ${limit}`);
  // One short transaction per referrer, one after the other: a payment of the
  // same referrer waits for one row at most.
  // One referrer that fails does not keep the others waiting for another day.
  const failures: unknown[] = [];
  for (const { ownerUserId } of missing) {
    try {
      await runSerializable(db, (tx) => ensurePlatformReferralMonth(tx, { ownerUserId, monthKey, now: input.now }), {
        attempts: 5, retryOn: isRetryableTransactionConflict,
      });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, `${failures.length} platform referral levels were not stored`);
  return { monthKey, created: missing.length, remaining: (missing[0]?.total ?? 0) - missing.length };
}
