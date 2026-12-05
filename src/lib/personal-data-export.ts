import { checkAccountRateLimit } from "@/lib/account-rate-limit";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { requireVendorManagerContext } from "@/lib/auth";
import { plainTextExportResponse } from "@/lib/csv-export";
import { checkRateLimit } from "@/lib/rate-limit";
import { requireRecentMfa } from "@/lib/recent-mfa";

/**
 * WO-D1: the common gate of the registrant, customer and order CSV exports.
 * These files carry unmasked names, e-mail addresses and phone numbers, so
 * the controls are re-verification and the audit trail instead of masking:
 *
 * 1. owner/admin of the current vendor (`requireVendorManagerContext`);
 * 2. MFA verified within the last 15 minutes (`requireRecentMfa`);
 * 3. at most 5 downloads a minute per account (IP layer and account layer);
 * 4. at most 10,000 rows per file, otherwise 413 with a plain explanation;
 * 5. one AuditLog row per download with counts and filters, never contents.
 */
export const PERSONAL_DATA_EXPORT_MAX_ROWS = 10_000;
export const PERSONAL_DATA_EXPORT_BATCH_SIZE = 500;
export const PERSONAL_DATA_EXPORT_RATE_LIMIT = { limit: 5, windowMs: 60_000 } as const;

export { PERSONAL_DATA_EXPORT_NOTICE } from "@/lib/personal-data-export-notice";

export type PersonalDataExportActor = {
  vendorId: string;
  userId: string;
  actorLabel: string;
};

export type PersonalDataExportAuthorization =
  | { ok: true; actor: PersonalDataExportActor; vendor: Awaited<ReturnType<typeof requireVendorManagerContext>>["vendor"]; auth: Awaited<ReturnType<typeof requireVendorManagerContext>>["auth"] }
  | { ok: false; response: Response };

/**
 * Role guard, step-up and rate limit, in that order. A user who has not
 * verified recently is redirected to /mfa/verify and comes back to
 * `listPath`, where the download is started again on purpose.
 */
export async function authorizePersonalDataExport(request: Request, listPath: string): Promise<PersonalDataExportAuthorization> {
  const { auth, vendor } = await requireVendorManagerContext(listPath);
  requireRecentMfa(auth, { nextPath: listPath });

  const { limit, windowMs } = PERSONAL_DATA_EXPORT_RATE_LIMIT;
  const limited = await checkRateLimit(request, `personal-data-export:${auth.user.id}`, limit, windowMs)
    ?? await checkAccountRateLimit("personal_data_export", auth.user.id);
  if (limited) {
    const retryAfter = limited.headers.get("Retry-After");
    const message = limited.status === 429
      ? "匯出太頻繁了，請等一分鐘後再試。"
      : "暫時無法匯出，請稍後再試。";
    return { ok: false, response: plainTextExportResponse(limited.status, message, retryAfter ? { "Retry-After": retryAfter } : {}) };
  }

  return {
    ok: true,
    auth,
    vendor,
    actor: { vendorId: vendor.id, userId: auth.user.id, actorLabel: auth.member?.role ?? "manager" },
  };
}

export function exportNotFoundResponse(message: string) {
  return plainTextExportResponse(404, message);
}

/** More rows than one file may hold: refuse instead of silently truncating. */
export function tooManyRowsResponse(narrowingHint: string) {
  return plainTextExportResponse(
    413,
    `這次要匯出的資料超過 ${PERSONAL_DATA_EXPORT_MAX_ROWS.toLocaleString("en-US")} 筆，無法一次下載。${narrowingHint}`,
  );
}

export type ExportDateRange = {
  /** `YYYY-MM-DD` in Taiwan time, as entered. */
  from: string | null;
  to: string | null;
  /** Inclusive lower bound (start of `from`). */
  gte?: Date;
  /** Exclusive upper bound (start of the day after `to`). */
  lt?: Date;
};

const DATE_INPUT = /^(\d{4})-(\d{2})-(\d{2})$/u;

