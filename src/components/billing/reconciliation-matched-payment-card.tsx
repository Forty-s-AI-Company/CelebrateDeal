import { Card } from "@/components/ui";
import { statusLabel } from "@/lib/status-labels";

/** The payment a manual reconciliation event names, as it is now. */
export type ReconciliationMatchedPayment = {
  orderNumber: string | null;
  status: string;
  providerTradeNo: string | null;
};

const BOOKED_STATUSES = ["paid", "partially_refunded", "refunded"];

function eventTradeNo(payload: unknown) {
  const reconciliation = payload && typeof payload === "object" ? (payload as { reconciliation?: unknown }).reconciliation : null;
  const tradeNo = reconciliation && typeof reconciliation === "object" ? (reconciliation as Record<string, unknown>).providerTradeNo : null;
  return typeof tradeNo === "string" && tradeNo ? tradeNo : null;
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
    ["這筆通知的交易編號", eventTradeNo(payload) ?? "金流沒有提供"],
  ] as const;
  return (
    <div data-testid="reconciliation-matched-payment" className="mb-6">
      <Card className="border-orange-200 bg-orange-50">
        <h2 className="font-semibold text-orange-950">對應的付款</h2>
        <p className="mt-1 text-sm leading-6 text-orange-900">
          {booked
            ? <>這筆付款已經用下方「已入帳的交易編號」入帳，<strong>不要退這一筆</strong>。請先到金流後台用訂單編號確認是否真的有另一筆收款，有才退那一筆。</>
            : "這筆付款還沒有入帳。請先到金流後台用訂單編號確認有幾筆收款，不要先退款。"}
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
