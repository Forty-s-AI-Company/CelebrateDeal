import Link from "next/link";
import { Search } from "lucide-react";
import { createPlatformReferralPayoutBatchAction, recalculatePlatformReferralPayoutAction, recordPlatformReferralPayoutOutcomeAction, setPlatformReferralCodeActiveAction, setPlatformReferralVendorStopAction } from "@/app/actions/platform-referral-payout-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { Badge, Card, EmptyState, PageHeader } from "@/components/ui";
import {
  listReferredVendors,
  parseReferredVendorFilters,
  PLATFORM_REFERRAL_PAYOUTS_PATH,
  REFERRED_VENDOR_PAGE_SIZE,
  REFERRED_VENDOR_QUERY_MAX_LENGTH,
  REFERRED_VENDORS_ANCHOR,
  referredVendorsHref,
  type ReferredVendorFilters,
} from "@/lib/admin-referred-vendors";
import { PLATFORM_REFERRERS_PATH } from "@/lib/admin-platform-referrers";
import { requireFinanceAdmin } from "@/lib/auth";
import { statusLabel } from "@/lib/status-labels";
import { getDb } from "@/lib/db";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { GIVEN_UP_PLATFORM_SUBSCRIPTION_STATUSES } from "@/lib/platform-referral";
import { listPlatformReferralPayoutDifferences, type PlatformReferralPayoutDifference } from "@/lib/platform-referral-payout";
import { PLATFORM_REFERRAL_STOP_REASON_MAX_LENGTH } from "@/lib/platform-referral-vendor-stop";

/** Newest self-serve codes shown on this page; older ones are still enforced, just not listed. */
const SELF_SERVE_CODE_LIST_LIMIT = 200;

