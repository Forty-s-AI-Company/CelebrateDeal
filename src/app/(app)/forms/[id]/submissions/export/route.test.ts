import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorManagerContext: vi.fn(),
  formFindFirst: vi.fn(),
  liveFindFirst: vi.fn(),
  submissionCount: vi.fn(),
  submissionFindMany: vi.fn(),
  writeAuditLog: vi.fn(),
  checkAccountRateLimit: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireVendorManagerContext: mocks.requireVendorManagerContext }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));
vi.mock("@/lib/audit", () => ({ auditSnapshot: (value: unknown) => value, writeAuditLog: mocks.writeAuditLog }));
vi.mock("@/lib/account-rate-limit", () => ({ checkAccountRateLimit: mocks.checkAccountRateLimit }));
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

  it("refuses more than 10,000 rows with 413", async () => {
    mocks.submissionCount.mockResolvedValue(10_001);
    const response = await call();
    expect(response.status).toBe(413);
    expect(mocks.submissionCount.mock.calls[0][0].take).toBe(10_001);
    expect(mocks.submissionFindMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("passes the account-level rate limit refusal through as plain text", async () => {
    mocks.checkAccountRateLimit.mockResolvedValue(new Response(null, { status: 429, headers: { "Retry-After": "30" } }));
    const response = await call();
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("30");
    expect(mocks.checkAccountRateLimit).toHaveBeenCalledWith("personal_data_export", "user-1");
    expect(mocks.formFindFirst).not.toHaveBeenCalled();
  });
});
