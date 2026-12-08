import "server-only";

import type { Prisma, PrismaClient } from "@prisma/client";
import { auditActionLabel, auditActorLabel } from "@/lib/audit-action-labels";
import { isPlainIdentifier, maskIdentifier, maskIpAddress, redactAuditSnapshotForDisplay, REDACTED_VALUE } from "@/lib/audit-redaction";
import { writeAuditLog } from "@/lib/audit";

/**
 * WO-D5: read model for the platform audit log search (`/admin/audit-logs`).
 *
 * Callers must already hold `requireFinanceAdmin()` (platform admin) and a
 * recent MFA verification. The page is platform-wide on purpose, but every
 * query is bounded: it needs a vendor scope (one vendor, or platform-level
 * rows without a vendor) and a Taipei calendar-day range of at most 90 days,
 * so it always reads the `[vendorId, createdAt, id]` index (A8-05; it also
 * returns a page in cursor order) and never scans the
 * whole table. Rows come back with the IP masked and without `before`/`after`;
 * only the detail lookup returns those, allowlist-redacted.
 */

export const AUDIT_LOGS_PATH = "/admin/audit-logs";
export const AUDIT_LOG_PAGE_SIZE = 50;
export const AUDIT_LOG_DEFAULT_RANGE_DAYS = 7;
export const AUDIT_LOG_MAX_RANGE_DAYS = 90;
/** Vendor filter value that selects platform-level rows (`vendorId IS NULL`). */
export const AUDIT_LOG_PLATFORM_SCOPE = "platform";
export const AUDIT_LOG_SEARCH_AUDIT_ACTION = "platform_audit_log_searched";
export const AUDIT_LOG_DETAIL_AUDIT_ACTION = "platform_audit_log_detail_viewed";

const DAY_MS = 24 * 60 * 60 * 1000;
const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/u;
const ACTION = /^[A-Za-z0-9_.:-]{1,100}$/u;
const MAX_ACTOR_LENGTH = 200;

type Db = PrismaClient | Prisma.TransactionClient;
type RawParams = Record<string, string | string[] | undefined> | undefined;

export type AuditLogVendorScope = { kind: "vendor"; vendorId: string } | { kind: "platform" };

export type AuditLogCursor = { createdAt: Date; id: string };

export type AuditLogFilterError =
  | "vendor_required"
  | "invalid_vendor"
  | "invalid_date"
  | "invalid_range"
  | "range_too_long"
  | "invalid_action"
  | "invalid_actor";

export type AuditLogFilters = {
  vendor: AuditLogVendorScope | null;
  /** Inclusive Taipei calendar day, YYYY-MM-DD. */
  from: string;
  /** Inclusive Taipei calendar day, YYYY-MM-DD. */
  to: string;
  action: string | null;
  actor: string | null;
  cursor: AuditLogCursor | null;
  detailId: string | null;
};

export type ParsedAuditLogSearch = {
  filters: AuditLogFilters;
  errors: AuditLogFilterError[];
};

export type AuditLogListRow = {
  id: string;
  createdAt: Date;
  vendorId: string | null;
  vendorName: string | null;
  actorId: string | null;
  actorDisplay: string;
  action: string;
  actionLabel: string;
  targetType: string;
  targetId: string;
  maskedIp: string;
};

export type AuditLogDetail = AuditLogListRow & {
  ipAddress: string | null;
  before: unknown;
  after: unknown;
};

