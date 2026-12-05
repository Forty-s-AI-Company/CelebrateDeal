import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { requireVendorFinance } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { csvResponse } from "@/lib/csv-export";
import { featureGateResponse } from "@/lib/feature-gates";

export async function GET() {
  const { user, member, vendor } = await requireVendorFinance("/billing/invoices");
  const closed = featureGateResponse(vendor, "billing");
  if (closed) return closed;
  const invoices = await getDb().invoice.findMany({
    where: { vendorId: vendor.id },
    orderBy: [{ monthKey: "desc" }, { createdAt: "desc" }],
  });

  const header = [
    "帳單編號",
    "月份",
    "月費",
    "超額用量費",
    "金流服務費",
    "交易服務費",
    "聯盟結算管理費",
    "小計",
    "稅額",
    "總額",
    "狀態",
  ];
  const rows = invoices.map((invoice) => [
    invoice.invoiceNumber,
    invoice.monthKey,
    invoice.monthlyFeeCents / 100,
    invoice.overflowFeeCents / 100,
    invoice.paymentServiceFeeCents / 100,
    invoice.transactionServiceFeeCents / 100,
    invoice.affiliateManagementFeeCents / 100,
    invoice.subtotalCents / 100,
    invoice.taxCents / 100,
    invoice.totalCents / 100,
    invoice.status,
  ]);
  await writeAuditLog({
    vendorId: vendor.id,
    actorId: user.id,
    actorLabel: member.role,
    action: "download_vendor_invoice_csv",
    targetType: "InvoiceExport",
    after: auditSnapshot({ invoiceCount: invoices.length }),
  });

  return csvResponse([header, ...rows], "invoices.csv");
}
