import Link from "next/link";
import { Search } from "lucide-react";
import { endPlatformReferralTermsAction, setPlatformReferralTermsAction } from "@/app/actions/platform-referral-terms-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { Badge, Card, PageHeader } from "@/components/ui";
import { listPlatformReferrers, PLATFORM_REFERRER_PAGE_SIZE, PLATFORM_REFERRERS_PATH, platformReferrersHref, type PlatformReferrerRow } from "@/lib/admin-platform-referrers";
import { parseReferredVendorFilters, PLATFORM_REFERRAL_PAYOUTS_PATH, REFERRED_VENDOR_QUERY_MAX_LENGTH, type ReferredVendorFilters } from "@/lib/admin-referred-vendors";
import { requireFinanceAdmin } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { formatCurrency, formatDateTime } from "@/lib/format";
import {
  formatReferralCommissionRate,
  formatReferralDiscount,
  PLATFORM_REFERRAL_MAX_COMMISSION_RATE_BPS,
  PLATFORM_REFERRAL_MAX_DISCOUNT_BPS,
  PLATFORM_REFERRAL_MIN_NEGOTIATED_COMMISSION_RATE_BPS,
  platformReferralTierById,
} from "@/lib/platform-referral-program";
import { PLATFORM_REFERRAL_TERMS_REASON_MAX_LENGTH } from "@/lib/platform-referral-terms";

const FOCUS_CLASS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700";
const INPUT_CLASS = `h-11 w-full rounded-md border border-border bg-white px-3 text-sm font-normal text-slate-950 ${FOCUS_CLASS}`;
const PAGE_LINK_CLASS = `inline-flex min-h-11 items-center rounded-md border border-border px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50 ${FOCUS_CLASS}`;
const LABEL_CLASS = "grid gap-1 text-xs font-semibold text-slate-700";

const MAX_DISCOUNT_PERCENT = PLATFORM_REFERRAL_MAX_DISCOUNT_BPS / 100;
const MIN_COMMISSION_PERCENT = PLATFORM_REFERRAL_MIN_NEGOTIATED_COMMISSION_RATE_BPS / 100;
const MAX_COMMISSION_PERCENT = PLATFORM_REFERRAL_MAX_COMMISSION_RATE_BPS / 100;

/** Fixed codes for ?error= and ?status=; anything else shows the generic text or nothing. */
const ERROR_MESSAGES = new Map<string, string>([
  ["invalid_discount", `折扣要填 0 到 ${MAX_DISCOUNT_PERCENT} 的整數，沒有做任何變更。`],
  ["invalid_rate", `佣金比例要填 ${MIN_COMMISSION_PERCENT} 到 ${MAX_COMMISSION_PERCENT} 的整數，沒有做任何變更。`],
  ["invalid_reason", `要填寫原因（最多 ${PLATFORM_REFERRAL_TERMS_REASON_MAX_LENGTH} 字），沒有做任何變更。`],
  ["not_referrer", "找不到這位有自助推薦碼的推薦人，沒有做任何變更。"],
  ["conflict", "這位推薦人的約定剛被其他人變更，請看過目前的內容再操作。"],
]);
const STATUS_MESSAGES = new Map<string, string>([
  ["terms_set", "已儲存個別約定。折扣立即生效，佣金比例從下個月 1 日開始。"],
  ["terms_ended", "已結束個別約定。折扣立即回到等級，佣金比例從下個月 1 日回到等級。"],
]);

function HiddenFields({ row, filters }: { row: PlatformReferrerRow; filters: ReferredVendorFilters }) {
  return (
    <>
      <CsrfField />
      <input type="hidden" name="ownerUserId" value={row.ownerUserId} />
      <input type="hidden" name="expectedTermsId" value={row.terms?.id ?? ""} />
      {filters.query ? <input type="hidden" name="listQuery" value={filters.query} /> : null}
      {filters.page > 1 ? <input type="hidden" name="listPage" value={filters.page} /> : null}
    </>
  );
}

