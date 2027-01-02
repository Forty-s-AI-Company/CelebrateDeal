import Link from "next/link";
import { notFound } from "next/navigation";

import { Badge, Card, EmptyState, PageHeader } from "@/components/ui";
import { requireVendorFinance } from "@/lib/auth";
import { statusLabel } from "@/lib/status-labels";
import { monthRange } from "@/lib/billing";
import { coursePayoutPayerLabel, coursePayoutRoleLabel } from "@/lib/course-payout-labels";
import { courseLedgerMonthWhere, readCourseSharesOfMonth } from "@/lib/course-share-month";
import { getDb } from "@/lib/db";
import { formatCurrency, formatDateTime } from "@/lib/format";

import { SettlementsLink } from "../settlements-link";

function statusTone(status: string) {
  if (status === "paid") return "green" as const;
  if (status === "void") return "orange" as const;
  return "blue" as const;
}

const LEDGER_ENTRY_LABELS: Record<string, string> = {
  opening_balance: "期初餘額",
  accrual: "分潤入帳",
  refund: "退款扣回",
  reversal: "作廢沖回",
  dispute_opened: "拒付處理中",
  dispute_released: "拒付解除",
  dispute_lost: "拒付敗訴扣回",
};

function validMonthRange(monthKey: string) {
  if (!/^20\d{2}-(?:0[1-9]|1[0-2])$/u.test(monthKey)) return null;
  return monthRange(monthKey);
}

