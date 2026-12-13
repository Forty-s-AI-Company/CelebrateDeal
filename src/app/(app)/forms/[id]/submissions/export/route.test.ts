import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorManagerContext: vi.fn(),
  formFindFirst: vi.fn(),
  liveFindFirst: vi.fn(),
  submissionCount: vi.fn(),
  submissionFindMany: vi.fn(),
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
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    registrationForm: { findFirst: mocks.formFindFirst },
    live: { findFirst: mocks.liveFindFirst },
    formSubmission: { count: mocks.submissionCount, findMany: mocks.submissionFindMany },
  }),
}));

import { resetInMemoryRateLimitForTests } from "@/lib/rate-limit";
import { GET } from "./route";

function context(mfaVerifiedAt: Date | null = new Date(), mfaFactor: { id: string } | null = { id: "factor" }) {
  return {
    auth: { user: { id: "user-1", mfaFactor }, session: { mfaVerifiedAt }, member: { role: "owner" } },
    vendor: { id: "vendor-1" },
  };
}

function call(query = "") {
  return GET(new Request(`https://app.example.test/forms/form-1/submissions/export${query}`), { params: Promise.resolve({ id: "form-1" }) });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetInMemoryRateLimitForTests();
  mocks.requireVendorManagerContext.mockResolvedValue(context());
  mocks.checkAccountRateLimit.mockResolvedValue(null);
  mocks.formFindFirst.mockResolvedValue({ id: "form-1" });
  mocks.liveFindFirst.mockResolvedValue({ id: "live-1" });
  mocks.submissionCount.mockResolvedValue(1);
  mocks.submissionFindMany.mockResolvedValue([{
    id: "s-1", createdAt: new Date("2026-12-01T00:00:00.000Z"), name: "-王", email: "a@example.test", phone: null,
    verificationStatus: "VERIFIED", source: "form", live: { title: "外租戶直播", vendorId: "vendor-2" },
  }]);
});

