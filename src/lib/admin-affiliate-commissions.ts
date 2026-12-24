import "server-only";

import { Prisma, type AffiliateCommissionStatus, type PrismaClient } from "@prisma/client";

/**
 * A20-07: read model for the platform finance commission list
 * (`/admin/billing/affiliate-commissions`). Callers must already hold
 * `requireFinanceAdmin()`: the list is platform-wide on purpose, so nothing
 * here is scoped to a vendor. It covers merchant affiliate commissions only
 * (not platform referral or course commissions), and reads no buyer data.
 */

export const ADMIN_AFFILIATE_COMMISSIONS_PATH = "/admin/billing/affiliate-commissions";
/** Posted by this page's void form so the action returns here; any other value returns to the dashboard. */
export const ADMIN_AFFILIATE_COMMISSIONS_ORIGIN = "affiliate-commissions";
export const TRANSFERRED_CLOSURES_ANCHOR = "transferred-closures";
export const ADMIN_COMMISSION_PAGE_SIZE = 50;
export const ADMIN_COMMISSION_QUERY_MAX_LENGTH = 100;
export const TRANSFERRED_CLOSURE_LIMIT = 50;
/** Offset paging stays bounded; a search or a filter narrows anything beyond it. */
const MAX_PAGE = 500;

/**
 * What the search text is matched against. One field per search, not all of
 * them at once: an order number then only reads that order's vendor.
 */
export const ADMIN_COMMISSION_SEARCH_FIELDS = ["vendor", "affiliate", "order"] as const;
export type AdminCommissionSearchField = (typeof ADMIN_COMMISSION_SEARCH_FIELDS)[number];
export const ADMIN_COMMISSION_STATUSES = ["pending", "approved", "locked", "paid", "void"] as const satisfies readonly AffiliateCommissionStatus[];

export type AdminCommissionFilters = {
  query: string;
  field: AdminCommissionSearchField;
  /** YYYY-MM, or "" for every month. */
  month: string;
  status: AffiliateCommissionStatus | "";
  page: number;
};

type RawValue = string | string[] | undefined;

function one(value: RawValue) {
  return Array.isArray(value) ? value[0] : value;
}

/** The filters from the URL (or the void form's hidden fields); anything malformed falls back to "no filter" and page 1. */
export function parseAdminCommissionFilters(raw: { q?: RawValue; by?: RawValue; month?: RawValue; status?: RawValue; page?: RawValue } | undefined): AdminCommissionFilters {
  const query = (one(raw?.q) ?? "")
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .trim()
    .slice(0, ADMIN_COMMISSION_QUERY_MAX_LENGTH)
    // With the u flag this matches only an unpaired half, such as an emoji cut in two by the limit.
    .replace(/[\ud800-\udfff]/gu, "")
    .trim();
  const month = one(raw?.month)?.trim() ?? "";
  const pageText = one(raw?.page)?.trim() ?? "";
  return {
    query,
    field: ADMIN_COMMISSION_SEARCH_FIELDS.find((field) => field === one(raw?.by)) ?? "vendor",
    month: /^\d{4}-(?:0[1-9]|1[0-2])$/u.test(month) ? month : "",
    status: ADMIN_COMMISSION_STATUSES.find((status) => status === one(raw?.status)) ?? "",
    page: /^\d{1,4}$/u.test(pageText) ? Math.min(Math.max(Number(pageText), 1), MAX_PAGE) : 1,
  };
}

/** This page's URL; the path is fixed and `error` / `result` are codes chosen by the server. */
export function adminAffiliateCommissionsHref(filters: Partial<AdminCommissionFilters> = {}, message: { error?: string; result?: string; commission?: string } = {}) {
  const params = new URLSearchParams();
  if (message.error) params.set("error", message.error);
  if (message.result) params.set("result", message.result);
  if (message.commission) params.set("commission", message.commission);
  if (filters.query) params.set("q", filters.query);
  if (filters.field && filters.field !== "vendor") params.set("by", filters.field);
  if (filters.month) params.set("month", filters.month);
  if (filters.status) params.set("status", filters.status);
  if (filters.page && filters.page > 1) params.set("page", String(filters.page));
  const search = params.toString();
  return `${ADMIN_AFFILIATE_COMMISSIONS_PATH}${search ? `?${search}` : ""}`;
}

