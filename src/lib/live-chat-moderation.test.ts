import { describe, expect, it } from "vitest";
import { isLiveChatOpen } from "./live-chat-moderation";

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

describe("isLiveChatOpen", () => {
  it("is open for a prerecorded Live while its scheduled playback runs, though the status is not live", () => {
    expect(isLiveChatOpen(base, now)).toBe(true);
  });

  it("is closed before a prerecorded Live starts", () => {
    expect(isLiveChatOpen({ ...base, scheduledAt: new Date("2026-12-08T11:00:00.000Z") }, now)).toBe(false);
  });

  it("is open for a real live broadcast that has started and closed for one still scheduled", () => {
    const live = { ...base, streamMode: "live", status: "live", startedAt: new Date("2026-12-08T09:30:00.000Z"), video: null };
    expect(isLiveChatOpen(live, now)).toBe(true);
    expect(isLiveChatOpen({ ...live, status: "scheduled", startedAt: null }, now)).toBe(false);
  });

  it("is open during a replay and closed once the replay window is over", () => {
    const ended = { ...base, streamMode: "live", status: "ended", startedAt: new Date("2026-12-08T08:00:00.000Z"), endedAt: new Date("2026-12-08T09:00:00.000Z"), video: null };
    expect(isLiveChatOpen({ ...ended, replayAvailableUntil: new Date("2026-12-09T09:00:00.000Z") }, now)).toBe(true);
    expect(isLiveChatOpen({ ...ended, replayAvailableUntil: new Date("2026-12-08T09:30:00.000Z") }, now)).toBe(false);
    expect(isLiveChatOpen({ ...ended, replayEnabled: false }, now)).toBe(false);
  });

  it("treats evergreen and fixed-session Lives as open while published, since each visitor has their own session", () => {
    for (const mode of [{ isEvergreen: true }, { sessionMode: "fixed_sessions" }]) {
      expect(isLiveChatOpen({ ...base, ...mode, status: "scheduled", scheduledAt: new Date("2026-12-20T00:00:00.000Z") }, now)).toBe(true);
      expect(isLiveChatOpen({ ...base, ...mode, status: "ended" }, now)).toBe(true);
      expect(isLiveChatOpen({ ...base, ...mode, status: "draft" }, now)).toBe(false);
    }
  });
});
