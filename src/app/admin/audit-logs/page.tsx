import Link from "next/link";
import { Search } from "lucide-react";
import { EmptyState, PageHeader } from "@/components/ui";
import { auditActionOptions, AUDIT_ACTION_LABELS } from "@/lib/audit-action-labels";
import {
  AUDIT_LOG_MAX_RANGE_DAYS,
  AUDIT_LOG_PAGE_SIZE,
  AUDIT_LOG_PLATFORM_SCOPE,
  AUDIT_LOG_VENDOR_PAGE_SIZE,
  AUDIT_LOG_VENDOR_PAGE_PARAM,
  AUDIT_LOG_VENDOR_QUERY_PARAM,
  AUDIT_LOGS_PATH,
  auditLogReturnPath,
  auditLogSearchHref,
  getAuditLogDetail,
  getAuditLogVendorName,
  isAuditLogVendorBrowse,
  listAuditLogVendorOptions,
  parseAuditLogSearchParams,
  parseAuditLogVendorBrowse,
  recordAuditLogDetailView,
  recordAuditLogSearch,
  searchAuditLogs,
  type AuditLogDetail,
  type AuditLogFilterError,
  type AuditLogFilters,
  type AuditLogListRow,
  type AuditLogVendorBrowse,
} from "@/lib/audit-log-search";
import { requireFinanceAdmin } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { formatDateTime } from "@/lib/format";
import { requireRecentMfa } from "@/lib/recent-mfa";

export const dynamic = "force-dynamic";

const FIELD = "h-11 w-full rounded-md border border-border bg-white px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700";
const LINK_BUTTON = "inline-flex min-h-11 items-center rounded-md border border-border px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700";

const ERROR_MESSAGES: Record<AuditLogFilterError, string> = {
  vendor_required: "請先選擇商家，或選「平台層級紀錄」。",
  invalid_vendor: "商家選項不正確，請重新選擇。",
  invalid_date: "日期格式不正確，請用日期選擇器重新選擇。",
  invalid_range: "開始日期不能晚於結束日期。",
  range_too_long: `時間範圍最長 ${AUDIT_LOG_MAX_RANGE_DAYS} 天，請縮短後再查詢。`,
  invalid_action: "動作格式不正確，請從清單選擇。",
  invalid_actor: "操作者欄位太長或含有不允許的字元。",
};

type SearchParams = Record<string, string | string[] | undefined>;

function vendorValue(filters: AuditLogFilters) {
  if (!filters.vendor) return "";
  return filters.vendor.kind === "platform" ? AUDIT_LOG_PLATFORM_SCOPE : filters.vendor.vendorId;
}

type VendorPicker = {
  vendors: { id: string; name: string }[];
  page: number;
  hasPrev: boolean;
  hasNext: boolean;
  /** Name of the vendor already chosen when it is not on this picker page. */
  selectedName: string | null;
};

function vendorBrowseHref(filters: AuditLogFilters, browse: AuditLogVendorBrowse, page: number) {
  const params = new URLSearchParams();
  params.set("from", filters.from);
  params.set("to", filters.to);
  if (filters.action) params.set("action", filters.action);
  // Always present (even empty) so the URL stays a "browse the picker" request.
  params.set(AUDIT_LOG_VENDOR_QUERY_PARAM, browse.query);
  if (page > 1) params.set(AUDIT_LOG_VENDOR_PAGE_PARAM, String(page));
  return `${AUDIT_LOGS_PATH}?${params.toString()}`;
}

