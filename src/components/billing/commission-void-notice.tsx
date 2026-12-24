import type { CommissionVoidResult } from "@/lib/admin-affiliate-commissions";

const RESULT_MESSAGES: Record<CommissionVoidResult, string> = {
  voided: "已作廢這筆聯盟佣金並寫入沖回紀錄，推廣者不會收到這筆錢；如果它已列入待出款，出款金額也已重算。",
  voided_without_entry: "已作廢這筆聯盟佣金，推廣者不會收到這筆錢。作廢前帳目餘額是 0 或沒有帳目，沒有金額可以沖回，所以沒有新增沖回紀錄。",
  reversed: "已沖回這筆已付款佣金的帳目。已付款的出款紀錄沒有改動，錢也不會自動收回。",
};

/** Success message of a void, shared by the finance dashboard and the commission list. `voided` comes from findVoidedCommission. */
export function CommissionVoidNotice({ result, voided }: {
  result: CommissionVoidResult;
  voided: { vendorName: string; affiliateName: string; monthKey: string };
}) {
  return (
    <p role="status" className="mb-6 rounded-md bg-green-50 px-3 py-2 text-sm text-green-800 [overflow-wrap:anywhere]">
      {`${voided.vendorName} · ${voided.affiliateName} · ${voided.monthKey}：`}{RESULT_MESSAGES[result]}
    </p>
  );
}