export default async function MerchantCoursePayoutDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { vendor } = await requireVendorFinance(`/billing/course-payouts/${encodeURIComponent(id)}`);
  const db = getDb();
  const payout = await db.coursePayout.findFirst({
    where: { id, vendorId: vendor.id },
    include: {
      recipient: {
        include: { vendorMember: { include: { user: { select: { name: true } } } } },
      },
    },
  });
  if (!payout) notFound();

  const period = validMonthRange(payout.monthKey);
  const recipientScope = {
    vendorId: vendor.id,
    recipientMembershipId: payout.recipientMembershipId,
    ...(payout.recipientRole === null ? {} : { recipientRole: payout.recipientRole }),
  };
  const monthEntries = period ? courseLedgerMonthWhere(payout.monthKey, period) : null;
  const allocationCandidates = monthEntries ? await db.courseCommissionAllocation.findMany({
    where: { ...recipientScope, ledgerEntries: { some: monthEntries } },
    orderBy: { createdAt: "desc" },
    take: 251,
    include: {
      product: { select: { name: true } },
      paymentTransaction: { select: { orderNumber: true, occurredAt: true } },
    },
  }) : [];
  const allocationTruncated = allocationCandidates.length > 250;
  const allocations = allocationCandidates.slice(0, 250);
  const allocationIds = allocations.map((allocation) => allocation.id);
  const [shares, balanceRows, ledgerRows] = monthEntries ? await Promise.all([
    readCourseSharesOfMonth(db, { vendorId: vendor.id, monthKey: payout.monthKey, recipientMembershipId: payout.recipientMembershipId }),
    db.courseCommissionLedgerEntry.groupBy({
      by: ["courseCommissionAllocationId"],
      where: { vendorId: vendor.id, courseCommissionAllocationId: { in: allocationIds }, ...monthEntries },
      _sum: { amountCents: true },
    }),
    db.courseCommissionLedgerEntry.findMany({
      where: { vendorId: vendor.id, courseCommissionAllocationId: { in: allocationIds }, ...monthEntries },
      orderBy: [{ occurredAt: "asc" }, { id: "asc" }],
      take: 501,
    }),
  ]) : [[], [], []];
  const balancesByAllocation = new Map(balanceRows.map((row) => [row.courseCommissionAllocationId, row._sum.amountCents ?? 0]));
  const ledgerTruncated = ledgerRows.length > 500;
  const entriesByAllocation = new Map<string, typeof ledgerRows>();
  for (const entry of ledgerRows.slice(0, 500)) {
    const entries = entriesByAllocation.get(entry.courseCommissionAllocationId) ?? [];
    entries.push(entry);
    entriesByAllocation.set(entry.courseCommissionAllocationId, entries);
  }
  // A row from before A22-06 names no role or payer and covers all of the recipient's shares.
  const ledgerBalance = shares
    .filter((share) => payout.payer === null || (share.recipientRole === payout.recipientRole && share.payer === payout.payer))
    .reduce((sum, share) => sum + share.amountCents, 0);
  const reconciled = period !== null && ledgerBalance === payout.commissionAmountCents;
  // A23 review MINOR-1: whether the platform collected this month, as its lock recorded it. A month the merchant
  // collected itself has no payout to take fees and students' shares from. NULL (older rows) explains nothing.
  const monthMode = payout.payer === "settlement"
    ? (await db.settlement.findFirst({ where: { vendorId: vendor.id, monthKey: payout.monthKey }, select: { coursePromoterPayer: true } }))?.coursePromoterPayer ?? null
    : null;

  return (
    <>
      <PageHeader title={`課程分潤 ${payout.monthKey}`} description="這個月份的分潤、退款與拒付明細。" />
      <div className="mb-4"><Link href="/billing/course-payouts" className="text-sm font-semibold text-primary hover:underline">← 返回課程分潤</Link></div>
      <div className="mb-6 grid gap-4 md:grid-cols-4">
        <Card><p className="text-sm text-slate-500">收款人</p><p className="mt-2 break-words font-semibold text-slate-950">{payout.recipient.vendorMember.user.name}</p><p className="mt-1 text-sm text-slate-600">{coursePayoutRoleLabel(payout.recipientRole)}</p></Card>
        <Card><p className="text-sm text-slate-500">銷售總額</p><p className="mt-2 text-xl font-bold text-slate-950">{payout.grossSalesAmountCents == null ? "未知" : formatCurrency(payout.grossSalesAmountCents)}</p></Card>
        <Card><p className="text-sm text-slate-500">參考淨額</p><p className="mt-2 text-xl font-bold text-slate-950">{payout.netReferenceAmountCents == null ? "未知" : formatCurrency(payout.netReferenceAmountCents)}</p><p className="mt-1 text-xs text-slate-500">銷售總額扣掉金流手續費和退款，只供參考</p></Card>
        <Card><p className="text-sm text-slate-500">分潤金額</p><p className="mt-2 text-xl font-bold text-slate-950">{formatCurrency(payout.finalAmountCents)}</p><p className="mt-1 text-xs text-slate-500">分潤 {formatCurrency(payout.commissionAmountCents)} · 調整 {formatCurrency(payout.adjustmentAmountCents)}</p></Card>
      </div>
      <Card className="mb-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-semibold text-slate-950">{coursePayoutPayerLabel(payout.payer, monthMode === "platform")}</h2>
            <p className="mt-1 break-words text-sm text-slate-600">{payout.outcomeReference ?? payout.outcomeReason ?? ""}{payout.paidAt ? ` · ${formatDateTime(payout.paidAt)}` : ""}</p>
            {monthMode === "platform" ? (
              <p className="mt-1 text-sm text-slate-600">
                這是講師分到的金額，還沒扣金流手續費。商家實際收到的撥款是整月銷售額扣掉金流手續費和學生分潤，請看
                <SettlementsLink vendor={vendor} href={`/billing/settlements#settlement-${encodeURIComponent(payout.monthKey)}`}>{`${payout.monthKey} 月結`}</SettlementsLink>。
              </p>
            ) : monthMode === "merchant" ? (
              <p className="mt-1 text-sm text-slate-600">這個月由商家自己收款，平台沒有撥款，也不會從撥款扣學生分潤。</p>
            ) : null}
          </div>
          {payout.payer === "platform" ? <Badge tone={statusTone(payout.status)}>{statusLabel("finance", payout.status)}</Badge> : null}
        </div>
      </Card>
      {!period ? <p role="alert" className="mb-6 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">此出款的月份格式無效，已停止帳目查詢並保留摘要供財務追查。</p> : (
        <p role={reconciled ? "status" : "alert"} className={`mb-6 rounded-md border px-3 py-2 text-sm ${reconciled ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-red-200 bg-red-50 text-red-700"}`}>
          帳目餘額 {formatCurrency(ledgerBalance)}，出款分潤 {formatCurrency(payout.commissionAmountCents)}。{reconciled ? "金額一致。" : "金額不一致，請交由平台財務核對後再處理出款。"}
        </p>
      )}
      {ledgerTruncated ? <p role="status" className="mb-6 rounded-md border border-orange-200 bg-orange-50 px-3 py-2 text-sm text-orange-800">帳目明細超過 500 筆；金額仍以全部明細核對，此頁只顯示前 500 筆。</p> : null}
      {allocationTruncated ? <p role="status" className="mb-6 rounded-md border border-orange-200 bg-orange-50 px-3 py-2 text-sm text-orange-800">銷售超過 250 筆；金額仍以全部明細核對，此頁只顯示最近 250 筆。</p> : null}

      {allocations.length === 0 ? <EmptyState title="此月份沒有分配帳目" description="目前沒有符合收款人、商家與交易月份的課程分潤資料。" /> : (
        <div className="grid gap-4">
          {allocations.map((allocation) => {
            const balance = balancesByAllocation.get(allocation.id) ?? 0;
            const entries = entriesByAllocation.get(allocation.id) ?? [];
            return (
              <Card key={allocation.id}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div><h2 className="font-semibold text-slate-950">{allocation.product.name}</h2><p className="mt-1 text-sm text-slate-600">訂單 {allocation.paymentTransaction.orderNumber} · {coursePayoutRoleLabel(allocation.recipientRole)} · {allocation.shareBps / 100}% · {formatDateTime(allocation.paymentTransaction.occurredAt)}</p></div>
                  <p className="font-bold text-slate-950">本月 {formatCurrency(balance, allocation.currency)}</p>
                </div>
                <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-3"><div><dt className="text-slate-500">分潤基礎金額</dt><dd className="font-semibold">{formatCurrency(allocation.grossAmountCents, allocation.currency)}</dd></div><div><dt className="text-slate-500">分配金額</dt><dd className="font-semibold">{formatCurrency(allocation.amountCents, allocation.currency)}</dd></div><div><dt className="text-slate-500">政策版本</dt><dd className="font-semibold">v{allocation.policyVersion}</dd></div></dl>
                <div className="mt-4 overflow-x-auto">
                  <table className="w-full min-w-[840px] text-sm"><thead className="bg-slate-50 text-left text-xs uppercase text-slate-500"><tr><th className="px-3 py-2">時間</th><th className="px-3 py-2">事件</th><th className="px-3 py-2">金額</th><th className="px-3 py-2">付款服務</th><th className="px-3 py-2">事件編號</th><th className="px-3 py-2">拒付案件</th></tr></thead><tbody className="divide-y divide-border">{entries.map((entry) => <tr key={entry.id}><td className="px-3 py-2">{formatDateTime(entry.occurredAt)}</td><td className="px-3 py-2"><Badge tone={entry.amountCents < 0 ? "orange" : "blue"}>{LEDGER_ENTRY_LABELS[entry.entryType] ?? entry.entryType}</Badge></td><td className="px-3 py-2 font-semibold">{formatCurrency(entry.amountCents, allocation.currency)}</td><td className="px-3 py-2">{entry.providerName}</td><td className="break-all px-3 py-2 text-slate-600">{entry.eventIdentity}</td><td className="break-all px-3 py-2 text-slate-600">{entry.disputeCaseId ?? "-"}</td></tr>)}</tbody></table>
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </>
  );
}
