import type { Prisma } from "@prisma/client";
import {
  INVENTORY_RESERVATION_TTL_MS,
  PAYMENT_NOTIFY_GRACE_MS,
  PAYUNI_TRADE_EXPIRE_SEC,
} from "@/lib/checkout-payment-window";
import { findPaymentsAwaitingPaidWebhook, PAID_WEBHOOK_HOLD_PAYMENT_SELECT } from "@/lib/inventory-paid-webhook-hold";
import { COMMERCE_ORDER_OVERSOLD_EVENT_TYPE } from "@/lib/oversold-payment-state";
import { paymentReconcileDelayMs } from "@/lib/payment-reconcile-schedule";
import { MANUAL_RECONCILIATION_STATUS } from "@/lib/payment-webhook-manual-reconciliation";
import { postPurchaseSourceLapsed, postPurchaseSourceLapseSelect } from "@/lib/post-purchase-upsell-access";

/**
 * PAY-09: whether a buyer may be led to pay again for an order that ended
 * unpaid here. `expired` is only this system's reservation timeout: when
 * PayUni's notification was lost or is still being retried, the buyer may
 * have paid. Every buyer entry that offers another payment (the result page,
 * the checkout page's saved order, add-on recovery and the post-purchase
 * offer) asks `buyerRepayDecision`, so they never disagree.
 *
 * This module only reads. It decides what a page offers and whether an old
 * payment form is handed out again; it never refuses a new checkout, and a
 * payment made anyway is still booked or refunded as before.
 */

/**
 * How long after a checkout closed here (its stock reservation was released)
 * the buyer is asked to wait. Derived from the payment timeline, not chosen:
 *
 * 1. PAYUNI_TRADE_EXPIRE_SEC: the checkout API replays the stored PayUni form
 *    until the reservation's deadline (`loadPendingCheckoutHold`), so a form
 *    opened just before the release can still be paid until its own deadline;
 * 2. PAYMENT_NOTIFY_GRACE_MS: card authorisation and notification delivery;
 * 3. paymentReconcileDelayMs(3): then the reconciler must have asked PayUni at
 *    least once more. Its queries run about 15, 30, 60 and 120 minutes after
 *    checkout; the release happens at 30, so the longest gap that can follow
 *    is the one after the third query (1 hour).
 *
 * Together 80 minutes, about 1 h 50 min after checkout. A paid notification
 * that did arrive is not bound by this window (`awaitingPaidOutcome`).
 */
export const REPAY_CONFIRMATION_WINDOW_MS =
  PAYUNI_TRADE_EXPIRE_SEC * 1000 + PAYMENT_NOTIFY_GRACE_MS + paymentReconcileDelayMs(3);

/**
 * - `none`: no other payment is offered (not an unpaid terminal order, or an
 *   oversold one that was collected and is being refunded);
 * - `confirming_evidence`: something says the buyer paid; they can only wait
 *   or contact support, and no page may offer another purchase;
 * - `confirming_window`: nothing says so, but it is too early to know, or the
 *   lookup ended without an answer and finance has not closed it yet. The
 *   buyer may buy again after stating that they have not paid;
 * - `retry`: another payment may be offered.
 */
export type BuyerRepayDecision = "none" | "confirming_evidence" | "confirming_window" | "retry";

export type BuyerRepay = {
  decision: BuyerRepayDecision;
  /** The product's checkout, only for a `confirming_window` order without a credit; null means: do not offer it. */
  repurchaseHref: string | null;
  /** The order that checkout replaces, given together with the href (A21-06 M7). The browser hands it to the checkout page, which asks the server again. */
  repurchaseOrder?: { vendorId: string; productId: string; idempotencyKey: string };
};

export function isRepayConfirming(repay: BuyerRepay | undefined) {
  return repay?.decision === "confirming_evidence" || repay?.decision === "confirming_window";
}

export type BuyerRepayFacts = {
  orderStatus: string;
  hasOversoldEvent: boolean;
  paymentStatus: string | null;
  providerName: string | null;
  /** A verified paid notification, or a collection finance must reconcile, has no outcome yet. */
  awaitingPaidOutcome: boolean;
  /** The reconciler gave up without an answer; finance has not closed the case yet. */
  lookupUnresolved: boolean;
  /** PayUni's signed answer says the trade ended without a payment (TradeStatus 4). */
  confirmedUnpaid: boolean;
  /** When this checkout stopped being payable here: the release of its reservation. */
  checkoutClosedAt: Date;
};

