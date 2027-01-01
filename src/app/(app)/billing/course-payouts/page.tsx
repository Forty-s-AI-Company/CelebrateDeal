import Link from "next/link";

import { Badge, Card, EmptyState, PageHeader } from "@/components/ui";
import { requireVendorFinance } from "@/lib/auth";
import { coursePayoutPayerLabel, coursePayoutRoleLabel } from "@/lib/course-payout-labels";
import { statusLabel } from "@/lib/status-labels";
import { getDb } from "@/lib/db";
import { formatCurrency, formatDateTime } from "@/lib/format";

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
        <Card className="overflow-x-auto p-0">
          <table className="w-full min-w-[1120px] text-sm">
            <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
              <tr><th className="px-5 py-3">月份</th><th className="px-5 py-3">收款人</th><th className="px-5 py-3">身分</th><th className="px-5 py-3">銷售總額</th><th className="px-5 py-3">參考淨額</th><th className="px-5 py-3">分潤金額</th><th className="px-5 py-3">付款方式</th><th className="px-5 py-3">狀態</th><th className="px-5 py-3">出款結果</th><th className="px-5 py-3">明細</th></tr>
            </thead>
            <tbody className="divide-y divide-border">
              {payouts.map((payout) => (
                <tr key={payout.id} className="align-top hover:bg-slate-50/70">
                  <td className="px-5 py-4"><p className="font-semibold text-slate-950">{payout.monthKey}</p><p className="mt-1 text-xs text-slate-500">{formatDateTime(payout.createdAt)}</p></td>
                  <td className="px-5 py-4 font-semibold text-slate-950">{payout.recipient.vendorMember.user.name}</td>
                  <td className="px-5 py-4">{coursePayoutRoleLabel(payout.recipientRole)}</td>
                  <td className="px-5 py-4">{payout.grossSalesAmountCents == null ? "未知" : formatCurrency(payout.grossSalesAmountCents)}</td>
                  <td className="px-5 py-4">{payout.netReferenceAmountCents == null ? "未知" : formatCurrency(payout.netReferenceAmountCents)}</td>
                  <td className="px-5 py-4 font-bold text-slate-950">{formatCurrency(payout.finalAmountCents)}</td>
                  <td className="px-5 py-4">{coursePayoutPayerLabel(payout.payer)}</td>
                  <td className="px-5 py-4">{payout.payer === "platform" ? <Badge tone={statusTone(payout.status)}>{statusLabel("finance", payout.status)}</Badge> : "-"}</td>
                  <td className="px-5 py-4 text-slate-600">{payout.outcomeReference ?? payout.outcomeReason ?? "-"}</td>
                  <td className="px-5 py-4"><Link href={`/billing/course-payouts/${encodeURIComponent(payout.id)}`} className="font-semibold text-primary hover:underline">查看帳目</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </>
  );
}