function one(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function taipeiDay(date: Date) {
  return new Date(date.getTime() + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
}

function dayStart(day: string) {
  return new Date(`${day}T00:00:00+08:00`);
}

function addDays(day: string, days: number) {
  return taipeiDay(new Date(dayStart(day).getTime() + days * DAY_MS));
}

/** A valid YYYY-MM-DD day, `undefined` when absent, `null` when malformed. */
function calendarDay(value: string | string[] | undefined): string | null | undefined {
  const text = one(value)?.trim();
  if (!text) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(text)) return null;
  const date = dayStart(text);
  if (Number.isNaN(date.getTime())) return null;
  // Rejects 2026-02-31 and similar: the parsed day must round-trip.
  return taipeiDay(date) === text ? text : null;
}

/** Opaque "next page" token: the last row's createdAt and id. */
export function encodeAuditLogCursor(cursor: AuditLogCursor): string {
  return Buffer.from(`${cursor.createdAt.toISOString()}|${cursor.id}`, "utf8").toString("base64url");
}

export function decodeAuditLogCursor(token: string | string[] | undefined): AuditLogCursor | null {
  const text = one(token);
  if (!text || text.length > 200 || !/^[A-Za-z0-9_-]+$/u.test(text)) return null;
  const [iso, id, ...rest] = Buffer.from(text, "base64url").toString("utf8").split("|");
  if (rest.length > 0 || !iso || !id || !RECORD_ID.test(id)) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(iso)) return null;
  const createdAt = new Date(iso);
  if (Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== iso) return null;
  return { createdAt, id };
}

type Parsed<T> = { value: T; errors: AuditLogFilterError[] };

function parseVendorScope(value: string | string[] | undefined): Parsed<AuditLogVendorScope | null> {
  const text = one(value)?.trim() ?? "";
  if (!text) return { value: null, errors: ["vendor_required"] };
  if (text === AUDIT_LOG_PLATFORM_SCOPE) return { value: { kind: "platform" }, errors: [] };
  if (RECORD_ID.test(text)) return { value: { kind: "vendor", vendorId: text }, errors: [] };
  return { value: null, errors: ["invalid_vendor"] };
}

/**
 * Only "to" → the 7 days ending that day; only "from" → through today;
 * neither (or a malformed day) → the last 7 days. Then 1–90 days inclusive.
 */
function parseDayRange(raw: RawParams, now: Date): Parsed<{ from: string; to: string }> {
  const errors: AuditLogFilterError[] = [];
  const fromInput = calendarDay(raw?.from);
  const toInput = calendarDay(raw?.to);
  if (fromInput === null || toInput === null) errors.push("invalid_date");
  const to = toInput ?? taipeiDay(now);
  const from = fromInput ?? addDays(to, -(AUDIT_LOG_DEFAULT_RANGE_DAYS - 1));
  const spanDays = Math.round((dayStart(to).getTime() - dayStart(from).getTime()) / DAY_MS) + 1;
  if (spanDays < 1) errors.push("invalid_range");
  else if (spanDays > AUDIT_LOG_MAX_RANGE_DAYS) errors.push("range_too_long");
  return { value: { from, to }, errors };
}

/** Optional text filter: absent → null; present but invalid → an error, never silently dropped. */
function parseOptionalText(value: string | string[] | undefined, valid: (text: string) => boolean, error: AuditLogFilterError): Parsed<string | null> {
  const text = one(value)?.trim() ?? "";
  if (!text) return { value: null, errors: [] };
  return valid(text) ? { value: text, errors: [] } : { value: null, errors: [error] };
}

function validActor(text: string) {
  return text.length <= MAX_ACTOR_LENGTH && !/[\u0000-\u001f\u007f]/u.test(text);
}

/**
 * Reads the filters from the URL. The date range defaults to the last 7 Taipei
 * days (today included). Any error means the page must not query: the caller
 * shows the form with the messages instead.
 */
export function parseAuditLogSearchParams(raw: RawParams, now = new Date()): ParsedAuditLogSearch {
  const vendor = parseVendorScope(raw?.vendor);
  const range = parseDayRange(raw, now);
  const action = parseOptionalText(raw?.action, (text) => ACTION.test(text), "invalid_action");
  const actor = parseOptionalText(raw?.actor, validActor, "invalid_actor");
  const detailText = one(raw?.detail)?.trim() ?? "";
  return {
    filters: {
      vendor: vendor.value,
      from: range.value.from,
      to: range.value.to,
      action: action.value,
      actor: actor.value,
      cursor: decodeAuditLogCursor(raw?.cursor),
      detailId: RECORD_ID.test(detailText) ? detailText : null,
    },
    errors: [...vendor.errors, ...range.errors, ...action.errors, ...actor.errors],
  };
}

