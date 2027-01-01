import { Prisma } from "@prisma/client";

import { PLATFORM_PAID_PROMOTER_SQL } from "@/lib/course-share-month";
import { SETTLED_PAYMENT_STATUSES } from "@/lib/settlement-month-scope";
import { SETTLEMENT_MONTH_SQL } from "@/lib/settlement-month-key-sql";

export { SETTLEMENT_MONTH_SQL };

/**
 * A20-11: the settlement-month rules as SQL, for reads over many merchants
 * (the platform settlements page and scripts/settlement-missed-payments.ts).
 * `p` is always the "PaymentTransaction" alias.
 */

/** SETTLEMENT_REVENUE_TRANSACTION_WHERE. */
const REVENUE = Prisma.sql`(p."purpose" = 'buyer_order' OR (p."purpose" = 'unclassified'
    AND EXISTS (SELECT 1 FROM "CommerceOrder" o WHERE o."primaryPaymentTransactionId" = p."id" AND o."vendorId" = p."vendorId")))`;

/** SETTLED_PAYMENT_STATUSES and SETTLEMENT_REVENUE_TRANSACTION_WHERE. */
export const SETTLED_REVENUE_SQL = Prisma.sql`p."status" IN (${Prisma.join(SETTLED_PAYMENT_STATUSES)}) AND ${REVENUE}`;


export const CURRENT_MONTH_SQL = Prisma.sql`to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM')`;

/** What a month without a settlement holds. A month can hold all four. */
export type UnsettledMoney = {
  /** Collected payments: not paid out until the month is settled. */
  paymentCount: number;
  grossAmountCents: number;
  /** Refunds booked into the month: not deducted until the month is settled. */
  refundCount: number;
  refundAmountCents: number;
  /** Negative balance carried into the month (<= 0): not deducted until the month is settled. */
  carriedInCents: number;
  /** Students' course shares taken back in the month (A22-06): not returned to the merchant until the month is settled. */
  courseShareReturnedCents: number;
};
export type UnsettledMoneyRow = { [Key in keyof UnsettledMoney]: Key extends `${string}Cents` ? bigint : number };

/**
 * Subquery: one row per merchant and month that has money
 * (the sources of vendorIdsWithSettlementMoney) but no settlement.
 * `months` are consecutive month keys; without them, every ended month.
 */
export function monthsWithoutSettlementSql(months?: { oldest: string; newest: string }) {
  const inMonths = (monthKey: Prisma.Sql) => months
    ? Prisma.sql`${monthKey} BETWEEN ${months.oldest} AND ${months.newest}`
    : Prisma.sql`${monthKey} < ${CURRENT_MONTH_SQL}`;
  const paymentMonths = months
    ? Prisma.sql`((p."settlementMonthKey" BETWEEN ${months.oldest} AND ${months.newest})
          OR (p."settlementMonthKey" IS NULL AND p."occurredAt" >= to_date(${months.oldest} || '-01', 'YYYY-MM-DD')
            AND p."occurredAt" < to_date(${months.newest} || '-01', 'YYYY-MM-DD') + interval '1 month'))`
    : inMonths(SETTLEMENT_MONTH_SQL);
  return Prisma.sql`(
    SELECT money."vendorId", money."monthKey",
           sum(money."payments")::int AS "paymentCount", sum(money."gross")::bigint AS "grossAmountCents",
           sum(money."refunds")::int AS "refundCount", sum(money."refunded")::bigint AS "refundAmountCents",
           sum(money."carried")::bigint AS "carriedInCents", sum(money."returned")::bigint AS "courseShareReturnedCents"
    FROM (
      SELECT p."vendorId", ${SETTLEMENT_MONTH_SQL} AS "monthKey", count(*) AS "payments", sum(p."grossAmountCents") AS "gross", 0 AS "refunds", 0 AS "refunded", 0 AS "carried", 0 AS "returned"
      FROM "PaymentTransaction" p WHERE ${SETTLED_REVENUE_SQL} AND ${paymentMonths} GROUP BY 1, 2
      UNION ALL
      SELECT r."vendorId", r."monthKey", 0, 0, count(*), sum(r."refundAmountCents"), 0, 0
      FROM "RefundRecord" r JOIN "PaymentTransaction" p ON p."id" = r."paymentTransactionId" AND p."vendorId" = r."vendorId"
      WHERE r."status" = 'processed' AND ${REVENUE} AND ${inMonths(Prisma.sql`r."monthKey"`)} GROUP BY 1, 2
      UNION ALL
      SELECT c."vendorId", c."targetMonthKey", 0, 0, 0, 0, sum(c."amountCents"), 0
      FROM "SettlementAdjustmentLedgerEntry" c
      WHERE c."amountCents" <> 0 AND ${inMonths(Prisma.sql`c."targetMonthKey"`)} GROUP BY 1, 2
      UNION ALL
      SELECT e."vendorId", e."settlementMonthKey", 0, 0, 0, 0, 0, -sum(e."amountCents")
      FROM "CourseCommissionLedgerEntry" e
      JOIN "CourseCommissionAllocation" a ON a."vendorId" = e."vendorId" AND a."id" = e."courseCommissionAllocationId"
      JOIN "PaymentTransaction" p ON p."vendorId" = a."vendorId" AND p."id" = a."paymentTransactionId"
      WHERE e."amountCents" < 0 AND e."settlementMonthKey" IS NOT NULL AND ${inMonths(Prisma.sql`e."settlementMonthKey"`)}
        AND ${PLATFORM_PAID_PROMOTER_SQL} GROUP BY 1, 2
    ) money
    WHERE NOT EXISTS (SELECT 1 FROM "Settlement" s WHERE s."vendorId" = money."vendorId" AND s."monthKey" = money."monthKey")
    GROUP BY 1, 2
  )`;
}
