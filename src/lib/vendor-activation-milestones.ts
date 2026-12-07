import { Prisma } from "@prisma/client";
import { captureOperationalError } from "@/lib/monitoring";
import { isProjectPublished } from "@/lib/live-overview";
import { isPublishedSalesProject } from "@/lib/public-landing-page-eligibility";

/**
 * Activation milestones (pre-launch review, section 11.3): when a vendor first
 * made something public, and when its onboarding checklist was first complete.
 *
 * Both columns are written once. The conditional update only matches while the
 * column is NULL, so a later publish, a republish or a checklist that becomes
 * complete again never moves the time, and unpublishing never clears it. The
 * only input is the vendor id of the caller's own authenticated context.
 *
 * Every caller records after its own write has committed and through the
 * `...Safely` wrappers: a failed milestone read or write is reported and
 * swallowed, so it can never fail the publish or the page that triggered it.
 */

export const ACTIVATION_MILESTONES_MIGRATION = "20261208121000_vendor_activation_milestones";

/**
 * Used only when the migration's applied time cannot be read: the day the
 * recording shipped. Vendors who signed up before the tracking start are
 * shown but left out of the medians (their times are backfilled or late).
 */
export const ACTIVATION_TRACKING_FALLBACK_SINCE = new Date("2026-12-09T00:00:00+08:00");

type MilestoneClient = Pick<Prisma.TransactionClient, "vendor">;

/** Statuses in which a live's public page can open (same set as the live overview). */
const PUBLIC_LIVE_STATUSES = new Set(["scheduled", "live"]);

export function isPublicLiveStatus(status: string | null | undefined) {
  return typeof status === "string" && PUBLIC_LIVE_STATUSES.has(status);
}

/** Returns true when this call set the value (the vendor had none yet). */
export async function recordVendorFirstPublished(db: MilestoneClient, vendorId: string, at: Date) {
  const result = await db.vendor.updateMany({ where: { id: vendorId, firstPublishedAt: null }, data: { firstPublishedAt: at } });
  return result.count === 1;
}

/** Returns true when this call set the value (the vendor had none yet). */
export async function recordVendorOnboardingCompleted(db: MilestoneClient, vendorId: string, at: Date) {
  const result = await db.vendor.updateMany({ where: { id: vendorId, onboardingCompletedAt: null }, data: { onboardingCompletedAt: at } });
  return result.count === 1;
}

function reportMilestoneFailure(error: unknown, operation: string) {
  try {
    captureOperationalError(error, { source: "activation_milestone", operation }, { level: "warning" });
  } catch {
    // Monitoring must never turn a metrics write into a failed publish.
  }
}

/** Best-effort `recordVendorFirstPublished`: never throws. */
export async function recordVendorFirstPublishedSafely(db: MilestoneClient, vendorId: string, at: Date) {
  try {
    return await recordVendorFirstPublished(db, vendorId, at);
  } catch (error) {
    reportMilestoneFailure(error, "first_published");
    return false;
  }
}

/** Best-effort `recordVendorOnboardingCompleted`: never throws. */
export async function recordVendorOnboardingCompletedSafely(db: MilestoneClient, vendorId: string, at: Date) {
  try {
    return await recordVendorOnboardingCompleted(db, vendorId, at);
  } catch (error) {
    reportMilestoneFailure(error, "onboarding_completed");
    return false;
  }
}

type LandingPagePublicationClient = Pick<Prisma.TransactionClient, "vendor" | "salesProject">;

/**
 * After a landing page publish commits. Visitors can open the page now when it
 * is an independent audience Funnel or its project is published; otherwise it
 * becomes public with the project, whose publish records the milestone
 * itself. The project is read bound to the vendor, outside the publish
 * transaction. Never throws.
 */
export async function recordLandingPagePublicationSafely(
  db: LandingPagePublicationClient,
  input: { vendorId: string; projectId: string; independent: boolean; at: Date },
) {
  try {
    if (!input.independent) {
      const project = await db.salesProject.findFirst({ where: { id: input.projectId, vendorId: input.vendorId }, select: { status: true, publishedAt: true } });
      if (!isPublishedSalesProject(project)) return false;
    }
    return await recordVendorFirstPublished(db, input.vendorId, input.at);
  } catch (error) {
    reportMilestoneFailure(error, "first_published_landing_page");
    return false;
  }
}

type LivePublicationClient = Pick<Prisma.TransactionClient, "vendor" | "live">;

/**
 * After a live save commits. Only a save that moves the live from a
 * non-public status (or from nothing: a new live) into scheduled or on air
 * counts, so editing a live that was already public before this column
 * existed never records "now" as the vendor's first publish. Both statuses are
 * required. A live whose unpublished project still holds its public page back
 * does not count either: it becomes public with the project, which records the
 * milestone itself. The live is re-read bound to the vendor. Never throws.
 */