export const COMMISSION_VOID_REASON_MAX_LENGTH = 500;

/** The trimmed reason, or null when it is too short or too long to be kept as the audit reason. */
export function parseCommissionVoidReason(value: string) {
  const reason = value.trim();
  return [...reason].length >= 2 && reason.length <= COMMISSION_VOID_REASON_MAX_LENGTH ? reason : null;
}

/** `?error=` codes of voidAffiliateCommissionAction, shown by the dashboard and by the list. */
export const COMMISSION_VOID_ERROR_MESSAGES = {
  void_reason: "請填寫原因（去掉前後空白後 2 到 500 個字）。系統沒有做任何變更。",
  commission: "這筆聯盟佣金已作廢或找不到，系統沒有做任何變更。",
  already_reversed: "這筆已付款的聯盟佣金餘額已經是 0（先前已作廢、退款或拒付沖回），系統沒有重複沖回，也沒有做任何變更。",
  conflict: "同時有其他出款或退款正在處理這筆聯盟佣金，作廢沒有完成、也沒有寫入任何資料；請重新整理頁面後再試一次。",
  dispute_open: "這筆聯盟佣金有尚未結案的拒付爭議，作廢沒有執行；請等爭議結案後再處理。",
} as const;

export type AdminCommissionRow = {
  id: string;
  vendorName: string;
  affiliateName: string | null;
  /** The code recorded with the commission; the affiliate's current code when none was recorded. */
  code: string | null;
  orderNumber: string | null;
  monthKey: string;
  commissionAmountCents: number;
  /** Ledger balance; null when the commission has no ledger entry, so its balance is unknown, not 0. */
  balanceCents: number | null;
  status: AffiliateCommissionStatus;
  /** An unresolved chargeback: the action refuses the void until it ends. */
  hasOpenDispute: boolean;
  createdAt: Date;
};

type Db = Pick<PrismaClient, "$queryRaw">;

/** Same rule as voidAffiliateCommissionAction: never twice, never during a chargeback, and a paid row only while it has a balance to reverse. */
export function canVoidAdminCommission(row: Pick<AdminCommissionRow, "status" | "balanceCents" | "hasOpenDispute">) {
  if (row.hasOpenDispute) return false;
  return row.status === "paid" ? (row.balanceCents ?? 0) > 0 : row.status !== "void";
}

/**
 * Whether a commission has a chargeback without an outcome: the rule of
 * commissionLedgerPayableState (hasOpenDispute) as SQL. For display only; the
 * void checks again inside its own transaction.
 */