/** URL for a filter set; the cursor and detail id are optional. */
export function auditLogSearchHref(filters: Pick<AuditLogFilters, "vendor" | "from" | "to" | "action" | "actor">, extra: { cursor?: AuditLogCursor | null; detailId?: string | null } = {}) {
  const params = new URLSearchParams();
  if (filters.vendor) params.set("vendor", filters.vendor.kind === "platform" ? AUDIT_LOG_PLATFORM_SCOPE : filters.vendor.vendorId);
  params.set("from", filters.from);
  params.set("to", filters.to);
  if (filters.action) params.set("action", filters.action);
  if (filters.actor) params.set("actor", filters.actor);
  if (extra.cursor) params.set("cursor", encodeAuditLogCursor(extra.cursor));
  if (extra.detailId) params.set("detail", extra.detailId);
  return `${AUDIT_LOGS_PATH}?${params.toString()}`;
}

function requireScope(filters: AuditLogFilters): AuditLogVendorScope {
  // Defence in depth: the page checks errors first, but a missing scope must
  // never fall through to an unbounded query.
  if (!filters.vendor) throw new Error("audit log search requires a vendor scope");
  return filters.vendor;
}

/** Shared bounded predicate: vendor scope plus the Taipei day range. */
function scopeWhere(filters: AuditLogFilters): Prisma.AuditLogWhereInput {
  const scope = requireScope(filters);
  const gte = dayStart(filters.from);
  const lt = new Date(dayStart(filters.to).getTime() + DAY_MS);
  if (!(lt.getTime() > gte.getTime()) || lt.getTime() - gte.getTime() > AUDIT_LOG_MAX_RANGE_DAYS * DAY_MS) {
    throw new Error("audit log search requires a range of 1 to 90 days");
  }
  return {
    vendorId: scope.kind === "vendor" ? scope.vendorId : null,
    createdAt: { gte, lt },
  };
}

const LIST_SELECT = {
  id: true,
  createdAt: true,
  vendorId: true,
  actorId: true,
  actorLabel: true,
  action: true,
  targetType: true,
  targetId: true,
  ipAddress: true,
  vendor: { select: { name: true } },
} satisfies Prisma.AuditLogSelect;

type ListRecord = Prisma.AuditLogGetPayload<{ select: typeof LIST_SELECT }>;

function actorDisplay(record: Pick<ListRecord, "actorLabel" | "actorId">) {
  const label = auditActorLabel(record.actorLabel);
  if (label) return label;
  if (record.actorLabel) return maskIdentifier(record.actorLabel);
  return record.actorId ? maskIdentifier(record.actorId) : "—";
}

function toListRow(record: ListRecord): AuditLogListRow {
  return {
    id: record.id,
    createdAt: record.createdAt,
    vendorId: record.vendorId,
    vendorName: record.vendor?.name ?? null,
    actorId: record.actorId,
    actorDisplay: actorDisplay(record),
    action: record.action,
    actionLabel: auditActionLabel(record.action),
    targetType: record.targetType,
    // "Auth" rows store what was typed into the login form (it may be a password).
    targetId: record.targetType === "Auth" && record.targetId ? REDACTED_VALUE : maskIdentifier(record.targetId),
    maskedIp: maskIpAddress(record.ipAddress),
  };
}

/**
 * One page (50 rows) of matching audit entries, newest first, ordered by
 * (createdAt, id) so the cursor is stable when rows share a timestamp.
 */