export async function recordLivePublicationSafely(
  db: LivePublicationClient,
  input: { vendorId: string; liveId: string; at: Date; previousLive: { status: string } | null; requestedStatus: string },
) {
  if (!isPublicLiveStatus(input.requestedStatus) || isPublicLiveStatus(input.previousLive?.status)) return false;
  try {
    const live = await db.live.findFirst({
      where: { id: input.liveId, vendorId: input.vendorId },
      select: { status: true, salesProject: { select: { status: true, publishedAt: true } } },
    });
    if (!live || !isPublicLiveStatus(live.status) || !isProjectPublished(live.salesProject)) return false;
    return await recordVendorFirstPublished(db, input.vendorId, input.at);
  } catch (error) {
    reportMilestoneFailure(error, "first_published_live");
    return false;
  }
}

type RawClient = Pick<Prisma.TransactionClient, "$queryRaw">;

/**
 * When the medians start counting: the time this environment applied the
 * migration (so already existing vendors, whose times are backfilled or
 * recorded late, are left out). Falls back to the release day if the
 * migration table cannot be read.
 */
export async function loadActivationTrackingSince(db: RawClient) {
  try {
    const rows = await db.$queryRaw<Array<{ finished_at: Date | null }>>(Prisma.sql`
      SELECT finished_at FROM "_prisma_migrations"
      WHERE migration_name = ${ACTIVATION_MILESTONES_MIGRATION} AND finished_at IS NOT NULL AND rolled_back_at IS NULL
      ORDER BY finished_at ASC LIMIT 1`);
    const appliedAt = rows[0]?.finished_at;
    return appliedAt instanceof Date ? appliedAt : ACTIVATION_TRACKING_FALLBACK_SINCE;
  } catch (error) {
    reportMilestoneFailure(error, "tracking_since");
    return ACTIVATION_TRACKING_FALLBACK_SINCE;
  }
}

export type VendorActivationSummary = {
  since: Date;
  /** Vendors registered at or after `since`: the medians cover only these. */
  trackedTotal: number;
  /** Vendors registered before `since`: listed, never in the medians. */
  untrackedTotal: number;
  publishedCount: number;
  medianToFirstPublishMs: number | null;
  onboardingCompletedCount: number;
  medianToOnboardingCompletedMs: number | null;
};

type SummaryRow = {
  tracked: number;
  untracked: number;
  published: number;
  medianToFirstPublishMs: number | null;
  onboarded: number;
  medianToOnboardingCompletedMs: number | null;
};

/**
 * One aggregate over every vendor (not the admin page's first 100 rows). A
 * negative gap (clock skew) counts as zero, like `milestoneElapsedMs`.
 */
export async function loadVendorActivationSummary(db: RawClient, since: Date): Promise<VendorActivationSummary> {
  const [row] = await db.$queryRaw<SummaryRow[]>(Prisma.sql`
    SELECT
      count(*) FILTER (WHERE "createdAt" >= ${since})::int AS "tracked",
      count(*) FILTER (WHERE "createdAt" < ${since})::int AS "untracked",
      count("firstPublishedAt") FILTER (WHERE "createdAt" >= ${since})::int AS "published",
      percentile_cont(0.5) WITHIN GROUP (ORDER BY GREATEST(0, EXTRACT(EPOCH FROM ("firstPublishedAt" - "createdAt")) * 1000)::double precision)
        FILTER (WHERE "createdAt" >= ${since} AND "firstPublishedAt" IS NOT NULL) AS "medianToFirstPublishMs",
      count("onboardingCompletedAt") FILTER (WHERE "createdAt" >= ${since})::int AS "onboarded",
      percentile_cont(0.5) WITHIN GROUP (ORDER BY GREATEST(0, EXTRACT(EPOCH FROM ("onboardingCompletedAt" - "createdAt")) * 1000)::double precision)
        FILTER (WHERE "createdAt" >= ${since} AND "onboardingCompletedAt" IS NOT NULL) AS "medianToOnboardingCompletedMs"
    FROM "Vendor"`);
  return {
    since,
    trackedTotal: row?.tracked ?? 0,
    untrackedTotal: row?.untracked ?? 0,
    publishedCount: row?.published ?? 0,
    medianToFirstPublishMs: row?.medianToFirstPublishMs ?? null,
    onboardingCompletedCount: row?.onboarded ?? 0,
    medianToOnboardingCompletedMs: row?.medianToOnboardingCompletedMs ?? null,
  };
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Milliseconds from signup to a milestone, or null when it has not happened. Clamped at zero. */
export function milestoneElapsedMs(signupAt: Date, milestoneAt: Date | null) {
  if (!milestoneAt) return null;
  return Math.max(0, milestoneAt.getTime() - signupAt.getTime());
}

/** 「3 小時」「2.5 天」；不到 1 小時顯示「不到 1 小時」。 */
export function formatMilestoneElapsed(elapsedMs: number) {
  if (elapsedMs < HOUR_MS) return "不到 1 小時";
  if (elapsedMs < DAY_MS) return `${Math.floor(elapsedMs / HOUR_MS)} 小時`;
  const days = Math.round((elapsedMs / DAY_MS) * 10) / 10;
  return `${Number.isInteger(days) ? days.toFixed(0) : days.toFixed(1)} 天`;
}
