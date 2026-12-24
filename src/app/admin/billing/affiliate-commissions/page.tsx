import Link from "next/link";
import { Search } from "lucide-react";
import { VoidAffiliateCommissionForm } from "@/components/billing/void-affiliate-commission-form";
import { Badge, Card, PageHeader } from "@/components/ui";
import {
  ADMIN_AFFILIATE_COMMISSIONS_ORIGIN,
  ADMIN_AFFILIATE_COMMISSIONS_PATH,
  ADMIN_COMMISSION_PAGE_SIZE,
  ADMIN_COMMISSION_QUERY_MAX_LENGTH,
  ADMIN_COMMISSION_STATUSES,
  adminAffiliateCommissionsHref,
  canVoidAdminCommission,
  COMMISSION_VOID_ERROR_MESSAGES,
  COMMISSION_VOID_RESULTS,
  findVoidedCommission,
  listAdminAffiliateCommissions,
  listTransferredClosures,
  parseAdminCommissionFilters,
  TRANSFERRED_CLOSURE_LIMIT,
  TRANSFERRED_CLOSURES_ANCHOR,
  type AdminCommissionFilters,
  type AdminCommissionRow,
  type CommissionVoidResult,
} from "@/lib/admin-affiliate-commissions";
import { requireFinanceAdmin } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { statusLabel } from "@/lib/status-labels";

const FIELD_LABELS = { vendor: "商家名稱或代稱", affiliate: "推廣者名稱或推廣碼", order: "訂單編號（完整）" } as const;
/** Fixed codes for ?result=; anything else shows nothing. */
const RESULT_MESSAGES: Record<CommissionVoidResult, string> = {
  voided: "已作廢這筆聯盟佣金並寫入沖回紀錄，推廣者不會收到這筆錢；如果它已列入待出款，出款金額也已重算。",
  voided_without_entry: "已作廢這筆聯盟佣金，推廣者不會收到這筆錢。作廢前帳目餘額是 0 或沒有帳目，沒有金額可以沖回，所以沒有新增沖回紀錄。",
  reversed: "已沖回這筆已付款佣金的帳目。已付款的出款紀錄沒有改動，錢也不會自動收回。",
};

const FIELD_CLASS = "h-11 w-full rounded-md border border-border bg-white px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700";
const PAGE_LINK_CLASS = "inline-flex min-h-11 items-center rounded-md border border-border px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700";

function statusTone(status: string) {
  if (status === "paid" || status === "approved") return "green" as const;
  if (status === "void") return "orange" as const;
  if (status === "locked") return "blue" as const;
  return "gray" as const;
}

