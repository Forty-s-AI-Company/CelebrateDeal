/**
 * A7 (R-08): a verified paid payment that arrived after its checkout's stock
 * reservation was released and found the product sold out. The payment is
 * recorded as collected, the order stays expired/payment_failed and is never
 * fulfilled, and the money is refunded through the A8 refund work item.
 * A8-04: a payment for an order that was already cancelled is the same case
 * (the order stays cancelled), shown with its own wording.
 *
 * Kept free of database imports so pages and the buyer access module can use
 * it without loading the order domain.
 */
import type { Prisma } from "@prisma/client";

/** Order timeline event of the oversold payment (one per payment). */
export const COMMERCE_ORDER_OVERSOLD_EVENT_TYPE = "payment.oversold";
/** Order timeline event of a refund of the oversold payment. */
export const COMMERCE_ORDER_OVERSOLD_REFUND_EVENT_TYPE = "refund.oversold";

export type OversoldPaymentState = "pending_refund" | "refunded";

// A8-04: a cancelled order whose payment arrived afterwards takes the same
// path (same event, work item and refund flow); only its wording differs.
const UNPAID_ORDER_STATUSES = new Set(["expired", "payment_failed", "cancelled"]);

/** Why an unfulfilled paid order was not fulfilled, from its own status. */
export type OversoldOrderReason = "sold_out" | "order_cancelled";

export function oversoldOrderReason(orderStatus: string): OversoldOrderReason {
  return orderStatus === "cancelled" ? "order_cancelled" : "sold_out";
}
const COLLECTED_PAYMENT_STATUSES = new Set(["paid", "partially_refunded"]);

/**
 * Presentation state of an order from server records only (the order status,
 * whether it has the oversold event, its primary payment's status, and
 * whether platform finance closed the payment's refund work item as
 * "refunded in full at the provider"). Never read transaction metadata into a
 * page for this.
 *
 * A7 PR ③ review M-2: a work item closed as `refunded_at_provider` means the
 * buyer was refunded outside this system; the payment stays `paid` locally,
 * yet the order is refunded, not "waiting for a refund". Closing it as
 * `other` keeps the payment-status rule.
 */
export function oversoldPaymentState(input: {
  orderStatus: string;
  hasOversoldEvent: boolean;
  paymentStatus: string | null | undefined;
  closedAtProvider?: boolean;
}): OversoldPaymentState | null {
  if (!input.hasOversoldEvent || !UNPAID_ORDER_STATUSES.has(input.orderStatus)) return null;
  if (input.paymentStatus === "refunded") return "refunded";
  if (input.paymentStatus && COLLECTED_PAYMENT_STATUSES.has(input.paymentStatus)) {
    return input.closedAtProvider ? "refunded" : "pending_refund";
  }
  return null;
}

/**
 * The relations a page reads to call `oversoldPaymentState` for an order:
 * only the primary payment's status and refunded amount (never its metadata)
 * and at most one oversold event, filtered by the current vendor as well as by
 * the order relation's (vendorId, orderId) key.
 */
export function oversoldOrderSelect(vendorId: string) {
  return {
    primaryPaymentTransaction: { select: { status: true, refundedAmountCents: true } },
    events: {
      where: { vendorId, eventType: COMMERCE_ORDER_OVERSOLD_EVENT_TYPE },
      take: 1,
      select: { id: true },
    },
  } satisfies Prisma.CommerceOrderSelect;
}

/** `oversoldPaymentState` of an order read with `oversoldOrderSelect` (or an equivalent shape). */
export function orderOversoldPaymentState(order: {
  status: string;
  events?: ReadonlyArray<unknown> | null;
  primaryPaymentTransaction?: { status: string } | null;
}, closedAtProvider = false) {
  return oversoldPaymentState({
    orderStatus: order.status,
    hasOversoldEvent: (order.events?.length ?? 0) > 0,
    paymentStatus: order.primaryPaymentTransaction?.status,
    closedAtProvider,
  });
}

/** Whether an order is a candidate for the oversold presentation (has the event and is unpaid). */
export function hasOversoldEvent(order: { status: string; events?: ReadonlyArray<unknown> | null }) {
  return (order.events?.length ?? 0) > 0 && UNPAID_ORDER_STATUSES.has(order.status);
}

/** How the refund of an oversold payment is shown: the platform's refunded amount, or "refunded at the provider". */
export type OversoldRefundShown = { kind: "platform"; cents: number } | { kind: "provider" };

export type OversoldOrderView = { state: OversoldPaymentState; refund: OversoldRefundShown };

/** Shown instead of an amount when finance refunded the buyer at the provider (the local payment stays paid). */
export const OVERSOLD_REFUNDED_AT_PROVIDER_LABEL = "已由金流退款";

/**
 * The full view of an oversold order: its state and its refund. The order's own
 * refunded amount is always 0 (it was never paid); the platform refunds the
 * payment, so the amount is the payment's `refundedAmountCents`, unless the
 * work item was closed as refunded at the provider and the platform did not
 * refund it in full itself.
 */
