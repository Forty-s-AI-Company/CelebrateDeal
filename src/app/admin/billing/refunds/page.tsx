import Link from "next/link";
import { Search } from "lucide-react";
import { RefundResultNotice } from "@/components/billing/refund-result-notice";
import { RefundTransactionForm } from "@/components/billing/refund-transaction-form";
import { Badge, Card, PageHeader } from "@/components/ui";
import {
  formatWaitingDuration,
  hasOnlyDateFilter,
  hasRefundSearchCriteria,
  listPendingRefunds,
  listVendorOptions,
  parseRefundSearchParams,
  PENDING_REFUND_OVERDUE_HOURS,
  refundSearchHref,
  REFUND_SEARCH_STATUSES,
  searchRefundableTransactions,
  type RefundSearchFilters,
  type RefundSearchItem,
} from "@/lib/admin-refund-search";
import { requireFinanceAdmin } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { openOversoldReconciliationWhere } from "@/lib/payment-webhook-manual-reconciliation";
import { loadOversoldRefundDefaults, type RefundFormDefaults } from "@/lib/oversold-refund-prefill";

const STATUS_LABELS: Record<string, string> = {
  paid: "已付款",
  partially_refunded: "部分退款",
  refunded: "已全額退款",
  pending: "待付款",
  failed: "付款失敗",
  expired: "已逾時",
};

function statusTone(status: string) {
  if (status === "paid") return "green" as const;
  if (status === "partially_refunded" || status === "refunded") return "orange" as const;
  if (status === "failed") return "red" as const;
  return "gray" as const;
}

function Pagination({ label, page, pageCount, hrefFor }: { label: string; page: number; pageCount: number; hrefFor: (page: number) => string }) {
  if (pageCount <= 1) return null;
  const linkClass = "inline-flex min-h-11 items-center rounded-md border border-border px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700";
  return (
    <nav aria-label={label} className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-3 text-sm text-slate-600">
      <span>第 {page} 頁，共 {pageCount} 頁</span>
      <span className="flex gap-2">
        {page > 1 ? <Link href={hrefFor(page - 1)} className={linkClass}>上一頁</Link> : null}
        {page < pageCount ? <Link href={hrefFor(page + 1)} className={linkClass}>下一頁</Link> : null}
      </span>
    </nav>
  );
}

/** Result codes RefundResultNotice does not cover (it handles the provider-state ones). */
const LOCAL_ERROR_MESSAGES: Record<string, string> = {
  refund: "退款沒有建立：請確認退款金額、退金流費與退平台費沒有超過可退金額，且交易狀態可以退款。",
  refund_provider_unsupported: "這筆交易的付款方式在目前環境不能退款，系統沒有建立任何退款。",
};

function RefundAction({ transaction, returnTo, defaults }: { transaction: RefundSearchItem; returnTo: string; defaults?: RefundFormDefaults }) {
  const hasPendingRefund = transaction._count.refunds > 0;
  if (hasPendingRefund) {
    return (
      <div data-testid={`refund-search-pending-${transaction.id}`} className="grid gap-2 rounded-lg border border-orange-200 bg-orange-50 p-3 text-sm text-orange-950">
        <p>有處理中的退款，結果確認前不能再送出新的退款。</p>
        {transaction.providerName === "payuni" ? (
          <Link href={`/admin/billing/refund-reconciliation/${transaction.id}`} className="font-semibold underline">開啟退款對帳</Link>
        ) : null}
      </div>
    );
  }
  const canRefund = (transaction.status === "paid" || transaction.status === "partially_refunded")
    && transaction.refundedAmountCents < transaction.grossAmountCents;
  if (canRefund) {
    return (
      <div>
        {defaults ? (
          <p data-testid={`refund-search-oversold-${transaction.id}`} className="rounded-md bg-red-50 px-3 py-2 text-xs font-medium text-red-900">
            付款後商品已售完：已預填全額退款，金流費與平台費也全數退回商家。
          </p>
        ) : null}
        <RefundTransactionForm transactionId={transaction.id} returnTo={returnTo} defaults={defaults} />
      </div>
    );
  }
  return (
    <p data-testid={`refund-search-state-${transaction.id}`} className="rounded-lg bg-slate-50 p-3 text-sm text-slate-600">
      此交易目前不可建立新退款。
    </p>
  );
}