function taipeiStartOfDay(value: string) {
  const match = DATE_INPUT.exec(value);
  if (!match) return null;
  const [, year, month, day] = match;
  const date = new Date(`${year}-${month}-${day}T00:00:00+08:00`);
  if (Number.isNaN(date.getTime())) return null;
  // Reject impossible calendar dates such as 2026-02-31.
  const check = new Date(date.getTime() + 8 * 60 * 60_000);
  if (check.getUTCFullYear() !== Number(year) || check.getUTCMonth() + 1 !== Number(month) || check.getUTCDate() !== Number(day)) return null;
  return date;
}

/**
 * Optional `from`/`to` (both inclusive, Taiwan calendar days). Empty values
 * mean no bound.
 */
export function parseExportDateRange(searchParams: URLSearchParams): { ok: true; range: ExportDateRange } | { ok: false; message: string } {
  const from = searchParams.get("from")?.trim() || null;
  const to = searchParams.get("to")?.trim() || null;
  const gte = from ? taipeiStartOfDay(from) : undefined;
  const toStart = to ? taipeiStartOfDay(to) : undefined;
  if (gte === null || toStart === null) return { ok: false, message: "日期格式不正確，請用日期選擇器重新選擇。" };
  if (gte && toStart && gte > toStart) return { ok: false, message: "開始日期不能晚於結束日期。" };
  const lt = toStart ? new Date(toStart.getTime() + 24 * 60 * 60_000) : undefined;
  return { ok: true, range: { from, to, ...(gte ? { gte } : {}), ...(lt ? { lt } : {}) } };
}

/**
 * `createdAt` bounds of one export. `asOf` freezes the row set at the moment
 * the count is taken, so rows created while the file streams do not push it
 * past the counted (and audited) size.
 */
export function exportCreatedAtWhere(range: ExportDateRange, asOf: Date) {
  return { lte: asOf, ...(range.gte ? { gte: range.gte } : {}), ...(range.lt ? { lt: range.lt } : {}) };
}

export type KeysetCursor = { createdAt: Date; id: string };

/** Rows strictly after `cursor` in `createdAt desc, id desc` order. */
export function createdAtDescAfter(cursor: KeysetCursor) {
  return {
    OR: [
      { createdAt: { lt: cursor.createdAt } },
      { createdAt: cursor.createdAt, id: { lt: cursor.id } },
    ],
  };
}

/**
 * Reads rows newest first in batches with a keyset cursor (never OFFSET) and
 * yields each batch mapped to CSV rows. Stops at `maxRows` even if the source
 * grew, as a second guard behind the counted limit.
 */
export async function* keysetBatches<T extends KeysetCursor, R>(
  fetchPage: (after: KeysetCursor | null, take: number) => Promise<T[]>,
  mapPage: (page: T[]) => R[] | Promise<R[]>,
  options: { batchSize?: number; maxRows?: number } = {},
): AsyncGenerator<R[]> {
  const batchSize = options.batchSize ?? PERSONAL_DATA_EXPORT_BATCH_SIZE;
  const maxRows = options.maxRows ?? PERSONAL_DATA_EXPORT_MAX_ROWS;
  let cursor: KeysetCursor | null = null;
  let sent = 0;
  while (sent < maxRows) {
    const take = Math.min(batchSize, maxRows - sent);
    const page = await fetchPage(cursor, take);
    if (page.length === 0) return;
    yield await mapPage(page);
    sent += page.length;
    const last = page[page.length - 1]!;
    cursor = { createdAt: last.createdAt, id: last.id };
    if (page.length < take) return;
  }
}

/**
 * Audit trail of one download: who, which export, how many rows and which
 * filters. Filters must already be free of personal data (search text is
 * recorded only as present or absent).
 */
export async function writePersonalDataExportAudit(input: {
  actor: PersonalDataExportActor;
  action: "download_registrations_csv" | "download_customers_csv" | "download_orders_csv";
  targetType: string;
  targetId?: string | null;
  rowCount: number;
  filters: Record<string, string | number | boolean | null>;
}) {
  await writeAuditLog({
    vendorId: input.actor.vendorId,
    actorId: input.actor.userId,
    actorLabel: input.actor.actorLabel,
    action: input.action,
    targetType: input.targetType,
    targetId: input.targetId ?? null,
    after: auditSnapshot({ rowCount: input.rowCount, filters: input.filters }),
  });
}
