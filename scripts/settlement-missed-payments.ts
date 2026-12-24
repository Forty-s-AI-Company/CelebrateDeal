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
 * Three more lists (round 2), each only a finding, never a correction:
 * - `monthsWithoutSettlement`: an ended month with collected buyer payments
 *   and no settlement at all. Generate it on the platform settlements page.
 * - `unpaidPlatformMonths`: the settlement holds the payments, but pays
 *   nothing out for money the platform collected (`paymentMode = 'platform'`).
 * - `feeDifferences`: a locked month whose payment fees changed after the
 *   lock. `owedToMerchantCents` is positive when the merchant was paid too
 *   little and negative when the platform paid too much.
 *
 * Every row says who collected the month (`collection`), from the plan that
 * covered it: `merchant` months are never paid out, so `missedNetCents` is 0.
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
 * Exit code 0 = nothing to check, 1 = at least one list has a row, 2 = configuration or database failure.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Prisma, PrismaClient } from "@prisma/client";

import { platformCollectsSql } from "../src/lib/settlement-plan";

/** Upper bound of each list; `truncated` (or `truncatedLists`) says when it was reached. */
export const MAX_REPORTED_MONTHS = 500;

export type MissedPayment = { paymentTransactionId: string; occurredAt: Date; bookedAt: Date; grossAmountCents: number; netAmountCents: number };
/** Who collected the buyers' money of the month. */
export type Collection = "platform" | "merchant";
export type DifferingMonth = {
  vendorId: string;
  settlementId: string;
  monthKey: string;
  lockedAt: Date;
  /** Payments of the month now minus the payments the locked settlement added up. */
  differenceCents: number;
  explained: boolean;
  /** What the merchant is owed for the listed payments; 0 for a month the merchant collected itself. */
  missedNetCents: number;
  collection: Collection;
  payments: MissedPayment[];
};
export type MonthWithoutSettlement = { vendorId: string; monthKey: string; collection: Collection; paymentCount: number; grossAmountCents: number };
export type UnpaidPlatformMonth = { vendorId: string; settlementId: string; monthKey: string; lockedAt: Date | null; collection: Collection; platformNetCents: number };
export type FeeDifference = { vendorId: string; settlementId: string; monthKey: string; lockedAt: Date; collection: Collection; owedToMerchantCents: number };

/** SETTLED_PAYMENT_STATUSES and SETTLEMENT_REVENUE_TRANSACTION_WHERE as SQL. */
const SETTLED_REVENUE = Prisma.sql`
  p."status" IN ('paid', 'partially_refunded', 'refunded')
  AND (p."purpose" = 'buyer_order' OR (p."purpose" = 'unclassified'
    AND EXISTS (SELECT 1 FROM "CommerceOrder" o WHERE o."primaryPaymentTransactionId" = p."id" AND o."vendorId" = p."vendorId")))`;
const SETTLEMENT_MONTH = Prisma.sql`COALESCE(p."settlementMonthKey", to_char(p."occurredAt", 'YYYY-MM'))`;

const collectionSql = (vendorId: Prisma.Sql, monthKey: Prisma.Sql) => Prisma.sql`CASE WHEN ${platformCollectsSql(vendorId, monthKey)} THEN 'platform' ELSE 'merchant' END`;
const SETTLEMENT_COLLECTION = collectionSql(Prisma.sql`s."vendorId"`, Prisma.sql`s."monthKey"`);
const CURRENT_MONTH = Prisma.sql`to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM')`;

/** Lists the rows up to the bound and names the list when there were more. */
function bounded<T>(rows: T[], name: string, truncatedLists: string[]) {
  if (rows.length > MAX_REPORTED_MONTHS) truncatedLists.push(name);
  return rows.slice(0, MAX_REPORTED_MONTHS);
}

async function readMonthsWithoutSettlement(tx: Prisma.TransactionClient) {
  const rows = await tx.$queryRaw<Array<Omit<MonthWithoutSettlement, "grossAmountCents"> & { grossAmountCents: bigint }>>`
    SELECT paid."vendorId", paid."monthKey", ${collectionSql(Prisma.sql`paid."vendorId"`, Prisma.sql`paid."monthKey"`)} AS "collection", paid."paymentCount", paid."grossAmountCents"
    FROM (
      SELECT p."vendorId", ${SETTLEMENT_MONTH} AS "monthKey", count(*)::int AS "paymentCount", sum(p."grossAmountCents")::bigint AS "grossAmountCents"
      FROM "PaymentTransaction" p WHERE ${SETTLED_REVENUE} GROUP BY 1, 2
    ) paid
    WHERE paid."monthKey" < ${CURRENT_MONTH}
      AND NOT EXISTS (SELECT 1 FROM "Settlement" s WHERE s."vendorId" = paid."vendorId" AND s."monthKey" = paid."monthKey")
    ORDER BY paid."vendorId", paid."monthKey" LIMIT ${MAX_REPORTED_MONTHS + 1}
  `;
  return rows.map((row): MonthWithoutSettlement => ({ ...row, grossAmountCents: Number(row.grossAmountCents) }));
}

/**
 * Settlements whose payments still add up to the stored gross (the others are
 * in `items` or are drafts to regenerate) but whose payout base does not match
 * the money: nothing for platform-collected payments, or other fees since the
 * lock. The base is `payoutableAmountCents` without the carry.
 */
