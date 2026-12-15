import { describe, expect, it, vi } from "vitest";
import {
  dashboardPeriodWindows,
  readDashboardAnalyticsWindows,
  readDashboardHeadlineMetrics,
  readDashboardLivePerformance,
  readDashboardRegistrationSources,
} from "./dashboard-overview-read-model";

type Db = Parameters<typeof readDashboardHeadlineMetrics>[0];
const now = new Date("2026-12-16T00:00:00.000Z");

function fakeDb(rows: unknown[]) {
  const queryRaw = vi.fn(async (query: { sql: string; values: unknown[] }) => { void query; return rows; });
  return { db: { $queryRaw: queryRaw } as unknown as Db, queryRaw };
}

describe("dashboardPeriodWindows", () => {
  it("splits the last 14 days into the current and previous 7 days", () => {
    expect(dashboardPeriodWindows(now)).toEqual({
      currentStart: new Date("2026-12-09T00:00:00.000Z"),
      previousStart: new Date("2026-12-02T00:00:00.000Z"),
    });
  });
});

describe("dashboard overview read model (adapter)", () => {
  it("converts PostgreSQL bigint aggregates and binds the vendor as a parameter", async () => {
    const { db, queryRaw } = fakeDb([{
      currentRegistrations: BigInt(4), currentVerified: BigInt(3), previousRegistrations: BigInt(2), previousVerified: BigInt(1),
      currentCreated: BigInt(5), previousCreated: BigInt(1), currentPaid: BigInt(2), previousPaid: BigInt(1),
      currentRevenue: BigInt(120_000), previousRevenue: BigInt(50_000), currentCommission: BigInt(6_000), previousCommission: null,
      hasLive: true,
    }]);
    await expect(readDashboardHeadlineMetrics(db, "vendor-a", now)).resolves.toEqual({
      hasLive: true,
      current: { registrations: 4, verifiedRegistrations: 3, ordersCreated: 5, paidOrders: 2, revenueCents: 120_000, commissionCents: 6_000 },
      previous: { registrations: 2, verifiedRegistrations: 1, ordersCreated: 1, paidOrders: 1, revenueCents: 50_000, commissionCents: 0 },
    });
    const query = queryRaw.mock.calls[0]![0];
    expect(query.values).toContain("vendor-a");
    expect(query.sql).not.toContain("vendor-a");
    expect(query.sql).toContain("\"isTestOrder\" = false");
    expect(query.sql).toContain("<> 'void'");
  });

  it("treats a missing row as zero and no lives", async () => {
    const { db } = fakeDb([]);
    const result = await readDashboardHeadlineMetrics(db, "vendor-a", now);
    expect(result.hasLive).toBe(false);
    expect(Object.values(result.current).every((value) => value === 0)).toBe(true);
    await expect(readDashboardAnalyticsWindows(db, "vendor-a", now)).resolves.toEqual({ currentViews: 0, previousViews: 0, currentProductClicks: 0, currentCtaClicks: 0 });
  });

  it("maps live rows and clamps the pool size", async () => {
    const scheduledAt = new Date("2026-12-10T12:00:00.000Z");
    const { db, queryRaw } = fakeDb([{ id: "live-1", title: "合成", scheduledAt, registrations: BigInt(3), views: BigInt(2), paidOrders: BigInt(1), revenueCents: BigInt(9_900) }]);
    await expect(readDashboardLivePerformance(db, "vendor-a", now, 500)).resolves.toEqual([
      { id: "live-1", title: "合成", scheduledAt, registrations: 3, views: 2, paidOrders: 1, revenueCents: 9_900 },
    ]);
    expect(queryRaw.mock.calls[0]![0].values).toContain(50);
    await readDashboardLivePerformance(db, "vendor-a", now, 0);
    expect(queryRaw.mock.calls[1]![0].values).toContain(1);
  });

  it("sums known source kinds and ignores anything else", async () => {
    const { db } = fakeDb([{ kind: "promo", registrations: BigInt(2) }, { kind: "direct", registrations: 5 }, { kind: "unexpected", registrations: 9 }]);
    await expect(readDashboardRegistrationSources(db, "vendor-a", now)).resolves.toEqual({ promo: 2, utm: 0, direct: 5 });
  });
});
