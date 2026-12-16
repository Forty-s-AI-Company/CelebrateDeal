"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireVendorManagerContext } from "@/lib/auth";
import { writeAuditLog } from "@/lib/audit";
import { EVERGREEN_SETTINGS_AUDIT_ACTION, evergreenSettingsAuditAfter } from "@/lib/evergreen-audit";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { scheduleEvergreenRematerialization } from "@/lib/evergreen-rematerialization";
import {
  supersedeFixedTimeNotificationsForActiveEvergreen,
  supersedeLiveNotificationDeliveriesForLifecycle,
} from "@/lib/live-notification-delivery";
import { clearLiveProductPushInTransaction } from "@/lib/live-product-push";
import { queueLiveReminderReconciliationForCurrentLive } from "@/lib/live-reminder-reconciliation";
import { captureOperationalError } from "@/lib/monitoring";
import { isTransientTransactionConflict, runSerializable } from "@/lib/serializable-retry";
import { evergreenEnableBlocker, evergreenWriteData } from "@/lib/evergreen-settings";
import { parseZonedDateTimeLocal } from "@/lib/zoned-date-time";

const LIVE_ID = z.string().trim().min(1).max(128);
const DAILY_TIME = /^([01]\d|2[0-3]):[0-5]\d$/u;
const MAX_VIDEO_SECONDS = 24 * 60 * 60;
const PREVIEW_RATES = [0.5, 1, 1.25, 1.5, 2] as const;

const EvergreenSettingsInput = z.object({
  liveId: LIVE_ID,
  isEvergreen: z.boolean(),
  scheduleMode: z.enum(["just_in_time", "recurring_daily", "on_demand"]),
  intervalMinutes: z.union([z.literal(5), z.literal(15), z.literal(30)]),
  dailyTimes: z.array(z.string().regex(DAILY_TIME)).max(24),
  sessionStartAt: z.string().max(32),
  pitchAtSeconds: z.number().int().min(0).max(MAX_VIDEO_SECONDS).nullable(),
  consultationAtSeconds: z.number().int().min(0).max(MAX_VIDEO_SECONDS).nullable(),
  previewEnabled: z.boolean(),
  previewRate: z.union([
    z.literal(PREVIEW_RATES[0]),
    z.literal(PREVIEW_RATES[1]),
    z.literal(PREVIEW_RATES[2]),
    z.literal(PREVIEW_RATES[3]),
    z.literal(PREVIEW_RATES[4]),
  ]),
});

type EvergreenSettings = z.infer<typeof EvergreenSettingsInput>;

function text(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}

function optionalSeconds(formData: FormData, key: string) {
  const value = text(formData, key);
  if (!value) return null;
  if (!/^\d+$/u.test(value)) return Number.NaN;
  return Number(value);
}

function redirectToSettings(liveId: string, error?: string): never {
  const query = error ? `?error=${encodeURIComponent(error)}` : "";
  redirect(`/lives/${encodeURIComponent(liveId)}/edit${query}`);
}

function parseSettings(formData: FormData): EvergreenSettings | null {
  const parsed = EvergreenSettingsInput.safeParse({
    liveId: text(formData, "liveId"),
    isEvergreen: formData.get("isEvergreen") === "on",
    scheduleMode: text(formData, "evergreenScheduleMode"),
    intervalMinutes: Number(text(formData, "evergreenIntervalMinutes")),
    dailyTimes: formData.getAll("evergreenDailyTimes")
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.trim())
      .filter(Boolean),
    sessionStartAt: text(formData, "evergreenSessionStartAt"),
    pitchAtSeconds: optionalSeconds(formData, "evergreenPitchAtSeconds"),
    consultationAtSeconds: optionalSeconds(formData, "evergreenConsultationAtSeconds"),
    previewEnabled: formData.get("evergreenPreviewEnabled") === "on",
    previewRate: Number(text(formData, "evergreenPreviewRate")),
  });
  if (!parsed.success) return null;

  const dailyTimes = [...new Set(parsed.data.dailyTimes)].sort();
  if (parsed.data.isEvergreen && parsed.data.scheduleMode === "recurring_daily" && dailyTimes.length === 0) return null;
  return { ...parsed.data, dailyTimes };
}