async function loadSelfServeReferralCodes() {
  return getDb().platformReferralCode.findMany({
    where: { selfServeOwnerUserId: { not: null } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: SELF_SERVE_CODE_LIST_LIMIT,
    select: {
      id: true,
      code: true,
      isActive: true,
      createdAt: true,
      owner: { select: { email: true, status: true } },
      _count: { select: { attributions: { where: { subscription: { status: { notIn: [...GIVEN_UP_PLATFORM_SUBSCRIPTION_STATUSES] } } } } } },
    },
  });
}

type SelfServeReferralCodeRow = Awaited<ReturnType<typeof loadSelfServeReferralCodes>>[number];

function SelfServeReferralCodes({ codes }: { codes: SelfServeReferralCodeRow[] }) {
  return (
    <Card className="mb-6 overflow-x-auto p-0">
      <div className="px-5 pt-5">
        <h2 className="font-semibold text-slate-950">自助推薦碼</h2>
        <p className="mt-1 text-sm text-slate-500">
          使用者自己在「推薦朋友」頁取得的推薦碼（最新 {SELF_SERVE_CODE_LIST_LIMIT} 組）。停用後不再記錄新點擊與新歸因，被推薦商家之後付的月費也不再產生佣金；擁有者帳號停用時也一樣，且不再產生任何新佣金。已記帳的佣金不會變動，撥款前仍要人工核對。
        </p>
      </div>
      {codes.length === 0 ? (
        <p className="px-5 py-5 text-sm text-slate-500">還沒有使用者取得自助推薦碼。</p>
      ) : (
        <table className="mt-4 w-full min-w-[880px] text-sm">
          <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500"><tr><th className="px-5 py-3">推薦碼</th><th className="px-5 py-3">擁有者 Email</th><th className="px-5 py-3">建立時間</th><th className="px-5 py-3">狀態</th><th className="px-5 py-3">歸因數</th><th className="px-5 py-3">操作</th></tr></thead>
          <tbody className="divide-y divide-border">
            {codes.map((code) => (
              <tr key={code.id} className="align-top">
                <td className="px-5 py-4 font-mono font-semibold text-slate-950">{code.code}</td>
                <td className="px-5 py-4 text-slate-700">{code.owner.email}</td>
                <td className="px-5 py-4 text-slate-500">{formatDateTime(code.createdAt)}</td>
                <td className="px-5 py-4">
                  <span className="flex flex-wrap gap-1">
                    <Badge tone={code.isActive ? "green" : "gray"}>{code.isActive ? "啟用中" : "已停用"}</Badge>
                    {code.owner.status !== "active" ? <Badge tone="orange">擁有者帳號已停用</Badge> : null}
                  </span>
                </td>
                <td className="px-5 py-4 tabular-nums text-slate-700">{code._count.attributions}</td>
                <td className="px-5 py-4">
                  <form action={setPlatformReferralCodeActiveAction}>
                    <CsrfField />
                    <input type="hidden" name="id" value={code.id} />
                    <input type="hidden" name="active" value={code.isActive ? "false" : "true"} />
                    {code.isActive ? (
                      <FormSubmitButton pendingChildren="停用中…" pendingMessage="正在停用這組自助推薦碼，請勿重複送出。" confirmDestructive confirmMessage={`確認停用推薦碼 ${code.code}？停用後朋友點連結不會再記錄推薦，被推薦商家之後的月費也不再產生佣金；已記帳的佣金不受影響。`} className="h-9 rounded-md bg-cta px-3 text-xs font-semibold text-white hover:bg-cta-dark">停用</FormSubmitButton>
                    ) : (
                      <FormSubmitButton pendingChildren="啟用中…" pendingMessage="正在重新啟用這組自助推薦碼，請勿重複送出。" confirmMessage={`確認重新啟用推薦碼 ${code.code}？`} className="h-9 rounded-md bg-primary px-3 text-xs font-semibold text-white hover:bg-primary-dark">重新啟用</FormSubmitButton>
                    )}
                  </form>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

const PAGE_LINK_CLASS = "inline-flex min-h-11 items-center rounded-md border border-border px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700";

/** Searches the whole referred vendor list on the server; a GET form, so it only navigates. */
function ReferredVendorSearch({ query }: { query: string }) {
  return (
    <form method="get" action={`${PLATFORM_REFERRAL_PAYOUTS_PATH}#${REFERRED_VENDORS_ANCHOR}`} role="search" aria-label="搜尋被推薦商家" className="mt-4 grid gap-2">
      <label htmlFor="referred-vendor-search" className="text-sm font-semibold text-slate-800">搜尋商家名稱、網址代稱，或推薦人姓名、Email、推薦碼</label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <input id="referred-vendor-search" name="q" type="search" defaultValue={query} maxLength={REFERRED_VENDOR_QUERY_MAX_LENGTH} autoComplete="off" className="h-11 w-full rounded-md border border-border bg-white px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700 sm:max-w-md" />
        <button type="submit" className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-md border border-border px-5 text-sm font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700">
          <Search size={16} aria-hidden="true" />
          搜尋商家
        </button>
      </div>
      {query ? <Link href={referredVendorsHref()} className="justify-self-start text-sm font-semibold text-primary hover:underline">清除搜尋條件</Link> : null}
    </form>
  );
}

/** Keeps the search and page after a stop / resume; the action builds the URL from a fixed path. */
function ReferredVendorListFields({ filters }: { filters: ReferredVendorFilters }) {
  return (
    <>
      {filters.query ? <input type="hidden" name="listQuery" value={filters.query} /> : null}
      {filters.page > 1 ? <input type="hidden" name="listPage" value={filters.page} /> : null}
    </>
  );
}

function ReferredVendors({ list, query, feedback, failure }: { list: Awaited<ReturnType<typeof listReferredVendors>>; query: string; feedback: string | null; failure: string | null }) {
  const { rows, total, page, pageCount } = list;
  const filters = { query, page };
  return (
    <Card className="mb-6 overflow-x-auto p-0">
      <div className="px-5 pt-5">
        <h2 id={REFERRED_VENDORS_ANCHOR} className="scroll-mt-6 font-semibold text-slate-950">被推薦商家</h2>
        {/* Shown here, not at the top of the page: the redirect goes to this heading. */}
        {failure ? <p className="mt-3 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">{failure}</p> : null}
        {feedback ? <p className="mt-3 rounded-md bg-green-50 px-3 py-2 text-sm text-green-800" role="status">{feedback}</p> : null}
        <p className="mt-1 text-sm text-slate-500">
          停止中的商家排最前面。只想停一家時用這裡，不要停用整組推薦碼；停止後這家商家的付款不再產生推薦佣金，已記帳的佣金與出款不會變動。停止原因只有平台管理員看得到。
        </p>
        <details className="mt-2 text-sm text-slate-600">
          <summary className="cursor-pointer py-3 font-semibold text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700">恢復前要注意什麼</summary>
          <ul className="list-disc space-y-1 pl-5">
            <li>恢復後，只有之後新建立的結帳付款才產生佣金，停止期間的月份不補發。看的是建立結帳的時間，不是金流通知的付款時間。</li>
            <li>還沒第一次付款的商家要特別小心：恢復前就建立的結帳（包括停止前開好、商家之後重選同一方案時沿用的那筆）付款後不計佣金，之後續費也不計。</li>
            <li>商家改選另一個方案，或舊結帳付款失敗後再選方案，才會建立新結帳。</li>
            <li>新結帳還要符合推薦條件：點推薦連結後 30 天內、推薦碼啟用中、推薦人帳號正常，且推薦人不是這家商家的擁有者、管理員或財務協作者。</li>
          </ul>
        </details>
        <ReferredVendorSearch query={query} />
        <p role="status" className="mt-3 text-sm text-slate-600">
          {query ? `符合「${query}」的商家` : "被推薦商家"}共 {total} 家{pageCount > 1 ? `，每頁 ${REFERRED_VENDOR_PAGE_SIZE} 家，目前第 ${page} 頁` : ""}。
        </p>
      </div>
      {rows.length === 0 ? (
        <p className="px-5 py-5 text-sm text-slate-500">{query ? "找不到符合的被推薦商家。請換個關鍵字，或清除搜尋條件。" : "還沒有透過平台推薦選方案的商家。"}</p>
      ) : (
        <table className="mt-4 w-full min-w-[720px] text-sm">
          <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500"><tr><th className="px-4 py-3">商家</th><th className="px-4 py-3">推薦碼／推薦人 Email</th><th className="px-4 py-3">選方案時間</th><th className="px-4 py-3">推薦佣金</th><th className="px-4 py-3">操作</th></tr></thead>
          <tbody className="divide-y divide-border">
            {rows.map((row) => {
              const vendor = { id: row.vendorId, name: row.vendorName };
              const stopped = row.stoppedAt !== null && row.resumedAt === null;
              return (
                <tr key={vendor.id} className="align-top">
                  <td className="px-4 py-4 [overflow-wrap:anywhere]"><p className="font-semibold text-slate-950">{vendor.name}</p><p className="mt-1 text-xs text-slate-500 [overflow-wrap:anywhere]">{row.vendorSlug}</p></td>
                  <td className="px-4 py-4 text-slate-700 [overflow-wrap:anywhere]"><p className="font-mono">{row.codeSnapshot ?? "—"}</p><p className="mt-1 text-xs text-slate-500">{row.ownerEmail ?? "—"}</p></td>
                  <td className="px-4 py-4 text-slate-500">{row.selectedAt ? formatDateTime(row.selectedAt) : "—"}</td>
                  <td className="px-4 py-4">
                    <Badge tone={stopped ? "orange" : "green"}>{stopped ? "已停止" : "照常"}</Badge>
                    {row.stoppedAt && stopped ? (
                      <p className="mt-1 max-w-xs break-words text-xs text-slate-500">{formatDateTime(row.stoppedAt)} 停止：{row.stopReason}</p>
                    ) : row.resumedAt ? (
                      <p className="mt-1 text-xs text-slate-500">{formatDateTime(row.resumedAt)} 恢復</p>
                    ) : null}
                  </td>
                  <td className="w-52 px-4 py-4">
                    {stopped ? (
                      <form action={setPlatformReferralVendorStopAction}>
                        <CsrfField />
                        <input type="hidden" name="vendorId" value={vendor.id} />
                        <input type="hidden" name="mode" value="resume" />
                        <ReferredVendorListFields filters={filters} />
                        <FormSubmitButton pendingChildren="恢復中…" pendingMessage="正在恢復這家商家的平台推薦佣金，請勿重複送出。" confirmMessage={`確認恢復「${vendor.name}」的平台推薦佣金？只有恢復之後才新建立的結帳付款會產生佣金，停止期間的月份不補發；恢復前就建立的結帳之後付款也不計；還沒付款的商家要改選另一個方案（或舊結帳付款失敗後再選），而且推薦連結點擊仍在 30 天內，才會記到推薦。`} className="h-9 rounded-md bg-primary px-3 text-xs font-semibold text-white hover:bg-primary-dark">恢復</FormSubmitButton>
                      </form>
                    ) : (
                      <form action={setPlatformReferralVendorStopAction} className="grid w-44 gap-2">
                        <CsrfField />
                        <input type="hidden" name="vendorId" value={vendor.id} />
                        <input type="hidden" name="mode" value="stop" />
                        <ReferredVendorListFields filters={filters} />
                        <input name="reason" required maxLength={PLATFORM_REFERRAL_STOP_REASON_MAX_LENGTH} placeholder="停止原因（必填）" aria-label={`停止「${vendor.name}」推薦佣金的原因`} className="h-9 w-full rounded-md border border-border px-2 text-xs" />
                        <FormSubmitButton pendingChildren="停止中…" pendingMessage="正在停止這家商家的平台推薦佣金，請勿重複送出。" confirmDestructive confirmMessage={`確認停止「${vendor.name}」的平台推薦佣金？之後這家商家的付款都不再產生推薦佣金，推薦人的其他商家不受影響；已記帳的佣金與出款不會變動。`} className="h-9 rounded-md bg-cta px-3 text-xs font-semibold text-white hover:bg-cta-dark">停止推薦佣金</FormSubmitButton>
                      </form>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {pageCount > 1 ? (
        <nav aria-label="被推薦商家分頁" className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-3 text-sm text-slate-600">
          <span>第 {page} 頁，共 {pageCount} 頁</span>
          <span className="flex gap-2">
            {page > 1 ? <Link href={referredVendorsHref({ query, page: page - 1 })} className={PAGE_LINK_CLASS}>上一頁</Link> : null}
            {page < pageCount ? <Link href={referredVendorsHref({ query, page: page + 1 })} className={PAGE_LINK_CLASS}>下一頁</Link> : null}
          </span>
        </nav>
      ) : null}
    </Card>
  );
}

/** Newest months first; more than this many changed payouts at once needs a person to look anyway. */
const PAYOUT_DIFFERENCE_LIMIT = 200;

/**
 * A21-03: payouts whose commission ledger changed after they were batched,
 * paid or voided. New batches never change them; only a batched one can be
 * recalculated, late commission of a paid one goes into a later month's payout
 * (A22-05), and nothing is taken back automatically.
 */
function PayoutDifferences({ rows }: { rows: PlatformReferralPayoutDifference[] }) {
  if (rows.length === 0) return null;
  return (
    <Card className="mb-6 overflow-x-auto p-0">
      <div className="px-5 pt-5">
        <h2 className="font-semibold text-slate-950">金額和佣金帳目不同的出款</h2>
        <p className="mt-1 text-sm text-slate-500">
          進批次或出款之後有退款、拒付或新佣金，出款金額和目前的佣金帳目對不上。建立批次時不會更改這些出款，其他推薦人照常；已出款後補上的佣金會併入之後月份的出款。最多列出 {PAYOUT_DIFFERENCE_LIMIT} 筆，月份新的在前。
        </p>
      </div>
      <table className="mt-4 w-full min-w-[760px] text-sm">
        <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500"><tr><th className="px-4 py-3">月份／狀態</th><th className="px-4 py-3">推薦人</th><th className="px-4 py-3">出款金額</th><th className="px-4 py-3">目前帳目</th><th className="px-4 py-3">差額</th><th className="px-4 py-3">怎麼處理</th></tr></thead>
        <tbody className="divide-y divide-border">
          {rows.map((row) => (
            <tr key={row.payoutId} className="align-top">
              <td className="px-4 py-4"><p className="font-semibold text-slate-950">{row.monthKey}</p><Badge tone={statusTone(row.status)}>{statusLabel("finance", row.status)}</Badge></td>
              <td className="px-4 py-4 [overflow-wrap:anywhere]"><p className="font-semibold text-slate-950">{row.ownerName}</p><p className="mt-1 text-xs text-slate-500">{row.ownerEmail}</p></td>
              <td className="px-4 py-4 tabular-nums text-slate-700">{formatCurrency(row.payoutAmountCents)}</td>
              <td className="px-4 py-4 tabular-nums text-slate-700">{formatCurrency(row.ledgerAmountCents)}</td>
              <td className="px-4 py-4 font-semibold tabular-nums text-slate-950">{formatCurrency(row.differenceCents)}</td>
              <td className="px-4 py-4 text-slate-600">
                {row.status === "batched" ? (
                  <form action={recalculatePlatformReferralPayoutAction}>
                    <CsrfField />
                    <input type="hidden" name="id" value={row.payoutId} />
                    <FormSubmitButton pendingChildren="重算中…" pendingMessage="正在依目前的佣金帳目重算這筆出款，請勿重複送出。" confirmMessage={`確認重算 ${row.ownerName} ${row.monthKey} 的出款？金額會從 ${formatCurrency(row.payoutAmountCents)} 改成 ${formatCurrency(row.ledgerAmountCents)}，並移出目前的批次。${row.ledgerAmountCents > 0 ? "下次建立批次時會再收進去。" : "因為已沒有應付金額，這筆會直接結案。"}`} className="min-h-11 rounded-md bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-dark">重算這筆</FormSubmitButton>
                  </form>
                ) : row.status === "paid" ? (
                  row.differenceCents < 0 ? "已出款，之後佣金被沖回，等於多付。系統不會自動追回，請人工處理。" : "已出款，之後又有新佣金。差額會併入下一個還沒進批次的月份。"
                ) : "已作廢，之後又有新佣金。系統不會自動補付，請人工確認。"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

const GENERIC_ERROR_MESSAGE = "平台推薦出款操作未完成，請重新整理後依目前狀態處理。";
/** Only these fixed codes get their own text; anything else in ?error= shows the generic one. */
const ERROR_MESSAGES = new Map<string, string>([
  ["ledger_changed", "進批次後有退款或拒付，出款金額和目前的佣金帳目不同，請先重算這筆。沒有記錄出款或作廢。"],
  ["ledger_unchanged", "出款金額和目前的佣金帳目相同，不需要重算。"],
  ["month_not_ended", "這個月份還沒結束（以 UTC 計算，台灣時間要到下個月 1 日早上 8 點），不能建立出款批次。"],
  ["nothing_to_batch", "這個月份沒有可以進批次的出款。金額和佣金帳目不同的出款不會進批次；頁面上若列出這類出款，請先重算。"],
  ["invalid_vendor_stop", `停止推薦佣金要填寫原因（最多 ${PLATFORM_REFERRAL_STOP_REASON_MAX_LENGTH} 字）。`],
  ["vendor_not_referred", "找不到這家有平台推薦紀錄的商家，沒有做任何變更。"],
  ["vendor_already_stopped", "這家商家已經是停止狀態，原因沒有變更。"],
  ["vendor_not_stopped", "這家商家目前沒有停止推薦佣金，沒有做任何變更。"],
  ["vendor_conflict", "停止／恢復沒有完成，請重新整理後依目前狀態處理。"],
]);
/** Failures of stop / resume: shown under the list heading, where the redirect lands. */
const REFERRED_VENDOR_ERRORS = new Set(["invalid_vendor_stop", "vendor_not_referred", "vendor_already_stopped", "vendor_not_stopped", "vendor_conflict"]);
/** Fixed codes for ?status=; anything else shows nothing. */
const STATUS_MESSAGES = new Map<string, string>([
  ["vendor_stopped", "已停止這家商家的平台推薦佣金。停止中的商家排在清單最前面。"],
  ["vendor_resumed", "已恢復這家商家的平台推薦佣金，之後新建立的結帳付款才會計算。"],
]);

/** Shown at the top of the page, unlike the stop / resume messages. */
const PAYOUT_STATUS_MESSAGES = new Map<string, string>([
  ["payout_recalculated", "已依目前的佣金帳目重算，並移出原本的批次。還有應付金額的，下次建立批次時會再收進去；沒有應付金額的已直接結案。"],
]);

/** Voiding cancels the month's own commission only; what it carried for earlier months is still owed (A22-05). */
function carriedVoidNote(adjustmentAmountCents: number) {
  return adjustmentAmountCents > 0 ? `其中補前期差額 ${formatCurrency(adjustmentAmountCents)} 會在下次建立批次時再出現。` : "";
}

function statusTone(status: string) {
  if (status === "paid") return "green" as const;
  if (status === "void") return "orange" as const;
  if (status === "batched") return "blue" as const;
  return "gray" as const;
}

export default async function AdminPlatformReferralPayoutsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireFinanceAdmin();
  const params = await searchParams;
  const error = Array.isArray(params.error) ? params.error[0] : params.error;
  const status = Array.isArray(params.status) ? params.status[0] : params.status;
  const vendorFilters = parseReferredVendorFilters(params);
  // Staging's Transaction Pooler has one connection: concurrent queries on
  // this page hit Prisma P2024 (pool timeout), and a page that does not load
  // also blocks stop / resume / payout work. Read in order (review A8 MINOR-2,
  // same as /admin/billing/dashboard).
  const payouts = await getDb().platformReferralPayout.findMany({
    orderBy: [{ monthKey: "desc" }, { createdAt: "desc" }],
    include: { owner: true, payoutBatch: true },
  });
  const differences = await listPlatformReferralPayoutDifferences(getDb(), { limit: PAYOUT_DIFFERENCE_LIMIT });
  const changedPayoutIds = new Set(differences.map((row) => row.payoutId));
  const selfServeCodes = await loadSelfServeReferralCodes();
  const referredVendors = await listReferredVendors(getDb(), vendorFilters);
  const open = payouts.filter((payout) => payout.status === "pending" || payout.status === "batched");
  const openAmount = open.reduce((sum, payout) => sum + payout.finalAmountCents, 0);

  return (
    <>
      <PageHeader
        title="平台推薦應付款"
        description="按只增不改的平台推薦帳目彙整推薦人應付金額；批次／已付款只代表本機人工結果，不代表銀行、KYC、稅務或外部轉帳已完成。"
      />
      <p className="mb-6"><Link href={PLATFORM_REFERRERS_PATH} className={PAGE_LINK_CLASS}>推薦人等級與個別約定</Link></p>
      {error && !REFERRED_VENDOR_ERRORS.has(error) ? <p className="mb-6 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">{ERROR_MESSAGES.get(error) ?? GENERIC_ERROR_MESSAGE}</p> : null}
      {!error && status && PAYOUT_STATUS_MESSAGES.has(status) ? <p className="mb-6 rounded-md bg-green-50 px-3 py-2 text-sm text-green-800" role="status">{PAYOUT_STATUS_MESSAGES.get(status)}</p> : null}
      <div className="mb-6 grid gap-4 md:grid-cols-3">
        <Card><p className="text-sm font-medium text-slate-500">待處理筆數</p><p className="mt-2 text-3xl font-bold text-slate-950">{open.length}</p></Card>
        <Card><p className="text-sm font-medium text-slate-500">待處理金額</p><p className="mt-2 text-3xl font-bold text-slate-950">{formatCurrency(openAmount)}</p></Card>
        <Card><p className="text-sm font-medium text-slate-500">資料邊界</p><p className="mt-2 text-sm text-slate-600">人工覆核與出款編號；不讀取也不保存銀行帳號密碼。</p></Card>
      </div>

      <PayoutDifferences rows={differences} />

      <Card className="mb-6">
        <h2 className="font-semibold text-slate-950">建立本機出款批次</h2>
        <p className="mt-1 text-sm text-slate-500">只同步只增不改的帳目與建立人工覆核批次，不會呼叫銀行或付款服務。只能選已經結束的月份。</p>
        <form action={createPlatformReferralPayoutBatchAction} className="mt-4 flex flex-wrap gap-2">
          <CsrfField />
          <input name="monthKey" required pattern="[0-9]{4}-(0[1-9]|1[0-2])" placeholder="2026-07" className="h-10 rounded-md border border-border px-3 text-sm" />
          <input name="batchNumber" required maxLength={120} placeholder="PRP-202607-001" className="h-10 w-48 rounded-md border border-border px-3 text-sm" />
          <FormSubmitButton pendingChildren="建立中…" pendingMessage="正在同步平台推薦帳目並建立出款批次，請勿重複送出。" className="h-10 rounded-md bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-dark">建立批次</FormSubmitButton>
        </form>
      </Card>

      <SelfServeReferralCodes codes={selfServeCodes} />

      <ReferredVendors list={referredVendors} query={vendorFilters.query} feedback={!error && status ? STATUS_MESSAGES.get(status) ?? null : null} failure={error && REFERRED_VENDOR_ERRORS.has(error) ? ERROR_MESSAGES.get(error) ?? null : null} />

      {payouts.length === 0 ? (
        <EmptyState title="尚無平台推薦應付款" description="先同步平台推薦佣金帳目，系統才會建立 推薦人與月份的彙總資料。" />
      ) : (
        <Card className="overflow-x-auto p-0">
          <table className="w-full min-w-[1080px] text-sm">
            <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500"><tr><th className="px-5 py-3">月份</th><th className="px-5 py-3">推薦人</th><th className="px-5 py-3">金額</th><th className="px-5 py-3">批次</th><th className="px-5 py-3">狀態</th><th className="px-5 py-3">出款結果</th><th className="px-5 py-3">操作</th></tr></thead>
            <tbody className="divide-y divide-border">
              {payouts.map((payout) => (
                <tr key={payout.id} className="align-top hover:bg-slate-50/70">
                  <td className="px-5 py-4"><p className="font-semibold text-slate-950">{payout.monthKey}</p><p className="mt-1 text-xs text-slate-500">{formatDateTime(payout.createdAt)}</p></td>
                  <td className="px-5 py-4"><p className="font-semibold text-slate-950">{payout.owner.name}</p><p className="mt-1 text-xs text-slate-500">{payout.owner.email}</p></td>
                  <td className="px-5 py-4 font-bold text-slate-950">{formatCurrency(payout.finalAmountCents)}{payout.adjustmentAmountCents > 0 ? <p className="mt-1 text-xs font-normal text-slate-500">含補前期差額 {formatCurrency(payout.adjustmentAmountCents)}</p> : null}</td>
                  <td className="px-5 py-4 text-slate-500">{payout.payoutBatch?.batchNumber ?? "-"}</td>
                  <td className="px-5 py-4"><Badge tone={statusTone(payout.status)}>{statusLabel("finance", payout.status)}</Badge></td>
                  <td className="px-5 py-4 text-slate-500">{payout.outcomeReference ?? payout.outcomeReason ?? "-"}</td>
                  <td className="px-5 py-4">
                    {payout.status === "batched" && changedPayoutIds.has(payout.id) ? (
                      <p className="max-w-xs text-xs text-orange-700">進批次後佣金帳目有變動，請先在上方清單重算這筆。</p>
                    ) : payout.status === "batched" ? (
                      <div className="grid gap-2">
                        <form action={recordPlatformReferralPayoutOutcomeAction} className="flex flex-wrap gap-2"><CsrfField /><input type="hidden" name="id" value={payout.id} /><input type="hidden" name="status" value="paid" /><input name="outcomeReference" required maxLength={200} placeholder="人工出款編號" className="h-9 w-40 rounded-md border border-border px-2 text-xs" /><FormSubmitButton pendingChildren="記錄中…" pendingMessage="正在記錄平台推薦出款已付款結果，請勿重複送出。" confirmMessage="確認人工出款已完成，並將這筆平台推薦出款標記為已付款？" className="h-9 rounded-md bg-emerald-700 px-3 text-xs font-semibold text-white hover:bg-emerald-800">記錄已付款</FormSubmitButton></form>
                        <form action={recordPlatformReferralPayoutOutcomeAction} className="flex flex-wrap gap-2"><CsrfField /><input type="hidden" name="id" value={payout.id} /><input type="hidden" name="status" value="void" /><input name="outcomeReason" required maxLength={500} placeholder="作廢原因" className="h-9 w-40 rounded-md border border-border px-2 text-xs" /><FormSubmitButton pendingChildren="作廢中…" pendingMessage="正在作廢平台推薦出款並寫入沖回紀錄，請勿重複送出。" confirmDestructive confirmMessage={`確認作廢這筆平台推薦出款？系統會依只增不改的帳目寫入沖回紀錄。${carriedVoidNote(payout.adjustmentAmountCents)}`} className="h-9 rounded-md bg-cta px-3 text-xs font-semibold text-white hover:bg-cta-dark">記錄作廢</FormSubmitButton></form>
                      </div>
                    ) : payout.status === "pending" ? (
                      <form action={recordPlatformReferralPayoutOutcomeAction} className="flex flex-wrap gap-2"><CsrfField /><input type="hidden" name="id" value={payout.id} /><input type="hidden" name="status" value="void" /><input name="outcomeReason" required maxLength={500} placeholder="作廢原因" className="h-9 w-40 rounded-md border border-border px-2 text-xs" /><FormSubmitButton pendingChildren="作廢中…" pendingMessage="正在作廢待批次的平台推薦出款，請勿重複送出。" confirmDestructive confirmMessage={`確認作廢這筆尚未批次的平台推薦出款？${carriedVoidNote(payout.adjustmentAmountCents)}`} className="h-9 rounded-md bg-cta px-3 text-xs font-semibold text-white hover:bg-cta-dark">記錄作廢</FormSubmitButton></form>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </>
  );
}
