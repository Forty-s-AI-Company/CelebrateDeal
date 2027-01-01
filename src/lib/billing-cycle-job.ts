import { invoiceIssueAt, monthRange, taiwanDayStart } from "@/lib/billing";
import { BillingCycleError, generateSettlementForVendor } from "@/lib/billing-cycle";
import { getDb } from "@/lib/db";
import { captureOperationalError } from "@/lib/monitoring";
import { applyDuePlanChanges } from "@/lib/scheduled-plan-change";
import { vendorIdsWithSettlementMoney } from "@/lib/settlement-money";
import { DEFAULT_BILLING_CYCLE_DAY, SETTLEMENT_PLAN_ORDER, settlementMonthPlanWhere } from "@/lib/settlement-plan";

export type BillingCycleJobResult = {
  monthKey: string;
  processed: number;
  /** Part of `processed`: no plan covered the month, but it had money, so it was settled without an invoice (A20-11). */
  settledWithoutPlan: number;
  skippedNotDue: number;
  locked: number;
  conflicts: number;
  /**
   * Part of `processed`: the invoice is already paid or refunded and now adds
   * up to something else. The settlement was updated, the invoice was not, and
   * the difference is in the audit log (`settlement_paid_invoice_kept`).
   */
  terminalInvoiceConflicts: number;
  /**
   * Part of `processed`: the invoice is issued or overdue and the month now
   * adds up to something else. The job never changes an issued invoice; the
   * settlements page lists both amounts until finance regenerates (A21-01).
   */
  openInvoiceDifferences: number;
  /**
   * Part of `processed`: the invoice is void, which is final, and the month
   * now adds up to something, which nobody is charged. In the audit log
   * (`settlement_void_invoice_kept`); engineering decides what to do (A21-01).
   */
  voidInvoiceDifferences: number;
  /**
   * Part of `processed`: a plan covered the month but it was settled without
   * billing, because the merchant has no billing module or nothing is left to
   * charge (A21-01).
   */
  settledWithoutInvoice: number;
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
 * Settle last month and issue its invoices once each vendor's issue day has
 * arrived: every vendor whose plan covered the month, whatever its plan is
 * today, and every other vendor with money in it, each once (A20-11). Then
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
 * An invoice that is already issued keeps its amounts however often the job
 * runs: only the settlement and the payout follow the month (A21-01).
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
  // Cheaper plans that start with this month, before any plan is read (A22-03).
  // A failure stops nothing: each vendor's settlement starts its own first.
  try {
    await applyDuePlanChanges(db, now, { vendorIds: options.vendorIds });
  } catch (error) {
    captureOperationalError(error, { source: "scheduled_plan_change", operation: "billing_cycle", status: "failed" });
  }
  const monthKey = monthKeyForPreviousMonth(now);
  const { start, end } = monthRange(monthKey);
  const vendorScope = options.vendorIds ? { vendorId: { in: [...options.vendorIds] } } : {};
  const [subscriptions, vendorIdsWithMoney] = await Promise.all([
    db.vendorSubscription.findMany({
      where: { ...vendorScope, ...settlementMonthPlanWhere({ start, end }) },
      select: { vendorId: true, billingCycleDay: true, startedAt: true },
      orderBy: SETTLEMENT_PLAN_ORDER,
    }),
    vendorIdsWithSettlementMoney(db, monthKey, options.vendorIds),
  ]);
  const candidates = [
    ...subscriptions.map(({ vendorId, billingCycleDay }) => ({ vendorId, billingCycleDay, hasPlan: true })),
    ...vendorIdsWithMoney.map((vendorId) => ({ vendorId, billingCycleDay: DEFAULT_BILLING_CYCLE_DAY, hasPlan: false })),
  ];

  const result: BillingCycleJobResult = {
    monthKey,
    processed: 0,
    settledWithoutPlan: 0,
    skippedNotDue: 0,
    locked: 0,
    conflicts: 0,
    terminalInvoiceConflicts: 0,
    openInvoiceDifferences: 0,
    voidInvoiceDifferences: 0,
    settledWithoutInvoice: 0,
    streamReconciliationRequired: 0,
    unsupportedCurrency: 0,
    missingSubscription: 0,
    failed: 0,
    overdueMarked: 0,
    automaticCharges: 0,
  };
  const seenVendorIds = new Set<string>();

  // The first candidate of a vendor is the plan calculateSettlement selects
  // (same condition and order), so one vendor is never generated twice.
  for (const candidate of candidates) {
    if (seenVendorIds.has(candidate.vendorId)) continue;
    seenVendorIds.add(candidate.vendorId);

    if (invoiceIssueAt(monthKey, candidate.billingCycleDay) > now) {
      result.skippedNotDue += 1;
      continue;
    }

    try {
      const generated = await generateSettlementForVendor(candidate.vendorId, monthKey, { now, scheduled: true });
      result.processed += 1;
      if (!candidate.hasPlan) result.settledWithoutPlan += 1;
      if (generated.invoiceOutcome === "kept_paid" && generated.invoiceDifference) result.terminalInvoiceConflicts += 1;
      if (generated.invoiceOutcome === "kept_scheduled") result.openInvoiceDifferences += 1;
      if (generated.invoiceOutcome === "kept_void" && generated.invoiceDifference) result.voidInvoiceDifferences += 1;
      if (generated.invoiceOutcome === "billing_closed" || generated.invoiceOutcome === "nothing_to_bill") result.settledWithoutInvoice += 1;
    } catch (error) {
      if (error instanceof BillingCycleError) {
        if (error.code === "locked") result.locked += 1;
        else if (error.code === "conflict") result.conflicts += 1;
        else if (error.code === "stream_reconciliation_required") result.streamReconciliationRequired += 1;
        else if (error.code === "unsupported_currency") result.unsupportedCurrency += 1;
        else if (error.code === "missing_vendor" || error.code === "missing_subscription") result.missingSubscription += 1;
        else result.failed += 1;
      } else {
        result.failed += 1;
      }
    }
  }

  const overdue = await db.invoice.updateMany({
    // An invoice without an amount is nothing to pay, so it is never overdue (A21-01).
    where: { ...vendorScope, status: "issued", totalCents: { gt: 0 }, dueAt: { lt: taiwanDayStart(now) } },
    data: { status: "overdue" },
  });
  result.overdueMarked = overdue.count;
  return result;
}
