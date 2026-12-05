import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorManagerContext: vi.fn(),
  getSalesProjectScope: vi.fn(),
  memberFindMany: vi.fn(),
  submissionGroupBy: vi.fn(),
  submissionFindMany: vi.fn(),
  orderGroupBy: vi.fn(),
  writeAuditLog: vi.fn(),
  checkAccountRateLimit: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireVendorManagerContext: mocks.requireVendorManagerContext }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));
vi.mock("@/lib/audit", () => ({ auditSnapshot: (value: unknown) => value, writeAuditLog: mocks.writeAuditLog }));
vi.mock("@/lib/account-rate-limit", () => ({ checkAccountRateLimit: mocks.checkAccountRateLimit }));
vi.mock("@/lib/sales-project-scope", () => ({ getSalesProjectScope: mocks.getSalesProjectScope }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    salesProjectCustomer: { findMany: mocks.memberFindMany },
    formSubmission: { groupBy: mocks.submissionGroupBy, findMany: mocks.submissionFindMany },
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
  mocks.submissionGroupBy.mockResolvedValue([{ customerKeyHash: "key-1", _max: { createdAt: new Date("2026-12-01T00:00:00.000Z") } }]);
  mocks.submissionFindMany.mockImplementation(async ({ where }: { where: { customerKeyHash: unknown } }) => (
    where.customerKeyHash === null
      ? []
      : [{ id: "s-1", createdAt: new Date("2026-12-01T00:00:00.000Z"), name: "+王", email: "a@example.test", phone: null, verificationStatus: "UNVERIFIED", source: "form", customerKeyHash: "key-1", live: null }]
  ));
  mocks.orderGroupBy.mockResolvedValue([{ automationCustomerKeyHash: "key-1", _count: { _all: 3 } }]);
});

describe("GET /customers/export", () => {
  it("redirects to MFA verification before any read when the verification is stale", async () => {
    mocks.requireVendorManagerContext.mockResolvedValue(context(new Date(Date.now() - 16 * 60_000)));
    await expect(call()).rejects.toThrow("redirect:/mfa/verify?reason=step_up&next=%2Fcustomers");
    expect(mocks.requireVendorManagerContext).toHaveBeenCalledWith("/customers");
    expect(mocks.submissionGroupBy).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("binds every registration and order query to the current vendor and audits only the count", async () => {
    const csv = await (await call()).text();
    expect(mocks.submissionGroupBy.mock.calls[0][0].where).toMatchObject({ form: { vendorId: "vendor-1" }, customerKeyHash: { not: null } });
    for (const [args] of mocks.submissionFindMany.mock.calls) expect(args.where.form).toEqual({ vendorId: "vendor-1" });
    expect(mocks.orderGroupBy.mock.calls[0][0].where).toMatchObject({ vendorId: "vendor-1", automationCustomerKeyHash: { in: ["key-1"] } });
    expect(csv).toContain("\"'+王\"");
    expect(csv).toContain("\"3\"");
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      vendorId: "vendor-1", action: "download_customers_csv", after: { rowCount: 1, filters: { projectId: null } },
    }));
    expect(JSON.stringify(mocks.writeAuditLog.mock.calls)).not.toContain("example.test");
  });

  it("limits a project view to the project's member identities", async () => {
    mocks.getSalesProjectScope.mockResolvedValue({ projectId: "project-1" });
    mocks.memberFindMany.mockResolvedValue([{ customerKeyHash: "key-1" }]);
    await (await call()).text();
    expect(mocks.memberFindMany).toHaveBeenCalledWith({ where: { vendorId: "vendor-1", projectId: "project-1" }, select: { customerKeyHash: true } });
    expect(mocks.submissionGroupBy.mock.calls[0][0].where).toMatchObject({ form: { vendorId: "vendor-1", projectId: "project-1" }, customerKeyHash: { in: ["key-1"] } });
    expect(mocks.orderGroupBy.mock.calls[0][0].where).toMatchObject({ vendorId: "vendor-1", projectId: "project-1" });
  });

  it("refuses more than 10,000 learners with 413", async () => {
    mocks.submissionGroupBy.mockResolvedValue(Array.from({ length: 10_001 }, (_, index) => ({ customerKeyHash: `key-${index}`, _max: { createdAt: new Date() } })));
    const response = await call();
    expect(response.status).toBe(413);
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });
});