describe("GET /forms/[id]/submissions/export", () => {
  it.each([
    ["without a factor", null, null, "redirect:/mfa/setup?reason=step_up&next=%2Fforms%2Fform-1%2Fsubmissions"],
    ["with a stale verification", { id: "factor" }, new Date(Date.now() - 16 * 60_000), "redirect:/mfa/verify?reason=step_up&next=%2Fforms%2Fform-1%2Fsubmissions"],
  ])("reads nothing %s", async (_label, factor, verifiedAt, destination) => {
    mocks.requireVendorManagerContext.mockResolvedValue(context(verifiedAt, factor));
    await expect(call()).rejects.toThrow(destination);
    expect(mocks.requireVendorManagerContext).toHaveBeenCalledWith("/forms/form-1/submissions");
    expect(mocks.formFindFirst).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("binds the form, the live and every submission query to the current vendor", async () => {
    const csv = await (await call("?liveId=live-1&verification=VERIFIED")).text();
    expect(mocks.formFindFirst).toHaveBeenCalledWith({ where: { id: "form-1", vendorId: "vendor-1" }, select: { id: true } });
    expect(mocks.liveFindFirst).toHaveBeenCalledWith({ where: { id: "live-1", vendorId: "vendor-1" }, select: { id: true } });
    const where = mocks.submissionCount.mock.calls[0][0].where;
    expect(where).toMatchObject({ formId: "form-1", form: { vendorId: "vendor-1" }, liveId: "live-1", live: { vendorId: "vendor-1" }, verificationStatus: "VERIFIED" });
    expect(mocks.submissionFindMany.mock.calls[0][0].where).toBe(where);
    // A live title from another tenant never prints; formulas are neutralised.
    expect(csv).not.toContain("外租戶直播");
    expect(csv).toContain("\"'-王\"");
  });

  it("answers 404 without an audit row for a foreign form or live", async () => {
    mocks.formFindFirst.mockResolvedValue(null);
    expect((await call()).status).toBe(404);
    mocks.formFindFirst.mockResolvedValue({ id: "form-1" });
    mocks.liveFindFirst.mockResolvedValue(null);
    expect((await call("?liveId=live-foreign")).status).toBe(404);
    expect(mocks.submissionCount).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("refuses more than 500,000 rows with 413 (A14-06: no longer 10,000)", async () => {
    mocks.submissionCount.mockResolvedValue(500_001);
    const response = await call();
    expect(response.status).toBe(413);
    expect(await response.text()).toContain("超過 500,000 筆");
    expect(mocks.submissionCount.mock.calls[0][0].take).toBe(500_001);
    expect(mocks.submissionFindMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("streams more than 10,000 registrants in batches of 500, each query bound to this vendor's form (A14-06)", async () => {
    mocks.submissionCount.mockResolvedValue(12_000);
    const rows = Array.from({ length: 12_000 }, (_, index) => ({
      id: `s-${String(index).padStart(5, "0")}`, createdAt: new Date(Date.UTC(2026, 11, 1) - index * 1000), name: `學員${index}`, email: `learner-${index}@example.test`,
      phone: null, verificationStatus: "UNVERIFIED", source: "form", live: null,
    }));
    // NIT-5: this mock ignores the cursor, so it only proves the batch size and
    // the vendor binding of every query; paging order, ties at batch
    // boundaries and tenant isolation are proven against PostgreSQL in
    // route.db.test.ts.
    mocks.submissionFindMany.mockImplementation(async ({ take }: { take: number }) => rows.splice(0, take));
    const response = await call();
    expect(response.status).toBe(200);
    const lines = (await response.text()).trimEnd().split("\r\n");
    expect(lines).toHaveLength(12_001);
    expect(new Set(lines).size).toBe(12_001);
    expect(mocks.submissionFindMany.mock.calls.length).toBeGreaterThanOrEqual(24);
    for (const [index, [args]] of mocks.submissionFindMany.mock.calls.entries()) {
      expect(args.take).toBeLessThanOrEqual(500);
      const where = index === 0 ? args.where : args.where.AND[0];
      expect(where).toMatchObject({ formId: "form-1", form: { vendorId: "vendor-1" } });
      expect(args.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
    }
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({ after: expect.objectContaining({ rowCount: 12_000 }) }));
  });

  it("passes the account-level rate limit refusal through as plain text", async () => {
    mocks.checkAccountRateLimit.mockResolvedValue(new Response(null, { status: 429, headers: { "Retry-After": "30" } }));
    const response = await call();
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("30");
    expect(mocks.checkAccountRateLimit).toHaveBeenCalledWith("personal_data_export", "user-1");
    expect(mocks.formFindFirst).not.toHaveBeenCalled();
  });
  it.each([
    ["Sec-Fetch-Site: cross-site", { "sec-fetch-site": "cross-site" }],
    ["Sec-Fetch-Site: same-site", { "sec-fetch-site": "same-site" }],
    ["a foreign Origin", { origin: "https://attacker.example" }],
    ["a foreign Referer", { referer: "https://attacker.example/page" }],
  ])("refuses a cross-site request (%s) with 403 before the session, the data or the audit (review m1)", async (_label, headers) => {
    const response = await GET(new Request("https://app.example.test/forms/form-1/submissions/export", { headers }), { params: Promise.resolve({ id: "form-1" }) });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("匯出 CSV");
    expect(mocks.requireVendorManagerContext).not.toHaveBeenCalled();
    expect(mocks.checkAccountRateLimit).not.toHaveBeenCalled();
    expect(mocks.formFindFirst).not.toHaveBeenCalled();
    expect(mocks.liveFindFirst).not.toHaveBeenCalled();
    expect(mocks.submissionCount).not.toHaveBeenCalled();
    expect(mocks.submissionFindMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("accepts a same-origin navigation from the list page", async () => {
    const headers = { "sec-fetch-site": "same-origin", referer: "https://app.example.test/somewhere" };
    const response = await GET(new Request("https://app.example.test/forms/form-1/submissions/export", { headers }), { params: Promise.resolve({ id: "form-1" }) });
    expect(response.status).toBe(200);
    await response.text();
    expect(mocks.writeAuditLog).toHaveBeenCalledTimes(1);
  });

  it("logs a mid-stream failure on the server without personal data and fails the download (review m5)", async () => {
    mocks.submissionFindMany.mockRejectedValue(new Error("lost connection while reading a@example.test"));
    const headers = {};
    const response = await GET(new Request("https://app.example.test/forms/form-1/submissions/export", { headers }), { params: Promise.resolve({ id: "form-1" }) });
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow("lost connection");
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(1);
    const [, logged] = mocks.captureOperationalError.mock.calls[0]!;
    expect(logged).toEqual({ source: "personal_data_export", operation: "registrations", status: "stream_failed" });
    expect(JSON.stringify(logged)).not.toContain("@");
  });

  it("caps the stream at the fixed limit, not the count taken before it started (review m2)", async () => {
    // One row was counted, but a second arrived before the stream read it.
    mocks.submissionCount.mockResolvedValue(1);
    const row = (id: string, name: string) => ({
      id, createdAt: new Date("2026-12-01T00:00:00.000Z"), name, email: `${id}@example.test`, phone: null,
      verificationStatus: "VERIFIED", source: "form", live: null,
    });
    mocks.submissionFindMany.mockResolvedValue([row("s-2", "新來的"), row("s-1", "原本的")]);
    const csv = await (await call()).text();
    expect(mocks.submissionFindMany.mock.calls[0][0].take).toBe(500);
    expect(csv).toContain("新來的");
    expect(csv).toContain("原本的");
  });
});
