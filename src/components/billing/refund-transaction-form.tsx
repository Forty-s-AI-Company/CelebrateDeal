import { RotateCcw } from "lucide-react";
import { refundPaymentTransactionAction } from "@/app/actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";

/**
 * The one refund form for platform finance (dashboard quick list,
 * `/admin/billing/refunds` and, for an oversold refund work item, the A8 event
 * page). It posts only the transaction id taken from the
 * server's own query, the operator's refund inputs and `returnTo`; the action
 * re-reads the transaction and validates every amount against it, and
 * `returnTo` is checked against the refund-page allowlist
 * (`refundReturnPath`) before any redirect. `defaultRefundAmount` (whole NT$)
 * only pre-fills the field; the action still validates the posted amount.
 */
export function RefundTransactionForm({ transactionId, returnTo, defaultRefundAmount }: {
  transactionId: string;
  returnTo: string;
  defaultRefundAmount?: number;
}) {
  return (
    <form data-testid={`billing-refund-${transactionId}`} action={refundPaymentTransactionAction} className="mt-3 grid gap-2 rounded-lg bg-slate-50 p-3">
      <CsrfField />
      <input type="hidden" name="id" value={transactionId} />
      <input type="hidden" name="returnTo" value={returnTo} />
      <p className="text-xs text-slate-500">退款計入完成當月的月結；該月已鎖定時自動計入下一期。</p>
      <div className="grid grid-cols-3 gap-2">
        <input aria-label="退款金額" name="refundAmount" type="number" step="1" placeholder="退款" defaultValue={defaultRefundAmount} className="h-9 rounded-md border border-border px-2 text-xs" />
        <input aria-label="退金流費" name="gatewayFeeRefund" type="number" step="1" placeholder="退金流費" className="h-9 rounded-md border border-border px-2 text-xs" />
        <input aria-label="退平台費" name="platformFeeRefund" type="number" step="1" placeholder="退平台費" className="h-9 rounded-md border border-border px-2 text-xs" />
      </div>
      <div className="grid grid-cols-[1fr_auto] gap-2">
        <input aria-label="退款原因" name="reason" placeholder="退款原因" className="h-9 rounded-md border border-border px-2 text-xs" />
        <FormSubmitButton
          className="inline-flex h-9 items-center gap-1 rounded-md bg-orange-700 px-3 text-xs font-semibold text-white hover:bg-orange-800"
          pendingChildren="退款處理中…"
          pendingMessage="正在建立退款，請勿重複送出。"
        >
          <RotateCcw size={13} />
          退款
        </FormSubmitButton>
      </div>
    </form>
  );
}
