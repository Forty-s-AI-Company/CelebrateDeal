import type { Invoice, PaymentTransaction } from "@prisma/client";
import { metadataObject } from "@/lib/payment-checkout-presentation";
import { platformCheckoutReusable, platformPaymentRetryAdapter } from "@/lib/platform-payment-retry";

export function invoicePaymentIdempotencyKey(vendorId: string, invoiceId: string) {
  return `invoice-payment:v1:${vendorId}:${invoiceId}`;
}

function hasStoredCheckoutSession(metadata: unknown) {
  const checkout = metadataObject(metadataObject(metadata).checkoutSession);
  return typeof checkout.provider === "string"
    && typeof checkout.mode === "string"
    && typeof checkout.nextAction === "string";
}

/**
 * What the pending payment that owns an invoice's checkout key means for
 * pressing "pay" again. The pay action and the invoice page read the same
 * answer (A21-16), so the page hides the button only while pressing it would
 * really be refused.
 *
 * - `stale`: PayUni is asked about it first (A21-02 F-2: older than 15
 *   minutes, or for another amount than the invoice has now).
 * - `conflict`: another amount, and nobody can be asked.
 * - `in_progress`: another request is still creating the payment page.
 * - `reuse`: its stored payment page is shown again.
 */
export function pendingInvoiceCheckoutState(
  payment: Pick<PaymentTransaction, "providerName" | "paymentMode" | "metadata" | "createdAt" | "grossAmountCents">,
  invoice: Pick<Invoice, "totalCents">,
): "stale" | "conflict" | "in_progress" | "reuse" {
  const amountMatches = payment.grossAmountCents === invoice.totalCents;
  if ((!amountMatches || !platformCheckoutReusable(payment)) && platformPaymentRetryAdapter(payment)) return "stale";
  if (!amountMatches) return "conflict";
  // Never call the provider a second time while the server-owned transaction
  // is pending without a stored session. The first request will either persist
  // the snapshot or fail the transaction; a later retry can then safely replay
  // or recreate it.
  return hasStoredCheckoutSession(payment.metadata) ? "reuse" : "in_progress";
}
