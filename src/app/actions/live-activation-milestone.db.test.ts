import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({ vendorId: "" }));
const db = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@/lib/db", () => ({ getDb: () => db.client }));
vi.mock("@/lib/auth", () => ({
  requireVendorManager: async () => ({ id: runtime.vendorId, timezone: "Asia/Taipei" }),
  // The live save resolves its audit actor (the signed-in manager) before its transaction.
  requireVendorManagerContext: async () => ({ auth: { user: { id: "synthetic-user" }, member: { role: "owner" } }, vendor: { id: runtime.vendorId, timezone: "Asia/Taipei" } }),
}));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: async () => undefined }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));
vi.mock("@/lib/line-live-started", () => ({ dispatchLiveStartedLineNotificationsSafely: vi.fn() }));
vi.mock("@/lib/email-delivery-immediate", () => ({ scheduleImmediateEmailDispatch: vi.fn() }));

import { upsertLiveAction } from "@/app/actions";
import { liveStudioDraftFromFormData } from "@/lib/live-studio-draft-client";
import { LIVE_STUDIO_LAST_STEP_INDEX } from "@/lib/live-studio-steps";

/**
 * A7-08 wiring of the live save: the real upsertLiveAction and commitLiveDraft
 * transaction record the vendor's first publish only when a save moves a live
 * into a public status, never on a draft save and never when editing a live
 * that was already public. Only the request and session boundaries are
 * synthetic.
 */
const prisma = new PrismaClient();
const vendors: string[] = [];

beforeEach(async () => {
  vi.stubEnv("CSRF_SECRET", "live-activation-milestone-db-secret-longer-than-thirty-two-bytes");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://live-activation-milestone.example.test");
  db.client = prisma;
  const id = randomUUID();
  const vendor = await prisma.vendor.create({ data: { name: "Synthetic A7-08 live", slug: `a708-live-${id}`, email: `a708-live-${id}@example.test`, timezone: "Asia/Taipei" } });
  vendors.push(vendor.id);
  runtime.vendorId = vendor.id;
});
afterEach(async () => {
  await prisma.vendor.deleteMany({ where: { id: { in: vendors.splice(0) } } });
  vi.unstubAllEnvs();
});
afterAll(async () => prisma.$disconnect());

async function resources() {
  const vendorId = runtime.vendorId;
  const video = await prisma.video.create({ data: { vendorId, title: "合成錄影", sourceType: "url", status: "ready", videoUrl: "https://video.example.test/a708.m3u8", durationSec: 3_600 } });
  const form = await prisma.registrationForm.create({ data: {
    vendorId, name: "合成報名表", slug: randomUUID(), headline: "報名",
    fields: [{ key: "name", label: "Name", type: "text", required: true }, { key: "email", label: "Email", type: "email", required: true }],
  } });
  const template = await prisma.messageTemplate.create({ data: {
    vendorId, name: "Confirmed", channel: "email", trigger: "registration_confirmed", subject: "{{live_title}} 報名成功", body: "{{name}} {{unsubscribe_url}}", isActive: true,
  } });
  return { video, form, template };
}

const local = (offsetDays: number, time: string) => {
  const date = new Date(Date.now() + offsetDays * 24 * 60 * 60_000);
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
  return `${day}T${time}`;
};

async function save(input: { liveId?: string; slug: string; status: string; res: Awaited<ReturnType<typeof resources>> }) {
  const data = new FormData();
  const startAt = local(2, "14:00");
  for (const [key, value] of Object.entries({
    title: "合成 Webinar", slug: input.slug, scheduledAt: startAt, streamMode: "vod",
    replayEnabled: "on", affiliateMode: "disabled", maxConcurrentViewers: "500", stopWhenCreditsBelow: "300",
    usageAttributionMode: "PROMOTER", quotaPayerScope: "VENDOR", splitOwnerBps: "3000", splitPromoterBps: "7000", studioPreset: "CONTENT",
    videoId: input.res.video.id, formId: input.res.form.id, messageTemplateId: input.res.template.id,
    sessionMode: "fixed_sessions", fixedSessions: JSON.stringify([{ startAt, capacity: "", status: "open" }]), sessionRegistrationCutoffMinutes: "0", sessionReplayWindowHours: "",
    status: input.status,
  })) data.set(key, value);
  if (input.liveId) data.set("id", input.liveId);
  const draft = await prisma.liveStudioDraft.create({ data: {
    vendorId: runtime.vendorId, liveId: input.liveId ?? null, updatedByMemberId: "synthetic-member",
    payload: liveStudioDraftFromFormData(data, LIVE_STUDIO_LAST_STEP_INDEX), expiresAt: new Date(Date.now() + 60_000),
  } });
  data.set("liveDraftId", draft.id);
  data.set("liveDraftRevision", String(draft.revision));
  // Every successful save ends in a redirect.
  await expect(upsertLiveAction(data)).rejects.toThrow(/^redirect:\/lives\//u);
  return prisma.live.findFirstOrThrow({ where: { vendorId: runtime.vendorId, slug: input.slug }, select: { id: true, status: true } });
}

const firstPublishedAt = async () => (await prisma.vendor.findUniqueOrThrow({ where: { id: runtime.vendorId }, select: { firstPublishedAt: true } })).firstPublishedAt;

describe("live save records the first publish (PostgreSQL, upsertLiveAction)", () => {
  it("writes nothing for a draft save and records the save that schedules the live", async () => {
    const res = await resources();
    const slug = `a708-${randomUUID()}`;
    const live = await save({ slug, status: "draft", res });
    expect(live.status).toBe("draft");
    expect(await firstPublishedAt()).toBeNull();

    const before = Date.now();
    await expect(save({ liveId: live.id, slug, status: "scheduled", res })).resolves.toMatchObject({ status: "scheduled" });
    const recorded = await firstPublishedAt();
    expect(recorded).toBeInstanceOf(Date);
    expect(recorded!.getTime()).toBeGreaterThanOrEqual(before - 1_000);
  });

  it("does not record an edit of a live that was already public", async () => {
    const res = await resources();
    const slug = `a708-${randomUUID()}`;
    const live = await save({ slug, status: "scheduled", res });
    expect(await firstPublishedAt()).toBeInstanceOf(Date);
    // As if the live was public before the column existed.
    await prisma.vendor.update({ where: { id: runtime.vendorId }, data: { firstPublishedAt: null } });

    await save({ liveId: live.id, slug, status: "scheduled", res });
    expect(await firstPublishedAt()).toBeNull();
  });

  it("keeps the first value when a second live is scheduled later", async () => {
    const res = await resources();
    await save({ slug: `a708-${randomUUID()}`, status: "scheduled", res });
    const first = await firstPublishedAt();
    expect(first).toBeInstanceOf(Date);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await save({ slug: `a708-${randomUUID()}`, status: "scheduled", res });
    expect(await firstPublishedAt()).toEqual(first);
  });
});
