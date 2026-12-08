import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({ vendorId: "" }));
const db = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@/lib/db", () => ({ getDb: () => db.client }));
vi.mock("@/lib/auth", () => ({
  requireVendorManager: async () => ({ id: runtime.vendorId, timezone: "Asia/Taipei" }),
  requireVendorManagerContext: async () => ({
    auth: { user: { id: "synthetic-user" }, member: { role: "owner" } },
    vendor: { id: runtime.vendorId, timezone: "Asia/Taipei" },
  }),
}));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: async () => undefined }));
vi.mock("@/lib/audit", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/audit")>(), writeAuditLog: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));
vi.mock("@/lib/line-live-started", () => ({ dispatchLiveStartedLineNotificationsSafely: vi.fn() }));
vi.mock("@/lib/evergreen-rematerialization", () => ({ scheduleEvergreenRematerialization: vi.fn() }));
vi.mock("@/lib/live-notification-delivery", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/live-notification-delivery")>(),
  materializeLiveNotificationRules: vi.fn(),
  supersedeLiveNotificationDeliveriesForLifecycle: vi.fn(),
  supersedeFixedTimeNotificationsForActiveEvergreen: vi.fn(),
}));

import { upsertLiveAction } from "@/app/actions";
import { updateEvergreenWebinarSettingsAction } from "@/app/actions/evergreen-webinar-actions";
import { isActiveEvergreenLive } from "@/lib/evergreen-activation";
import { liveStudioDraftFromFormData } from "@/lib/live-studio-draft-client";
import { LIVE_STUDIO_LAST_STEP_INDEX } from "@/lib/live-studio-steps";

/**
 * 常青自動場 chosen in the Studio, through the real upsertLiveAction and its
 * create transaction. Only the request and session boundaries are synthetic.
 */
const prisma = new PrismaClient();
const vendors: string[] = [];

async function createVendor() {
  const id = randomUUID();
  const vendor = await prisma.vendor.create({ data: { name: "Synthetic evergreen studio", slug: id, email: `${id}@example.test`, timezone: "Asia/Taipei" } });
  vendors.push(vendor.id);
  return vendor.id;
}

beforeEach(async () => {
  vi.stubEnv("CSRF_SECRET", "live-create-evergreen-db-secret-longer-than-thirty-two-bytes");
  db.client = prisma;
  runtime.vendorId = await createVendor();
});
afterEach(async () => {
  await prisma.vendor.deleteMany({ where: { id: { in: vendors.splice(0) } } });
  vi.unstubAllEnvs();
});
afterAll(async () => prisma.$disconnect());

async function resources(vendorId = runtime.vendorId, durationSec = 2_021) {
  const video = await prisma.video.create({ data: {
    vendorId, title: "Synthetic VOD", sourceType: "cloudflare_stream", status: "ready", cloudflareReadyToStream: true,
    cloudflareStreamUid: `synthetic-${randomUUID()}`, videoUrl: "https://video.example.test/synthetic.m3u8", durationSec,
  } });
  const form = await prisma.registrationForm.create({ data: {
    vendorId, name: "Form", slug: randomUUID(), headline: "Register",
    fields: [{ key: "name", label: "Name", type: "text", required: true }, { key: "email", label: "Email", type: "email", required: true }],
  } });
  const template = await prisma.messageTemplate.create({ data: {
    vendorId, name: "Confirmed", channel: "email", trigger: "registration_confirmed", subject: "{{live_title}} 報名成功", body: "{{name}} {{unsubscribe_url}}", isActive: true,
  } });
  return { video, form, template };
}

type Entry = [string, string];

/** A saved create draft plus the claim fields the studio submits with it. */
async function savedDraft(res: Awaited<ReturnType<typeof resources>>, extra: Entry[] = [], overrides: Record<string, string> = {}) {
  const data = new FormData();
  for (const [key, value] of Object.entries({
    title: "常青 Webinar", slug: `evergreen-studio-${randomUUID()}`, scheduledAt: "2026-12-20T20:00", streamMode: "vod",
    replayEnabled: "on", affiliateMode: "disabled", maxConcurrentViewers: "500", stopWhenCreditsBelow: "300",
    usageAttributionMode: "PROMOTER", quotaPayerScope: "VENDOR", splitOwnerBps: "3000", splitPromoterBps: "7000", studioPreset: "CONTENT",
    videoId: res.video.id, formId: res.form.id, messageTemplateId: res.template.id, status: "scheduled", ...overrides,
  })) data.set(key, value);
  for (const [key, value] of extra) data.append(key, value);
  const saved = await prisma.liveStudioDraft.create({ data: {
    vendorId: runtime.vendorId, updatedByMemberId: "synthetic-member",
    payload: liveStudioDraftFromFormData(data, LIVE_STUDIO_LAST_STEP_INDEX), expiresAt: new Date(Date.now() + 60_000),
  } });
  data.set("liveDraftId", saved.id);
  data.set("liveDraftRevision", String(saved.revision));
  return { data, id: saved.id };
}

