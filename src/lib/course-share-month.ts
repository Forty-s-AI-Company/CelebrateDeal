import { Prisma, type PrismaClient } from "@prisma/client";

import { ledgerCentsToNumber } from "@/lib/ledger-cents";
import { settlementMonthPaymentWhere } from "@/lib/settlement-month-scope";
import { SETTLEMENT_MONTH_SQL } from "@/lib/settlement-month-key-sql";
import { platformCollectsSql } from "@/lib/settlement-plan";

/**
 * A22-06: which settlement month every course ledger entry belongs to, and who
 * pays it. The merchant settlement, the payouts created by the lock, the
 * payment and void of a student's payouts, and the earnings pages all add up
 * the ledger through this file, so they can never disagree.
 *
 * - Month: `settlementMonthKey` when set (a refund, lost dispute or void),
 *   otherwise the settlement month of the payment. An entry is never added to
 *   a month that is already locked (course-commission-accounting.ts).
 * - Payer: the teacher's share is part of the merchant's own payout
 *   (`settlement`). A student's share is paid by the platform, and withheld
 *   from the merchant payout, when the platform collected the month the share
 *   was accrued in; otherwise by the merchant. A reversal always follows its
 *   accrual, so what was withheld is given back also after the merchant
 *   changed to collecting by itself.
 */
export type CourseSharePayer = "platform" | "merchant";
export type CoursePayoutPayer = CourseSharePayer | "settlement";
export type CourseRecipientRole = "content_owner" | "promoter";

export type CourseShareGroup = {
  recipientMembershipId: string;
  recipientRole: CourseRecipientRole;
  payer: CoursePayoutPayer;
  amountCents: number;
};

type RawDb = Pick<PrismaClient, "$queryRaw">;

/** The month of ledger entry `e` of a payment `p`. */
const ENTRY_MONTH_SQL = Prisma.sql`COALESCE(e."settlementMonthKey", ${SETTLEMENT_MONTH_SQL})`;

/** The month allocation `a` of payment `p` was accrued in. */
export const ACCRUAL_MONTH_SQL = Prisma.sql`COALESCE((
    SELECT accrual."settlementMonthKey" FROM "CourseCommissionLedgerEntry" accrual
    WHERE accrual."vendorId" = a."vendorId" AND accrual."courseCommissionAllocationId" = a."id"
      AND accrual."entryType" = 'accrual' AND a."recipientRole" = 'promoter'
    ORDER BY accrual."createdAt", accrual."id" LIMIT 1
  ), ${SETTLEMENT_MONTH_SQL})`;

/** Who pays the shares accrued in a month: what its lock stored, or the plan that covers it while it is open. */
function payerSql(vendorId: Prisma.Sql, accrualMonth: Prisma.Sql) {
  return Prisma.sql`COALESCE((
      SELECT s."coursePromoterPayer" FROM "Settlement" s
      WHERE s."vendorId" = ${vendorId} AND s."monthKey" = ${accrualMonth} AND s."lockedAt" IS NOT NULL
    ), CASE WHEN ${platformCollectsSql(vendorId, accrualMonth)} THEN 'platform' ELSE 'merchant' END)`;
}

/**
 * Allocation `a` of payment `p` is a student's share that the platform pays
 * (review MINOR-2/3): every reader that must leave merchant-paid shares out
 * uses this, never its own condition.
 */
export const PLATFORM_PAID_PROMOTER_SQL = Prisma.sql`(a."recipientRole" = 'promoter' AND ${payerSql(Prisma.sql`a."vendorId"`, ACCRUAL_MONTH_SQL)} = 'platform')`;

