import { ACCOUNT_RATE_LIMITS, checkAccountRateLimit } from "@/lib/account-rate-limit";
import { isSameSiteNavigation } from "@/lib/api-security";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { captureOperationalError } from "@/lib/monitoring";
import { requireVendorManagerContext } from "@/lib/auth";
import { plainTextExportResponse } from "@/lib/csv-export";
import { after } from "next/server";
import { acquireConcurrencyLease, checkRateLimit } from "@/lib/rate-limit";
import { requireRecentMfa } from "@/lib/recent-mfa";
import { isTransientDbBusy, isTransientTransactionConflict } from "@/lib/serializable-retry";

/**
 * WO-D1: the common gate of the registrant, customer and order CSV exports.
 * These files carry unmasked names, e-mail addresses and phone numbers, so
 * the controls are re-verification and the audit trail instead of masking:
 *
 * 0. the request starts on this site (no cross-site link or redirect);
 * 1. owner/admin of the current vendor (`requireVendorManagerContext`);
 * 2. MFA verified within the last 15 minutes (`requireRecentMfa`);
 * 3. at most 5 downloads a minute per account (IP layer and account layer,
 *    one shared limit: `ACCOUNT_RATE_LIMITS.personal_data_export`);
 * 4. at most `PERSONAL_DATA_EXPORT_MAX_CONCURRENT_PER_VENDOR` streams per
 *    vendor at once (A15-03, `withPersonalDataExportSlot`), otherwise 429;
 * 5. a fixed hard limit of rows per file, otherwise 413 with a plain
 *    explanation;
 * 6. one AuditLog row per download with counts and filters, never contents.
 *
 * A14-06: the registrant and order exports used to stop at 10,000 rows. Like
 * the customer export (A9-03) they read keyset batches and stream them, so the
 * file is never held whole; the limit below only bounds one download, and the
 * stream deadline bounds its time. Each batch starts at its cursor on the
 * `(formId|vendorId, createdAt, id)` indexes, so a batch costs the same at the
 * end of a large export as at the start.
 */
export const PERSONAL_DATA_EXPORT_MAX_ROWS = 500_000;
export const PERSONAL_DATA_EXPORT_BATCH_SIZE = 500;
/**
 * Orders cost more per row (items, the oversold check and opening the buyer
 * envelope), so their pages are smaller and their limit lower: 200,000
 * synthetic orders streamed in about a minute on a local PostgreSQL, well
 * inside the stream deadline.
 */
export const PERSONAL_DATA_ORDER_EXPORT_BATCH_SIZE = 200;
export const PERSONAL_DATA_ORDER_EXPORT_MAX_ROWS = 200_000;
/**
 * The customer export scans registrations (several per learner) and streams
 * one row per learner, so its hard limit counts registrations read, not
 * learners written. A vendor above it is told to export per form.
 */
export const PERSONAL_DATA_CUSTOMER_EXPORT_MAX_REGISTRATIONS = 500_000;
/** The electronic invoice export used to be unbounded; this is its fixed limit. */
export const PERSONAL_DATA_ELECTRONIC_INVOICE_EXPORT_MAX_ROWS = 50_000;

export type PersonalDataExportOperation = "registrations" | "customers" | "orders" | "electronic_invoices";

/** Thrown mid-stream when the source holds more rows than one file may. */
export class PersonalDataExportLimitError extends Error {
  constructor() {
    super("personal_data_export_row_limit_exceeded");
    this.name = "PersonalDataExportLimitError";
  }
}

/**
 * A14-06: how long one download may keep reading. The routes run with the
 * platform's default 300 s limit; stopping a little earlier usually ends the
 * file as a failed download with a server log (`deadline_exceeded`) instead
 * of a connection the platform cuts without a trace. All four exports count
 * from the request start (checks, count and audit included; the learner and
 * invoice exports since A15-03). The check runs before each batch read, so a browser that stops
 * reading altogether is still cut by the platform at 300 s, without this log.
 */
export const PERSONAL_DATA_EXPORT_STREAM_DEADLINE_MS = 270_000;

/**
 * A15-03 (A14-06 review MINOR-3): how many personal-data export streams one
 * vendor may run at once, across every instance and all four exports
 * (registrants, learners, orders, electronic invoices). Each stream reads its
 * batches one after another, so it holds at most one pooled connection at a
 * time; two let a manager download orders and a registrant list side by side,
 * while a vendor's several managers (each allowed 5 downloads a minute, each
 * download up to 270 s) can no longer keep a dozen streams reading at once
 * next to the live-viewer traffic on the same pools.
 */
