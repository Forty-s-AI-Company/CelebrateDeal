import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorManagerContext: vi.fn(),
  getSalesProjectScope: vi.fn(),
  memberFindMany: vi.fn(),
  submissionCount: vi.fn(),
  submissionFindMany: vi.fn(),
  orderGroupBy: vi.fn(),
  writeAuditLog: vi.fn(),
  checkAccountRateLimit: vi.fn(),
  captureOperationalError: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireVendorManagerContext: mocks.requireVendorManagerContext }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));
vi.mock("@/lib/audit", () => ({ auditSnapshot: (value: unknown) => value, writeAuditLog: mocks.writeAuditLog }));
vi.mock("@/lib/account-rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/account-rate-limit")>()),
  checkAccountRateLimit: mocks.checkAccountRateLimit,
}));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.captureOperationalError }));
vi.mock("@/lib/sales-project-scope", () => ({ getSalesProjectScope: mocks.getSalesProjectScope }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    salesProjectCustomer: { findMany: mocks.memberFindMany },
    formSubmission: { count: mocks.submissionCount, findMany: mocks.submissionFindMany },
    commerceOrder: { groupBy: mocks.orderGroupBy },
  }),
}));

import { resetInMemoryRateLimitForTests } from "@/lib/rate-limit";
import { GET } from "./route";

function context(mfaVerifiedAt: Date | null = new Date()) {
  return {
    auth: { user: { id: "user-1", mfaFactor: { id: "factor" } }, session: { mfaVerifiedAt }, member: { role: "admin" } },
    vendor: { id: "vendor-1" },
  };
}

const call = () => GET(new Request("https://app.example.test/customers/export"));

beforeEach(() => {
  vi.clearAllMocks();
  resetInMemoryRateLimitForTests();
  mocks.requireVendorManagerContext.mockResolvedValue(context());
  mocks.checkAccountRateLimit.mockResolvedValue(null);
  mocks.getSalesProjectScope.mockResolvedValue({ projectId: null });
  mocks.submissionCount.mockResolvedValue(1);
  mocks.submissionFindMany.mockResolvedValue([
    { id: "s-1", createdAt: new Date("2026-12-01T00:00:00.000Z"), name: "+王", email: "a@example.test", phone: null, verificationStatus: "UNVERIFIED", source: "form", customerKeyHash: "key-1", live: null },
  ]);
  mocks.orderGroupBy.mockResolvedValue([{ automationCustomerKeyHash: "key-1", _count: { _all: 3 } }]);
});

