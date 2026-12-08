import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({ vendorId: "", userId: "", database: null as unknown, allowed: true, csrfOk: true }));
vi.mock("@/lib/db", () => ({ getDb: () => runtime.database }));
vi.mock("@/lib/auth", () => {
  const gate = () => {
    if (!runtime.allowed) throw new Error("NEXT_REDIRECT");
  };
  return {
    requireVendorManager: async () => {
      gate();
      return { id: runtime.vendorId };
    },
    requireVendorManagerContext: async () => {
      gate();
      return { auth: { user: { id: runtime.userId }, member: { role: "admin" } }, vendor: { id: runtime.vendorId } };
    },
  };
});
vi.mock("@/lib/csrf", () => ({
  assertServerActionSecurity: async () => {
    if (!runtime.csrfOk) throw new Error("CSRF");
  },
}));

import { createFormSubmissionChatSessionToken } from "@/lib/form-submission-chat-session";
import { encodeLiveUpdatesCursor, invalidateLiveHiddenMessageCache, listViewerChatMessages, listViewerChatUpdates, LIVE_UPDATES_HIDDEN_LOOKBACK_MS, LIVE_UPDATES_HIDDEN_MAX } from "@/lib/live-chat";
import { loadLiveChatModeration } from "@/lib/live-chat-moderation";
import { hashLiveViewerToken } from "@/lib/live-quota-admission";
import { setLiveChatMessageHiddenAction } from "./live-chat-moderation-actions";

// Real PostgreSQL; only the session, role gate and CSRF boundary are synthetic.
const db = new PrismaClient();
const vendors: string[] = [];
const idle = { status: "idle" as const, message: "" };
const admissionToken = "B".repeat(43);

function input(values: Record<string, string>) {
  const data = new FormData();
  data.set("_csrf", "synthetic");
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}

async function seedVendor() {
  const id = randomUUID();
  const vendor = await db.vendor.create({ data: { name: "Synthetic chat moderation", slug: `chat-mod-${id}`, email: `${id}@example.test` } });
  vendors.push(vendor.id);
  const form = await db.registrationForm.create({ data: { vendorId: vendor.id, name: "form", slug: `form-${id}`, headline: "h", fields: [] } });
  const live = await db.live.create({ data: { vendorId: vendor.id, formId: form.id, title: "live", slug: `live-${id}`, scheduledAt: new Date("2026-12-01T00:00:00Z") } });
  const otherLive = await db.live.create({ data: { vendorId: vendor.id, formId: form.id, title: "live 2", slug: `live2-${id}`, scheduledAt: new Date("2026-12-02T00:00:00Z") } });
  const submission = await db.formSubmission.create({ data: { formId: form.id, liveId: live.id, name: "Viewer", email: `v-${id}@example.test`, verificationStatus: "VERIFIED" } });
  const message = (liveId: string, body: string, extra: Record<string, unknown> = {}) => db.liveChatMessage.create({
    data: { vendorId: vendor.id, liveId, formSubmissionId: liveId === live.id ? submission.id : null, authorName: "Viewer", body, ...extra },
  });
  return { vendor, form, live, otherLive, submission, message };
}

beforeEach(async () => {
  runtime.database = db;
  runtime.allowed = true;
  runtime.csrfOk = true;
  invalidateLiveHiddenMessageCache();
});
afterEach(async () => {
  await db.vendor.deleteMany({ where: { id: { in: vendors.splice(0) } } });
});
afterAll(async () => db.$disconnect());

async function publicView(seed: Awaited<ReturnType<typeof seedVendor>>, since?: string, hiddenSince?: number) {
  const now = new Date();
  await db.liveViewerSession.upsert({
    where: { tokenHash: hashLiveViewerToken(admissionToken) },
    update: { lastSeenAt: now, expiresAt: new Date(now.getTime() + 90_000) },
    create: { vendorId: seed.vendor.id, liveId: seed.live.id, tokenHash: hashLiveViewerToken(admissionToken), lastSeenAt: now, expiresAt: new Date(now.getTime() + 90_000) },
  });
  const chatSessionToken = createFormSubmissionChatSessionToken({ submissionId: seed.submission.id, now: new Date(now.getTime() - 1_000) });
  const list = await listViewerChatMessages(db, { vendorId: seed.vendor.id, liveId: seed.live.id, chatSessionToken, admissionToken, now });
  const updates = await listViewerChatUpdates(db, {
    vendorId: seed.vendor.id, liveId: seed.live.id, since, hiddenSince, admission: { admissionToken }, chatSessionToken, now,
  });
  return { list, updates };
}

