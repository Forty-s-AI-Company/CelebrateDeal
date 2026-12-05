import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ captureOperationalError: vi.fn() }));

vi.mock("@/lib/auth", () => ({ requireVendorManagerContext: vi.fn() }));
vi.mock("@/lib/audit", () => ({ auditSnapshot: (value: unknown) => value, writeAuditLog: vi.fn() }));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.captureOperationalError }));

import { ACCOUNT_RATE_LIMITS } from "@/lib/account-rate-limit";
import {
  keysetBatches,
  logPersonalDataExportStreamFailure,
  PERSONAL_DATA_EXPORT_MAX_ROWS,
  PersonalDataExportLimitError,
  type KeysetCursor,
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
    const exported = await collect(keysetBatches(fetchPage, ids, { batchSize: 2 }));
    expect(exported).toHaveLength(7);
    expect(new Set(exported).size).toBe(7);
    expect(exported).toEqual(data.map((row) => row.id).sort().reverse());
    expect(takes).toEqual([2, 2, 2, 2]);
  });

  it("keeps the order across batches when timestamps tie at a batch boundary", async () => {
    const data = rows(6, (index) => new Date(Date.UTC(2026, 11, 1, 0, 0, index < 3 ? 1 : 0)));
    const { fetchPage } = source(data);
    const exported = await collect(keysetBatches(fetchPage, ids, { batchSize: 2 }));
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

  it("defaults to the fixed 10,000-row limit", async () => {
    const takes: number[] = [];
    let served = 0;
    // A source that keeps growing: every read returns a full page.
    const fetchPage = async (_after: KeysetCursor | null, take: number) => {
      takes.push(take);
      const page = Array.from({ length: take }, () => ({ id: `row-${served}`, createdAt: new Date(Date.UTC(2026, 0, 1) - served++ * 1000) }));
      return page;
    };
    let rowsOut = 0;
    await expect((async () => {
      for await (const batch of keysetBatches(fetchPage, (page) => page)) rowsOut += batch.length;
    })()).rejects.toBeInstanceOf(PersonalDataExportLimitError);
    expect(PERSONAL_DATA_EXPORT_MAX_ROWS).toBe(10_000);
    expect(rowsOut).toBe(10_000);
    expect(takes.at(-1)).toBe(1);
  });
});

describe("logPersonalDataExportStreamFailure", () => {
  it("records only fixed labels: no message, contents or ids", () => {
    logPersonalDataExportStreamFailure("orders")(new Error("timeout reading buyer@example.test for order-123"));
    logPersonalDataExportStreamFailure("registrations")(new PersonalDataExportLimitError());
    expect(mocks.captureOperationalError.mock.calls.map(([, context]) => context)).toEqual([
      { source: "personal_data_export", operation: "orders", status: "stream_failed" },
      { source: "personal_data_export", operation: "registrations", status: "row_limit_exceeded" },
    ]);
  });
});

describe("rate limit definition", () => {
  it("has one shared definition for the IP and account layers", () => {
    expect(ACCOUNT_RATE_LIMITS.personal_data_export).toEqual({ limit: 5, windowMs: 60_000 });
  });
});