const evergreenOn = (mode = "just_in_time", interval = "15", times: string[] = []): Entry[] => [
  ["isEvergreen", "on"],
  ["evergreenScheduleMode", mode],
  ["evergreenIntervalMinutes", interval],
  ...times.map((time): Entry => ["evergreenDailyTimes", time]),
];

async function expectRefused(draft: Awaited<ReturnType<typeof savedDraft>>, error: string) {
  await expect(upsertLiveAction(draft.data)).rejects.toThrow(`redirect:/lives/new?error=${error}&draft=${draft.id}`);
  expect(await prisma.live.count({ where: { vendorId: runtime.vendorId } })).toBe(0);
  // The claim is not consumed, so the merchant fixes the setting and submits the same draft.
  expect((await prisma.liveStudioDraft.findUniqueOrThrow({ where: { id: draft.id } })).consumedAt).toBeNull();
}

describe("creating a live with 常青自動場 from the studio", () => {
  it("writes the schedule from the create action, under the current vendor, and activates the shared rule", async () => {
    const res = await resources();
    const draft = await savedDraft(res, evergreenOn("recurring_daily", "30", ["20:00", "10:00", "20:00"]));

    await expect(upsertLiveAction(draft.data)).rejects.toThrow(/redirect:\/lives\/[^/]+\/preview/u);

    const live = await prisma.live.findFirstOrThrow({
      where: { vendorId: runtime.vendorId },
      include: { video: { select: { durationSec: true } } },
    });
    expect(live).toMatchObject({
      status: "scheduled",
      videoId: res.video.id,
      streamMode: "vod",
      sessionMode: "single",
      isEvergreen: true,
      evergreenScheduleMode: "recurring_daily",
      evergreenIntervalMinutes: 30,
      evergreenDailyTimes: ["10:00", "20:00"],
      evergreenSessionStartAt: null,
      evergreenPitchAtSeconds: null,
      evergreenConsultationAtSeconds: null,
      evergreenPreviewEnabled: false,
      evergreenPreviewRate: 1,
    });
    expect(isActiveEvergreenLive(live)).toBe(true);
    expect((await prisma.liveStudioDraft.findUniqueOrThrow({ where: { id: draft.id } })).consumedAt).not.toBeNull();
  });

  it("keeps the daily times out of other modes, and the settings page reads back the same values", async () => {
    const res = await resources();
    const draft = await savedDraft(res, evergreenOn("on_demand", "5", ["10:00"]), { status: "draft" });
    await expect(upsertLiveAction(draft.data)).rejects.toThrow(/redirect:\/lives\/[^/]+\/preview/u);
    const live = await prisma.live.findFirstOrThrow({ where: { vendorId: runtime.vendorId } });
    expect(live).toMatchObject({ isEvergreen: true, evergreenScheduleMode: "on_demand", evergreenIntervalMinutes: 5, evergreenDailyTimes: [] });

    // The edit page's settings action then changes the very same columns.
    const settings = new FormData();
    for (const [key, value] of Object.entries({
      liveId: live.id, isEvergreen: "on", evergreenScheduleMode: "just_in_time", evergreenIntervalMinutes: "15", evergreenPreviewRate: "1",
    })) settings.set(key, value);
    await expect(updateEvergreenWebinarSettingsAction(settings)).rejects.toThrow(`redirect:/lives/${live.id}/edit?notice=evergreen_saved`);
    expect(await prisma.live.findUniqueOrThrow({ where: { id: live.id }, select: { isEvergreen: true, evergreenScheduleMode: true, evergreenIntervalMinutes: true } }))
      .toEqual({ isEvergreen: true, evergreenScheduleMode: "just_in_time", evergreenIntervalMinutes: 15 });
  });

  it("writes the same audit row as the edit-page switch, in the create transaction", async () => {
    const res = await resources();
    const draft = await savedDraft(res, evergreenOn("recurring_daily", "30", ["20:00", "10:00"]));
    await expect(upsertLiveAction(draft.data)).rejects.toThrow(/redirect:\/lives\/[^/]+\/preview/u);
    const live = await prisma.live.findFirstOrThrow({ where: { vendorId: runtime.vendorId } });
    const rows = await prisma.auditLog.findMany({ where: { vendorId: runtime.vendorId, action: "evergreen_webinar_settings_updated" } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorId: "synthetic-user", actorLabel: "owner", targetType: "Live", targetId: live.id });
    expect(rows[0].after).toMatchObject({
      isEvergreen: true, scheduleMode: "recurring_daily", intervalMinutes: 30, dailyTimes: ["10:00", "20:00"],
      sessionStartAt: null, previewEnabled: false, previewRate: 1, sourceVideoId: res.video.id,
    });
  });

  it("writes no evergreen audit row when the switch is off or the create is refused", async () => {
    const res = await resources();
    await expectRefused(await savedDraft(res, evergreenOn(), { streamMode: "live" }), "evergreen_vod_required");
    await expect(upsertLiveAction((await savedDraft(res)).data)).rejects.toThrow(/redirect:\/lives\/[^/]+\/preview/u);
    expect(await prisma.auditLog.count({ where: { vendorId: runtime.vendorId, action: "evergreen_webinar_settings_updated" } })).toBe(0);
  });

  it("creates an ordinary live when the switch is off", async () => {
    const res = await resources();
    const draft = await savedDraft(res);
    await expect(upsertLiveAction(draft.data)).rejects.toThrow(/redirect:\/lives\/[^/]+\/preview/u);
    expect(await prisma.live.findFirstOrThrow({ where: { vendorId: runtime.vendorId }, select: { isEvergreen: true, evergreenScheduleMode: true, evergreenDailyTimes: true } }))
      .toEqual({ isEvergreen: false, evergreenScheduleMode: "just_in_time", evergreenDailyTimes: [] });
  });
});

