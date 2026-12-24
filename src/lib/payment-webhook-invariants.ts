export type PaymentWebhookEventType = "paid" | "refunded" | "partially_refunded" | "failed"
  | "dispute_opened" | "dispute_released" | "dispute_lost";
export type DisputeWebhookEventType = Extract<PaymentWebhookEventType, `dispute_${string}`>;
export type PaymentLifecycleWebhookEventType = Exclude<PaymentWebhookEventType, DisputeWebhookEventType>;

type RefundSnapshot = {
  providerEventId: string | null;
  refundAmountCents: number;
  status?: string;
};

export type ExistingPaymentSnapshot = {
  /** The PaymentTransaction id; needed to recognise its A9-01 provider-side refund booking. */
  id?: string;
  status: string;
  grossAmountCents: number;
  refundedAmountCents: number;
  currency: string;
  providerName?: string;
  providerTradeNo?: string | null;
  refunds: RefundSnapshot[];
};

/**
 * PayUni refunds started here store `CloseNo ?? RefundNo ?? TradeNo` as the
 * refund's provider event. A refund identified only by the trade number cannot
 * be told apart from another refund of the same trade, so a non-duplicate PayUni
 * refund is refused (manual reconciliation) whenever either side carries only the
 * trade number and another processed refund exists (PR #454 A-1).
 */
function hasAmbiguousPayUniRefundIdentity(input: PaymentWebhookInvariantInput, existing: ExistingPaymentSnapshot) {
  const tradeNo = existing.providerTradeNo;
  if (existing.providerName !== "payuni" || !tradeNo) return false;
  const processed = existing.refunds.filter((refund) => refund.status === undefined || refund.status === "processed");
  return processed.some((refund) => refund.providerEventId === tradeNo)
    || (input.eventId === tradeNo && processed.length > 0);
}

/**
 * A21-03 (F3-1): a processed PayUni refund that carries only an identity made
 * here, never a PayUni refund serial: closed by finance from the cumulative
 * PayUni query (`reconcile:payuni:`), or booked under its own reservation id
 * (`request:`, `ambiguous:`). PayUni's later notification of that same refund
 * carries a serial this system never saw, so it looks like a new refund.
 */
const LOCAL_REFUND_IDENTITY = /^(?:reconcile:payuni|request|ambiguous):/u;

function hasLocallyIdentifiedPayUniRefund(existing: ExistingPaymentSnapshot) {
  return existing.providerName === "payuni" && existing.refunds.some((refund) =>
    (refund.status === undefined || refund.status === "processed")
    && refund.providerEventId !== null && LOCAL_REFUND_IDENTITY.test(refund.providerEventId));
}

/**
 * A9-01: the RefundRecord.providerEventId under which closing an oversold
 * refund work item as "refunded in the PayUni back office" books that refund
 * (`manual-close:oversold:<PaymentTransaction id>`).
 */
export const OVERSOLD_PROVIDER_REFUND_EVENT_PREFIX = "manual-close:oversold:";

/**
 * A9-01 review MINOR-3: platform finance already booked the PayUni back-office
 * refund of this oversold payment when closing its work item, and PayUni then
 * notifies that same refund. It carries the booking's own amount, on a payment
 * the booking left fully refunded, so it is a replay of a booked refund: the
 * event is processed as a duplicate (no second RefundRecord, no amount or
 * status change) instead of failing and waiting for finance to dismiss it.
 */
function isOversoldProviderRefundReplay(input: PaymentWebhookInvariantInput, existing: ExistingPaymentSnapshot) {
  if (!existing.id || existing.status !== "refunded") return false;
  const bookingId = `${OVERSOLD_PROVIDER_REFUND_EVENT_PREFIX}${existing.id}`;
  return existing.refunds.some((refund) => refund.providerEventId === bookingId
    && (refund.status === undefined || refund.status === "processed")
    && refund.refundAmountCents === input.refundAmountCents);
}

type PaymentWebhookInvariantInput = {
  eventId: string;
  eventType: PaymentWebhookEventType;
  grossAmountCents?: number;
  refundAmountCents: number;
  currency?: string;
};

export type PaymentWebhookInvariantResult = {
  duplicateRefundEvent: boolean;
  remainingRefundableCents: number;
};

const REFUND_EVENT_TYPES = new Set<PaymentWebhookEventType>(["refunded", "partially_refunded"]);
const DISPUTE_EVENT_TYPES = new Set<PaymentWebhookEventType>(["dispute_opened", "dispute_released", "dispute_lost"]);
const REFUNDABLE_STATUSES = new Set(["paid", "partially_refunded"]);