function SearchForm({ filters, vendors }: { filters: RefundSearchFilters; vendors: { id: string; name: string }[] }) {
  const fieldClass = "h-11 w-full rounded-md border border-border bg-white px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700";
  return (
    <form method="get" action="/admin/billing/refunds" role="search" aria-label="搜尋交易" className="grid gap-4">
      <div className="grid gap-2">
        <label htmlFor="refund-search-q" className="text-sm font-semibold text-slate-800">訂單編號、金流交易編號或客服案件編號</label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <input id="refund-search-q" name="q" type="search" defaultValue={filters.query ?? ""} maxLength={128} autoComplete="off" placeholder="例如 CD-261205-… 或 SC-20261205-…" className={fieldClass} />
          <button type="submit" className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-md bg-primary px-5 text-sm font-semibold text-white hover:bg-primary-dark focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700">
            <Search size={16} aria-hidden="true" />
            搜尋
          </button>
        </div>
        <p className="text-xs text-slate-500">需完整輸入編號；不限日期，所有商家的交易都會搜尋。</p>
      </div>
      <fieldset className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <legend className="mb-2 text-sm font-semibold text-slate-800">篩選（選填）</legend>
        <div className="grid gap-1">
          <label htmlFor="refund-search-status" className="text-xs font-medium text-slate-600">狀態</label>
          <select id="refund-search-status" name="status" defaultValue={filters.status ?? ""} className={fieldClass}>
            <option value="">全部</option>
            {REFUND_SEARCH_STATUSES.map((status) => <option key={status} value={status}>{STATUS_LABELS[status]}</option>)}
          </select>
        </div>
        <div className="grid gap-1">
          <label htmlFor="refund-search-vendor" className="text-xs font-medium text-slate-600">商家</label>
          <select id="refund-search-vendor" name="vendor" defaultValue={filters.vendorId ?? ""} className={fieldClass}>
            <option value="">全部商家</option>
            {filters.vendorId && !vendors.some((vendor) => vendor.id === filters.vendorId) ? (
              // A vendor id from the URL that is not in the list (unknown, or past the option limit) is still the active filter.
              <option value={filters.vendorId} data-testid="refund-search-vendor-unlisted">已篩選商家 ID：{filters.vendorId}</option>
            ) : null}
            {vendors.map((vendor) => <option key={vendor.id} value={vendor.id}>{vendor.name}</option>)}
          </select>
        </div>
        <div className="grid gap-1">
          <label htmlFor="refund-search-from" className="text-xs font-medium text-slate-600">付款日期起（台灣時間）</label>
          <input id="refund-search-from" name="from" type="date" defaultValue={filters.from ?? ""} className={fieldClass} />
        </div>
        <div className="grid gap-1">
          <label htmlFor="refund-search-to" className="text-xs font-medium text-slate-600">付款日期迄（含當日）</label>
          <input id="refund-search-to" name="to" type="date" defaultValue={filters.to ?? ""} className={fieldClass} />
        </div>
      </fieldset>
      {hasRefundSearchCriteria(filters) || hasOnlyDateFilter(filters) ? (
        <Link href="/admin/billing/refunds" className="justify-self-start text-sm font-semibold text-primary hover:underline">清除搜尋條件</Link>
      ) : null}
    </form>
  );
}

