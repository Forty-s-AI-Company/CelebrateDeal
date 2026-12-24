import type { PayUniRefundIneligibleReason } from "@/lib/payuni-refund-eligibility";

/**
 * A8-03 (review M-1, n-3): the `?error=` code the platform refund action
 * returns with for each PayUni refund result, and the plain-language message
 * the refund pages show for it. Fixed codes only; no raw error text.
 *
 * `refund_completion_pending` is the dangerous one: PayUni has already moved
 * the money and this system has not booked it. It must never read "the refund
 * was not created", or finance may refund the buyer a second time.
 */
export const PAYUNI_REFUND_ERROR_MESSAGES = {
  refund_completion_pending: "PayUni 已退款、尚未記帳，請勿再退（包括 PayUni 後台）；請到 Webhook 對帳中心的待人工對帳事件處理。若清單中找不到，請到退款頁的「處理中的退款」找這筆並開啟退款對帳。",
  refund_in_progress: "這筆交易有處理中的退款，結果確認前不能再送出新的退款；請到退款對帳頁處理。",
  refund_retry_later: "同時有其他處理在更新這筆交易，退款沒有送出、也沒有呼叫 PayUni；請重新整理頁面後再試一次。",
  refund_not_refundable: "這筆交易目前的狀態不能退款，系統沒有送出退款。",
  refund_order_not_refundable: "這筆交易的訂單目前不能收這筆退款（例如訂單沒有成立，或超過訂單可退金額），系統沒有送出退款。",
  refund_accounting_mismatch: "這筆交易的方案訂閱、商家帳單、聯盟佣金或課程分潤紀錄無法承接這筆退款（例如課程分潤已因拒付沖銷），系統沒有送出退款；請找工程協助。",
} as const;

export type PayUniRefundErrorCode = keyof typeof PAYUNI_REFUND_ERROR_MESSAGES
  | "refund"
  | "refund_reconciliation_required";

/** Reason a refund was refused before PayUni was called. */
export type PayUniRefundValidationReason = PayUniRefundIneligibleReason | "invalid_amount" | "transaction_conflict";

const VALIDATION_ERROR_CODES: Record<PayUniRefundValidationReason, PayUniRefundErrorCode> = {
  invalid_amount: "refund",
  transaction_not_found: "refund",
  provider_mismatch: "refund",
  amount_exceeds_remaining: "refund",
  fee_exceeds_remaining: "refund",
  transaction_not_refundable: "refund_not_refundable",
  refund_in_progress: "refund_in_progress",
  transaction_conflict: "refund_retry_later",
  order_not_refundable: "refund_order_not_refundable",
  platform_subscription_mismatch: "refund_accounting_mismatch",
  invoice_mismatch: "refund_accounting_mismatch",
  affiliate_calculation_mismatch: "refund_accounting_mismatch",
  course_allocation_mismatch: "refund_accounting_mismatch",
};

export function payUniRefundErrorCode(
  result: { disposition: string; reason?: PayUniRefundValidationReason },
): PayUniRefundErrorCode {
  if (result.disposition === "completion_pending_reconciliation") return "refund_completion_pending";
  if (result.disposition === "provider_result_ambiguous") return "refund_reconciliation_required";
  if (result.disposition === "validation_failed" && result.reason) return VALIDATION_ERROR_CODES[result.reason] ?? "refund";
  return "refund";
}

/** The message for a code above, or null for any other (unknown or attacker-supplied) value. */
export function payUniRefundErrorMessage(code: unknown): string | null {
  return typeof code === "string" && Object.hasOwn(PAYUNI_REFUND_ERROR_MESSAGES, code)
    ? PAYUNI_REFUND_ERROR_MESSAGES[code as keyof typeof PAYUNI_REFUND_ERROR_MESSAGES]
    : null;
}
