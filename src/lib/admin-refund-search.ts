import "server-only";

import type { Prisma, PrismaClient } from "@prisma/client";

/**
 * A6 (R-09): read model for the platform finance refund page
 * (`/admin/billing/refunds`). Callers must already hold `requireFinanceAdmin()`:
 * this page is platform-wide on purpose, so nothing here is scoped to a vendor.
 * The vendor filter only narrows the list; it never grants access.
 *
 * Every lookup reads an index that does not lead with vendorId
 * (migrations 20261205120000–20261205120300).
 */

/** A pending refund older than this is shown in red. Display only: production has no scheduler to alert from (R-02). */
export const PENDING_REFUND_OVERDUE_HOURS = 24;
export const PENDING_REFUND_OVERDUE_MS = PENDING_REFUND_OVERDUE_HOURS * 60 * 60 * 1000;

export const REFUND_SEARCH_PAGE_SIZE = 20;
export const PENDING_REFUND_PAGE_SIZE = 20;
/** Offset paging stays bounded; nobody pages 500 deep by hand. */
const MAX_PAGE = 500;
const MAX_QUERY_LENGTH = 128;
const MAX_ID_LENGTH = 64;
const VENDOR_OPTION_LIMIT = 500;

export const REFUND_SEARCH_STATUSES = ["paid", "partially_refunded", "refunded"] as const;
export type RefundSearchStatus = (typeof REFUND_SEARCH_STATUSES)[number];

export type RefundSearchFilters = {
  query: string | null;
  status: RefundSearchStatus | null;
  vendorId: string | null;
  /** Inclusive Taipei calendar day, YYYY-MM-DD. */
  from: string | null;
  /** Inclusive Taipei calendar day, YYYY-MM-DD. */
  to: string | null;
  page: number;
  pendingPage: number;
};

type RawParams = Record<string, string | string[] | undefined> | undefined;

