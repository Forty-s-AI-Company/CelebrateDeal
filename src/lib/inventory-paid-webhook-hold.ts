import type { Prisma, WebhookEvent } from "@prisma/client";

/**
 * A17 (G-0 payment-gate sign-off MINOR-1): the stock reservation of a buyer
 * who paid in time is not released while that verified paid notification is
 * still on its way through the payment pipeline.
 *
 * A paid callback can fail transiently (Serializable conflicts at a sales
 * peak, a connection-pool outage) and wait for the webhook-retry job. If the
 * reservation expired in that window and someone else bought the stock, the
 * retry booked the on-time buyer as sold out with a refund work item. The
 * expiry pass now asks first whether the payment has such an event and, if
 * so, leaves the reservation for this run (`heldForPaidWebhook`).
 *
 * Only an event this system stored after the provider adapter verified the
 * callback's signature and normalized it counts: the payment callback route
 * (`src/app/api/webhooks/payments/route.ts`, `verifySignature` then
 * `normalizePayload` before `findOrCreatePaymentWebhookEvent`) and the
 * pending-payment reconciler (a signed PayUni trade query) are the only
 * writers of `eventType: "paid"` payment events. Every identifier is compared
 * with the server's PaymentTransaction (provider, order number, vendor,
 * amount, currency); the stored payload can only narrow the match, never
 * widen it.
 *
 * This module only reads. It must not import the payment pipeline (that
 * imports inventory-reservations.ts).
 */

/**
 * Every awaiting status holds while the event changed within this window,
 * measured from its `updatedAt`:
 *
 * - `received`: a request that created the event lost it before claiming
 *   (for example a connection-pool timeout on the claim). The webhook-retry
 *   job never takes `received`, but a PayUni redelivery or the pending
 *   reconciler can still claim and book it (claimPaymentWebhookEvent), so it
 *   waits like a failed event (A17 review MINOR-1).
 * - `failed` with retries left and `retrying`: every claim and every hand-back
 *   writes the event, so a normally retried event never goes this long
 *   without a change; the window is only a guard for a retry job that keeps
 *   failing (A17 review NIT-1).
 * - `exhausted` (or `failed` at its limit): no automatic retry is left; only
 *   the pending reconciler or a finance administrator can re-book it
 *   (payment-webhook-exhausted-recovery.ts), and there is no action that
 *   closes it without booking. The exhaustion alert
 *   (`webhook-retry-requires-attention`, reason `exhausted`) is the signal to
 *   act.
 *
 * After the window the reservation is released as before: a booking after
 * that takes the late-payment path (stock re-acquired, or sold out with a
 * refund work item), so the money is never lost. 72 hours covers a weekend.
 */
export const PAID_WEBHOOK_HOLD_MS = 72 * 60 * 60 * 1000;

/**
 * How long an event may go without a change and still count. The default is
 * the stock hold's PAID_WEBHOOK_HOLD_MS; `null` means no limit, for callers
 * that ask whether the buyer may have paid (buyer-repay-guard.ts): the limit
 * frees the stock, it does not say that nobody paid.
 */
export type PaidWebhookAwaitingOptions = { maxIdleMs?: number | null };

/**
 * Events are written after the checkout created the payment; the margin only
 * absorbs clock differences between the writers of the two timestamps. The
 * bound keeps the read on the `(status, createdAt)` index.
 */
const EVENT_CREATED_BEFORE_PAYMENT_MARGIN_MS = 60 * 60 * 1000;

/** Statuses of a payment event that has not reached an outcome yet. */
export const PAID_WEBHOOK_AWAITING_STATUSES = ["received", "retrying", "failed", "exhausted"] as const;

/** The server payment fields the match uses; selected with the expiry candidates. */
export const PAID_WEBHOOK_HOLD_PAYMENT_SELECT = {
  id: true,
  vendorId: true,
  providerName: true,
  orderNumber: true,
  grossAmountCents: true,
  currency: true,
  createdAt: true,
} as const satisfies Prisma.PaymentTransactionSelect;

export type PaidWebhookHoldPayment = {
  id: string;
  vendorId: string;
  providerName: string;
  orderNumber: string | null;
  grossAmountCents: number;
  currency: string;
  createdAt: Date;
};

export type PaidWebhookHoldEvent = Pick<
  WebhookEvent,
  "provider" | "eventType" | "status" | "vendorId" | "updatedAt" | "payload"
>;

