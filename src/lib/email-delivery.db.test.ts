import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// WO-B10: a synthetic provider; no e-mail ever leaves the test.
const provider = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email")>()),
  sendTransactionalEmail: provider.send,
}));

import { getDb } from "@/lib/db";
import { createEmailRecipientHash, revealEmailDeliveryPayload } from "@/lib/email-delivery-pii";
import { PERSONAL_WATCH_LINK_LABEL, verifyLiveWatchLinkToken } from "@/lib/live-watch-link-token";
import {
  dispatchEmailDelivery,
  ensureLiveReminderDelivery,
  ensureRegistrationConfirmationDelivery,
  processDueEmailDeliveries,
} from "@/lib/email-delivery";
import { EMAIL_DAILY_LIMIT_DEFERRED_CODE, loadEmailDailyUsage, taipeiDayWindow } from "@/lib/email-delivery-limits";
import {
  loadEmailDeliverySearchResult,
  requeueEmailDelivery,
} from "@/lib/email-delivery-operations";

const createdVendorIds: string[] = [];

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "g7-07-disposable-db-secret-longer-than-thirty-two-bytes");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://g7-07.example.test");
  provider.send.mockReset();
  provider.send.mockImplementation(async (input: { idempotencyKey?: string }) => ({ id: `synthetic-${input.idempotencyKey ?? "none"}` }));
});

afterEach(async () => {
  vi.useRealTimers();
  await getDb().vendor.deleteMany({ where: { id: { in: createdVendorIds.splice(0) } } });
  vi.unstubAllEnvs();
});

async function createVendor() {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const vendor = await getDb().vendor.create({
    data: {
      name: `G7-07 Email Vendor ${suffix}`,
      slug: `g7-07-email-${suffix}`,
      email: `g7-07-${suffix}@example.test`,
      passwordHash: "disposable-test-only",
    },
  });
  createdVendorIds.push(vendor.id);
  return vendor;
}

function deliveryInput(vendor: { id: string; name: string }, submissionId: string) {
  return {
    vendorId: vendor.id,
    vendorName: vendor.name,
    liveId: "disposable-live-1",
    liveSlug: "disposable-live-one",
    liveTitle: "Disposable live",
    formSubmissionId: submissionId,
    recipientName: "Disposable Lead",
    recipientEmail: "disposable-lead@example.test",
    liveScheduledAt: new Date("2026-08-10T04:00:00.000Z"),
    template: {
      id: "disposable-template-1",
      vendorId: vendor.id,
      channel: "email",
      trigger: "registration_confirmed",
      subject: "Registration confirmed",
      body: "Hello {{name}} {{unsubscribe_url}}",
      isActive: true,
    },
  };
}

