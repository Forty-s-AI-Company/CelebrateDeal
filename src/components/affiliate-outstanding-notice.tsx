import Link from "next/link";
import { formatCurrency } from "@/lib/format";

/** A21-04: what a merchant still owes a partner who is switched off. */
export function AffiliateOutstandingNotice({ isActive, outstandingCents }: { isActive: boolean; outstandingCents: number }) {
  if (isActive || outstandingCents <= 0) return null;
  return (
    <div role="note" className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
      <p className="font-semibold">已停用，這位夥伴還有 {formatCurrency(outstandingCents)} 佣金未付。</p>
      <Link href="/affiliates/commissions" className="mt-2 inline-flex min-h-11 items-center font-semibold underline">查看待出款佣金</Link>
    </div>
  );
}
