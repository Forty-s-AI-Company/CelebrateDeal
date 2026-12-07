import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ capture: vi.fn() }));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.capture }));

import {
  formatMilestoneElapsed,
  isPublicLiveStatus,
  medianMs,
  milestoneElapsedMs,
  recordLivePublicationSafely,
  recordVendorFirstPublished,
  recordVendorFirstPublishedSafely,
  recordVendorOnboardingCompletedSafely,
  summarizeVendorActivation,
} from "@/lib/vendor-activation-milestones";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function client(options: { updateCount?: number; fail?: boolean; live?: unknown } = {}) {
  return {
    vendor: { updateMany: options.fail ? vi.fn().mockRejectedValue(new Error("synthetic db failure")) : vi.fn().mockResolvedValue({ count: options.updateCount ?? 1 }) },
    live: { findFirst: vi.fn().mockResolvedValue(options.live ?? null) },
  };
}

beforeEach(() => vi.clearAllMocks());

describe("conditional milestone writes", () => {
  it("only matches the vendor while the column is still empty", async () => {
    const db = client();
    const at = new Date("2026-12-01T00:00:00.000Z");
    await expect(recordVendorFirstPublished(db as never, "vendor-a", at)).resolves.toBe(true);
    expect(db.vendor.updateMany).toHaveBeenCalledExactlyOnceWith({ where: { id: "vendor-a", firstPublishedAt: null }, data: { firstPublishedAt: at } });
    await expect(recordVendorFirstPublished(client({ updateCount: 0 }) as never, "vendor-a", at)).resolves.toBe(false);
  });

  it("swallows and reports a failed write so the publish or page never fails", async () => {
    await expect(recordVendorFirstPublishedSafely(client({ fail: true }) as never, "vendor-a", new Date())).resolves.toBe(false);
    await expect(recordVendorOnboardingCompletedSafely(client({ fail: true }) as never, "vendor-a", new Date())).resolves.toBe(false);
    expect(mocks.capture).toHaveBeenCalledTimes(2);
    expect(mocks.capture.mock.calls[0]![1]).toEqual({ source: "activation_milestone", operation: "first_published" });
    expect(mocks.capture.mock.calls[1]![1]).toEqual({ source: "activation_milestone", operation: "onboarding_completed" });
  });

  it("keeps the failure swallowed even when monitoring itself throws", async () => {
    mocks.capture.mockImplementationOnce(() => { throw new Error("monitoring down"); });
    await expect(recordVendorFirstPublishedSafely(client({ fail: true }) as never, "vendor-a", new Date())).resolves.toBe(false);
  });
});

describe("live publication", () => {
  it.each([
    ["a scheduled live without a project", { status: "scheduled", salesProject: null }, true],
    ["a live on air in a published project", { status: "live", salesProject: { status: "published", publishedAt: new Date() } }, true],
    ["a scheduled live in a draft project", { status: "scheduled", salesProject: { status: "draft", publishedAt: null } }, false],
    ["a draft live", { status: "draft", salesProject: null }, false],
    ["an ended live", { status: "ended", salesProject: null }, false],
  ] as const)("%s -> %s", async (_name, live, expected) => {
    const db = client({ live });
    await expect(recordLivePublicationSafely(db as never, { vendorId: "vendor-a", liveId: "live-1", at: new Date() })).resolves.toBe(expected);
    expect(db.live.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "live-1", vendorId: "vendor-a" } }));
    expect(db.vendor.updateMany).toHaveBeenCalledTimes(expected ? 1 : 0);
  });

  it.each([
    ["a new live saved as scheduled", undefined, "scheduled", true],
    ["a draft live moved to scheduled", "draft", "scheduled", true],
    ["an ended live scheduled again", "ended", "scheduled", true],
    ["an already scheduled live edited", "scheduled", "scheduled", false],
    ["a scheduled live moved to live", "scheduled", "live", false],
    ["a live saved as draft", "scheduled", "draft", false],
  ] as const)("only counts a save that moves the live into public: %s", async (_name, previousStatus, requestedStatus, expected) => {
    const db = client({ live: { status: requestedStatus, salesProject: null } });
    await expect(recordLivePublicationSafely(db as never, { vendorId: "vendor-a", liveId: "live-1", previousLive: previousStatus ? { status: previousStatus } : null, requestedStatus, at: new Date() })).resolves.toBe(expected);
    expect(db.live.findFirst).toHaveBeenCalledTimes(expected ? 1 : 0);
  });

  it("writes nothing for a live that is not the vendor's", async () => {
    const db = client({ live: null });
    await expect(recordLivePublicationSafely(db as never, { vendorId: "vendor-b", liveId: "live-1", at: new Date() })).resolves.toBe(false);
    expect(db.vendor.updateMany).not.toHaveBeenCalled();
  });

  it("knows which statuses open the public page", () => {
    expect(["scheduled", "live"].every(isPublicLiveStatus)).toBe(true);
    expect([null, undefined, "draft", "ended", "archived"].some(isPublicLiveStatus)).toBe(false);
  });
});

describe("display helpers", () => {
  it("formats elapsed time in hours under a day and days with one decimal", () => {
    expect(formatMilestoneElapsed(10 * 60 * 1000)).toBe("不到 1 小時");
    expect(formatMilestoneElapsed(5 * HOUR + 59 * 60 * 1000)).toBe("5 小時");
    expect(formatMilestoneElapsed(DAY)).toBe("1 天");
    expect(formatMilestoneElapsed(2.5 * DAY)).toBe("2.5 天");
    expect(formatMilestoneElapsed(3 * DAY + HOUR)).toBe("3 天");
  });

  it("measures from signup and clamps a clock skew at zero", () => {
    const signup = new Date("2026-12-01T00:00:00.000Z");
    expect(milestoneElapsedMs(signup, null)).toBeNull();
    expect(milestoneElapsedMs(signup, new Date("2026-12-03T00:00:00.000Z"))).toBe(2 * DAY);
    expect(milestoneElapsedMs(signup, new Date("2026-11-30T00:00:00.000Z"))).toBe(0);
  });

  it("summarises counts and medians only over the vendors given", () => {
    expect(medianMs([])).toBeNull();
    expect(medianMs([3, 1, 2])).toBe(2);
    expect(medianMs([4, 1, 3, 2])).toBe(2.5);
    const signup = new Date("2026-12-01T00:00:00.000Z");
    const at = (days: number) => new Date(signup.getTime() + days * DAY);
    expect(summarizeVendorActivation([
      { createdAt: signup, firstPublishedAt: at(1), onboardingCompletedAt: at(2) },
      { createdAt: signup, firstPublishedAt: at(3), onboardingCompletedAt: null },
      { createdAt: signup, firstPublishedAt: null, onboardingCompletedAt: null },
    ])).toEqual({ total: 3, publishedCount: 2, medianToFirstPublishMs: 2 * DAY, onboardingCompletedCount: 1, medianToOnboardingCompletedMs: 2 * DAY });
  });
});