export async function searchAuditLogs(db: Db, filters: AuditLogFilters): Promise<{ rows: AuditLogListRow[]; nextCursor: AuditLogCursor | null }> {
  const and: Prisma.AuditLogWhereInput[] = [scopeWhere(filters)];
  if (filters.action) and.push({ action: filters.action });
  if (filters.actor) and.push({ OR: [{ actorId: filters.actor }, { actorLabel: filters.actor }] });
  if (filters.cursor) {
    // The redundant `lte` bound lets the ("vendorId", "createdAt", "id") index
    // start the scan at the cursor instead of filtering the newer rows (A8-05).
    and.push({ createdAt: { lte: filters.cursor.createdAt } });
    and.push({
      OR: [
        { createdAt: { lt: filters.cursor.createdAt } },
        { createdAt: filters.cursor.createdAt, id: { lt: filters.cursor.id } },
      ],
    });
  }
  const records = await db.auditLog.findMany({
    where: { AND: and },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: AUDIT_LOG_PAGE_SIZE + 1,
    select: LIST_SELECT,
  });
  const page = records.slice(0, AUDIT_LOG_PAGE_SIZE);
  const last = page.at(-1);
  return {
    rows: page.map(toListRow),
    nextCursor: records.length > AUDIT_LOG_PAGE_SIZE && last ? { createdAt: last.createdAt, id: last.id } : null,
  };
}

/**
 * The full entry for the expanded view. Bound to the same vendor scope and
 * day range as the list, so a detail id from another vendor (or outside the
 * range) returns null instead of leaking a row the filters exclude.
 */
export async function getAuditLogDetail(db: Db, filters: AuditLogFilters, id: string): Promise<AuditLogDetail | null> {
  if (!RECORD_ID.test(id)) return null;
  const record = await db.auditLog.findFirst({
    where: { AND: [scopeWhere(filters), { id }] },
    select: { ...LIST_SELECT, before: true, after: true },
  });
  if (!record) return null;
  return {
    ...toListRow(record),
    ipAddress: record.ipAddress,
    before: redactAuditSnapshotForDisplay(record.before),
    after: redactAuditSnapshotForDisplay(record.after),
  };
}

type AuditViewer = { userId: string };

/**
 * How the actor filter is kept in the audit of a search. The filter may be an
 * e-mail (some call sites store one as `actorLabel`) or anything an admin
 * pasted, so only a plain identifier is stored as typed; any other value keeps
 * just its first character and its length.
 */
export function auditLogActorFilterSummary(actor: string | null) {
  if (!actor) return { actorFilterKind: "none" as const };
  if (isPlainIdentifier(actor)) return { actorFilterKind: "id" as const, actorFilterId: actor };
  return { actorFilterKind: "masked" as const, actorFilterMasked: `${Array.from(actor)[0] ?? ""}***`, actorFilterLength: actor.length };
}

/**
 * Records who searched and with what filters. Written before any row is shown.
 * A vendor search targets that vendor (`[targetType, targetId]` index) so
 * "who looked at vendor X" is one indexed lookup; `vendorId` stays null so a
 * merchant's own view never lists platform access.
 */
export async function recordAuditLogSearch(viewer: AuditViewer, filters: AuditLogFilters, resultCount: number) {
  const scope = requireScope(filters);
  await writeAuditLog({
    vendorId: null,
    actorId: viewer.userId,
    actorLabel: "platform_admin",
    action: AUDIT_LOG_SEARCH_AUDIT_ACTION,
    targetType: scope.kind === "vendor" ? "Vendor" : "AuditLog",
    targetId: scope.kind === "vendor" ? scope.vendorId : null,
    after: {
      scope: scope.kind,
      vendorId: scope.kind === "vendor" ? scope.vendorId : null,
      dateFrom: filters.from,
      dateTo: filters.to,
      actionFilter: filters.action,
      ...auditLogActorFilterSummary(filters.actor),
      hasCursor: Boolean(filters.cursor),
      resultCount,
    },
  });
}

/**
 * Where MFA step-up returns to: the same search without the cursor or an
 * expanded entry (re-opening a detail is a deliberate click). An actor filter
 * that is not a plain identifier is left out so it is not carried through
 * another redirect URL.
 */
