/**
 * Shared CSV building blocks for every back-office download (WO-D1).
 *
 * All exports quote every cell and neutralise spreadsheet formulas the same
 * way, so a buyer or registrant name such as `=HYPERLINK(...)` is shown as
 * text instead of being evaluated when the merchant opens the file.
 */

export type CsvValue = string | number | boolean | null | undefined;

/** Excel needs the UTF-8 byte order mark to open Chinese text correctly. */
export const CSV_UTF8_BOM = "\uFEFF";

// A cell is dangerous when its first meaningful character starts a formula.
// Spreadsheet engines skip leading spaces and control characters before
// deciding, so look past them (OWASP CSV injection guidance): whitespace, C0
// and C1 controls, DEL, zero-width characters and the word joiner. Full-width
// ＝＋－＠ count as formula characters too (WO-D1 review m3).
const IGNORABLE_PREFIX = "\\s\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200d\\u2060\\ufeff";
const FORMULA_START = new RegExp(`^[${IGNORABLE_PREFIX}]*[=+\\-@\\uff1d\\uff0b\\uff0d\\uff20]`, "u");
// A value that starts with a tab, carriage return, DEL or a zero-width
// character is prefixed even when no formula follows.
const LEADING_RISKY = /^[\t\r\u007f\u200b-\u200d\ufeff]/u;

export function csvCell(value: CsvValue): string {
  const raw = String(value ?? "");
  const safe = FORMULA_START.test(raw) || LEADING_RISKY.test(raw) ? `'${raw}` : raw;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function csvRow(cells: readonly CsvValue[]): string {
  return cells.map(csvCell).join(",");
}

export type CsvLineEnding = "\n" | "\r\n";

/** Joins rows without a trailing line break (the historical export format). */
export function toCsv(rows: readonly (readonly CsvValue[])[], options: { lineEnding?: CsvLineEnding } = {}): string {
  return rows.map(csvRow).join(options.lineEnding ?? "\n");
}

/** Keeps the download name to plain ASCII so it never breaks the header. */
export function csvAttachmentFilename(base: string, fallback = "export") {
  const safe = base.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 100) || fallback;
  return safe.toLowerCase().endsWith(".csv") ? safe : `${safe}.csv`;
}

/** Response headers for a private, non-cacheable CSV attachment. */
export function csvDownloadHeaders(filename: string): Record<string, string> {
  return {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${csvAttachmentFilename(filename)}"`,
    "Cache-Control": "private, no-store, max-age=0",
    "Pragma": "no-cache",
    "X-Content-Type-Options": "nosniff",
  };
}

/** Builds the whole file in memory: for small, already bounded exports. */
export function csvResponse(rows: readonly (readonly CsvValue[])[], filename: string, options: { lineEnding?: CsvLineEnding } = {}) {
  return new Response(`${CSV_UTF8_BOM}${toCsv(rows, options)}`, { headers: csvDownloadHeaders(filename) });
}

/**
 * Streams the header and then each batch of rows as it is read, so a large
 * export never holds the whole file in memory. Every line ends with CRLF
 * (RFC 4180). The source is read lazily: one batch per pull.
 *
 * `onError` is told when reading a batch fails after the response started
 * (the client only sees a broken download), so the caller can log it without
 * personal data. It must not throw; a throwing hook is ignored.
 *
 * `onSettled` (A15-03) is called exactly once when the stream is over for any
 * reason: every row sent, a failed read, or the reader cancelled (the client
 * went away). The export routes release their concurrency slot there. Like
 * `onError` it must not throw.
 */
export function csvStreamResponse(input: {
  filename: string;
  header: readonly CsvValue[];
  batches: AsyncIterable<readonly (readonly CsvValue[])[]>;
  onError?: (error: unknown) => void;
  onSettled?: () => void;
}) {
  const encoder = new TextEncoder();
  const iterator = input.batches[Symbol.asyncIterator]();
  let headerSent = false;
  let settled = false;
  let cancelled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    try {
      input.onSettled?.();
    } catch {
      // A throwing hook must not change how the stream ends.
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!headerSent) {
        headerSent = true;
        controller.enqueue(encoder.encode(`${CSV_UTF8_BOM}${csvRow(input.header)}\r\n`));
        return;
      }
      try {
        // A pull that enqueues nothing is not retried by the stream, so skip
        // empty batches here until there is data or the source ends.
        for (;;) {
          const { value, done } = await iterator.next();
          if (done) {
            controller.close();
            settle();
            return;
          }
          if (value.length > 0) {
            controller.enqueue(encoder.encode(value.map((row) => `${csvRow(row)}\r\n`).join("")));
            return;
          }
        }
      } catch (error) {
        // The reader went away while this batch was read: enqueue then throws
        // on the cancelled stream. Not a failed export, so nothing is logged.
        if (cancelled) {
          settle();
          return;
        }
        // A failed read ends the download as an error instead of a silently
        // shortened file.
        try {
          input.onError?.(error);
        } catch {
          // Logging must never mask the original failure.
        }
        controller.error(error);
        settle();
      }
    },
    async cancel() {
      cancelled = true;
      try {
        await iterator.return?.();
      } finally {
        settle();
      }
    },
  });
  return new Response(stream, { headers: csvDownloadHeaders(input.filename) });
}

const TAIPEI_DATE_TIME = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Taipei",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/** `2026-12-06 14:03:00` in Taiwan time, which spreadsheets parse as a date. */
export function csvTaipeiDateTime(date: Date | null | undefined) {
  return date ? TAIPEI_DATE_TIME.format(date) : "";
}

/** A short, plain-language refusal shown when a download cannot start. */
export function plainTextExportResponse(status: number, message: string, headers: Record<string, string> = {}) {
  return new Response(message, {
    status,
    headers: {
      ...headers,
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "private, no-store, max-age=0",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
