import { Download, ReceiptText } from "lucide-react";
import Link from "next/link";
import { PlanFeePrepaidNote } from "@/components/plan-fee-prepaid-note";
import { Badge, Card, EmptyState, PageHeader } from "@/components/ui";
import { requireVendorFinance } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { formatCurrency, formatDate } from "@/lib/format";
import { invoiceStatusLabel, invoiceStatusTone } from "@/lib/invoice-presentation";
import { requireFeatureOrNotFound } from "@/lib/feature-gates";
import { planFeePrepaidReader } from "@/lib/plan-fee-month";

export default async function BillingInvoicesPage() {
  const { vendor } = await requireVendorFinance("/billing/invoices");
  requireFeatureOrNotFound(vendor, "billing");
  const db = getDb();
  const [invoices, planFeePrepaidFor] = await Promise.all([
    db.invoice.findMany({
      where: { vendorId: vendor.id },
      orderBy: [{ monthKey: "desc" }, { createdAt: "desc" }],
    }),
    planFeePrepaidReader(db, vendor.id),
  ]);

  // A void invoice is not charged, so it is listed but never added up.
  const issuedTotal = invoices.filter((invoice) => invoice.status !== "void").reduce((sum, invoice) => sum + invoice.totalCents, 0);
  const unpaidTotal = invoices
    .filter((invoice) => ["issued", "overdue"].includes(invoice.status))
    .reduce((sum, invoice) => sum + invoice.totalCents, 0);

  return (
    <>
      <PageHeader
        title="帳單"
        description="彙整平台月費、超額用量費、金流服務費、交易服務費與聯盟結算管理費。"
      />

      <div className="mb-6 grid gap-4 md:grid-cols-3">
        <Card className="bg-gradient-to-br from-white to-blue-50">
          <p className="text-sm font-medium text-slate-500">累計帳單金額</p>
          <p className="mt-2 text-3xl font-bold text-slate-950">{formatCurrency(issuedTotal)}</p>
        </Card>
        <Card className="bg-gradient-to-br from-white to-orange-50">
          <p className="text-sm font-medium text-slate-500">未付款 / 待扣款</p>
          <p className="mt-2 text-3xl font-bold text-orange-700">{formatCurrency(unpaidTotal)}</p>
        </Card>
        <Card>
          <p className="text-sm font-medium text-slate-500">對帳匯出</p>
          <Link
            href="/billing/invoices/export"
            prefetch={false}
            className="mt-3 inline-flex h-10 items-center gap-2 rounded-md border border-border px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50"
          >
            <Download size={16} />
            匯出 CSV
          </Link>
        </Card>
      </div>

      {invoices.length === 0 ? (
        <EmptyState title="尚無帳單" description="每月結算後，有應付費用的月份會在這裡列出月費、超額費與服務費明細；沒有應付費用的月份不會開帳單。" />
      ) : (
        <Card className="overflow-hidden p-0">
          <div className="border-b border-border px-5 py-4">
            <h2 className="flex items-center gap-2 text-lg font-semibold text-slate-950">
              <ReceiptText size={18} />
              帳單列表
            </h2>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[920px] text-sm">
              <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
                <tr>
                  <th className="px-5 py-3">帳單</th>
                  <th className="px-5 py-3">月份</th>
                  <th className="px-5 py-3">月費</th>
                  <th className="px-5 py-3">超額</th>
                  <th className="px-5 py-3">金流 / 交易</th>
                  <th className="px-5 py-3">聯盟管理</th>
                  <th className="px-5 py-3">總額</th>
                  <th className="px-5 py-3">狀態</th>
                  <th className="px-5 py-3">繳費期限</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {invoices.map((invoice) => (
                  <tr key={invoice.id} className="hover:bg-slate-50/70">
                    <td className="px-5 py-4 font-mono">
                      <Link href={`/billing/invoices/${invoice.id}`} className="font-semibold text-primary hover:underline">
                        {invoice.invoiceNumber}
                      </Link>
                    </td>
                    <td className="px-5 py-4 font-semibold text-slate-950">{invoice.monthKey}</td>
                    <td className="px-5 py-4">
                      {formatCurrency(invoice.monthlyFeeCents)}
                      {planFeePrepaidFor(invoice) ? <PlanFeePrepaidNote inline /> : null}
                    </td>
                    <td className="px-5 py-4">{formatCurrency(invoice.overflowFeeCents)}</td>
                    <td className="px-5 py-4">{formatCurrency(invoice.paymentServiceFeeCents + invoice.transactionServiceFeeCents)}</td>
                    <td className="px-5 py-4">{formatCurrency(invoice.affiliateManagementFeeCents)}</td>
                    <td className="px-5 py-4 font-bold text-slate-950">{formatCurrency(invoice.totalCents)}</td>
                    <td className="px-5 py-4"><Badge tone={invoiceStatusTone(invoice.status)}>{invoiceStatusLabel(invoice.status)}</Badge></td>
                    <td className="px-5 py-4 text-slate-500">{invoice.dueAt ? formatDate(invoice.dueAt) : "未設定"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </>
  );
}