function objectValue(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** The normalized decision both writers store under `payload.normalized`. */
function storedDecision(payload: unknown) {
  return objectValue(objectValue(payload)?.normalized);
}

/**
 * Whether the event has not reached an outcome and changed within the idle
 * limit (PAID_WEBHOOK_HOLD_MS unless the caller says otherwise). `processed`, `needs_manual_reconciliation`,
 * `manual_reconciliation_resolved` and any other status are outcomes: they
 * never hold.
 */
function eventAwaitsOutcome(event: Pick<PaidWebhookHoldEvent, "status" | "updatedAt">, now: Date, maxIdleMs: number | null) {
  if (!(PAID_WEBHOOK_AWAITING_STATUSES as readonly string[]).includes(event.status)) return false;
  return maxIdleMs === null || now.getTime() - event.updatedAt.getTime() < maxIdleMs;
}

/**
 * Whether this stored event is a verified paid decision for exactly this
 * payment that has not been processed yet. A decision that could never book
 * this payment (another provider or order, another vendor once known, a
 * different amount or currency: the pipeline rejects those) does not hold.
 */
export function paidWebhookEventHoldsPayment(
  event: PaidWebhookHoldEvent,
  payment: PaidWebhookHoldPayment,
  now: Date,
  { maxIdleMs = PAID_WEBHOOK_HOLD_MS }: PaidWebhookAwaitingOptions = {},
) {
  if (event.eventType !== "paid" || !payment.orderNumber) return false;
  const decision = storedDecision(event.payload);
  if (!decision || decision.eventType !== "paid") return false;
  if (event.provider !== payment.providerName || decision.provider !== payment.providerName) return false;
  if (decision.orderNumber !== payment.orderNumber) return false;
  // The tenant is the payment's. The event's vendor is written only when it
  // is processed; a stored hint may only rule the event out.
  if (event.vendorId !== null && event.vendorId !== payment.vendorId) return false;
  if (decision.vendorId != null && decision.vendorId !== payment.vendorId) return false;
  // validatePaymentWebhookInvariants refuses any other amount or currency;
  // a zero amount (which it does not check) never holds: a PayUni paid
  // decision always carries the positive amount.
  if (decision.grossAmountCents !== payment.grossAmountCents) return false;
  if (decision.currency != null && decision.currency !== payment.currency) return false;
  return eventAwaitsOutcome(event, now, maxIdleMs);
}

function paymentKey(providerName: string, orderNumber: string) {
  return JSON.stringify([providerName, orderNumber]);
}

/**
 * One read for a whole expiry batch: the ids of the payments that have a
 * verified paid event still awaiting its outcome. Uses the
 * `(status, createdAt)` index; the order number is matched on the stored
 * normalized payload and every candidate is re-checked against the server
 * payment above.
 */
export async function findPaymentsAwaitingPaidWebhook(
  db: { webhookEvent: Pick<Prisma.TransactionClient["webhookEvent"], "findMany"> },
  payments: readonly PaidWebhookHoldPayment[],
  now: Date,
  { maxIdleMs = PAID_WEBHOOK_HOLD_MS }: PaidWebhookAwaitingOptions = {},
) {
  const held = new Set<string>();
  const tracked = new Map<string, PaidWebhookHoldPayment>();
  for (const payment of payments) {
    if (payment.orderNumber) tracked.set(paymentKey(payment.providerName, payment.orderNumber), payment);
  }
  if (tracked.size === 0) return held;

  const trackedPayments = [...tracked.values()];
  const earliestCreatedAt = Math.min(...trackedPayments.map((payment) => payment.createdAt.getTime()));
  const events = await db.webhookEvent.findMany({
    where: {
      status: { in: [...PAID_WEBHOOK_AWAITING_STATUSES] },
      createdAt: { gte: new Date(earliestCreatedAt - EVENT_CREATED_BEFORE_PAYMENT_MARGIN_MS) },
      ...(maxIdleMs === null ? {} : { updatedAt: { gt: new Date(now.getTime() - maxIdleMs) } }),
      eventType: "paid",
      provider: { in: [...new Set(trackedPayments.map((payment) => payment.providerName))] },
      OR: [...new Set(trackedPayments.map((payment) => payment.orderNumber!))]
        .map((orderNumber) => ({ payload: { path: ["normalized", "orderNumber"], equals: orderNumber } })),
    },
    select: { provider: true, eventType: true, status: true, vendorId: true, updatedAt: true, payload: true },
  });

  for (const event of events) {
    const orderNumber = storedDecision(event.payload)?.orderNumber;
    if (typeof orderNumber !== "string") continue;
    const payment = tracked.get(paymentKey(event.provider, orderNumber));
    if (payment && paidWebhookEventHoldsPayment(event, payment, now, { maxIdleMs })) held.add(payment.id);
  }
  return held;
}
