import type { PrismaClient } from "@prisma/client";
import { BETA_PLAN, BETA_PLAN_CODE } from "@/lib/beta-plan";

/**
 * What the platform's vendor list shows about each vendor's plan and live
 * minutes. It reads the same rows, and combines them the same way, as the
 * check that stops playback (live-quota-admission.ts), so the page never
 * shows a limit that is not the enforced one.
 */
export type VendorPlanOverview = {
  /** The active plan; null when the vendor has none. */
  plan: { name: string; code: string } | null;
  /** A fully refunded plan: playback is refused whatever the limit says. */
  revoked: boolean;
  /** Enforced monthly minutes; null means unlimited. */
  streamMinutesLimit: number | null;
  streamMinutesUsed: number;
};

type OverviewReader = Pick<PrismaClient, "vendor" | "billingPlan" | "vendorSubscription" | "vendorUsageLimit" | "streamUsageMonthlyCounter" | "streamUsageLedgerEntry">;

function monthKey(date: Date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** This month's watched seconds per vendor: the monthly counter, or the ledger where no counter exists yet. */
async function streamUsageSecondsByVendor(db: OverviewReader, vendorIds: string[], now: Date) {
  const month = monthKey(now);
  const counters = await db.streamUsageMonthlyCounter.findMany({
    where: { vendorId: { in: vendorIds }, monthKey: month },
    select: { vendorId: true, watchSeconds: true },
  });
  const seconds = new Map(counters.map((counter) => [counter.vendorId, counter.watchSeconds]));
  const uncounted = vendorIds.filter((vendorId) => !seconds.has(vendorId));
  if (uncounted.length > 0) {
    const ledger = await db.streamUsageLedgerEntry.groupBy({
      by: ["vendorId"],
      where: { vendorId: { in: uncounted }, monthKey: month },
      _sum: { watchSeconds: true },
    });
    for (const row of ledger) seconds.set(row.vendorId, row._sum.watchSeconds ?? 0);
  }
  return seconds;
}

/** Platform administrators only: `vendorIds` are vendors the page already listed. Read one after another (single pooled connection on staging). */
export async function loadVendorPlanOverviews(db: OverviewReader, vendorIds: string[], now = new Date()) {
  const subscriptions = await db.vendorSubscription.findMany({
    where: { vendorId: { in: vendorIds }, status: "active" },
    orderBy: { startedAt: "desc" },
    select: { vendorId: true, plan: { select: { name: true, code: true } } },
  });
  const limits = await db.vendorUsageLimit.findMany({
    where: { vendorId: { in: vendorIds } },
    select: { vendorId: true, entitlementStatus: true, streamMinutesLimit: true, streamMinutesUsed: true, resetAt: true },
  });
  const usedSeconds = await streamUsageSecondsByVendor(db, vendorIds, now);
  const limitByVendor = new Map(limits.map((limit) => [limit.vendorId, limit]));
  return new Map(vendorIds.map((vendorId): [string, VendorPlanOverview] => {
    const limit = limitByVendor.get(vendorId);
    const legacySeconds = limit && limit.resetAt > now ? limit.streamMinutesUsed * 60 : 0;
    return [vendorId, {
      // Newest first, the same plan the merchant's plan page shows.
      plan: subscriptions.find((subscription) => subscription.vendorId === vendorId)?.plan ?? null,
      revoked: limit?.entitlementStatus === "revoked",
      streamMinutesLimit: limit && limit.streamMinutesLimit > 0 ? limit.streamMinutesLimit : null,
      streamMinutesUsed: Math.ceil(Math.max(usedSeconds.get(vendorId) ?? 0, legacySeconds) / 60),
    }];
  }));
}

/** Every vendor on the platform without an active plan, not only the listed ones. Suspended vendors cannot stream and are left out. */
export function countVendorsWithoutPlan(db: Pick<OverviewReader, "vendor">) {
  return db.vendor.count({ where: { suspendedAt: null, subscriptions: { none: { status: "active" } } } });
}

/** The minutes applying the beta plan would grant: the stored plan's, or the ones it is created with. */
export async function betaPlanStreamMinutes(db: Pick<OverviewReader, "billingPlan">) {
  const plan = await db.billingPlan.findUnique({ where: { code: BETA_PLAN_CODE }, select: { includedStreamMinutes: true } });
  return plan?.includedStreamMinutes ?? BETA_PLAN.includedStreamMinutes;
}
