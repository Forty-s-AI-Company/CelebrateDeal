import Link from "next/link";
import { formatCurrency } from "@/lib/format";

/** A21-04: what a merchant should settle before (or after) switching a partner off. */
export function AffiliateOutstandingNotice({ isActive, outstandingCents }: { isActive: boolean; outstandingCents: number }) {
  if (outstandingCents <= 0) return null;
  return (
    <div role="note" className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
      <p className="font-semibold">{isActive ? "停用前請先結清：" : "已停用，但仍未結清："}這位夥伴還有 {formatCurrency(outstandingCents)} 佣金未付。</p>
      <p className="mt-1">停用後不能產生新的報酬試算、簽署或匯出；停用前已匯出的試算，仍可標記已付款。{isActive ? "" : "若還沒匯出，請先重新啟用再完成出款。"}</p>
      <Link href="/affiliates/commissions" className="mt-2 inline-flex min-h-11 items-center font-semibold underline">查看待出款佣金</Link>
    </div>
  );
}
