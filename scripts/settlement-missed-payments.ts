/**
 * A20-11, read-only: finds buyer payments that no monthly settlement holds.
 *
 * Before A20-11 a payment booked after its month's settlement was locked was
 * in no settlement, so the merchant was never paid the money the platform
 * collected. A locked settlement stores the gross it added up (net of refunds,
 * plus the refunds), so a locked month whose payments now add up to more holds
 * at least one such payment. For each locked month that differs it lists the
 * payments booked after the lock: the time comes from the order event the
 * payment pipeline wrote in the same transaction (server time, never the
 * provider's).
 *
 * - `explained`: the listed payments add up to exactly the difference, so they
 *   are the missed ones. `missedNetCents` (gross minus both fees) is what the
 *   merchant is owed for them. Later refunds are NOT subtracted: a refund is
 *   already deducted in the month it was booked.
 * - not `explained`: finance has to look at the month by hand; do not pay from
 *   this list alone.
 *
 * It never changes data: every read runs in one `SET TRANSACTION READ ONLY`
 * snapshot, so PostgreSQL itself rejects any write. A locked settlement stays
 * as it is; the owed amount is paid through the reviewed manual adjustment of
 * an open month (docs/domain-workflows.md, A20-11). It prints identifiers,
 * months, times and settlement amounts, never buyer data.
 *
 * Usage (DATABASE_URL must be injected by the approved shell; this script does
 * not read .env files and never targets a database on its own):
 *
 *   node --import tsx scripts/settlement-missed-payments.ts
 *
 * Exit code 0 = every locked month still adds up, 1 = at least one differs
 * (or the list was truncated), 2 = configuration or database failure.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Prisma, PrismaClient } from "@prisma/client";

/** Upper bound for differing locked months; `truncated` says when it was reached. */
export const MAX_REPORTED_MONTHS = 500;

export type MissedPayment = { paymentTransactionId: string; occurredAt: Date; bookedAt: Date; grossAmountCents: number; netAmountCents: number };
export type DifferingMonth = {
  vendorId: string;
  settlementId: string;
  monthKey: string;
  lockedAt: Date;
  /** Payments of the month now minus the payments the locked settlement added up. */
  differenceCents: number;
  explained: boolean;
  missedNetCents: number;
  payments: MissedPayment[];
};

/** SETTLED_PAYMENT_STATUSES and SETTLEMENT_REVENUE_TRANSACTION_WHERE as SQL. */
const SETTLED_REVENUE = Prisma.sql`
  p."status" IN ('paid', 'partially_refunded', 'refunded')
  AND (p."purpose" = 'buyer_order' OR (p."purpose" = 'unclassified'
    AND EXISTS (SELECT 1 FROM "CommerceOrder" o WHERE o."primaryPaymentTransactionId" = p."id" AND o."vendorId" = p."vendorId")))`;
const SETTLEMENT_MONTH = Prisma.sql`COALESCE(p."settlementMonthKey", to_char(p."occurredAt", 'YYYY-MM'))`;

export async function readMissedSettlementPayments(db: Pick<PrismaClient, "$transaction">) {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const months = await tx.$queryRaw<Array<{ vendorId: string; settlementId: string; monthKey: string; lockedAt: Date; differenceCents: bigint }>>`
      WITH paid AS (
        SELECT p."vendorId", ${SETTLEMENT_MONTH} AS "monthKey", sum(p."grossAmountCents")::bigint AS gross
        FROM "PaymentTransaction" p WHERE ${SETTLED_REVENUE} GROUP BY 1, 2
      )
      SELECT s."vendorId", s."id" AS "settlementId", s."monthKey", s."lockedAt",
             (COALESCE(paid.gross, 0) - s."grossRevenueCents" - s."refundAmountCents")::bigint AS "differenceCents"
      FROM "Settlement" s LEFT JOIN paid ON paid."vendorId" = s."vendorId" AND paid."monthKey" = s."monthKey"
      WHERE s."lockedAt" IS NOT NULL AND COALESCE(paid.gross, 0) <> s."grossRevenueCents" + s."refundAmountCents"
      ORDER BY s."vendorId", s."monthKey" LIMIT ${MAX_REPORTED_MONTHS + 1}
    `;
    const truncated = months.length > MAX_REPORTED_MONTHS;
    const reported = months.slice(0, MAX_REPORTED_MONTHS);
    const late = reported.length === 0 ? [] : await tx.$queryRaw<Array<MissedPayment & { settlementId: string }>>`
      SELECT s."id" AS "settlementId", p."id" AS "paymentTransactionId", p."occurredAt", booked."at" AS "bookedAt", p."grossAmountCents",
             (p."grossAmountCents" - p."gatewayFeeCents" - p."platformFeeCents")::int AS "netAmountCents"
      FROM "Settlement" s
      JOIN "PaymentTransaction" p ON p."vendorId" = s."vendorId" AND ${SETTLEMENT_MONTH} = s."monthKey"
      JOIN LATERAL (
        SELECT min(e."createdAt") AS "at" FROM "CommerceOrderEvent" e
        JOIN "CommerceOrder" o ON o."id" = e."orderId" AND o."vendorId" = e."vendorId"
        WHERE o."primaryPaymentTransactionId" = p."id" AND o."vendorId" = p."vendorId" AND e."eventType" IN ('payment.paid', 'payment.oversold')
      ) booked ON booked."at" > s."lockedAt"
      WHERE s."id" IN (${Prisma.join(reported.map((month) => month.settlementId))}) AND ${SETTLED_REVENUE}
      ORDER BY p."occurredAt", p."id"
    `;
    const items = reported.map((month): DifferingMonth => {
      const payments = late.filter((payment) => payment.settlementId === month.settlementId)
        .map(({ paymentTransactionId, occurredAt, bookedAt, grossAmountCents, netAmountCents }) => ({ paymentTransactionId, occurredAt, bookedAt, grossAmountCents, netAmountCents }));
      const differenceCents = Number(month.differenceCents);
      return {
        ...month,
        differenceCents,
        explained: payments.length > 0 && payments.reduce((sum, payment) => sum + payment.grossAmountCents, 0) === differenceCents,
        missedNetCents: payments.reduce((sum, payment) => sum + payment.netAmountCents, 0),
        payments,
      };
    });
    return { items, truncated };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60_000 });
}

export async function main(env: Record<string, string | undefined> = process.env) {
  if (!env.DATABASE_URL) {
    console.error(JSON.stringify({ status: "BLOCKED", reason: "DATABASE_URL must be injected; .env files are not read." }));
    return 2;
  }
  const db = new PrismaClient({ datasources: { db: { url: env.DATABASE_URL } } });
  try {
    const report = await readMissedSettlementPayments(db);
    const found = report.items.length > 0;
    console.log(JSON.stringify({ schemaVersion: "celebratedeal-settlement-missed-payments/v1", status: found ? "DIFFERING_LOCKED_MONTHS_FOUND" : "CLEAN", databaseWrites: false, ...report }, null, 2));
    return found ? 1 : 0;
  } catch {
    // Never print the connection string or a driver message that may echo it.
    console.error(JSON.stringify({ status: "FAILED", reason: "database read failed" }));
    return 2;
  } finally {
    await db.$disconnect().catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; });
}
