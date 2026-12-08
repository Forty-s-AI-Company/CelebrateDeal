import Link from "next/link";
import { Badge, Card, EmptyState, PageHeader } from "@/components/ui";
import { PersonalDataExportForm } from "@/components/personal-data-export-form";
import { COMMERCE_ORDER_STATUSES, type CommerceOrderStatus } from "@/lib/commerce-order-domain";
import { requireVendorManagerMember } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { formatCurrency } from "@/lib/format";
import {
  buildOrderListWhere,
  ORDER_NUMBER_SEARCH_MAX_LENGTH,
  ORDER_STATUS_LABELS as statusLabels,
  OVERSOLD_PENDING_FILTER,
  parseOrderListFilters,
} from "@/lib/order-list-filters";
import {
  OVERSOLD_MERCHANT_PRESENTATION,
  oversoldMerchantPresentation,
  oversoldOrderSelect,
  oversoldOrderView,
} from "@/lib/oversold-payment-state";
import { oversoldPaymentsClosedAtProvider } from "@/lib/oversold-order-read";
import { recentMfaStatus } from "@/lib/recent-mfa";

function tone(status: CommerceOrderStatus): "green" | "orange" | "red" | "gray" {
  if (status === "paid") return "green";
  if (status === "pending_payment" || status === "partially_refunded") return "orange";
  if (["payment_failed", "cancelled", "refunded"].includes(status)) return "red";
  return "gray";
}

export default async function OrdersPage({ searchParams }: {
  searchParams?: Promise<{ status?: string | string[]; q?: string | string[]; productId?: string | string[] }>;
}) {
  const { auth, vendor } = await requireVendorManagerMember("/orders");
  const query = await searchParams;
  const filters = parseOrderListFilters({ status: query?.status, q: query?.q, productId: query?.productId });
  const { status, search, productId } = filters;
  const db = getDb();
  const orders = await db.commerceOrder.findMany({
    where: await buildOrderListWhere(db, vendor.id, filters),
    include: {
      items: { orderBy: { lineIndex: "asc" }, take: 3, select: { id: true, productName: true, quantity: true, fulfillmentType: true } },
      // A7: the oversold event (filtered by this vendor) and the payment's status only.
      ...oversoldOrderSelect(vendor.id),
    },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  // Review M-2: the listed oversold orders whose work item was closed as refunded at the provider.
  const closedAtProvider = await oversoldPaymentsClosedAtProvider(db, orders);

  return (
    <>
      <PageHeader title="訂單與履約" description="從付款確認一路追蹤出貨、數位授權、服務排程與退款狀態。" />
      <Card className="mb-5">
        <form method="get" className="grid gap-3 md:grid-cols-[1fr_220px_auto] md:items-end">
          {productId ? <input type="hidden" name="productId" value={productId} /> : null}
          <label className="grid gap-1 text-sm font-medium text-slate-700">訂單編號
            <input name="q" defaultValue={search} maxLength={ORDER_NUMBER_SEARCH_MAX_LENGTH} className="min-h-11 rounded-md border border-slate-500 px-3" placeholder="搜尋訂單編號" />
          </label>
          <label className="grid gap-1 text-sm font-medium text-slate-700">狀態
            <select name="status" defaultValue={status ?? ""} className="min-h-11 rounded-md border border-slate-500 bg-white px-3">
              <option value="">全部狀態</option>
              {COMMERCE_ORDER_STATUSES.map((value) => <option key={value} value={value}>{statusLabels[value]}</option>)}
              <option value={OVERSOLD_PENDING_FILTER}>{OVERSOLD_MERCHANT_PRESENTATION.pending_refund.label}</option>
            </select>
          </label>
          <button className="min-h-11 rounded-md bg-primary px-4 text-sm font-semibold text-white">篩選</button>
        </form>
      </Card>
      <PersonalDataExportForm
        className="mb-5"
        action="/orders/export"
        mfaStatus={recentMfaStatus(auth)}
        nextPath="/orders"
        description="依目前的訂單編號、狀態與商品篩選匯出；可再加上日期區間。欄位：訂單編號、下單時間、商品、訂單金額、幣別、付款狀態、顧客姓名與 Email。"
        hiddenFields={{ status: status ?? "", q: search, productId }}
      />
      {orders.length === 0 ? <EmptyState title="沒有符合條件的訂單" description="買家完成結帳後，canonical 訂單會顯示在這裡。" /> : (
        <div className="grid gap-3">
          {orders.map((order) => {
            const view = oversoldOrderView(order, closedAtProvider.has(order.primaryPaymentTransactionId ?? ""));
            const presentation = view ? oversoldMerchantPresentation(view.state, order.status) : null;
            return (
            <Link key={order.id} href={`/orders/${encodeURIComponent(order.id)}`} className="rounded-lg border border-border bg-white p-4 shadow-sm transition hover:bg-slate-50">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div><h2 className="font-semibold text-slate-950">{order.orderNumber}</h2><p className="mt-1 text-sm text-slate-500">{order.buyerMaskedName} · {order.buyerMaskedEmail}</p></div>
                <div className="text-right">
                  {presentation
                    ? <><Badge tone={presentation.tone}>{presentation.label}</Badge><p className="mt-1 text-xs text-slate-600">{presentation.detail}</p></>
                    : <Badge tone={tone(order.status)}>{statusLabels[order.status]}</Badge>}
                  <p className="mt-2 font-semibold">{formatCurrency(order.totalAmountCents, order.currency)}</p>
                </div>
              </div>
              <p className="mt-3 text-sm text-slate-600">{order.items.map((item) => `${item.productName} × ${item.quantity}`).join("、")}</p>
              <p className="mt-2 text-xs text-slate-500">{order.createdAt.toLocaleString("zh-TW", { timeZone: "Asia/Taipei" })}</p>
            </Link>
            );
          })}
        </div>
      )}
    </>
  );
}