const REPAYABLE_ORDER_STATUSES = ["payment_failed", "expired"];
const COLLECTED_PAYMENT_STATUSES = new Set(["paid", "partially_refunded", "refunded"]);
/** The demo provider never creates a remote trade, so no payment can be on its way. */
const LOCAL_ONLY_PROVIDER = "demo";

/** The one rule shared by every entry. Pure: time and facts come from the caller. */
export function buyerRepayDecision(facts: BuyerRepayFacts, now: Date): BuyerRepayDecision {
  if (!REPAYABLE_ORDER_STATUSES.includes(facts.orderStatus) || facts.hasOversoldEvent) return "none";
  if (facts.awaitingPaidOutcome) return "confirming_evidence";
  if (facts.paymentStatus && COLLECTED_PAYMENT_STATUSES.has(facts.paymentStatus)) return "confirming_evidence";
  // The provider said the payment failed: the buyer may try again at once.
  if (facts.orderStatus === "payment_failed") return "retry";
  if (facts.providerName === LOCAL_ONLY_PROVIDER || facts.confirmedUnpaid) return "retry";
  // No answer is not evidence of a payment, but it never becomes one of "not paid" either.
  if (facts.lookupUnresolved) return "confirming_window";
  return now.getTime() < facts.checkoutClosedAt.getTime() + REPAY_CONFIRMATION_WINDOW_MS ? "confirming_window" : "retry";
}

type OrderRef = { vendorId: string; id: string };
/** An order as the page already read it through the buyer's grant. */
type OrderInput = OrderRef & { status: string; events?: ReadonlyArray<unknown> | null };

type DecisionDb = {
  commerceOrder: Pick<Prisma.TransactionClient["commerceOrder"], "findMany">;
  webhookEvent: Pick<Prisma.TransactionClient["webhookEvent"], "findMany">;
};

const repayOrderSelect = {
  id: true,
  vendorId: true,
  status: true,
  createdAt: true,
  checkoutIdempotencyKey: true,
  events: { where: { eventType: COMMERCE_ORDER_OVERSOLD_EVENT_TYPE }, take: 1, select: { id: true } },
  items: { orderBy: { lineIndex: "asc" }, take: 1, select: { productId: true } },
  postPurchaseCreditReceived: { select: { id: true } },
  // Vendor-bound by the composite relation keys; the payment's metadata is never read.
  primaryPaymentTransaction: {
    select: {
      ...PAID_WEBHOOK_HOLD_PAYMENT_SELECT,
      status: true,
      inventoryReservation: { select: { expiresAt: true, releasedAt: true } },
      pendingReconciliation: { select: { status: true, lastOutcome: true } },
    },
  },
} as const satisfies Prisma.CommerceOrderSelect;

type RepayOrder = Prisma.CommerceOrderGetPayload<{ select: typeof repayOrderSelect }>;
type RepayPayment = NonNullable<RepayOrder["primaryPaymentTransaction"]>;

/** Signed TradeStatus 4 in a callback: recorded for finance, but no money was received (RR-03). */
const PROVIDER_EXPIRED_REASON = "trade_expired";
/** PayUni answered "not paid yet" at every query; the reconciler records it as a warning, not a collection. */
const PROVIDER_NEVER_COLLECTED_REASON = "provider_pending_exhausted";
/** The reconciler stopped without learning the result. Says nothing about a payment either way. */
const LOOKUP_UNRESOLVED_REASONS = new Set<unknown>(["query_attempts_exhausted", "window_expired"]);

function reconciliationRecord(payload: unknown) {
  const root = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
  const record = root.reconciliation;
  return record && typeof record === "object" && !Array.isArray(record) ? record as Record<string, unknown> : {};
}

/**
 * The open manual-reconciliation events of these payments. Bound to the
 * payment's own vendor, both in the query and again on every row.
 */
