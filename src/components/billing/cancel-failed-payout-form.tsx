import { cancelFailedPayoutItemAction } from "@/app/actions/payout-reissue-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { PAYOUT_CANCEL_REASON_MAX_LENGTH } from "@/lib/payout-reissue";

/** A21-04: cancel a payout the bank returned, so its settlement can be paid again to the merchant's current account. */
export function CancelFailedPayoutForm({ itemId, label }: { itemId: string; label: string }) {
  return (
    <form action={cancelFailedPayoutItemAction} className="grid max-w-72 gap-2 rounded-md border border-orange-200 p-2">
      <CsrfField />
      <input type="hidden" name="id" value={itemId} />
      <label className="flex min-h-11 items-center gap-2 text-xs text-slate-700">
        <input name="bankReturnConfirmed" type="checkbox" required className="h-4 w-4 shrink-0 accent-orange-600" />
        已向銀行確認這筆款項退回
      </label>
      <input name="reason" required pattern=".*\S.*" title="請填寫取消原因" maxLength={PAYOUT_CANCEL_REASON_MAX_LENGTH} placeholder="取消原因（必填）" aria-label={`取消「${label}」出款的原因（必填）`} className="h-11 w-full rounded-md border border-border px-2 text-sm" />
      <FormSubmitButton
        pendingChildren="取消中…"
        pendingMessage="正在取消出款並釋放月結，請勿重複送出。"
        confirmDestructive
        confirmMessage={`確認取消「${label}」這筆出款？\n請先確認銀行真的退回這筆款項。款項若其實已經匯出，取消後重新出款會付兩次。\n取消後不能復原：這筆會留下紀錄，月結會回到可出款，要到月結管理放進新的批次，並匯到商家目前的出款帳戶。`}
        className="h-11 rounded-md border border-orange-300 px-3 text-xs font-semibold text-orange-800 hover:bg-orange-50"
      >取消並重新出款</FormSubmitButton>
    </form>
  );
}
