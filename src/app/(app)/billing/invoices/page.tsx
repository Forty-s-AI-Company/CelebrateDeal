import { Download, ReceiptText } from "lucide-react";
import Link from "next/link";
import { PlanFeePrepaidNote } from "@/components/plan-fee-prepaid-note";
import { Badge, Card, EmptyState, PageHeader } from "@/components/ui";
import { requireVendorFinance } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { formatCurrency, formatDate } from "@/lib/format";
import { invoiceStatusLabel, invoiceStatusTone, OVERDUE_INVOICE_HINT } from "@/lib/invoice-presentation";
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

  // Fees the platform no longer charges (A22-01) only get a column for older invoices that have them.
  const showServiceFees = invoices.some((invoice) => serviceFeeCents(invoice) !== 0);
  const showAffiliateFee = invoices.some((invoice) => invoice.affiliateManagementFeeCents !== 0);

  return (
    <>
      <PageHeader
        title="帳單"
        description="彙整平台月費與超額用量費。"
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
        <EmptyState title="尚無帳單" description="每月結算後，有應付費用的月份會在這裡列出月費與超額費明細；沒有應付費用的月份不會開帳單。" />
      ) : (
        <Card className="overflow-hidden p-0">
          <div className="border-b border-border px-5 py-4">
            <h2 className="flex items-center gap-2 text-lg font-semibold text-slate-950">
              <ReceiptText size={18} />
              帳單列表
            </h2>
          </div>
          <div className="overflow-x-auto">
            {/* Below md every row is a card, so status and deadline need no sideways scrolling. */}
            <table className="block w-full text-sm md:table md:min-w-[860px]">
              <thead className="hidden bg-slate-50 text-left text-xs uppercase text-slate-500 md:table-header-group">
                <tr>
                  <th className="px-5 py-3">帳單</th>
                  <th className="px-5 py-3">月份</th>
                  <th className="px-5 py-3">月費</th>
                  <th className="px-5 py-3">超額</th>
                  {showServiceFees ? <th className="px-5 py-3">金流 / 交易</th> : null}
                  {showAffiliateFee ? <th className="px-5 py-3">聯盟管理</th> : null}
                  <th className="px-5 py-3">總額</th>
                  <th className="px-5 py-3">狀態</th>
                  <th className="px-5 py-3">繳費期限</th>
                </tr>
              </thead>
              <tbody className="block divide-y divide-border md:table-row-group">
                {invoices.map((invoice) => {
                  const prepaid = planFeePrepaidFor(invoice);
                  return (
                    <tr key={invoice.id} className="relative grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 px-5 py-4 hover:bg-slate-50/70 md:static md:table-row md:p-0">
                      <td className="order-1 font-mono max-md:break-all md:px-5 md:py-4">
                        {/* On a phone the one link covers its whole card, so the tap area is the card and the keyboard still meets one link. */}
                        <Link
                          href={`/billing/invoices/${invoice.id}`}
                          className="font-semibold text-primary hover:underline max-md:after:absolute max-md:after:inset-0 max-md:after:content-[''] max-md:focus-visible:after:outline-2 max-md:focus-visible:after:-outline-offset-2 max-md:focus-visible:after:outline-primary"
                        >
                          {invoice.invoiceNumber}
                        </Link>
                      </td>
                      <td className="order-3 font-semibold text-slate-950 md:px-5 md:py-4"><MobileLabel>月份</MobileLabel>{invoice.monthKey}</td>
                      <td className={`order-6 col-span-2 md:table-cell md:px-5 md:py-4 ${prepaid ? "" : "hidden"}`}>
                        <MobileLabel>月費</MobileLabel>
                        {formatCurrency(invoice.monthlyFeeCents)}
                        {prepaid ? <PlanFeePrepaidNote inline /> : null}
                      </td>
                      <td className="hidden md:table-cell md:px-5 md:py-4">{formatCurrency(invoice.overflowFeeCents)}</td>
                      {showServiceFees ? <td className="hidden md:table-cell md:px-5 md:py-4">{formatCurrency(serviceFeeCents(invoice))}</td> : null}
                      {showAffiliateFee ? <td className="hidden md:table-cell md:px-5 md:py-4">{formatCurrency(invoice.affiliateManagementFeeCents)}</td> : null}
                      <td className="order-4 text-right font-bold text-slate-950 md:px-5 md:py-4 md:text-left"><MobileLabel>總額</MobileLabel>{formatCurrency(invoice.totalCents)}</td>
                      <td className="order-2 text-right md:px-5 md:py-4 md:text-left"><Badge tone={invoiceStatusTone(invoice.status)}>{invoiceStatusLabel(invoice.status)}</Badge></td>
                      <td className="order-5 col-span-2 text-slate-600 md:px-5 md:py-4">
                        <MobileLabel>繳費期限</MobileLabel>
                        {invoice.dueAt ? formatDate(invoice.dueAt) : "未設定"}
                        {invoice.status === "overdue" && invoice.totalCents > 0 ? (
                          <p className="mt-1 text-xs font-medium text-orange-800">{OVERDUE_INVOICE_HINT}</p>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </>
  );
}

function serviceFeeCents(invoice: { paymentServiceFeeCents: number; transactionServiceFeeCents: number }) {
  return invoice.paymentServiceFeeCents + invoice.transactionServiceFeeCents;
}

function MobileLabel({ children }: { children: string }) {
  return <span className="mr-2 font-sans text-xs font-normal text-slate-500 md:hidden">{children}</span>;
}
