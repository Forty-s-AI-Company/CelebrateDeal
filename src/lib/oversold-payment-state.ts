/**
 * A7 (R-08): a verified paid payment that arrived after its checkout's stock
 * reservation was released and found the product sold out. The payment is
 * recorded as collected, the order stays expired/payment_failed and is never
 * fulfilled, and the money is refunded through the A8 refund work item.
 *
 * Kept free of database imports so pages and the buyer access module can use
 * it without loading the order domain.
 */

/** Order timeline event of the oversold payment (one per payment). */
export const COMMERCE_ORDER_OVERSOLD_EVENT_TYPE = "payment.oversold";
/** Order timeline event of a refund of the oversold payment. */
export const COMMERCE_ORDER_OVERSOLD_REFUND_EVENT_TYPE = "refund.oversold";

export type OversoldPaymentState = "pending_refund" | "refunded";

const UNPAID_ORDER_STATUSES = new Set(["expired", "payment_failed"]);
const COLLECTED_PAYMENT_STATUSES = new Set(["paid", "partially_refunded"]);

/**
 * Presentation state of an order from server records only (the order status,
 * whether it has the oversold event, and its primary payment's status). Never
 * read transaction metadata into a page for this.
 */
export function oversoldPaymentState(input: {
  orderStatus: string;
  hasOversoldEvent: boolean;
  paymentStatus: string | null | undefined;
}): OversoldPaymentState | null {
  if (!input.hasOversoldEvent || !UNPAID_ORDER_STATUSES.has(input.orderStatus)) return null;
  if (input.paymentStatus === "refunded") return "refunded";
  if (input.paymentStatus && COLLECTED_PAYMENT_STATUSES.has(input.paymentStatus)) return "pending_refund";
  return null;
}
