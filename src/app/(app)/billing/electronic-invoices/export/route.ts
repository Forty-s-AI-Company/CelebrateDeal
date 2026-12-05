import { requireVendorFinance } from "@/lib/auth";
import { csvResponse } from "@/lib/csv-export";
import { getDb } from "@/lib/db";
import { requireRecentMfa } from "@/lib/recent-mfa";

export async function GET() {
  const { user, session, vendor } = await requireVendorFinance("/billing/electronic-invoices/export");
  // Buyer names and carriers are personal data (F-027 step-up). Return to the
  // list page so a verified user starts the download deliberately.
  requireRecentMfa({ user, session }, { nextPath: "/billing/electronic-invoices" });
  const invoices = await getDb().electronicInvoice.findMany({
    where: { vendorId: vendor.id },
    include: { order: { select: { orderNumber: true } } },
    orderBy: { createdAt: "desc" },
  });
  const rows = [
    ["發票號碼", "訂單編號", "類型", "買受人／載具", "含稅金額", "未稅金額", "營業稅", "狀態", "開立時間"],
    ...invoices.map((invoice) => [invoice.invoiceNumber ?? "", invoice.order.orderNumber, invoice.invoiceType, invoice.buyerDisplay, invoice.amountCents / 100, invoice.pretaxAmountCents / 100, invoice.taxAmountCents / 100, invoice.status, invoice.issuedAt?.toISOString() ?? ""]),
  ];
  return csvResponse(rows, "electronic-invoices.csv", { lineEnding: "\r\n" });
}