export const PERSONAL_DATA_EXPORT_MAX_CONCURRENT_PER_VENDOR = 2;
/**
 * A slot is given back when its stream ends, fails or is cancelled. If that
 * never happens (the platform kills the function at its 300 s limit, a browser
 * that stopped reading, a lost release call), the slot expires by itself after
 * this long: past the 270 s stream deadline and the platform's 300 s limit, so
 * an export never outlives its slot.
 */
export const PERSONAL_DATA_EXPORT_SLOT_TTL_MS = 330_000;
/** A busy answer asks to retry after at most this long (a slot usually frees well before its TTL). */
export const PERSONAL_DATA_EXPORT_BUSY_RETRY_AFTER_MAX_SECONDS = 30;

/** Thrown mid-stream when a download ran past `PERSONAL_DATA_EXPORT_STREAM_DEADLINE_MS`. */
export class PersonalDataExportDeadlineError extends Error {
  constructor() {
    super("personal_data_export_deadline_exceeded");
    this.name = "PersonalDataExportDeadlineError";
  }
}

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
 * The shared download limit (5 a minute per account; IP layer and account
 * layer) as a ready refusal, or null when the download may go on. Also used by
 * the electronic invoice export, whose role guard is the finance one.
 */
export async function personalDataExportRateLimitResponse(request: Request, userId: string) {
  const { limit, windowMs } = ACCOUNT_RATE_LIMITS.personal_data_export;
  const limited = await checkRateLimit(request, `personal-data-export:${userId}`, limit, windowMs)
    ?? await checkAccountRateLimit("personal_data_export", userId);
  if (!limited) return null;
  const retryAfter = limited.headers.get("Retry-After");
  const message = limited.status === 429
    ? "匯出太頻繁了，請等一分鐘後再試。"
    : "暫時無法匯出，請稍後再試。";
  return plainTextExportResponse(limited.status, message, retryAfter ? { "Retry-After": retryAfter } : {});
}

/**
 * Same-site check, role guard, step-up and rate limit, in that order. A
 * cross-site request is refused before the session is read, so it neither
 * reads data nor writes an audit row. A user who has not verified recently is
 * redirected to /mfa/verify and comes back to `listPath`, where the download
 * is started again on purpose.
 */
