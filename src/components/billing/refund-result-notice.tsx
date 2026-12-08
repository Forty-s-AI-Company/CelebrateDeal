"use client";

import { useSearchParams } from "next/navigation";
import { payUniRefundErrorMessage } from "@/lib/payuni-refund-outcome";

export function RefundResultNotice() {
  const searchParams = useSearchParams();
  const error = searchParams.get("error");

  // A8-03: fixed PayUni refund outcomes; an unknown code shows nothing here.
  const payUniMessage = payUniRefundErrorMessage(error);
  if (error && payUniMessage) {
    const completionPending = error === "refund_completion_pending";
    return (
      <p
        role="alert"
        data-testid={`billing-${error.replaceAll("_", "-")}`}
        className={completionPending
          ? "mb-6 rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm font-semibold text-red-900"
          : "mb-6 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-900"}
      >
        {payUniMessage}
      </p>
    );
  }

  if (error === "refund_already_processed" || error === "refund_reconciliation_required") {
    const requiresReconciliation = error === "refund_reconciliation_required";

    return (
      <p
        role="alert"
        data-testid={requiresReconciliation ? "billing-refund-reconciliation-required" : "billing-refund-already-processed"}
        className="mb-6 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-900"
      >
        {requiresReconciliation
          ? "付款服務結果尚未確認。系統已保留退款 reservation 並停止重送，請使用該交易的退款終態對帳。"
          : "此交易已完成退款，系統沒有再次送出退款請求。"}
      </p>
    );
  }

  // A6: set by refundPaymentTransactionAction after a completed refund.
  if (searchParams.get("result") === "refunded") {
    return (
      <p
        role="status"
        data-testid="billing-refund-completed"
        className="mb-6 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-medium text-emerald-900"
      >
        退款已完成，交易狀態與已退金額已更新。
      </p>
    );
  }

  return null;
}
