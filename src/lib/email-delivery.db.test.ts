import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// WO-B10: a synthetic provider; no e-mail ever leaves the test.
const provider = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email")>()),
  sendTransactionalEmail: provider.send,
}));
// Lets synthetic sequence e-mails pass their send-time check (no sequence run
// behind them), so the daily-limit tests can send marketing mail for real.
const sequenceSnapshot = vi.hoisted(() => ({ check: vi.fn() }));
vi.mock("@/lib/delayed-step-runs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/delayed-step-runs")>()),
  isCurrentSequenceEmailDelivery: sequenceSnapshot.check,
}));

import { getDb } from "@/lib/db";
import { TransactionalEmailError } from "@/lib/email";
import { countPendingSequenceEmails } from "@/lib/delayed-step-runs";
import { createEmailRecipientHash, createEmailUnsubscribeToken, revealEmailDeliveryPayload } from "@/lib/email-delivery-pii";
import { PERSONAL_WATCH_LINK_LABEL, verifyLiveWatchLinkToken } from "@/lib/live-watch-link-token";
import {
  dispatchEmailDelivery,
  ensureLiveReminderDelivery,
  ensureRegistrationConfirmationDelivery,
  processDueEmailDeliveries,
  processDueSequenceEmailDeliveries,
  releaseDailyLimitDeferrals,
} from "@/lib/email-delivery";
import { EMAIL_DAILY_LIMIT_DEFERRED_CODE, EMAIL_DAILY_LIMIT_SKIPPED_CODE, loadEmailDailyUsage, taipeiDayWindow } from "@/lib/email-delivery-limits";
import {
  loadEmailDeliverySearchResult,
  requeueEmailDelivery,
} from "@/lib/email-delivery-operations";
import { applyEmailProviderOutcome } from "@/lib/email-provider-events";
import { signResendWebhookPayload } from "@/lib/resend-webhook-signature";
import { POST } from "@/app/api/webhooks/resend/route";
import { POST as unsubscribePOST } from "@/app/api/email/unsubscribe/route";

const createdVendorIds: string[] = [];

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "g7-07-disposable-db-secret-longer-than-thirty-two-bytes");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://g7-07.example.test");
  provider.send.mockReset();
  provider.send.mockImplementation(async (input: { idempotencyKey?: string }) => ({ id: `synthetic-${input.idempotencyKey ?? "none"}` }));
  sequenceSnapshot.check.mockReset();
  sequenceSnapshot.check.mockResolvedValue(true);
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

/**
 * Queued rows of another trigger (same synthetic payload). `sequence_email`
 * rows send for real here (their send-time check is stubbed above);
 * `live_reminder` rows have no live behind them, so a claimed one ends as
 * superseded: enough to tell "claimed" from "held by the limit".
 */
async function queueAs(trigger: "sequence_email" | "live_reminder", vendor: { id: string; name: string }, prefix: string, count: number, dueAt?: Date) {
  const ids = await queueConfirmations(vendor, prefix, count, dueAt);
  await getDb().emailDelivery.updateMany({ where: { id: { in: ids } }, data: { trigger } });
  return ids;
}

