import { dismissAffiliateCommissionVoidNoticeAction } from "@/app/actions/affiliate-commission-notice-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import type { CommissionVoidNotice } from "@/lib/affiliate-commission-void-notices";
import { formatCurrency } from "@/lib/format";

/** A22-05: commissions this merchant had paid before the platform voided them; each stays until 知道了. */
export function CommissionVoidNotices({ notices }: { notices: CommissionVoidNotice[] }) {
  if (notices.length === 0) return null;
  return (
    <ul aria-label="平台作廢的已付佣金" className="mb-6 grid gap-2">
      {notices.map((notice) => (
        <li key={notice.commissionId} className="flex flex-col gap-3 rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 sm:flex-row sm:items-center sm:justify-between">
          <p className="min-w-0 [overflow-wrap:anywhere]">
            平台已作廢一筆你付過的佣金：{notice.affiliateName ?? "未綁定推廣者"}，{notice.orderNumber ? `訂單 ${notice.orderNumber}，` : ""}{formatCurrency(notice.amountCents)}。這筆錢請自行和推廣者處理。
          </p>
          <form action={dismissAffiliateCommissionVoidNoticeAction} className="shrink-0">
            <CsrfField />
            <input type="hidden" name="commissionId" value={notice.commissionId} />
            <FormSubmitButton pendingChildren="關閉中…" pendingMessage="正在關閉這則通知。" className="min-h-11 rounded-md border border-amber-300 bg-white px-4 text-sm font-semibold text-amber-900 hover:bg-amber-100">知道了</FormSubmitButton>
          </form>
        </li>
      ))}
    </ul>
  );
}
