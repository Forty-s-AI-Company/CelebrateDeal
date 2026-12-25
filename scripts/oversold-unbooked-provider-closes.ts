/**
 * A9-01 review MINOR-2, read-only: finds oversold refund work items (A7 and
 * A8-04, `manual:oversold:<payment id>`) that were closed before A9-01 without
 * booking a refund, so the monthly settlement still counts their payment as
 * merchant revenue and their fees as merchant cost.
 *
 * - `refunded_at_provider`: closed as "refunded in the PayUni back office"
 *   before A9-01 started booking that refund. These need a booked refund.
 * - `other`: closed with an explained other reason while the payment is still
 *   paid. Finance checks each one by hand (it may have been settled another
 *   way, or refunded in the back office as well).
 *
 * A row is listed only while its payment (bound to the work item's vendor) is
 * still `paid` or `partially_refunded` and has no A9-01 booking
 * (`manual-close:oversold:<payment id>`). Booking the missing refunds is NOT
 * done here: it moves settlement money and needs the owner's approval.
 *
 * It never changes data:
 * - every read runs in one `SET TRANSACTION READ ONLY` repeatable-read
 *   snapshot, so PostgreSQL itself rejects any write;
 * - only identifiers, the close reason code, the payment status, the month it
 *   was collected and counts are printed: never buyer data, notes or amounts.
 *
 * Usage (DATABASE_URL must be injected by the approved shell; this script
 * does not read .env files and never targets a database on its own):
 *
 *   node --import tsx scripts/oversold-unbooked-provider-closes.ts
 *
 * Exit code 0 = no unbooked `refunded_at_provider` close (`other` closes may
 * still be listed for review), 1 = unbooked `refunded_at_provider` closes
 * found or the scan was truncated (resolve them, see
 * docs/launch/payuni-payment-callback-runbook.md), 2 = configuration or
 * database failure.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Prisma, PrismaClient } from "@prisma/client";

/** The same values as payment-webhook-manual-reconciliation.ts and payment-webhook-invariants.ts (asserted by the test). */
export const OVERSOLD_WORK_ITEM_PREFIX = "manual:oversold:";
export const OVERSOLD_PROVIDER_REFUND_BOOKING_PREFIX = "manual-close:oversold:";
export const RESOLVED_STATUS = "manual_reconciliation_resolved";
export const CLOSE_REASONS = ["refunded_at_provider", "other"] as const;
type CloseReason = (typeof CLOSE_REASONS)[number];
const closeResolution = (reason: CloseReason) => `Closed manually by platform finance (${reason})`;
const UNBOOKED_STATUSES = ["paid", "partially_refunded"];
/** Upper bound for closed work items read; `truncated` says when it was reached. */
export const MAX_SCANNED_WORK_ITEMS = 5000;

export type UnbookedOversoldClose = {
  vendorId: string;
  workItemId: string;
  paymentTransactionId: string;
  closeReason: CloseReason;
  paymentStatus: string;
  /** The settlement month that counts the payment as revenue: the UTC month it was collected in, or the later one that settles it (A20-11). */
  revenueMonth: string;
};

export type UnbookedOversoldCloseReport = {
  items: UnbookedOversoldClose[];
  counts: Record<CloseReason, number>;
  vendors: Array<{ vendorId: string; refunded_at_provider: number; other: number }>;
  scannedWorkItems: number;
  truncated: boolean;
};

type ReadDb = Pick<PrismaClient, "$transaction">;