async function readPayoutMismatches(tx: Prisma.TransactionClient) {
  return tx.$queryRaw<Array<{
    vendorId: string; settlementId: string; monthKey: string; lockedAt: Date | null; collection: Collection; settledNetCents: bigint; platformNetCents: bigint; currentNetCents: bigint;
  }>>`
    WITH paid AS (
      SELECT p."vendorId", ${SETTLEMENT_MONTH} AS "monthKey", sum(p."grossAmountCents")::bigint AS gross, sum(p."gatewayFeeCents" + p."platformFeeCents")::bigint AS fees,
             COALESCE(sum(p."grossAmountCents" - p."gatewayFeeCents" - p."platformFeeCents") FILTER (WHERE p."paymentMode" = 'platform'), 0)::bigint AS "platformNet"
      FROM "PaymentTransaction" p WHERE ${SETTLED_REVENUE} GROUP BY 1, 2
    ), refunded AS (
      SELECT r."vendorId", r."monthKey", sum(r."gatewayFeeRefundCents" + r."platformFeeRefundCents")::bigint AS fees,
             COALESCE(sum(r."refundAmountCents" - r."gatewayFeeRefundCents" - r."platformFeeRefundCents") FILTER (WHERE p."paymentMode" = 'platform'), 0)::bigint AS "platformNet"
      FROM "RefundRecord" r JOIN "PaymentTransaction" p ON p."id" = r."paymentTransactionId" AND p."vendorId" = r."vendorId"
      WHERE r."status" = 'processed' AND ${SETTLED_REVENUE} GROUP BY 1, 2
    ), settled AS (
      SELECT s."vendorId", s."id" AS "settlementId", s."monthKey", s."lockedAt", ${SETTLEMENT_COLLECTION} AS "collection",
             (s."payoutableAmountCents" - s."carriedInCents")::bigint AS "settledNetCents",
             (COALESCE(paid."platformNet", 0) - COALESCE(refunded."platformNet", 0))::bigint AS "platformNetCents",
             (s."grossRevenueCents" - COALESCE(paid.fees, 0) + COALESCE(refunded.fees, 0))::bigint AS "currentNetCents"
      FROM "Settlement" s
      LEFT JOIN paid ON paid."vendorId" = s."vendorId" AND paid."monthKey" = s."monthKey"
      LEFT JOIN refunded ON refunded."vendorId" = s."vendorId" AND refunded."monthKey" = s."monthKey"
      WHERE s."monthKey" < ${CURRENT_MONTH} AND COALESCE(paid.gross, 0) = s."grossRevenueCents" + s."refundAmountCents"
    )
    SELECT * FROM settled
    WHERE ("settledNetCents" = 0 AND "platformNetCents" <> 0)
      OR ("lockedAt" IS NOT NULL AND "collection" = 'platform' AND "settledNetCents" <> "currentNetCents")
    ORDER BY "vendorId", "monthKey"
  `;
}

export async function readMissedSettlementPayments(db: Pick<PrismaClient, "$transaction">) {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const months = await tx.$queryRaw<Array<{ vendorId: string; settlementId: string; monthKey: string; lockedAt: Date; differenceCents: bigint; collection: Collection }>>`
      WITH paid AS (
        SELECT p."vendorId", ${SETTLEMENT_MONTH} AS "monthKey", sum(p."grossAmountCents")::bigint AS gross
        FROM "PaymentTransaction" p WHERE ${SETTLED_REVENUE} GROUP BY 1, 2
      )
      SELECT s."vendorId", s."id" AS "settlementId", s."monthKey", s."lockedAt",
             (COALESCE(paid.gross, 0) - s."grossRevenueCents" - s."refundAmountCents")::bigint AS "differenceCents",
             ${SETTLEMENT_COLLECTION} AS "collection"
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
        missedNetCents: month.collection === "platform" ? payments.reduce((sum, payment) => sum + payment.netAmountCents, 0) : 0,
        payments,
      };
    });
    const truncatedLists: string[] = [];
    const mismatches = await readPayoutMismatches(tx);
    const unpaid = (row: (typeof mismatches)[number]) => row.settledNetCents === BigInt(0) && row.platformNetCents !== BigInt(0);
    return {
      items,
      truncated,
      monthsWithoutSettlement: bounded(await readMonthsWithoutSettlement(tx), "monthsWithoutSettlement", truncatedLists),
      unpaidPlatformMonths: bounded(mismatches.filter(unpaid).map(({ vendorId, settlementId, monthKey, lockedAt, collection, platformNetCents }): UnpaidPlatformMonth =>
        ({ vendorId, settlementId, monthKey, lockedAt, collection, platformNetCents: Number(platformNetCents) })), "unpaidPlatformMonths", truncatedLists),
      feeDifferences: bounded(mismatches.flatMap((row): FeeDifference[] => (row.lockedAt && !unpaid(row) ? [{
        vendorId: row.vendorId, settlementId: row.settlementId, monthKey: row.monthKey, lockedAt: row.lockedAt, collection: row.collection,
        owedToMerchantCents: Number(row.currentNetCents - row.settledNetCents),
      }] : [])), "feeDifferences", truncatedLists),
      truncatedLists,
    };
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
    const found = [report.items, report.monthsWithoutSettlement, report.unpaidPlatformMonths, report.feeDifferences].some((list) => list.length > 0);
    console.log(JSON.stringify({ schemaVersion: "celebratedeal-settlement-missed-payments/v2", status: found ? "MONTHS_TO_CHECK_FOUND" : "CLEAN", databaseWrites: false, ...report }, null, 2));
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
