import Link from "next/link";

import { Badge, ButtonLink, Card, EmptyState } from "@/components/ui";
import type { CourseEarnings, CourseEarningStatus } from "@/lib/course-earnings";
import { formatDate, formatTwd } from "@/lib/format";

const STATUS: Record<CourseEarningStatus, { label: string; tone: "blue" | "orange" | "gray" | "green" | "red" }> = {
  pending_confirmation: { label: "待確認", tone: "orange" },
  payable: { label: "可匯款", tone: "blue" },
  accumulating: { label: "累積中", tone: "gray" },
  dispute_open: { label: "等待爭議結果", tone: "orange" },
  paid: { label: "已匯款", tone: "green" },
  paid_by_merchant: { label: "由商家付款", tone: "gray" },
  refunded: { label: "已退款", tone: "red" },
  void: { label: "已作廢", tone: "red" },
};

/** Shares can have cents; show them only then, so an amount never rounds up to the payout minimum. */
const money = (cents: number) => formatTwd(cents, { fractionDigits: cents % 100 === 0 ? 0 : 2 });

export function CourseEarningsCard({ href, totals, vendorName }: { href: string; totals: CourseEarnings["totals"]; vendorName?: string }) {
  return (
    <Link href={href} data-course-earnings-card="" className="block min-w-0 rounded-2xl border border-border bg-white p-5 shadow-xs hover:bg-slate-50">
      {vendorName ? <p className="text-sm text-slate-500 [overflow-wrap:anywhere]">{vendorName}</p> : null}
      <p className="font-semibold text-slate-950">
        課程分潤累積 <span className="text-2xl [overflow-wrap:anywhere]">{money(totals.lifetimeCents)}</span>
      </p>
      <p className="mt-1 text-sm text-slate-600">可匯款 {money(totals.payableCents)}・待確認 {money(totals.pendingConfirmationCents)}</p>
    </Link>
  );
}

function Total({ label, cents, hint }: { label: string; cents: number; hint?: string }) {
  return (
    <Card className="min-w-0">
      <p className="text-sm text-slate-500">{label}</p>
      <p className="mt-2 text-xl font-semibold text-slate-950 [overflow-wrap:anywhere]">{money(cents)}</p>
      {hint ? <p className="mt-1 text-sm text-slate-600">{hint}</p> : null}
    </Card>
  );
}

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-slate-500">{label}</dt>
      <dd className="text-slate-950 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

export function CourseEarningsView({ earnings, basePath }: { earnings: CourseEarnings; basePath: string }) {
  const { totals, items, page, pageCount, minimumPayoutCents, accumulation } = earnings;
  const { disputeHeldCents: held } = totals;
  const offsetHint = (cents: number) => `之後的分潤會先扣回 ${money(-cents)}`;
  // The minimum applies to each team on its own, so the hint is built from the server's per-team breakdown,
  // never from the total: what waits, and what teams with a negative balance take back (A23 review MINOR-2/3).
  const minimum = money(minimumPayoutCents);
  const refundNote = accumulation.heldByRefund ? "扣掉退款後" : "";
  const accumulatingHint = [
    accumulation.waitingCents > 0
      ? accumulation.unpaidTeamCount > 1 ? `每個團隊分開累積，${refundNote}各滿 ${minimum} 匯款` : `${refundNote}滿 ${minimum} 匯款`
      : null,
    accumulation.owedBackCents > 0 ? offsetHint(-accumulation.owedBackCents) : null,
  ].filter(Boolean).join("；") || undefined;
  return (
    <>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Total label="總累積" cents={totals.lifetimeCents} />
        <Total label="待確認" cents={totals.pendingConfirmationCents} />
        <Total label="可匯款" cents={totals.payableCents} />
        <Total label="累積中" cents={totals.accumulatingCents} hint={accumulatingHint} />
        {held !== 0 ? <Total label="等待爭議結果" cents={held} hint={held < 0 ? offsetHint(held) : undefined} /> : null}
        <Total label="已匯款" cents={totals.paidCents} />
        {totals.paidByMerchantCents !== 0 ? <Total label="由商家付款" cents={totals.paidByMerchantCents} /> : null}
      </div>

      <div className="mt-6">
        {items.length === 0 ? <EmptyState title="還沒有課程分潤" description="" /> : (
          <ul className="grid gap-3">
            {items.map((item) => (
              <li key={item.allocationId}>
                <Card className="min-w-0">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 [overflow-wrap:anywhere]">
                      <p className="font-semibold text-slate-950">{item.courseName}</p>
                      <p className="mt-0.5 text-sm text-slate-600">團隊：{item.teamName}</p>
                    </div>
                    <Badge tone={STATUS[item.status].tone}>{STATUS[item.status].label}</Badge>
                  </div>
                  <dl className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
                    <Detail label="日期">{formatDate(item.occurredAt)}</Detail>
                    <Detail label="售價">{money(item.priceCents)}</Detail>
                    <Detail label="比例">{item.shareBps / 100}%</Detail>
                    <Detail label="金額">
                      <span className="font-semibold">{money(item.amountCents)}</span>
                      {item.refundedCents > 0 ? <span className="block text-red-700">退款扣回 {money(-item.refundedCents)}</span> : null}
                    </Detail>
                  </dl>
                </Card>
              </li>
            ))}
          </ul>
        )}
      </div>

      {pageCount > 1 ? (
        <nav aria-label="分頁" className="mt-4 flex flex-wrap items-center gap-3 text-sm text-slate-600">
          {page > 1 ? <ButtonLink tone="secondary" href={`${basePath}?page=${page - 1}`}>上一頁</ButtonLink> : null}
          <span>第 {page} / {pageCount} 頁</span>
          {page < pageCount ? <ButtonLink tone="secondary" href={`${basePath}?page=${page + 1}`}>下一頁</ButtonLink> : null}
        </nav>
      ) : null}
    </>
  );
}
