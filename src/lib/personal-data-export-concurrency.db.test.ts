import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A15-03: the per-vendor limit of export streams running at once, and what a
// download looks like when it breaks half way, against PostgreSQL.
const runtime = vi.hoisted(() => ({
  vendorId: "",
  captureOperationalError: vi.fn(),
  batchSize: 2 as number,
  maxRows: null as number | null,
  /** Called before every batch read of the export routes; may throw. */
  beforeFindMany: null as null | ((model: string) => Promise<void> | void),
  /** Called before the row count that precedes the stream; may wait. */
  beforeCount: null as null | ((model: string) => Promise<void> | void),
}));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: runtime.captureOperationalError }));
vi.mock("@/lib/personal-data-export", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/personal-data-export")>();
  return {
    ...actual,
    get PERSONAL_DATA_EXPORT_BATCH_SIZE() { return runtime.batchSize; },
    get PERSONAL_DATA_ORDER_EXPORT_BATCH_SIZE() { return runtime.batchSize; },
    get PERSONAL_DATA_EXPORT_MAX_ROWS() { return runtime.maxRows ?? actual.PERSONAL_DATA_EXPORT_MAX_ROWS; },
  };
});
// The real client, with a hook in front of the batch reads to inject a
// database failure part way through a download.
vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  const hooked = new Set(["formSubmission", "commerceOrder"]);
  return {
    ...actual,
    getDb: () => {
      const db = actual.getDb();
      return new Proxy(db, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver) as unknown;
          if (typeof property === "string" && hooked.has(property)) {
            const delegate = value as Record<string, unknown>;
            return new Proxy(delegate, {
              get(model, method) {
                const member = Reflect.get(model, method) as unknown;
                if (typeof member !== "function") return member;
                if (method === "count") {
                  return async (...args: unknown[]) => {
                    await runtime.beforeCount?.(property);
                    return member.apply(model, args);
                  };
                }
                if (method !== "findMany") return member.bind(model);
                return async (...args: unknown[]) => {
                  await runtime.beforeFindMany?.(property);
                  return member.apply(model, args);
                };
              },
            });
          }
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
});
vi.mock("@/lib/auth", () => ({
  // Each call is another manager of the same vendor, so the per-account
  // download limit (5 a minute) never gets in the way of the slot checks.
  requireVendorManagerContext: async () => ({
    auth: {
      user: { id: `synthetic-manager-${randomUUID()}`, mfaFactor: { id: "synthetic-factor" } },
      session: { mfaVerifiedAt: new Date() },
      member: { id: "synthetic-member", role: "owner" },
    },
    vendor: { id: runtime.vendorId },
  }),
}));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));

import { pipeToNodeResponse } from "next/dist/server/pipe-readable";
import { signalFromNodeResponse } from "next/dist/server/web/spec-extension/adapters/next-request";
import { HEAD as headInvoices, OPTIONS as optionsInvoices } from "@/app/(app)/billing/electronic-invoices/export/route";
import { HEAD as headCustomers, OPTIONS as optionsCustomers } from "@/app/(app)/customers/export/route";
import { GET as exportRegistrations, HEAD as headRegistrations, OPTIONS as optionsRegistrations } from "@/app/(app)/forms/[id]/submissions/export/route";
import { GET as exportOrders, HEAD as headOrders, OPTIONS as optionsOrders } from "@/app/(app)/orders/export/route";
import {
  PERSONAL_DATA_EXPORT_SLOT_TTL_MS,
  PERSONAL_DATA_EXPORT_STREAM_DEADLINE_MS,
} from "@/lib/personal-data-export";
import { inMemoryConcurrencyLeaseCountForTests, resetInMemoryRateLimitForTests } from "@/lib/rate-limit";

const SYNTHETIC_CSRF_SECRET = "synthetic-db-test-secret-longer-than-32-bytes";
const REGISTRATIONS = 9;

const db = new PrismaClient();
const vendors: string[] = [];

type Tenant = { vendorId: string; formId: string };

