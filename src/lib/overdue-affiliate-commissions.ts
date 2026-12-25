import { Prisma, type PrismaClient } from "@prisma/client";

import { ledgerCentsToNumber } from "@/lib/ledger-cents";
import { lastEndedMonthKeys } from "@/lib/settlement-money";

/** The most rows the settlements page lists. */
export const OVERDUE_COMMISSIONS_SHOWN = 50;

export type OverdueAffiliateCommissions = {
  vendorId: string;
  vendorName: string;
  monthKey: string;
  commissionCount: number;
  /** What the immutable ledger still owes for them, after refunds. */
  balanceCents: number;
  /** `none`: the month has no settlement yet; `draft`: it was never locked; `locked`: the next lock of a later month moves them (A20-04). */
  settlement: "none" | "draft" | "locked";
};

/**
 * A21-11 (A20-04 review m-5): affiliate commissions of a month before last
 * month that are still in no payout. Only locking a settlement creates the
 * payout, and the daily job generates last month only, so nobody was told
 * about an older month that was never generated or never locked. Read-only,
 * for platform finance; amounts come from the ledger.
 */
export async function readOverdueAffiliateCommissions(
  db: Pick<PrismaClient, "$queryRaw">,
  { vendorIds, now = new Date() }: { vendorIds?: readonly string[]; now?: Date } = {},
): Promise<{ rows: OverdueAffiliateCommissions[]; truncated: boolean }> {
  const lastMonthKey = lastEndedMonthKeys(now, 1)[0]!;
  const rows = await db.$queryRaw<Array<Omit<OverdueAffiliateCommissions, "balanceCents"> & { balanceCents: bigint }>>`
    SELECT late."vendorId", v."name" AS "vendorName", late."monthKey", COUNT(*)::int AS "commissionCount",
      SUM(late."balanceCents")::bigint AS "balanceCents",
      CASE WHEN s."id" IS NULL THEN 'none' WHEN s."lockedAt" IS NULL THEN 'draft' ELSE 'locked' END AS "settlement"
    FROM (
      SELECT c."vendorId", c."monthKey", (
        SELECT COALESCE(SUM(l."amountCents"), 0) FROM "AffiliateCommissionLedgerEntry" l
        WHERE l."vendorId" = c."vendorId" AND l."affiliateCommissionId" = c."id"
      ) AS "balanceCents"
      FROM "AffiliateCommission" c
      WHERE c."status" IN ('pending', 'approved') AND c."affiliateId" IS NOT NULL AND c."monthKey" < ${lastMonthKey}
        ${vendorIds ? Prisma.sql`AND c."vendorId" IN (${Prisma.join([...vendorIds])})` : Prisma.empty}
    ) late
    JOIN "Vendor" v ON v."id" = late."vendorId"
    LEFT JOIN "Settlement" s ON s."vendorId" = late."vendorId" AND s."monthKey" = late."monthKey"
    WHERE late."balanceCents" > 0
    GROUP BY late."vendorId", v."name", late."monthKey", s."id", s."lockedAt"
    ORDER BY late."monthKey", v."name", late."vendorId"
    LIMIT ${OVERDUE_COMMISSIONS_SHOWN + 1}
  `;
  return {
    rows: rows.slice(0, OVERDUE_COMMISSIONS_SHOWN).map((row) => ({ ...row, balanceCents: ledgerCentsToNumber(row.balanceCents) })),
    truncated: rows.length > OVERDUE_COMMISSIONS_SHOWN,
  };
}