export async function authorizePersonalDataExport(request: Request, listPath: string): Promise<PersonalDataExportAuthorization> {
  if (!isSameSiteNavigation(request)) {
    return { ok: false, response: plainTextExportResponse(403, "請回到後台的清單頁，按「匯出 CSV」下載。") };
  }
  const { auth, vendor } = await requireVendorManagerContext(listPath);
  requireRecentMfa(auth, { nextPath: listPath });

  const limited = await personalDataExportRateLimitResponse(request, auth.user.id);
  if (limited) return { ok: false, response: limited };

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

/**
 * The methods an export route serves (A16-02, A15-03 re-check NIT-D): GET and
 * the OPTIONS answer below. RFC 9110 asks a 405 to list them in `Allow`, and
 * the OPTIONS answer says the same, so both name exactly these two.
 */
export const PERSONAL_DATA_EXPORT_ALLOW = "GET, OPTIONS";

/**
 * A15-03 review MINOR-1: the exports answer GET only. Next would otherwise
 * serve HEAD with the GET handler: the whole export (slot, row count, audit
 * row) without anyone reading the body.
 */
export function personalDataExportHeadResponse() {
  return plainTextExportResponse(405, "請在後台的清單頁按匯出按鈕下載。", { Allow: PERSONAL_DATA_EXPORT_ALLOW });
}

/**
 * A16-02 (A15-03 re-check NIT-D): Next's automatic OPTIONS answer counts every
 * exported method, so with `HEAD` exported it would announce
 * `GET, HEAD, OPTIONS` while HEAD answers 405. The routes export this one
 * instead: 204 with the same `Allow` as the 405. It reads no session, takes no
 * slot and writes no audit row.
 */
export function personalDataExportOptionsResponse() {
  return new Response(null, {
    status: 204,
    headers: { Allow: PERSONAL_DATA_EXPORT_ALLOW, "Cache-Control": "private, no-store, max-age=0" },
  });
}

/** More rows than one file may hold: refuse instead of silently truncating. */
export function tooManyRowsResponse(narrowingHint: string, maxRows: number) {
  return plainTextExportResponse(
    413,
    `這次要匯出的資料超過 ${maxRows.toLocaleString("en-US")} 筆，無法一次下載。${narrowingHint}`,
  );
}

export type PersonalDataExportSlot = {
  /**
   * Hands the slot over to the response body: pass the returned function as
   * `csvStreamResponse`'s `onSettled`, so the slot is released when the
   * stream ends, fails or is cancelled.
   */
  releaseWhenStreamSettles: () => () => void;
};

let keepAliveFailureReported = false;

/**
 * Next's own refusal when `after` runs without its request stores (tests,
 * scripts). Next 16.5 has no public way to ask for the request store before
 * calling `after` (`workAsyncStorage` is internal and keyed by the Next
 * version), so `after` itself is the check: it throws exactly this message
 * when `workAsyncStorage` or `workUnitAsyncStorage` holds no store.
 */
function isOutsideRequestScope(error: unknown) {
  return error instanceof Error && error.message.includes("outside a request scope");
}

/**
 * Keeps a serverless invocation alive until `work` settles, through
 * `after(promise)` (Next `waitUntil`). Outside a request scope (tests,
 * scripts) `after` throws; the work then simply runs on.
 *
 * A16-02 (A15-03 re-check NIT-F): any other failure (inside a request but the
 * platform gives no `waitUntil`, or a broken `onClose`) means the release after
 * the response may be frozen before it reaches Upstash, until the slot's TTL.
 * The export still goes on (the slot is released the same way, only without a
 * longer function lifetime), and the first such failure of this instance is
 * reported with fixed labels; the error message is never sent. If a Next
 * upgrade changed the wording above, tests and scripts would report once
 * instead of staying silent.
 */
function keepAliveUntil(work: Promise<void>) {
  try {
    after(work);
  } catch (error) {
    if (isOutsideRequestScope(error) || keepAliveFailureReported) return;
    keepAliveFailureReported = true;
    captureOperationalError(error, {
      source: "personal_data_export",
      operation: "slot_keep_alive",
      status: "after_unavailable",
    });
  }
}

/**
 * A15-03: runs `start` holding one of the vendor's
 * `PERSONAL_DATA_EXPORT_MAX_CONCURRENT_PER_VENDOR` export slots, or answers
 * 429 with Retry-After when they are all taken. The lease key holds only the
 * vendor id. Call it after the input checks and before the row count, so the
 * count (a scan of up to 500,001 rows) is bounded too.
 *
 * The slot is released exactly once, by whichever comes first:
 * - `start` returns without handing it to a stream (413, 404, ...) or throws;
 * - the stream it was handed to ends, fails or is cancelled (`onSettled`);
 * - the request's signal aborts (review MAJOR-1). In a route handler that
 *   signal is `signalFromNodeResponse(res)`: it aborts when the connection
 *   closes before the response finished. A client that leaves while the
 *   count or the audit write is still running never reads or cancels the
 *   body (Next's `pipeToNodeResponse` returns at once on a destroyed
 *   response), so without this the slot would sit until its TTL.
 * The release after a hand-over is registered with `after()` (review MINOR-2),
 * so a serverless platform does not freeze the function before the release
 * call reaches Upstash.
 *
 * A16-02 (A15-03 re-check NIT-A, NIT-B):
 * - after a hand-over, an unref'd timer releases the slot at
 *   `PERSONAL_DATA_EXPORT_SLOT_TTL_MS` if nothing above has. Should Next fail
 *   after the handler returned but before it reads the body (no read, no
 *   cancel, a normally closed connection), the promise given to `after()`
 *   still settles, so `waitUntil` and a self-hosted shutdown never wait
 *   forever. The timer is cleared on release and never keeps a process up.
 * - a hand-over whose response has no body cannot settle a stream, so the
 *   slot is released before returning, as without a hand-over. (A response
 *   with some other body, such as a 413 text, is still treated as handed over;
 *   the routes only hand over inside `csvStreamResponse(...)`.)
 *
 * A download that breaks half way releases the slot at the abort, while the
 * batch read in flight may still hold a pooled connection until that read and
 * its retries end (a few seconds under heavy load), so for that moment a vendor
 * can have one extra connection reading (re-check NIT-C, accepted).
 *
 * While Upstash is down the scope uses each instance's memory, as the
 * download rate limit does (FALLBACK_RATE_LIMIT_SCOPES): an outage should not
 * stop merchants from downloading their own data, and MFA plus the
 * PostgreSQL per-account limit still apply. With Upstash not configured at
 * all the answer is 503, like every limiter.
 */
export async function withPersonalDataExportSlot(
  request: Request,
  vendorId: string,
  start: (slot: PersonalDataExportSlot) => Promise<Response>,
): Promise<Response> {
  const acquired = await acquireConcurrencyLease(
    `personal-data-export-stream:${vendorId}`,
    PERSONAL_DATA_EXPORT_MAX_CONCURRENT_PER_VENDOR,
    PERSONAL_DATA_EXPORT_SLOT_TTL_MS,
  );
  if (acquired.status === "unavailable") {
    return plainTextExportResponse(503, "暫時無法匯出，請稍後再試。", { "Retry-After": "30" });
  }
  if (acquired.status === "busy") {
    const retryAfter = Math.max(1, Math.ceil(Math.min(acquired.retryAfterSeconds, PERSONAL_DATA_EXPORT_BUSY_RETRY_AFTER_MAX_SECONDS)));
    return plainTextExportResponse(
      429,
      `目前已有 ${PERSONAL_DATA_EXPORT_MAX_CONCURRENT_PER_VENDOR} 個匯出正在進行，請等其中一個下載完成後再試。`,
      { "Retry-After": String(retryAfter) },
    );
  }
  const { lease } = acquired;
  let markReleased: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    markReleased = resolve;
  });
  let releasing: Promise<void> | null = null;
  const release = () => (releasing ??= lease.release().finally(markReleased));
  let handedOver = false;
  let response: Response;
  try {
    response = await start({
      releaseWhenStreamSettles: () => {
        handedOver = true;
        return () => {
          void release();
        };
      },
    });
  } catch (error) {
    // Even after a hand-over: a stream that was never returned cannot release it.
    await release();
    throw error;
  }
  if (!handedOver || !response.body) {
    await release();
    return response;
  }
  const { signal } = request;
  if (signal.aborted) {
    void release();
  } else {
    signal.addEventListener("abort", () => {
      void release();
    }, { once: true });
  }
  // Backstop (re-check NIT-A): never later than the slot's own expiry.
  const releaseAtTtl = setTimeout(() => {
    void release();
  }, PERSONAL_DATA_EXPORT_SLOT_TTL_MS);
  releaseAtTtl.unref();
  void released.then(() => clearTimeout(releaseAtTtl));
  // Settles once the stream, the abort above or the backstop has released the slot.
  keepAliveUntil(released);
  return response;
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