async function tenant(label: string, registrations: number): Promise<Tenant> {
  const id = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `${label} ${id.slice(0, 6)}`, slug: id, email: `${id}@example.test` } });
  vendors.push(vendor.id);
  const form = await db.registrationForm.create({
    data: { vendorId: vendor.id, name: `${label}表單`, slug: randomUUID(), headline: "Register", fields: [{ key: "name", label: "姓名", type: "text", required: true }] },
  });
  await db.formSubmission.createMany({
    data: Array.from({ length: registrations }, (_, index) => ({
      formId: form.id,
      name: `${label}學員${index}`,
      email: `${label}-${index}-${id.slice(0, 6)}@example.test`,
      createdAt: new Date(Date.UTC(2026, 10, 1) + index * 60_000),
    })),
  });
  return { vendorId: vendor.id, formId: form.id };
}

function registrations(owner: Tenant, signal?: AbortSignal) {
  return exportRegistrations(
    new Request(`https://app.example.test/forms/${owner.formId}/submissions/export`, signal ? { signal } : {}),
    { params: Promise.resolve({ id: owner.formId }) },
  );
}

function orders() {
  return exportOrders(new Request("https://app.example.test/orders/export"));
}

const slotsOf = (owner: Tenant) => inMemoryConcurrencyLeaseCountForTests(`personal-data-export-stream:${owner.vendorId}`);
const auditCount = (owner: Tenant) => db.auditLog.count({ where: { vendorId: owner.vendorId } });
const loggedStatuses = () => runtime.captureOperationalError.mock.calls.map(([, context]) => (context as { status: string }).status);

let a: Tenant;
let b: Tenant;

beforeEach(async () => {
  vi.stubEnv("CSRF_SECRET", SYNTHETIC_CSRF_SECRET);
  vi.stubEnv("RATE_LIMIT_PROVIDER", "memory");
  resetInMemoryRateLimitForTests();
  runtime.captureOperationalError.mockClear();
  runtime.batchSize = 2;
  runtime.maxRows = null;
  runtime.beforeFindMany = null;
  runtime.beforeCount = null;
  a = await tenant("甲方", REGISTRATIONS);
  b = await tenant("乙方", 1);
  runtime.vendorId = a.vendorId;
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await db.auditLog.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.vendor.deleteMany({ where: { id: { in: vendors.splice(0) } } });
});
afterAll(async () => db.$disconnect());

