import { Prisma, type PrismaClient } from "@prisma/client";

import { monthRange, SETTLEMENT_REVENUE_TRANSACTION_WHERE } from "@/lib/billing";
import { PLATFORM_PAID_PROMOTER_SQL } from "@/lib/course-share-month";
import { ledgerCentsToNumber } from "@/lib/ledger-cents";
import { SETTLED_PAYMENT_STATUSES, settlementMonthPaymentWhere } from "@/lib/settlement-month-scope";
import { monthsWithoutSettlementSql, type UnsettledMoney, type UnsettledMoneyRow } from "@/lib/settlement-month-sql";

/**
 * A20-11 round 2: every merchant with something to settle in the month,
 * whatever its plan: collected merchant revenue, a refund booked into the
 * month, a balance carried into it, a student's course share taken back in it
 * (A22-06), or a draft that is not locked yet. Five grouped reads, whatever the
 * number of merchants.
 */
export async function vendorIdsWithSettlementMoney(
  db: Pick<PrismaClient, "paymentTransaction" | "refundRecord" | "settlementAdjustmentLedgerEntry" | "settlement" | "$queryRaw">,
  monthKey: string,
  vendorIds?: readonly string[],
) {
  const scope = vendorIds ? { vendorId: { in: [...vendorIds] } } : {};
  const [payments, refunds, carries, courseShares, drafts] = await Promise.all([
    db.paymentTransaction.groupBy({
      by: ["vendorId"],
      where: {
        ...scope,
        status: { in: SETTLED_PAYMENT_STATUSES },
        AND: [SETTLEMENT_REVENUE_TRANSACTION_WHERE, settlementMonthPaymentWhere(monthKey, monthRange(monthKey))],
      },
    }),
    db.refundRecord.groupBy({
      by: ["vendorId"],
      where: { ...scope, monthKey, status: "processed", paymentTransaction: SETTLEMENT_REVENUE_TRANSACTION_WHERE },
    }),
    db.settlementAdjustmentLedgerEntry.groupBy({ by: ["vendorId"], where: { ...scope, targetMonthKey: monthKey, amountCents: { not: 0 } } }),
    // Every other course share belongs to a payment or a refund of the month; a share the merchant pays is not the platform's money.
    vendorIds?.length === 0 ? [] : db.$queryRaw<Array<{ vendorId: string }>>`
      SELECT DISTINCT e."vendorId"
      FROM "CourseCommissionLedgerEntry" e
      JOIN "CourseCommissionAllocation" a ON a."vendorId" = e."vendorId" AND a."id" = e."courseCommissionAllocationId"
      JOIN "PaymentTransaction" p ON p."vendorId" = a."vendorId" AND p."id" = a."paymentTransactionId"
      WHERE e."settlementMonthKey" = ${monthKey} AND e."amountCents" <> 0 AND ${PLATFORM_PAID_PROMOTER_SQL}
        ${vendorIds ? Prisma.sql`AND e."vendorId" IN (${Prisma.join([...vendorIds])})` : Prisma.empty}
    `,
    db.settlement.groupBy({ by: ["vendorId"], where: { ...scope, monthKey, lockedAt: null } }),
  ]);
  return [...new Set([...payments, ...refunds, ...carries, ...courseShares, ...drafts].map((row) => row.vendorId))].sort();
}

/** Ended months the settlements page looks back over, and the most rows it lists. */
export const UNSETTLED_MONTHS_SHOWN = 3;
export const UNSETTLED_ROWS_SHOWN = 50;

export type UnsettledMonth = { vendorId: string; vendorName: string; monthKey: string } & UnsettledMoney;

/** The last ended UTC months, newest first. */
export function lastEndedMonthKeys(now: Date, count = UNSETTLED_MONTHS_SHOWN) {
  return Array.from({ length: count }, (_, index) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1 - index, 1)).toISOString().slice(0, 7));
}

/**
 * A20-11 round 2, platform finance only: merchants with money in a recently
 * ended month but no settlement for it: collected payments nobody would pay
 * out, or refunds and a carried balance nobody would deduct (a later month
 * can be locked without them). One grouped read over every merchant.
 */
export async function readMonthsWithoutSettlement(db: Pick<PrismaClient, "$queryRaw">, now: Date): Promise<{ rows: UnsettledMonth[]; truncated: boolean }> {
  const monthKeys = lastEndedMonthKeys(now);
  const months = { oldest: monthKeys[monthKeys.length - 1]!, newest: monthKeys[0]! };
  const rows = await db.$queryRaw<Array<Pick<UnsettledMonth, "vendorId" | "vendorName" | "monthKey"> & UnsettledMoneyRow>>`
    SELECT unsettled.*, v."name" AS "vendorName"
    FROM ${monthsWithoutSettlementSql(months)} unsettled
    JOIN "Vendor" v ON v."id" = unsettled."vendorId"
    ORDER BY unsettled."monthKey", v."name", unsettled."vendorId"
    LIMIT ${UNSETTLED_ROWS_SHOWN + 1}
  `;
  return {
    rows: rows.slice(0, UNSETTLED_ROWS_SHOWN).map((row) => ({
      ...row,
      grossAmountCents: ledgerCentsToNumber(row.grossAmountCents),
      refundAmountCents: ledgerCentsToNumber(row.refundAmountCents),
      carriedInCents: ledgerCentsToNumber(row.carriedInCents),
      courseShareReturnedCents: ledgerCentsToNumber(row.courseShareReturnedCents),
    })),
    truncated: rows.length > UNSETTLED_ROWS_SHOWN,
  };
}
