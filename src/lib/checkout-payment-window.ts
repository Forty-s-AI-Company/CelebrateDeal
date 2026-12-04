// A7 PR ①: one place for the PayUni UPP payment window. `createCheckoutSession`
// sends it on every UPP checkout (buyer product checkout, platform plan
// subscription, invoice and post-purchase recovery); only the buyer checkout
// holds stock, so the relation below is about that one.
//
// A buyer checkout holds stock for INVENTORY_RESERVATION_TTL_MS. PayUni's UPP
// page is told to stop accepting payment after PAYUNI_TRADE_EXPIRE_SEC
// (`TradeLExpireSec`), so a payment made on the page normally reaches us
// while the reservation still holds the stock. PAYMENT_NOTIFY_GRACE_MS is the
// slack left for the steps around the page: the browser posting the UPP form
// after the reservation was written, card authorisation finishing after the
// page deadline, Notify/Return delivery and clock skew between us and PayUni.
//
// This module has no imports on purpose: `payuni.ts` reads it without pulling
// in `inventory-reservations.ts` (which imports `commerce-orders` and `db`).
//
// Trade-off: the check at the bottom runs when the module loads, so a wrong
// constant breaks every route that imports `payuni.ts` or
// `inventory-reservations.ts`, not just checkout. That is deliberate: the
// values are compile-time constants, any test importing them fails first, so
// CI stops the change long before a deploy; failing loudly beats silently
// sending PayUni a value it rejects on every checkout.

export const INVENTORY_RESERVATION_TTL_MS = 30 * 60 * 1000;

/** PayUni UPP `TradeLExpireSec` limits (docs.payuni.com.tw/web/#/7/34: 60-600, default 600). */
export const PAYUNI_TRADE_EXPIRE_SEC_MIN = 60;
export const PAYUNI_TRADE_EXPIRE_SEC_MAX = 600;

/** Seconds PayUni's UPP page accepts payment for a buyer checkout. */
export const PAYUNI_TRADE_EXPIRE_SEC = 600;

/** Slack between the UPP deadline and the reservation expiry (see header). */
export const PAYMENT_NOTIFY_GRACE_MS = 10 * 60 * 1000;

export type CheckoutPaymentWindow = {
  reservationTtlMs: number;
  tradeExpireSec: number;
  notifyGraceMs: number;
};

/**
 * Throws when the payment window could outlive the stock reservation, or when
 * PayUni would refuse the `TradeLExpireSec` value (every buyer checkout would
 * then fail on the UPP page).
 */
export function assertCheckoutPaymentWindow(paymentWindow: CheckoutPaymentWindow): void {
  const { reservationTtlMs, tradeExpireSec, notifyGraceMs } = paymentWindow;
  if (!Number.isInteger(tradeExpireSec)
    || tradeExpireSec < PAYUNI_TRADE_EXPIRE_SEC_MIN
    || tradeExpireSec > PAYUNI_TRADE_EXPIRE_SEC_MAX) {
    throw new Error(`PayUni TradeLExpireSec must be an integer from ${PAYUNI_TRADE_EXPIRE_SEC_MIN} to ${PAYUNI_TRADE_EXPIRE_SEC_MAX}.`);
  }
  if (!Number.isFinite(notifyGraceMs) || notifyGraceMs < 0 || !Number.isFinite(reservationTtlMs)) {
    throw new Error("Checkout payment window values must be finite and non-negative.");
  }
  if (tradeExpireSec * 1000 + notifyGraceMs > reservationTtlMs) {
    throw new Error("PayUni TradeLExpireSec plus the notify grace must not exceed the inventory reservation TTL.");
  }
}

assertCheckoutPaymentWindow({
  reservationTtlMs: INVENTORY_RESERVATION_TTL_MS,
  tradeExpireSec: PAYUNI_TRADE_EXPIRE_SEC,
  notifyGraceMs: PAYMENT_NOTIFY_GRACE_MS,
});