describe("email delivery disposable database invariants", () => {
  it("persists one idempotent delivery and tenant-scoped suppression state", async () => {
    const vendor = await createVendor();

    const first = await ensureRegistrationConfirmationDelivery(deliveryInput(vendor, "submission-1"));
    const duplicate = await ensureRegistrationConfirmationDelivery(deliveryInput(vendor, "submission-1"));
    expect(first.status).toBe("queued");
    expect(duplicate.status).toBe("duplicate");
    expect(await getDb().emailDelivery.count({ where: { vendorId: vendor.id } })).toBe(1);

    const recipientHash = createEmailRecipientHash("disposable-lead@example.test", vendor.id);
    await getDb().emailSuppression.create({
      data: {
        vendorId: vendor.id,
        recipientHash,
        recipientMaskedEmail: "d***@example.test",
        reason: "recipient_request",
        source: "disposable_test",
      },
    });
    const suppressed = await ensureRegistrationConfirmationDelivery(deliveryInput(vendor, "submission-2"));
    expect(suppressed.status).toBe("suppressed");
    expect(await getDb().emailDelivery.count({
      where: { vendorId: vendor.id, status: "suppressed" },
    })).toBe(1);
  });

  it("persists schedule and template revisions while atomically superseding older unsent reminders", async () => {
    const vendor = await createVendor();
    const now = new Date("2026-08-10T00:00:00.000Z");
    const base = {
      ...deliveryInput(vendor, "submission-reminder-1"),
      reminderOffsetMinutes: 60,
      template: {
        ...deliveryInput(vendor, "submission-reminder-1").template,
        id: "disposable-reminder-template-1",
        trigger: "live_reminder",
        subject: "{{live_title}} starts at {{live_start_at}}",
      },
    };

    const first = await ensureLiveReminderDelivery(base, now);
    const duplicate = await ensureLiveReminderDelivery(base, now);
    const revised = await ensureLiveReminderDelivery({
      ...base,
      liveScheduledAt: new Date("2026-08-10T05:00:00.000Z"),
    }, now);
    const revisedTemplate = await ensureLiveReminderDelivery({
      ...base,
      liveScheduledAt: new Date("2026-08-10T05:00:00.000Z"),
      template: {
        ...base.template,
        body: "Updated reminder {{name}} {{unsubscribe_url}}",
      },
    }, now);

    expect(first).toMatchObject({ status: "scheduled", nextAttemptAt: new Date("2026-08-10T03:00:00.000Z") });
    expect(duplicate).toMatchObject({ status: "duplicate", deliveryStatus: "queued" });
    expect(revised).toMatchObject({ status: "scheduled", nextAttemptAt: new Date("2026-08-10T04:00:00.000Z") });
    expect(revisedTemplate).toMatchObject({ status: "scheduled", nextAttemptAt: new Date("2026-08-10T04:00:00.000Z") });
    const schedules = await getDb().emailDelivery.findMany({
      where: { vendorId: vendor.id, trigger: "live_reminder" },
      select: { status: true, nextAttemptAt: true, lastErrorCode: true },
    });
    expect(schedules).toHaveLength(3);
    expect(schedules).toEqual(expect.arrayContaining([
      { status: "superseded", nextAttemptAt: null, lastErrorCode: "schedule_superseded" },
      { status: "superseded", nextAttemptAt: null, lastErrorCode: "schedule_superseded" },
      { status: "queued", nextAttemptAt: new Date("2026-08-10T04:00:00.000Z"), lastErrorCode: null },
    ]));
  });

  it("gives every reminder recipient their own personal watch link and keeps {{live_url}} public (Q-17)", async () => {
    const vendor = await createVendor();
    const now = new Date("2026-08-10T00:00:00.000Z");
    const scheduledAt = new Date("2026-08-10T04:00:00.000Z");
    const reminder = (submissionId: string, recipientEmail: string) => ensureLiveReminderDelivery({
      ...deliveryInput(vendor, submissionId),
      recipientEmail,
      reminderOffsetMinutes: 60,
      template: {
        ...deliveryInput(vendor, submissionId).template,
        id: "disposable-reminder-template-personal",
        trigger: "live_reminder",
        body: "Hello {{name}}, share {{live_url}} with friends",
      },
    }, now);

    const links: URL[] = [];
    for (const [submissionId, email] of [["submission-personal-a", "lead-a@example.test"], ["submission-personal-b", "lead-b@example.test"]] as const) {
      const result = await reminder(submissionId, email);
      expect(result.status).toBe("scheduled");
      const row = await getDb().emailDelivery.findUniqueOrThrow({ where: { id: (result as { deliveryId: string }).deliveryId } });
      const { body } = revealEmailDeliveryPayload(row.payloadEncryptedEnvelope, { vendorId: vendor.id, deliveryId: row.id });
      expect(body).toContain("share https://g7-07.example.test/live/disposable-live-one with friends");
      const line = body.split("\n").find((text) => text.startsWith(PERSONAL_WATCH_LINK_LABEL));
      expect(line, body).toBeDefined();
      // Before the unsubscribe footer, and the e-mail address never appears in the link.
      expect(body.indexOf(line!)).toBeLessThan(body.lastIndexOf("/unsubscribe"));
      const url = new URL(line!.slice(PERSONAL_WATCH_LINK_LABEL.length + 1));
      expect(url.toString()).not.toContain(encodeURIComponent(email));
      expect(url.toString()).not.toContain(email);
      expect(verifyLiveWatchLinkToken(url.searchParams.get("token"), now)?.claim).toEqual({
        vendorId: vendor.id,
        liveId: "disposable-live-1",
        submissionId,
        expiresAt: new Date(scheduledAt.getTime() + 30 * 86_400_000),
      });
      links.push(url);
    }
    expect(links[0]!.toString()).not.toBe(links[1]!.toString());
  });

  it("searches exact recipient hashes and filters within the authenticated tenant", async () => {
    const vendor = await createVendor();
    const otherVendor = await createVendor();
    const recipientEmail = "merchant-search@example.test";
    const own = await ensureRegistrationConfirmationDelivery({
      ...deliveryInput(vendor, "submission-search-own"),
      recipientEmail,
    });
    await ensureRegistrationConfirmationDelivery({
      ...deliveryInput(otherVendor, "submission-search-foreign"),
      recipientEmail,
    });
    if (!("deliveryId" in own)) throw new Error("Expected a searchable delivery id.");
    await getDb().emailDelivery.update({
      where: { id: own.deliveryId },
      data: { status: "failed", lastErrorCode: "network" },
    });

    const exact = await loadEmailDeliverySearchResult(vendor.id, {
      query: recipientEmail.toUpperCase(),
      status: "ALL",
      trigger: "ALL",
      page: 1,
    });
    expect(exact).toMatchObject({ totalItems: 1, page: 1, totalPages: 1 });
    expect(exact.items).toEqual([
      expect.objectContaining({ id: own.deliveryId, status: "failed", canRetry: true }),
    ]);
    expect(JSON.stringify(exact)).not.toContain(recipientEmail);

    const filtered = await loadEmailDeliverySearchResult(vendor.id, {
      query: "",
      status: "failed",
      trigger: "registration_confirmed",
      page: 1,
    });
    expect(filtered.items).toHaveLength(1);
    expect(filtered.items[0]?.id).toBe(own.deliveryId);

    const foreign = await loadEmailDeliverySearchResult(vendor.id, {
      query: "other-vendor-only@example.test",
      status: "ALL",
      trigger: "ALL",
      page: 1,
    });
    expect(foreign.totalItems).toBe(0);
  });

  it("requeues only a tenant-owned failed delivery while preserving provider identity and audit history", async () => {
    const vendor = await createVendor();
    const otherVendor = await createVendor();
    const queued = await ensureRegistrationConfirmationDelivery(deliveryInput(vendor, "submission-manual-retry"));
    const deliveryId = "deliveryId" in queued ? queued.deliveryId : null;
    if (!deliveryId) throw new Error("Expected a queued delivery id.");
    await getDb().emailDelivery.update({
      where: { id: deliveryId },
      data: { status: "exhausted", attemptCount: 5, nextAttemptAt: null, lastErrorCode: "network" },
    });
    const before = await getDb().emailDelivery.findUniqueOrThrow({
      where: { id: deliveryId },
      select: { idempotencyKey: true, payloadEncryptedEnvelope: true },
    });
    const now = new Date("2026-08-10T02:00:00.000Z");

    await expect(requeueEmailDelivery({
      vendorId: otherVendor.id,
      deliveryId,
      actorId: "other-member",
      actorLabel: "owner",
      now,
    })).resolves.toEqual({ status: "missing" });
    await expect(requeueEmailDelivery({
      vendorId: vendor.id,
      deliveryId,
      actorId: "member-1",
      actorLabel: "owner",
      now,
    })).resolves.toEqual({ status: "requeued", previousStatus: "exhausted" });

    const after = await getDb().emailDelivery.findUniqueOrThrow({ where: { id: deliveryId } });
    expect(after).toMatchObject({
      status: "queued",
      attemptCount: 0,
      manualRetryCount: 1,
      lastManualRetryAt: now,
      nextAttemptAt: now,
      lastErrorCode: null,
      idempotencyKey: before.idempotencyKey,
      payloadEncryptedEnvelope: before.payloadEncryptedEnvelope,
    });
    expect(await getDb().auditLog.count({
      where: {
        vendorId: vendor.id,
        targetType: "EmailDelivery",
        targetId: deliveryId,
        action: "email_delivery_requeued",
      },
    })).toBe(1);
  });
});