/**
 * Rows strictly after `cursor` in `createdAt desc, id desc` order.
 *
 * A14-06: the redundant `createdAt <= cursor` bound lets PostgreSQL start the
 * backward index scan at the cursor (`(vendorId|formId, createdAt, id)`
 * indexes). Without it the `OR` alone made every batch walk the index from the
 * newest row again, so a large export cost grew with the square of its size.
 */
export function createdAtDescAfter(cursor: KeysetCursor) {
  return {
    createdAt: { lte: cursor.createdAt },
    OR: [
      { createdAt: { lt: cursor.createdAt } },
      { createdAt: cursor.createdAt, id: { lt: cursor.id } },
    ],
  };
}

/**
 * A14-06 review MINOR-3: one large export makes about a thousand reads, so a
 * single short-lived database hiccup should not throw away minutes of work.
 * A batch read that fails with a retryable error (pool or connection busy,
 * P2028/P2024; serialization failure or deadlock, P2034/40001/40P01) is tried
 * again, up to `PERSONAL_DATA_EXPORT_READ_ATTEMPTS` reads in all, after these
 * short pauses. Any other error, or running out of attempts or time, still
 * fails the download. Only the batch read is retried: mapping a batch may
 * count rows (masked buyers, learners already written), so it runs once.
 */
export const PERSONAL_DATA_EXPORT_READ_ATTEMPTS = 3;
export const PERSONAL_DATA_EXPORT_READ_RETRY_DELAYS_MS = [200, 800] as const;