type EvergreenWriteData = Record<string, unknown>;

/**
 * The write and the reminder reconciliation share one transaction, so the
 * reconciliation sees exactly the post-write evergreen state: enabling
 * cancels queued fixed-time reminders, disabling reschedules (or reactivates)
 * them for registrants who verified while evergreen was on.
 *
 * The whole transaction is idempotent (absolute values, deterministic job
 * key), so a Serializable conflict (P2034, 40001, 40P01) is retried a few
 * times with jitter; if it still conflicts the user is asked to retry.
 * Every write repeats the vendor binding in its own where clause.
 */
async function saveEvergreenTransaction(
  db: ReturnType<typeof getDb>,
  input: {
    vendorId: string;
    liveId: string;
    enabling: boolean;
    where: { id: string; vendorId: string; streamMode?: string; videoId?: string | null; sessionMode?: string };
    data: EvergreenWriteData;
    auditActor: { actorId: string; actorLabel: string };
  },
) {
  try {
    return await runSerializable(db, async (tx) => {
      const updated = await (tx.live.updateMany as unknown as (args: {
        where: typeof input.where;
        data: EvergreenWriteData;
      }) => Promise<{ count: number }>)({ where: input.where, data: input.data });
      if (updated.count !== 1) return updated;
      // Enabling: queued before_live / during_live emails anchored on the old
      // fixed time are cancelled in the same commit instead of at send time.
      // post_live_followup is cancelled only by the post-commit pass below,
      // which re-checks that evergreen is actually active: enabling the flag
      // on an ended Live must not drop that Live's due follow-ups. A
      // fixed-time VOD that has finished playing but is still `scheduled`
      // does become an active evergreen Live, so its original audience's
      // queued follow-ups ARE cancelled (while it stays evergreen only
      // registrants with a recorded evergreen session get one, after that
      // session); the settings page tells the merchant to end the
      // Live, or wait for the follow-ups to go out, before enabling. Once
      // evergreen is no longer active (switched off, ended or back to draft)
      // the job reactivates those follow-ups from the original scheduledAt.
      if (input.enabling) {
        await supersedeLiveNotificationDeliveriesForLifecycle(tx, {
          vendorId: input.vendorId,
          liveId: input.liveId,
          triggers: ["before_live", "during_live"],
        });
        // An evergreen Live never pushes: drop a stored host push now so it
        // does not come back if evergreen is switched off later.
        await clearLiveProductPushInTransaction(tx, {
          vendorId: input.vendorId, liveId: input.liveId, actor: input.auditActor, reason: "live_push_unavailable_evergreen",
        });
      }
      await queueLiveReminderReconciliationForCurrentLive(tx, { vendorId: input.vendorId, liveId: input.liveId });
      return updated;
    }, { attempts: 3, retryOn: isTransientTransactionConflict });
  } catch (error) {
    if (!isTransientTransactionConflict(error)) throw error;
    try {
      captureOperationalError(error, { source: "evergreen_settings", operation: "save", status: "conflict" });
    } catch {
      // Monitoring must never turn a retryable conflict into a 500.
    }
    return redirectToSettings(input.liveId, "evergreen_retry");
  }
}

/**
 * Enabling, after the commit: also cancel a fixed-time row that a
 * materialization in flight during the save committed after the save's
 * Serializable snapshot (see supersedeFixedTimeNotificationsForActiveEvergreen).
 * The send-time snapshot check stays the last guard if this pass fails, so a
 * failure is reported and the saved setting stands.
 */
async function supersedeInFlightAfterEnabling(input: { enabling: boolean; vendorId: string; liveId: string }) {
  if (!input.enabling) return;
  try {
    await supersedeFixedTimeNotificationsForActiveEvergreen({ vendorId: input.vendorId, liveId: input.liveId });
  } catch (error) {
    try {
      captureOperationalError(error, { source: "evergreen_settings", operation: "supersede_in_flight", status: "failed" });
    } catch {
      // Monitoring must never turn a saved setting into a 500.
    }
  }
}

