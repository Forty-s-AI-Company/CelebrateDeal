/**
 * When the pending-payment reconciler (payment-pending-reconciliation.ts) asks
 * PayUni again about one payment. No imports on purpose: buyer pages derive
 * their confirmation window from it without loading the payment pipeline.
 */
const PAYMENT_RECONCILE_BASE_DELAY_MS = 15 * 60_000;
/** Checkouts older than this leave the scan; a row still active then goes to a human. */
export const PAYMENT_RECONCILE_MAX_AGE_MS = 3 * 24 * 60 * 60_000;
const PAYMENT_RECONCILE_MAX_DELAY_MS = 12 * 60 * 60_000;

/** Wait after the n-th claimed query: 15 min, 30 min, 1 h, 2 h, ... capped at 12 h. */
export function paymentReconcileDelayMs(attempts: number) {
  const exponent = Math.max(0, Math.min(attempts - 1, 16));
  return Math.min(PAYMENT_RECONCILE_BASE_DELAY_MS * 2 ** exponent, PAYMENT_RECONCILE_MAX_DELAY_MS);
}