export function isRetryablePersonalDataExportReadError(error: unknown) {
  return isTransientDbBusy(error) || isTransientTransactionConflict(error);
}

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Reads rows newest first in batches with a keyset cursor (never OFFSET) and
 * yields each batch mapped to CSV rows.
 *
 * `maxRows` is a fixed hard limit that every caller passes (A14-06 review
 * NIT-2: no silent default), not the count taken before the stream started:
 * rows created after the count are still exported. When the source holds
 * more rows than the limit, one extra row is probed and the iterator throws
 * `PersonalDataExportLimitError`, so the download fails instead of silently
 * missing a row (WO-D1 review m2).
 *
 * A14-06: before every read (and every retry) the time since `startedAt` (the
 * request start when the route passes it, otherwise the first read) is
 * checked against `deadlineMs`; past it the iterator throws
 * `PersonalDataExportDeadlineError`. The check only runs when the browser asks
 * for the next batch: a browser that stops reading leaves the generator where
 * it is, and the platform's own limit then ends the connection without this
 * log.
 */
export async function* keysetBatches<T extends KeysetCursor, R>(
  fetchPage: (after: KeysetCursor | null, take: number) => Promise<T[]>,
  mapPage: (page: T[]) => R[] | Promise<R[]>,
  options: {
    maxRows: number;
    batchSize?: number;
    deadlineMs?: number;
    startedAt?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  },
): AsyncGenerator<R[]> {
  const batchSize = options.batchSize ?? PERSONAL_DATA_EXPORT_BATCH_SIZE;
  const maxRows = options.maxRows;
  const deadlineMs = options.deadlineMs ?? PERSONAL_DATA_EXPORT_STREAM_DEADLINE_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepFor;
  const startedAt = options.startedAt ?? now();
  const read = async (after: KeysetCursor | null, take: number) => {
    for (let attempt = 1; ; attempt += 1) {
      if (now() - startedAt > deadlineMs) throw new PersonalDataExportDeadlineError();
      try {
        return await fetchPage(after, take);
      } catch (error) {
        if (attempt >= PERSONAL_DATA_EXPORT_READ_ATTEMPTS || !isRetryablePersonalDataExportReadError(error)) throw error;
        await sleep(PERSONAL_DATA_EXPORT_READ_RETRY_DELAYS_MS[Math.min(attempt, PERSONAL_DATA_EXPORT_READ_RETRY_DELAYS_MS.length) - 1]!);
      }
    }
  };
  let cursor: KeysetCursor | null = null;
  let sent = 0;
  for (;;) {
    if (sent >= maxRows) {
      const overflow = await read(cursor, 1);
      if (overflow.length > 0) throw new PersonalDataExportLimitError();
      return;
    }
    const take = Math.min(batchSize, maxRows - sent);
    const page = await read(cursor, take);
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
  action: "download_registrations_csv" | "download_customers_csv" | "download_orders_csv" | "download_electronic_invoices_csv";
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

/**
 * Server-side record of a download that broke after the response started
 * (WO-D1 review m5). Only fixed labels and the safe error class are sent:
 * never the error message, row contents, ids or filters.
 */
export function logPersonalDataExportStreamFailure(operation: PersonalDataExportOperation) {
  return (error: unknown) => {
    captureOperationalError(error, {
      source: "personal_data_export",
      operation,
      status: error instanceof PersonalDataExportLimitError
        ? "row_limit_exceeded"
        : error instanceof PersonalDataExportDeadlineError ? "deadline_exceeded" : "stream_failed",
    });
  };
}

/**
 * The orders export falls back to the stored masks when a buyer envelope
 * cannot be opened (wrong key or damaged data). The file says how many rows
 * that affected; this records the same count for operators. Only the fixed
 * labels and the count are sent: no order id, name, address or ciphertext.
 */
export function logPersonalDataExportDecryptFailures(operation: PersonalDataExportOperation, count: number) {
  captureOperationalError(new Error("personal_data_export_decrypt_failed"), {
    source: "personal_data_export",
    operation,
    status: "decrypt_failed",
    undecryptableCount: count,
  });
}

/** The closing line of a file that contains masked rows (no ciphertext, no ids). */
export function personalDataExportDecryptNote(count: number) {
  return `# 注意：有 ${count} 筆訂單的顧客姓名與 Email 無法解開，該列已改用遮罩值；請聯絡客服確認加密金鑰與資料。`;
}