// WO-B10: per-vendor daily limit and the claim/lease under concurrency.
async function queueConfirmations(vendor: { id: string; name: string }, prefix: string, count: number, dueAt?: Date) {
  const ids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const created = await ensureRegistrationConfirmationDelivery({
      ...deliveryInput(vendor, `${prefix}-${index}`),
      liveScheduledAt: new Date(Date.now() + 7 * 24 * 60 * 60_000),
    });
    if (created.status !== "queued") throw new Error(`Expected a queued delivery, got ${created.status}.`);
    ids.push(created.deliveryId);
  }
  if (dueAt) {
    // Earlier than anything another test file may have left due, in a fixed order.
    for (const [index, id] of ids.entries()) {
      await getDb().emailDelivery.update({ where: { id }, data: { nextAttemptAt: new Date(dueAt.getTime() + index * 1_000) } });
    }
  }
  return ids;
}

function sentFor(ids: readonly string[]) {
  const wanted = new Set(ids.map((id) => `registration-confirmed/${id}`));
  return provider.send.mock.calls
    .map(([input]) => (input as { idempotencyKey: string }).idempotencyKey)
    .filter((key) => wanted.has(key));
}

async function rowsOf(ids: readonly string[]) {
  const rows = await getDb().emailDelivery.findMany({
    where: { id: { in: [...ids] } },
    select: { id: true, status: true, attemptCount: true, nextAttemptAt: true, lastErrorCode: true },
  });
  return ids.map((id) => rows.find((row) => row.id === id)!);
}