describe("the create action refuses illegal 常青自動場 combinations", () => {
  it("refuses a real-time broadcast", async () => {
    const res = await resources();
    await expectRefused(await savedDraft(res, evergreenOn(), { streamMode: "live" }), "evergreen_vod_required");
  });

  it("refuses a Live without a source video", async () => {
    const res = await resources();
    await expectRefused(await savedDraft(res, evergreenOn(), { videoId: "", status: "draft" }), "evergreen_video_required");
  });

  it("refuses a source video whose length is unknown or beyond 24 hours", async () => {
    await expectRefused(await savedDraft(await resources(runtime.vendorId, 0), evergreenOn()), "evergreen_duration_required");
    await expectRefused(await savedDraft(await resources(runtime.vendorId, 90_000), evergreenOn()), "evergreen_duration_required");
  });

  it("refuses 指定場次", async () => {
    const res = await resources();
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() + 5 * 24 * 60 * 60_000));
    const sessions = JSON.stringify([{ startAt: `${day}T20:00`, capacity: "", status: "open" }]);
    await expectRefused(await savedDraft(res, evergreenOn(), {
      sessionMode: "fixed_sessions", fixedSessions: sessions, sessionRegistrationCutoffMinutes: "0", sessionReplayWindowHours: "", scheduledAt: `${day}T20:00`,
    }), "evergreen_fixed_sessions");
  });

  it("refuses 每日固定場次 without a time", async () => {
    const res = await resources();
    await expectRefused(await savedDraft(res, evergreenOn("recurring_daily", "15", [])), "invalid_evergreen_settings");
  });

  it("does not let the studio turn it on for an existing Live", async () => {
    const res = await resources();
    const plain = await savedDraft(res, [], { status: "draft" });
    await expect(upsertLiveAction(plain.data)).rejects.toThrow(/redirect:\/lives\/[^/]+\/preview/u);
    const live = await prisma.live.findFirstOrThrow({ where: { vendorId: runtime.vendorId } });

    const edit = await savedDraft(res, evergreenOn(), { status: "draft" });
    await prisma.liveStudioDraft.update({ where: { id: edit.id }, data: { liveId: live.id } });
    edit.data.set("id", live.id);
    await expect(upsertLiveAction(edit.data)).rejects.toThrow(`redirect:/lives/${live.id}/edit?error=invalid_draft`);
    expect(await prisma.live.findUniqueOrThrow({ where: { id: live.id }, select: { isEvergreen: true } })).toEqual({ isEvergreen: false });
  });
});

describe("tenant boundary", () => {
  it("refuses another vendor's video and writes nothing", async () => {
    const foreignVendorId = await createVendor();
    const own = await resources();
    const foreign = await resources(foreignVendorId);
    const draft = await savedDraft(own, evergreenOn(), { videoId: foreign.video.id });
    await expect(upsertLiveAction(draft.data)).rejects.toThrow(`redirect:/lives/new?error=invalid_reference&draft=${draft.id}`);
    expect(await prisma.live.count({ where: { vendorId: { in: [runtime.vendorId, foreignVendorId] } } })).toBe(0);
    expect((await prisma.liveStudioDraft.findUniqueOrThrow({ where: { id: draft.id } })).consumedAt).toBeNull();
  });

  it("does not let the settings action reach another vendor's live", async () => {
    const foreignVendorId = await createVendor();
    const foreign = await resources(foreignVendorId);
    const foreignLive = await prisma.live.create({ data: {
      vendorId: foreignVendorId, title: "Foreign", slug: randomUUID(), scheduledAt: new Date("2026-12-30T12:00:00Z"), status: "scheduled",
      videoId: foreign.video.id, streamMode: "vod",
    } });
    const settings = new FormData();
    for (const [key, value] of Object.entries({
      liveId: foreignLive.id, isEvergreen: "on", evergreenScheduleMode: "just_in_time", evergreenIntervalMinutes: "15", evergreenPreviewRate: "1",
    })) settings.set(key, value);

    // runtime.vendorId is the signed-in vendor; the live belongs to another one.
    await expect(updateEvergreenWebinarSettingsAction(settings)).rejects.toThrow("redirect:/lives?error=live_not_found");
    expect(await prisma.live.findUniqueOrThrow({ where: { id: foreignLive.id }, select: { isEvergreen: true } })).toEqual({ isEvergreen: false });
  });
});
