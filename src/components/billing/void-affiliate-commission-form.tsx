import { voidAffiliateCommissionAction } from "@/app/actions/affiliate-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";

/**
 * What voiding costs, before the operator confirms (A20-07). A pending,
 * approved or locked commission is money the affiliate is still owed; a paid
 * one is already transferred, so the void only corrects the ledger.
 */
export function voidCommissionConfirmMessage(status: string) {
  return status === "paid"
    ? "確認作廢這筆聯盟佣金？這筆佣金已經付給推廣者：作廢只會把帳目沖回到 0，不會把錢收回來，也不會改動已付款的出款紀錄。作廢後不能復原。"
    : "確認作廢這筆聯盟佣金？作廢等於不付這筆錢，推廣者不會收到這筆佣金，而且不能復原。只有佣金本身有問題（例如重複、算錯或不該成立）才作廢；不要為了讓商家的出款結案而作廢正常的佣金。";
}

/** Void form of the finance dashboard and the commission list; `children` are hidden fields that say where to return. */
export function VoidAffiliateCommissionForm({ commission, children }: {
  commission: { id: string; status: string; label: string };
  children?: React.ReactNode;
}) {
  return (
    <form action={voidAffiliateCommissionAction} className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
      <CsrfField />
      <input type="hidden" name="id" value={commission.id} />
      {children}
      <input name="reason" maxLength={500} placeholder="作廢原因" aria-label={`作廢「${commission.label}」佣金的原因`} className="h-11 w-full min-w-0 rounded-md border border-border px-2 text-sm" />
      <FormSubmitButton pendingChildren="作廢中…" pendingMessage="正在作廢聯盟佣金並寫入沖回紀錄，請勿重複送出。" confirmDestructive confirmMessage={voidCommissionConfirmMessage(commission.status)} className="h-11 rounded-md border border-orange-200 px-3 text-xs font-semibold text-orange-700 hover:bg-orange-50">
        作廢佣金
      </FormSubmitButton>
    </form>
  );
}
