import type { InvoiceOutcome, SettlementGenerationResult } from "@/lib/billing-cycle";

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