export default async function AdminBillingRefundsPage({ searchParams }: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireFinanceAdmin();
  const rawParams = await searchParams;
  const filters = parseRefundSearchParams(rawParams);
  const errorCode = Array.isArray(rawParams?.error) ? rawParams.error[0] : rawParams?.error;
  const localError = errorCode && Object.hasOwn(LOCAL_ERROR_MESSAGES, errorCode) ? LOCAL_ERROR_MESSAGES[errorCode] : null;
  const db = getDb();
  // Sequential reads: the staging Transaction Pooler runs a single connection
  // (see the dashboard page), so parallel queries would time out there.
  const pending = await listPendingRefunds(db, filters.pendingPage);
  const vendors = await listVendorOptions(db);
  const results = await searchRefundableTransactions(db, filters);
  // A7: refund work items of payments collected after the stock sold out live
  // on the A8 queue (not in the pending refunds below, which were sent to the provider).
  const oversoldCount = await db.webhookEvent.count({ where: openOversoldReconciliationWhere() });
  // A7 review m-1: results with an open oversold work item get the same full pre-fill as the A8 page.
  const oversoldDefaults = await loadOversoldRefundDefaults(db, results.items);

  return (
    <>
      <PageHeader
        title="退款搜尋"
        description="以訂單編號、金流交易編號或客服案件編號找出任何日期的交易；上方列出所有尚未確認結果的退款。"
        action={<Link href="/admin/billing/dashboard" className="text-sm font-semibold text-primary hover:underline">← 返回財務總覽</Link>}
      />
      {oversoldCount > 0 ? (
        <p className="mb-6">
          <Link
            href="/admin/billing/webhooks?filter=oversold"
            data-testid="oversold-refund-work-link"
            className="inline-flex min-h-11 items-center rounded-md border border-red-200 bg-red-50 px-4 text-sm font-semibold text-red-800 hover:bg-red-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700"
          >
            超賣待退款 {oversoldCount} 筆 →
          </Link>
        </p>
      ) : null}
      <RefundResultNotice />
      {localError ? <p role="alert" data-testid="refund-search-error" className="mb-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-medium text-red-900">{localError}</p> : null}

      <Card className="mb-6 overflow-hidden p-0">
        <div className="border-b border-border px-5 py-4">
          <h2 className="text-lg font-semibold text-slate-950">處理中的退款</h2>
          <p className="mt-1 text-sm text-slate-600">
            已送出、付款服務結果尚未確認的退款，共 {pending.total} 筆，等待最久的排在最前面。等待超過 {PENDING_REFUND_OVERDUE_HOURS} 小時以紅色標示。
          </p>
        </div>
        {pending.items.length === 0 ? (
          <p data-testid="pending-refunds-empty" className="px-5 py-6 text-sm text-slate-600">目前沒有處理中的退款。</p>
        ) : (
          <ul className="divide-y divide-border" data-testid="pending-refunds">
            {pending.items.map((refund) => (
              <li
                key={refund.id}
                data-testid={`pending-refund-${refund.id}`}
                data-overdue={refund.overdue ? "true" : "false"}
                className={refund.overdue ? "grid gap-3 border-l-4 border-red-600 bg-red-50 px-5 py-4 md:grid-cols-[1fr_auto] md:items-center" : "grid gap-3 px-5 py-4 md:grid-cols-[1fr_auto] md:items-center"}
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="font-semibold text-slate-950 [overflow-wrap:anywhere]">{refund.paymentTransaction.orderNumber ?? refund.paymentTransaction.providerTradeNo ?? refund.paymentTransaction.id}</p>
                    {refund.overdue ? <Badge tone="red">等待超過 {PENDING_REFUND_OVERDUE_HOURS} 小時</Badge> : <Badge tone="orange">處理中</Badge>}
                  </div>
                  <p className="mt-1 text-sm text-slate-600">
                    {refund.vendor.name} · 退款 {formatCurrency(refund.refundAmountCents, refund.paymentTransaction.currency)} · 建立於 {formatDateTime(refund.createdAt)}
                  </p>
                  <p className={refund.overdue ? "mt-1 text-sm font-semibold text-red-800" : "mt-1 text-sm text-slate-600"}>已等待 {formatWaitingDuration(refund.waitingMs)}</p>
                </div>
                <Link
                  href={`/admin/billing/refund-reconciliation/${refund.paymentTransaction.id}`}
                  className="inline-flex min-h-11 items-center justify-center rounded-md border border-border bg-white px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700"
                >
                  開啟退款對帳
                </Link>
              </li>
            ))}
          </ul>
        )}
        <Pagination
          label="處理中退款分頁"
          page={pending.page}
          pageCount={pending.pageCount}
          hrefFor={(pendingPage) => refundSearchHref({ ...filters, pendingPage })}
        />
      </Card>

      <Card className="mb-6">
        <SearchForm filters={filters} vendors={vendors} />
      </Card>

      {results.searched ? (
        <Card className="overflow-hidden p-0">
          <div className="border-b border-border px-5 py-4">
            <h2 className="text-lg font-semibold text-slate-950">搜尋結果</h2>
            <p role="status" className="mt-1 text-sm text-slate-600">共 {results.total} 筆，依付款時間由新到舊。</p>
          </div>
          {results.items.length === 0 ? (
            <p data-testid="refund-search-empty" className="px-5 py-6 text-sm text-slate-600">找不到符合的交易。請確認編號完整，或放寬篩選條件。</p>
          ) : (
            <ul className="divide-y divide-border" data-testid="refund-search-results">
              {results.items.map((transaction) => (
                <li key={transaction.id} data-testid={`refund-search-row-${transaction.id}`} className="grid gap-4 px-5 py-4 lg:grid-cols-[1fr_minmax(280px,auto)] lg:items-start">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-semibold text-slate-950 [overflow-wrap:anywhere]">{transaction.orderNumber ?? transaction.providerTradeNo ?? transaction.id}</p>
                      <Badge tone={statusTone(transaction.status)}>{STATUS_LABELS[transaction.status] ?? transaction.status}</Badge>
                      {transaction._count.refunds > 0 ? <Badge tone="orange">有處理中退款</Badge> : null}
                    </div>
                    <dl className="mt-2 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
                      <div className="flex gap-2"><dt className="text-slate-500">商家</dt><dd className="text-slate-900">{transaction.vendor.name}</dd></div>
                      <div className="flex gap-2"><dt className="text-slate-500">付款時間</dt><dd className="text-slate-900">{formatDateTime(transaction.occurredAt)}</dd></div>
                      <div className="flex gap-2"><dt className="text-slate-500">金額</dt><dd className="font-semibold text-slate-950">{formatCurrency(transaction.grossAmountCents, transaction.currency)}</dd></div>
                      <div className="flex gap-2"><dt className="text-slate-500">已退</dt><dd className="text-slate-900">{formatCurrency(transaction.refundedAmountCents, transaction.currency)}</dd></div>
                      {transaction.providerTradeNo ? (
                        <div className="flex gap-2 sm:col-span-2"><dt className="text-slate-500">金流交易編號</dt><dd className="text-slate-900 [overflow-wrap:anywhere]">{transaction.providerTradeNo}</dd></div>
                      ) : null}
                    </dl>
                  </div>
                  <RefundAction transaction={transaction} returnTo={refundSearchHref({ ...filters, page: results.page })} defaults={oversoldDefaults.get(transaction.id)} />
                </li>
              ))}
            </ul>
          )}
          <Pagination
            label="搜尋結果分頁"
            page={results.page}
            pageCount={results.pageCount}
            hrefFor={(page) => refundSearchHref({ ...filters, page })}
          />
        </Card>
      ) : (
        hasOnlyDateFilter(filters) ? (
          <p role="status" data-testid="refund-search-date-only" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            日期篩選請搭配編號、商家或狀態；只有日期時不會列出交易。
          </p>
        ) : (
          <p data-testid="refund-search-prompt" className="text-sm text-slate-600">輸入編號，或選擇商家或狀態後才會列出交易。</p>
        )
      )}
    </>
  );
}
