import Link from "next/link";
import { Card } from "@/components/ui";
import { formatCurrency } from "@/lib/format";
import { OPEN_INVOICE_DIFFERENCES_SHOWN, type OpenInvoiceDifference } from "@/lib/invoice-amount-differences";

/** A21-01, platform finance: issued invoices the daily job left alone although the month now adds up to something else. */
export function OpenInvoiceDifferences({ rows, truncated }: { rows: OpenInvoiceDifference[]; truncated: boolean }) {
  if (rows.length === 0) return null;
  return (
    <Card className="mb-6 border-orange-200 bg-orange-50">
      <h2 className="text-lg font-semibold text-slate-950">帳單金額和最新計算不同</h2>
      <p className="mt-1 text-sm text-slate-700">
        這些帳單開出去之後，月份的費用又有變動。每日排程不會改已經開出去的帳單。確認要改用最新金額時，按「帶入產生月結」再按「產生月結」；商家正在付款時帳單不會變，最新計算是 0 元時帳單會作廢。
      </p>
      <ul className="mt-3 grid gap-2">
        {rows.map((row) => (
          <li key={row.invoiceId} className="flex flex-col gap-2 rounded-md bg-white px-3 py-2 text-sm text-slate-800 sm:flex-row sm:items-center sm:justify-between">
            <span className="min-w-0 break-words">
              <span className="font-semibold">{row.vendorName} · {row.monthKey}</span>
              <span className="block break-all font-mono text-xs text-slate-600">{row.invoiceNumber}</span>
              <span className="block">帳單金額：{formatCurrency(row.invoiceTotalCents)}</span>
              <span className="block">最新計算：{formatCurrency(row.calculatedTotalCents)}</span>
            </span>
            {row.settlementLocked ? (
              <span className="shrink-0 text-slate-600">月結已鎖定，不能重新產生；帳單維持原金額。</span>
            ) : !row.canRegenerate ? (
              <span className="shrink-0 text-slate-600">重新產生不會改這張帳單：月份還沒結束，或商家沒有開放帳單模組。帳單維持原金額。</span>
            ) : (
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
      {truncated ? <p className="mt-2 text-sm text-red-700">只列出前 {OPEN_INVOICE_DIFFERENCES_SHOWN} 筆，還有更多。</p> : null}
    </Card>
  );
}
