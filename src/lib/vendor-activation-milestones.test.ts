import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ capture: vi.fn() }));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.capture }));

import {
  ACTIVATION_TRACKING_FALLBACK_SINCE,
  formatMilestoneElapsed,
  isPublicLiveStatus,
  loadActivationTrackingSince,
  milestoneElapsedMs,
  recordLandingPagePublicationSafely,
  recordLivePublicationSafely,
  recordVendorFirstPublished,
  recordVendorFirstPublishedSafely,
  recordVendorOnboardingCompletedSafely,
} from "@/lib/vendor-activation-milestones";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function client(options: { updateCount?: number; fail?: boolean; live?: unknown; project?: unknown; projectFails?: boolean } = {}) {
  return {
    vendor: { updateMany: options.fail ? vi.fn().mockRejectedValue(new Error("synthetic db failure")) : vi.fn().mockResolvedValue({ count: options.updateCount ?? 1 }) },
    live: { findFirst: vi.fn().mockResolvedValue(options.live ?? null) },
    salesProject: { findFirst: options.projectFails ? vi.fn().mockRejectedValue(new Error("synthetic read failure")) : vi.fn().mockResolvedValue(options.project ?? null) },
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

describe("landing page publication", () => {
  const at = new Date("2026-12-02T00:00:00.000Z");

  it("records an independent audience page without reading the project", async () => {
    const db = client();
    await expect(recordLandingPagePublicationSafely(db as never, { vendorId: "vendor-a", projectId: "project-1", independent: true, at })).resolves.toBe(true);
    expect(db.salesProject.findFirst).not.toHaveBeenCalled();
    expect(db.vendor.updateMany).toHaveBeenCalledExactlyOnceWith({ where: { id: "vendor-a", firstPublishedAt: null }, data: { firstPublishedAt: at } });
  });

  it.each([
    ["a published project", { status: "published", publishedAt: new Date() }, true],
    ["a draft project", { status: "draft", publishedAt: null }, false],
    ["a project of another vendor (not found)", null, false],
  ] as const)("a project page counts only in %s", async (_name, project, expected) => {
    const db = client({ project });
    await expect(recordLandingPagePublicationSafely(db as never, { vendorId: "vendor-a", projectId: "project-1", independent: false, at })).resolves.toBe(expected);
    expect(db.salesProject.findFirst).toHaveBeenCalledExactlyOnceWith({ where: { id: "project-1", vendorId: "vendor-a" }, select: { status: true, publishedAt: true } });
    expect(db.vendor.updateMany).toHaveBeenCalledTimes(expected ? 1 : 0);
  });

  it("swallows a failed project read", async () => {
    const db = client({ projectFails: true });
    await expect(recordLandingPagePublicationSafely(db as never, { vendorId: "vendor-a", projectId: "project-1", independent: false, at })).resolves.toBe(false);
    expect(mocks.capture.mock.calls[0]![1]).toEqual({ source: "activation_milestone", operation: "first_published_landing_page" });
  });
});

describe("live publication", () => {
  const save = { vendorId: "vendor-a", liveId: "live-1", previousLive: null, requestedStatus: "scheduled" };

  it.each([
    ["a scheduled live without a project", { status: "scheduled", salesProject: null }, true],
    ["a live on air in a published project", { status: "live", salesProject: { status: "published", publishedAt: new Date() } }, true],
    ["a scheduled live in a draft project", { status: "scheduled", salesProject: { status: "draft", publishedAt: null } }, false],
    ["a live that is a draft after all", { status: "draft", salesProject: null }, false],
  ] as const)("%s -> %s", async (_name, live, expected) => {
    const db = client({ live });
    await expect(recordLivePublicationSafely(db as never, { ...save, at: new Date() })).resolves.toBe(expected);
    expect(db.live.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "live-1", vendorId: "vendor-a" } }));
    expect(db.vendor.updateMany).toHaveBeenCalledTimes(expected ? 1 : 0);
  });

  it.each([
    ["a new live saved as scheduled", null, "scheduled", true],
    ["a draft live moved to scheduled", "draft", "scheduled", true],
    ["an ended live scheduled again", "ended", "scheduled", true],
    ["an already scheduled live edited", "scheduled", "scheduled", false],
    ["a scheduled live moved to live", "scheduled", "live", false],
    ["a live saved as draft", "scheduled", "draft", false],
  ] as const)("only counts a save that moves the live into public: %s", async (_name, previousStatus, requestedStatus, expected) => {
    const db = client({ live: { status: requestedStatus, salesProject: null } });
    await expect(recordLivePublicationSafely(db as never, { ...save, previousLive: previousStatus ? { status: previousStatus } : null, requestedStatus, at: new Date() })).resolves.toBe(expected);
    expect(db.live.findFirst).toHaveBeenCalledTimes(expected ? 1 : 0);
  });

  it("writes nothing for a live that is not the vendor's", async () => {
    const db = client({ live: null });
    await expect(recordLivePublicationSafely(db as never, { ...save, vendorId: "vendor-b", at: new Date() })).resolves.toBe(false);
    expect(db.vendor.updateMany).not.toHaveBeenCalled();
  });

  it("knows which statuses open the public page", () => {
    expect(["scheduled", "live"].every(isPublicLiveStatus)).toBe(true);
    expect([null, undefined, "draft", "ended", "archived"].some(isPublicLiveStatus)).toBe(false);
  });
});

describe("tracking start", () => {
  it("uses the migration's applied time", async () => {
    const appliedAt = new Date("2026-12-10T03:00:00.000Z");
    const db = { $queryRaw: vi.fn().mockResolvedValue([{ finished_at: appliedAt }]) };
    await expect(loadActivationTrackingSince(db as never)).resolves.toEqual(appliedAt);
  });

  it("falls back to the release day when the migration row is missing or unreadable", async () => {
    await expect(loadActivationTrackingSince({ $queryRaw: vi.fn().mockResolvedValue([]) } as never)).resolves.toEqual(ACTIVATION_TRACKING_FALLBACK_SINCE);
    await expect(loadActivationTrackingSince({ $queryRaw: vi.fn().mockRejectedValue(new Error("permission denied")) } as never)).resolves.toEqual(ACTIVATION_TRACKING_FALLBACK_SINCE);
    expect(mocks.capture.mock.calls.at(-1)![1]).toEqual({ source: "activation_milestone", operation: "tracking_since" });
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
});
