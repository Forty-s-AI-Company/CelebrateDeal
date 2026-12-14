import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  captureOperationalError: vi.fn(),
  /** Like a real call outside a request scope unless a test collects the tasks. */
  after: vi.fn<(task: unknown) => void>(() => {
    throw new Error("`after` was called outside a request scope");
  }),
}));

vi.mock("@/lib/auth", () => ({ requireVendorManagerContext: vi.fn() }));
vi.mock("@/lib/audit", () => ({ auditSnapshot: (value: unknown) => value, writeAuditLog: vi.fn() }));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.captureOperationalError }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: mocks.after }));

import { ACCOUNT_RATE_LIMITS } from "@/lib/account-rate-limit";
import { csvStreamResponse } from "@/lib/csv-export";
import { inMemoryConcurrencyLeaseCountForTests, resetInMemoryRateLimitForTests } from "@/lib/rate-limit";
import {
  createdAtDescAfter,
  keysetBatches,
  logPersonalDataExportStreamFailure,
  isRetryablePersonalDataExportReadError,
  PERSONAL_DATA_EXPORT_ALLOW,
  PERSONAL_DATA_EXPORT_BUSY_RETRY_AFTER_MAX_SECONDS,
  PERSONAL_DATA_EXPORT_MAX_CONCURRENT_PER_VENDOR,
  PERSONAL_DATA_EXPORT_MAX_ROWS,
  PERSONAL_DATA_EXPORT_READ_ATTEMPTS,
  PERSONAL_DATA_EXPORT_READ_RETRY_DELAYS_MS,
  PERSONAL_DATA_EXPORT_SLOT_TTL_MS,
  PERSONAL_DATA_EXPORT_STREAM_DEADLINE_MS,
  PERSONAL_DATA_ORDER_EXPORT_MAX_ROWS,
  personalDataExportHeadResponse,
  personalDataExportOptionsResponse,
  PersonalDataExportDeadlineError,
  PersonalDataExportLimitError,
  type KeysetCursor,
  withPersonalDataExportSlot,
} from "./personal-data-export";

type Row = KeysetCursor;

/** An in-memory source with the same ordering and cursor rule as the routes. */
function source(rows: Row[]) {
  const sorted = [...rows].sort((left, right) => (
    right.createdAt.getTime() - left.createdAt.getTime() || (right.id < left.id ? -1 : right.id > left.id ? 1 : 0)
  ));
  const takes: number[] = [];
  const fetchPage = async (after: KeysetCursor | null, take: number) => {
    takes.push(take);
    const remaining = after
      ? sorted.filter((row) => (
          row.createdAt < after.createdAt || (row.createdAt.getTime() === after.createdAt.getTime() && row.id < after.id)
        ))
      : sorted;
    return remaining.slice(0, take);
  };
  return { fetchPage, takes };
}

function rows(count: number, createdAt: (index: number) => Date) {
  return Array.from({ length: count }, (_, index) => ({ id: `row-${String(index).padStart(5, "0")}`, createdAt: createdAt(index) }));
}

async function collect(iterator: AsyncGenerator<string[]>) {
  const out: string[] = [];
  for await (const batch of iterator) out.push(...batch);
  return out;
}

