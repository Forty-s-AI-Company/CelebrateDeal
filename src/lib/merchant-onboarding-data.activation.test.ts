import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A7-08: `onboardingCompletedAt` follows exactly the `complete` flag every
 * view of the onboarding list shows, is written after the response, once,
 * and only for the vendor being rendered.
 */
const mocks = vi.hoisted(() => ({ db: null as unknown, deferred: [] as Array<Promise<unknown>>, after: vi.fn(), capture: vi.fn() }));
vi.mock("@/lib/db", () => ({ getDb: () => mocks.db }));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.capture }));
vi.mock("next/server", () => ({ after: mocks.after }));

import { getOnboardingChecklist } from "@/lib/merchant-onboarding-data";

const VALID_FIELDS = [
  { key: "name", label: "姓名", type: "text", required: true },
  { key: "email", label: "Email", type: "email", required: true },
];

function sellableLive() {
  return {
    id: "live-1",
    scheduledAt: new Date(Date.now() + 86_400_000),
    status: "scheduled",
    startedAt: null,
    endedAt: null,
    replayAvailableUntil: null,
    replayEnabled: true,
    streamMode: "vod",
    form: { fields: VALID_FIELDS },
    messageTemplate: { subject: "報名成功", body: "感謝報名" },
    video: { durationSec: 600, sourceType: "url", status: "ready", cloudflareReadyToStream: false, cloudflareLiveInputUid: null, liveInputStatus: null },
  };
}

function fakeDb(options: { complete: boolean }) {
  return {
    userOnboardingPreference: { findUnique: vi.fn().mockResolvedValue(null) },
    paymentMethodReference: { count: vi.fn().mockResolvedValue(0) },
    product: { count: vi.fn().mockResolvedValue(1) },
    registrationForm: { findMany: vi.fn().mockResolvedValue([{ id: "form-1", fields: VALID_FIELDS }]) },
    interactionRole: { count: vi.fn().mockResolvedValue(0) },
    interactionScript: { count: vi.fn().mockResolvedValue(0) },
    messageTemplate: { findMany: vi.fn().mockResolvedValue([{ id: "template-1", subject: "報名成功", body: "感謝報名" }]) },
    video: { count: vi.fn().mockResolvedValue(1) },
    live: { findMany: vi.fn().mockResolvedValue(options.complete ? [sellableLive()] : []) },
    vendor: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.deferred = [];
  // Runs the deferred callback right away and keeps its promise so the test can await it.
  mocks.after.mockImplementation((callback: () => Promise<unknown>) => { mocks.deferred.push(callback()); });
});

async function load(complete: boolean, recorded: boolean, vendorId = "vendor-a") {
  const db = fakeDb({ complete });
  mocks.db = db;
  const checklist = await getOnboardingChecklist(vendorId, "user-a", true, false, false, recorded);
  await Promise.all(mocks.deferred);
  return { db, checklist };
}

describe("onboarding completion milestone", () => {
  it("records once the checklist every view shows is complete, for this vendor only", async () => {
    const { db, checklist } = await load(true, false);
    expect(checklist.complete).toBe(true);
    expect(mocks.after).toHaveBeenCalledOnce();
    expect(db.vendor.updateMany).toHaveBeenCalledExactlyOnceWith({ where: { id: "vendor-a", onboardingCompletedAt: null }, data: { onboardingCompletedAt: expect.any(Date) } });
  });

  it("writes nothing while the checklist is incomplete", async () => {
    const { db, checklist } = await load(false, false);
    expect(checklist.complete).toBe(false);
    expect(mocks.after).not.toHaveBeenCalled();
    expect(db.vendor.updateMany).not.toHaveBeenCalled();
  });

  it("skips the write once the vendor already has the milestone", async () => {
    const { db, checklist } = await load(true, true);
    expect(checklist.complete).toBe(true);
    expect(mocks.after).not.toHaveBeenCalled();
    expect(db.vendor.updateMany).not.toHaveBeenCalled();
  });

  it("still returns the checklist when deferring is unavailable or the write fails", async () => {
    mocks.after.mockImplementationOnce(() => { throw new Error("outside request scope"); });
    await expect(load(true, false)).resolves.toMatchObject({ checklist: { complete: true } });
    expect(mocks.capture).toHaveBeenCalledWith(expect.any(Error), { source: "activation_milestone", operation: "schedule_onboarding_completed" }, { level: "warning" });

    const db = fakeDb({ complete: true });
    db.vendor.updateMany.mockRejectedValueOnce(new Error("synthetic db failure"));
    mocks.db = db;
    await expect(getOnboardingChecklist("vendor-b", "user-b", true, false, false, false)).resolves.toMatchObject({ complete: true });
    await expect(Promise.all(mocks.deferred)).resolves.toBeDefined();
    expect(mocks.capture).toHaveBeenLastCalledWith(expect.any(Error), { source: "activation_milestone", operation: "onboarding_completed" }, { level: "warning" });
  });
});
