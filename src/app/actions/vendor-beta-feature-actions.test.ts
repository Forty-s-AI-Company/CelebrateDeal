import { beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({
  requireFinanceAdmin: vi.fn(),
  findUnique: vi.fn(),
  updateMany: vi.fn(),
  writeAuditLogInTransaction: vi.fn(),
  directWrite: vi.fn(),
  assertServerActionSecurity: vi.fn(),
  tx: {} as { vendor?: unknown },
}));

vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: runtime.requireFinanceAdmin }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: runtime.assertServerActionSecurity }));
vi.mock("@/lib/audit", () => ({ writeAuditLogInTransaction: runtime.writeAuditLogInTransaction }));
vi.mock("@/lib/db", () => ({ getDb: () => ({
  vendor: { findUnique: runtime.findUnique, updateMany: runtime.directWrite },
  $transaction: (run: (tx: unknown) => unknown) => run(runtime.tx),
}) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { path }); },
}));

import { updateVendorBetaFeatureGrantsAction } from "./vendor-beta-feature-actions";

function form(vendorId: string, grants: string[]) {
  const data = new FormData();
  data.set("vendorId", vendorId);
  for (const grant of grants) data.append("grants", grant);
  return data;
}

async function redirectPath(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return (error as { path?: string }).path;
  }
  return null;
}

beforeEach(() => {
  vi.clearAllMocks();
  runtime.assertServerActionSecurity.mockResolvedValue(undefined);
  runtime.requireFinanceAdmin.mockResolvedValue({ user: { id: "admin-1", mfaFactor: { id: "factor-admin-1" } }, session: { get mfaVerifiedAt() { return new Date(); } }, isPlatformAdmin: true });
  runtime.findUnique.mockResolvedValue({ id: "vendor-1", betaFeatureGrants: [], enabledFeatureModules: ["funnel_builder"] });
  runtime.updateMany.mockResolvedValue({ count: 1 });
  runtime.tx.vendor = { updateMany: runtime.updateMany };
});

describe("updateVendorBetaFeatureGrantsAction (F-001 / F-002)", () => {
  it("checks CSRF and the platform-admin guard before reading anything", async () => {
    runtime.requireFinanceAdmin.mockRejectedValueOnce(Object.assign(new Error("NEXT_REDIRECT"), { path: "/dashboard" }));
    await expect(redirectPath(updateVendorBetaFeatureGrantsAction(form("vendor-1", ["billing"])))).resolves.toBe("/dashboard");
    expect(runtime.assertServerActionSecurity).toHaveBeenCalledOnce();
    expect(runtime.findUnique).not.toHaveBeenCalled();
    expect(runtime.updateMany).not.toHaveBeenCalled();
  });

  it("rejects unknown modules and malformed vendor ids without writing", async () => {
    await expect(redirectPath(updateVendorBetaFeatureGrantsAction(form("vendor-1", ["billing", "funnel_builder"])))).resolves.toBe("/admin/vendor-features?error=invalid");
    await expect(redirectPath(updateVendorBetaFeatureGrantsAction(form("../vendor", ["billing"])))).resolves.toBe("/admin/vendor-features?error=invalid");
    expect(runtime.updateMany).not.toHaveBeenCalled();
  });

  it("writes the normalized grants with a compare-and-set and an audit record", async () => {
    await expect(redirectPath(updateVendorBetaFeatureGrantsAction(form("vendor-1", ["danmaku", "billing"])))).resolves.toBe("/admin/vendor-features?saved=1&vendor=vendor-1#vendor-vendor-1");
    expect(runtime.updateMany).toHaveBeenCalledWith({
      where: { id: "vendor-1", betaFeatureGrants: { equals: [] } },
      data: { betaFeatureGrants: ["billing", "danmaku"] },
    });
    // One transaction: the audit entry decides which months are billed (A21-01).
    expect(runtime.directWrite).not.toHaveBeenCalled();
    expect(runtime.writeAuditLogInTransaction).toHaveBeenCalledExactlyOnceWith(runtime.tx, expect.objectContaining({
      vendorId: "vendor-1", actorId: "admin-1", action: "update_vendor_beta_feature_grants",
      before: { betaFeatureGrants: [] }, after: { betaFeatureGrants: ["billing", "danmaku"] },
    }));
  });

  it("reports a failure when the audit entry cannot be saved, so the change is rolled back", async () => {
    runtime.writeAuditLogInTransaction.mockRejectedValueOnce(new Error("audit unavailable"));
    await expect(updateVendorBetaFeatureGrantsAction(form("vendor-1", ["billing"]))).rejects.toThrow("audit unavailable");
  });

  it("turns the merchant toggle on when consultation booking is first granted", async () => {
    await redirectPath(updateVendorBetaFeatureGrantsAction(form("vendor-1", ["consultation_booking"])));
    expect(runtime.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "vendor-1", betaFeatureGrants: { equals: [] }, enabledFeatureModules: { equals: ["funnel_builder"] } },
      data: { betaFeatureGrants: ["consultation_booking"], enabledFeatureModules: ["funnel_builder", "consultation_booking"] },
    }));
  });

  it("does not echo an unknown vendor id back in the redirect", async () => {
    runtime.findUnique.mockResolvedValueOnce(null);
    const path = await redirectPath(updateVendorBetaFeatureGrantsAction(form("vendor-x", ["billing"])));
    expect(path).toBe("/admin/vendor-features?error=not_found");
    expect(path).not.toContain("vendor-x");
  });

  it("refuses an unknown vendor and a concurrent change", async () => {
    runtime.findUnique.mockResolvedValueOnce(null);
    await expect(redirectPath(updateVendorBetaFeatureGrantsAction(form("vendor-x", [])))).resolves.toBe("/admin/vendor-features?error=not_found");
    runtime.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(redirectPath(updateVendorBetaFeatureGrantsAction(form("vendor-1", ["courses"])))).resolves.toBe("/admin/vendor-features?error=conflict&vendor=vendor-1#vendor-vendor-1");
    expect(runtime.writeAuditLogInTransaction).not.toHaveBeenCalled();
  });
});
