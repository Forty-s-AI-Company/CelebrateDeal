import { Card } from "@/components/ui";
import { PAYMENT_RECONCILE_MAX_AGE_MS } from "@/lib/payment-reconcile-schedule";
import { TRADE_NUMBER_MISSING_REASON } from "@/lib/payment-webhook-manual-reconciliation";
import { statusLabel } from "@/lib/status-labels";

/** The payment a manual reconciliation event names, as it is now. */
export type ReconciliationMatchedPayment = {
  orderNumber: string | null;
  status: string;
  providerTradeNo: string | null;
  createdAt: Date;
  /** The pending-payment reconciler's row; only an active one is asked about again. */
  pendingReconciliation: { status: string } | null;
};

const BOOKED_STATUSES = ["paid", "partially_refunded", "refunded"];

function reconciliationText(payload: unknown, key: "providerTradeNo" | "reason") {
  const reconciliation = payload && typeof payload === "object" ? (payload as { reconciliation?: unknown }).reconciliation : null;
  const value = reconciliation && typeof reconciliation === "object" ? (reconciliation as Record<string, unknown>)[key] : null;
  return typeof value === "string" && value ? value : null;
}

/**
 * A21-14 recheck MINOR-2: whether the reconciler will ask PayUni no more
 * about this payment, so closing the event would leave the money unbooked and
 * unlisted (the scan of payment-pending-reconciliation.ts).
 */
function autoQueryEnded(payment: ReconciliationMatchedPayment) {
  return !["pending", "expired"].includes(payment.status)
    || (payment.pendingReconciliation !== null && payment.pendingReconciliation.status !== "active")
    || Date.now() - payment.createdAt.getTime() > PAYMENT_RECONCILE_MAX_AGE_MS;
}

function advice(payload: unknown, payment: ReconciliationMatchedPayment, booked: boolean) {
  if (booked) {
    return <>這筆付款已經用下方「已入帳的交易編號」入帳，<strong>不要因為這個事件退這一筆</strong>；這筆付款若另有待退款事項，請照那個事項處理。請先到金流後台用訂單編號確認是否真的有另一筆收款，有才退那一筆。</>;
  }
  if (reconciliationText(payload, "reason") === TRADE_NUMBER_MISSING_REASON && autoQueryEnded(payment)) {
    return <>這筆付款還沒有入帳，而且<strong>系統不會再自動查詢，結案後也不會自動入帳</strong>。請先不要結案，也不要先退款：到金流後台用訂單編號確認收款，需要入帳時找工程協助，處理完再結案。</>;
  }
  return "這筆付款還沒有入帳。請先到金流後台用訂單編號確認有幾筆收款，不要先退款。";
}

/**
 * A21-14 review MINOR-2: an event recorded before the payment was booked does
 * not hold the booked trade number, so it is read from the payment. Finance
 * must never refund that trade in place of another one.
 */
export function ReconciliationMatchedPaymentCard({ payload, payment }: {
  payload: unknown;
  /** Read from server records bound to the event's own vendor. */
  payment: ReconciliationMatchedPayment | null;
}) {
  if (!payment) return null;
  const booked = BOOKED_STATUSES.includes(payment.status);
  const rows = [
    ["訂單編號", payment.orderNumber ?? "-"],
    ["付款目前狀態", statusLabel("refundTransaction", payment.status)],
    ["已入帳的交易編號", booked ? payment.providerTradeNo ?? "-" : "尚未入帳"],
    ["這筆通知的交易編號", reconciliationText(payload, "providerTradeNo") ?? "金流沒有提供"],
  ] as const;
  return (
    <div data-testid="reconciliation-matched-payment" className="mb-6">
      <Card className="border-orange-200 bg-orange-50">
        <h2 className="font-semibold text-orange-950">對應的付款</h2>
        <p className="mt-1 text-sm leading-6 text-orange-900">
          {advice(payload, payment, booked)}
        </p>
        <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-2">
          {rows.map(([label, value]) => (
            <div key={label}><dt className="text-orange-800">{label}</dt><dd className="font-semibold text-slate-950 [overflow-wrap:anywhere]">{value}</dd></div>
          ))}
        </dl>
      </Card>
    </div>
  );
}