/** Finds a vendor by name, slug or id before choosing it; a separate GET form so it never runs an audit search. */
function VendorFinder({ filters, browse, picker }: { filters: AuditLogFilters; browse: AuditLogVendorBrowse; picker: VendorPicker }) {
  return (
    <div className="grid gap-2 rounded-lg border border-border bg-white p-5">
      <form method="get" action={AUDIT_LOGS_PATH} role="search" aria-label="搜尋商家" className="flex flex-wrap items-end gap-3">
        <input type="hidden" name="from" value={filters.from} />
        <input type="hidden" name="to" value={filters.to} />
        {filters.action ? <input type="hidden" name="action" value={filters.action} /> : null}
        <div className="grid min-w-60 flex-1 gap-1">
          <label htmlFor="audit-vendor-search" className="text-sm font-semibold text-slate-800">搜尋商家（名稱、網址代稱或商家 ID）</label>
          <input id="audit-vendor-search" name={AUDIT_LOG_VENDOR_QUERY_PARAM} type="search" defaultValue={browse.query} maxLength={100} autoComplete="off" className={FIELD} />
        </div>
        <button type="submit" className="inline-flex min-h-11 items-center justify-center gap-2 rounded-md border border-border px-5 text-sm font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700">
          <Search size={16} aria-hidden="true" />
          搜尋商家
        </button>
      </form>
      <p role="status" className="text-sm text-slate-700">
        {browse.query ? `「${browse.query}」` : "全部商家"}第 {picker.page} 頁，列出 {picker.vendors.length} 家（每頁 {AUDIT_LOG_VENDOR_PAGE_SIZE} 家，依名稱排序）。
        {picker.hasNext ? "還有更多商家，請縮小搜尋或翻到下一頁。" : "已列出全部符合的商家。"}
      </p>
      {picker.hasPrev || picker.hasNext ? (
        <nav aria-label="商家清單分頁" className="flex flex-wrap gap-2">
          {picker.hasPrev ? <Link href={vendorBrowseHref(filters, browse, picker.page - 1)} prefetch={false} className={LINK_BUTTON}>上一頁商家</Link> : null}
          {picker.hasNext ? <Link href={vendorBrowseHref(filters, browse, picker.page + 1)} prefetch={false} className={LINK_BUTTON}>下一頁商家</Link> : null}
        </nav>
      ) : null}
    </div>
  );
}

