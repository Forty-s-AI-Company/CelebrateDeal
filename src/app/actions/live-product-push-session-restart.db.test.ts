import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({ vendorId: "" }));
const db = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@/lib/db", () => ({ getDb: () => db.client }));
vi.mock("@/lib/auth", () => ({
  requireVendorManager: async () => ({ id: runtime.vendorId, timezone: "Asia/Taipei" }),
  requireVendorManagerContext: async () => ({ auth: { user: { id: "synthetic-editor" }, member: { role: "admin" } }, vendor: { id: runtime.vendorId, timezone: "Asia/Taipei" } }),
}));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: async () => undefined }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));
vi.mock("@/lib/line-live-started", () => ({ dispatchLiveStartedLineNotificationsSafely: vi.fn() }));
vi.mock("@/lib/email-delivery-immediate", () => ({ scheduleImmediateEmailDispatch: vi.fn() }));

import { upsertLiveAction } from "@/app/actions";
import { commandLiveProductPush } from "@/lib/live-product-push";
import { liveStudioDraftFromFormData } from "@/lib/live-studio-draft-client";
import { LIVE_STUDIO_LAST_STEP_INDEX } from "@/lib/live-studio-steps";

/**
 * Recheck MINOR-4: the real upsertLiveAction / commitLiveDraft transaction
 * drops a host product push when a save starts a new session of the Live
 * (an ended Live rescheduled) or leaves it unable to push (ended), audited as
 * a retract with the signed-in manager resolved before the transaction. A save
 * that keeps the session running keeps the push on the same product. Only the
 * request and session boundaries are synthetic.
 */
const prisma = new PrismaClient();
const vendors: string[] = [];

beforeEach(async () => {
  db.client = prisma;
  const id = randomUUID();
  const vendor = await prisma.vendor.create({ data: { name: "Synthetic push restart", slug: `push-restart-${id}`, email: `push-restart-${id}@example.test`, timezone: "Asia/Taipei" } });
  vendors.push(vendor.id);
  runtime.vendorId = vendor.id;
});
afterEach(async () => {
  const ids = vendors.splice(0);
  await prisma.auditLog.deleteMany({ where: { vendorId: { in: ids } } });
  await prisma.vendor.deleteMany({ where: { id: { in: ids } } });
});
afterAll(async () => prisma.$disconnect());

async function resources() {
  const vendorId = runtime.vendorId;
  const video = await prisma.video.create({ data: { vendorId, title: "合成錄影", sourceType: "url", status: "ready", videoUrl: "https://video.example.test/push.m3u8", durationSec: 3_600 } });
  const form = await prisma.registrationForm.create({ data: {
    vendorId, name: "合成報名表", slug: randomUUID(), headline: "報名",
    fields: [{ key: "name", label: "Name", type: "text", required: true }, { key: "email", label: "Email", type: "email", required: true }],
  } });
  const template = await prisma.messageTemplate.create({ data: {
    vendorId, name: "Confirmed", channel: "email", trigger: "registration_confirmed", subject: "{{live_title}} 報名成功", body: "{{name}} {{unsubscribe_url}}", isActive: true,
  } });
  const product = await prisma.product.create({ data: {
    vendorId, name: "本場限定商品", slug: randomUUID(), priceCents: 129_000, inventory: 20,
    isActive: true, fulfillmentTypeConfirmed: true, fulfillmentType: "physical", commerceDomain: "merchant",
  } });
  return { video, form, template, product };
}

const local = (offsetDays: number, time: string) => {
  const date = new Date(Date.now() + offsetDays * 24 * 60 * 60_000);
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
  return `${day}T${time}`;
};