function TermsForms({ row, filters }: { row: PlatformReferrerRow; filters: ReferredVendorFilters }) {
  if (!row.level) return <p className="text-xs text-slate-600">沒有自助推薦碼，不能設定個別約定。</p>;
  return (
    <details className="group">
      <summary className={`inline-flex min-h-11 cursor-pointer items-center rounded-md border border-border px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50 ${FOCUS_CLASS}`}>
        {row.terms ? "修改或結束個別約定" : "設定個別約定"}
      </summary>
      <form action={setPlatformReferralTermsAction} className="mt-3 grid gap-3">
        <HiddenFields row={row} filters={filters} />
        <div className="grid grid-cols-2 gap-3">
          <label className={LABEL_CLASS}>
            朋友第一期折扣（%）
            <input name="discountPercent" type="number" inputMode="numeric" required min={0} max={MAX_DISCOUNT_PERCENT} step={1} defaultValue={row.terms ? row.terms.discountBps / 100 : ""} className={INPUT_CLASS} />
          </label>
          <label className={LABEL_CLASS}>
            推薦人佣金（%）
            <input name="commissionPercent" type="number" inputMode="numeric" required min={MIN_COMMISSION_PERCENT} max={MAX_COMMISSION_PERCENT} step={1} defaultValue={row.terms ? row.terms.commissionRateBps / 100 : ""} className={INPUT_CLASS} />
          </label>
        </div>
        <label className={LABEL_CLASS}>
          原因
          <input name="reason" required maxLength={PLATFORM_REFERRAL_TERMS_REASON_MAX_LENGTH} className={INPUT_CLASS} />
        </label>
        <p className="text-xs leading-5 text-slate-600">折扣最多 {MAX_DISCOUNT_PERCENT}%，填 5 代表打 95 折，立即生效；佣金最多 {MAX_COMMISSION_PERCENT}%，從下個月 1 日開始。</p>
        <FormSubmitButton pendingChildren="儲存中…" pendingMessage="正在儲存個別約定，請勿重複送出。" confirmMessage={`確認儲存「${row.name}」的個別約定？折扣立即生效，佣金比例從下個月 1 日開始；已記帳的佣金不會變動。`} className="min-h-11 rounded-md bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-dark">儲存個別約定</FormSubmitButton>
      </form>
      {row.terms ? (
        <form action={endPlatformReferralTermsAction} className="mt-4 grid gap-3 border-t border-border pt-4">
          <HiddenFields row={row} filters={filters} />
          <label className={LABEL_CLASS}>
            結束原因
            <input name="reason" required maxLength={PLATFORM_REFERRAL_TERMS_REASON_MAX_LENGTH} className={INPUT_CLASS} />
          </label>
          <FormSubmitButton pendingChildren="結束中…" pendingMessage="正在結束個別約定，請勿重複送出。" confirmDestructive confirmMessage={`確認結束「${row.name}」的個別約定？折扣立即回到等級，佣金比例從下個月 1 日回到等級；已記帳的佣金不會變動。`} className="min-h-11 rounded-md bg-cta px-4 text-sm font-semibold text-white hover:bg-cta-dark">結束個別約定</FormSubmitButton>
        </form>
      ) : null}
    </details>
  );
}

function Referrer({ row, filters }: { row: PlatformReferrerRow; filters: ReferredVendorFilters }) {
  const { level, terms } = row;
  return (
    <li className="grid gap-4 py-5 last:pb-0 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_20rem]">
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <h2 className="font-semibold text-slate-950">{row.name}</h2>
        <p className="mt-0.5 text-sm text-slate-600">{row.email}</p>
        <p className="mt-2 flex flex-wrap gap-1">
          {terms ? <Badge tone="blue">個別約定</Badge> : null}
          {row.accountStatus !== "active" ? <Badge tone="orange">帳號已停用</Badge> : null}
        </p>
        <ul className="mt-2 grid gap-1 text-xs text-slate-600">
          {row.codes.map((code) => (
            <li key={code.code}><span className="font-mono text-slate-800">{code.code}</span>（{code.selfServe ? "自助" : "管理員建立"}{code.isActive ? "" : "，已停用"}）</li>
          ))}
        </ul>
      </div>
      <div className="min-w-0">
        <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4 lg:grid-cols-2 xl:grid-cols-4">
          <div><dt className="text-slate-600">付費商家</dt><dd className="mt-0.5 font-semibold tabular-nums text-slate-950">{row.payingVendorCount} 家</dd></div>
          <div><dt className="text-slate-600">這個月等級</dt><dd className="mt-0.5 font-semibold text-slate-950">{level ? platformReferralTierById(level.tier).label : "不適用"}</dd></div>
          <div><dt className="text-slate-600">折扣／佣金</dt><dd className="mt-0.5 font-semibold tabular-nums text-slate-950">{level ? `${formatReferralDiscount(level.discountBps)}／${formatReferralCommissionRate(level.commissionRateBps)}` : "依推薦碼"}</dd></div>
          <div><dt className="text-slate-600">累計佣金</dt><dd className="mt-0.5 font-semibold tabular-nums text-slate-950">{formatCurrency(row.commissionCents)}</dd></div>
        </dl>
        {level?.nextMonthCommissionRateBps != null ? <p className="mt-3 text-sm text-slate-700">下個月 1 日起佣金 {formatReferralCommissionRate(level.nextMonthCommissionRateBps)}。</p> : null}
        {terms ? <p className="mt-3 text-xs leading-5 text-slate-600 [overflow-wrap:anywhere]">{formatDateTime(terms.startedAt)} 約定折扣 {terms.discountBps / 100}%、佣金 {terms.commissionRateBps / 100}%。原因：{terms.reason}</p> : null}
      </div>
      <div className="min-w-0"><TermsForms row={row} filters={filters} /></div>
    </li>
  );
}

