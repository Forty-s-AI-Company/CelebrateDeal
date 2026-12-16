import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  DASHBOARD_LIVE_CHART_SIZE,
  DASHBOARD_LIVE_POOL_SIZE,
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
    await expect(readDashboardHeadlineMetrics(db, "vendor-a", now, { includeCommission: true })).resolves.toEqual({
      hasLive: true,
      current: { registrations: 4, verifiedRegistrations: 3, ordersCreated: 5, paidOrders: 2, revenueCents: 120_000, commissionCents: 6_000 },
      previous: { registrations: 2, verifiedRegistrations: 1, ordersCreated: 1, paidOrders: 1, revenueCents: 50_000, commissionCents: 0 },
    });
    const query = queryRaw.mock.calls[0]![0];
    expect(query.values).toContain("vendor-a");
    expect(query.sql).not.toContain("vendor-a");
    expect(query.sql).toContain("\"isTestOrder\" = false");
    expect(query.sql).toContain("\"AffiliateCommissionLedgerEntry\"");
    // Review N-1: the ledger net is taken as is, like calculateSettlement; void commissions net to zero.
    expect(query.sql).not.toContain("'void'");
    // Headline tiles keep their former basis: paid only.
    expect(query.sql).toContain("co.\"status\" = 'paid'");
    expect(query.sql).not.toContain("partially_refunded");
  });

  it("does not read commissions at all for a non-finance member (review m-4)", async () => {
    const { db, queryRaw } = fakeDb([{ currentRegistrations: 1, hasLive: true, currentCommission: 999, previousCommission: 999 }]);
    const result = await readDashboardHeadlineMetrics(db, "vendor-a", now, { includeCommission: false });
    expect(result.current.commissionCents).toBeNull();
    expect(result.previous.commissionCents).toBeNull();
    expect(result.current.registrations).toBe(1);
    const sql = queryRaw.mock.calls[0]![0].sql;
    expect(sql).not.toContain("AffiliateCommission");
    expect(sql).not.toContain("commission");
  });

  it("treats a missing row as zero and no lives", async () => {
    const { db } = fakeDb([]);
    const result = await readDashboardHeadlineMetrics(db, "vendor-a", now, { includeCommission: true });
    expect(result.hasLive).toBe(false);
    expect(Object.values(result.current).every((value) => value === 0)).toBe(true);
    await expect(readDashboardAnalyticsWindows(db, "vendor-a", now)).resolves.toEqual({ currentViews: 0, previousViews: 0, currentProductClicks: 0, currentCtaClicks: 0 });
  });

  it("compares trustLevel as the enum, not as text, so the analytics index applies (review m-2)", async () => {
    const { db, queryRaw } = fakeDb([]);
    await readDashboardAnalyticsWindows(db, "vendor-a", now);
    await readDashboardLivePerformance(db, "vendor-a", now);
    for (const [query] of queryRaw.mock.calls) {
      expect(query.sql).toContain(`= 'ADMITTED_LIVE_SESSION'::"AnalyticsTrustLevel"`);
      expect(query.sql).not.toContain("::text = 'ADMITTED_LIVE_SESSION'");
    }
  });

  it("maps live rows and clamps the pool size", async () => {
    const scheduledAt = new Date("2026-12-10T12:00:00.000Z");
    const { db, queryRaw } = fakeDb([{ id: "live-1", title: "合成", projectId: "project-1", scheduledAt, registrations: BigInt(3), views: BigInt(2), paidOrders: BigInt(1), revenueCents: BigInt(9_900) }]);
    await expect(readDashboardLivePerformance(db, "vendor-a", now, 500)).resolves.toEqual([
      { id: "live-1", title: "合成", projectId: "project-1", scheduledAt, registrations: 3, views: 2, paidOrders: 1, revenueCents: 9_900 },
    ]);
    // 未歸屬專案的直播回傳 null；SQL 只多讀 projectId 欄位，仍以 vendorId 綁定。
    const unattached = fakeDb([{ id: "live-2", title: "未歸屬", projectId: null, scheduledAt, registrations: 0, views: 0, paidOrders: 0, revenueCents: 0 }]);
    await expect(readDashboardLivePerformance(unattached.db, "vendor-a", now)).resolves.toMatchObject([{ id: "live-2", projectId: null }]);
    expect(queryRaw.mock.calls[0]![0].sql).toContain('l."projectId"');
    expect(queryRaw.mock.calls[0]![0].sql).toContain('l."vendorId" = ');
    expect(queryRaw.mock.calls[0]![0].values).toContain(50);
    await readDashboardLivePerformance(db, "vendor-a", now, 0);
    expect(queryRaw.mock.calls[1]![0].values).toContain(1);
    // By default only the lives the chart shows are read (review m-1).
    await readDashboardLivePerformance(db, "vendor-a", now);
    expect(DASHBOARD_LIVE_POOL_SIZE).toBe(DASHBOARD_LIVE_CHART_SIZE);
    expect(queryRaw.mock.calls[2]![0].values).toContain(DASHBOARD_LIVE_CHART_SIZE);
  });

  it("counts per-live orders with the single-live report's basis, driven from the payment index (review m-1, m-3)", async () => {
    const { db, queryRaw } = fakeDb([]);
    await readDashboardLivePerformance(db, "vendor-a", now);
    const sql = queryRaw.mock.calls[0]![0].sql;
    expect(sql).toContain(`co."status" IN ('paid', 'partially_refunded')`);
    // No refund deduction: a refund always moves the payment off `paid`, so the matching rows never carry one (recheck MINOR-1).
    expect(sql).toContain(`SUM(co."totalAmountCents") FILTER (WHERE co."currency" = 'TWD')`);
    expect(sql).not.toContain("refundedAmountCents");
    // The predicate and expression repeat the partial index word for word, so a generic plan can still use it.
    expect(sql).toContain(`pt."status" = 'paid'`);
    expect(sql).toContain(`pt."metadata"->>'sourceLiveId' = r."id"`);
    expect(sql).toMatch(/FROM recent r\s+INNER JOIN "PaymentTransaction" pt/u);
  });

  it("builds the per-live payment index concurrently, as the only statement of its own migration", () => {
    const migration = fs.readFileSync("prisma/migrations/20261216110000_payment_transaction_source_live_paid_idx/migration.sql", "utf8");
    const statements = migration.replace(/--.*$/gmu, "").split(";").map((statement) => statement.trim()).filter(Boolean);
    expect(statements).toEqual([
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "PaymentTransaction_vendorId_sourceLiveId_paid_idx"\n  ON "PaymentTransaction" ("vendorId", ("metadata"->>'sourceLiveId'))\n  WHERE "status" = 'paid'`,
    ]);
  });

  it("sums known source kinds and ignores anything else", async () => {
    const { db } = fakeDb([{ kind: "promo", registrations: BigInt(2) }, { kind: "direct", registrations: 5 }, { kind: "unexpected", registrations: 9 }]);
    await expect(readDashboardRegistrationSources(db, "vendor-a", now)).resolves.toEqual({ promo: 2, utm: 0, direct: 5 });
  });

  it("passes the UTM JSON paths as parameters, not SQL text (review N-5)", async () => {
    const { db, queryRaw } = fakeDb([]);
    await readDashboardRegistrationSources(db, "vendor-a", now);
    const query = queryRaw.mock.calls[0]![0];
    expect(query.sql).not.toContain("{utm,");
    expect(query.values).toContainEqual(["utm", "source"]);
    expect(query.values).toContainEqual(["utm", "campaign"]);
  });
});