export function openCommissionDisputeSql(vendorId: Prisma.Sql, commissionId: Prisma.Sql) {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM "AffiliateCommissionLedgerEntry" opened
    WHERE opened."vendorId" = ${vendorId} AND opened."affiliateCommissionId" = ${commissionId}
      AND opened."entryType"::text = 'dispute_opened'
      AND NOT EXISTS (
        SELECT 1 FROM "AffiliateCommissionLedgerEntry" ended
        WHERE ended."vendorId" = opened."vendorId" AND ended."affiliateCommissionId" = opened."affiliateCommissionId"
          AND ended."entryType"::text IN ('dispute_released', 'dispute_lost')
          AND ended."providerName" = opened."providerName"
          AND ended."disputeCaseId" IS NOT DISTINCT FROM opened."disputeCaseId"
      )
  )`;
}

/** The text as a literal LIKE pattern fragment: `%`, `_` and `\` match themselves. */
function likeContains(text: string) {
  return `%${text.replace(/[\\%_]/gu, (character) => `\\${character}`)}%`;
}

function searchSql({ query, field }: AdminCommissionFilters) {
  if (!query) return Prisma.sql`TRUE`;
  if (field === "order") {
    // AffiliateCommission has no order number index. The payment does: it names
    // the vendor, and [vendorId, monthKey] then bounds the commissions read.
    // Order numbers are generated in upper case; accept a lower-case copy too.
    return Prisma.sql`(c."vendorId", c."orderNumber") IN (
      SELECT t."vendorId", t."orderNumber" FROM "PaymentTransaction" t
      WHERE t."orderNumber" IN (${query}, ${query.toUpperCase()})
    )`;
  }
  const pattern = likeContains(query);
  return field === "vendor"
    ? Prisma.sql`c."vendorId" IN (SELECT "id" FROM "Vendor" WHERE "name" ILIKE ${pattern} OR "slug" ILIKE ${pattern})`
    // The recorded code too: the affiliate's code may have changed since.
    : Prisma.sql`(c."referralCode" ILIKE ${pattern} OR c."affiliateId" IN (
        SELECT "id" FROM "Affiliate" WHERE "name" ILIKE ${pattern} OR "code" ILIKE ${pattern}
      ))`;
}

function whereSql(filters: AdminCommissionFilters) {
  return Prisma.join([
    searchSql(filters),
    ...(filters.month ? [Prisma.sql`c."monthKey" = ${filters.month}`] : []),
    ...(filters.status ? [Prisma.sql`c."status"::text = ${filters.status}`] : []),
  ], " AND ");
}

/**
 * One page of commissions, newest first. The two queries run in order, never
 * at the same time: staging's Transaction Pooler has one connection. A page
 * past the end shows the last page. The ledger balances of the page are read
 * in the same query, by the ledger's [vendorId, affiliateCommissionId] index.
 */
export async function listAdminAffiliateCommissions(db: Db, filters: AdminCommissionFilters) {
  const where = whereSql(filters);
  const counted = await db.$queryRaw<{ total: number }[]>(Prisma.sql`
    SELECT COUNT(*)::int AS "total" FROM "AffiliateCommission" c WHERE ${where}`);
  const total = counted[0]?.total ?? 0;
  const allPages = Math.max(1, Math.ceil(total / ADMIN_COMMISSION_PAGE_SIZE));
  const pageCount = Math.min(allPages, MAX_PAGE);
  const page = Math.min(filters.page, pageCount);
  const result = { total, page, pageCount, truncated: allPages > MAX_PAGE };
  if (total === 0) return { rows: [] as AdminCommissionRow[], ...result };

  const rows = await db.$queryRaw<AdminCommissionRow[]>(Prisma.sql`
    WITH paged AS (
      SELECT c."id", c."vendorId", c."affiliateId", c."referralCode", c."orderNumber", c."monthKey",
        c."commissionAmountCents", c."status", c."createdAt"
      FROM "AffiliateCommission" c
      WHERE ${where}
      ORDER BY c."createdAt" DESC, c."id" DESC
      LIMIT ${ADMIN_COMMISSION_PAGE_SIZE} OFFSET ${(page - 1) * ADMIN_COMMISSION_PAGE_SIZE}
    )
    SELECT p."id", v."name" AS "vendorName", a."name" AS "affiliateName",
      COALESCE(p."referralCode", a."code") AS "code", p."orderNumber", p."monthKey",
      p."commissionAmountCents", ledger."balanceCents", p."status"::text AS "status",
      ${openCommissionDisputeSql(Prisma.sql`p."vendorId"`, Prisma.sql`p."id"`)} AS "hasOpenDispute", p."createdAt"
    FROM paged p
    JOIN "Vendor" v ON v."id" = p."vendorId"
    LEFT JOIN "Affiliate" a ON a."vendorId" = p."vendorId" AND a."id" = p."affiliateId"
    LEFT JOIN LATERAL (
      SELECT SUM(l."amountCents")::int AS "balanceCents"
      FROM "AffiliateCommissionLedgerEntry" l
      WHERE l."vendorId" = p."vendorId" AND l."affiliateCommissionId" = p."id"
    ) ledger ON TRUE
    ORDER BY p."createdAt" DESC, p."id" DESC`);
  return { rows, ...result };
}

/** The reversal a platform void writes, at most once per commission. */
export const adminVoidEventIdentity = (commissionId: string) => `admin:void:${commissionId}`;

/** `?result=` codes of voidAffiliateCommissionAction, each with what must be true of the commission afterwards. */
export const COMMISSION_VOID_RESULTS = {
  voided: { status: "void", hasReversal: true },
  voided_without_entry: { status: "void", hasReversal: false },
  reversed: { status: "paid", hasReversal: true },
} as const satisfies Record<string, { status: AffiliateCommissionStatus; hasReversal: boolean }>;
export type CommissionVoidResult = keyof typeof COMMISSION_VOID_RESULTS;

/**
 * Which commission a success message is about. The id comes from the URL, so
 * the result is only confirmed when the commission's status and its admin
 * reversal match: a normally paid commission is `paid` too, but never reversed.
 */
export async function findVoidedCommission(db: Pick<PrismaClient, "affiliateCommission">, id: string, result: CommissionVoidResult) {
  // Not an id: PostgreSQL would reject a null character with an error.
  if (!/^[A-Za-z0-9_-]{1,64}$/u.test(id)) return null;
  const { status, hasReversal } = COMMISSION_VOID_RESULTS[result];
  const reversal = { entryType: "reversal", providerName: "admin", eventIdentity: adminVoidEventIdentity(id) } as const;
  const commission = await db.affiliateCommission.findFirst({
    where: { id, status, ledgerEntries: hasReversal ? { some: reversal } : { none: reversal } },
    select: { monthKey: true, referralCode: true, vendor: { select: { name: true } }, affiliate: { select: { name: true, code: true } } },
  });
  if (!commission) return null;
  return {
    vendorName: commission.vendor.name,
    affiliateName: commission.affiliate?.name ?? commission.referralCode ?? "未綁定推廣者",
    monthKey: commission.monthKey,
  };
}

export type TransferredClosureRow = {
  id: string;
  closedAt: Date;
  vendorName: string;
  affiliateName: string;
  monthKey: string;
  /** What the merchant wrote: date, amount and reference of the transfer. */
  outcomeReason: string | null;
  /** Net amount of the newest exported quote: what the merchant was told to transfer. */
  exportedNetCents: number | null;
  total: number;
};

/**
 * Payouts of 0 a merchant closed while answering that the exported amount had
 * already been transferred (closeZeroAffiliatePayoutByMerchant): the money is
 * out, but no commission backs it. The answer is read from the audit row, not
 * from the reason text, which a merchant could type for any other void. Uses
 * the audit log's [action, createdAt] index.
 */
export async function listTransferredClosures(db: Db) {
  const rows = await db.$queryRaw<TransferredClosureRow[]>(Prisma.sql`
    SELECT log."id", log."createdAt" AS "closedAt", v."name" AS "vendorName", a."name" AS "affiliateName",
      payout."monthKey", payout."outcomeReason", quote."netPayoutAmountCents" AS "exportedNetCents",
      COUNT(*) OVER ()::int AS "total"
    FROM "AuditLog" log
    JOIN "AffiliatePayout" payout ON payout."id" = log."targetId" AND payout."vendorId" = log."vendorId"
    JOIN "Vendor" v ON v."id" = payout."vendorId"
    JOIN "Affiliate" a ON a."vendorId" = payout."vendorId" AND a."id" = payout."affiliateId"
    LEFT JOIN LATERAL (
      SELECT s."netPayoutAmountCents" FROM "AffiliateRemunerationSnapshot" s
      WHERE s."vendorId" = payout."vendorId" AND s."payoutId" = payout."id" AND s."status" = 'exported'
      ORDER BY s."revision" DESC LIMIT 1
    ) quote ON TRUE
    WHERE log."action" = 'mark_affiliate_payout_void' AND log."targetType" = 'AffiliatePayout'
      AND log."after"->>'exportedTransfer' = 'transferred'
    ORDER BY log."createdAt" DESC, log."id" DESC
    LIMIT ${TRANSFERRED_CLOSURE_LIMIT}`);
  return { rows, total: rows[0]?.total ?? 0 };
}
