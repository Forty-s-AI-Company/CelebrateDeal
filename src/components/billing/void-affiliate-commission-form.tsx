import { voidAffiliateCommissionAction } from "@/app/actions/affiliate-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { COMMISSION_VOID_REASON_MAX_LENGTH } from "@/lib/admin-affiliate-commissions";
import { formatCurrency } from "@/lib/format";

type VoidTarget = { label: string; vendorName: string; monthKey: string; commissionAmountCents: number };

/**
 * What voiding costs, before the operator confirms (A20-07). A pending,
 * approved or locked commission is money the affiliate is still owed; a paid
 * one is already transferred, so the void only corrects the ledger, and a
 * commission that was paid normally needs no correction at all.
 */
export function voidCommissionConfirmMessage(status: string, target: VoidTarget) {
  // L4: say whose commission it is and how much, on both pages that void.
  const which = `推廣者：${target.label}\n商家：${target.vendorName}\n入帳月份：${target.monthKey}\n原始佣金：${formatCurrency(target.commissionAmountCents)}`;
  return status === "paid"
    ? `確認沖回這筆已付款佣金的帳目？\n${which}\n這筆佣金已經付給推廣者。正常付清的佣金不需要作廢或沖回；只有付錯、重複付款或不該成立時才沖回。\n沖回後不能復原，也不會把錢收回來：已付款的出款紀錄不變，商家的佣金明細會顯示金額不一致，推廣者帳本的淨額會減少。`
    : `確認作廢這筆聯盟佣金？\n${which}\n作廢等於不付這筆錢，推廣者不會收到這筆佣金，而且不能復原。只有佣金本身有問題（例如重複、算錯或不該成立）才作廢；不要為了讓商家的出款結案而作廢正常的佣金。`;
}

/** Void form of the finance dashboard and the commission list; `children` are hidden fields that say where to return. */
export function VoidAffiliateCommissionForm({ commission, children }: {
  commission: VoidTarget & { id: string; status: string };
  children?: React.ReactNode;
}) {
  const paid = commission.status === "paid";
  const reasonLabel = paid ? "沖回原因（必填）" : "作廢原因（必填）";
  return (
    <form action={voidAffiliateCommissionAction} className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
      <CsrfField />
      <input type="hidden" name="id" value={commission.id} />
      {children}
      <input name="reason" required pattern=".*\S.*\S.*" title="請填寫原因，至少 2 個字" maxLength={COMMISSION_VOID_REASON_MAX_LENGTH} placeholder={reasonLabel} aria-label={`${paid ? "沖回" : "作廢"}「${commission.label}」佣金的原因（必填）`} className="h-11 w-full min-w-0 rounded-md border border-border px-2 text-sm" />
      <FormSubmitButton pendingChildren={paid ? "沖回中…" : "作廢中…"} pendingMessage={paid ? "正在沖回已付款佣金的帳目，請勿重複送出。" : "正在作廢聯盟佣金，請勿重複送出。"} confirmDestructive confirmMessage={voidCommissionConfirmMessage(commission.status, commission)} className={`h-11 rounded-md border px-3 text-xs font-semibold ${paid ? "border-slate-300 bg-slate-50 text-slate-700 hover:bg-slate-100" : "border-orange-200 text-orange-700 hover:bg-orange-50"}`}>
        {paid ? "沖回已付款佣金" : "作廢佣金"}
      </FormSubmitButton>
    </form>
  );
}