/** Reads the report inside a database-enforced read-only snapshot. */
export async function readUnbookedOversoldCloses(db: ReadDb): Promise<UnbookedOversoldCloseReport> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const closed = await tx.webhookEvent.findMany({
      where: {
        eventId: { startsWith: OVERSOLD_WORK_ITEM_PREFIX },
        status: RESOLVED_STATUS,
        errorMessage: { in: CLOSE_REASONS.map(closeResolution) },
        vendorId: { not: null },
      },
      select: { id: true, vendorId: true, eventId: true, errorMessage: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: MAX_SCANNED_WORK_ITEMS,
    });
    const candidates = closed.map((event) => ({
      workItemId: event.id,
      vendorId: event.vendorId!,
      paymentTransactionId: event.eventId.slice(OVERSOLD_WORK_ITEM_PREFIX.length),
      closeReason: CLOSE_REASONS.find((reason) => closeResolution(reason) === event.errorMessage)!,
    }));
    const payments = candidates.length === 0 ? [] : await tx.paymentTransaction.findMany({
      where: { id: { in: candidates.map((item) => item.paymentTransactionId) }, status: { in: UNBOOKED_STATUSES } },
      select: { id: true, vendorId: true, status: true, occurredAt: true, settlementMonthKey: true },
    });
    const bookings = payments.length === 0 ? [] : await tx.refundRecord.findMany({
      where: { providerEventId: { in: payments.map((payment) => `${OVERSOLD_PROVIDER_REFUND_BOOKING_PREFIX}${payment.id}`) } },
      select: { vendorId: true, paymentTransactionId: true },
    });
    const paymentById = new Map(payments.map((payment) => [payment.id, payment]));
    const booked = new Set(bookings.map((booking) => `${booking.vendorId}:${booking.paymentTransactionId}`));

    const items: UnbookedOversoldClose[] = [];
    for (const candidate of candidates) {
      const payment = paymentById.get(candidate.paymentTransactionId);
      // Tenant-bound: the payment must belong to the work item's own vendor.
      if (!payment || payment.vendorId !== candidate.vendorId) continue;
      if (booked.has(`${payment.vendorId}:${payment.id}`)) continue;
      items.push({ ...candidate, paymentStatus: payment.status, revenueMonth: payment.settlementMonthKey ?? payment.occurredAt.toISOString().slice(0, 7) });
    }
    items.sort((a, b) => a.vendorId.localeCompare(b.vendorId) || a.revenueMonth.localeCompare(b.revenueMonth) || a.workItemId.localeCompare(b.workItemId));

    const byVendor = new Map<string, { vendorId: string; refunded_at_provider: number; other: number }>();
    for (const item of items) {
      const row = byVendor.get(item.vendorId) ?? { vendorId: item.vendorId, refunded_at_provider: 0, other: 0 };
      row[item.closeReason] += 1;
      byVendor.set(item.vendorId, row);
    }
    return {
      items,
      counts: {
        refunded_at_provider: items.filter((item) => item.closeReason === "refunded_at_provider").length,
        other: items.filter((item) => item.closeReason === "other").length,
      },
      vendors: [...byVendor.values()],
      scannedWorkItems: closed.length,
      truncated: closed.length >= MAX_SCANNED_WORK_ITEMS,
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30_000 });
}

/**
 * Recheck NIT-2: only a `refunded_at_provider` close without a booking needs
 * action, so only it (or a truncated scan, which may hide one) sets exit code
 * 1. `other` closes are listed for review but never change the exit code:
 * after A9-01 a legitimate "other" close never books a refund, so counting it
 * would keep the monthly check at 1 forever.
 */
export function reportOutcome(report: Pick<UnbookedOversoldCloseReport, "counts" | "truncated">) {
  if (report.counts.refunded_at_provider > 0 || report.truncated) {
    return { status: "UNBOOKED_PROVIDER_REFUND_CLOSES_FOUND", exitCode: 1 } as const;
  }
  return { status: report.counts.other > 0 ? "CLEAN_OTHER_CLOSES_LISTED" : "CLEAN", exitCode: 0 } as const;
}

export async function main(env: Record<string, string | undefined> = process.env) {
  if (!env.DATABASE_URL) {
    console.error(JSON.stringify({ status: "BLOCKED", reason: "DATABASE_URL must be injected; .env files are not read." }));
    return 2;
  }
  const db = new PrismaClient({ datasources: { db: { url: env.DATABASE_URL } } });
  try {
    const report = await readUnbookedOversoldCloses(db);
    const outcome = reportOutcome(report);
    console.log(JSON.stringify({
      schemaVersion: "celebratedeal-oversold-unbooked-provider-closes/v1",
      status: outcome.status,
      databaseWrites: false,
      ...report,
    }, null, 2));
    return outcome.exitCode;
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