const ids = (page: Row[]) => page.map((row) => row.id);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("keysetBatches", () => {
  it("pages through rows that share one timestamp without skipping or repeating any", async () => {
    const sameInstant = new Date("2026-12-01T00:00:00.000Z");
    const data = rows(7, () => sameInstant);
    const { fetchPage, takes } = source(data);
    const exported = await collect(keysetBatches(fetchPage, ids, { batchSize: 2, maxRows: 100 }));
    expect(exported).toHaveLength(7);
    expect(new Set(exported).size).toBe(7);
    expect(exported).toEqual(data.map((row) => row.id).sort().reverse());
    expect(takes).toEqual([2, 2, 2, 2]);
  });

  it("keeps the order across batches when timestamps tie at a batch boundary", async () => {
    const data = rows(6, (index) => new Date(Date.UTC(2026, 11, 1, 0, 0, index < 3 ? 1 : 0)));
    const { fetchPage } = source(data);
    const exported = await collect(keysetBatches(fetchPage, ids, { batchSize: 2, maxRows: 100 }));
    expect(exported).toEqual(["row-00002", "row-00001", "row-00000", "row-00005", "row-00004", "row-00003"]);
  });

  it("stops cleanly when the source holds exactly the limit", async () => {
    const data = rows(5, (index) => new Date(Date.UTC(2026, 11, 1, 0, 0, index)));
    const { fetchPage, takes } = source(data);
    const exported = await collect(keysetBatches(fetchPage, ids, { batchSize: 2, maxRows: 5 }));
    expect(exported).toHaveLength(5);
    // The last read asks for one more row beyond the limit and finds none.
    expect(takes).toEqual([2, 2, 1, 1]);
  });

  it("fails instead of silently dropping a row when the source holds more than the limit", async () => {
    const data = rows(6, (index) => new Date(Date.UTC(2026, 11, 1, 0, 0, index)));
    const { fetchPage } = source(data);
    const iterator = keysetBatches(fetchPage, ids, { batchSize: 2, maxRows: 5 });
    const seen: string[] = [];
    await expect((async () => {
      for await (const batch of iterator) seen.push(...batch);
    })()).rejects.toBeInstanceOf(PersonalDataExportLimitError);
    expect(seen).toHaveLength(5);
  });

  it("stops at the 500,000-row registrant limit with one overflow probe (A14-06: no longer 10,000)", async () => {
    let calls = 0;
    let lastTake = 0;
    let served = 0;
    // A source that keeps growing: every read returns a full page. Rows are
    // only counted, never kept, so the test stays light.
    const fetchPage = async (_after: KeysetCursor | null, take: number) => {
      calls += 1;
      lastTake = take;
      const page = Array.from({ length: take }, () => ({ id: `row-${served}`, createdAt: new Date(Date.UTC(2026, 0, 1) - served++ * 1000) }));
      return page;
    };
    let rowsOut = 0;
    await expect((async () => {
      for await (const batch of keysetBatches(fetchPage, (page) => [page.length], { maxRows: PERSONAL_DATA_EXPORT_MAX_ROWS })) rowsOut += batch[0]!;
    })()).rejects.toBeInstanceOf(PersonalDataExportLimitError);
    expect(PERSONAL_DATA_EXPORT_MAX_ROWS).toBe(500_000);
    expect(rowsOut).toBe(500_000);
    // 1,000 full batches of 500, then the one-row overflow probe.
    expect(calls).toBe(1_001);
    expect(lastTake).toBe(1);
  });
});

describe("createdAtDescAfter", () => {
  it("adds the redundant createdAt bound so the index scan starts at the cursor (A14-06)", () => {
    const cursor = { createdAt: new Date("2026-12-01T00:00:00.000Z"), id: "row-5" };
    expect(createdAtDescAfter(cursor)).toEqual({
      createdAt: { lte: cursor.createdAt },
      OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: "row-5" } }],
    });
  });
});

describe("export limits (A14-06)", () => {
  it("lifts the registrant and order exports far above the old 10,000 rows", () => {
    expect(PERSONAL_DATA_EXPORT_MAX_ROWS).toBe(500_000);
    expect(PERSONAL_DATA_ORDER_EXPORT_MAX_ROWS).toBe(200_000);
  });
});

describe("keysetBatches deadline (A14-06)", () => {
  it("stops before the platform limit with a deadline error instead of a cut connection", () => {
    expect(PERSONAL_DATA_EXPORT_STREAM_DEADLINE_MS).toBe(270_000);
    expect(PERSONAL_DATA_EXPORT_STREAM_DEADLINE_MS).toBeLessThan(300_000);
  });

  it("fails the download once a read would start past the deadline, after the batches already sent", async () => {
    const data = rows(6, (index) => new Date(Date.UTC(2026, 11, 1, 0, 0, index)));
    const { fetchPage, takes } = source(data);
    let clock = 0;
    const iterator = keysetBatches(fetchPage, (page) => {
      // Each batch "takes" 40 seconds to read and send.
      clock += 40_000;
      return ids(page);
    }, { batchSize: 2, maxRows: 100, deadlineMs: 60_000, now: () => clock });
    const seen: string[] = [];
    await expect((async () => {
      for await (const batch of iterator) seen.push(...batch);
    })()).rejects.toBeInstanceOf(PersonalDataExportDeadlineError);
    // 0 s and 40 s start a read; at 80 s the next read is refused.
    expect(seen).toHaveLength(4);
    expect(takes).toEqual([2, 2]);
  });

  it("finishes normally when every read starts within the deadline", async () => {
    const data = rows(5, (index) => new Date(Date.UTC(2026, 11, 1, 0, 0, index)));
    const { fetchPage } = source(data);
    let clock = 0;
    const exported = await collect(keysetBatches(fetchPage, (page) => {
      clock += 10_000;
      return ids(page);
    }, { batchSize: 2, maxRows: 100, deadlineMs: 60_000, now: () => clock }));
    expect(exported).toHaveLength(5);
  });
});

