import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  usage: vi.fn(),
  onboardingReads: vi.fn(),
  livePerformance: vi.fn(),
  sources: vi.fn(),
}));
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
vi.mock("@/lib/dashboard-overview-read-model", () => ({
  readDashboardLivePerformance: mocks.livePerformance,
  readDashboardRegistrationSources: mocks.sources,
}));

import { loadDashboardDetails } from "./dashboard-details";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.list.mockResolvedValue([]);
  mocks.usage.mockResolvedValue(null);
  mocks.livePerformance.mockResolvedValue([]);
  mocks.sources.mockResolvedValue({ promo: 0, utm: 0, direct: 0 });
});

describe("dashboard details load", () => {
  it.each([["owner", true], ["admin", true], ["accountant", false], ["member", false], [null, false]] as const)("scopes reads to the vendor and flags manager role %s", async (role, isManager) => {
    const result = await loadDashboardDetails({ vendorId: "wp02-synthetic-vendor", memberRole: role });
    expect(result.data).toMatchObject({ isManager });
    expect(mocks.list).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ vendorId: "wp02-synthetic-vendor" }) }));
    expect(mocks.usage).toHaveBeenCalledWith(expect.objectContaining({ where: { vendorId: "wp02-synthetic-vendor" } }));
    expect(mocks.livePerformance).toHaveBeenCalledWith(expect.anything(), "wp02-synthetic-vendor", expect.any(Date));
    expect(mocks.sources).toHaveBeenCalledWith(expect.anything(), "wp02-synthetic-vendor", expect.any(Date));
  });

  it("runs five measured reads and returns the chart, ranking and source data", async () => {
    const live = { id: "live-1", title: "合成直播", projectId: "project-1", scheduledAt: new Date("2026-12-10T12:00:00.000Z"), registrations: 3, views: 5, paidOrders: 1, revenueCents: 990_00 };
    mocks.livePerformance.mockResolvedValue([live]);
    mocks.sources.mockResolvedValue({ promo: 1, utm: 0, direct: 2 });
    const result = await loadDashboardDetails({ vendorId: "wp02-synthetic-vendor", memberRole: "owner" });
    expect(result.measurement.readOperationCount).toBe(5);
    expect(result.data).toMatchObject({ livePerformance: [live], registrationSources: { promo: 1, utm: 0, direct: 2 }, scopeProjectId: null });
  });

  it("returns the selected project for ranking links without narrowing any read", async () => {
    const result = await loadDashboardDetails({ vendorId: "wp02-synthetic-vendor", memberRole: "owner", scopeProjectId: "project-1" });
    expect(result.data).toMatchObject({ scopeProjectId: "project-1" });
    expect(mocks.livePerformance).toHaveBeenCalledWith(expect.anything(), "wp02-synthetic-vendor", expect.any(Date));
  });

  it("returns an error result instead of partial data when a read fails", async () => {
    mocks.sources.mockRejectedValue(new Error("db down"));
    const result = await loadDashboardDetails({ vendorId: "wp02-synthetic-vendor", memberRole: "owner" });
    expect(result.data).toBeNull();
  });

  it("does not read or return onboarding data; the dashboard page owns the 上線導引 card", async () => {
    const result = await loadDashboardDetails({ vendorId: "wp02-synthetic-vendor", memberRole: "owner" });
    expect(result.data).not.toHaveProperty("checklist");
    expect(mocks.onboardingReads).not.toHaveBeenCalled();
  });
});
