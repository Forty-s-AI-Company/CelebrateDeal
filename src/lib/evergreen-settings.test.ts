import { describe, expect, it } from "vitest";
import {
  evergreenEnableBlocker,
  evergreenWriteData,
  EVERGREEN_ERROR_MESSAGES,
  getEvergreenWizardReadiness,
} from "./evergreen-settings";

const readyLive = { sessionMode: "single", videoId: "video-1", streamMode: "vod", video: { durationSec: 2_021 } };

describe("evergreenEnableBlocker", () => {
  it("allows a single-session VOD with a known source length", () => {
    expect(evergreenEnableBlocker(readyLive)).toBeNull();
  });

  it("names the first unmet condition: fixed sessions, video, VOD, then length", () => {
    expect(evergreenEnableBlocker({ ...readyLive, sessionMode: "fixed_sessions", videoId: null })).toBe("evergreen_fixed_sessions");
    expect(evergreenEnableBlocker({ ...readyLive, videoId: null, video: null })).toBe("evergreen_video_required");
    expect(evergreenEnableBlocker({ ...readyLive, streamMode: "live" })).toBe("evergreen_vod_required");
    expect(evergreenEnableBlocker({ ...readyLive, video: { durationSec: null } })).toBe("evergreen_duration_required");
    expect(evergreenEnableBlocker({ ...readyLive, video: { durationSec: 90_000 } })).toBe("evergreen_duration_required");
  });

  it("has a merchant-facing message for every blocker code", () => {
    for (const code of ["evergreen_fixed_sessions", "evergreen_video_required", "evergreen_vod_required", "evergreen_duration_required"]) {
      expect(EVERGREEN_ERROR_MESSAGES[code]).toBeTruthy();
    }
  });
});

describe("evergreenWriteData", () => {
  const on = {
    isEvergreen: true,
    scheduleMode: "recurring_daily" as const,
    intervalMinutes: 30 as const,
    dailyTimes: ["10:00", "20:00"],
    sessionStartAt: null,
    pitchAtSeconds: null,
    consultationAtSeconds: null,
    previewEnabled: false,
    previewRate: 1 as const,
  };

  it("writes the schedule, and keeps daily times only for every-day sessions", () => {
    expect(evergreenWriteData(on)).toMatchObject({
      isEvergreen: true,
      evergreenScheduleMode: "recurring_daily",
      evergreenIntervalMinutes: 30,
      evergreenDailyTimes: ["10:00", "20:00"],
      evergreenPreviewRate: 1,
    });
    expect(evergreenWriteData({ ...on, scheduleMode: "on_demand" }).evergreenDailyTimes).toEqual([]);
  });

  it("restores every default when switched off", () => {
    expect(evergreenWriteData({ ...on, isEvergreen: false })).toEqual({
      isEvergreen: false,
      evergreenScheduleMode: "just_in_time",
      evergreenIntervalMinutes: 15,
      evergreenDailyTimes: [],
      evergreenSessionStartAt: null,
      evergreenPitchAtSeconds: null,
      evergreenConsultationAtSeconds: null,
      evergreenPreviewEnabled: false,
      evergreenPreviewRate: 1,
    });
  });
});

describe("getEvergreenWizardReadiness", () => {
  const ready = {
    enabled: true,
    streamMode: "vod",
    videoId: "video-1",
    videoDurationSec: 2_021,
    sessionMode: "single",
    scheduleMode: "just_in_time" as const,
    dailyTimes: [] as string[],
  };

  it("lists nothing while evergreen is off", () => {
    expect(getEvergreenWizardReadiness({ ...ready, enabled: false, videoId: "" })).toMatchObject({ requirements: [], ready: true });
  });

  it("is ready for a VOD with a known length", () => {
    const readiness = getEvergreenWizardReadiness(ready);
    expect(readiness.requirements.map((item) => item.code)).toEqual(["vod", "video", "duration", "single_session"]);
    expect(readiness.ready).toBe(true);
  });

  it("blocks on each unmet condition", () => {
    expect(getEvergreenWizardReadiness({ ...ready, streamMode: "live" }).blockers.map((item) => item.code)).toEqual(["vod"]);
    expect(getEvergreenWizardReadiness({ ...ready, videoId: "", videoDurationSec: undefined }).blockers.map((item) => item.code)).toEqual(["video", "duration"]);
    expect(getEvergreenWizardReadiness({ ...ready, videoDurationSec: undefined }).blockers.map((item) => item.code)).toEqual(["duration"]);
    expect(getEvergreenWizardReadiness({ ...ready, sessionMode: "fixed_sessions" }).blockers.map((item) => item.code)).toEqual(["single_session"]);
  });

  it("asks for at least one time only in every-day mode", () => {
    expect(getEvergreenWizardReadiness({ ...ready, scheduleMode: "recurring_daily" }).blockers.map((item) => item.code)).toEqual(["daily_times"]);
    expect(getEvergreenWizardReadiness({ ...ready, scheduleMode: "recurring_daily", dailyTimes: ["10:00"] }).ready).toBe(true);
  });

  it("agrees with the server rule for the shared conditions", () => {
    const cases = [
      { streamMode: "vod", videoId: "v", videoDurationSec: 60, sessionMode: "single" },
      { streamMode: "live", videoId: "v", videoDurationSec: 60, sessionMode: "single" },
      { streamMode: "vod", videoId: "", videoDurationSec: null, sessionMode: "single" },
      { streamMode: "vod", videoId: "v", videoDurationSec: null, sessionMode: "single" },
      { streamMode: "vod", videoId: "v", videoDurationSec: 60, sessionMode: "fixed_sessions" },
    ];
    for (const input of cases) {
      const wizard = getEvergreenWizardReadiness({ ...ready, ...input }).ready;
      const server = evergreenEnableBlocker({
        sessionMode: input.sessionMode,
        videoId: input.videoId || null,
        streamMode: input.streamMode,
        video: input.videoId ? { durationSec: input.videoDurationSec } : null,
      }) === null;
      expect(wizard).toBe(server);
    }
  });
});