export function isRefundEvent(eventType: PaymentWebhookEventType) {
  return REFUND_EVENT_TYPES.has(eventType);
}

export function isDisputeEvent(eventType: PaymentWebhookEventType): eventType is DisputeWebhookEventType {
  return DISPUTE_EVENT_TYPES.has(eventType);
}

export function isPaymentLifecycleEvent(eventType: PaymentWebhookEventType): eventType is PaymentLifecycleWebhookEventType {
  return !isDisputeEvent(eventType);
}

export function validatePaymentWebhookInvariants(
  input: PaymentWebhookInvariantInput,
  existing: ExistingPaymentSnapshot | null,
): PaymentWebhookInvariantResult {
  if (!existing) {
    if (isRefundEvent(input.eventType) || isDisputeEvent(input.eventType)) {
      throw new Error("退款或 dispute webhook 找不到既存付款交易。");
    }
    return { duplicateRefundEvent: false, remainingRefundableCents: 0 };
  }

  if (input.grossAmountCents !== undefined && input.grossAmountCents !== existing.grossAmountCents) {
    throw new Error("付款 webhook 訂單金額與既存交易不一致。");
  }
  if (input.currency !== undefined && input.currency !== existing.currency) {
    throw new Error("付款 webhook 訂單幣別與既存交易不一致。");
  }

  const remainingRefundableCents = Math.max(0, existing.grossAmountCents - existing.refundedAmountCents);
  if (!isRefundEvent(input.eventType)) {
    return { duplicateRefundEvent: false, remainingRefundableCents };
  }

  if (existing.refunds.some((refund) => refund.status === "pending")) {
    throw new Error("付款交易仍有待處理退款。");
  }

  const duplicateRefund = existing.refunds.find((refund) => refund.providerEventId === input.eventId);
  if (duplicateRefund) {
    if (duplicateRefund.refundAmountCents !== input.refundAmountCents) {
      throw new Error("退款 webhook 事件金額與既存退款紀錄不一致。");
    }
    if (
      (existing.status === "partially_refunded" && input.eventType === "refunded")
      || (existing.status === "refunded" && input.eventType === "partially_refunded")
    ) {
      throw new Error("退款 webhook 事件類型與既存退款紀錄不一致。");
    }
    return { duplicateRefundEvent: true, remainingRefundableCents };
  }
  if (isOversoldProviderRefundReplay(input, existing)) {
    return { duplicateRefundEvent: true, remainingRefundableCents };
  }

  if (hasAmbiguousPayUniRefundIdentity(input, existing)) {
    throw new Error("退款 webhook 無法與只帶交易編號的既有退款區分，需人工對帳。");
  }
  if (hasLocallyIdentifiedPayUniRefund(existing)) {
    throw new Error("退款 webhook 無法與只有本地識別碼的既有退款區分，需人工對帳。");
  }
  if (!REFUNDABLE_STATUSES.has(existing.status)) {
    throw new Error("退款 webhook 的付款交易狀態不可退款。");
  }
  if (input.refundAmountCents <= 0 || input.refundAmountCents > remainingRefundableCents) {
    throw new Error("退款 webhook 金額超過剩餘可退款額度。");
  }
  if (input.eventType === "refunded" && input.refundAmountCents !== remainingRefundableCents) {
    throw new Error("全額退款 webhook 金額必須等於剩餘可退款額度。");
  }
  if (input.eventType === "partially_refunded" && input.refundAmountCents >= remainingRefundableCents) {
    throw new Error("部分退款 webhook 不得耗盡剩餘可退款額度。");
  }

  return { duplicateRefundEvent: false, remainingRefundableCents };
}

export function resolvePaymentStatus(
  existingStatus: string | null,
  eventType: PaymentWebhookEventType,
) {
  // A dispute never changes the payment status (F-062: dispute_* is not a
  // PaymentTransaction status). It needs an existing payment; on a pending
  // payment the status stays pending.
  if (isDisputeEvent(eventType)) {
    if (!existingStatus) throw new Error("dispute webhook 找不到既存付款交易。");
    return existingStatus;
  }

  if (!existingStatus || existingStatus === "pending") return eventType;

  if (existingStatus === "refunded") return "refunded";
  if (existingStatus === "partially_refunded") {
    return eventType === "refunded" ? "refunded" : "partially_refunded";
  }
  if (existingStatus === "paid") {
    return isRefundEvent(eventType) ? eventType : "paid";
  }
  if (existingStatus === "failed") {
    return eventType === "paid" ? "paid" : "failed";
  }
  if (existingStatus === "expired") {
    return eventType === "paid" ? "paid" : "expired";
  }

  throw new Error("付款 webhook 遇到不支援的交易狀態。");
}