async function openManualReconciliations(db: DecisionDb, payments: readonly RepayPayment[]) {
  const mayBeCollected = new Set<string>();
  const providerExpired = new Set<string>();
  const lookupUnresolved = new Set<string>();
  if (payments.length === 0) return { mayBeCollected, providerExpired, lookupUnresolved };
  const vendorByPayment = new Map(payments.map((payment) => [payment.id, payment.vendorId]));
  const events = await db.webhookEvent.findMany({
    where: {
      status: MANUAL_RECONCILIATION_STATUS,
      OR: payments.map((payment) => ({
        vendorId: payment.vendorId,
        payload: { path: ["reconciliation", "matchedTransaction"], equals: payment.id },
      })),
    },
    select: { vendorId: true, payload: true },
  });
  for (const event of events) {
    const { matchedTransaction, reason } = reconciliationRecord(event.payload);
    if (typeof matchedTransaction !== "string" || !event.vendorId || vendorByPayment.get(matchedTransaction) !== event.vendorId) continue;
    if (reason === PROVIDER_EXPIRED_REASON) providerExpired.add(matchedTransaction);
    else if (LOOKUP_UNRESOLVED_REASONS.has(reason)) lookupUnresolved.add(matchedTransaction);
    else if (reason !== PROVIDER_NEVER_COLLECTED_REASON) mayBeCollected.add(matchedTransaction);
  }
  return { mayBeCollected, providerExpired, lookupUnresolved };
}

/** What says that one of these payments was made although its result is not booked. */
async function loadPaymentEvidence(db: DecisionDb, payments: readonly RepayPayment[], now: Date) {
  const [awaitingWebhook, manual] = await Promise.all([
    // Without the stock hold's 72-hour limit: an unprocessed paid notification
    // stays evidence of a payment for as long as it has no outcome.
    findPaymentsAwaitingPaidWebhook(db, payments, now, { maxIdleMs: null }),
    openManualReconciliations(db, payments),
  ]);
  return { manual, awaitingPaidOutcome: (paymentId: string) => awaitingWebhook.has(paymentId) || manual.mayBeCollected.has(paymentId) };
}

function checkoutClosedAt(order: RepayOrder) {
  const reservation = order.primaryPaymentTransaction?.inventoryReservation;
  // Orders only expire through their reservation; the fallback is that same deadline.
  if (!reservation) return new Date(order.createdAt.getTime() + INVENTORY_RESERVATION_TTL_MS);
  return reservation.releasedAt && reservation.releasedAt > reservation.expiresAt ? reservation.releasedAt : reservation.expiresAt;
}

/**
 * Where a buyer who has not paid may buy again while the result is confirmed. Never
 * while anything says they paid, and never for a credited order: it must not
 * fall back to a full-price checkout.
 */
function repurchase(order: RepayOrder, decision: BuyerRepayDecision): Pick<BuyerRepay, "repurchaseHref" | "repurchaseOrder"> {
  const productId = order.items[0]?.productId;
  if (decision !== "confirming_window" || order.postPurchaseCreditReceived || !productId) return { repurchaseHref: null };
  return {
    repurchaseHref: `/checkout/${encodeURIComponent(order.vendorId)}/${encodeURIComponent(productId)}`,
    repurchaseOrder: { vendorId: order.vendorId, productId, idempotencyKey: order.checkoutIdempotencyKey },
  };
}

/**
 * The decision for each given order, keyed by order id; an order that is not
 * in the map has no decision (`none`). The caller passes orders it resolved
 * through the buyer's grant (or the checkout's own key); every read is bound
 * to that order's vendor. At most three queries, none when no order ended unpaid.
 */
export async function loadBuyerRepayDecisions(db: DecisionDb, orders: readonly OrderInput[], now: Date) {
  const candidates = orders.filter((order) => REPAYABLE_ORDER_STATUSES.includes(order.status) && !order.events?.length);
  return loadDecisions(db, candidates, now);
}

/**
 * Whether the stored payment form of a still pending checkout must not be
 * handed out again (A20-06); null means it may. A payment stays `pending`
 * after its deadline until the release job runs, and for as long as a paid
 * notification or a reconciliation holds its stock. The form would then let
 * the buyer pay for an order that is over, or pay for a second time.
 *
 * The caller found this pending payment by the checkout's own key; the read
 * is bound to the order's vendor again.
 */