function enforceDailyLimit(limit: number) {
  vi.stubEnv("EMAIL_DAILY_LIMIT_ENFORCED", "true");
  vi.stubEnv("EMAIL_DAILY_LIMIT_PER_VENDOR", String(limit));
}

describe("per-vendor daily e-mail limit (WO-B10)", () => {
  it("sends up to the limit, counts mail in flight, and defers the rest to the next Taiwan day without using an attempt", async () => {
    enforceDailyLimit(3);
    const vendor = await createVendor();
    const ids = await queueConfirmations(vendor, "limit-boundary", 5);

    expect(await dispatchEmailDelivery(ids[0]!)).toEqual({ status: "sent" });
    expect(await dispatchEmailDelivery(ids[1]!)).toEqual({ status: "sent" });
    // A third e-mail being sent right now takes the last slot.
    await getDb().emailDelivery.update({ where: { id: ids[2]! }, data: { status: "sending", claimedAt: new Date(), attemptCount: 1 } });

    const before = new Date();
    expect(await dispatchEmailDelivery(ids[3]!)).toEqual({ status: "deferred_daily_limit" });
    const resumeAt = taipeiDayWindow(before).end;
    const rows = await rowsOf(ids);
    expect(rows.map((row) => row.status)).toEqual(["sent", "sent", "sending", "queued", "queued"]);
    // The vendor's other due row moved with it; neither used an attempt.
    for (const row of rows.slice(3)) {
      expect(row).toMatchObject({ attemptCount: 0, nextAttemptAt: resumeAt, lastErrorCode: EMAIL_DAILY_LIMIT_DEFERRED_CODE });
    }
    expect(await dispatchEmailDelivery(ids[4]!)).toEqual({ status: "not_due" });
    expect(sentFor(ids)).toHaveLength(2);
    const audit = await getDb().auditLog.findMany({ where: { vendorId: vendor.id, action: "email_delivery_deferred_daily_limit" } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ targetId: ids[3], after: { deferred: 2, usedToday: 3, limit: 3, resumeAt: resumeAt.toISOString() } });

    // One below the limit sends: the in-flight e-mail finished as failed, not sent.
    await getDb().emailDelivery.update({ where: { id: ids[2]! }, data: { status: "exhausted", claimedAt: null } });
    await getDb().emailDelivery.update({ where: { id: ids[3]! }, data: { nextAttemptAt: new Date() } });
    expect(await dispatchEmailDelivery(ids[3]!)).toEqual({ status: "sent" });
    expect(await dispatchEmailDelivery(ids[4]!)).toEqual({ status: "not_due" });

    await expect(loadEmailDailyUsage(getDb(), vendor.id)).resolves.toEqual({ usedToday: 3, limit: 3, enforced: true, deferred: 1 });
    const search = await loadEmailDeliverySearchResult(vendor.id, { query: "", status: "ALL", trigger: "ALL", page: 1 });
    expect(search.dailyUsage).toEqual({ usedToday: 3, limit: 3, enforced: true, deferred: 1 });
  });

  it("never defers sign-in or verification mail, even over the limit", async () => {
    enforceDailyLimit(1);
    const vendor = await createVendor();
    const [first] = await queueConfirmations(vendor, "limit-exempt", 1);
    expect(await dispatchEmailDelivery(first!)).toEqual({ status: "sent" });
    const verification = await getDb().emailDelivery.create({
      data: {
        id: `email_b10_verification_${vendor.id}`,
        vendorId: vendor.id,
        sourceTemplateId: "system:form-submission-verification",
        trigger: "form_submission_verification",
        payloadEncryptedEnvelope: "not-a-real-envelope",
        recipientHash: "b10-recipient-hash",
        recipientMaskedEmail: "v***@example.test",
        idempotencyKey: `b10-verification/${vendor.id}`,
        nextAttemptAt: new Date(),
      },
    });
    const result = await dispatchEmailDelivery(verification.id);
    expect(result.status).not.toBe("deferred_daily_limit");
    const row = await getDb().emailDelivery.findUniqueOrThrow({ where: { id: verification.id } });
    expect(row.lastErrorCode).not.toBe(EMAIL_DAILY_LIMIT_DEFERRED_CODE);
    expect(row.attemptCount).toBe(1);
  });

  it("keeps one vendor's limit from delaying or touching another vendor's mail in the same round", async () => {
    enforceDailyLimit(2);
    const over = await createVendor();
    const other = await createVendor();
    const overIds = await queueConfirmations(over, "limit-over", 4, new Date("2000-01-01T00:00:00.000Z"));
    const otherIds = await queueConfirmations(other, "limit-other", 2, new Date("2000-01-01T00:00:10.000Z"));
    // Usage is counted per vendor: another vendor's mail sent today does not count here.
    const unrelated = await createVendor();
    const [unrelatedId] = await queueConfirmations(unrelated, "limit-unrelated", 1);
    expect(await dispatchEmailDelivery(unrelatedId!)).toEqual({ status: "sent" });

    const results = await processDueEmailDeliveries({ limit: 4 });
    const mine = results.filter((result) => [...overIds, ...otherIds].includes(result.deliveryId));
    expect(mine.map((result) => result.status)).toEqual(["sent", "sent", "deferred_daily_limit", "not_due", "sent", "sent"]);

    expect((await rowsOf(overIds)).map((row) => [row.status, row.lastErrorCode])).toEqual([
      ["sent", null],
      ["sent", null],
      ["queued", EMAIL_DAILY_LIMIT_DEFERRED_CODE],
      ["queued", EMAIL_DAILY_LIMIT_DEFERRED_CODE],
    ]);
    expect((await rowsOf(otherIds)).map((row) => [row.status, row.lastErrorCode])).toEqual([["sent", null], ["sent", null]]);
    expect(sentFor(overIds)).toHaveLength(2);
    expect(sentFor(otherIds)).toHaveLength(2);
    await expect(loadEmailDailyUsage(getDb(), over.id)).resolves.toMatchObject({ usedToday: 2, deferred: 2 });
    await expect(loadEmailDailyUsage(getDb(), other.id)).resolves.toMatchObject({ usedToday: 2, deferred: 0 });
  });

  it("sends the deferred mail on the next Taiwan day, under that day's limit", async () => {
    enforceDailyLimit(2);
    const vendor = await createVendor();
    const ids = await queueConfirmations(vendor, "limit-resume", 5);
    for (const id of ids) await dispatchEmailDelivery(id);
    expect((await rowsOf(ids)).map((row) => row.status)).toEqual(["sent", "sent", "queued", "queued", "queued"]);
    const resumeAt = taipeiDayWindow(new Date()).end;

    // Still today: nothing is due yet.
    for (const id of ids.slice(2)) expect(await dispatchEmailDelivery(id)).toEqual({ status: "not_due" });

    // The next Taiwan day. Rows are dispatched directly: other test files may
    // leave due rows that a whole-queue pass would reach first.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(resumeAt.getTime() + 60_000));
    const nextDay = [];
    for (const id of ids.slice(2)) nextDay.push((await dispatchEmailDelivery(id)).status);
    expect(nextDay).toEqual(["sent", "sent", "deferred_daily_limit"]);
    const resumed = (await rowsOf(ids)).slice(2);
    expect(resumed.filter((row) => row.status === "sent" && row.attemptCount === 1 && row.lastErrorCode === null)).toHaveLength(2);
    const stillDeferred = resumed.filter((row) => row.status === "queued");
    expect(stillDeferred).toHaveLength(1);
    expect(stillDeferred[0]).toMatchObject({
      id: ids[4],
      attemptCount: 0,
      lastErrorCode: EMAIL_DAILY_LIMIT_DEFERRED_CODE,
      nextAttemptAt: taipeiDayWindow(new Date()).end,
    });
    expect(new Set(sentFor(ids)).size).toBe(4);
    expect(sentFor(ids)).toHaveLength(4);
  });

  it("does not defer anything while enforcement is off; usage is only counted", async () => {
    vi.stubEnv("EMAIL_DAILY_LIMIT_PER_VENDOR", "2");
    const vendor = await createVendor();
    const ids = await queueConfirmations(vendor, "limit-off", 4, new Date("2000-01-01T00:00:00.000Z"));
    const results = (await processDueEmailDeliveries({ limit: 4 })).filter((result) => ids.includes(result.deliveryId));
    expect(results.map((result) => result.status)).toEqual(["sent", "sent", "sent", "sent"]);
    expect(sentFor(ids)).toHaveLength(4);
    await expect(loadEmailDailyUsage(getDb(), vendor.id)).resolves.toEqual({ usedToday: 4, limit: 2, enforced: false, deferred: 0 });
  });

  it("keeps the limit exact when sends of one vendor start at the same moment", async () => {
    enforceDailyLimit(3);
    provider.send.mockImplementation(async (input: { idempotencyKey?: string }) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { id: `synthetic-${input.idempotencyKey ?? "none"}` };
    });
    const vendor = await createVendor();
    const ids = await queueConfirmations(vendor, "limit-parallel", 8);

    // Job rounds and post-response hooks dispatching different rows at once.
    const results = await Promise.all(ids.map((id) => dispatchEmailDelivery(id)));

    expect(results.filter((result) => result.status === "sent")).toHaveLength(3);
    expect(sentFor(ids)).toHaveLength(3);
    const rows = await rowsOf(ids);
    expect(rows.filter((row) => row.status === "sent")).toHaveLength(3);
    expect(rows.filter((row) => row.status === "queued" && row.attemptCount === 0 && row.lastErrorCode === EMAIL_DAILY_LIMIT_DEFERRED_CODE)).toHaveLength(5);
  });

  it.each([
    ["enforced", true],
    ["not enforced", false],
  ])("never claims or sends one row twice when two job rounds run at once (%s)", async (_label, enforced) => {
    if (enforced) enforceDailyLimit(3);
    // A slow provider lets the two rounds interleave.
    provider.send.mockImplementation(async (input: { idempotencyKey?: string }) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { id: `synthetic-${input.idempotencyKey ?? "none"}` };
    });
    const vendor = await createVendor();
    const ids = await queueConfirmations(vendor, `limit-race-${enforced}`, 6, new Date("2000-01-01T00:00:00.000Z"));

    const rounds = await Promise.all([
      processDueEmailDeliveries({ limit: 6 }),
      processDueEmailDeliveries({ limit: 6 }),
    ]);
    // Both rounds really raced for the same rows: the loser of a claim backed off.
    const lost = rounds.flat().filter((result) => ids.includes(result.deliveryId) && ["claimed_elsewhere", "not_due"].includes(result.status));
    expect(lost.length).toBeGreaterThan(0);

    const sent = sentFor(ids);
    expect(new Set(sent).size).toBe(sent.length);
    const rows = await rowsOf(ids);
    expect(rows.every((row) => row.attemptCount <= 1)).toBe(true);
    if (enforced) {
      expect(sent).toHaveLength(3);
      expect(rows.filter((row) => row.status === "sent")).toHaveLength(3);
      expect(rows.filter((row) => row.status === "queued" && row.lastErrorCode === EMAIL_DAILY_LIMIT_DEFERRED_CODE)).toHaveLength(3);
    } else {
      expect(sent).toHaveLength(6);
      expect(rows.every((row) => row.status === "sent")).toBe(true);
    }
    expect(await getDb().auditLog.count({ where: { vendorId: vendor.id, action: "email_delivery_sent" } })).toBe(enforced ? 3 : 6);
  });
});
