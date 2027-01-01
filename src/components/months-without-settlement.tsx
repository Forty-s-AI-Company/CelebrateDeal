import Link from "next/link";
import { Card } from "@/components/ui";
import { formatCurrency } from "@/lib/format";
import { UNSETTLED_MONTHS_SHOWN, UNSETTLED_ROWS_SHOWN, type UnsettledMonth } from "@/lib/settlement-money";

function unsettledMoney(row: UnsettledMonth) {
  return [
    ...(row.paymentCount > 0 ? [{ label: "有收款", detail: `${row.paymentCount} 筆付款，付款金額合計 ${formatCurrency(row.grossAmountCents)}（未扣手續費與退款）` }] : []),
    ...(row.refundCount > 0 ? [{ label: "要扣回的退款", detail: `${row.refundCount} 筆，退款金額合計 ${formatCurrency(row.refundAmountCents)}（未扣退回的手續費）` }] : []),
    ...(row.carriedInCents === 0 ? [] : [{ label: "要扣回的結轉", detail: `前期負餘額 ${formatCurrency(Math.abs(row.carriedInCents))}` }]),
    ...(row.courseShareReturnedCents > 0 ? [{ label: "要還給商家的學生分潤", detail: formatCurrency(row.courseShareReturnedCents) }] : []),
  ];
}

/** A20-11 round 2, platform finance: money of an ended month that is in no settlement yet, so nobody would pay it out or deduct it. */
export function MonthsWithoutSettlement({ rows, truncated }: { rows: UnsettledMonth[]; truncated: boolean }) {
  if (rows.length === 0) return null;
  return (
    <Card className="mb-6 border-orange-200 bg-orange-50">
      <h2 className="text-lg font-semibold text-slate-950">有款項但還沒有月結</h2>
      <p className="mt-1 text-sm text-slate-700">
        這些商家在最近 {UNSETTLED_MONTHS_SHOWN} 個已結束的月份有款項，但那個月還沒有產生月結：收款還不會撥給商家，要扣回的退款與結轉也還沒有扣，若先鎖定之後的月份就會多撥款。按「帶入產生月結」後，在下方表單確認商家與月份，再按「產生月結」。月份以 UTC 計算。
      </p>
      <ul className="mt-3 grid gap-2">
        {rows.map((row) => (
          <li key={`${row.vendorId}:${row.monthKey}`} className="flex flex-col gap-2 rounded-md bg-white px-3 py-2 text-sm text-slate-800 sm:flex-row sm:items-center sm:justify-between">
            <span className="min-w-0 break-words">
              <span className="font-semibold">{row.vendorName} · {row.monthKey}</span>
              {unsettledMoney(row).map(({ label, detail }) => <span key={label} className="block">{label}：{detail}</span>)}
            </span>
            <Link
              href={`/admin/billing/settlements?${new URLSearchParams({ vendor: row.vendorId, month: row.monthKey }).toString()}#generate-settlement`}
              className="inline-flex min-h-11 shrink-0 items-center font-semibold text-primary hover:underline"
              aria-label={`帶入產生月結：${row.vendorName} ${row.monthKey}`}
            >
              帶入產生月結
            </Link>
          </li>
        ))}
      </ul>
      {truncated ? <p className="mt-2 text-sm text-red-700">只列出前 {UNSETTLED_ROWS_SHOWN} 筆，還有更多；產生這些月結後會列出其餘的。</p> : null}
    </Card>
  );
}