async function sendConfirmations(vendor: { id: string; name: string }, prefix: string, count: number) {
  for (const id of await queueConfirmations(vendor, prefix, count)) {
    expect(await dispatchEmailDelivery(id)).toEqual({ status: "sent" });
  }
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

const slowProvider = async (input: { idempotencyKey?: string }) => {
  await new Promise((resolve) => setTimeout(resolve, 25));
  return { id: `synthetic-${input.idempotencyKey ?? "none"}` };
};

describe("per-vendor daily e-mail limit (WO-B10)", () => {
  it("counts transactional mail but never holds it, even far over the limit (review M1)", async () => {
    enforceDailyLimit(2);
    const vendor = await createVendor();
    // Registration confirmations: sent and counted, never deferred.
    await sendConfirmations(vendor, "limit-transactional", 4);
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
    expect(row.lastErrorCode).not.toMatch(/^daily_limit/u);
    expect(row.attemptCount).toBe(1);
    expect(await getDb().auditLog.count({ where: { vendorId: vendor.id, action: { in: ["email_delivery_deferred_daily_limit", "email_delivery_skipped_daily_limit"] } } })).toBe(0);
    await expect(loadEmailDailyUsage(getDb(), vendor.id)).resolves.toEqual({ usedToday: 4, limit: 2, enforced: true, deferred: 0, skippedToday: 0 });
  });

  it("holds marketing mail at 80 % of the limit and defers it to the next Taiwan day, keeping an earlier failure (review M1, m4)", async () => {
    enforceDailyLimit(5);
    const vendor = await createVendor();
    await sendConfirmations(vendor, "limit-marketing-used", 3);
    const ids = await queueAs("sequence_email", vendor, "limit-marketing", 4);
    // Under 80 % (3 < 4): sent.
    expect(await dispatchEmailDelivery(ids[0]!)).toEqual({ status: "sent" });
    // A row that had already failed once.
    await getDb().emailDelivery.update({ where: { id: ids[1]! }, data: { status: "failed", attemptCount: 1, lastErrorCode: "network" } });

    const before = new Date();
    expect(await dispatchEmailDelivery(ids[1]!)).toEqual({ status: "deferred_daily_limit" });
    const resumeAt = taipeiDayWindow(before).end;
    const rows = await rowsOf(ids);
    expect(rows[1]).toMatchObject({ status: "failed", attemptCount: 1, nextAttemptAt: resumeAt, lastErrorCode: "daily_limit_deferred:network" });
    // The vendor's other due marketing rows moved with it; none used an attempt.
    for (const row of rows.slice(2)) {
      expect(row).toMatchObject({ status: "queued", attemptCount: 0, nextAttemptAt: resumeAt, lastErrorCode: EMAIL_DAILY_LIMIT_DEFERRED_CODE });
    }
    expect(await dispatchEmailDelivery(ids[2]!)).toEqual({ status: "not_due" });
    expect(sentFor(ids)).toHaveLength(1);
    // Held mail does not count as pending for the delayed-step worker (it would block every vendor's new steps).
    expect(await countPendingSequenceEmails(getDb(), vendor.id)).toBe(0);
    const audit = await getDb().auditLog.findMany({ where: { vendorId: vendor.id, action: "email_delivery_deferred_daily_limit" } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ targetId: ids[1], after: { rows: 3, usedToday: 4, limit: 5, resumeAt: resumeAt.toISOString(), previousErrorCode: "network" } });

    // Transactional mail still goes out with marketing held.
    await sendConfirmations(vendor, "limit-marketing-after", 1);
    await expect(loadEmailDailyUsage(getDb(), vendor.id)).resolves.toEqual({ usedToday: 5, limit: 5, enforced: true, deferred: 3, skippedToday: 0 });
    const search = await loadEmailDeliverySearchResult(vendor.id, { query: "", status: "ALL", trigger: "ALL", page: 1 });
    expect(search.dailyUsage).toEqual({ usedToday: 5, limit: 5, enforced: true, deferred: 3, skippedToday: 0 });
  });

  it("ends due reminders at the limit with their own reason, not as replaced (review M1)", async () => {
    enforceDailyLimit(3);
    const vendor = await createVendor();
    await sendConfirmations(vendor, "limit-reminder-used", 2);
    const [early] = await queueAs("live_reminder", vendor, "limit-reminder-early", 1);
    // Under the limit (2 < 3): claimed (and here superseded: no live behind it).
    expect((await dispatchEmailDelivery(early!)).status).not.toBe("skipped_daily_limit");
    expect((await rowsOf([early!]))[0]).toMatchObject({ attemptCount: 1 });
    await sendConfirmations(vendor, "limit-reminder-more", 1);

    const ids = await queueAs("live_reminder", vendor, "limit-reminder", 2);
    expect(await dispatchEmailDelivery(ids[0]!)).toEqual({ status: "skipped_daily_limit" });
    for (const row of await rowsOf(ids)) {
      expect(row).toMatchObject({ status: "suppressed", attemptCount: 0, nextAttemptAt: null, lastErrorCode: EMAIL_DAILY_LIMIT_SKIPPED_CODE });
    }
    expect(await dispatchEmailDelivery(ids[1]!)).toEqual({ status: "not_due" });
    const audit = await getDb().auditLog.findMany({ where: { vendorId: vendor.id, action: "email_delivery_skipped_daily_limit" } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ targetId: ids[0], after: { rows: 2, usedToday: 3, limit: 3 } });
    expect((audit[0]!.after as Record<string, unknown>).resumeAt).toBeUndefined();
    await expect(loadEmailDailyUsage(getDb(), vendor.id)).resolves.toEqual({ usedToday: 3, limit: 3, enforced: true, deferred: 0, skippedToday: 2 });
  });

  it("keeps one vendor's limit from delaying or touching another vendor's mail in the same round", async () => {
    enforceDailyLimit(3);
    const over = await createVendor();
    const other = await createVendor();
    await sendConfirmations(over, "limit-over-used", 2);
    const overIds = await queueAs("sequence_email", over, "limit-over", 3, new Date("2000-01-01T00:00:00.000Z"));
    const otherIds = await queueAs("sequence_email", other, "limit-other", 2, new Date("2000-01-01T00:00:10.000Z"));
    // Usage is counted per vendor: another vendor's mail sent today does not count here.
    const unrelated = await createVendor();
    await sendConfirmations(unrelated, "limit-unrelated", 3);

    const results = await processDueSequenceEmailDeliveries({ limit: 4 });
    const mine = results.filter((result) => [...overIds, ...otherIds].includes(result.deliveryId));
    expect(mine.map((result) => result.status)).toEqual(["deferred_daily_limit", "not_due", "not_due", "sent", "sent"]);

    expect((await rowsOf(overIds)).map((row) => [row.status, row.lastErrorCode])).toEqual([
      ["queued", EMAIL_DAILY_LIMIT_DEFERRED_CODE],
      ["queued", EMAIL_DAILY_LIMIT_DEFERRED_CODE],
      ["queued", EMAIL_DAILY_LIMIT_DEFERRED_CODE],
    ]);
    expect((await rowsOf(otherIds)).map((row) => [row.status, row.lastErrorCode])).toEqual([["sent", null], ["sent", null]]);
    expect(sentFor(overIds)).toHaveLength(0);
    expect(sentFor(otherIds)).toHaveLength(2);
    await expect(loadEmailDailyUsage(getDb(), over.id)).resolves.toMatchObject({ usedToday: 2, deferred: 3 });
    await expect(loadEmailDailyUsage(getDb(), other.id)).resolves.toMatchObject({ usedToday: 2, deferred: 0 });
  });

  it("on the next Taiwan day sends new mail before the backlog, then the backlog under that day's limit", async () => {
    enforceDailyLimit(3);
    const vendor = await createVendor();
    await sendConfirmations(vendor, "limit-resume-used", 2);
    const backlog = await queueAs("sequence_email", vendor, "limit-resume", 3);
    expect(await dispatchEmailDelivery(backlog[0]!)).toEqual({ status: "deferred_daily_limit" });
    const resumeAt = taipeiDayWindow(new Date()).end;
    // Still today: nothing is due yet.
    for (const id of backlog) expect(await dispatchEmailDelivery(id)).toEqual({ status: "not_due" });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(resumeAt.getTime() + 60_000));
    // New mail of the new day, due after the backlog was released.
    const [fresh] = await queueAs("sequence_email", vendor, "limit-resume-fresh", 1, new Date(resumeAt.getTime() + 30_000));
    sequenceSnapshot.check.mockClear();

    const results = (await processDueSequenceEmailDeliveries({ limit: 50 })).filter((result) => [fresh!, ...backlog].includes(result.deliveryId));
    // The new mail first, although the backlog was due 30 s earlier.
    expect(results[0]).toEqual({ deliveryId: fresh, status: "sent" });
    // Threshold 2 (80 % of 3): the new mail and one backlog row; the rest waits again.
    expect(results.slice(1).map((result) => result.status).sort()).toEqual(["deferred_daily_limit", "not_due", "sent"]);
    const rows = await rowsOf(backlog);
    const resumed = rows.filter((row) => row.status === "sent");
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({ attemptCount: 1, lastErrorCode: null });
    const waiting = rows.filter((row) => row.status === "queued");
    expect(waiting).toHaveLength(2);
    for (const row of waiting) {
      expect(row).toMatchObject({ attemptCount: 0, lastErrorCode: EMAIL_DAILY_LIMIT_DEFERRED_CODE, nextAttemptAt: taipeiDayWindow(new Date()).end });
    }
    // The send-time check measured the held row's age from its release, not its creation.
    const checked = sequenceSnapshot.check.mock.calls.map(([delivery]) => delivery as { id: string; createdAt: Date });
    expect(checked.find((delivery) => delivery.id === resumed[0]!.id)?.createdAt).toEqual(resumeAt);
    expect(sentFor([fresh!, ...backlog])).toHaveLength(2);
  });

  it("releases deferred mail in the next round once enforcement is off, keeping the earlier failure until it is claimed (review m4)", async () => {
    enforceDailyLimit(1);
    const vendor = await createVendor();
    await sendConfirmations(vendor, "limit-release-used", 1);
    const [id] = await queueAs("sequence_email", vendor, "limit-release", 1);
    await getDb().emailDelivery.update({ where: { id: id! }, data: { status: "failed", attemptCount: 1, lastErrorCode: "network" } });
    expect(await dispatchEmailDelivery(id!)).toEqual({ status: "deferred_daily_limit" });

    // Still enforced: nothing is released.
    expect(await releaseDailyLimitDeferrals()).toBe(0);
    expect((await rowsOf([id!]))[0]!.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());

    // Deferred mail does not take the delayed-step worker's e-mail capacity from other vendors.
    expect(await countPendingSequenceEmails(getDb(), vendor.id)).toBe(0);
    // Rolled back: the next round releases it before dispatching.
    vi.stubEnv("EMAIL_DAILY_LIMIT_ENFORCED", "false");
    await processDueEmailDeliveries({ limit: 0 });
    const [released] = await rowsOf([id!]);
    expect(released).toMatchObject({ status: "failed", attemptCount: 1, lastErrorCode: "daily_limit_deferred:network" });
    expect(released!.nextAttemptAt!.getTime()).toBeLessThanOrEqual(Date.now());
    await expect(loadEmailDailyUsage(getDb(), vendor.id)).resolves.toMatchObject({ limit: null, enforced: false, deferred: 1 });
    expect(await countPendingSequenceEmails(getDb(), vendor.id)).toBe(1);

    expect(await dispatchEmailDelivery(id!)).toEqual({ status: "sent" });
    expect((await rowsOf([id!]))[0]).toMatchObject({ status: "sent", attemptCount: 2, lastErrorCode: null });
  });

  it("does not hold anything while enforcement is off; usage is only counted", async () => {
    vi.stubEnv("EMAIL_DAILY_LIMIT_PER_VENDOR", "2");
    const vendor = await createVendor();
    const ids = await queueAs("sequence_email", vendor, "limit-off", 4, new Date("2000-01-01T00:00:00.000Z"));
    const results = (await processDueSequenceEmailDeliveries({ limit: 4 })).filter((result) => ids.includes(result.deliveryId));
    expect(results.map((result) => result.status)).toEqual(["sent", "sent", "sent", "sent"]);
    const reminders = await queueAs("live_reminder", vendor, "limit-off-reminder", 1);
    expect((await dispatchEmailDelivery(reminders[0]!)).status).not.toBe("skipped_daily_limit");
    expect(sentFor(ids)).toHaveLength(4);
    await expect(loadEmailDailyUsage(getDb(), vendor.id)).resolves.toEqual({ usedToday: 4, limit: null, enforced: false, deferred: 0, skippedToday: 0 });
  });

  it("goes on with the round when one row's claim transaction fails, and leaves that row retryable (review m1)", async () => {
    enforceDailyLimit(10);
    const vendor = await createVendor();
    const ids = await queueAs("sequence_email", vendor, "limit-row-error", 3, new Date("2000-01-01T00:00:00.000Z"));
    const transaction = vi.spyOn(getDb(), "$transaction").mockRejectedValueOnce(new Error("synthetic deadlock detected"));
    try {
      const results = (await processDueSequenceEmailDeliveries({ limit: 3 })).filter((result) => ids.includes(result.deliveryId));
      expect(results.map((result) => result.status)).toEqual(["dispatch_error", "sent", "sent"]);
    } finally {
      transaction.mockRestore();
    }
    expect((await rowsOf(ids))[0]).toMatchObject({ status: "queued", attemptCount: 0, lastErrorCode: null });
    expect(sentFor(ids)).toHaveLength(2);

    const retried = (await processDueSequenceEmailDeliveries({ limit: 3 })).filter((result) => ids.includes(result.deliveryId));
    expect(retried).toEqual([{ deliveryId: ids[0], status: "sent" }]);
    expect(new Set(sentFor(ids)).size).toBe(3);
  });

  it("keeps the limit exact when sends of one vendor start at the same moment", async () => {
    enforceDailyLimit(4);
    provider.send.mockImplementation(slowProvider);
    const vendor = await createVendor();
    const ids = await queueAs("sequence_email", vendor, "limit-parallel", 8);

    // Job rounds and post-response hooks dispatching different rows at once.
    const results = await Promise.all(ids.map((id) => dispatchEmailDelivery(id)));

    // Marketing threshold: 80 % of 4 = 3.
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
    if (enforced) enforceDailyLimit(4);
    // A slow provider lets the two rounds interleave.
    provider.send.mockImplementation(slowProvider);
    const vendor = await createVendor();
    const ids = await queueAs("sequence_email", vendor, `limit-race-${enforced}`, 6, new Date("2000-01-01T00:00:00.000Z"));

    const rounds = await Promise.all([
      processDueSequenceEmailDeliveries({ limit: 6 }),
      processDueSequenceEmailDeliveries({ limit: 6 }),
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

describe("released daily-limit mail after the claim (WO-B10 review R-m1, R-m2)", () => {
  const SIX_HOURS_MS = 6 * 60 * 60_000;
  /** Stands in for the real 6-hour rule of the sequence e-mail send-time check. */
  function sixHourRule() {
    sequenceSnapshot.check.mockImplementation(async (delivery: { createdAt: Date }, now: Date) => delivery.createdAt.getTime() > now.getTime() - SIX_HOURS_MS);
  }

  /** A sequence e-mail created 10 hours ago, deferred by the limit and released a minute ago. */
  async function releasedSequenceEmail(vendor: { id: string; name: string }, prefix: string, previous: string | null = null) {
    const [id] = await queueAs("sequence_email", vendor, prefix, 1);
    const releasedAt = new Date(Date.now() - 60_000);
    await getDb().emailDelivery.update({
      where: { id: id! },
      data: {
        createdAt: new Date(Date.now() - 10 * 60 * 60_000),
        nextAttemptAt: releasedAt,
        lastErrorCode: previous ? `${EMAIL_DAILY_LIMIT_DEFERRED_CODE}:${previous}` : EMAIL_DAILY_LIMIT_DEFERRED_CODE,
        ...(previous ? { status: "failed", attemptCount: 1 } : {}),
      },
    });
    return { id: id!, releasedAt };
  }

  it("keeps measuring the 6-hour rule from the release after a transient failure, and sends the retry", async () => {
    sixHourRule();
    const vendor = await createVendor();
    const { id, releasedAt } = await releasedSequenceEmail(vendor, "released-retry");
    let codeWhileSending: string | null | undefined;
    provider.send.mockImplementationOnce(async () => {
      codeWhileSending = (await getDb().emailDelivery.findUniqueOrThrow({ where: { id } })).lastErrorCode;
      throw new TransactionalEmailError("network");
    });

    expect(await dispatchEmailDelivery(id)).toMatchObject({ status: "failed", errorCode: "network" });
    // The claim cleared the deferral marker but kept the release time.
    expect(codeWhileSending).toBe(`daily_limit_released:${releasedAt.getTime()}`);
    const failed = await getDb().emailDelivery.findUniqueOrThrow({ where: { id } });
    expect(failed).toMatchObject({ status: "failed", attemptCount: 1, lastErrorCode: `daily_limit_released:${releasedAt.getTime()}:network` });
    // The merchant sees the plain failure, and may requeue it.
    const search = await loadEmailDeliverySearchResult(vendor.id, { query: id, status: "ALL", trigger: "ALL", page: 1 });
    expect(search.items[0]).toMatchObject({ id, canRetry: true });

    await getDb().emailDelivery.update({ where: { id }, data: { nextAttemptAt: new Date() } });
    expect(await dispatchEmailDelivery(id)).toEqual({ status: "sent" });
    expect(await getDb().emailDelivery.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "sent", attemptCount: 2, lastErrorCode: null });
    // The failed call and the retry, with the same provider idempotency key.
    expect(sentFor([id])).toHaveLength(2);
  });

  it("keeps the release time when a crashed send's lease is recovered", async () => {
    sixHourRule();
    const vendor = await createVendor();
    const { id, releasedAt } = await releasedSequenceEmail(vendor, "released-stale");
    // As the claim leaves it, then the process stopped mid-send.
    await getDb().emailDelivery.update({
      where: { id },
      data: { status: "sending", attemptCount: 1, nextAttemptAt: null, claimedAt: new Date(Date.now() - 11 * 60_000), lastErrorCode: `daily_limit_released:${releasedAt.getTime()}` },
    });
    // A round of one: it only recovers the lease.
    expect(await processDueSequenceEmailDeliveries({ limit: 1 })).toEqual([{ deliveryId: id, status: "recovered" }]);
    const row = await getDb().emailDelivery.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: "failed", lastErrorCode: `daily_limit_released:${releasedAt.getTime()}:stale_delivery_lease` });
    expect(await dispatchEmailDelivery(id)).toEqual({ status: "sent" });
    expect(sentFor([id])).toHaveLength(1);
  });

  it("refuses to requeue deferred mail, on the server too (review R-m2)", async () => {
    const vendor = await createVendor();
    const [id] = await queueAs("sequence_email", vendor, "deferred-requeue", 1);
    const resumeAt = new Date(Date.now() + 60 * 60_000);
    await getDb().emailDelivery.update({ where: { id: id! }, data: { status: "failed", attemptCount: 1, nextAttemptAt: resumeAt, lastErrorCode: "daily_limit_deferred:network" } });
    const search = await loadEmailDeliverySearchResult(vendor.id, { query: id!, status: "ALL", trigger: "ALL", page: 1 });
    expect(search.items[0]).toMatchObject({ id, canRetry: false });
    await expect(requeueEmailDelivery({ vendorId: vendor.id, deliveryId: id!, actorId: "member-1", actorLabel: "owner" }))
      .resolves.toEqual({ status: "ineligible" });
    expect(await getDb().emailDelivery.findUniqueOrThrow({ where: { id: id! } })).toMatchObject({
      status: "failed",
      attemptCount: 1,
      nextAttemptAt: resumeAt,
      lastErrorCode: "daily_limit_deferred:network",
      manualRetryCount: 0,
    });
  });

  it("requeues a released e-mail that failed again without replacing it as too old", async () => {
    sixHourRule();
    const vendor = await createVendor();
    const { id, releasedAt } = await releasedSequenceEmail(vendor, "released-requeue");
    await getDb().emailDelivery.update({
      where: { id },
      data: { status: "exhausted", attemptCount: 5, nextAttemptAt: null, lastErrorCode: `daily_limit_released:${releasedAt.getTime()}:network` },
    });
    await expect(requeueEmailDelivery({ vendorId: vendor.id, deliveryId: id, actorId: "member-1", actorLabel: "owner" }))
      .resolves.toEqual({ status: "requeued", previousStatus: "exhausted" });
    expect(await getDb().emailDelivery.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: "queued",
      attemptCount: 0,
      lastErrorCode: `daily_limit_released:${releasedAt.getTime()}`,
    });
    expect(await dispatchEmailDelivery(id)).toEqual({ status: "sent" });
    expect(sentFor([id])).toHaveLength(1);
  });
});

// WO-D4: provider delivery reports written back by /api/webhooks/resend.
const LEAD_EMAIL = "disposable-lead@example.test";
const WEBHOOK_KEY = Buffer.alloc(24, 11);
const HARD_BOUNCE = { status: "bounced", lastErrorCode: "provider_bounced_permanent", suppressionReason: "bounce" } as const;
const SOFT_BOUNCE = { status: "bounced", lastErrorCode: "provider_bounced_temporary", suppressionReason: null } as const;
const COMPLAINT = { status: "complained", lastErrorCode: "provider_complained", suppressionReason: "complaint" } as const;
const DELIVERED = { status: "delivered", lastErrorCode: null, suppressionReason: null } as const;

/** One registration confirmation actually sent to LEAD_EMAIL, with a provider id like Resend's. */
async function sentConfirmation(vendor: { id: string; name: string }, prefix: string) {
  const [id] = await queueConfirmations(vendor, prefix, 1);
  expect(await dispatchEmailDelivery(id!)).toEqual({ status: "sent" });
  const providerMessageId = `re-${prefix}-${id!.slice(-12)}`;
  await getDb().emailDelivery.update({ where: { id: id! }, data: { providerMessageId } });
  return { id: id!, providerMessageId };
}

function signedResendRequest(body: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = signResendWebhookPayload(WEBHOOK_KEY, "msg_db_test", timestamp, body);
  return new Request("https://g7-07.example.test/api/webhooks/resend", {
    method: "POST",
    headers: { "svix-id": "msg_db_test", "svix-timestamp": timestamp, "svix-signature": `v1,${signature}` },
    body,
  });
}

async function suppressionOf(vendorId: string) {
  return getDb().emailSuppression.findUnique({
    where: { vendorId_recipientHash: { vendorId, recipientHash: createEmailRecipientHash(LEAD_EMAIL, vendorId) } },
  });
}

describe("provider bounce and complaint write-back (WO-D4)", () => {
  it("marks a signed hard bounce, suppresses only that vendor's address and skips later mail to it", async () => {
    vi.stubEnv("RESEND_WEBHOOK_SECRET", `${["wh", "sec"].join("")}_${WEBHOOK_KEY.toString("base64")}`);
    const vendor = await createVendor();
    const otherVendor = await createVendor();
    const bounced = await sentConfirmation(vendor, "d4-hard");
    // Queued before the bounce arrives: skipped at send time.
    const [pending] = await queueConfirmations(vendor, "d4-hard-pending", 1);
    const [foreign] = await queueConfirmations(otherVendor, "d4-hard-foreign", 1);

    const body = JSON.stringify({
      type: "email.bounced",
      created_at: new Date().toISOString(),
      vendorId: otherVendor.id,
      data: { email_id: bounced.providerMessageId, to: [LEAD_EMAIL], bounce: { type: "Permanent", subType: "General" } },
    });
    const response = await POST(signedResendRequest(body));
    expect(response.status).toBe(200);
    expect(await getDb().emailDelivery.findUniqueOrThrow({ where: { id: bounced.id } })).toMatchObject({
      status: "bounced",
      lastErrorCode: "provider_bounced_permanent",
    });
    const suppression = await suppressionOf(vendor.id);
    expect(suppression).toMatchObject({ reason: "bounce", source: "provider_webhook", resubscribedAt: null });
    expect(JSON.stringify(suppression)).not.toContain(LEAD_EMAIL);
    expect(await getDb().auditLog.count({ where: { vendorId: vendor.id, action: "email_delivery_provider_event", targetId: bounced.id } })).toBe(1);

    // The same event again changes nothing.
    expect((await POST(signedResendRequest(body))).status).toBe(200);
    expect(await getDb().auditLog.count({ where: { vendorId: vendor.id, action: "email_delivery_provider_event" } })).toBe(1);
    expect(await getDb().emailSuppression.count({ where: { vendorId: vendor.id } })).toBe(1);

    // This vendor's next mail to the address is skipped, queued or new.
    provider.send.mockClear();
    expect(await dispatchEmailDelivery(pending!)).toEqual({ status: "suppressed" });
    const later = await ensureRegistrationConfirmationDelivery(deliveryInput(vendor, "d4-hard-later"));
    expect(later.status).toBe("suppressed");
    expect(provider.send).not.toHaveBeenCalled();

    // Another vendor's mail to the same address is unaffected (the forged vendorId in the event is ignored).
    expect(await suppressionOf(otherVendor.id)).toBeNull();
    expect(await dispatchEmailDelivery(foreign!)).toEqual({ status: "sent" });
  });

  it("suppresses the address on a complaint", async () => {
    const vendor = await createVendor();
    const sent = await sentConfirmation(vendor, "d4-complaint");
    await expect(applyEmailProviderOutcome({ providerMessageId: sent.providerMessageId, outcome: COMPLAINT }))
      .resolves.toMatchObject({ status: "applied", vendorId: vendor.id, deliveryStatus: "complained", suppression: "created" });
    expect(await suppressionOf(vendor.id)).toMatchObject({ reason: "complaint", source: "provider_webhook" });
    const next = await ensureRegistrationConfirmationDelivery(deliveryInput(vendor, "d4-complaint-next"));
    expect(next.status).toBe("suppressed");
  });

  it("records a soft bounce without suppressing the address", async () => {
    const vendor = await createVendor();
    const sent = await sentConfirmation(vendor, "d4-soft");
    await expect(applyEmailProviderOutcome({ providerMessageId: sent.providerMessageId, outcome: SOFT_BOUNCE }))
      .resolves.toMatchObject({ status: "applied", deliveryStatus: "bounced", suppression: "none" });
    expect(await getDb().emailDelivery.findUniqueOrThrow({ where: { id: sent.id } })).toMatchObject({
      status: "bounced",
      lastErrorCode: "provider_bounced_temporary",
    });
    expect(await suppressionOf(vendor.id)).toBeNull();
    const [next] = await queueConfirmations(vendor, "d4-soft-next", 1);
    expect(await dispatchEmailDelivery(next!)).toEqual({ status: "sent" });
  });

  it("keeps a bounce when delivered arrives late, and changes nothing on a replay", async () => {
    const vendor = await createVendor();
    const sent = await sentConfirmation(vendor, "d4-order");
    await applyEmailProviderOutcome({ providerMessageId: sent.providerMessageId, outcome: HARD_BOUNCE });
    await expect(applyEmailProviderOutcome({ providerMessageId: sent.providerMessageId, outcome: DELIVERED }))
      .resolves.toMatchObject({ status: "unchanged", deliveryStatus: "bounced" });
    await expect(applyEmailProviderOutcome({ providerMessageId: sent.providerMessageId, outcome: HARD_BOUNCE }))
      .resolves.toMatchObject({ status: "unchanged", suppression: "unchanged" });
    expect(await getDb().emailDelivery.findUniqueOrThrow({ where: { id: sent.id } })).toMatchObject({ status: "bounced" });
  });

  it("writes nothing for a provider id no delivery has", async () => {
    const vendor = await createVendor();
    await sentConfirmation(vendor, "d4-unknown");
    const before = await getDb().auditLog.count({ where: { action: "email_delivery_provider_event" } });
    await expect(applyEmailProviderOutcome({ providerMessageId: `re-unknown-${vendor.id}`, outcome: HARD_BOUNCE }))
      .resolves.toEqual({ status: "unknown_delivery" });
    expect(await suppressionOf(vendor.id)).toBeNull();
    expect(await getDb().auditLog.count({ where: { action: "email_delivery_provider_event" } })).toBe(before);
  });

  it("records a signed email.failed and email.suppressed without touching the vendor's stop list (A9-05)", async () => {
    vi.stubEnv("RESEND_WEBHOOK_SECRET", `${["wh", "sec"].join("")}_${WEBHOOK_KEY.toString("base64")}`);
    const vendor = await createVendor();
    const failed = await sentConfirmation(vendor, "a9-failed");
    const skipped = await sentConfirmation(vendor, "a9-skipped");
    const failedBody = JSON.stringify({ type: "email.failed", created_at: new Date().toISOString(), data: { email_id: failed.providerMessageId, to: [LEAD_EMAIL], failed: { reason: "synthetic" } } });
    const skippedBody = JSON.stringify({ type: "email.suppressed", created_at: new Date().toISOString(), data: { email_id: skipped.providerMessageId, to: [LEAD_EMAIL] } });
    expect((await POST(signedResendRequest(failedBody))).status).toBe(200);
    expect((await POST(signedResendRequest(skippedBody))).status).toBe(200);
    expect(await getDb().emailDelivery.findUniqueOrThrow({ where: { id: failed.id } })).toMatchObject({ status: "provider_failed", lastErrorCode: "provider_failed" });
    expect(await getDb().emailDelivery.findUniqueOrThrow({ where: { id: skipped.id } })).toMatchObject({ status: "provider_suppressed", lastErrorCode: "provider_suppressed" });
    expect(await suppressionOf(vendor.id)).toBeNull();

    // Replays and a late delivered change nothing; one audit row each.
    expect((await POST(signedResendRequest(failedBody))).status).toBe(200);
    await applyEmailProviderOutcome({ providerMessageId: failed.providerMessageId, outcome: DELIVERED });
    expect(await getDb().emailDelivery.findUniqueOrThrow({ where: { id: failed.id } })).toMatchObject({ status: "provider_failed" });
    expect(await getDb().auditLog.count({ where: { vendorId: vendor.id, action: "email_delivery_provider_event", targetId: failed.id } })).toBe(1);

    // The address is not blocked: the next mail still goes out, a sign-in link too.
    const [next] = await queueConfirmations(vendor, "a9-after-failed", 1);
    expect(await dispatchEmailDelivery(next!)).toEqual({ status: "sent" });

    // The merchant sees them under their own filter, and cannot requeue them.
    const result = await loadEmailDeliverySearchResult(vendor.id, { query: "", status: "provider_failed", trigger: "ALL", page: 1 });
    expect(result.items).toEqual([expect.objectContaining({ id: failed.id, status: "provider_failed", canRetry: false })]);
    await expect(requeueEmailDelivery({ vendorId: vendor.id, deliveryId: skipped.id, actorId: "member-1", actorLabel: "owner" }))
      .resolves.toEqual({ status: "ineligible" });
  });

  it("answers 503 for an event that beats the provider-id write-back, then applies the redelivery (A9-05)", async () => {
    vi.stubEnv("RESEND_WEBHOOK_SECRET", `${["wh", "sec"].join("")}_${WEBHOOK_KEY.toString("base64")}`);
    const vendor = await createVendor();
    const [id] = await queueConfirmations(vendor, "a9-early", 1);
    const providerMessageId = `re-a9-early-${id!.slice(-12)}`;
    // Claimed and handed to the provider, but the id is not written back yet.
    await getDb().emailDelivery.update({ where: { id: id! }, data: { status: "sending", claimedAt: new Date(), providerMessageId: null } });
    const body = JSON.stringify({ type: "email.delivered", created_at: new Date().toISOString(), data: { email_id: providerMessageId, to: [LEAD_EMAIL] } });
    expect((await POST(signedResendRequest(body))).status).toBe(503);
    expect(await getDb().emailDelivery.findUniqueOrThrow({ where: { id: id! } })).toMatchObject({ status: "sending" });

    await getDb().emailDelivery.update({ where: { id: id! }, data: { status: "sent", providerMessageId, claimedAt: null, sentAt: new Date() } });
    expect((await POST(signedResendRequest(body))).status).toBe(200);
    expect(await getDb().emailDelivery.findUniqueOrThrow({ where: { id: id! } })).toMatchObject({ status: "delivered" });
    // Redelivered a second time: still 200, nothing more changes.
    expect((await POST(signedResendRequest(body))).status).toBe(200);
    expect(await getDb().auditLog.count({ where: { vendorId: vendor.id, action: "email_delivery_provider_event", targetId: id! } })).toBe(1);

    // A claim older than its lease no longer holds events back (it is recovered by the dispatcher).
    const [stale] = await queueConfirmations(vendor, "a9-stale", 1);
    await getDb().emailDelivery.update({ where: { id: stale! }, data: { status: "sending", claimedAt: new Date(Date.now() - 11 * 60_000), providerMessageId: null } });
    const unrelated = JSON.stringify({ type: "email.delivered", created_at: new Date().toISOString(), data: { email_id: `re-a9-unrelated-${vendor.id}` } });
    expect((await POST(signedResendRequest(unrelated))).status).toBe(200);
  });

  it("rejects a bad signature with 401 even while a send is in flight (A9-05)", async () => {
    vi.stubEnv("RESEND_WEBHOOK_SECRET", `${["wh", "sec"].join("")}_${WEBHOOK_KEY.toString("base64")}`);
    const vendor = await createVendor();
    const [id] = await queueConfirmations(vendor, "a9-badsig", 1);
    await getDb().emailDelivery.update({ where: { id: id! }, data: { status: "sending", claimedAt: new Date(), providerMessageId: null } });
    const body = JSON.stringify({ type: "email.delivered", data: { email_id: "re-a9-badsig" } });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const forged = new Request("https://g7-07.example.test/api/webhooks/resend", {
      method: "POST",
      headers: { "svix-id": "msg_forged", "svix-timestamp": timestamp, "svix-signature": `v1,${signResendWebhookPayload(Buffer.alloc(24, 3), "msg_forged", timestamp, body)}` },
      body,
    });
    expect((await POST(forged)).status).toBe(401);
  });

  it("still counts reported mail as sent: daily usage, filters and no manual requeue", async () => {
    const vendor = await createVendor();
    const delivered = await sentConfirmation(vendor, "d4-usage-delivered");
    const bounced = await sentConfirmation(vendor, "d4-usage-bounced");
    await applyEmailProviderOutcome({ providerMessageId: delivered.providerMessageId, outcome: DELIVERED });
    await applyEmailProviderOutcome({ providerMessageId: bounced.providerMessageId, outcome: SOFT_BOUNCE });
    await expect(loadEmailDailyUsage(getDb(), vendor.id)).resolves.toMatchObject({ usedToday: 2 });

    const result = await loadEmailDeliverySearchResult(vendor.id, { query: "", status: "bounced", trigger: "ALL", page: 1 });
    expect(result.items).toEqual([expect.objectContaining({ id: bounced.id, status: "bounced", canRetry: false })]);
    expect(result.counts).toMatchObject({ delivered: 1, bounced: 1 });
    await expect(requeueEmailDelivery({ vendorId: vendor.id, deliveryId: bounced.id, actorId: "member-1", actorLabel: "owner" }))
      .resolves.toEqual({ status: "ineligible" });
    // A reported row is never picked up again by the dispatcher.
    expect(await dispatchEmailDelivery(delivered.id)).toEqual({ status: "not_due" });
  });
});

describe("unsubscribe link never weakens a bounce or complaint (WO-D4, review M1)", () => {
  function unsubscribeRequest(deliveryId: string) {
    return new Request("https://g7-07.example.test/api/email/unsubscribe", {
      method: "POST",
      headers: { origin: "https://g7-07.example.test", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: createEmailUnsubscribeToken(deliveryId) }),
    });
  }

  /** A queued fixed-session cancellation notice to LEAD_EMAIL, made before any suppression exists. */
  async function queuedCancellationNotice(vendor: { id: string; name: string }, prefix: string) {
    const [id] = await queueConfirmations(vendor, prefix, 1);
    await getDb().emailDelivery.update({ where: { id: id! }, data: { trigger: "fixed_session_cancelled" } });
    return id!;
  }

  it.each([
    ["complaint", COMPLAINT],
    ["bounce", HARD_BOUNCE],
  ] as const)("keeps %s after an unsubscribe click, and still skips the cancellation notice", async (reason, outcome) => {
    const vendor = await createVendor();
    const sent = await sentConfirmation(vendor, `d4-m1-${reason}`);
    const notice = await queuedCancellationNotice(vendor, `d4-m1-${reason}-notice`);
    await applyEmailProviderOutcome({ providerMessageId: sent.providerMessageId, outcome });
    const before = await suppressionOf(vendor.id);
    expect(before).toMatchObject({ reason, source: "provider_webhook", resubscribedAt: null });

    const response = await unsubscribePOST(unsubscribeRequest(sent.id));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://g7-07.example.test/unsubscribe?status=done");
    expect(await suppressionOf(vendor.id)).toMatchObject({
      reason,
      source: "provider_webhook",
      suppressedAt: before!.suppressedAt,
      resubscribedAt: null,
    });
    expect(await getDb().emailSuppression.count({ where: { vendorId: vendor.id } })).toBe(1);

    provider.send.mockClear();
    expect(await dispatchEmailDelivery(notice)).toEqual({ status: "suppressed" });
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("still lets the cancellation notice through a plain unsubscribe, and a later complaint strengthens it", async () => {
    const vendor = await createVendor();
    const sent = await sentConfirmation(vendor, "d4-m1-plain");
    const first = await queuedCancellationNotice(vendor, "d4-m1-plain-first");
    const second = await queuedCancellationNotice(vendor, "d4-m1-plain-second");

    expect((await unsubscribePOST(unsubscribeRequest(sent.id))).status).toBe(303);
    const unsubscribed = await suppressionOf(vendor.id);
    expect(unsubscribed).toMatchObject({ reason: "recipient_request", source: "unsubscribe_link" });
    // Past the suppression check (this synthetic notice has no real cancelled
    // session behind it, so the later send-time check supersedes it instead).
    const passed = await dispatchEmailDelivery(first);
    expect(passed).not.toEqual({ status: "suppressed" });
    expect(await getDb().emailDelivery.findUniqueOrThrow({ where: { id: first } })).not.toMatchObject({ status: "suppressed" });

    await expect(applyEmailProviderOutcome({ providerMessageId: sent.providerMessageId, outcome: COMPLAINT }))
      .resolves.toMatchObject({ suppression: "strengthened" });
    // The upgrade keeps the time the recipient first asked to stop (review N4).
    expect(await suppressionOf(vendor.id)).toMatchObject({
      reason: "complaint",
      source: "provider_webhook",
      suppressedAt: unsubscribed!.suppressedAt,
    });
    expect(await dispatchEmailDelivery(second)).toEqual({ status: "suppressed" });
  });
});