/**
 * Saves vendor-owned Evergreen settings. The Live is looked up with the
 * current vendor ID and the eventual update repeats that qualification, so a
 * forged liveId can never cross the selected tenant boundary.
 */
export async function updateEvergreenWebinarSettingsAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { auth, vendor } = await requireVendorManagerContext();
  const settings = parseSettings(formData);
  if (!settings) redirect("/lives?error=invalid_evergreen_settings");

  const db = getDb();
  const live = await db.live.findFirst({
    where: { id: settings.liveId, vendorId: vendor.id },
    select: {
      id: true,
      slug: true,
      streamMode: true,
      sessionMode: true,
      videoId: true,
      video: { select: { durationSec: true } },
    },
  });
  if (!live) redirect("/lives?error=live_not_found");
  const enableBlocker = settings.isEvergreen ? evergreenEnableBlocker(live) : null;
  if (enableBlocker) redirectToSettings(live.id, enableBlocker);

  let sessionStartAt: Date | null = null;
  if (settings.isEvergreen && settings.sessionStartAt) {
    try {
      sessionStartAt = parseZonedDateTimeLocal(settings.sessionStartAt, vendor.timezone);
    } catch {
      redirectToSettings(live.id, "invalid_evergreen_schedule");
    }
  }

  const videoDuration = live.video?.durationSec ?? 0;
  for (const seconds of [settings.pitchAtSeconds, settings.consultationAtSeconds]) {
    if (seconds !== null && videoDuration > 0 && seconds > videoDuration) {
      redirectToSettings(live.id, "evergreen_timing_out_of_range");
    }
  }

  const data = evergreenWriteData({
    isEvergreen: settings.isEvergreen,
    scheduleMode: settings.scheduleMode,
    intervalMinutes: settings.intervalMinutes,
    dailyTimes: settings.dailyTimes,
    sessionStartAt,
    pitchAtSeconds: settings.pitchAtSeconds,
    consultationAtSeconds: settings.consultationAtSeconds,
    previewEnabled: settings.previewEnabled,
    previewRate: settings.previewRate,
  });

  // The generated Prisma client is refreshed by the repository build after the
  // migration. Keep this narrow boundary while local generated types may lag
  // behind the schema in a shared worktree.
  // Enabling repeats the VOD + source-video checks in the write itself, so a
  // concurrent switch to a real-time broadcast or another video cannot slip in.
  const where = settings.isEvergreen
    ? { id: live.id, vendorId: vendor.id, streamMode: "vod", videoId: live.videoId, sessionMode: "single" }
    : { id: live.id, vendorId: vendor.id };
  const result = await saveEvergreenTransaction(db, {
    vendorId: vendor.id,
    liveId: live.id,
    enabling: settings.isEvergreen,
    where,
    data,
    auditActor: { actorId: auth.user.id, actorLabel: auth.member?.role ?? "vendor_manager" },
  });
  if (result.count !== 1) {
    if (settings.isEvergreen) redirectToSettings(live.id, "evergreen_live_changed");
    redirect("/lives?error=live_not_found");
  }

  await supersedeInFlightAfterEnabling({ enabling: settings.isEvergreen, vendorId: vendor.id, liveId: live.id });

  // Re-materialize before-live reminders and notification rules now instead of
  // waiting for the scheduled job. Idempotent with that job; never throws.
  scheduleEvergreenRematerialization({ vendorId: vendor.id, liveId: live.id });

  await writeAuditLog({
    vendorId: vendor.id,
    actorId: auth.user.id,
    actorLabel: auth.member?.role ?? "vendor_manager",
    action: EVERGREEN_SETTINGS_AUDIT_ACTION,
    targetType: "Live",
    targetId: live.id,
    after: evergreenSettingsAuditAfter(data, live.videoId),
  });

  revalidatePath("/lives");
  revalidatePath(`/lives/${live.id}/edit`);
  revalidatePath(`/lives/${live.id}/preview`);
  revalidatePath(`/live/${live.slug}`);
  redirect(`/lives/${encodeURIComponent(live.id)}/edit?notice=evergreen_saved`);
}
