import Link from "next/link";

import { Badge, Card, EmptyState, PageHeader } from "@/components/ui";
import { requireVendorFinance } from "@/lib/auth";
import { coursePayoutPayerLabel, coursePayoutRoleLabel } from "@/lib/course-payout-labels";
import { statusLabel } from "@/lib/status-labels";
import { getDb } from "@/lib/db";
import { formatCurrency, formatDate } from "@/lib/format";

import { SettlementsLink } from "./settlements-link";

function statusTone(status: string) {
  if (status === "paid") return "green" as const;
  if (status === "void") return "orange" as const;
  return "blue" as const;
}

export default async function MerchantCoursePayoutsPage() {
  const { vendor } = await requireVendorFinance("/billing/course-payouts");
  const db = getDb();
  const [payouts, platformPending, merchantPaid] = await Promise.all([
    db.coursePayout.findMany({
      where: { vendorId: vendor.id },
      orderBy: [{ monthKey: "desc" }, { createdAt: "desc" }],
      take: 100,
      include: {
        recipient: {
          include: { vendorMember: { include: { user: { select: { name: true } } } } },
        },
      },
    }),
    // Review MINOR-4: totals of every row, not of the rows listed.
    db.coursePayout.aggregate({ where: { vendorId: vendor.id, recipientRole: "promoter", payer: "platform", status: "pending" }, _sum: { finalAmountCents: true } }),
    db.coursePayout.aggregate({ where: { vendorId: vendor.id, recipientRole: "promoter", payer: "merchant" }, _sum: { finalAmountCents: true } }),
  ]);
  // A23 review MINOR-1: only a month the platform collected has a payout that takes fees and students' shares.
  // The lock fixes the month's mode on its settlement (`coursePromoterPayer`); merchant-collected months have no payout.
  const teacherMonths = [...new Set(payouts.filter((payout) => payout.payer === "settlement").map((payout) => payout.monthKey))];
  const platformCollected = teacherMonths.length === 0 ? [] : await db.settlement.findMany({
    where: { vendorId: vendor.id, monthKey: { in: teacherMonths }, coursePromoterPayer: "platform" },
    select: { monthKey: true },
  });
  const platformMonths = new Set(platformCollected.map((settlement) => settlement.monthKey));

  return (
    <>
      <PageHeader
        title="課程分潤"
        description="每月鎖定月結後的講師與學生分潤。"
      />
      <div className="mb-6 grid gap-4 md:grid-cols-3">
        <Card><p className="text-sm font-medium text-slate-500">最近月結</p><p className="mt-2 text-3xl font-bold text-slate-950">{payouts.length}</p><p className="mt-1 text-xs text-slate-500">最多顯示最近 100 筆</p></Card>
        <Card><p className="text-sm font-medium text-slate-500">學生分潤，平台待付</p><p className="mt-2 text-3xl font-bold text-slate-950">{formatCurrency(platformPending._sum.finalAmountCents ?? 0)}</p></Card>
        <Card className="bg-gradient-to-br from-white to-orange-50"><p className="text-sm font-medium text-slate-500">學生分潤累計，由商家付款</p><p className="mt-2 text-3xl font-bold text-orange-700">{formatCurrency(merchantPaid._sum.finalAmountCents ?? 0)}</p></Card>
      </div>

      {payouts.length === 0 ? (
        <EmptyState title="尚無課程分潤月結" description="含有課程分潤的課程交易完成月結後，商家財務可在這裡檢視對帳資料。" />
      ) : (
        <>
          {platformCollected.length > 0 ? (
            <p className="mb-4 text-sm text-slate-600">
              平台代收款的月份，講師分潤還沒扣金流手續費；商家實際收到的撥款是銷售額扣掉金流手續費和學生分潤，請看
              <SettlementsLink vendor={vendor}>月結</SettlementsLink>。
            </p>
          ) : null}
          <Card className="overflow-hidden p-0">
            {/* Below lg every row is a card; from lg the table has no minimum width, so the ledger link never needs sideways scrolling. */}
            <table className="block w-full text-sm lg:table">
              <thead className="hidden bg-slate-50 text-left text-xs text-slate-500 lg:table-header-group">
                <tr>
                  <th className="px-4 py-3">月份</th>
                  <th className="px-4 py-3">收款人</th>
                  <th className="hidden px-4 py-3 xl:table-cell">銷售總額</th>
                  <th className="px-4 py-3">分潤金額</th>
                  <th className="px-4 py-3">狀態</th>
                  <th className="px-4 py-3">明細</th>
                </tr>
              </thead>
              <tbody className="block divide-y divide-border lg:table-row-group">
                {payouts.map((payout) => (
                  <tr key={payout.id} className="relative grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 px-5 py-4 hover:bg-slate-50/70 lg:static lg:table-row lg:p-0 lg:align-top">
                    {/* Cells stay in column order for the table; `order-*` only arranges the phone card. */}
                    <td className="order-3 lg:whitespace-nowrap lg:px-4 lg:py-4">
                      <MobileLabel>月份</MobileLabel>
                      <span className="font-semibold text-slate-950">{payout.monthKey}</span>
                      <p className="mt-0.5 hidden text-xs text-slate-500 lg:block">{formatDate(payout.createdAt)} 鎖定</p>
                    </td>
                    <td className="order-1 min-w-0 lg:px-4 lg:py-4">
                      <p className="font-semibold text-slate-950 [overflow-wrap:anywhere]">{payout.recipient.vendorMember.user.name}</p>
                      <p className="mt-0.5 text-xs text-slate-500">{coursePayoutRoleLabel(payout.recipientRole)}</p>
                    </td>
                    <td className="order-5 col-span-2 tabular-nums lg:hidden lg:px-4 lg:py-4 xl:table-cell">
                      <MobileLabel>銷售總額</MobileLabel>
                      {payout.grossSalesAmountCents == null ? "未知" : formatCurrency(payout.grossSalesAmountCents)}
                    </td>
                    <td className="order-2 whitespace-nowrap text-right font-bold tabular-nums text-slate-950 lg:px-4 lg:py-4 lg:text-left"><ScreenReaderLabel>分潤金額</ScreenReaderLabel>{formatCurrency(payout.finalAmountCents)}</td>
                    <td className="order-4 min-w-0 text-right lg:px-4 lg:py-4 lg:text-left">
                      <ScreenReaderLabel>狀態</ScreenReaderLabel>
                      {payout.payer === "platform" ? (
                        <>
                          <Badge tone={statusTone(payout.status)}>{statusLabel("finance", payout.status)}</Badge>
                          <p className="mt-1 text-xs text-slate-500">{coursePayoutPayerLabel(payout.payer, platformMonths.has(payout.monthKey))}</p>
                        </>
                      ) : (
                        <span className="text-slate-700">{coursePayoutPayerLabel(payout.payer, platformMonths.has(payout.monthKey))}</span>
                      )}
                      {payout.outcomeReference ?? payout.outcomeReason ? <p className="mt-1 text-xs text-slate-600 [overflow-wrap:anywhere]">{payout.outcomeReference ?? payout.outcomeReason}</p> : null}
                    </td>
                    <td className="order-6 col-span-2 lg:whitespace-nowrap lg:px-4 lg:py-4">
                      {/* On a phone the one link covers its whole card, so the tap area is the card and the keyboard still meets one link. */}
                      <Link
                        href={`/billing/course-payouts/${encodeURIComponent(payout.id)}`}
                        className="font-semibold text-primary hover:underline max-lg:after:absolute max-lg:after:inset-0 max-lg:after:content-[''] max-lg:focus-visible:after:outline-2 max-lg:focus-visible:after:-outline-offset-2 max-lg:focus-visible:after:outline-primary"
                      >
                        查看帳目
                        <span className="sr-only">：{payout.monthKey} {payout.recipient.vendorMember.user.name}</span>
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </>
      )}
    </>
  );
}

/** A phone card has no column headers, so a screen reader gets the name of the value; the table has its own header. */
function ScreenReaderLabel({ children }: { children: string }) {
  return <span className="sr-only lg:hidden">{children}：</span>;
}

function MobileLabel({ children }: { children: string }) {
  return <span className="mr-2 text-xs font-normal text-slate-500 lg:hidden">{children}</span>;
}
