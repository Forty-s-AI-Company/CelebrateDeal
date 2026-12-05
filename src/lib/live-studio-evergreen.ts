import { redirect } from "next/navigation";
import { evergreenEnableBlocker, evergreenWriteData } from "@/lib/evergreen-settings";
import type { EvergreenDraft } from "@/lib/live-studio-draft";

/**
 * 常青自動場 chosen in the Studio. The draft only carries the schedule; the
 * switch-on conditions are the settings action's own (`evergreenEnableBlocker`),
 * checked against the vendor-owned video resolved above, never against client
 * fields. A new Live is the only place the Studio may switch it on: an existing
 * Live changes it through updateEvergreenWebinarSettingsAction.
 */
export function submittedEvergreenWriteData(input: {
  liveId: string | null;
  evergreen: EvergreenDraft | undefined;
  streamMode: string;
  sessionMode: string;
  video: { id: string; durationSec: number | null } | null;
  createSuffix: string;
  invalidDraftPath: string;
}): Partial<ReturnType<typeof evergreenWriteData>> {
  if (!input.evergreen) return {};
  if (input.liveId) redirect(input.invalidDraftPath);
  const failurePath = (code: string) => `/lives/new?error=${code}${input.createSuffix}`;
  const blocker = evergreenEnableBlocker({
    sessionMode: input.sessionMode,
    videoId: input.video?.id ?? null,
    streamMode: input.streamMode,
    video: input.video,
  });
  if (blocker) redirect(failurePath(blocker));
  const dailyTimes = [...new Set(input.evergreen.dailyTimes)].sort();
  if (input.evergreen.scheduleMode === "recurring_daily" && dailyTimes.length === 0) {
    redirect(failurePath("invalid_evergreen_settings"));
  }
  return evergreenWriteData({
    isEvergreen: true,
    scheduleMode: input.evergreen.scheduleMode,
    intervalMinutes: input.evergreen.intervalMinutes,
    dailyTimes,
    sessionStartAt: null,
    pitchAtSeconds: null,
    consultationAtSeconds: null,
    previewEnabled: false,
    previewRate: 1,
  });
}
