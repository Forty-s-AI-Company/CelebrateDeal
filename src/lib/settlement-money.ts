import { Prisma, type PrismaClient } from "@prisma/client";

import { monthRange, SETTLEMENT_REVENUE_TRANSACTION_WHERE } from "@/lib/billing";
import { ledgerCentsToNumber } from "@/lib/ledger-cents";
import { SETTLED_PAYMENT_STATUSES, settlementMonthPaymentWhere } from "@/lib/settlement-month-scope";

/**
 * A20-11 round 2: every merchant with something to settle in the month,
 * whatever its plan: collected merchant revenue, a refund booked into the
 * month, a balance carried into it, or a draft that is not locked yet. Four
 * grouped reads, whatever the number of merchants.
 */
export async function vendorIdsWithSettlementMoney(
  db: Pick<PrismaClient, "paymentTransaction" | "refundRecord" | "settlementAdjustmentLedgerEntry" | "settlement">,
  monthKey: string,
  vendorIds?: readonly string[],
) {
  const scope = vendorIds ? { vendorId: { in: [...vendorIds] } } : {};
  const [payments, refunds, carries, drafts] = await Promise.all([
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
    db.settlement.groupBy({ by: ["vendorId"], where: { ...scope, monthKey, lockedAt: null } }),
  ]);
  return [...new Set([...payments, ...refunds, ...carries, ...drafts].map((row) => row.vendorId))].sort();
}

/** Ended months the settlements page looks back over, and the most rows it lists. */
export const UNSETTLED_MONTHS_SHOWN = 3;
export const UNSETTLED_ROWS_SHOWN = 50;

export type UnsettledMonth = { vendorId: string; vendorName: string; monthKey: string; paymentCount: number; grossAmountCents: number };

/** The last ended UTC months, newest first. */
export function lastEndedMonthKeys(now: Date, count = UNSETTLED_MONTHS_SHOWN) {
  return Array.from({ length: count }, (_, index) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1 - index, 1)).toISOString().slice(0, 7));
}

/**
 * A20-11 round 2, platform finance only: merchants that collected money in a
 * recently ended month but have no settlement for it. One grouped read over
 * every merchant; the payments are the ones settlementMonthPaymentWhere and
 * SETTLEMENT_REVENUE_TRANSACTION_WHERE select.
 */
export async function readMonthsWithoutSettlement(db: Pick<PrismaClient, "$queryRaw">, now: Date): Promise<{ rows: UnsettledMonth[]; truncated: boolean }> {
  const monthKeys = lastEndedMonthKeys(now);
  const oldest = monthKeys[monthKeys.length - 1]!, newest = monthKeys[0]!;
  const rows = await db.$queryRaw<Array<Omit<UnsettledMonth, "grossAmountCents"> & { grossAmountCents: bigint }>>`
    SELECT paid."vendorId", v."name" AS "vendorName", paid."monthKey", paid."paymentCount", paid."grossAmountCents"
    FROM (
      SELECT p."vendorId", COALESCE(p."settlementMonthKey", to_char(p."occurredAt", 'YYYY-MM')) AS "monthKey",
             count(*)::int AS "paymentCount", sum(p."grossAmountCents")::bigint AS "grossAmountCents"
      FROM "PaymentTransaction" p
      WHERE p."status" IN (${Prisma.join(SETTLED_PAYMENT_STATUSES)})
        AND (p."settlementMonthKey" IN (${Prisma.join(monthKeys)})
          OR (p."settlementMonthKey" IS NULL AND p."occurredAt" >= to_date(${oldest} || '-01', 'YYYY-MM-DD')
            AND p."occurredAt" < to_date(${newest} || '-01', 'YYYY-MM-DD') + interval '1 month'))
        AND (p."purpose" = 'buyer_order' OR (p."purpose" = 'unclassified'
          AND EXISTS (SELECT 1 FROM "CommerceOrder" o WHERE o."primaryPaymentTransactionId" = p."id" AND o."vendorId" = p."vendorId")))
      GROUP BY 1, 2
    ) paid
    JOIN "Vendor" v ON v."id" = paid."vendorId"
    WHERE NOT EXISTS (SELECT 1 FROM "Settlement" s WHERE s."vendorId" = paid."vendorId" AND s."monthKey" = paid."monthKey")
    ORDER BY paid."monthKey", v."name", paid."vendorId"
    LIMIT ${UNSETTLED_ROWS_SHOWN + 1}
  `;
  return {
    rows: rows.slice(0, UNSETTLED_ROWS_SHOWN).map((row) => ({ ...row, grossAmountCents: ledgerCentsToNumber(row.grossAmountCents) })),
    truncated: rows.length > UNSETTLED_ROWS_SHOWN,
  };
}
