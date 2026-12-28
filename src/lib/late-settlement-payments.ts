import { Prisma, type PrismaClient } from "@prisma/client";

import { ledgerCentsToNumber } from "@/lib/ledger-cents";
import { platformCollectsSql } from "@/lib/settlement-plan";

/** Order numbers shown per group; the count and the amount always cover every payment. */
export const LATE_PAYMENT_ORDER_NUMBER_LIMIT = 20;

export type LateSettlementPayments = {
  /** The UTC month the payments were made in; its settlement was locked before they were booked. */
  paidMonthKey: string;
  paymentCount: number;
  /** Before fees and refunds. */
  grossAmountCents: number;
  orderNumbers: string[];
  /** The settlement month is one the merchant collects itself (byo): the platform pays nothing out for it. */
  merchantCollected: boolean;
};

const groupKey = (vendorId: string, monthKey: string) => `${vendorId}:${monthKey}`;

/**
 * A20-11: the late payments each settlement month includes, for the settlement
 * pages. Without a vendor id it reads every vendor (platform finance only).
 * One grouped read over the late payments' own partial index.
 */
export async function readLateSettlementPayments(db: Pick<PrismaClient, "$queryRaw">, scope: { vendorId: string } | "all-vendors") {
  const rows = await db.$queryRaw<Array<{
    vendorId: string; settlementMonthKey: string; paidMonthKey: string; paymentCount: number; grossAmountCents: bigint; orderNumbers: string[] | null; platformCollects: boolean;
  }>>`
    SELECT late.*, ${platformCollectsSql(Prisma.sql`late."vendorId"`, Prisma.sql`late."settlementMonthKey"`)} AS "platformCollects"
    FROM (SELECT "vendorId", "settlementMonthKey", to_char("occurredAt", 'YYYY-MM') AS "paidMonthKey",
           count(*)::int AS "paymentCount", sum("grossAmountCents")::bigint AS "grossAmountCents",
           (array_agg("orderNumber" ORDER BY "occurredAt", "id") FILTER (WHERE "orderNumber" IS NOT NULL))[1:${Prisma.raw(String(LATE_PAYMENT_ORDER_NUMBER_LIMIT))}] AS "orderNumbers"
    FROM "PaymentTransaction"
    WHERE "settlementMonthKey" IS NOT NULL
      ${scope === "all-vendors" ? Prisma.empty : Prisma.sql`AND "vendorId" = ${scope.vendorId}`}
    GROUP BY 1, 2, 3) late
    ORDER BY 1, 2, 3
  `;
  const byMonth = new Map<string, LateSettlementPayments[]>();
  for (const { vendorId, settlementMonthKey, platformCollects, ...row } of rows) {
    const key = groupKey(vendorId, settlementMonthKey);
    byMonth.set(key, [...byMonth.get(key) ?? [], { ...row, grossAmountCents: ledgerCentsToNumber(row.grossAmountCents), orderNumbers: row.orderNumbers ?? [], merchantCollected: platformCollects === false }]);
  }
  return (settlement: { vendorId: string; monthKey: string }) => byMonth.get(groupKey(settlement.vendorId, settlement.monthKey)) ?? [];
}
