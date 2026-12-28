import { Prisma, type PrismaClient } from "@prisma/client";

import { ledgerCentsToNumber } from "@/lib/ledger-cents";
import { monthRange } from "@/lib/billing";
import { billingOpenForMonth } from "@/lib/plan-fee-month";
import { settlementMonthEnded } from "@/lib/settlement-period";
import { settlementMonthPlanModeSql } from "@/lib/settlement-plan";

/** The most rows the settlements page lists. */
export const OPEN_INVOICE_DIFFERENCES_SHOWN = 50;

export type OpenInvoiceDifference = {
  invoiceId: string;
  invoiceNumber: string;
  vendorId: string;
  vendorName: string;
  monthKey: string;
  /** A locked settlement cannot be generated again, so neither can its invoice. */
  settlementLocked: boolean;
  /** Generating the month again by hand changes the invoice: not locked, over, and the merchant had the billing module then and has it now. */
  canRegenerate: boolean;
  invoiceTotalCents: number;
  calculatedTotalCents: number;
};

/**
 * A21-01, platform finance only: unpaid invoices whose amounts are no longer
 * what the month adds up to. The settlement of such a month stores the latest
 * plan fees (billing-cycle.ts); its transaction service fee is on the invoice
 * only for a merchant that collects by itself, as in calculateSettlement. A
 * month without a plan is left out: its invoice stays payable as it was issued
 * (A20-11). One read over the open invoices of every merchant, then the module
 * of the rows shown. `vendorIds` narrows it for tests, as in billing-cycle-job.ts.
 */
export async function readOpenInvoiceDifferences(
  db: Pick<PrismaClient, "$queryRaw" | "vendor" | "auditLog">,
  { vendorIds, now = new Date() }: { vendorIds?: readonly string[]; now?: Date } = {},
): Promise<{ rows: OpenInvoiceDifference[]; truncated: boolean }> {
  const rows = await db.$queryRaw<Array<Omit<OpenInvoiceDifference, "calculatedTotalCents" | "canRegenerate"> & { calculatedTotalCents: bigint }>>`
    SELECT open."invoiceId", open."invoiceNumber", open."vendorId", v."name" AS "vendorName", open."monthKey",
      open."settlementLocked", open."invoiceTotalCents", open."planFeeCents" + fee."invoicedCents" AS "calculatedTotalCents"
    FROM (
      SELECT i."id" AS "invoiceId", i."invoiceNumber", i."vendorId", i."monthKey", i."totalCents" AS "invoiceTotalCents",
        i."transactionServiceFeeCents" AS "invoiceTransactionFeeCents", s."transactionServiceFeeCents", s."lockedAt" IS NOT NULL AS "settlementLocked",
        s."monthlyFeeCents" + s."overflowFeeCents" + s."paymentServiceFeeCents" + s."affiliateManagementFeeCents" AS "planFeeCents",
        (i."monthlyFeeCents", i."overflowFeeCents", i."paymentServiceFeeCents", i."affiliateManagementFeeCents")
          IS DISTINCT FROM (s."monthlyFeeCents", s."overflowFeeCents", s."paymentServiceFeeCents", s."affiliateManagementFeeCents") AS "planFeesDiffer",
        ${settlementMonthPlanModeSql(Prisma.sql`i."vendorId"`, Prisma.sql`i."monthKey"`)} AS "planMode"
      FROM "Invoice" i
      JOIN "Settlement" s ON s."vendorId" = i."vendorId" AND s."monthKey" = i."monthKey"
      WHERE i."status" IN ('issued', 'overdue') AND i."invoiceType" = 'monthly'
        ${vendorIds ? Prisma.sql`AND i."vendorId" IN (${Prisma.join([...vendorIds])})` : Prisma.empty}
    ) open
    CROSS JOIN LATERAL (SELECT CASE WHEN open."planMode" = 'platform' THEN 0 ELSE open."transactionServiceFeeCents" END AS "invoicedCents") fee
    JOIN "Vendor" v ON v."id" = open."vendorId"
    WHERE open."planMode" IS NOT NULL AND (open."planFeesDiffer" OR open."invoiceTransactionFeeCents" <> fee."invoicedCents")
    ORDER BY open."monthKey", v."name", open."invoiceId"
    LIMIT ${OPEN_INVOICE_DIFFERENCES_SHOWN + 1}
  `;
  const shown: OpenInvoiceDifference[] = [];
  for (const row of rows.slice(0, OPEN_INVOICE_DIFFERENCES_SHOWN)) {
    const canRegenerate = !row.settlementLocked && settlementMonthEnded(row.monthKey, now)
      && await billingOpenForMonth(db, row.vendorId, monthRange(row.monthKey).end);
    shown.push({ ...row, canRegenerate, calculatedTotalCents: ledgerCentsToNumber(row.calculatedTotalCents) });
  }
  return {
    rows: shown,
    truncated: rows.length > OPEN_INVOICE_DIFFERENCES_SHOWN,
  };
}

export type DuplicateMonthInvoices = {
  vendorId: string;
  vendorName: string;
  monthKey: string;
  /** Every monthly invoice of the month that is not void, oldest first. */
  invoices: Array<{ id: string; invoiceNumber: string; status: string; totalCents: number }>;
};

/**
 * A21-11 (A21-01 recheck MINOR-A): months for which an earlier version issued
 * more than one monthly invoice. Nothing issues a second one any more, but
 * each of these can still be paid, and the settlement follows only one of
 * them (monthInvoice in billing-cycle.ts). Read-only, for platform finance.
 */
export async function readDuplicateMonthInvoices(
  db: Pick<PrismaClient, "$queryRaw">,
  { vendorIds }: { vendorIds?: readonly string[] } = {},
): Promise<{ rows: DuplicateMonthInvoices[]; truncated: boolean }> {
  const rows = await db.$queryRaw<DuplicateMonthInvoices[]>`
    SELECT i."vendorId", v."name" AS "vendorName", i."monthKey",
      jsonb_agg(jsonb_build_object('id', i."id", 'invoiceNumber', i."invoiceNumber", 'status', i."status", 'totalCents', i."totalCents")
        ORDER BY i."createdAt", i."id") AS "invoices"
    FROM "Invoice" i
    JOIN "Vendor" v ON v."id" = i."vendorId"
    WHERE i."invoiceType" = 'monthly' AND i."status" <> 'void'
      ${vendorIds ? Prisma.sql`AND i."vendorId" IN (${Prisma.join([...vendorIds])})` : Prisma.empty}
    GROUP BY i."vendorId", v."name", i."monthKey"
    HAVING COUNT(*) > 1
    ORDER BY i."monthKey" DESC, v."name", i."vendorId"
    LIMIT ${OPEN_INVOICE_DIFFERENCES_SHOWN + 1}
  `;
  return { rows: rows.slice(0, OPEN_INVOICE_DIFFERENCES_SHOWN), truncated: rows.length > OPEN_INVOICE_DIFFERENCES_SHOWN };
}