describe("export streams per vendor (A15-03)", () => {
  it("runs two streams of one vendor across exports and refuses a third with 429 before counting or auditing", async () => {
    const first = await orders();
    const second = await registrations(a);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(slotsOf(a)).toBe(2);

    const third = await registrations(a);
    expect(third.status).toBe(429);
    expect(Number(third.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(Number(third.headers.get("retry-after"))).toBeLessThanOrEqual(30);
    expect(await third.text()).toBe("目前已有 2 個匯出正在進行，請等其中一個下載完成後再試。");
    // Only the two running downloads were audited.
    expect(await auditCount(a)).toBe(2);

    // Another vendor has its own slots and never sees A's rows.
    runtime.vendorId = b.vendorId;
    const other = await registrations(b);
    expect(other.status).toBe(200);
    expect(await other.text()).not.toContain("甲方");

    // Finishing one of A's downloads frees its slot.
    runtime.vendorId = a.vendorId;
    const lines = (await second.text()).trimEnd().split("\r\n");
    expect(lines).toHaveLength(1 + REGISTRATIONS);
    expect(slotsOf(a)).toBe(1);
    const fourth = await registrations(a);
    expect(fourth.status).toBe(200);
    await fourth.text();
    await first.text();
    expect(slotsOf(a)).toBe(0);
  });

  it("answers HEAD with 405 and OPTIONS with 204 on all four exports, both with Allow: GET, OPTIONS, without a slot or an audit row (review MINOR-1, re-check NIT-D)", async () => {
    for (const head of [headOrders, headRegistrations, headCustomers, headInvoices]) {
      const response = head();
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET, OPTIONS");
    }
    for (const options of [optionsOrders, optionsRegistrations, optionsCustomers, optionsInvoices]) {
      const response = options();
      expect(response.status).toBe(204);
      expect(response.headers.get("allow")).toBe("GET, OPTIONS");
      expect(response.body).toBeNull();
    }
    expect(slotsOf(a)).toBe(0);
    expect(await auditCount(a)).toBe(0);
  });

  it("frees the slot when the client goes away half way", async () => {
    const response = await registrations(a);
    const reader = response.body!.getReader();
    await reader.read();
    await reader.read();
    expect(slotsOf(a)).toBe(1);
    await reader.cancel();
    expect(slotsOf(a)).toBe(0);
    expect(loggedStatuses()).toEqual([]);
  });

  it("fails the download and frees the slot when a batch read fails part way", async () => {
    let reads = 0;
    runtime.beforeFindMany = () => {
      reads += 1;
      if (reads === 3) throw new Error("synthetic database failure");
    };
    const response = await registrations(a);
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow("synthetic database failure");
    expect(slotsOf(a)).toBe(0);
    expect(loggedStatuses()).toEqual(["stream_failed"]);
    expect(JSON.stringify(runtime.captureOperationalError.mock.calls.map(([, context]) => context))).not.toMatch(/甲方|example\.test/u);
  });

  it("fails the download and frees the slot at the stream deadline, long before the slot's TTL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date());
    const response = await registrations(a);
    const reader = response.body!.getReader();
    await reader.read();
    await reader.read();
    vi.advanceTimersByTime(PERSONAL_DATA_EXPORT_STREAM_DEADLINE_MS + 1);
    expect(PERSONAL_DATA_EXPORT_STREAM_DEADLINE_MS + 1).toBeLessThan(PERSONAL_DATA_EXPORT_SLOT_TTL_MS);
    await expect(reader.read()).rejects.toThrow("personal_data_export_deadline_exceeded");
    expect(slotsOf(a)).toBe(0);
    expect(loggedStatuses()).toEqual(["deadline_exceeded"]);
  });

  it("frees the slot when the export is refused as too large", async () => {
    runtime.maxRows = 3;
    const response = await registrations(a);
    expect(response.status).toBe(413);
    expect(slotsOf(a)).toBe(0);
    expect(await auditCount(a)).toBe(0);
  });

  it("frees the slot when the stream reads past the limit", async () => {
    // Rows created after the count still stream; past the fixed limit the download fails.
    runtime.maxRows = REGISTRATIONS;
    let reads = 0;
    runtime.beforeFindMany = async () => {
      reads += 1;
      if (reads === 1) await db.formSubmission.create({ data: { formId: a.formId, name: "晚到的報名", email: `late-${randomUUID()}@example.test`, createdAt: new Date(Date.UTC(2026, 9, 1)) } });
    };
    const response = await registrations(a);
    await expect(response.text()).rejects.toThrow("personal_data_export_row_limit_exceeded");
    expect(slotsOf(a)).toBe(0);
    expect(loggedStatuses()).toEqual(["row_limit_exceeded"]);
  });
});

/**
 * The route served on a real HTTP connection the way Next 16.5 serves a route
 * handler: the request's signal comes from `signalFromNodeResponse(res)` (the
 * app-route template) and the body goes through `pipeToNodeResponse` (used by
 * send-response.js). A plain Node HTTP client reads it.
 */
async function overHttp(
  route: (signal: AbortSignal) => Promise<Response>,
  client: { abortAfterBytes?: number; abortAfterMs?: number } = {},
) {
  let handled: () => void = () => undefined;
  const handlerDone = new Promise<void>((resolve) => {
    handled = resolve;
  });
  const server = http.createServer(async (_request, response) => {
    try {
      const answer = await route(signalFromNodeResponse(response));
      if (!response.destroyed) response.writeHead(answer.status, Object.fromEntries(answer.headers));
      await pipeToNodeResponse(answer.body!, response).catch(() => undefined);
    } finally {
      handled();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const result = await new Promise<{ status: number; complete: boolean; body: string; error: string | null }>((resolve) => {
      const chunks: Buffer[] = [];
      let error: string | null = null;
      const request = http.get({ host: "127.0.0.1", port, path: "/" }, (response) => {
        response.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          if (client.abortAfterBytes !== undefined && Buffer.concat(chunks).length >= client.abortAfterBytes) request.destroy();
        });
        response.on("error", (cause) => {
          error = (cause as NodeJS.ErrnoException).code ?? cause.message;
        });
        response.on("close", () => resolve({ status: response.statusCode ?? 0, complete: response.complete, body: Buffer.concat(chunks).toString("utf8"), error }));
      });
      request.on("error", (cause) => {
        error = (cause as NodeJS.ErrnoException).code ?? cause.message;
        // Gone before any response arrived.
        resolve({ status: 0, complete: false, body: "", error });
      });
      if (client.abortAfterMs !== undefined) setTimeout(() => request.destroy(), client.abortAfterMs);
    });
    await handlerDone;
    return result;
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function eventually(check: () => boolean) {
  for (let attempt = 0; attempt < 100 && !check(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  return check();
}

describe("a broken download over HTTP (A14-06 review MINOR-2, A15-03)", () => {
  it("ends a complete download normally", async () => {
    const result = await overHttp((signal) => registrations(a, signal));
    expect(result).toMatchObject({ status: 200, complete: true, error: null });
    expect(result.body.trimEnd().split("\r\n")).toHaveLength(1 + REGISTRATIONS);
    expect(slotsOf(a)).toBe(0);
  });

  it("cuts the connection on a mid-stream database failure, so the client never sees a complete file", async () => {
    let reads = 0;
    runtime.beforeFindMany = () => {
      reads += 1;
      if (reads === 3) throw new Error("synthetic database failure");
    };
    const result = await overHttp((signal) => registrations(a, signal));
    expect(result.status).toBe(200);
    // Some rows arrived, then the transfer broke instead of ending.
    expect(result.body).toContain("甲方學員");
    expect(result.complete).toBe(false);
    expect(result.error).not.toBeNull();
    expect(result.body.trimEnd().split("\r\n").length).toBeLessThan(1 + REGISTRATIONS);
    expect(slotsOf(a)).toBe(0);
    expect(loggedStatuses()).toEqual(["stream_failed"]);
  });

  it("frees the slot when the client leaves before the response starts (review MAJOR-1)", async () => {
    // The count and audit take a while; the manager gives up (or presses
    // export again) before any byte arrives. Next then never reads or
    // cancels the body, so only the request's abort signal can free the slot.
    runtime.beforeCount = () => new Promise((resolve) => setTimeout(resolve, 300));
    const result = await overHttp((signal) => registrations(a, signal), { abortAfterMs: 100 });
    expect(result.status).toBe(0);
    expect(await eventually(() => slotsOf(a) === 0)).toBe(true);
    expect(loggedStatuses()).toEqual([]);
    // Both slots are free again: two new downloads start at once.
    const first = await registrations(a);
    const second = await registrations(a);
    expect([first.status, second.status]).toEqual([200, 200]);
    await Promise.all([first.text(), second.text()]);
  });

  it("frees the slot when the request was already aborted as the stream is handed over", async () => {
    const controller = new AbortController();
    controller.abort();
    const response = await registrations(a, controller.signal);
    expect(response.status).toBe(200);
    expect(await eventually(() => slotsOf(a) === 0)).toBe(true);
  });

  it("frees the slot when the client disconnects mid-download", async () => {
    // Each batch waits a little so the client can leave between batches.
    runtime.beforeFindMany = () => new Promise((resolve) => setTimeout(resolve, 30));
    const result = await overHttp((signal) => registrations(a, signal), { abortAfterBytes: 1 });
    expect(result.complete).toBe(false);
    expect(await eventually(() => slotsOf(a) === 0)).toBe(true);
    expect(loggedStatuses()).toEqual([]);
  });
});
