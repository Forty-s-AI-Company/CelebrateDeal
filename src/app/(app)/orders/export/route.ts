import type { Prisma } from "@prisma/client";
import { revealCommerceOrderPii } from "@/lib/commerce-order-pii";
import { csvStreamResponse, csvTaipeiDateTime, plainTextExportResponse } from "@/lib/csv-export";
import { getDb } from "@/lib/db";
import { buildOrderListWhere, ORDER_STATUS_LABELS, parseOrderListFilters } from "@/lib/order-list-filters";
import { oversoldPaymentsClosedAtProvider } from "@/lib/oversold-order-read";
import { oversoldMerchantPresentation, oversoldOrderSelect, oversoldOrderView } from "@/lib/oversold-payment-state";
import {
  authorizePersonalDataExport,
  createdAtDescAfter,
  exportCreatedAtWhere,
  exportNotFoundResponse,
  keysetBatches,
  logPersonalDataExportDecryptFailures,
  logPersonalDataExportStreamFailure,
  parseExportDateRange,
  PERSONAL_DATA_ORDER_EXPORT_BATCH_SIZE,
  PERSONAL_DATA_ORDER_EXPORT_MAX_ROWS,
  personalDataExportDecryptNote,
  personalDataExportHeadResponse,
  personalDataExportOptionsResponse,
  tooManyRowsResponse,
  withPersonalDataExportSlot,
  writePersonalDataExportAudit,
} from "@/lib/personal-data-export";

const ORDER_EXPORT_HEADER = ["訂單編號", "下單時間（台灣時間）", "商品", "訂單金額", "幣別", "付款狀態", "顧客姓名", "顧客 Email"] as const;

/**
 * WO-D1: the order list as CSV, with the same filters as `/orders` plus an
 * optional date range. Amounts are the stored order totals; buyer name and
 * e-mail come from the order's tenant-bound encrypted envelope (masked values
 * if it cannot be opened; the file ends with a note counting those rows and
 * the count is logged without personal data, A9-03). No payment method, card
 * or transaction details.
 * A14-06: no 10,000-row cap any more; orders are read in keyset batches on
 * the `(vendorId, createdAt, id)` index and streamed, up to
 * `PERSONAL_DATA_ORDER_EXPORT_MAX_ROWS` per file.
 * Gate and limits: src/lib/personal-data-export.ts.
 */
export async function GET(request: Request) {
  // The stream deadline counts from here (checks, count and audit included).
  const startedAt = Date.now();
  const authorized = await authorizePersonalDataExport(request, "/orders");
  if (!authorized.ok) return authorized.response;
  const { actor } = authorized;
  const vendorId = actor.vendorId;

  const searchParams = new URL(request.url).searchParams;
  const dates = parseExportDateRange(searchParams);
  if (!dates.ok) return plainTextExportResponse(400, dates.message);
  const filters = parseOrderListFilters({
    status: searchParams.get("status"),
    q: searchParams.get("q"),
    productId: searchParams.get("productId"),
  });
  const rawProductId = searchParams.get("productId")?.trim();
  if (rawProductId && !filters.productId) return exportNotFoundResponse("找不到這個商品。");

  const db = getDb();
  if (filters.productId) {
    const product = await db.product.findFirst({ where: { id: filters.productId, vendorId }, select: { id: true } });
    if (!product) return exportNotFoundResponse("找不到這個商品。");
  }

  // A15-03: at most two export streams per vendor at once (count included).
  return withPersonalDataExportSlot(request, vendorId, async (slot) => {
    const asOf = new Date();
    const where: Prisma.CommerceOrderWhereInput = {
      ...(await buildOrderListWhere(db, vendorId, filters)),
      createdAt: exportCreatedAtWhere(dates.range, asOf),
    };

    const rowCount = await db.commerceOrder.count({ where, take: PERSONAL_DATA_ORDER_EXPORT_MAX_ROWS + 1 });
    if (rowCount > PERSONAL_DATA_ORDER_EXPORT_MAX_ROWS) {
      return tooManyRowsResponse("請選擇較短的日期區間，或依付款狀態、商品篩選後分批下載。", PERSONAL_DATA_ORDER_EXPORT_MAX_ROWS);
    }

    await writePersonalDataExportAudit({
      actor,
      action: "download_orders_csv",
      targetType: "CommerceOrderExport",
      rowCount,
      filters: {
        status: filters.status,
        // Order-number search text is not recorded, only whether one was used.
        hasOrderNumberSearch: Boolean(filters.search),
        productId: filters.productId || null,
        from: dates.range.from,
        to: dates.range.to,
      },
    });

    let undecryptable = 0;
    const orderBatches = keysetBatches(
      (after, take) => db.commerceOrder.findMany({
        where: after ? { AND: [where, createdAtDescAfter(after)] } : where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take,
        select: {
          id: true,
          vendorId: true,
          createdAt: true,
          orderNumber: true,
          status: true,
          currency: true,
          totalAmountCents: true,
          primaryPaymentTransactionId: true,
          buyerEncryptedEnvelope: true,
          buyerMaskedName: true,
          buyerMaskedEmail: true,
          items: { where: { vendorId }, orderBy: { lineIndex: "asc" }, select: { productName: true, quantity: true } },
          ...oversoldOrderSelect(vendorId),
        },
      }),
      async (page) => {
        const closedAtProvider = await oversoldPaymentsClosedAtProvider(db, page);
        return page.map((order) => {
          let buyerName = order.buyerMaskedName;
          let buyerEmail = order.buyerMaskedEmail;
          try {
            const pii = revealCommerceOrderPii({ buyerEncrypted: order.buyerEncryptedEnvelope, shippingEncrypted: null }, { vendorId, orderId: order.id });
            buyerName = pii.buyer.name;
            buyerEmail = pii.buyer.email;
          } catch {
            // Fail closed to the stored masks, as the order detail page does,
            // and count the row so the file can say so (never the ciphertext).
            undecryptable += 1;
          }
          const oversold = oversoldOrderView(order, closedAtProvider.has(order.primaryPaymentTransactionId ?? ""));
          return [
            order.orderNumber,
            csvTaipeiDateTime(order.createdAt),
            order.items.map((item) => `${item.productName} × ${item.quantity}`).join("、"),
            order.totalAmountCents / 100,
            order.currency,
            oversold ? oversoldMerchantPresentation(oversold.state, order.status).label : ORDER_STATUS_LABELS[order.status],
            buyerName,
            buyerEmail,
          ];
        });
      },
      { batchSize: PERSONAL_DATA_ORDER_EXPORT_BATCH_SIZE, maxRows: PERSONAL_DATA_ORDER_EXPORT_MAX_ROWS, startedAt },
    );

    async function* batches() {
      yield* orderBatches;
      // A closing line only when something fell back to masks; the data rows
      // above keep the same columns either way.
      if (undecryptable > 0) {
        logPersonalDataExportDecryptFailures("orders", undecryptable);
        yield [[personalDataExportDecryptNote(undecryptable)]];
      }
    }

    return csvStreamResponse({ filename: "orders.csv", header: ORDER_EXPORT_HEADER, batches: batches(), onError: logPersonalDataExportStreamFailure("orders"), onSettled: slot.releaseWhenStreamSettles() });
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
