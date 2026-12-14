import { isSameSiteNavigation } from "@/lib/api-security";
import { requireVendorFinance } from "@/lib/auth";
import { csvStreamResponse, plainTextExportResponse } from "@/lib/csv-export";
import { getDb } from "@/lib/db";
import {
  createdAtDescAfter,
  exportCreatedAtWhere,
  keysetBatches,
  logPersonalDataExportStreamFailure,
  parseExportDateRange,
  PERSONAL_DATA_ELECTRONIC_INVOICE_EXPORT_MAX_ROWS,
  personalDataExportHeadResponse,
  personalDataExportOptionsResponse,
  personalDataExportRateLimitResponse,
  tooManyRowsResponse,
  withPersonalDataExportSlot,
  writePersonalDataExportAudit,
} from "@/lib/personal-data-export";
import { requireRecentMfa } from "@/lib/recent-mfa";

const INVOICE_EXPORT_HEADER = ["發票號碼", "訂單編號", "類型", "買受人／載具", "含稅金額", "未稅金額", "營業稅", "狀態", "開立時間"] as const;

/**
 * Electronic invoice records as CSV (buyer names and carriers are personal
 * data). Same controls as the other personal-data exports (A9-03): same-site
 * start, finance role of the current vendor, MFA within 15 minutes, the shared
 * 5-a-minute limit, an AuditLog row with counts only, and keyset batches
 * instead of loading every invoice. Optional `from`/`to` (Taiwan days) split
 * a vendor above the row limit into several files.
 */
export async function GET(request: Request) {
  // The stream deadline counts from here (checks, count and audit included; A15-03).
  const startedAt = Date.now();
  if (!isSameSiteNavigation(request)) {
    return plainTextExportResponse(403, "請回到後台的電子發票頁，按「匯出發票紀錄 CSV」下載。");
  }
  const { user, session, vendor, member } = await requireVendorFinance("/billing/electronic-invoices/export");
  // Return to the list page so a verified user starts the download deliberately.
  requireRecentMfa({ user, session }, { nextPath: "/billing/electronic-invoices" });
  const limited = await personalDataExportRateLimitResponse(request, user.id);
  if (limited) return limited;

  const dates = parseExportDateRange(new URL(request.url).searchParams);
  if (!dates.ok) return plainTextExportResponse(400, dates.message);

  // A15-03: at most two export streams per vendor at once (count included).
  return withPersonalDataExportSlot(request, vendor.id, async (slot) => {
    const db = getDb();
    const where = { vendorId: vendor.id, createdAt: exportCreatedAtWhere(dates.range, new Date()) };
    const rowCount = await db.electronicInvoice.count({ where, take: PERSONAL_DATA_ELECTRONIC_INVOICE_EXPORT_MAX_ROWS + 1 });
    if (rowCount > PERSONAL_DATA_ELECTRONIC_INVOICE_EXPORT_MAX_ROWS) {
      return tooManyRowsResponse("請在網址加上 from、to（YYYY-MM-DD）選擇較短的日期區間，分批下載。", PERSONAL_DATA_ELECTRONIC_INVOICE_EXPORT_MAX_ROWS);
    }

    await writePersonalDataExportAudit({
      actor: { vendorId: vendor.id, userId: user.id, actorLabel: member.role },
      action: "download_electronic_invoices_csv",
      targetType: "ElectronicInvoiceExport",
      rowCount,
      filters: { from: dates.range.from, to: dates.range.to },
    });

    const batches = keysetBatches(
      (after, take) => db.electronicInvoice.findMany({
        where: after ? { AND: [where, createdAtDescAfter(after)] } : where,
        select: {
          id: true,
          createdAt: true,
          invoiceNumber: true,
          invoiceType: true,
          buyerDisplay: true,
          amountCents: true,
          pretaxAmountCents: true,
          taxAmountCents: true,
          status: true,
          issuedAt: true,
          order: { select: { orderNumber: true } },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take,
      }),
      (page) => page.map((invoice) => [
        invoice.invoiceNumber ?? "",
        invoice.order.orderNumber,
        invoice.invoiceType,
        invoice.buyerDisplay,
        invoice.amountCents / 100,
        invoice.pretaxAmountCents / 100,
        invoice.taxAmountCents / 100,
        invoice.status,
        invoice.issuedAt?.toISOString() ?? "",
      ]),
      { maxRows: PERSONAL_DATA_ELECTRONIC_INVOICE_EXPORT_MAX_ROWS, startedAt },
    );

    return csvStreamResponse({ filename: "electronic-invoices.csv", header: INVOICE_EXPORT_HEADER, batches, onError: logPersonalDataExportStreamFailure("electronic_invoices"), onSettled: slot.releaseWhenStreamSettles() });
  });
}

/** GET only: a HEAD would run the whole export without reading it (A15-03 review MINOR-1). */
export function HEAD() {
  return personalDataExportHeadResponse();
}

/** The same `Allow` as the HEAD refusal, instead of Next's automatic answer (A16-02, A15-03 re-check NIT-D). */
export function OPTIONS() {
  return personalDataExportOptionsResponse();
}