export async function loadPendingCheckoutHold(db: DecisionDb, { vendorId, id }: OrderRef, now: Date): Promise<BuyerRepay | null> {
  const [order] = await db.commerceOrder.findMany({ where: { vendorId, id }, select: repayOrderSelect, take: 1 });
  const payment = order?.primaryPaymentTransaction;
  const evidence: BuyerRepay = { decision: "confirming_evidence", repurchaseHref: null };
  // The payment just changed (or cannot be read): the next lookup answers from its new state.
  if (!order || !payment || payment.status !== "pending") return evidence;
  if (payment.providerName === LOCAL_ONLY_PROVIDER) return null;
  if ((await loadPaymentEvidence(db, [payment], now)).awaitingPaidOutcome(payment.id)) return evidence;
  // Same instant as the release job's own condition, so the answer does not depend on when that job runs.
  if (checkoutClosedAt(order) > now) return null;
  return { decision: "confirming_window", ...repurchase(order, "confirming_window") };
}

async function loadDecisions(db: DecisionDb, refs: readonly OrderRef[], now: Date) {
  const decisions = new Map<string, BuyerRepay>();
  if (refs.length === 0) return decisions;
  const rows = await db.commerceOrder.findMany({
    where: { OR: refs.map(({ vendorId, id }) => ({ vendorId, id })) },
    select: repayOrderSelect,
  });
  const payments = rows.flatMap((row) => row.primaryPaymentTransaction ? [row.primaryPaymentTransaction] : []);
  const { awaitingPaidOutcome, manual } = await loadPaymentEvidence(db, payments, now);
  for (const row of rows) {
    const payment = row.primaryPaymentTransaction;
    const reconciliation = payment?.pendingReconciliation;
    const decision = buyerRepayDecision({
      orderStatus: row.status,
      hasOversoldEvent: row.events.length > 0,
      paymentStatus: payment?.status ?? null,
      providerName: payment?.providerName ?? null,
      awaitingPaidOutcome: Boolean(payment && awaitingPaidOutcome(payment.id)),
      lookupUnresolved: Boolean(payment && manual.lookupUnresolved.has(payment.id)),
      confirmedUnpaid: Boolean(payment && (manual.providerExpired.has(payment.id)
        || (reconciliation?.status === "closed" && reconciliation.lastOutcome === "provider_expired"))),
      checkoutClosedAt: checkoutClosedAt(row),
    }, now);
    decisions.set(row.id, { decision, ...repurchase(row, decision) });
  }
  return decisions;
}

/**
 * Why a source order's add-on is not offered:
 * - `confirming`: the earlier add-on payment is being confirmed;
 * - `ended`: nothing says it was paid, and the source can no longer fund an
 *   add-on anyway, so asking the buyer to wait would promise nothing.
 */
export type AddOnHold = "confirming" | "ended";

/**
 * The paid source orders whose earlier add-on checkout ended unpaid here but
 * may have been paid. Its credit was returned, so the add-on would be offered
 * again and the buyer could pay for it twice. Both confirming states count:
 * an add-on is an extra offer, so waiting costs the buyer nothing.
 */
export async function sourceOrderAddOnHolds(
  db: DecisionDb & { postPurchaseCredit: Pick<Prisma.TransactionClient["postPurchaseCredit"], "findMany"> },
  sources: readonly OrderRef[],
  now: Date,
) {
  const holds = new Map<string, AddOnHold>();
  if (sources.length === 0) return holds;
  const credits = await db.postPurchaseCredit.findMany({
    // An unreleased credit already keeps the add-on from being offered.
    where: { releasedAt: { not: null }, OR: sources.map(({ vendorId, id }) => ({ vendorId, sourceOrderId: id })) },
    select: { vendorId: true, sourceOrderId: true, targetOrderId: true, sourceOrder: { select: postPurchaseSourceLapseSelect } },
  });
  const decisions = await loadDecisions(db, credits.map(({ vendorId, targetOrderId }) => ({ vendorId, id: targetOrderId })), now);
  for (const credit of credits) {
    const repay = decisions.get(credit.targetOrderId);
    if (!isRepayConfirming(repay) || holds.get(credit.sourceOrderId) === "confirming") continue;
    const ended = repay?.decision !== "confirming_evidence" && postPurchaseSourceLapsed(credit.sourceOrder, now);
    holds.set(credit.sourceOrderId, ended ? "ended" : "confirming");
  }
  return holds;
}