function one(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function boundedText(value: string | string[] | undefined, max: number) {
  const text = one(value)?.trim();
  if (!text || text.length > max) return null;
  return text;
}

/** A positive page number; anything past MAX_PAGE (however many digits) is MAX_PAGE. */
function pageNumber(value: string | string[] | undefined) {
  const text = one(value);
  if (!text || !/^\d+$/u.test(text)) return 1;
  if (text.replace(/^0+/u, "").length > String(MAX_PAGE).length) return MAX_PAGE;
  return Math.min(Math.max(Number(text), 1), MAX_PAGE);
}

function calendarDay(value: string | string[] | undefined) {
  const text = one(value);
  if (!text || !/^\d{4}-\d{2}-\d{2}$/u.test(text)) return null;
  const date = new Date(`${text}T00:00:00+08:00`);
  // Rejects 2026-02-31 and similar: the parsed day must round-trip.
  if (Number.isNaN(date.getTime())) return null;
  const roundTrip = new Date(date.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return roundTrip === text ? text : null;
}

export function parseRefundSearchParams(raw: RawParams): RefundSearchFilters {
  const status = one(raw?.status);
  return {
    query: boundedText(raw?.q, MAX_QUERY_LENGTH),
    status: (REFUND_SEARCH_STATUSES as readonly string[]).includes(status ?? "") ? status as RefundSearchStatus : null,
    vendorId: boundedText(raw?.vendor, MAX_ID_LENGTH),
    from: calendarDay(raw?.from),
    to: calendarDay(raw?.to),
    page: pageNumber(raw?.page),
    pendingPage: pageNumber(raw?.pendingPage),
  };
}

/**
 * A number, status or vendor is required before the database is read. A date
 * range alone is not enough: no index starts with occurredAt, so it would read
 * every payment of every vendor. Status + date uses (status, occurredAt) and
 * vendor + date uses (vendorId, occurredAt).
 */
export function hasRefundSearchCriteria(filters: RefundSearchFilters) {
  return Boolean(filters.query || filters.status || filters.vendorId);
}

/** Only a date range was given; the page explains what to add instead of searching. */
export function hasOnlyDateFilter(filters: RefundSearchFilters) {
  return !hasRefundSearchCriteria(filters) && Boolean(filters.from || filters.to);
}

/** Builds this page's URL with the given filters; unset values are left out. */
export function refundSearchHref(filters: Partial<RefundSearchFilters>) {
  const params = new URLSearchParams();
  if (filters.query) params.set("q", filters.query);
  if (filters.status) params.set("status", filters.status);
  if (filters.vendorId) params.set("vendor", filters.vendorId);
  if (filters.from) params.set("from", filters.from);
  if (filters.to) params.set("to", filters.to);
  if (filters.page && filters.page > 1) params.set("page", String(filters.page));
  if (filters.pendingPage && filters.pendingPage > 1) params.set("pendingPage", String(filters.pendingPage));
  const search = params.toString();
  return search ? `/admin/billing/refunds?${search}` : "/admin/billing/refunds";
}

type Db = Pick<PrismaClient, "paymentTransaction" | "refundRecord" | "supportCase" | "vendor">;

/** Payments a support case number points at: its refund handoff and its order's primary payment. */
async function paymentIdsForCaseNumber(db: Db, caseNumbers: string[]) {
  const cases = await db.supportCase.findMany({
    where: { caseNumber: { in: caseNumbers } },
    take: 10,
    select: {
      refundHandoff: { select: { paymentTransactionId: true } },
      order: { select: { primaryPaymentTransactionId: true } },
    },
  });
  const ids = new Set<string>();
  for (const supportCase of cases) {
    if (supportCase.refundHandoff) ids.add(supportCase.refundHandoff.paymentTransactionId);
    if (supportCase.order.primaryPaymentTransactionId) ids.add(supportCase.order.primaryPaymentTransactionId);
  }
  return [...ids];
}

async function searchWhere(db: Db, filters: RefundSearchFilters): Promise<Prisma.PaymentTransactionWhereInput> {
  const and: Prisma.PaymentTransactionWhereInput[] = [];
  if (filters.query) {
    // Order and case numbers are generated in upper case (CD-…, SC-…); accept
    // a pasted lower-case copy too. Provider trade numbers match exactly.
    const generated = [...new Set([filters.query, filters.query.toUpperCase()])];
    const caseIds = await paymentIdsForCaseNumber(db, generated);
    and.push({
      OR: [
        { orderNumber: { in: generated } },
        { providerTradeNo: filters.query },
        ...(caseIds.length > 0 ? [{ id: { in: caseIds } }] : []),
      ],
    });
  }
  if (filters.status) and.push({ status: filters.status });
  if (filters.vendorId) and.push({ vendorId: filters.vendorId });
  if (filters.from || filters.to) {
    and.push({
      occurredAt: {
        ...(filters.from ? { gte: new Date(`${filters.from}T00:00:00+08:00`) } : {}),
        // Inclusive end day: everything before the next Taipei midnight.
        ...(filters.to ? { lt: new Date(new Date(`${filters.to}T00:00:00+08:00`).getTime() + 24 * 60 * 60 * 1000) } : {}),
      },
    });
  }
  return { AND: and };
}

export async function searchRefundableTransactions(db: Db, filters: RefundSearchFilters) {
  if (!hasRefundSearchCriteria(filters)) {
    return { searched: false as const, items: [], total: 0, page: 1, pageCount: 0 };
  }
  const where = await searchWhere(db, filters);
  const total = await db.paymentTransaction.count({ where });
  const pageCount = Math.max(1, Math.ceil(total / REFUND_SEARCH_PAGE_SIZE));
  const page = Math.min(filters.page, pageCount);
  const items = await db.paymentTransaction.findMany({
    where,
    orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
    skip: (page - 1) * REFUND_SEARCH_PAGE_SIZE,
    take: REFUND_SEARCH_PAGE_SIZE,
    select: {
      id: true,
      orderNumber: true,
      providerTradeNo: true,
      providerName: true,
      status: true,
      occurredAt: true,
      currency: true,
      grossAmountCents: true,
      refundedAmountCents: true,
      // A7 review m-1: an oversold payment's refund form is pre-filled with both remaining fees.
      vendorId: true,
      gatewayFeeCents: true,
      platformFeeCents: true,
      vendor: { select: { name: true } },
      _count: { select: { refunds: { where: { status: "pending" } } } },
    },
  });
  return { searched: true as const, items, total, page, pageCount };
}

export type RefundSearchItem = Awaited<ReturnType<typeof searchRefundableTransactions>>["items"][number];

/**
 * Every pending refund reservation on the platform (a refund sent to the
 * provider whose result is not confirmed yet), oldest first, with no date
 * limit. These are the rows `/admin/billing/refund-reconciliation/[id]` settles.
 */
export async function listPendingRefunds(db: Db, requestedPage: number, now = new Date()) {
  const where = { status: "pending" } satisfies Prisma.RefundRecordWhereInput;
  const total = await db.refundRecord.count({ where });
  const pageCount = Math.max(1, Math.ceil(total / PENDING_REFUND_PAGE_SIZE));
  const page = Math.min(requestedPage, pageCount);
  const rows = await db.refundRecord.findMany({
    where,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    skip: (page - 1) * PENDING_REFUND_PAGE_SIZE,
    take: PENDING_REFUND_PAGE_SIZE,
    select: {
      id: true,
      createdAt: true,
      refundAmountCents: true,
      vendor: { select: { name: true } },
      paymentTransaction: {
        select: { id: true, orderNumber: true, providerTradeNo: true, providerName: true, currency: true, grossAmountCents: true },
      },
    },
  });
  const items = rows.map((row) => {
    const waitingMs = Math.max(0, now.getTime() - row.createdAt.getTime());
    return { ...row, waitingMs, overdue: waitingMs > PENDING_REFUND_OVERDUE_MS };
  });
  return { items, total, page, pageCount };
}

export type PendingRefundItem = Awaited<ReturnType<typeof listPendingRefunds>>["items"][number];

export async function listVendorOptions(db: Db) {
  return db.vendor.findMany({ orderBy: [{ name: "asc" }, { id: "asc" }], take: VENDOR_OPTION_LIMIT, select: { id: true, name: true } });
}

/** "3 天 4 小時", "5 小時 12 分", "8 分" — how long a refund has been waiting. */
export function formatWaitingDuration(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor((minutes % (24 * 60)) / 60);
  const rest = minutes % 60;
  if (days > 0) return `${days} 天 ${hours} 小時`;
  if (hours > 0) return `${hours} 小時 ${rest} 分`;
  return `${rest} 分`;
}
