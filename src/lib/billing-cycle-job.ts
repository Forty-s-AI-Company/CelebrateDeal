import { invoiceIssueAt, monthRange, taiwanDayStart } from "@/lib/billing";
import { BillingCycleError, generateSettlementForVendor } from "@/lib/billing-cycle";
import { getDb } from "@/lib/db";

export type BillingCycleJobResult = {
  monthKey: string;
  processed: number;
  skippedNotDue: number;
  locked: number;
  conflicts: number;
  terminalInvoiceConflicts: number;
  streamReconciliationRequired: number;
  /** Vendors whose month contains non-TWD money; settled manually (F-041). */
  unsupportedCurrency: number;
  missingSubscription: number;
  failed: number;
  overdueMarked: number;
  automaticCharges: 0;
};

function monthKeyForPreviousMonth(now: Date) {
  const previous = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return `${previous.getUTCFullYear()}-${String(previous.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * Internal options for in-process callers. The HTTP route never passes any,
 * so the scheduled run is always platform-wide.
 */
export type BillingCycleJobOptions = {
  /**
   * Restrict the run (issuing and the overdue sweep) to these vendors. Only
   * for code and tests in this repository, so a database test touches its own
   * fixtures and nothing another test left behind. Never fed from a request.
   */
  vendorIds?: readonly string[];
};

/**
 * Issue last month's invoices once each vendor's issue day has arrived, then
 * mark issued invoices whose due day (the Taiwan day of `dueAt`) is over as
 * overdue: a run at any time on the due day itself, Taiwan time, never does.
 * An invoice's due day is never earlier than INVOICE_PAYMENT_TERM_DAYS after
 * the UTC day it is first created (see invoicePaymentDeadline; in hours that is
 * a little less than seven full days when it is created late in the UTC day),
 * so an invoice this run creates is never marked overdue by the same run, even
 * when it is issued late.
 *
 * The scheduled run is platform-wide: the route passes no options, so it
 * takes no caller-supplied vendor or invoice id. The overdue update only ever
 * moves `issued` to `overdue`; paid, refunded and void invoices are never
 * touched.
 *
 * The job intentionally stops at invoice generation. It does not charge a
 * stored payment method, because the provider-neutral application contract
 * does not yet prove a PayUni recurring-charge request in sandbox.
 */
export async function runBillingCycleJob(
  now = new Date(),
  options: BillingCycleJobOptions = {},
): Promise<BillingCycleJobResult> {
  const db = getDb();
  const monthKey = monthKeyForPreviousMonth(now);
  const { start, end } = monthRange(monthKey);
  const vendorScope = options.vendorIds ? { vendorId: { in: [...options.vendorIds] } } : {};
  const subscriptions = await db.vendorSubscription.findMany({
    where: {
      ...vendorScope,
      status: "active",
      startedAt: { lt: end },
      OR: [{ endedAt: null }, { endedAt: { gte: start } }],
    },
    select: { vendorId: true, billingCycleDay: true, startedAt: true },
    orderBy: { startedAt: "desc" },
  });

  const result: BillingCycleJobResult = {
    monthKey,
    processed: 0,
    skippedNotDue: 0,
    locked: 0,
    conflicts: 0,
    terminalInvoiceConflicts: 0,
    streamReconciliationRequired: 0,
    unsupportedCurrency: 0,
    missingSubscription: 0,
    failed: 0,
    overdueMarked: 0,
    automaticCharges: 0,
  };
  const seenVendorIds = new Set<string>();

  // calculateSettlement selects the newest active subscription. Mirror that
  // deterministic ordering here so one vendor is never generated twice.
  for (const subscription of subscriptions) {
    if (seenVendorIds.has(subscription.vendorId)) continue;
    seenVendorIds.add(subscription.vendorId);

    if (invoiceIssueAt(monthKey, subscription.billingCycleDay) > now) {
      result.skippedNotDue += 1;
      continue;
    }

    try {
      await generateSettlementForVendor(subscription.vendorId, monthKey, { now });
      result.processed += 1;
    } catch (error) {
      if (error instanceof BillingCycleError) {
        if (error.code === "locked") result.locked += 1;
        else if (error.code === "conflict") result.conflicts += 1;
        else if (error.code === "terminal_invoice_amount_conflict") result.terminalInvoiceConflicts += 1;
        else if (error.code === "stream_reconciliation_required") result.streamReconciliationRequired += 1;
        else if (error.code === "unsupported_currency") result.unsupportedCurrency += 1;
        else if (error.code === "missing_vendor") result.missingSubscription += 1;
        else result.failed += 1;
      } else {
        result.failed += 1;
      }
    }
  }

  const overdue = await db.invoice.updateMany({
    where: { ...vendorScope, status: "issued", dueAt: { lt: taiwanDayStart(now) } },
    data: { status: "overdue" },
  });
  result.overdueMarked = overdue.count;
  return result;
}