export function auditLogReturnPath(filters: AuditLogFilters, hasParams: boolean) {
  if (!hasParams) return AUDIT_LOGS_PATH;
  const actor = filters.actor && isPlainIdentifier(filters.actor) ? filters.actor : null;
  return auditLogSearchHref({ ...filters, actor });
}

/** Records that the full IP and before/after of one entry were shown. */
export async function recordAuditLogDetailView(viewer: AuditViewer, detail: Pick<AuditLogDetail, "id" | "vendorId" | "action">) {
  await writeAuditLog({
    vendorId: null,
    actorId: viewer.userId,
    actorLabel: "platform_admin",
    action: AUDIT_LOG_DETAIL_AUDIT_ACTION,
    targetType: "AuditLog",
    targetId: detail.id,
    after: { auditLogId: detail.id, auditVendorId: detail.vendorId, auditAction: detail.action },
  });
}

export const AUDIT_LOG_VENDOR_PAGE_SIZE = 50;
export const AUDIT_LOG_VENDOR_QUERY_PARAM = "vendorQ";
export const AUDIT_LOG_VENDOR_PAGE_PARAM = "vendorPage";
const MAX_VENDOR_QUERY_LENGTH = 100;
const MAX_VENDOR_PAGE = 1000;

export type AuditLogVendorBrowse = { query: string; page: number };

/** True when the URL only asks to browse the vendor picker: no vendor chosen, so no audit search runs. */
export function isAuditLogVendorBrowse(raw: RawParams): boolean {
  return !one(raw?.vendor)?.trim() && (raw?.[AUDIT_LOG_VENDOR_QUERY_PARAM] !== undefined || raw?.[AUDIT_LOG_VENDOR_PAGE_PARAM] !== undefined);
}

/** The vendor picker's own search text and page (1-based), tolerant of junk input. */
export function parseAuditLogVendorBrowse(raw: RawParams): AuditLogVendorBrowse {
  const query = (one(raw?.[AUDIT_LOG_VENDOR_QUERY_PARAM]) ?? "").replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, MAX_VENDOR_QUERY_LENGTH).trim();
  const pageText = one(raw?.[AUDIT_LOG_VENDOR_PAGE_PARAM])?.trim() ?? "";
  const page = /^\d{1,4}$/u.test(pageText) ? Math.min(Math.max(Number(pageText), 1), MAX_VENDOR_PAGE) : 1;
  return { query, page };
}

/**
 * Vendors for the scope picker: 50 per page, by name, optionally narrowed by a
 * name / slug fragment or an exact vendor id. `hasNext` is read from one extra
 * row, so the picker never silently cuts the list off.
 */
export async function listAuditLogVendorOptions(db: Db, browse: AuditLogVendorBrowse = { query: "", page: 1 }) {
  const where: Prisma.VendorWhereInput = browse.query
    ? {
        OR: [
          { name: { contains: browse.query, mode: "insensitive" } },
          { slug: { contains: browse.query, mode: "insensitive" } },
          ...(RECORD_ID.test(browse.query) ? [{ id: browse.query }] : []),
        ],
      }
    : {};
  const rows = await db.vendor.findMany({
    where,
    orderBy: [{ name: "asc" }, { id: "asc" }],
    skip: (browse.page - 1) * AUDIT_LOG_VENDOR_PAGE_SIZE,
    take: AUDIT_LOG_VENDOR_PAGE_SIZE + 1,
    select: { id: true, name: true },
  });
  return {
    vendors: rows.slice(0, AUDIT_LOG_VENDOR_PAGE_SIZE),
    page: browse.page,
    hasPrev: browse.page > 1,
    hasNext: rows.length > AUDIT_LOG_VENDOR_PAGE_SIZE,
  };
}

/** Name of the vendor already chosen in the filters, so it stays selectable when it is not on the current picker page. */
export async function getAuditLogVendorName(db: Db, vendorId: string): Promise<string | null> {
  if (!RECORD_ID.test(vendorId)) return null;
  const vendor = await db.vendor.findUnique({ where: { id: vendorId }, select: { name: true } });
  return vendor?.name ?? null;
}
