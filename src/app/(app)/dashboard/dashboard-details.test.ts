import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ list: vi.fn(), usage: vi.fn(), onboardingReads: vi.fn() }));
vi.mock("@/lib/db", () => ({ getDb: () => ({
  live: { findMany: mocks.list },
  affiliate: { findMany: mocks.list },
  vendorUsageLimit: { findUnique: mocks.usage },
  // Onboarding moved to the dashboard page; the details load must not touch these.
  userOnboardingPreference: { findUnique: mocks.onboardingReads },
  paymentMethodReference: { count: mocks.onboardingReads },
  product: { count: mocks.onboardingReads },
  salesProject: { findFirst: mocks.onboardingReads },
}) }));
vi.mock("@/lib/dashboard-read-model", () => ({
  createDashboardMeasurement: () => ({ measure: async (_name: string, work: () => Promise<unknown>) => work(), snapshot: () => ({}) }),
  readDashboardLiveSubmissionCounts: async () => ({}),
}));

import { loadDashboardDetails } from "./dashboard-details";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.list.mockResolvedValue([]);
  mocks.usage.mockResolvedValue(null);
});

describe("dashboard details load", () => {
  it.each([["owner", true], ["admin", true], ["accountant", false], ["member", false], [null, false]] as const)("scopes reads to the vendor and flags manager role %s", async (role, isManager) => {
    const result = await loadDashboardDetails({ vendorId: "wp02-synthetic-vendor", memberRole: role });
    expect(result.data).toMatchObject({ isManager });
    expect(mocks.list).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ vendorId: "wp02-synthetic-vendor" }) }));
    expect(mocks.usage).toHaveBeenCalledWith(expect.objectContaining({ where: { vendorId: "wp02-synthetic-vendor" } }));
  });

  it("does not read or return onboarding data; the dashboard page owns the 上線導引 card", async () => {
    const result = await loadDashboardDetails({ vendorId: "wp02-synthetic-vendor", memberRole: "owner" });
    expect(result.data).not.toHaveProperty("checklist");
    expect(mocks.onboardingReads).not.toHaveBeenCalled();
  });
});
