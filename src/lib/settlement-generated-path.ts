import type { BillingCycleErrorCode, InvoiceOutcome, SettlementGenerationResult } from "@/lib/billing-cycle";

/** What finance is told on the settlements page after generating a month by hand; the page has the texts. */
const STATUS_BY_INVOICE_OUTCOME: Partial<Record<InvoiceOutcome, string>> = {
  no_plan: "generated_without_plan",
  billing_closed: "generated_without_billing",
  month_not_ended: "generated_month_not_ended",
  nothing_to_bill: "generated_without_amount",
  voided: "invoice_voided",
  kept_pending_payment: "invoice_payment_pending",
  kept_void: "invoice_void_kept",
};

export function settlementGeneratedPath(result: Pick<SettlementGenerationResult, "invoiceOutcome" | "invoiceDifference">) {
  const status = result.invoiceOutcome === "kept_paid" && result.invoiceDifference
    ? "invoice_kept"
    : STATUS_BY_INVOICE_OUTCOME[result.invoiceOutcome];
  return `/admin/billing/settlements${status ? `?status=${status}` : ""}`;
}

/** Codes the settlements page has a text for; any other one reads "missing". */
const EXPLAINED_GENERATION_ERRORS: ReadonlySet<BillingCycleErrorCode> = new Set([
  "locked", "negative_payout", "missing_subscription", "conflict", "unsupported_currency", "unclassified_payment_purpose",
  "carry_forward_target_locked", "stream_reconciliation_required",
]);

/**
 * Where a refused generation returns. A month that waits for its stream usage
 * reconciliation (A21-01 MINOR-B) comes back with its merchant and month, so
 * the form still holds them once finance has resolved the reconciliation.
 */
export function settlementGenerationErrorPath(code: BillingCycleErrorCode, input: { vendorId: string; monthKey: string }) {
  const params = new URLSearchParams({ error: EXPLAINED_GENERATION_ERRORS.has(code) ? code : "missing" });
  if (code === "stream_reconciliation_required") {
    params.set("vendor", input.vendorId);
    params.set("month", input.monthKey);
  }
  return `/admin/billing/settlements?${params.toString()}`;
}