async function save(input: { liveId?: string; slug: string; status: string; res: Awaited<ReturnType<typeof resources>> }) {
  const data = new FormData();
  for (const [key, value] of Object.entries({
    title: "合成直播", slug: input.slug, scheduledAt: local(2, "14:00"), streamMode: "vod",
    replayEnabled: "on", affiliateMode: "disabled", maxConcurrentViewers: "500", stopWhenCreditsBelow: "300",
    usageAttributionMode: "PROMOTER", quotaPayerScope: "VENDOR", splitOwnerBps: "3000", splitPromoterBps: "7000", studioPreset: "COMMERCE",
    videoId: input.res.video.id, formId: input.res.form.id, messageTemplateId: input.res.template.id, status: input.status,
  })) data.set(key, value);
  data.append("productIds", input.res.product.id);
  if (input.liveId) data.set("id", input.liveId);
  // One studio draft per Live: the previous save's (consumed) draft makes way for this one.
  if (input.liveId) await prisma.liveStudioDraft.deleteMany({ where: { vendorId: runtime.vendorId, liveId: input.liveId } });
  const draft = await prisma.liveStudioDraft.create({ data: {
    vendorId: runtime.vendorId, liveId: input.liveId ?? null, updatedByMemberId: "synthetic-member",
    payload: liveStudioDraftFromFormData(data, LIVE_STUDIO_LAST_STEP_INDEX), expiresAt: new Date(Date.now() + 60_000),
  } });
  data.set("liveDraftId", draft.id);
  data.set("liveDraftRevision", String(draft.revision));
  // Every successful save ends in a redirect.
  await expect(upsertLiveAction(data)).rejects.toThrow(/^redirect:\/lives\//u);
  return prisma.live.findFirstOrThrow({ where: { vendorId: runtime.vendorId, slug: input.slug }, select: { id: true, status: true, pushedLiveProductId: true, productPushedAt: true } });
}

async function pushOnlyProduct(liveId: string) {
  const vendor = await prisma.vendor.findUniqueOrThrow({ where: { id: runtime.vendorId } });
  const liveProduct = await prisma.liveProduct.findFirstOrThrow({ where: { vendorId: vendor.id, liveId } });
  await commandLiveProductPush(prisma, { vendor, actor: { userId: "synthetic-host", role: "owner" }, command: { action: "push", liveId, liveProductId: liveProduct.id } });
  return liveProduct;
}

async function retractAudits() {
  return prisma.auditLog.findMany({
    where: { vendorId: runtime.vendorId, action: "live_product_push_retracted" },
    select: { actorId: true, actorLabel: true, targetId: true, before: true, after: true },
  });
}

describe("a live save drops last session's pushed product (PostgreSQL, upsertLiveAction)", () => {
  it("keeps the push while the session runs, then clears it with an audit row when an ended live is rescheduled", async () => {
    const res = await resources();
    const slug = `push-restart-${randomUUID()}`;
    const created = await save({ slug, status: "scheduled", res });
    expect((await save({ liveId: created.id, slug, status: "live", res })).status).toBe("live");
    const pushed = await pushOnlyProduct(created.id);

    // Editing the running session keeps the card on the same product (new LiveProduct row).
    const edited = await save({ liveId: created.id, slug, status: "live", res });
    const rebound = await prisma.liveProduct.findFirstOrThrow({ where: { vendorId: runtime.vendorId, liveId: created.id, productId: res.product.id } });
    expect(rebound.id).not.toBe(pushed.id);
    expect(edited.pushedLiveProductId).toBe(rebound.id);
    expect(await retractAudits()).toEqual([]);

    // The live ends outside the studio (runtime end): the push is only hidden, still stored.
    await prisma.live.update({ where: { id: created.id }, data: { status: "ended", endedAt: new Date() } });
    expect((await prisma.live.findUniqueOrThrow({ where: { id: created.id }, select: { pushedLiveProductId: true } })).pushedLiveProductId).toBe(rebound.id);

    // Next week's session: rescheduling the ended live must not bring last week's card back.
    const restarted = await save({ liveId: created.id, slug, status: "scheduled", res });
    expect(restarted).toMatchObject({ status: "scheduled", pushedLiveProductId: null, productPushedAt: null });
    expect(await retractAudits()).toEqual([{
      actorId: "synthetic-editor", actorLabel: "admin", targetId: created.id,
      before: { pushedLiveProductId: rebound.id, productId: res.product.id },
      after: { pushedLiveProductId: null, reason: "live_session_restarted" },
    }]);
  });

  it("clears the push when the save itself ends the live", async () => {
    const res = await resources();
    const slug = `push-restart-${randomUUID()}`;
    const created = await save({ slug, status: "scheduled", res });
    await save({ liveId: created.id, slug, status: "live", res });
    await pushOnlyProduct(created.id);

    const ended = await save({ liveId: created.id, slug, status: "ended", res });
    expect(ended).toMatchObject({ status: "ended", pushedLiveProductId: null, productPushedAt: null });
    expect(await retractAudits()).toEqual([expect.objectContaining({
      actorId: "synthetic-editor", targetId: created.id,
      after: { pushedLiveProductId: null, reason: "live_push_unavailable_ended" },
    })]);
  });
});