/** What the month adds up to per recipient, role and payer. One grouped read, whatever the number of sales. */
export async function readCourseSharesOfMonth(
  db: RawDb,
  input: { vendorId: string; monthKey: string; recipientMembershipId?: string },
): Promise<CourseShareGroup[]> {
  const { vendorId, monthKey } = input;
  const recipient = input.recipientMembershipId === undefined
    ? Prisma.empty
    : Prisma.sql`AND a."recipientMembershipId" = ${input.recipientMembershipId}`;
  const columns = Prisma.sql`a."vendorId", a."recipientMembershipId", a."recipientRole", ${ACCRUAL_MONTH_SQL} AS "accrualMonth", e."amountCents"`;
  const rows = await db.$queryRaw<Array<Omit<CourseShareGroup, "amountCents"> & { amountCents: bigint }>>`
    WITH entries AS (
      SELECT ${columns}
      FROM "CourseCommissionLedgerEntry" e
      JOIN "CourseCommissionAllocation" a ON a."vendorId" = e."vendorId" AND a."id" = e."courseCommissionAllocationId"
      JOIN "PaymentTransaction" p ON p."vendorId" = a."vendorId" AND p."id" = a."paymentTransactionId"
      WHERE e."vendorId" = ${vendorId} AND e."settlementMonthKey" = ${monthKey} ${recipient}
      UNION ALL
      SELECT ${columns}
      FROM "PaymentTransaction" p
      JOIN "CourseCommissionAllocation" a ON a."vendorId" = p."vendorId" AND a."paymentTransactionId" = p."id"
      JOIN "CourseCommissionLedgerEntry" e ON e."vendorId" = a."vendorId" AND e."courseCommissionAllocationId" = a."id" AND e."settlementMonthKey" IS NULL
      WHERE p."vendorId" = ${vendorId} ${recipient}
        AND (p."settlementMonthKey" = ${monthKey}
          OR (p."settlementMonthKey" IS NULL AND p."occurredAt" >= to_date(${monthKey} || '-01', 'YYYY-MM-DD')
            AND p."occurredAt" < to_date(${monthKey} || '-01', 'YYYY-MM-DD') + interval '1 month'))
    ), months AS (
      SELECT "vendorId", "recipientMembershipId", "recipientRole", "accrualMonth", sum("amountCents")::bigint AS "amountCents"
      FROM entries GROUP BY 1, 2, 3, 4
    )
    SELECT m."recipientMembershipId", m."recipientRole",
           CASE WHEN m."recipientRole" = 'promoter' THEN ${payerSql(Prisma.sql`m."vendorId"`, Prisma.sql`m."accrualMonth"`)} ELSE 'settlement' END AS "payer",
           sum(m."amountCents")::bigint AS "amountCents"
    FROM months m GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
  `;
  return rows.map((row) => ({ ...row, amountCents: ledgerCentsToNumber(row.amountCents) }));
}

/** The ledger entries of a month, for the pages that list them. `range` is `monthRange(monthKey)`. */
export function courseLedgerMonthWhere(monthKey: string, range: { start: Date; end: Date }) {
  return {
    OR: [
      { settlementMonthKey: monthKey },
      { settlementMonthKey: null, allocation: { paymentTransaction: settlementMonthPaymentWhere(monthKey, range) } },
    ],
  } satisfies Prisma.CourseCommissionLedgerEntryWhereInput;
}

/** What the month takes from the merchant payout for students, or gives back when negative. */
export function withheldPromoterShareCents(groups: readonly CourseShareGroup[]) {
  return groups.reduce((sum, group) => (group.payer === "platform" ? sum + group.amountCents : sum), 0);
}

export type OpenPromoterShare = {
  vendorId: string;
  recipientMembershipId: string;
  payer: CourseSharePayer;
  /** Everything booked into months that are not locked yet. */
  amountCents: number;
  /** The refunds, lost disputes and voids among it (<= 0). */
  reversedCents: number;
};

/** The students' shares in months that are not locked yet, per membership and payer. */
export async function readOpenPromoterShares(
  db: RawDb,
  recipients: { vendorId?: string; membershipIds: readonly string[] },
): Promise<OpenPromoterShare[]> {
  if (recipients.membershipIds.length === 0) return [];
  const vendor = recipients.vendorId === undefined ? Prisma.empty : Prisma.sql`AND a."vendorId" = ${recipients.vendorId}`;
  const rows = await db.$queryRaw<Array<Omit<OpenPromoterShare, "amountCents" | "reversedCents"> & { amountCents: bigint; reversedCents: bigint }>>`
    WITH entries AS (
      SELECT a."vendorId", a."recipientMembershipId", ${ENTRY_MONTH_SQL} AS "entryMonth", ${ACCRUAL_MONTH_SQL} AS "accrualMonth", e."amountCents"
      FROM "CourseCommissionAllocation" a
      JOIN "CourseCommissionLedgerEntry" e ON e."vendorId" = a."vendorId" AND e."courseCommissionAllocationId" = a."id"
      JOIN "PaymentTransaction" p ON p."vendorId" = a."vendorId" AND p."id" = a."paymentTransactionId"
      WHERE a."recipientRole" = 'promoter' AND a."recipientMembershipId" IN (${Prisma.join([...recipients.membershipIds])}) ${vendor}
    ), months AS (
      SELECT "vendorId", "recipientMembershipId", "accrualMonth", sum("amountCents")::bigint AS "amountCents",
             COALESCE(sum("amountCents") FILTER (WHERE "amountCents" < 0), 0)::bigint AS "reversedCents"
      FROM entries
      WHERE NOT EXISTS (
        SELECT 1 FROM "Settlement" locked
        WHERE locked."vendorId" = entries."vendorId" AND locked."monthKey" = entries."entryMonth" AND locked."lockedAt" IS NOT NULL
      )
      GROUP BY 1, 2, 3
    )
    SELECT m."vendorId", m."recipientMembershipId", ${payerSql(Prisma.sql`m."vendorId"`, Prisma.sql`m."accrualMonth"`)} AS "payer",
           sum(m."amountCents")::bigint AS "amountCents", sum(m."reversedCents")::bigint AS "reversedCents"
    FROM months m GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
  `;
  return rows.map((row) => ({ ...row, amountCents: ledgerCentsToNumber(row.amountCents), reversedCents: ledgerCentsToNumber(row.reversedCents) }));
}