describe("GET /customers/export", () => {
  it("redirects to MFA verification before any read when the verification is stale", async () => {
    mocks.requireVendorManagerContext.mockResolvedValue(context(new Date(Date.now() - 16 * 60_000)));
    await expect(call()).rejects.toThrow("redirect:/mfa/verify?reason=step_up&next=%2Fcustomers");
    expect(mocks.requireVendorManagerContext).toHaveBeenCalledWith("/customers");
    expect(mocks.submissionCount).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("binds every registration and order query to the current vendor and audits only the count", async () => {
    const csv = await (await call()).text();
    expect(mocks.submissionCount.mock.calls[0][0].where).toMatchObject({ form: { vendorId: "vendor-1" } });
    for (const [args] of mocks.submissionFindMany.mock.calls) expect(args.where.form).toEqual({ vendorId: "vendor-1" });
    expect(mocks.orderGroupBy.mock.calls[0][0].where).toMatchObject({ vendorId: "vendor-1", automationCustomerKeyHash: { in: ["key-1"] } });
    expect(csv).toContain("\"'+王\"");
    expect(csv).toContain("\"3\"");
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      vendorId: "vendor-1", action: "download_customers_csv", after: { rowCount: 1, filters: { projectId: null, rowCountUnit: "registrations" } },
    }));
    expect(JSON.stringify(mocks.writeAuditLog.mock.calls)).not.toContain("example.test");
  });

  it("limits a project view to the project's member identities", async () => {
    mocks.getSalesProjectScope.mockResolvedValue({ projectId: "project-1" });
    mocks.memberFindMany.mockResolvedValue([{ customerKeyHash: "key-1" }]);
    await (await call()).text();
    expect(mocks.memberFindMany).toHaveBeenCalledWith({ where: { vendorId: "vendor-1", projectId: "project-1" }, select: { customerKeyHash: true } });
    expect(mocks.submissionFindMany.mock.calls[0][0].where).toMatchObject({ form: { vendorId: "vendor-1", projectId: "project-1" }, customerKeyHash: { in: ["key-1"] } });
    expect(mocks.orderGroupBy.mock.calls[0][0].where).toMatchObject({ vendorId: "vendor-1", projectId: "project-1" });
  });

  it("does not cap learners at 10,000: it streams them in batches without loading them whole (A9-03)", async () => {
    mocks.submissionCount.mockResolvedValue(12_000);
    const rows = Array.from({ length: 12_000 }, (_, index) => ({
      id: `s-${String(index).padStart(5, "0")}`,
      createdAt: new Date(Date.UTC(2026, 11, 1) - index * 1000),
      name: `學員${index}`, email: `learner-${index}@example.test`, phone: null, verificationStatus: "UNVERIFIED", source: "form", customerKeyHash: `key-${index}`, live: null,
    }));
    mocks.submissionFindMany.mockImplementation(async ({ take }: { take: number }) => rows.splice(0, take));
    mocks.orderGroupBy.mockResolvedValue([]);
    const response = await call();
    expect(response.status).toBe(200);
    const lines = (await response.text()).trimEnd().split("\r\n");
    expect(lines).toHaveLength(12_001);
    // Never more than one batch per query.
    for (const [args] of mocks.submissionFindMany.mock.calls) expect(args.take).toBeLessThanOrEqual(500);
    expect(mocks.submissionFindMany.mock.calls.length).toBeGreaterThan(20);
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({ after: { rowCount: 12_000, filters: { projectId: null, rowCountUnit: "registrations" } } }));
  });

  it("writes a learner once even when they registered in several batches", async () => {
    const make = (id: string, at: string, name: string) => ({ id, createdAt: new Date(at), name, email: "same@example.test", phone: null, verificationStatus: "UNVERIFIED", source: "form", customerKeyHash: "key-1", live: null });
    mocks.submissionCount.mockResolvedValue(3);
    const pages = [[make("s-3", "2026-12-03T00:00:00.000Z", "最新"), make("s-2", "2026-12-02T00:00:00.000Z", "較舊")], [make("s-1", "2026-12-01T00:00:00.000Z", "最舊")]];
    mocks.submissionFindMany.mockImplementation(async ({ take }: { take: number }) => (pages.shift() ?? []).slice(0, take));
    const csv = await (await call()).text();
    expect(csv).toContain("最新");
    expect(csv).not.toContain("較舊");
    expect(csv).not.toContain("最舊");
  });

  it("refuses more than 500,000 registrations with 413 before any audit row", async () => {
    mocks.submissionCount.mockResolvedValue(500_001);
    const response = await call();
    expect(response.status).toBe(413);
    expect(await response.text()).toContain("超過 500,000 筆");
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it.each([
    ["Sec-Fetch-Site: cross-site", { "sec-fetch-site": "cross-site" }],
    ["Sec-Fetch-Site: same-site", { "sec-fetch-site": "same-site" }],
    ["a foreign Origin", { origin: "https://attacker.example" }],
    ["a foreign Referer", { referer: "https://attacker.example/page" }],
  ])("refuses a cross-site request (%s) with 403 before the session, the data or the audit (review m1)", async (_label, headers) => {
    const response = await GET(new Request("https://app.example.test/customers/export", { headers }));
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("匯出 CSV");
    expect(mocks.requireVendorManagerContext).not.toHaveBeenCalled();
    expect(mocks.checkAccountRateLimit).not.toHaveBeenCalled();
    expect(mocks.getSalesProjectScope).not.toHaveBeenCalled();
    expect(mocks.memberFindMany).not.toHaveBeenCalled();
    expect(mocks.submissionCount).not.toHaveBeenCalled();
    expect(mocks.submissionFindMany).not.toHaveBeenCalled();
    expect(mocks.orderGroupBy).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("accepts a same-origin navigation from the list page", async () => {
    const headers = { "sec-fetch-site": "same-origin", referer: "https://app.example.test/somewhere" };
    const response = await GET(new Request("https://app.example.test/customers/export", { headers }));
    expect(response.status).toBe(200);
    await response.text();
    expect(mocks.writeAuditLog).toHaveBeenCalledTimes(1);
  });

  it("logs a mid-stream failure on the server without personal data and fails the download (review m5)", async () => {
    mocks.submissionFindMany.mockRejectedValue(new Error("lost connection while reading a@example.test"));
    const headers = {};
    const response = await GET(new Request("https://app.example.test/customers/export", { headers }));
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow("lost connection");
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(1);
    const [, logged] = mocks.captureOperationalError.mock.calls[0]!;
    expect(logged).toEqual({ source: "personal_data_export", operation: "customers", status: "stream_failed" });
    expect(JSON.stringify(logged)).not.toContain("@");
  });
});
