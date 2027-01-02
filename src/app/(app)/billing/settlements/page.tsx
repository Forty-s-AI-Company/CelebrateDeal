import { LockKeyhole, WalletCards } from "lucide-react";
import Link from "next/link";
import { LateSettlementPaymentsNote } from "@/components/late-settlement-payments-note";
import { PlanFeePrepaidNote } from "@/components/plan-fee-prepaid-note";
import { Badge, Card, EmptyState, PageHeader } from "@/components/ui";
import { requireVendorFinance } from "@/lib/auth";
import { statusLabel } from "@/lib/status-labels";
import { getDb } from "@/lib/db";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { readLateSettlementPayments } from "@/lib/late-settlement-payments";
import { ledgerRowToNumbers } from "@/lib/ledger-cents";
import { requireFeatureOrNotFound } from "@/lib/feature-gates";
import { planFeePrepaidReader } from "@/lib/plan-fee-month";
import { readMerchantCollectedMonths, settlementBreakdown, type SettlementRow } from "@/lib/settlement-breakdown";

function statusTone(status: string) {
  if (status === "paid" || status === "locked") return "green" as const;
  if (status === "reviewing") return "orange" as const;
  if (status === "draft") return "gray" as const;
  return "blue" as const;
}

export default async function BillingSettlementsPage() {
  const { vendor } = await requireVendorFinance("/billing/settlements");
  requireFeatureOrNotFound(vendor, "billing");
  const db = getDb();
  const [settlementRows, merchantCollectedMonths, latePaymentsOf, planFeePrepaidFor] = await Promise.all([
    db.settlement.findMany({
      where: { vendorId: vendor.id },
      orderBy: [{ monthKey: "desc" }],
      include: { payoutBatch: true },
    }),
    readMerchantCollectedMonths(db, vendor.id),
    readLateSettlementPayments(db, { vendorId: vendor.id }),
    planFeePrepaidReader(db, vendor.id),
  ]);

  // F-068: Settlement amounts are BigInt; this page formats and adds exact numbers.
  const settlements = settlementRows.map((settlement) => {
    const amounts = ledgerRowToNumbers(settlement);
    const merchantCollected = merchantCollectedMonths.has(amounts.monthKey);
    return { ...amounts, merchantCollected, ...settlementBreakdown(amounts, !merchantCollected) };
  });
  const current = settlements[0];

  return (
    <>
      <PageHeader
        title="月結"
        description="平台金流與自帶金流共用同一套結算報表，金流手續費與應撥款金額分開追溯。"
      />

      {current ? (
        <div className="mb-6 grid gap-4 lg:grid-cols-4">
          <Card className="bg-gradient-to-br from-white to-blue-50">
            <p className="text-sm font-medium text-slate-500">本期成交額</p>
            <p className="mt-2 text-3xl font-bold text-slate-950">{formatCurrency(current.grossRevenueCents)}</p>
            <p className="mt-1 text-xs text-slate-500">已扣掉退款</p>
          </Card>
          <Card>
            <p className="text-sm font-medium text-slate-500">平台費用</p>
            <p className="mt-2 text-3xl font-bold text-slate-950">{formatCurrency(current.invoicedTotalCents)}</p>
            <p className="mt-1 text-xs text-slate-500">另開帳單，不從撥款扣</p>
          </Card>
          <Card>
            <p className="text-sm font-medium text-slate-500">金流手續費</p>
            <p className="mt-2 text-3xl font-bold text-slate-950">{formatCurrency(current.paymentGatewayFeeCents)}</p>
          </Card>
          <Card className="bg-gradient-to-br from-white to-orange-50">
            <p className="text-sm font-medium text-slate-500">預計撥款</p>
            <p className="mt-2 text-3xl font-bold text-orange-700">{formatCurrency(current.finalPayoutAmountCents)}</p>
          </Card>
        </div>
      ) : null}

      {settlements.length === 0 ? (
        <EmptyState title="尚無月結資料" description="月結批次建立後，這裡會列出每月應收費用、代收成交額與可撥款金額。" />
      ) : (
        <div className="grid gap-4">
          {settlements.map((settlement) => (
            <Card key={settlement.id} id={`settlement-${settlement.monthKey}`} className="grid scroll-mt-24 gap-4">
              <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-lg font-semibold text-slate-950">{settlement.monthKey} 月結</h2>
                    <Badge tone={statusTone(settlement.status)}>{statusLabel("finance", settlement.status)}</Badge>
                    {settlement.lockedAt ? <Badge tone="green"><LockKeyhole size={12} /> 已鎖單</Badge> : null}
                  </div>
                  <p className="mt-1 text-sm text-slate-500">
                    批次：{settlement.batchNumber ?? "尚未入批次"} · 出款日：{settlement.payoutDate ? formatDateTime(settlement.payoutDate) : "未排程"}
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-xs text-slate-500">實際撥款金額</p>
                  <p className="text-2xl font-bold text-slate-950">{formatCurrency(settlement.finalPayoutAmountCents)}</p>
                </div>
              </div>

              <div className="grid items-start gap-4 lg:grid-cols-2">
                <section className="rounded-lg bg-slate-50 p-4" data-testid="settlement-payout-group">
                  <h3 className="font-semibold text-slate-950">從撥款計算</h3>
                  {settlement.merchantCollected ? (
                    <p className="mt-1 text-sm text-slate-600">
                      這個月份由你自行收款，款項不經過平台。成交額 {formatCurrency(settlement.grossRevenueCents + settlement.refundAmountCents)}、退款金額 {formatCurrency(settlement.refundAmountCents)} 僅供參考，不列入撥款。
                    </p>
                  ) : (
                    <p className="mt-1 text-sm text-slate-600">下列項目相加就是撥款金額，負數代表扣掉。</p>
                  )}
                  <Rows rows={settlement.payoutRows} total={{ label: "撥款金額", cents: settlement.finalPayoutAmountCents }} />
                  {settlement.carriedOutCents < 0 ? (
                    <p className="mt-3 text-sm text-orange-900" role="note">
                      本期扣完後是負數，待扣款 {formatCurrency(-settlement.carriedOutCents)} 結轉至下一期扣抵，本期不撥款。
                    </p>
                  ) : null}
                  {settlement.unappliedAdjustment ? (
                    <p className="mt-3 text-sm text-slate-700" role="note">
                      原本的調整是 {formatCurrency(settlement.unappliedAdjustment.adjustmentAmountCents)}，超過本期可扣的金額，實際只計入 {formatCurrency(settlement.unappliedAdjustment.appliedAdjustmentCents)}。
                    </p>
                  ) : null}
                </section>
                <section className="rounded-lg border border-border p-4" data-testid="settlement-invoiced-group">
                  <h3 className="font-semibold text-slate-950">另開帳單</h3>
                  <p className="mt-1 text-sm text-slate-600">
                    這些費用不從撥款扣除，應付金額以<Link href="/billing/invoices" className="font-semibold text-primary underline">帳單</Link>為準。
                  </p>
                  <Rows rows={settlement.invoicedRows} total={{ label: "合計", cents: settlement.invoicedTotalCents }} />
                </section>
              </div>

              {planFeePrepaidFor(settlement) ? <PlanFeePrepaidNote /> : null}
              <LateSettlementPaymentsNote groups={latePaymentsOf(settlement)} />

              {settlement.payoutBatch ? (
                <div className="rounded-lg border border-blue-100 bg-blue-50 px-4 py-3 text-sm text-blue-800">
                  <WalletCards className="mr-2 inline" size={16} />
                  已連結出款批次 {settlement.payoutBatch.batchNumber}，狀態 {statusLabel("finance", settlement.payoutBatch.status)}。
                </div>
              ) : null}
            </Card>
          ))}
        </div>
      )}
    </>
  );
}

function Rows({ rows, total }: { rows: SettlementRow[]; total: SettlementRow }) {
  return (
    <dl className="mt-3 text-sm">
      {rows.map((row) => (
        <div key={row.label} className="flex items-baseline justify-between gap-4 py-1">
          <dt className="text-slate-600">{row.label}</dt>
          <dd className="whitespace-nowrap font-semibold tabular-nums text-slate-950">{formatCurrency(row.cents)}</dd>
        </div>
      ))}
      <div className="mt-1 flex items-baseline justify-between gap-4 border-t border-border pt-2 text-base font-bold text-slate-950">
        <dt>{total.label}</dt>
        <dd className="whitespace-nowrap tabular-nums">{formatCurrency(total.cents)}</dd>
      </div>
    </dl>
  );
}