export function oversoldOrderView(order: {
  status: string;
  events?: ReadonlyArray<unknown> | null;
  primaryPaymentTransaction?: { status: string; refundedAmountCents: number } | null;
}, closedAtProvider = false): OversoldOrderView | null {
  const state = orderOversoldPaymentState(order, closedAtProvider);
  if (!state) return null;
  const payment = order.primaryPaymentTransaction;
  const refund: OversoldRefundShown = closedAtProvider && payment?.status !== "refunded"
    ? { kind: "provider" }
    : { kind: "platform", cents: payment?.refundedAmountCents ?? 0 };
  return { state, refund };
}

/** The refund amount text of an oversold order view: an amount, or "已由金流退款". */
export function oversoldRefundText(view: OversoldOrderView, formatCents: (cents: number) => string) {
  return view.refund.kind === "provider" ? OVERSOLD_REFUNDED_AT_PROVIDER_LABEL : formatCents(view.refund.cents);
}

/** Buyer-facing badge and explanation (checkout result and the buyer's order pages). */
export const OVERSOLD_BUYER_PRESENTATION: Record<OversoldPaymentState, { label: string; message: string }> = {
  pending_refund: {
    label: "已收款・商品已售完",
    message: "我們已收到這筆款項，但商品在付款完成前已售完，這筆訂單不會出貨或開通。客服會與你聯絡並全額退款，請勿重新付款。",
  },
  refunded: {
    label: "已退款（商品售完）",
    message: "商品在付款完成前已售完，這筆款項已退款，訂單不會出貨或開通。實際入帳時間依你的付款方式而定；如有疑問請聯絡客服。",
  },
};

/** Merchant-facing badge and subtitle (order list and order detail). */
export const OVERSOLD_MERCHANT_PRESENTATION: Record<OversoldPaymentState, { label: string; detail: string; tone: "red" | "gray" }> = {
  pending_refund: { label: "超賣待處理", detail: "已收款、平台將退款，不需出貨", tone: "red" },
  refunded: { label: "超賣已退款", detail: "平台已退款，不需出貨", tone: "gray" },
};

/** Order timeline labels of the A7 events (merchant order detail). */
export const OVERSOLD_ORDER_EVENT_LABELS: Record<string, string> = {
  [COMMERCE_ORDER_OVERSOLD_EVENT_TYPE]: "已收款，但商品已售完（待平台退款）",
  // One event per refund, full or partial.
  [COMMERCE_ORDER_OVERSOLD_REFUND_EVENT_TYPE]: "平台退款（售完訂單）",
};

/** A8-04: buyer wording for a cancelled order whose payment arrived afterwards. */
export const CANCELLED_ORDER_PAID_BUYER_PRESENTATION: Record<OversoldPaymentState, { label: string; message: string }> = {
  pending_refund: {
    label: "已收款・訂單已取消",
    message: "我們已收到這筆款項，但這筆訂單在付款完成前已取消，不會出貨或開通。客服會與你聯絡並全額退款，請勿重新付款。",
  },
  refunded: {
    label: "已退款（訂單已取消）",
    message: "這筆訂單在付款完成前已取消，款項已退款，訂單不會出貨或開通。實際入帳時間依你的付款方式而定；如有疑問請聯絡客服。",
  },
};

/** A8-04: merchant wording for a cancelled order whose payment arrived afterwards. */
export const CANCELLED_ORDER_PAID_MERCHANT_PRESENTATION: Record<OversoldPaymentState, { label: string; detail: string; tone: "red" | "gray" }> = {
  pending_refund: { label: "取消後收款待處理", detail: "訂單已取消但仍收到款項，平台將退款，不需出貨", tone: "red" },
  refunded: { label: "取消後收款已退款", detail: "平台已退款，不需出貨", tone: "gray" },
};

/** A8-04: timeline labels of the same events on a cancelled order. */
export const CANCELLED_ORDER_PAID_EVENT_LABELS: Record<string, string> = {
  [COMMERCE_ORDER_OVERSOLD_EVENT_TYPE]: "訂單已取消後才收到款項（待平台退款）",
  [COMMERCE_ORDER_OVERSOLD_REFUND_EVENT_TYPE]: "平台退款（已取消訂單）",
};

/** Buyer badge and explanation for an unfulfilled paid order, by why it was not fulfilled. */
export function oversoldBuyerPresentation(state: OversoldPaymentState, orderStatus: string) {
  return (oversoldOrderReason(orderStatus) === "order_cancelled" ? CANCELLED_ORDER_PAID_BUYER_PRESENTATION : OVERSOLD_BUYER_PRESENTATION)[state];
}

/** Merchant badge and subtitle for an unfulfilled paid order, by why it was not fulfilled. */
export function oversoldMerchantPresentation(state: OversoldPaymentState, orderStatus: string) {
  return (oversoldOrderReason(orderStatus) === "order_cancelled" ? CANCELLED_ORDER_PAID_MERCHANT_PRESENTATION : OVERSOLD_MERCHANT_PRESENTATION)[state];
}

/** Timeline label of an A7 event on an order of the given status, or null for any other event type. */
export function oversoldOrderEventLabel(eventType: string, orderStatus: string): string | null {
  const labels = oversoldOrderReason(orderStatus) === "order_cancelled" ? CANCELLED_ORDER_PAID_EVENT_LABELS : OVERSOLD_ORDER_EVENT_LABELS;
  return Object.hasOwn(labels, eventType) ? labels[eventType]! : null;
}
