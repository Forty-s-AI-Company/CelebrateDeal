import { auditSnapshot, writeAuditLogInTransaction } from "@/lib/audit";
import { requireVendorManagerContext } from "@/lib/auth";
import type { evergreenWriteData } from "@/lib/evergreen-settings";

export const EVERGREEN_SETTINGS_AUDIT_ACTION = "evergreen_webinar_settings_updated";

type EvergreenColumns = Partial<ReturnType<typeof evergreenWriteData>>;

/** The audit `after` of an evergreen settings write; shared by the edit-page switch and the create wizard. */
export function evergreenSettingsAuditAfter(data: EvergreenColumns, sourceVideoId: string | null) {
  return auditSnapshot({
    isEvergreen: data.isEvergreen,
    scheduleMode: data.evergreenScheduleMode,
    intervalMinutes: data.evergreenIntervalMinutes,
    dailyTimes: data.evergreenDailyTimes,
    sessionStartAt: data.evergreenSessionStartAt?.toISOString() ?? null,
    pitchAtSeconds: data.evergreenPitchAtSeconds,
    consultationAtSeconds: data.evergreenConsultationAtSeconds,
    previewEnabled: data.evergreenPreviewEnabled,
    previewRate: data.evergreenPreviewRate,
    sourceVideoId,
  });
}

export type EvergreenAuditActor = { actorId: string; actorLabel: string };

/** The signed-in manager saving a Live, as the audit actor (also used when a save clears a host product push). */
export async function liveManagerAuditActor(): Promise<EvergreenAuditActor> {
  const { auth } = await requireVendorManagerContext();
  return { actorId: auth.user.id, actorLabel: auth.member?.role ?? "vendor_manager" };
}

/** The signed-in manager as the audit actor; null unless the wizard switches evergreen on. */
export async function evergreenAuditActor(enabling: boolean | undefined): Promise<EvergreenAuditActor | null> {
  if (!enabling) return null;
  return liveManagerAuditActor();
}

/** Same audit row as the edit-page switch, written inside the create transaction so it rolls back with the Live. */
export async function writeEvergreenCreateAudit(
  tx: Parameters<typeof writeAuditLogInTransaction>[0],
  input: { vendorId: string; liveId: string; data: EvergreenColumns; sourceVideoId: string | null; actor: EvergreenAuditActor },
) {
  await writeAuditLogInTransaction(tx, {
    vendorId: input.vendorId,
    actorId: input.actor.actorId,
    actorLabel: input.actor.actorLabel,
    action: EVERGREEN_SETTINGS_AUDIT_ACTION,
    targetType: "Live",
    targetId: input.liveId,
    after: evergreenSettingsAuditAfter(input.data, input.sourceVideoId),
  });
}