function SearchForm({ filters, picker, browse }: { filters: AuditLogFilters; picker: VendorPicker; browse: AuditLogVendorBrowse }) {
  const selectedVendor = vendorValue(filters);
  const vendors = picker.vendors;
  const actionOptions = auditActionOptions();
  const unlistedAction = filters.action && !Object.hasOwn(AUDIT_ACTION_LABELS, filters.action) ? filters.action : null;
  return (
    <form method="get" action={AUDIT_LOGS_PATH} role="search" aria-label="查詢稽核紀錄" className="grid gap-4 rounded-lg border border-border bg-white p-5">
      {browse.query ? <input type="hidden" name={AUDIT_LOG_VENDOR_QUERY_PARAM} value={browse.query} /> : null}
      {browse.page > 1 ? <input type="hidden" name={AUDIT_LOG_VENDOR_PAGE_PARAM} value={browse.page} /> : null}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <div className="grid gap-1 lg:col-span-1">
          <label htmlFor="audit-search-vendor" className="text-sm font-semibold text-slate-800">商家（必填）</label>
          <select id="audit-search-vendor" name="vendor" defaultValue={selectedVendor} required className={FIELD}>
            <option value="">請選擇商家</option>
            <option value={AUDIT_LOG_PLATFORM_SCOPE}>平台層級紀錄（不屬於任何商家，含已刪除商家）</option>
            {filters.vendor?.kind === "vendor" && !vendors.some((vendor) => vendor.id === selectedVendor) ? (
              <option value={selectedVendor}>{picker.selectedName ?? `商家 ID：${selectedVendor}`}</option>
            ) : null}
            {vendors.map((vendor) => <option key={vendor.id} value={vendor.id}>{vendor.name}</option>)}
          </select>
        </div>
        <div className="grid gap-1">
          <label htmlFor="audit-search-from" className="text-sm font-semibold text-slate-800">開始日期（台灣時間）</label>
          <input id="audit-search-from" name="from" type="date" required defaultValue={filters.from} className={FIELD} />
        </div>
        <div className="grid gap-1">
          <label htmlFor="audit-search-to" className="text-sm font-semibold text-slate-800">結束日期（含當日）</label>
          <input id="audit-search-to" name="to" type="date" required defaultValue={filters.to} className={FIELD} />
        </div>
        <div className="grid gap-1">
          <label htmlFor="audit-search-action" className="text-sm font-semibold text-slate-800">動作（選填）</label>
          <select id="audit-search-action" name="action" defaultValue={filters.action ?? ""} className={FIELD}>
            <option value="">全部動作</option>
            {unlistedAction ? <option value={unlistedAction}>其他動作：{unlistedAction}</option> : null}
            {actionOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </div>
        <div className="grid gap-1">
          <label htmlFor="audit-search-actor" className="text-sm font-semibold text-slate-800">操作者（選填）</label>
          <input id="audit-search-actor" name="actor" type="search" defaultValue={filters.actor ?? ""} maxLength={200} autoComplete="off" placeholder="使用者 ID 或操作者標籤" className={FIELD} />
        </div>
        <div className="flex items-end">
          <button type="submit" className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-md bg-primary px-5 text-sm font-semibold text-white hover:bg-primary-dark focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700">
            <Search size={16} aria-hidden="true" />
            查詢
          </button>
        </div>
      </div>
      <p className="text-sm text-slate-600">
        時間範圍必填，預設最近 7 天，最長 {AUDIT_LOG_MAX_RANGE_DAYS} 天。每頁 {AUDIT_LOG_PAGE_SIZE} 筆，由新到舊。每次查詢與檢視詳情都會另外留下一筆稽核紀錄。
      </p>
    </form>
  );
}

function Snapshot({ title, value }: { title: string; value: unknown }) {
  return (
    <div className="grid gap-1">
      <h3 className="text-sm font-semibold text-slate-800">{title}</h3>
      {value === null || value === undefined ? (
        <p className="text-sm text-slate-600">沒有資料</p>
      ) : (
        <pre className="max-h-80 overflow-auto rounded-md bg-slate-50 p-3 text-xs leading-5 text-slate-800">{JSON.stringify(value, null, 2)}</pre>
      )}
    </div>
  );
}

function DetailPanel({ detail, closeHref }: { detail: AuditLogDetail; closeHref: string }) {
  return (
    <section id="audit-detail" aria-labelledby="audit-detail-title" className="grid gap-4 rounded-lg border border-blue-200 bg-white p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="audit-detail-title" className="text-base font-semibold text-slate-900">稽核詳情</h2>
        <Link href={closeHref} prefetch={false} className={LINK_BUTTON}>收合詳情</Link>
      </div>
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[8rem_1fr]">
        <dt className="font-semibold text-slate-700">時間</dt>
        <dd className="text-slate-900">{formatDateTime(detail.createdAt)}</dd>
        <dt className="font-semibold text-slate-700">商家</dt>
        <dd className="text-slate-900">{detail.vendorName ?? (detail.vendorId ? `商家 ID：${detail.vendorId}` : "平台層級")}</dd>
        <dt className="font-semibold text-slate-700">操作者</dt>
        <dd className="text-slate-900">{detail.actorDisplay}{detail.actorId ? <span className="ml-2 font-mono text-xs text-slate-600">使用者 ID：{detail.actorId}</span> : null}</dd>
        <dt className="font-semibold text-slate-700">動作</dt>
        <dd className="text-slate-900">{detail.actionLabel}<span className="ml-2 font-mono text-xs text-slate-600">{detail.action}</span></dd>
        <dt className="font-semibold text-slate-700">目標</dt>
        <dd className="text-slate-900">{detail.targetType}<span className="ml-2 font-mono text-xs text-slate-600">{detail.targetId}</span></dd>
        <dt className="font-semibold text-slate-700">完整 IP</dt>
        <dd className="font-mono text-slate-900">{detail.ipAddress ?? "—"}</dd>
      </dl>
      <p className="text-sm text-slate-600">變更前後只顯示允許的欄位；Email、電話、密碼、金鑰與其他未列入允許清單的欄位一律顯示為「[已遮蔽]」。</p>
      <div className="grid gap-4 lg:grid-cols-2">
        <Snapshot title="變更前" value={detail.before} />
        <Snapshot title="變更後" value={detail.after} />
      </div>
    </section>
  );
}

function ResultsTable({ rows, filters, cursorHrefFor }: { rows: AuditLogListRow[]; filters: AuditLogFilters; cursorHrefFor: (detailId: string) => string }) {
  return (
    <div className="relative overflow-x-auto rounded-lg border border-border bg-white">
      <table className="w-full min-w-[960px] text-left text-sm">
        <caption className="sr-only">稽核紀錄查詢結果</caption>
        <thead className="bg-slate-50 text-slate-700">
          <tr>
            <th scope="col" className="px-4 py-3 font-semibold">時間</th>
            <th scope="col" className="px-4 py-3 font-semibold">商家</th>
            <th scope="col" className="px-4 py-3 font-semibold">操作者</th>
            <th scope="col" className="px-4 py-3 font-semibold">動作</th>
            <th scope="col" className="px-4 py-3 font-semibold">目標</th>
            <th scope="col" className="px-4 py-3 font-semibold">IP（已遮罩）</th>
            <th scope="col" className="px-4 py-3 font-semibold"><span className="sr-only">詳情</span></th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((row) => (
            <tr key={row.id} className={filters.detailId === row.id ? "bg-blue-50" : undefined}>
              <td className="whitespace-nowrap px-4 py-3 text-slate-800">{formatDateTime(row.createdAt)}</td>
              <td className="min-w-40 px-4 py-3 text-slate-800 [overflow-wrap:anywhere]">{row.vendorName ?? (row.vendorId ? row.vendorId : "平台層級")}</td>
              <td className="min-w-28 px-4 py-3 text-slate-800 [overflow-wrap:anywhere]">{row.actorDisplay}</td>
              <td className="px-4 py-3 text-slate-800">
                {row.actionLabel}
                {row.actionLabel !== row.action ? <span className="block font-mono text-xs text-slate-600">{row.action}</span> : null}
              </td>
              <td className="px-4 py-3 text-slate-800">
                {row.targetType}
                <span className="block break-all font-mono text-xs text-slate-600">{row.targetId}</span>
              </td>
              <td className="whitespace-nowrap px-4 py-3 font-mono text-slate-800">{row.maskedIp}</td>
              <td className="whitespace-nowrap px-4 py-3">
                <Link href={cursorHrefFor(row.id)} prefetch={false} className="font-semibold text-primary hover:underline">
                  展開詳情<span className="sr-only">：{formatDateTime(row.createdAt)} {row.actionLabel}</span>
                </Link>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * WO-D5 平台稽核紀錄查詢：platform admins only (admin layout guard + the same
 * guard here) with an MFA verification from the last 15 minutes. Nothing is
 * read until a vendor scope and a bounded day range are present; each search
 * and each expanded entry is itself written to the audit log before it is shown.
 */
export default async function AdminAuditLogsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { user, session } = await requireFinanceAdmin();
  // Parsing is pure (no database): it only lets the MFA step-up return to the same search.
  const raw = await searchParams;
  const { filters, errors } = parseAuditLogSearchParams(raw);
  // Only browsing the vendor picker (no vendor chosen): show the form, read no audit rows.
  const browsingVendors = isAuditLogVendorBrowse(raw);
  const pristine = !raw || Object.keys(raw).length === 0 || browsingVendors;
  requireRecentMfa({ user, session }, { nextPath: auditLogReturnPath(filters, !pristine) });

  const db = getDb();
  // Sequential reads: the staging Transaction Pooler runs a single connection.
  const browse = parseAuditLogVendorBrowse(raw);
  const vendorList = await listAuditLogVendorOptions(db, browse);
  const chosen = filters.vendor?.kind === "vendor" ? filters.vendor.vendorId : null;
  const selectedName = chosen && !vendorList.vendors.some((vendor) => vendor.id === chosen) ? await getAuditLogVendorName(db, chosen) : null;
  const picker = { ...vendorList, selectedName };

  let result: Awaited<ReturnType<typeof searchAuditLogs>> | null = null;
  let detail: AuditLogDetail | null = null;
  let detailMissing = false;
  if (errors.length === 0 && !browsingVendors) {
    result = await searchAuditLogs(db, filters);
    await recordAuditLogSearch({ userId: user.id }, filters, result.rows.length);
    if (filters.detailId) {
      detail = await getAuditLogDetail(db, filters, filters.detailId);
      if (detail) await recordAuditLogDetailView({ userId: user.id }, detail);
      else detailMissing = true;
    }
  }

  const pageHref = (extra: { detailId?: string | null } = {}) => auditLogSearchHref(filters, { cursor: filters.cursor, detailId: extra.detailId });
  const visibleErrors = pristine ? [] : errors;

  return (
    <>
      <PageHeader
        title="稽核紀錄查詢"
        description="處理客訴或查核時，依商家與時間查詢誰在什麼時候做了什麼操作。列表只顯示遮罩後的 IP；展開單筆才會看到完整 IP 與變更前後的允許欄位。"
      />
      {/* grid-cols-1 keeps the wide result table scrolling in its own box, not the whole page. */}
      <div className="grid grid-cols-1 gap-5">
        <VendorFinder filters={filters} browse={browse} picker={picker} />
        <SearchForm filters={filters} picker={picker} browse={browse} />

        {visibleErrors.length > 0 ? (
          <div role="alert" className="rounded-md bg-red-50 px-4 py-3 text-sm text-red-800">
            <p className="font-semibold">沒有查詢：</p>
            <ul className="mt-1 list-disc pl-5">
              {visibleErrors.map((error) => <li key={error}>{ERROR_MESSAGES[error]}</li>)}
            </ul>
          </div>
        ) : null}

        {pristine ? (
          <p role="status" className="rounded-md bg-slate-50 px-4 py-3 text-sm text-slate-700">選擇商家與時間範圍後按「查詢」。沒有選商家時不會讀取任何紀錄。</p>
        ) : null}

        {detailMissing ? (
          <p role="alert" className="rounded-md bg-amber-50 px-4 py-3 text-sm text-amber-900">在目前的商家與時間範圍內找不到這筆紀錄，沒有顯示詳情。</p>
        ) : null}

        {detail ? <DetailPanel detail={detail} closeHref={pageHref()} /> : null}

        {result ? (
          result.rows.length === 0 ? (
            <EmptyState title="沒有符合條件的紀錄" description="可以放寬時間範圍、改選其他商家，或清除動作與操作者條件。" />
          ) : (
            <section aria-label="查詢結果" className="grid min-w-0 grid-cols-1 gap-3">
              <p className="text-sm text-slate-700">
                {filters.cursor ? "後續頁面" : "第一頁"}，本頁 {result.rows.length} 筆
              </p>
              <ResultsTable rows={result.rows} filters={filters} cursorHrefFor={(detailId) => `${pageHref({ detailId })}#audit-detail`} />
              {filters.cursor || result.nextCursor ? (
                <nav aria-label="稽核紀錄分頁" className="flex flex-wrap gap-2">
                  {filters.cursor ? <Link href={auditLogSearchHref(filters)} prefetch={false} className={LINK_BUTTON}>回到第一頁</Link> : null}
                  {result.nextCursor ? <Link href={auditLogSearchHref(filters, { cursor: result.nextCursor })} prefetch={false} className={LINK_BUTTON}>下一頁</Link> : null}
                </nav>
              ) : null}
            </section>
          )
        ) : null}
      </div>
    </>
  );
}
