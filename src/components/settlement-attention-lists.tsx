import Link from "next/link";
import { Card } from "@/components/ui";
import { formatCurrency } from "@/lib/format";
import { OPEN_INVOICE_DIFFERENCES_SHOWN, type DuplicateMonthInvoices as DuplicateMonth } from "@/lib/invoice-amount-differences";
import { OVERDUE_COMMISSIONS_SHOWN, type OverdueAffiliateCommissions as OverdueMonth } from "@/lib/overdue-affiliate-commissions";
import { invoiceStatusLabel } from "@/lib/invoice-presentation";

/** A21-11, platform finance: months an earlier version billed twice. */
export function DuplicateMonthInvoices({ rows, truncated }: { rows: DuplicateMonth[]; truncated: boolean }) {
  if (rows.length === 0) return null;
  return (
    <Card className="mb-6 border-red-200 bg-red-50">
      <h2 className="text-lg font-semibold text-slate-950">同一個月有兩張以上的帳單</h2>
      <p className="mt-1 text-sm text-slate-700">
        這些是舊版留下的重複帳單（已付款的也列在內）。還沒付款的那幾張仍然可以付款，商家可能重複付費。請先決定保留哪一張，再請工程人員作廢其他的；已經重複付款的，請到退款頁退回多收的那一筆。
      </p>
      <ul className="mt-3 grid gap-2">
        {rows.map((row) => (
          <li key={`${row.vendorId}:${row.monthKey}`} className="rounded-md bg-white px-3 py-2 text-sm text-slate-800">
            <span className="font-semibold">{row.vendorName} · {row.monthKey}</span>
            {row.invoices.map((invoice) => (
              <span key={invoice.id} className="block break-words">
                <span className="break-all font-mono text-xs text-slate-600">{invoice.invoiceNumber}</span>：{formatCurrency(invoice.totalCents)}，{invoiceStatusLabel(invoice.status)}
              </span>
            ))}
          </li>
        ))}
      </ul>
      {truncated ? <p className="mt-2 text-sm text-red-700">只列出前 {OPEN_INVOICE_DIFFERENCES_SHOWN} 個月份，還有更多。</p> : null}
    </Card>
  );
}

const OVERDUE_NEXT_STEP: Record<OverdueMonth["settlement"], string> = {
  none: "這個月份還沒有月結。請產生月結再鎖定；如果系統說不需要月結，請交給工程人員處理。",
  draft: "這個月份的月結還沒鎖定。請重新產生月結再鎖定。",
  locked: "這個月份已經鎖定。商家下一次鎖定較晚的月份時，這些佣金會自動併入。",
};

/** A21-11, platform finance: old affiliate commissions that are in no payout yet. */
export function OverdueAffiliateCommissions({ rows, truncated }: { rows: OverdueMonth[]; truncated: boolean }) {
  if (rows.length === 0) return null;
  return (
    <Card className="mb-6 border-orange-200 bg-orange-50">
      <h2 className="text-lg font-semibold text-slate-950">推廣佣金還沒有進入出款</h2>
      <p className="mt-1 text-sm text-slate-700">
        這些佣金的月份比上個月更早，但那個月的月結還沒鎖定，所以商家還看不到要付給推廣者的出款單。
      </p>
      <ul className="mt-3 grid gap-2">
        {rows.map((row) => (
          <li key={`${row.vendorId}:${row.monthKey}`} className="flex flex-col gap-2 rounded-md bg-white px-3 py-2 text-sm text-slate-800 sm:flex-row sm:items-center sm:justify-between">
            <span className="min-w-0 break-words">
              <span className="font-semibold">{row.vendorName} · {row.monthKey}</span>
              <span className="block">{row.commissionCount} 筆佣金，合計 {formatCurrency(row.balanceCents)}</span>
              <span className="block text-slate-600">{OVERDUE_NEXT_STEP[row.settlement]}</span>
            </span>
            {row.settlement === "locked" ? null : (
              <Link
                href={`/admin/billing/settlements?${new URLSearchParams({ vendor: row.vendorId, month: row.monthKey }).toString()}#generate-settlement`}
                className="inline-flex min-h-11 shrink-0 items-center font-semibold text-primary hover:underline"
                aria-label={`帶入產生月結：${row.vendorName} ${row.monthKey}`}
              >
                帶入產生月結
              </Link>
            )}
          </li>
        ))}
      </ul>
      {truncated ? <p className="mt-2 text-sm text-red-700">只列出前 {OVERDUE_COMMISSIONS_SHOWN} 筆，還有更多。</p> : null}
    </Card>
  );
}
