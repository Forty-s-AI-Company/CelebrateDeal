import { evergreenVideoDurationSeconds } from "@/lib/evergreen-activation";

/**
 * Evergreen settings rules shared by the settings Server Action
 * (`updateEvergreenWebinarSettingsAction`) and the Live Studio create action.
 * Pure: no database, crypto or environment access, so the client wizard can
 * show the same conditions the server enforces.
 */

export const EVERGREEN_SCHEDULE_MODE_VALUES = ["just_in_time", "recurring_daily", "on_demand"] as const;
export const EVERGREEN_INTERVAL_VALUES = [5, 15, 30] as const;
export const EVERGREEN_DAILY_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/u;
export const EVERGREEN_MAX_DAILY_TIMES = 24;

export type EvergreenScheduleModeValue = (typeof EVERGREEN_SCHEDULE_MODE_VALUES)[number];
export type EvergreenIntervalValue = (typeof EVERGREEN_INTERVAL_VALUES)[number];

export type EvergreenBlockerCode =
  | "evergreen_fixed_sessions"
  | "evergreen_video_required"
  | "evergreen_vod_required"
  | "evergreen_duration_required";

/** Why evergreen cannot be switched on for this Live, or null. */
export function evergreenEnableBlocker(live: {
  sessionMode: string;
  videoId: string | null;
  streamMode: string;
  video: { durationSec: number | null } | null;
}): EvergreenBlockerCode | null {
  // 指定場次 and evergreen are exclusive: registrants of a fixed-session Live
  // follow the session they chose, not a per-visitor schedule.
  if (live.sessionMode === "fixed_sessions") return "evergreen_fixed_sessions";
  if (!live.videoId) return "evergreen_video_required";
  // The evergreen engine schedules a recorded video by its length. A real-time
  // broadcast, or a video whose length is still unknown, would leave the flag
  // on while the viewer page silently falls back to scheduledAt.
  if (live.streamMode !== "vod") return "evergreen_vod_required";
  if (!evergreenVideoDurationSeconds(live.video?.durationSec)) return "evergreen_duration_required";
  return null;
}

export const EVERGREEN_ERROR_MESSAGES: Record<string, string> = {
  evergreen_video_required: "啟用常青線上講座前，請先在直播設定綁定可播放的來源影片。",
  evergreen_fixed_sessions: "這場直播已設定指定場次；請先在直播設定改回單一開播時間，再啟用常青線上講座。",
  evergreen_vod_required: "常青線上講座只適用預錄影片播放的直播；即時直播請先在直播設定改回影片播放。",
  evergreen_duration_required: "系統尚未取得來源影片長度（需介於 1 秒到 24 小時），請等影片處理完成後再啟用常青線上講座。",
  evergreen_live_changed: "這場直播的播放來源剛被變更，請重新整理後再儲存。",
  evergreen_retry: "系統剛好同時有其他變更，這次設定沒有儲存，請重試一次。",
  invalid_evergreen_schedule: "排程起點無效，請依商家時區重新選擇日期與時間。",
  evergreen_timing_out_of_range: "優惠券或諮詢按鈕秒數不能超過來源影片長度。",
  invalid_evergreen_settings: "常青線上講座設定無法儲存，請檢查欄位後再試。",
};

export type EvergreenWriteInput = {
  isEvergreen: boolean;
  scheduleMode: EvergreenScheduleModeValue;
  intervalMinutes: EvergreenIntervalValue;
  dailyTimes: string[];
  sessionStartAt: Date | null;
  pitchAtSeconds: number | null;
  consultationAtSeconds: number | null;
  previewEnabled: boolean;
  previewRate: 0.5 | 1 | 1.25 | 1.5 | 2;
};

/** The Live columns an evergreen setting writes; switching off restores every default. */
export function evergreenWriteData(settings: EvergreenWriteInput) {
  return settings.isEvergreen
    ? {
        isEvergreen: true,
        evergreenScheduleMode: settings.scheduleMode,
        evergreenIntervalMinutes: settings.intervalMinutes,
        evergreenDailyTimes: settings.scheduleMode === "recurring_daily" ? settings.dailyTimes : [],
        evergreenSessionStartAt: settings.sessionStartAt,
        evergreenPitchAtSeconds: settings.pitchAtSeconds,
        evergreenConsultationAtSeconds: settings.consultationAtSeconds,
        evergreenPreviewEnabled: settings.previewEnabled,
        evergreenPreviewRate: settings.previewEnabled ? settings.previewRate : 1,
      }
    : {
        isEvergreen: false,
        evergreenScheduleMode: "just_in_time",
        evergreenIntervalMinutes: 15,
        evergreenDailyTimes: [] as string[],
        evergreenSessionStartAt: null,
        evergreenPitchAtSeconds: null,
        evergreenConsultationAtSeconds: null,
        evergreenPreviewEnabled: false,
        evergreenPreviewRate: 1,
      };
}

export type EvergreenWizardRequirementCode =
  | "vod"
  | "video"
  | "duration"
  | "single_session"
  | "daily_times";

export type EvergreenWizardRequirement = { code: EvergreenWizardRequirementCode; ready: boolean };

export type EvergreenWizardReadiness = {
  enabled: boolean;
  requirements: EvergreenWizardRequirement[];
  blockers: EvergreenWizardRequirement[];
  ready: boolean;
};

/**
 * The Studio's conditions for turning evergreen on, in checklist order. They
 * mirror `evergreenEnableBlocker` (the server's authority) plus the "every-day
 * sessions need at least one time" rule of the settings action.
 */
export function getEvergreenWizardReadiness(input: {
  enabled: boolean;
  streamMode: string;
  videoId: string;
  videoDurationSec: number | null | undefined;
  sessionMode: string;
  scheduleMode: EvergreenScheduleModeValue;
  dailyTimes: string[];
}): EvergreenWizardReadiness {
  const requirements: EvergreenWizardRequirement[] = input.enabled
    ? [
        { code: "vod", ready: input.streamMode === "vod" },
        { code: "video", ready: Boolean(input.videoId) },
        { code: "duration", ready: evergreenVideoDurationSeconds(input.videoDurationSec) !== null },
        { code: "single_session", ready: input.sessionMode !== "fixed_sessions" },
        ...(input.scheduleMode === "recurring_daily"
          ? [{ code: "daily_times" as const, ready: input.dailyTimes.some(Boolean) }]
          : []),
      ]
    : [];
  const blockers = requirements.filter((requirement) => !requirement.ready);
  return { enabled: input.enabled, requirements, blockers, ready: blockers.length === 0 };
}