describe("live chat moderation on PostgreSQL", () => {
  it("hides a message from the public reads and restores it on unhide, with audit rows", async () => {
    runtime.userId = randomUUID();
    const seed = await seedVendor();
    runtime.vendorId = seed.vendor.id;
    const keep = await seed.message(seed.live.id, "留著");
    const target = await seed.message(seed.live.id, "要隱藏");

    const hidden = await setLiveChatMessageHiddenAction(idle, input({ messageId: target.id, liveId: seed.live.id, hidden: "true" }));
    expect(hidden).toMatchObject({ status: "success", messageId: target.id, hidden: true });
    expect((await db.liveChatMessage.findUniqueOrThrow({ where: { id: target.id } })).status).toBe("hidden");

    const afterHide = await publicView(seed);
    expect(afterHide.list.messages.map((message) => message.id)).toEqual([keep.id]);
    expect(afterHide.updates.messages.map((message) => message.id)).toEqual([keep.id]);

    const cursor = encodeLiveUpdatesCursor({ liveId: seed.live.id, createdAt: keep.createdAt, id: keep.id });
    const sincePoll = await publicView(seed, cursor);
    expect(sincePoll.updates.hiddenIds).toEqual([target.id]);
    // A snapshot reports it too: a resync poll still has the row on screen.
    expect(afterHide.updates.hiddenIds).toEqual([target.id]);

    const restored = await setLiveChatMessageHiddenAction(idle, input({ messageId: target.id, liveId: seed.live.id, hidden: "false" }));
    expect(restored).toMatchObject({ status: "success", hidden: false });
    const afterRestore = await publicView(seed);
    expect(afterRestore.list.messages.map((message) => message.id).sort()).toEqual([keep.id, target.id].sort());
    expect((await publicView(seed, cursor)).updates.hiddenIds).toEqual([]);

    const audits = await db.auditLog.findMany({ where: { vendorId: seed.vendor.id, targetType: "LiveChatMessage" }, orderBy: { createdAt: "asc" } });
    expect(audits.map((row) => [row.action, row.targetId, row.actorId])).toEqual([
      ["live_chat_message_hidden", target.id, runtime.userId],
      ["live_chat_message_unhidden", target.id, runtime.userId],
    ]);
  });

  it("cannot hide another vendor's message, whatever live the input claims", async () => {
    runtime.userId = randomUUID();
    const mine = await seedVendor();
    const theirs = await seedVendor();
    runtime.vendorId = mine.vendor.id;
    const foreign = await theirs.message(theirs.live.id, "他家留言");

    const sameLiveId = await setLiveChatMessageHiddenAction(idle, input({ messageId: foreign.id, liveId: theirs.live.id, hidden: "true" }));
    const crossLiveId = await setLiveChatMessageHiddenAction(idle, input({ messageId: foreign.id, liveId: mine.live.id, hidden: "true" }));

    expect(sameLiveId).toEqual({ status: "error", message: "找不到這則留言。" });
    expect(crossLiveId).toEqual({ status: "error", message: "找不到這則留言。" });
    expect((await db.liveChatMessage.findUniqueOrThrow({ where: { id: foreign.id } })).status).toBe("visible");
    expect(await db.auditLog.count({ where: { targetType: "LiveChatMessage", targetId: foreign.id } })).toBe(0);
  });

  it("does not hide a message through a different live of the same vendor", async () => {
    runtime.userId = randomUUID();
    const seed = await seedVendor();
    runtime.vendorId = seed.vendor.id;
    const row = await seed.message(seed.live.id, "第一場");

    const result = await setLiveChatMessageHiddenAction(idle, input({ messageId: row.id, liveId: seed.otherLive.id, hidden: "true" }));

    expect(result.status).toBe("error");
    expect((await db.liveChatMessage.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("visible");
  });

  it("only moderates real viewer rows: scripted and simulated rows are not found", async () => {
    runtime.userId = randomUUID();
    const seed = await seedVendor();
    runtime.vendorId = seed.vendor.id;
    const role = await db.interactionRole.create({ data: { vendorId: seed.vendor.id, name: "助教" } });
    const scripted = await seed.message(seed.live.id, "腳本留言", { source: "scheduled", roleId: role.id, formSubmissionId: null });
    const simulated = await seed.message(seed.live.id, "模擬", { isSimulated: true });

    for (const row of [scripted, simulated]) {
      const result = await setLiveChatMessageHiddenAction(idle, input({ messageId: row.id, liveId: seed.live.id, hidden: "true" }));
      expect(result).toEqual({ status: "error", message: "找不到這則留言。" });
      expect((await db.liveChatMessage.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("visible");
    }
    expect(await db.auditLog.count({ where: { vendorId: seed.vendor.id, targetType: "LiveChatMessage" } })).toBe(0);
  });

  it("repeating a hide succeeds without a second audit row or a status change", async () => {
    runtime.userId = randomUUID();
    const seed = await seedVendor();
    runtime.vendorId = seed.vendor.id;
    const row = await seed.message(seed.live.id, "留言");
    const hide = () => setLiveChatMessageHiddenAction(idle, input({ messageId: row.id, liveId: seed.live.id, hidden: "true" }));

    expect((await hide()).status).toBe("success");
    const again = await hide();
    expect(again).toMatchObject({ status: "success", hidden: true });
    expect(await db.auditLog.count({ where: { vendorId: seed.vendor.id, targetType: "LiveChatMessage", targetId: row.id } })).toBe(1);
    // Unhiding something already visible is a no-op too, and a foreign id still is not found.
    const visible = await seed.message(seed.live.id, "可見");
    expect((await setLiveChatMessageHiddenAction(idle, input({ messageId: visible.id, liveId: seed.live.id, hidden: "false" }))).status).toBe("success");
    expect(await db.auditLog.count({ where: { vendorId: seed.vendor.id, targetId: visible.id } })).toBe(0);
  });

  it("keeps retracting a hidden message that is hours old, with and without since, and never leaks other lives or vendors", async () => {
    runtime.userId = randomUUID();
    const seed = await seedVendor();
    const other = await seedVendor();
    runtime.vendorId = seed.vendor.id;
    const old = await seed.message(seed.live.id, "三小時前", { createdAt: new Date(Date.now() - 3 * 60 * 60_000) });
    const recent = await seed.message(seed.live.id, "剛剛");
    const otherSubmission = await db.formSubmission.create({ data: { formId: seed.form.id, liveId: seed.otherLive.id, name: "Other", email: `o-${randomUUID()}@example.test`, verificationStatus: "VERIFIED" } });
    const otherLiveRow = await db.liveChatMessage.create({ data: { vendorId: seed.vendor.id, liveId: seed.otherLive.id, formSubmissionId: otherSubmission.id, authorName: "x", body: "別場", status: "hidden", source: "viewer" } });
    const foreign = await other.message(other.live.id, "他家", { status: "hidden" });

    expect((await setLiveChatMessageHiddenAction(idle, input({ messageId: old.id, liveId: seed.live.id, hidden: "true" }))).status).toBe("success");

    const snapshot = await publicView(seed);
    expect(snapshot.updates.hiddenIds).toEqual([old.id]);
    expect(snapshot.list.messages.map((message) => message.id)).toEqual([recent.id]);
    const cursor = encodeLiveUpdatesCursor({ liveId: seed.live.id, createdAt: recent.createdAt, id: recent.id });
    expect((await publicView(seed, cursor)).updates.hiddenIds).toEqual([old.id]);
    expect([otherLiveRow.id, foreign.id].some((id) => snapshot.updates.hiddenIds.includes(id))).toBe(false);
  });

  it("sends only hides newer than the returned watermark once the poll echoes it, and every hide without it (A8-05)", async () => {
    runtime.userId = randomUUID();
    const seed = await seedVendor();
    runtime.vendorId = seed.vendor.id;
    const longHidden = await seed.message(seed.live.id, "早就隱藏");
    // Hidden well before the lookback window (updatedAt set explicitly, as an old hide).
    await db.liveChatMessage.update({ where: { id: longHidden.id }, data: { status: "hidden", updatedAt: new Date(Date.now() - LIVE_UPDATES_HIDDEN_LOOKBACK_MS - 60_000) } });
    const fresh = await seed.message(seed.live.id, "等一下隱藏");

    const full = await publicView(seed);
    expect(full.updates.hiddenIds).toEqual([longHidden.id]);
    const watermark = full.updates.hiddenSince;
    expect(Number.isSafeInteger(watermark)).toBe(true);

    // Echoing the watermark: the old hide is no longer resent.
    expect((await publicView(seed, undefined, watermark)).updates.hiddenIds).toEqual([]);

    expect((await setLiveChatMessageHiddenAction(idle, input({ messageId: fresh.id, liveId: seed.live.id, hidden: "true" }))).status).toBe("success");
    // The action's updateMany moves updatedAt, which stands for the hide time.
    expect((await db.liveChatMessage.findUniqueOrThrow({ where: { id: fresh.id } })).updatedAt.getTime()).toBeGreaterThanOrEqual(watermark);
    const incremental = await publicView(seed, undefined, watermark);
    expect(incremental.updates.hiddenIds).toEqual([fresh.id]);
    expect(incremental.updates.hiddenSince).toBeGreaterThanOrEqual(watermark);
    // A poll without the watermark (resync, new page) still gets both.
    expect((await publicView(seed)).updates.hiddenIds).toEqual([fresh.id, longHidden.id]);

    // Unhiding is unchanged: the row leaves the hidden list and is back in the reads.
    expect((await setLiveChatMessageHiddenAction(idle, input({ messageId: fresh.id, liveId: seed.live.id, hidden: "false" }))).status).toBe("success");
    const restored = await publicView(seed, undefined, watermark);
    expect(restored.updates.hiddenIds).toEqual([]);
    expect(restored.list.messages.map((message) => message.id)).toEqual([fresh.id]);
  });

  it("caps hiddenIds at the limit, most recently hidden first", async () => {
    runtime.userId = randomUUID();
    const seed = await seedVendor();
    runtime.vendorId = seed.vendor.id;
    const base = Date.now() - 60_000;
    await db.liveChatMessage.createMany({
      data: Array.from({ length: LIVE_UPDATES_HIDDEN_MAX + 2 }, (_, index) => ({
        id: `cap-${seed.live.id}-${String(index).padStart(4, "0")}`,
        vendorId: seed.vendor.id, liveId: seed.live.id, formSubmissionId: seed.submission.id, authorName: "v", body: `b${index}`,
        status: "hidden", createdAt: new Date(base + index), updatedAt: new Date(base + index),
      })),
    });

    const { updates } = await publicView(seed);

    expect(updates.hiddenIds).toHaveLength(LIVE_UPDATES_HIDDEN_MAX);
    expect(updates.hiddenIds[0]).toBe(`cap-${seed.live.id}-${String(LIVE_UPDATES_HIDDEN_MAX + 1).padStart(4, "0")}`);
    expect(updates.hiddenIds).not.toContain(`cap-${seed.live.id}-0000`);
  });

  it("rejects callers without the manager role and bad CSRF before touching data", async () => {
    runtime.userId = randomUUID();
    const seed = await seedVendor();
    runtime.vendorId = seed.vendor.id;
    const row = await seed.message(seed.live.id, "留言");

    runtime.allowed = false;
    await expect(setLiveChatMessageHiddenAction(idle, input({ messageId: row.id, liveId: seed.live.id, hidden: "true" }))).rejects.toThrow("NEXT_REDIRECT");
    runtime.allowed = true;
    runtime.csrfOk = false;
    await expect(setLiveChatMessageHiddenAction(idle, input({ messageId: row.id, liveId: seed.live.id, hidden: "true" }))).rejects.toThrow("CSRF");

    expect((await db.liveChatMessage.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("visible");
  });

  it("rejects malformed input", async () => {
    runtime.userId = randomUUID();
    const mine = await seedVendor();
    runtime.vendorId = mine.vendor.id;
    const row = await mine.message(mine.live.id, "我的");

    expect(await setLiveChatMessageHiddenAction(idle, input({ messageId: row.id, liveId: mine.live.id, hidden: "maybe" }))).toMatchObject({ status: "error" });
    expect(await setLiveChatMessageHiddenAction(idle, input({ messageId: "", liveId: mine.live.id, hidden: "true" }))).toMatchObject({ status: "error" });
  });
});

describe("live chat moderation snapshot on PostgreSQL", () => {
  const liveRuntime = (offsetMs: number) => ({ scheduledAt: new Date(Date.now() + offsetMs) });

  it("lists only this vendor's real viewer rows and is not found for another vendor's live", async () => {
    const mine = await seedVendor();
    const theirs = await seedVendor();
    await db.live.update({ where: { id: mine.live.id }, data: { status: "live", streamMode: "live", startedAt: new Date(Date.now() - 60_000), ...liveRuntime(-60_000) } });
    await db.live.update({ where: { id: theirs.live.id }, data: { status: "live", streamMode: "live", startedAt: new Date(Date.now() - 60_000), ...liveRuntime(-60_000) } });
    await mine.message(mine.live.id, "我的");
    await mine.message(mine.live.id, "模擬", { isSimulated: true });
    await theirs.message(theirs.live.id, "他家");

    const own = await loadLiveChatModeration(db, { vendorId: mine.vendor.id, liveId: mine.live.id });
    expect(own?.phase).toBe("open");
    expect(own?.messages.map((item) => item.body)).toEqual(["我的"]);
    expect(await loadLiveChatModeration(db, { vendorId: mine.vendor.id, liveId: theirs.live.id })).toBeNull();
  });

  it("is open for an evergreen or fixed-session Live that is published, even when its status is not live, and closed for a draft", async () => {
    const seed = await seedVendor();
    await seed.message(seed.live.id, "留言");
    await db.live.update({ where: { id: seed.live.id }, data: { isEvergreen: true, status: "scheduled" } });
    expect((await loadLiveChatModeration(db, { vendorId: seed.vendor.id, liveId: seed.live.id }))?.phase).toBe("open");
    await db.live.update({ where: { id: seed.live.id }, data: { status: "draft" } });
    expect(await loadLiveChatModeration(db, { vendorId: seed.vendor.id, liveId: seed.live.id })).toEqual({ phase: "draft", messages: [] });
  });
});
