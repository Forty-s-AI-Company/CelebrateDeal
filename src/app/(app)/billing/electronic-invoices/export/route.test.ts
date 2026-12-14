import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireFinance: vi.fn(),
  findMany: vi.fn(),
  count: vi.fn(),
  writeAuditLog: vi.fn(),
  checkAccountRateLimit: vi.fn(),
  captureOperationalError: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ requireVendorFinance: mocks.requireFinance }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));
vi.mock("@/lib/audit", () => ({ auditSnapshot: (value: unknown) => value, writeAuditLog: mocks.writeAuditLog }));
vi.mock("@/lib/account-rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/account-rate-limit")>()),
  checkAccountRateLimit: mocks.checkAccountRateLimit,
}));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.captureOperationalError }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ electronicInvoice: { findMany: mocks.findMany, count: mocks.count } }) }));
import { resetInMemoryRateLimitForTests } from "@/lib/rate-limit";
import { GET } from "./route";

const call = (query = "", headers: Record<string, string> = {}) => GET(new Request(`https://app.example.test/billing/electronic-invoices/export${query}`, { headers }));

function finance(overrides: Record<string, unknown> = {}) {
  return {
    vendor: { id: "vendor-current" },
    user: { id: "user-1", mfaFactor: { id: "factor" } },
    session: { mfaVerifiedAt: new Date() },
    member: { role: "accountant" },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetInMemoryRateLimitForTests();
  mocks.checkAccountRateLimit.mockResolvedValue(null);
  mocks.requireFinance.mockResolvedValue(finance());
  mocks.count.mockResolvedValue(1);
  mocks.findMany.mockResolvedValue([{
    id: "inv-1", createdAt: new Date("2026-09-08T00:00:00Z"),
    invoiceNumber: "AB12345678", invoiceType: "company", buyerDisplay: "=unsafe",
    amountCents: 10_500, pretaxAmountCents: 10_000, taxAmountCents: 500, status: "issued",
    issuedAt: new Date("2026-09-08T00:00:00Z"), order: { orderNumber: "ORDER-1" },
  }]);
});

describe("GET electronic invoice CSV", () => {
  it.each([
    ["without a factor", null, null, "redirect:/mfa/setup?reason=step_up&next=%2Fbilling%2Felectronic-invoices"],
    ["with a stale verification", { id: "factor" }, new Date(Date.now() - 16 * 60_000), "redirect:/mfa/verify?reason=step_up&next=%2Fbilling%2Felectronic-invoices"],
  ])("does not export buyer data %s (F-027)", async (_label, mfaFactor, mfaVerifiedAt, destination) => {
    mocks.requireFinance.mockResolvedValue(finance({ user: { id: "user-1", mfaFactor }, session: { mfaVerifiedAt } }));
    await expect(call()).rejects.toThrow(destination);
    expect(mocks.count).not.toHaveBeenCalled();
    expect(mocks.findMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("is tenant-bound, no-store, UTF-8 BOM encoded, and neutralizes spreadsheet formulas", async () => {
    const response = await call();
    const bytes = new Uint8Array(await response.clone().arrayBuffer());
    const csv = await response.text();
    expect(mocks.findMany.mock.calls[0][0].where).toMatchObject({ vendorId: "vendor-current" });
    expect(mocks.count.mock.calls[0][0].where).toMatchObject({ vendorId: "vendor-current" });
    // WO-D1: the shared CSV module adds max-age=0, Pragma and nosniff.
    expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="electronic-invoices.csv"');
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(csv).toContain("\"'=unsafe\"");
    expect(csv).toContain("AB12345678");
    // Same columns and values as before; the streamed file ends its last line with CRLF.
    expect(csv).toBe(
      '"發票號碼","訂單編號","類型","買受人／載具","含稅金額","未稅金額","營業稅","狀態","開立時間"\r\n'
      + '"AB12345678","ORDER-1","company","\'=unsafe","105","100","5","issued","2026-09-08T00:00:00.000Z"\r\n',
    );
  });

  it("writes one audit row with counts only, no buyer data (A9-03)", async () => {
    await (await call("?from=2026-09-01")).text();
    expect(mocks.writeAuditLog).toHaveBeenCalledTimes(1);
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      vendorId: "vendor-current",
      actorId: "user-1",
      actorLabel: "accountant",
      action: "download_electronic_invoices_csv",
      targetType: "ElectronicInvoiceExport",
      after: { rowCount: 1, filters: { from: "2026-09-01", to: null } },
    }));
    expect(JSON.stringify(mocks.writeAuditLog.mock.calls)).not.toMatch(/unsafe|AB12345678|ORDER-1/u);
  });

  it("is limited to 5 downloads a minute per account like the other exports", async () => {
    // The account layer counts in PostgreSQL (mocked here as a counter), so this
    // holds under every RATE_LIMIT_PROVIDER, including CI's cloudflare_waf where
    // the IP layer is skipped.
    let used = 0;
    mocks.checkAccountRateLimit.mockImplementation(async () => {
      used += 1;
      return used > 5 ? new Response("limited", { status: 429, headers: { "Retry-After": "60" } }) : null;
    });
    // Each download is read to the end, so the per-vendor stream slots (A15-03) are free again.
    for (let index = 0; index < 5; index += 1) {
      const response = await call();
      expect(response.status).toBe(200);
      await response.text();
    }
    const limited = await call();
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(mocks.checkAccountRateLimit).toHaveBeenLastCalledWith("personal_data_export", "user-1");
    expect(mocks.writeAuditLog).toHaveBeenCalledTimes(5);
  });

  it("answers 503 and reads nothing when the account limiter is unavailable", async () => {
    mocks.checkAccountRateLimit.mockResolvedValue(new Response(null, { status: 503 }));
    const response = await call();
    expect(response.status).toBe(503);
    expect(mocks.count).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it.each([
    ["Sec-Fetch-Site: cross-site", { "sec-fetch-site": "cross-site" }],
    ["a foreign Origin", { origin: "https://attacker.example" }],
  ])("refuses a cross-site request (%s) before the session, the data or the audit", async (_label, headers) => {
    const response = await call("", headers);
    expect(response.status).toBe(403);
    expect(mocks.requireFinance).not.toHaveBeenCalled();
    expect(mocks.count).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("rejects an invalid date range with 400 and refuses above 50,000 invoices with 413", async () => {
    expect((await call("?from=2026-12-05&to=2026-12-01")).status).toBe(400);
    mocks.count.mockResolvedValue(50_001);
    const response = await call();
    expect(response.status).toBe(413);
    expect(await response.text()).toContain("超過 50,000 筆");
    expect(mocks.findMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("reads in batches of at most 500 and fails the download, with a safe log, when a batch breaks", async () => {
    mocks.findMany.mockRejectedValue(new Error("lost connection while reading AB12345678"));
    const response = await call();
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow("lost connection");
    expect(mocks.findMany.mock.calls[0][0].take).toBe(500);
    const [, logged] = mocks.captureOperationalError.mock.calls[0]!;
    expect(logged).toEqual({ source: "personal_data_export", operation: "electronic_invoices", status: "stream_failed" });
  });
});