function knownError(code: string, meta?: Record<string, unknown>) {
  return new Prisma.PrismaClientKnownRequestError(`synthetic ${code}`, { code, clientVersion: "test", ...(meta ? { meta } : {}) });
}

describe("keysetBatches read retries (A14-06 review MINOR-3)", () => {
  it("retries only pool-busy, serialization and deadlock errors", () => {
    expect(PERSONAL_DATA_EXPORT_READ_ATTEMPTS).toBe(3);
    expect(PERSONAL_DATA_EXPORT_READ_RETRY_DELAYS_MS).toEqual([200, 800]);
    for (const code of ["P2028", "P2024", "P2034", "40001", "40P01"]) expect(isRetryablePersonalDataExportReadError(knownError(code)), code).toBe(true);
    for (const error of [knownError("P2002"), knownError("P2025"), new Error("P2028 in a message only"), new TypeError("bad")]) {
      expect(isRetryablePersonalDataExportReadError(error)).toBe(false);
    }
  });

  it("reads a batch again after a short pause when the pool is busy, without skipping or repeating rows", async () => {
    const data = rows(5, (index) => new Date(Date.UTC(2026, 11, 1, 0, 0, index)));
    const { fetchPage } = source(data);
    const failures = [knownError("P2028"), knownError("P2034")];
    const calls: Array<KeysetCursor | null> = [];
    const flaky = async (after: KeysetCursor | null, take: number) => {
      calls.push(after);
      // The second batch fails twice before it is read.
      if (calls.length === 2 || calls.length === 3) throw failures.shift()!;
      return fetchPage(after, take);
    };
    const pauses: number[] = [];
    const exported = await collect(keysetBatches(flaky, ids, { batchSize: 2, maxRows: 100, sleep: async (ms) => { pauses.push(ms); } }));
    expect(exported).toEqual(data.map((row) => row.id).reverse());
    expect(pauses).toEqual([200, 800]);
    // The retried reads use the same cursor as the failed one.
    expect(calls[1]).toEqual(calls[2]);
    expect(calls[2]).toEqual(calls[3]);
  });

  it("fails the download after the third failed read of the same batch", async () => {
    const busy = vi.fn(async () => { throw knownError("P2024"); });
    const pauses: number[] = [];
    await expect(collect(keysetBatches(busy, ids, { maxRows: 100, sleep: async (ms) => { pauses.push(ms); } }))).rejects.toMatchObject({ code: "P2024" });
    expect(busy).toHaveBeenCalledTimes(3);
    expect(pauses).toEqual([200, 800]);
  });

  it("does not retry an error that is not transient", async () => {
    const broken = vi.fn(async () => { throw knownError("P2025"); });
    const sleep = vi.fn(async () => undefined);
    await expect(collect(keysetBatches(broken, ids, { maxRows: 100, sleep }))).rejects.toMatchObject({ code: "P2025" });
    expect(broken).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("does not retry past the deadline", async () => {
    let clock = 0;
    const busy = vi.fn(async () => { throw knownError("P2028"); });
    // The pause (or a slow pool) carries the clock past the 60 s budget.
    const sleep = async () => { clock += 61_000; };
    await expect(collect(keysetBatches(busy, ids, { maxRows: 100, deadlineMs: 60_000, now: () => clock, sleep }))).rejects.toBeInstanceOf(PersonalDataExportDeadlineError);
    // First read at 0 s, the retry after the first pause would start past 60 s.
    expect(busy).toHaveBeenCalledTimes(1);
  });

  it("counts the deadline from the request start the route passes", async () => {
    const { fetchPage } = source(rows(3, (index) => new Date(Date.UTC(2026, 11, 1, 0, 0, index))));
    const read = vi.fn(fetchPage);
    // The checks, count and audit already took 61 s of a 60 s budget.
    await expect(collect(keysetBatches(read, ids, { maxRows: 100, deadlineMs: 60_000, startedAt: 0, now: () => 61_000 }))).rejects.toBeInstanceOf(PersonalDataExportDeadlineError);
    expect(read).not.toHaveBeenCalled();
  });
});

describe("logPersonalDataExportStreamFailure", () => {
  it("records only fixed labels: no message, contents or ids", () => {
    logPersonalDataExportStreamFailure("orders")(new Error("timeout reading buyer@example.test for order-123"));
    logPersonalDataExportStreamFailure("registrations")(new PersonalDataExportLimitError());
    logPersonalDataExportStreamFailure("orders")(new PersonalDataExportDeadlineError());
    expect(mocks.captureOperationalError.mock.calls.map(([, context]) => context)).toEqual([
      { source: "personal_data_export", operation: "orders", status: "stream_failed" },
      { source: "personal_data_export", operation: "registrations", status: "row_limit_exceeded" },
      { source: "personal_data_export", operation: "orders", status: "deadline_exceeded" },
    ]);
  });
});

describe("rate limit definition", () => {
  it("has one shared definition for the IP and account layers", () => {
    expect(ACCOUNT_RATE_LIMITS.personal_data_export).toEqual({ limit: 5, windowMs: 60_000 });
  });
});

describe("withPersonalDataExportSlot (A15-03)", () => {
  const VENDOR = "vendor-synthetic-slots";
  const slotKey = `personal-data-export-stream:${VENDOR}`;

  /** A started export whose stream nobody reads yet. */
  function exportRequest(signal?: AbortSignal) {
    return new Request("https://app.example.test/orders/export", signal ? { signal } : {});
  }

  function openStream(vendorId = VENDOR, request = exportRequest()) {
    return withPersonalDataExportSlot(request, vendorId, async (slot) => {
      async function* batches() {
        yield [["row"]];
      }
      return csvStreamResponse({ filename: "x.csv", header: ["v"], batches: batches(), onSettled: slot.releaseWhenStreamSettles() });
    });
  }

  beforeEach(() => {
    vi.stubEnv("RATE_LIMIT_PROVIDER", "memory");
  });
  afterEach(() => {
    resetInMemoryRateLimitForTests();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("outlives the stream deadline and the platform's 300 s limit, and asks for a short retry", () => {
    expect(PERSONAL_DATA_EXPORT_MAX_CONCURRENT_PER_VENDOR).toBe(2);
    expect(PERSONAL_DATA_EXPORT_SLOT_TTL_MS).toBeGreaterThan(PERSONAL_DATA_EXPORT_STREAM_DEADLINE_MS);
    expect(PERSONAL_DATA_EXPORT_SLOT_TTL_MS).toBeGreaterThan(300_000);
    expect(PERSONAL_DATA_EXPORT_BUSY_RETRY_AFTER_MAX_SECONDS).toBeLessThanOrEqual(60);
  });

  it("refuses a third stream of the same vendor with 429, a plain message and a short Retry-After", async () => {
    const first = await openStream();
    const second = await openStream();
    expect([first.status, second.status]).toEqual([200, 200]);
    const start = vi.fn();
    const refused = await withPersonalDataExportSlot(exportRequest(), VENDOR, start);
    expect(start).not.toHaveBeenCalled();
    expect(refused.status).toBe(429);
    expect(refused.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(refused.headers.get("retry-after")).toBe(String(PERSONAL_DATA_EXPORT_BUSY_RETRY_AFTER_MAX_SECONDS));
    expect(await refused.text()).toBe("目前已有 2 個匯出正在進行，請等其中一個下載完成後再試。");
    // Another vendor is not affected.
    expect((await openStream("vendor-synthetic-other")).status).toBe(200);
  });

  it("gives the slot back when the stream finishes", async () => {
    const first = await openStream();
    await openStream();
    expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(2);
    await first.text();
    expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(1);
    expect((await openStream()).status).toBe(200);
  });

  it("gives the slot back when the client cancels the download", async () => {
    const first = await openStream();
    await first.body!.cancel();
    expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(0);
  });

  it("gives the slot back when the export answers without a stream (413, 404, ...)", async () => {
    const response = await withPersonalDataExportSlot(exportRequest(), VENDOR, async () => new Response("too many", { status: 413 }));
    expect(response.status).toBe(413);
    expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(0);
  });

  it("gives the slot back and rethrows when the export fails before streaming", async () => {
    await expect(withPersonalDataExportSlot(exportRequest(), VENDOR, async () => {
      throw new Error("audit write failed");
    })).rejects.toThrow("audit write failed");
    expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(0);
  });

  it("keeps a slot whose stream is never read only until its TTL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await openStream();
    await openStream();
    expect((await openStream()).status).toBe(429);
    vi.advanceTimersByTime(PERSONAL_DATA_EXPORT_SLOT_TTL_MS);
    expect((await openStream()).status).toBe(200);
  });

  it("gives the slot back when the request aborts before anyone reads the stream (review MAJOR-1)", async () => {
    const controller = new AbortController();
    const response = await openStream(VENDOR, exportRequest(controller.signal));
    expect(response.status).toBe(200);
    expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(1);
    controller.abort();
    await vi.waitFor(() => expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(0));
    // A later cancel of the same body does not release anything twice.
    await response.body!.cancel();
    expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(0);
  });

  it("gives the slot back at once when the request had already aborted at the hand-over", async () => {
    const controller = new AbortController();
    controller.abort();
    await openStream(VENDOR, exportRequest(controller.signal));
    await vi.waitFor(() => expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(0));
  });

  it("does not release twice when the stream finishes and the request closes afterwards", async () => {
    const controller = new AbortController();
    const first = await openStream(VENDOR, exportRequest(controller.signal));
    const second = await openStream();
    await first.text();
    controller.abort();
    // The other stream still holds its slot.
    expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(1);
    await second.text();
    expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(0);
  });

  it("gives the slot back when the export throws after handing it over", async () => {
    await expect(withPersonalDataExportSlot(exportRequest(), VENDOR, async (slot) => {
      slot.releaseWhenStreamSettles();
      throw new Error("stream could not be built");
    })).rejects.toThrow("stream could not be built");
    expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(0);
  });

  it("keeps the function alive with after() until the handed-over slot is released (review MINOR-2)", async () => {
    const tasks: Promise<unknown>[] = [];
    // Only the one hand-over below calls after(); later tests keep the default.
    mocks.after.mockImplementationOnce((task: unknown) => {
      tasks.push(task as Promise<unknown>);
    });
    // No hand-over (413): released before returning, nothing to keep alive.
    await withPersonalDataExportSlot(exportRequest(), VENDOR, async () => new Response("too many", { status: 413 }));
    expect(tasks).toHaveLength(0);

    const response = await openStream();
    expect(tasks).toHaveLength(1);
    let settled = false;
    void tasks[0]!.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    await response.text();
    await vi.waitFor(() => expect(settled).toBe(true));
    expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(0);
  });

  it("answers HEAD with 405 and the same Allow as OPTIONS (review MINOR-1, re-check NIT-D)", async () => {
    const response = personalDataExportHeadResponse();
    expect(response.status).toBe(405);
    expect(PERSONAL_DATA_EXPORT_ALLOW).toBe("GET, OPTIONS");
    expect(response.headers.get("allow")).toBe("GET, OPTIONS");
    expect(await response.text()).toBe("請在後台的清單頁按匯出按鈕下載。");

    const options = personalDataExportOptionsResponse();
    expect(options.status).toBe(204);
    expect(options.headers.get("allow")).toBe(response.headers.get("allow"));
    expect(options.body).toBeNull();
  });

  it("releases a handed-over slot at its TTL when nothing else does, so after() settles (re-check NIT-A)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const tasks: Promise<unknown>[] = [];
    mocks.after.mockImplementationOnce((task: unknown) => {
      tasks.push(task as Promise<unknown>);
    });
    // Handed over, then never read, cancelled or aborted: what is left when
    // Next fails between the handler and reading the body.
    await openStream();
    expect(tasks).toHaveLength(1);
    let settled = false;
    void tasks[0]!.then(() => {
      settled = true;
    });
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(PERSONAL_DATA_EXPORT_SLOT_TTL_MS - 1);
    expect(settled).toBe(false);
    expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await tasks[0];
    expect(settled).toBe(true);
    // Released by the timer (Date is real, so the lease had not expired yet).
    expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the TTL timer once the stream released the slot (re-check NIT-A)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const response = await openStream();
    expect(vi.getTimerCount()).toBe(1);
    await response.text();
    expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(0);
    // The release settles on a later microtask than the stream end.
    for (let flush = 0; flush < 5 && vi.getTimerCount() > 0; flush += 1) await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never lets the TTL timer keep the process running (re-check NIT-A)", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const response = await openStream();
      const index = setTimeoutSpy.mock.calls.findIndex(([, delay]) => delay === PERSONAL_DATA_EXPORT_SLOT_TTL_MS);
      expect(index).toBeGreaterThanOrEqual(0);
      const timer = setTimeoutSpy.mock.results[index]!.value as NodeJS.Timeout;
      expect(timer.hasRef()).toBe(false);
      await response.text();
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it("gives the slot back at once when a hand-over returns a response without a body (re-check NIT-B)", async () => {
    mocks.after.mockClear();
    const controller = new AbortController();
    const response = await withPersonalDataExportSlot(exportRequest(controller.signal), VENDOR, async (slot) => {
      slot.releaseWhenStreamSettles();
      return new Response(null, { status: 204 });
    });
    expect(response.status).toBe(204);
    // Not left to the abort, the TTL timer or after().
    expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(0);
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it("frees the slot at the abort while the batch read in flight still runs (re-check NIT-C)", async () => {
    const controller = new AbortController();
    let finishRead: () => void = () => undefined;
    let readStarted = false;
    const response = await withPersonalDataExportSlot(exportRequest(controller.signal), VENDOR, async (slot) => {
      async function* batches() {
        readStarted = true;
        await new Promise<void>((resolve) => {
          finishRead = resolve;
        });
        yield [["row"]];
      }
      return csvStreamResponse({ filename: "x.csv", header: ["v"], batches: batches(), onSettled: slot.releaseWhenStreamSettles() });
    });
    const reader = response.body!.getReader();
    await reader.read();
    const pending = reader.read();
    await vi.waitFor(() => expect(readStarted).toBe(true));

    // The client leaves half way: Next aborts the signal and cancels the body.
    controller.abort();
    const cancelled = reader.cancel();
    await vi.waitFor(() => expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(0));
    // The read is still running, yet both slots are free: for that moment the
    // vendor can have one more stream reading than the limit (accepted, documented).
    expect((await openStream()).status).toBe(200);
    expect((await openStream()).status).toBe(200);

    finishRead();
    await pending;
    await cancelled;
    expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(2);
  });

  it("recognises the error the real Next after() throws outside a request scope (A16-02 review NIT-1)", async () => {
    // The real `after` from this Next version, not the mock: if a Next upgrade
    // changes its wording, this test fails instead of every test and script
    // reporting `after_unavailable`.
    const { after: realAfter } = await vi.importActual<typeof import("next/server")>("next/server");
    let thrown: unknown = null;
    try {
      realAfter(Promise.resolve());
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("outside a request scope");

    mocks.captureOperationalError.mockClear();
    mocks.after.mockImplementationOnce(() => {
      throw thrown;
    });
    const response = await openStream();
    expect(mocks.after).toHaveBeenCalled();
    expect(mocks.captureOperationalError).not.toHaveBeenCalled();
    await response.text();
    expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(0);
  });

  it("reports a failing after() inside a request once, and stays silent outside a request scope (re-check NIT-F)", async () => {
    mocks.captureOperationalError.mockClear();
    // Outside a request scope (the default mock, Next's own message): silent.
    await (await openStream()).text();
    expect(mocks.captureOperationalError).not.toHaveBeenCalled();

    const noWaitUntil = () => {
      throw new Error("`after()` will not work correctly, because `waitUntil` is not available in the current environment.");
    };
    mocks.after.mockImplementationOnce(noWaitUntil).mockImplementationOnce(noWaitUntil);
    const first = await openStream();
    const second = await openStream();
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(1);
    const [, context] = mocks.captureOperationalError.mock.calls[0]!;
    expect(context).toEqual({ source: "personal_data_export", operation: "slot_keep_alive", status: "after_unavailable" });
    expect(JSON.stringify(mocks.captureOperationalError.mock.calls)).not.toContain(VENDOR);
    // The slots are still released the usual way.
    await first.text();
    await second.text();
    expect(inMemoryConcurrencyLeaseCountForTests(slotKey)).toBe(0);
  });

  it("answers 503 when the slot store is unavailable", async () => {
    vi.stubEnv("RATE_LIMIT_PROVIDER", "upstash_redis");
    vi.stubEnv(["UPSTASH", "REDIS", "REST", "URL"].join("_"), "");
    const start = vi.fn();
    const response = await withPersonalDataExportSlot(exportRequest(), VENDOR, start);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("30");
    expect(await response.text()).toBe("暫時無法匯出，請稍後再試。");
    expect(start).not.toHaveBeenCalled();
  });
});