/** A GET form, so it only navigates; a new search starts at page 1. */
function SearchForm({ filters, filtered }: { filters: AdminCommissionFilters; filtered: boolean }) {
  return (
    <form method="get" action={ADMIN_AFFILIATE_COMMISSIONS_PATH} role="search" aria-label="搜尋聯盟佣金" className="grid gap-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[14rem_minmax(0,1fr)_11rem_11rem]">
        <div className="grid content-start gap-1">
          <label htmlFor="commission-by" className="text-xs font-medium text-slate-600">搜尋欄位</label>
          <select id="commission-by" name="by" defaultValue={filters.field} className={FIELD_CLASS}>
            {Object.entries(FIELD_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        <div className="grid content-start gap-1">
          <label htmlFor="commission-q" className="text-xs font-medium text-slate-600">關鍵字（選填）</label>
          <input id="commission-q" name="q" type="search" defaultValue={filters.query} maxLength={ADMIN_COMMISSION_QUERY_MAX_LENGTH} autoComplete="off" className={FIELD_CLASS} />
        </div>
        <div className="grid content-start gap-1">
          <label htmlFor="commission-month" className="text-xs font-medium text-slate-600">入帳月份</label>
          <input id="commission-month" name="month" type="month" pattern="[0-9]{4}-(0[1-9]|1[0-2])" placeholder="2026-12" defaultValue={filters.month} className={FIELD_CLASS} />
        </div>
        <div className="grid content-start gap-1">
          <label htmlFor="commission-status" className="text-xs font-medium text-slate-600">狀態</label>
          <select id="commission-status" name="status" defaultValue={filters.status} className={FIELD_CLASS}>
            <option value="">全部</option>
            {ADMIN_COMMISSION_STATUSES.map((status) => <option key={status} value={status}>{statusLabel("commission", status)}</option>)}
          </select>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <button type="submit" className="inline-flex min-h-11 items-center justify-center gap-2 rounded-md bg-primary px-5 text-sm font-semibold text-white hover:bg-primary-dark focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700">
          <Search size={16} aria-hidden="true" />
          搜尋
        </button>
        {filtered ? <Link href={ADMIN_AFFILIATE_COMMISSIONS_PATH} className="text-sm font-semibold text-primary hover:underline">清除搜尋條件</Link> : null}
      </div>
    </form>
  );
}

/** Keeps the search and page after a void; the action builds the URL from a fixed path. */
function ReturnFields({ filters }: { filters: AdminCommissionFilters }) {
  return (
    <>
      <input type="hidden" name="origin" value={ADMIN_AFFILIATE_COMMISSIONS_ORIGIN} />
      <input type="hidden" name="listQuery" value={filters.query} />
      <input type="hidden" name="listBy" value={filters.field} />
      <input type="hidden" name="listMonth" value={filters.month} />
      <input type="hidden" name="listStatus" value={filters.status} />
      <input type="hidden" name="listPage" value={filters.page} />
    </>
  );
}

/** A normally paid commission keeps its full ledger amount, so a paid row must not read as money still owed. */
function LedgerAmount({ row }: { row: AdminCommissionRow }) {
  const paid = row.status === "paid";
  return (
    <div>
      <dt className="text-xs text-slate-500">{paid ? "帳上已付金額（扣除退款後）" : "目前剩餘餘額"}</dt>
      <dd className="font-semibold tabular-nums text-slate-950">{row.balanceCents === null ? "尚無帳目" : formatCurrency(row.balanceCents)}</dd>
      {row.balanceCents === null ? <dd className="text-xs text-orange-800">金額待確認，不是 0 元</dd> : null}
      {paid && row.balanceCents ? <dd className="text-xs text-slate-600">已付清，不是未付金額</dd> : null}
    </div>
  );
}

function blockedVoidText(row: AdminCommissionRow) {
  if (row.status === "void") return "已作廢，不能再操作。";
  if (row.hasOpenDispute) return "拒付處理中，暫時不能作廢。";
  return "已付款，帳目餘額已經是 0，沒有可沖回的金額。";
}

function CommissionItem({ row, filters }: { row: AdminCommissionRow; filters: AdminCommissionFilters }) {
  const name = row.affiliateName ?? row.code ?? "未綁定推廣者";
  return (
    <li data-testid={`admin-commission-${row.id}`} className="grid gap-4 px-5 py-4 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-center">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <p className="font-semibold text-slate-950 [overflow-wrap:anywhere]">{name}</p>
          <Badge tone={statusTone(row.status)}>{statusLabel("commission", row.status)}</Badge>
        </div>
        <p className="mt-1 text-sm text-slate-600 [overflow-wrap:anywhere]">{row.vendorName}</p>
        <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3 text-sm sm:grid-cols-3 2xl:grid-cols-6">
          <div><dt className="text-xs text-slate-500">原始佣金</dt><dd className="font-semibold tabular-nums text-slate-950">{formatCurrency(row.commissionAmountCents)}</dd></div>
          <LedgerAmount row={row} />
          <div><dt className="text-xs text-slate-500">入帳月份</dt><dd className="tabular-nums text-slate-700">{row.monthKey}</dd></div>
          <div><dt className="text-xs text-slate-500">推廣碼</dt><dd className="font-mono text-slate-700 [overflow-wrap:anywhere]">{row.code ?? "—"}</dd></div>
          <div><dt className="text-xs text-slate-500">訂單編號</dt><dd className="text-slate-700 [overflow-wrap:anywhere]">{row.orderNumber ?? "—"}</dd></div>
          <div><dt className="text-xs text-slate-500">建立日期</dt><dd className="text-slate-700">{formatDateTime(row.createdAt)}</dd></div>
        </dl>
      </div>
      {canVoidAdminCommission(row) ? (
        <VoidAffiliateCommissionForm commission={{ id: row.id, status: row.status, label: name }}><ReturnFields filters={filters} /></VoidAffiliateCommissionForm>
      ) : (
        <p className="text-sm text-slate-500">{blockedVoidText(row)}</p>
      )}
    </li>
  );
}

function TransferredClosures({ rows, total }: Awaited<ReturnType<typeof listTransferredClosures>>) {
  return (
    <Card className="mt-6 overflow-hidden p-0">
      <div className="border-b border-border px-5 py-4">
        <h2 id={TRANSFERRED_CLOSURES_ANCHOR} className="scroll-mt-6 text-lg font-semibold text-slate-950">商家回報已轉帳、但佣金已沖回的出款</h2>
        <p className="mt-1 text-sm text-slate-600">
          扣繳試算匯出後，佣金因作廢、退款或拒付全數沖回，商家結案時回答「已經轉帳」。錢可能已經付給推廣者，需要由商家與推廣者自行處理；這裡只列出紀錄，不受上方搜尋條件影響。共 {total} 筆{total > TRANSFERRED_CLOSURE_LIMIT ? `，只列最新 ${TRANSFERRED_CLOSURE_LIMIT} 筆` : ""}。
        </p>
      </div>
      {rows.length === 0 ? <p className="px-5 py-6 text-sm text-slate-600">目前沒有這種出款。</p> : (
        <ul className="divide-y divide-border">
          {rows.map((row) => (
            <li key={row.id} className="px-5 py-4 text-sm">
              <p className="font-semibold text-slate-950 [overflow-wrap:anywhere]">{row.vendorName} · {row.affiliateName}</p>
              <p className="mt-1 text-slate-600">
                {row.monthKey} · 最近一次匯出的實領金額 {row.exportedNetCents === null ? "—" : formatCurrency(row.exportedNetCents)} · {formatDateTime(row.closedAt)} 結案
              </p>
              <p className="mt-1 text-slate-700 [overflow-wrap:anywhere]">{row.outcomeReason ?? "—"}</p>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export default async function AdminAffiliateCommissionsPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireFinanceAdmin();
  const params = await searchParams;
  const requested = parseAdminCommissionFilters(params);
  const { error, result, commission } = params;
  const errorMessage = typeof error === "string" && Object.hasOwn(COMMISSION_VOID_ERROR_MESSAGES, error)
    ? COMMISSION_VOID_ERROR_MESSAGES[error as keyof typeof COMMISSION_VOID_ERROR_MESSAGES]
    : null;
  const resultCode = !error && typeof result === "string" && Object.hasOwn(COMMISSION_VOID_RESULTS, result) ? result as CommissionVoidResult : null;
  const db = getDb();
  // Read in order: staging's Transaction Pooler has one connection (see the dashboard page).
  const voided = resultCode && typeof commission === "string" ? await findVoidedCommission(db, commission, resultCode) : null;
  const list = await listAdminAffiliateCommissions(db, requested);
  const closures = await listTransferredClosures(db);
  const filters = { ...requested, page: list.page };
  const filtered = Boolean(filters.query || filters.month || filters.status);

  return (
    <>
      <PageHeader
        title="聯盟佣金查詢"
        description="搜尋所有商家的聯盟佣金，查看帳目金額，必要時作廢。不含平台推薦佣金與課程佣金。"
        action={<Link href="/admin/billing/dashboard" className="text-sm font-semibold text-primary hover:underline">← 返回財務總覽</Link>}
      />
      {errorMessage ? <p role="alert" className="mb-6 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{errorMessage}</p> : null}
      {resultCode ? (
        <p role="status" className="mb-6 rounded-md bg-green-50 px-3 py-2 text-sm text-green-800 [overflow-wrap:anywhere]">
          {voided ? `${voided.vendorName} · ${voided.affiliateName} · ${voided.monthKey}：` : ""}{RESULT_MESSAGES[resultCode]}
        </p>
      ) : null}
      <p className="mb-6 rounded-md bg-orange-50 px-3 py-2 text-sm text-orange-950">
        待核准、已核准、已鎖帳的佣金是推廣者應得的錢，作廢等於不付。商家的出款卡住時，請先確認這筆佣金本身是否有問題，不要為了讓出款結案而作廢正常的佣金。
        已付款的佣金是已經付清的錢，不是未付金額；正常付清的不需要作廢。只有付錯、重複付款或不該成立時才沖回，沖回後不能復原，也不會把錢收回來。
      </p>
      {closures.total > 0 ? (
        <p className="mb-6"><a href={`#${TRANSFERRED_CLOSURES_ANCHOR}`} className="text-sm font-semibold text-primary hover:underline">查看商家回報已轉帳、但佣金已沖回的出款（{closures.total} 筆）</a></p>
      ) : null}

      <Card className="mb-6"><SearchForm filters={filters} filtered={filtered} /></Card>

      <Card className="overflow-hidden p-0">
        <div className="border-b border-border px-5 py-4">
          <h2 className="text-lg font-semibold text-slate-950">佣金清單</h2>
          <p role="status" className="mt-1 text-sm text-slate-600">
            {filtered ? "符合條件的佣金" : "全部佣金"}共 {list.total} 筆，由新到舊{list.pageCount > 1 ? `，每頁 ${ADMIN_COMMISSION_PAGE_SIZE} 筆，目前第 ${list.page} 頁` : ""}。
            {requested.page > list.page ? `指定的第 ${requested.page} 頁已超出範圍，改顯示最後一頁。` : ""}
            {list.truncated ? "筆數太多，只能翻到這裡列出的頁數；請加上搜尋條件找較舊的佣金。" : ""}
          </p>
        </div>
        {list.rows.length === 0 ? (
          <p className="px-5 py-6 text-sm text-slate-600">
            {filtered ? "找不到符合條件的佣金。請確認搜尋欄位選對了、訂單編號完整，或清除搜尋條件。" : "目前還沒有任何聯盟佣金。"}
          </p>
        ) : (
          <ul className="divide-y divide-border">{list.rows.map((row) => <CommissionItem key={row.id} row={row} filters={filters} />)}</ul>
        )}
        {list.pageCount > 1 ? (
          <nav aria-label="聯盟佣金分頁" className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-3 text-sm text-slate-600">
            <span>第 {list.page} 頁，共 {list.pageCount} 頁</span>
            <span className="flex gap-2">
              {list.page > 1 ? <Link href={adminAffiliateCommissionsHref({ ...filters, page: list.page - 1 })} className={PAGE_LINK_CLASS}>上一頁</Link> : null}
              {list.page < list.pageCount ? <Link href={adminAffiliateCommissionsHref({ ...filters, page: list.page + 1 })} className={PAGE_LINK_CLASS}>下一頁</Link> : null}
            </span>
          </nav>
        ) : null}
      </Card>

      <TransferredClosures {...closures} />
    </>
  );
}
