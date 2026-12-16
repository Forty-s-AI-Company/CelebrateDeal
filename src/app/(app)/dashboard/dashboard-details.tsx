import { isDashboardManagerRole } from "@/lib/dashboard-checklist";
import { getDb } from "@/lib/db";
import {
  createDashboardMeasurement,
  type DashboardMeasurementSnapshot,
} from "@/lib/dashboard-read-model";
import {
  readDashboardLivePerformance,
  readDashboardRegistrationSources,
  type DashboardLivePerformance,
  type DashboardRegistrationSources,
} from "@/lib/dashboard-overview-read-model";

async function applyDashboardDetailsDiagnosticDelay(delayMs: number) {
  // This hook is only for a local performance probe. Production ignores the
  // query so it cannot become an accidental customer-facing delay. The local
  // Playwright server is production-built but explicitly carries E2E_TEST_MODE.
  if (process.env.E2E_TEST_MODE !== "true" || delayMs <= 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, Math.min(delayMs, 10_000)));
}

export type DashboardDetailsProps = {
  vendorId: string;
  memberRole: string | null;
  /** 後台目前選的銷售專案；只用來決定排行連結，不改變任何數字的計算範圍。 */
  scopeProjectId?: string | null;
  diagnosticDelayMs?: number;
};

export type DashboardDetailsData = {
  now: Date;
  /** 最近已開播的直播（新到舊），圖表取前幾場，成效排行從全部挑。 */
  livePerformance: DashboardLivePerformance[];
  /** 近 30 天報名依來源分類。 */
  registrationSources: DashboardRegistrationSources;
  upcomingLives: Array<{ id: string; title: string; scheduledAt: Date }>;
  affiliates: Array<{ code: string; name: string; _count: { clicks: number } }>;
  /** 目前選的銷售專案（未選、全部總覽或舊帳號為 null）。 */
  scopeProjectId: string | null;
  usageLimit: { creditsUsed: number; creditsLimit: number; billingPlan: { name: string } | null } | null;
  isManager: boolean;
};

export type DashboardDetailsLoadResult = {
  data: DashboardDetailsData | null;
  measurement: DashboardMeasurementSnapshot;
};

export async function loadDashboardDetails({
  vendorId,
  memberRole,
  scopeProjectId = null,
  diagnosticDelayMs,
}: DashboardDetailsProps): Promise<DashboardDetailsLoadResult> {
  const db = getDb();
  const measurement = createDashboardMeasurement();
  const now = new Date();

  try {
    await applyDashboardDetailsDiagnosticDelay(diagnosticDelayMs ?? 0);
    // Five reads in two bounded groups keep connection pressure predictable
    // without serial round trips. Every read is scoped to this vendor.
    const [livePerformance, upcomingLives] = await Promise.all([
      measurement.measure("live-performance.aggregate", () => readDashboardLivePerformance(db, vendorId, now)),
      measurement.measure("upcoming-live.select", () => db.live.findMany({
        where: { vendorId, scheduledAt: { gte: now } },
        orderBy: { scheduledAt: "asc" },
        take: 3,
        select: { id: true, title: true, scheduledAt: true },
      })),
    ]);
    const isManager = isDashboardManagerRole(memberRole);
    const [registrationSources, affiliates, usageLimit] = await Promise.all([
      measurement.measure("registration-source.aggregate", () => readDashboardRegistrationSources(db, vendorId, now)),
      measurement.measure("affiliate.count-select", () => db.affiliate.findMany({
        where: { vendorId },
        select: { code: true, name: true, _count: { select: { clicks: true } } },
        take: 5,
      })),
      measurement.measure("usage.select", () => db.vendorUsageLimit.findUnique({
        where: { vendorId },
        select: { creditsUsed: true, creditsLimit: true, billingPlan: { select: { name: true } } },
      })),
    ]);
    return {
      measurement: measurement.snapshot(),
      data: {
        now,
        livePerformance,
        registrationSources,
        upcomingLives,
        affiliates,
        usageLimit,
        scopeProjectId,
        isManager,
      },
    };
  } catch {
    return { data: null, measurement: measurement.snapshot() };
  }
}
