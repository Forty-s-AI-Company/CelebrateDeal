import { describe, expect, it } from "vitest";
import { classifyLiveLifecycleDiagnostic, liveLifecycleEarlySourceMessage } from "./live-lifecycle-diagnostic";

describe("live lifecycle diagnostics", () => {
  it("builds a message the classifier accepts and reports only statuses and timings", () => {
    const message = liveLifecycleEarlySourceMessage({
      profile: [{ status: 403, atMs: 5210 }],
      source: [{ status: 200, atMs: 5400 }],
      sourceMinusScheduledMs: 150,
    });
    expect(message).toBe("LIVE_LIFECYCLE:EARLY_SOURCE:P=403@5210:S=200@5400:LATE=150");
    expect(classifyLiveLifecycleDiagnostic(`Error: ${message}`)).toBe("live_lifecycle early_source profile=403@5210 source=200@5400 late_ms=150");
  });

  it("marks missing data with a dash and keeps messages short", () => {
    const message = liveLifecycleEarlySourceMessage({
      profile: [],
      source: Array.from({ length: 9 }, (_, index) => ({ status: 200, atMs: 1_000_000 + index })),
      sourceMinusScheduledMs: null,
    });
    expect(message.length).toBeLessThanOrEqual(160);
    expect(classifyLiveLifecycleDiagnostic(message)).toContain("profile=- ");
    expect(classifyLiveLifecycleDiagnostic(message)).toContain("late_ms=-");
  });

  it.each([
    null,
    "LIVE_LIFECYCLE:EARLY_SOURCE:P=403@5210:S=200@5400:LATE=150 private-value",
    "LIVE_LIFECYCLE:EARLY_SOURCE:P=403@5210:S=200@5400:LATE=150\n::error::private-value",
    "LIVE_LIFECYCLE:EARLY_SOURCE:P=999@1:S=-:LATE=1",
    "LIVE_LIFECYCLE:EARLY_SOURCE:P=private-value:S=-:LATE=1",
    "LIVE_LIFECYCLE:OTHER:P=-:S=-:LATE=1",
    "x".repeat(200),
  ])("rejects arbitrary or injected diagnostics", (value) => {
    expect(classifyLiveLifecycleDiagnostic(value)).toBeNull();
  });
});
