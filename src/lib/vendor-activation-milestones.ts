import type { Prisma } from "@prisma/client";
import { captureOperationalError } from "@/lib/monitoring";
import { isProjectPublished } from "@/lib/live-overview";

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
 * `...Safely` wrappers: a failed milestone write is reported and swallowed, so
 * it can never fail the publish or the page that triggered it.
 */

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

type LivePublicationClient = Pick<Prisma.TransactionClient, "vendor" | "live">;

/**
 * After a live save commits: a live counts as published once it is scheduled
 * or on air and no unpublished project holds its public page back (a live of
 * an unpublished project becomes public with the project, which records the
 * milestone itself). The live is re-read bound to the vendor. Never throws.
 *
 * When the save's statuses are given, only a save that moves the live from a
 * non-public status (or from nothing, a new live) into a public one counts:
 * editing a live that was already public before this column existed must not
 * record "now" as the vendor's first publish.
 */
export async function recordLivePublicationSafely(
  db: LivePublicationClient,
  input: { vendorId: string; liveId: string; at: Date; previousLive?: { status: string } | null; requestedStatus?: string },
) {
  if ("requestedStatus" in input && (!isPublicLiveStatus(input.requestedStatus) || isPublicLiveStatus(input.previousLive?.status))) return false;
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

/** Median of the given durations, or null for an empty list. */
export function medianMs(values: readonly number[]) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export type VendorActivationRow = { createdAt: Date; firstPublishedAt: Date | null; onboardingCompletedAt: Date | null };

/** Counts and medians for the admin vendor list; only over the rows it is given. */
export function summarizeVendorActivation(rows: readonly VendorActivationRow[]) {
  const published = rows.map((row) => milestoneElapsedMs(row.createdAt, row.firstPublishedAt)).filter((value): value is number => value !== null);
  const onboarded = rows.map((row) => milestoneElapsedMs(row.createdAt, row.onboardingCompletedAt)).filter((value): value is number => value !== null);
  return {
    total: rows.length,
    publishedCount: published.length,
    medianToFirstPublishMs: medianMs(published),
    onboardingCompletedCount: onboarded.length,
    medianToOnboardingCompletedMs: medianMs(onboarded),
  };
}
