import type { PrismaClient } from "@prisma/client";

/**
 * A22-06 review MINOR-1: read-only checks after code from before A22-06 ran
 * against this schema (a program rollback). That code books course refunds
 * and voids without a settlement month, rewrites the pending payout of the
 * sale's month, and locks months without withholding the students' shares.
 * Each statement is copied verbatim into docs/codex-goal/PRISMA_INVARIANTS.md
 * (a test keeps them equal); none of them writes anything.
 */
export const COURSE_ENTRIES_WITHOUT_MONTH_SQL = `SELECT e."vendorId", e."id", e."entryType", e."amountCents", e."createdAt" FROM "CourseCommissionLedgerEntry" e WHERE e."settlementMonthKey" IS NULL AND e."entryType" IN ('refund', 'reversal', 'dispute_lost') AND e."amountCents" <> 0 ORDER BY e."vendorId", e."createdAt", e."id";`;

/** Months locked without a payer that hold course sales. Months locked before A22-06 was deployed are listed too: compare `lockedAt`. */
export const COURSE_MONTHS_LOCKED_WITHOUT_PAYER_SQL = `SELECT s."vendorId", s."monthKey", s."lockedAt" FROM "Settlement" s WHERE s."lockedAt" IS NOT NULL AND s."coursePromoterPayer" IS NULL AND EXISTS (SELECT 1 FROM "CourseCommissionAllocation" a JOIN "PaymentTransaction" p ON p."vendorId" = a."vendorId" AND p."id" = a."paymentTransactionId" WHERE a."vendorId" = s."vendorId" AND COALESCE(p."settlementMonthKey", to_char(p."occurredAt", 'YYYY-MM')) = s."monthKey") ORDER BY s."vendorId", s."monthKey";`;

/** The current code never changes the amounts of a payout row after the lock, and its outcomes leave `pending`. */
export const COURSE_PAYOUTS_CHANGED_AFTER_LOCK_SQL = `SELECT c."vendorId", c."id", c."monthKey", c."recipientMembershipId", c."recipientRole", c."payer", c."finalAmountCents", c."createdAt", c."updatedAt" FROM "CoursePayout" c WHERE c."payer" IS NOT NULL AND c."status" = 'pending' AND c."updatedAt" > c."createdAt" ORDER BY c."vendorId", c."monthKey", c."id";`;

type Db = Pick<PrismaClient, "$queryRawUnsafe">;

export async function readCourseRollbackLeftovers(db: Db) {
  const [entriesWithoutMonth, monthsLockedWithoutPayer, payoutsChangedAfterLock] = await Promise.all([
    db.$queryRawUnsafe<Array<{ vendorId: string; id: string; entryType: string; amountCents: number; createdAt: Date }>>(COURSE_ENTRIES_WITHOUT_MONTH_SQL),
    db.$queryRawUnsafe<Array<{ vendorId: string; monthKey: string; lockedAt: Date }>>(COURSE_MONTHS_LOCKED_WITHOUT_PAYER_SQL),
    db.$queryRawUnsafe<Array<{ vendorId: string; id: string; monthKey: string; recipientMembershipId: string; recipientRole: string; payer: string; finalAmountCents: number; createdAt: Date; updatedAt: Date }>>(COURSE_PAYOUTS_CHANGED_AFTER_LOCK_SQL),
  ]);
  return { entriesWithoutMonth, monthsLockedWithoutPayer, payoutsChangedAfterLock };
}
