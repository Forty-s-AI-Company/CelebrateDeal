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
import { listViewerChatMessages, listViewerChatUpdates, encodeLiveUpdatesCursor } from "@/lib/live-chat";
import { hashLiveViewerToken } from "@/lib/live-quota-admission";
import { listLiveChatModerationMessagesAction, setLiveChatMessageHiddenAction } from "./live-chat-moderation-actions";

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
  const vendor = await db.vendor.create({ data: { name: "Synthetic chat moderation", slug: `chat-mod-${id}`, email: `${id}@example.test`, passwordHash: "synthetic-only" } });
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
});
afterEach(async () => {
  await db.vendor.deleteMany({ where: { id: { in: vendors.splice(0) } } });
});
afterAll(async () => db.$disconnect());

async function publicView(seed: Awaited<ReturnType<typeof seedVendor>>, since?: string) {
  const now = new Date();
  await db.liveViewerSession.upsert({
    where: { tokenHash: hashLiveViewerToken(admissionToken) },
    update: { lastSeenAt: now, expiresAt: new Date(now.getTime() + 90_000) },
    create: { vendorId: seed.vendor.id, liveId: seed.live.id, tokenHash: hashLiveViewerToken(admissionToken), lastSeenAt: now, expiresAt: new Date(now.getTime() + 90_000) },
  });
  const chatSessionToken = createFormSubmissionChatSessionToken({ submissionId: seed.submission.id, now: new Date(now.getTime() - 1_000) });
  const list = await listViewerChatMessages(db, { vendorId: seed.vendor.id, liveId: seed.live.id, chatSessionToken, admissionToken, now });
  const updates = await listViewerChatUpdates(db, {
    vendorId: seed.vendor.id, liveId: seed.live.id, since, admission: { admissionToken }, chatSessionToken, now,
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
    // A first snapshot has nothing on screen to retract.
    expect(afterHide.updates.hiddenIds).toEqual([]);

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

  it("applies to a scripted role row as well", async () => {
    runtime.userId = randomUUID();
    const seed = await seedVendor();
    runtime.vendorId = seed.vendor.id;
    const role = await db.interactionRole.create({ data: { vendorId: seed.vendor.id, name: "助教" } });
    const scripted = await seed.message(seed.live.id, "腳本留言", { source: "scheduled", roleId: role.id, formSubmissionId: null });

    const hidden = await setLiveChatMessageHiddenAction(idle, input({ messageId: scripted.id, liveId: seed.live.id, hidden: "true" }));

    expect(hidden.status).toBe("success");
    expect((await db.liveChatMessage.findUniqueOrThrow({ where: { id: scripted.id } })).status).toBe("hidden");
  });

  it("rejects callers without the manager role and bad CSRF before touching data", async () => {
    runtime.userId = randomUUID();
    const seed = await seedVendor();
    runtime.vendorId = seed.vendor.id;
    const row = await seed.message(seed.live.id, "留言");

    runtime.allowed = false;
    await expect(setLiveChatMessageHiddenAction(idle, input({ messageId: row.id, liveId: seed.live.id, hidden: "true" }))).rejects.toThrow("NEXT_REDIRECT");
    await expect(listLiveChatModerationMessagesAction(seed.live.id)).rejects.toThrow("NEXT_REDIRECT");
    runtime.allowed = true;
    runtime.csrfOk = false;
    await expect(setLiveChatMessageHiddenAction(idle, input({ messageId: row.id, liveId: seed.live.id, hidden: "true" }))).rejects.toThrow("CSRF");

    expect((await db.liveChatMessage.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("visible");
  });

  it("rejects malformed input and lists only this vendor's real viewer rows", async () => {
    runtime.userId = randomUUID();
    const mine = await seedVendor();
    const theirs = await seedVendor();
    runtime.vendorId = mine.vendor.id;
    const row = await mine.message(mine.live.id, "我的");
    await mine.message(mine.live.id, "模擬", { isSimulated: true });
    await theirs.message(theirs.live.id, "他家");

    expect(await setLiveChatMessageHiddenAction(idle, input({ messageId: row.id, liveId: mine.live.id, hidden: "maybe" }))).toMatchObject({ status: "error" });
    expect(await setLiveChatMessageHiddenAction(idle, input({ messageId: "", liveId: mine.live.id, hidden: "true" }))).toMatchObject({ status: "error" });

    expect((await listLiveChatModerationMessagesAction(mine.live.id)).map((item) => item.body)).toEqual(["我的"]);
    expect(await listLiveChatModerationMessagesAction(theirs.live.id)).toEqual([]);
  });
});