export default async function AdminPlatformReferrersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireFinanceAdmin();
  const params = await searchParams;
  const error = Array.isArray(params.error) ? params.error[0] : params.error;
  const status = Array.isArray(params.status) ? params.status[0] : params.status;
  const { rows, total, page, pageCount } = await listPlatformReferrers(getDb(), parseReferredVendorFilters(params));
  const { query } = parseReferredVendorFilters(params);
  const filters = { query, page };

  return (
    <>
      <PageHeader
        title="平台推薦人"
        description="每位推薦人的等級、付費商家數與累計佣金。等級每月 1 日重算；談好不同條件的推薦人可以設定個別約定。"
      />
      {error ? <p className="mb-6 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">{ERROR_MESSAGES.get(error) ?? "操作沒有完成，請重新整理後再試。"}</p> : null}
      {!error && status && STATUS_MESSAGES.has(status) ? <p className="mb-6 rounded-md bg-green-50 px-3 py-2 text-sm text-green-800" role="status">{STATUS_MESSAGES.get(status)}</p> : null}
      <Card>
        <div>
          <form method="get" action={PLATFORM_REFERRERS_PATH} role="search" aria-label="搜尋推薦人" className="grid gap-2">
            <label htmlFor="platform-referrer-search" className="text-sm font-semibold text-slate-800">搜尋推薦人姓名、Email 或推薦碼</label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input id="platform-referrer-search" name="q" type="search" defaultValue={query} maxLength={REFERRED_VENDOR_QUERY_MAX_LENGTH} autoComplete="off" className={`${INPUT_CLASS} sm:max-w-md`} />
              <button type="submit" className={`${PAGE_LINK_CLASS} shrink-0 justify-center gap-2 px-5`}><Search size={16} aria-hidden="true" />搜尋推薦人</button>
            </div>
            {query ? <Link href={platformReferrersHref()} className="justify-self-start text-sm font-semibold text-primary hover:underline">清除搜尋條件</Link> : null}
          </form>
          <p role="status" className="mt-3 text-sm text-slate-600">
            {query ? `符合「${query}」的推薦人` : "推薦人"}共 {total} 位{pageCount > 1 ? `，每頁 ${PLATFORM_REFERRER_PAGE_SIZE} 位，目前第 ${page} 頁` : ""}。
            <Link href={PLATFORM_REFERRAL_PAYOUTS_PATH} className="ml-2 font-semibold text-primary hover:underline">看應付款與被推薦商家</Link>
          </p>
        </div>
        {rows.length === 0 ? (
          <p className="pt-5 text-sm text-slate-600">{query ? "找不到符合的推薦人。請換個關鍵字，或清除搜尋條件。" : "還沒有使用者取得推薦碼。"}</p>
        ) : (
          <ul className="mt-4 divide-y divide-border border-t border-border">
            {rows.map((row) => <Referrer key={row.ownerUserId} row={row} filters={filters} />)}
          </ul>
        )}
        {pageCount > 1 ? (
          <nav aria-label="推薦人分頁" className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4 text-sm text-slate-600">
            <span>第 {page} 頁，共 {pageCount} 頁</span>
            <span className="flex gap-2">
              {page > 1 ? <Link href={platformReferrersHref({ query, page: page - 1 })} className={PAGE_LINK_CLASS}>上一頁</Link> : null}
              {page < pageCount ? <Link href={platformReferrersHref({ query, page: page + 1 })} className={PAGE_LINK_CLASS}>下一頁</Link> : null}
            </span>
          </nav>
        ) : null}
      </Card>
    </>
  );
}
