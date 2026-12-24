import { formatCurrency } from "@/lib/format";
import { type LateSettlementPayments } from "@/lib/late-settlement-payments";

/** A20-11: why a settlement contains payments that were made in an earlier month. */
export function LateSettlementPaymentsNote({ groups }: { groups: LateSettlementPayments[] }) {
  if (groups.length === 0) return null;
  return (
    <div className="grid gap-1 rounded-lg border border-blue-100 bg-blue-50 p-4 text-sm text-blue-900" role="note">
      <p className="font-semibold">本期包含先前月份的付款</p>
      <p>
        {groups[0]?.merchantCollected
          ? "這些付款在原付款月份的月結鎖定後才確認入帳，所以併入本期計算營收，每筆只計算一次。這個月份由商家自行收款，款項不經過平台。"
          : "這些付款在原付款月份的月結鎖定後才確認入帳，所以併入本期計算營收、手續費與撥款，每筆只計算一次。"}
      </p>
      <ul className="list-disc space-y-1 pl-5">
        {groups.map((group) => (
          <li key={group.paidMonthKey} className="break-words">
            {group.paidMonthKey} 付款 {group.paymentCount} 筆，付款金額合計 {formatCurrency(group.grossAmountCents)}
            {group.orderNumbers.length > 0
              ? `；訂單編號：${group.orderNumbers.join("、")}${group.paymentCount > group.orderNumbers.length ? " 等" : ""}`
              : ""}
          </li>
        ))}
      </ul>
    </div>
  );
}
