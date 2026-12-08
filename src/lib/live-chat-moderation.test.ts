import { describe, expect, it } from "vitest";
import { liveChatPhase } from "./live-chat-moderation";

const now = new Date("2026-12-08T10:00:00.000Z");
const base = {
  streamMode: "vod",
  scheduledAt: new Date("2026-12-08T09:00:00.000Z"),
  status: "scheduled",
  startedAt: null,
  endedAt: null,
  replayAvailableUntil: null,
  replayEnabled: true,
  video: { durationSec: 7_200 },
  isEvergreen: false,
  sessionMode: "single",
};

describe("liveChatPhase", () => {
  it("is open for a prerecorded Live while its scheduled playback runs, though the status is not live", () => {
    expect(liveChatPhase(base, now)).toBe("open");
  });

  it("is waiting before a prerecorded Live starts", () => {
    expect(liveChatPhase({ ...base, scheduledAt: new Date("2026-12-08T11:00:00.000Z") }, now)).toBe("waiting");
  });

  it("is open for a real live broadcast that has started and waiting for one still scheduled", () => {
    const live = { ...base, streamMode: "live", status: "live", startedAt: new Date("2026-12-08T09:30:00.000Z"), video: null };
    expect(liveChatPhase(live, now)).toBe("open");
    expect(liveChatPhase({ ...live, status: "scheduled", startedAt: null }, now)).toBe("waiting");
  });

  it("is open during a replay and over once the replay window is gone", () => {
    const ended = { ...base, streamMode: "live", status: "ended", startedAt: new Date("2026-12-08T08:00:00.000Z"), endedAt: new Date("2026-12-08T09:00:00.000Z"), video: null };
    expect(liveChatPhase({ ...ended, replayAvailableUntil: new Date("2026-12-09T09:00:00.000Z") }, now)).toBe("open");
    expect(liveChatPhase({ ...ended, replayAvailableUntil: new Date("2026-12-08T09:30:00.000Z") }, now)).toBe("over");
    expect(liveChatPhase({ ...ended, replayEnabled: false }, now)).toBe("over");
  });

  it("is a draft whatever the schedule when the Live is not published", () => {
    expect(liveChatPhase({ ...base, status: "draft" }, now)).toBe("draft");
  });

  it("treats evergreen and fixed-session Lives as open while published, since each visitor has their own session", () => {
    for (const mode of [{ isEvergreen: true }, { sessionMode: "fixed_sessions" }]) {
      expect(liveChatPhase({ ...base, ...mode, status: "scheduled", scheduledAt: new Date("2026-12-20T00:00:00.000Z") }, now)).toBe("open");
      expect(liveChatPhase({ ...base, ...mode, status: "ended" }, now)).toBe("open");
      expect(liveChatPhase({ ...base, ...mode, status: "draft" }, now)).toBe("draft");
    }
  });
});
