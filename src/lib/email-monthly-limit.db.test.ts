import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A22-02: a synthetic provider; no e-mail ever leaves the test.
const provider = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email")>()),
  sendTransactionalEmail: provider.send,
}));
// Synthetic sequence e-mails have no run behind them; only the 6-hour rule of
// their send-time check is kept.
const SIX_HOURS_MS = 6 * 60 * 60_000;
const sequenceSnapshot = vi.hoisted(() => ({ check: vi.fn() }));
vi.mock("@/lib/delayed-step-runs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/delayed-step-runs")>()),
  isCurrentSequenceEmailDelivery: sequenceSnapshot.check,
}));

import { getDb } from "@/lib/db";
import { countPendingSequenceEmails } from "@/lib/delayed-step-runs";
import { TransactionalEmailError } from "@/lib/email";
import { dispatchEmailDelivery, ensureRegistrationConfirmationDelivery, processDueSequenceEmailDeliveries } from "@/lib/email-delivery";
import {
  EMAIL_MONTHLY_LIMIT_EXPIRED_CODE,
  loadEmailMonthlyUsage,
  monthlyLimitDeferredCode,
  utcMonthWindow,
  vendorMonthlyEmailLimit,
  vendorsAtMonthlyEmailLimit,
} from "@/lib/email-delivery-limits";
import { loadEmailDeliverySearchResult, requeueEmailDelivery } from "@/lib/email-delivery-operations";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const created = { vendors: [] as string[], plans: [] as string[] };
type Vendor = { id: string; name: string };

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "a22-02-disposable-db-secret-longer-than-thirty-two-bytes");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://a22-02.example.test");
  provider.send.mockReset();
  provider.send.mockImplementation(async (input: { idempotencyKey?: string }) => ({ id: `synthetic-${input.idempotencyKey ?? "none"}` }));
  sequenceSnapshot.check.mockReset();
  sequenceSnapshot.check.mockImplementation(async (delivery: { trigger: string; createdAt: Date }, now: Date) => (
    delivery.trigger !== "sequence_email" || now.getTime() - delivery.createdAt.getTime() <= SIX_HOURS_MS
  ));
});

afterEach(async () => {
  vi.useRealTimers();
  await getDb().vendor.deleteMany({ where: { id: { in: created.vendors.splice(0) } } });
  await getDb().billingPlan.deleteMany({ where: { id: { in: created.plans.splice(0) } } });
  vi.unstubAllEnvs();
});

/** Only `dispatchEmailDelivery` runs on a moved clock: a whole round would also take other test files' mail. */
function at(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
}

function uniqueSuffix() {
  return `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
}

async function createPlan(includedEmails: number) {
  const suffix = uniqueSuffix();
  const plan = await getDb().billingPlan.create({ data: { name: `A22-02 ${suffix}`, code: `a22-02-${suffix}`, includedEmails } });
  created.plans.push(plan.id);
  return plan;
}

async function subscribe(vendor: Vendor, includedEmails: number, data: { status?: string; startedAt?: Date } = {}) {
  const plan = await createPlan(includedEmails);
  await getDb().vendorSubscription.create({ data: { vendorId: vendor.id, planId: plan.id, ...data } });
}

/** A vendor whose plan includes this many e-mails a month; null = no plan. */
async function createVendor(includedEmails: number | null) {
  const suffix = uniqueSuffix();
  const vendor = await getDb().vendor.create({ data: { name: `A22-02 ${suffix}`, slug: `a22-02-${suffix}`, email: `a22-02-${suffix}@example.test` } });
  created.vendors.push(vendor.id);
  if (includedEmails !== null) await subscribe(vendor, includedEmails);
  return vendor;
}

/** Queued rows of one trigger, due (and, for the 6-hour rule, created) now unless `dueAt` says otherwise. */
async function queue(vendor: Vendor, trigger: string, count: number, dueAt = new Date()) {
  const ids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const result = await ensureRegistrationConfirmationDelivery({
      vendorId: vendor.id,
      vendorName: vendor.name,
      liveId: "a22-02-live",
      liveSlug: "a22-02-live",
      liveTitle: "Disposable live",
      formSubmissionId: uniqueSuffix(),
      recipientName: "Disposable Lead",
      recipientEmail: "disposable-lead@example.test",
      liveScheduledAt: new Date(Date.now() + 7 * DAY),
      template: { id: "a22-02-template", vendorId: vendor.id, channel: "email", trigger: "registration_confirmed", subject: "Hello", body: "Hello {{name}} {{unsubscribe_url}}", isActive: true },
    });
    if (result.status !== "queued") throw new Error(`Expected a queued delivery, got ${result.status}.`);
    ids.push(result.deliveryId);
    await getDb().emailDelivery.update({
      where: { id: result.deliveryId },
      data: { trigger, createdAt: new Date(), nextAttemptAt: new Date(dueAt.getTime() + index * 1_000 - count * 1_000) },
    });
  }
  return ids;
}

/** Mail already sent, straight into the table. */
async function alreadySent(vendor: Vendor, count: number, sentAt = new Date(), status = "sent") {
  await getDb().emailDelivery.createMany({
    data: Array.from({ length: count }, () => {
      const id = `email_a22_02_${uniqueSuffix()}`;
      return {
        id, vendorId: vendor.id, sourceTemplateId: "a22-02", trigger: "registration_confirmed", payloadEncryptedEnvelope: "synthetic",
        recipientHash: "a22-02", recipientMaskedEmail: "a***@example.test", idempotencyKey: id, status, sentAt,
      };
    }),
  });
}

async function rowsOf(ids: readonly string[]) {
  const rows = await getDb().emailDelivery.findMany({
    where: { id: { in: [...ids] } },
    select: { id: true, status: true, attemptCount: true, nextAttemptAt: true, lastErrorCode: true },
  });
  return ids.map((id) => rows.find((row) => row.id === id)!);
}

async function statusesOf(ids: readonly string[]) {
  return (await rowsOf(ids)).map((row) => row.status);
}

const ms = (iso: string) => new Date(iso).getTime();

describe("monthly e-mail limit of the vendor's plan (A22-02)", () => {
  it("sends marketing mail up to the exact limit, then holds the vendor's due marketing mail until the next UTC day", async () => {
    at("2026-03-10T03:00:00.000Z");
    const vendor = await createVendor(4);
    await alreadySent(vendor, 1, new Date("2026-03-01T00:00:00.000Z"), "delivered");
    await alreadySent(vendor, 2);
    // The last instant of February is not March.
    await alreadySent(vendor, 5, new Date("2026-02-28T23:59:59.999Z"));
    const ids = await queue(vendor, "sequence_email", 3);
    const [followup] = await queue(vendor, "post_live_followup", 1);
    const [step] = await queue(vendor, "automation_step", 1);
    await getDb().emailDelivery.update({ where: { id: ids[2]! }, data: { status: "failed", attemptCount: 1, lastErrorCode: "network" } });

    // 3 of 4 used: the fourth goes out.
    expect(await dispatchEmailDelivery(ids[0]!)).toEqual({ status: "sent" });
    expect(await dispatchEmailDelivery(ids[1]!)).toEqual({ status: "deferred_monthly_limit" });

    const held = `monthly_limit_deferred:${ms("2026-03-10T03:00:00.000Z")}`;
    const resumeAt = new Date("2026-03-11T00:00:00.000Z");
    expect(await rowsOf([ids[1]!, ids[2]!, followup!, step!])).toEqual([
      { id: ids[1], status: "queued", attemptCount: 0, nextAttemptAt: resumeAt, lastErrorCode: held },
      { id: ids[2], status: "failed", attemptCount: 1, nextAttemptAt: resumeAt, lastErrorCode: `${held}:network` },
      { id: followup, status: "queued", attemptCount: 0, nextAttemptAt: resumeAt, lastErrorCode: held },
      { id: step, status: "queued", attemptCount: 0, nextAttemptAt: resumeAt, lastErrorCode: held },
    ]);
    expect(await dispatchEmailDelivery(ids[2]!)).toEqual({ status: "not_due" });
    expect(provider.send).toHaveBeenCalledTimes(1);
    const audit = await getDb().auditLog.findMany({ where: { vendorId: vendor.id, action: "email_delivery_deferred_monthly_limit" } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ targetId: ids[1], after: { rows: 4, usedThisMonth: 4, limit: 4, resumeAt: resumeAt.toISOString() } });

    // Held mail never blocks the creation of other vendors' steps, not even once it is due again.
    expect(await countPendingSequenceEmails(getDb(), vendor.id)).toBe(0);
    expect(await countPendingSequenceEmails(getDb(), vendor.id, new Date("2026-03-11T01:00:00.000Z"))).toBe(0);
    // It has its next check already: no manual requeue.
    const search = await loadEmailDeliverySearchResult(vendor.id, { query: ids[2]!, status: "ALL", trigger: "ALL", page: 1 });
    expect(search.items[0]).toMatchObject({ id: ids[2], canRetry: false });
    await expect(requeueEmailDelivery({ vendorId: vendor.id, deliveryId: ids[2]!, actorId: "member-1", actorLabel: "owner" })).resolves.toEqual({ status: "ineligible" });
  });

  it("never holds transactional mail or live reminders, but counts them", async () => {
    at("2026-03-10T03:00:00.000Z");
    const vendor = await createVendor(2);
    await alreadySent(vendor, 3);
    for (const id of await queue(vendor, "registration_confirmed", 2)) expect(await dispatchEmailDelivery(id)).toEqual({ status: "sent" });
    // No live behind them: claimed, then superseded by the send-time check, never held.
    for (const trigger of ["live_reminder", "before_live", "during_live"]) {
      const [id] = await queue(vendor, trigger, 1);
      expect(await dispatchEmailDelivery(id!)).toEqual({ status: "superseded" });
      expect((await rowsOf([id!]))[0]).toMatchObject({ attemptCount: 1 });
    }
    await expect(loadEmailMonthlyUsage(getDb(), vendor.id)).resolves.toEqual({ used: 5, limit: 2 });
    const [marketing] = await queue(vendor, "sequence_email", 1);
    expect(await dispatchEmailDelivery(marketing!)).toEqual({ status: "deferred_monthly_limit" });
  });

  it("stays exact when sends of one vendor start at the same moment", async () => {
    const vendor = await createVendor(5);
    await alreadySent(vendor, 2);
    provider.send.mockImplementation(async (input: { idempotencyKey?: string }) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { id: `synthetic-${input.idempotencyKey ?? "none"}` };
    });
    const ids = await queue(vendor, "sequence_email", 8);
    const results = await Promise.all(ids.map((id) => dispatchEmailDelivery(id)));
    expect(results.filter((result) => result.status === "sent")).toHaveLength(3);
    expect(provider.send).toHaveBeenCalledTimes(3);
    const statuses = await statusesOf(ids);
    expect(statuses.filter((status) => status === "sent")).toHaveLength(3);
    expect(statuses.filter((status) => status === "queued")).toHaveLength(5);
    await expect(loadEmailMonthlyUsage(getDb(), vendor.id)).resolves.toEqual({ used: 5, limit: 5 });
  });

  it("two job rounds at once never pass the limit or send one e-mail twice", async () => {
    const vendor = await createVendor(4);
    await alreadySent(vendor, 1);
    provider.send.mockImplementation(async (input: { idempotencyKey?: string }) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { id: `synthetic-${input.idempotencyKey ?? "none"}` };
    });
    const ids = await queue(vendor, "sequence_email", 6, new Date("2000-01-01T00:00:00.000Z"));
    await Promise.all([processDueSequenceEmailDeliveries({ limit: 6 }), processDueSequenceEmailDeliveries({ limit: 6 })]);
    const rows = await rowsOf(ids);
    expect(rows.filter((row) => row.status === "sent")).toHaveLength(3);
    expect(rows.filter((row) => row.status === "queued" && row.lastErrorCode?.startsWith("monthly_limit_deferred:"))).toHaveLength(3);
    expect(rows.every((row) => row.attemptCount <= 1)).toBe(true);
    expect(provider.send).toHaveBeenCalledTimes(3);
  });

  it("holds one vendor in a round without touching or delaying another", async () => {
    const over = await createVendor(3);
    const other = await createVendor(3);
    const monthStart = utcMonthWindow(new Date()).start.getTime();
    // Older than the part of the month a round counts again, and within it.
    await alreadySent(over, 2, new Date(Math.max(monthStart, Date.now() - HOUR)));
    await alreadySent(over, 1);
    await alreadySent(other, 1);
    const overIds = await queue(over, "sequence_email", 3, new Date("2000-01-01T00:00:00.000Z"));
    const otherIds = await queue(other, "sequence_email", 2, new Date("2000-01-01T00:01:00.000Z"));
    const results = (await processDueSequenceEmailDeliveries({ limit: 4 })).filter((result) => [...overIds, ...otherIds].includes(result.deliveryId));
    expect(results.map((result) => result.status)).toEqual(["deferred_monthly_limit", "not_due", "not_due", "sent", "sent"]);
    expect(await statusesOf(overIds)).toEqual(["queued", "queued", "queued"]);
    expect(await statusesOf(otherIds)).toEqual(["sent", "sent"]);
  });

  it("goes on after a change to a bigger plan, however long the released backlog takes (the 6-hour rule)", async () => {
    at("2026-03-10T03:00:00.000Z");
    const vendor = await createVendor(2);
    await alreadySent(vendor, 2);
    const ids = await queue(vendor, "sequence_email", 3);
    expect(await dispatchEmailDelivery(ids[0]!)).toEqual({ status: "deferred_monthly_limit" });
    // Next day, same plan: held again, still counted from the first day.
    vi.setSystemTime(new Date("2026-03-11T00:05:00.000Z"));
    expect(await dispatchEmailDelivery(ids[0]!)).toEqual({ status: "deferred_monthly_limit" });
    for (const row of await rowsOf(ids)) {
      expect(row).toMatchObject({ nextAttemptAt: new Date("2026-03-12T00:00:00.000Z"), lastErrorCode: `monthly_limit_deferred:${ms("2026-03-10T03:00:00.000Z")}` });
    }

    await getDb().vendorSubscription.updateMany({ where: { vendorId: vendor.id }, data: { status: "ended", endedAt: new Date() } });
    await subscribe(vendor, 4);
    // Due since 00:00 but only reached at 09:00.
    vi.setSystemTime(new Date("2026-03-12T09:00:00.000Z"));
    expect(await dispatchEmailDelivery(ids[0]!)).toEqual({ status: "sent" });
    expect(await dispatchEmailDelivery(ids[1]!)).toEqual({ status: "sent" });
    expect(await dispatchEmailDelivery(ids[2]!)).toEqual({ status: "deferred_monthly_limit" });
    expect((await rowsOf(ids))[0]).toMatchObject({ attemptCount: 1, lastErrorCode: null });
  });

  it("goes on when a new UTC month starts", async () => {
    at("2026-03-31T10:00:00.000Z");
    const vendor = await createVendor(2);
    await alreadySent(vendor, 2);
    const ids = await queue(vendor, "sequence_email", 3);
    expect(await dispatchEmailDelivery(ids[0]!)).toEqual({ status: "deferred_monthly_limit" });
    expect((await rowsOf(ids))[2]).toMatchObject({ nextAttemptAt: new Date("2026-04-01T00:00:00.000Z") });
    vi.setSystemTime(new Date("2026-03-31T23:59:59.999Z"));
    expect(await dispatchEmailDelivery(ids[0]!)).toEqual({ status: "not_due" });

    vi.setSystemTime(new Date("2026-04-01T00:00:00.000Z"));
    await expect(loadEmailMonthlyUsage(getDb(), vendor.id)).resolves.toEqual({ used: 0, limit: 2 });
    expect(await dispatchEmailDelivery(ids[0]!)).toEqual({ status: "sent" });
    expect(await dispatchEmailDelivery(ids[1]!)).toEqual({ status: "sent" });
    expect(await dispatchEmailDelivery(ids[2]!)).toEqual({ status: "deferred_monthly_limit" });
  });

  it("ends mail held for more than 7 days, together with the rest of the backlog that old, and keeps newer mail waiting", async () => {
    at("2026-03-05T12:00:00.000Z");
    const vendor = await createVendor(1);
    await alreadySent(vendor, 1);
    const old = await queue(vendor, "sequence_email", 2);
    const [oldFollowup] = await queue(vendor, "post_live_followup", 1);
    expect(await dispatchEmailDelivery(old[0]!)).toEqual({ status: "deferred_monthly_limit" });
    // Exactly 7 days is not more than 7 days.
    vi.setSystemTime(new Date("2026-03-12T12:00:00.000Z"));
    const [newer] = await queue(vendor, "sequence_email", 1);
    expect(await dispatchEmailDelivery(old[0]!)).toEqual({ status: "deferred_monthly_limit" });
    expect(await statusesOf([...old, oldFollowup!, newer!])).toEqual(["queued", "queued", "queued", "queued"]);
    const expiredAudits = () => getDb().auditLog.findMany({ where: { vendorId: vendor.id, action: "email_delivery_expired_monthly_limit" } });
    await expect(expiredAudits()).resolves.toEqual([]);

    vi.setSystemTime(new Date("2026-03-13T00:01:00.000Z"));
    // Asked about the newer one: it stays, and the old backlog ends with the same check.
    expect(await dispatchEmailDelivery(newer!)).toEqual({ status: "deferred_monthly_limit" });
    for (const row of await rowsOf([...old, oldFollowup!])) {
      expect(row).toMatchObject({ status: "suppressed", attemptCount: 0, nextAttemptAt: null, lastErrorCode: EMAIL_MONTHLY_LIMIT_EXPIRED_CODE });
    }
    expect((await rowsOf([newer!]))[0]).toMatchObject({ status: "queued", nextAttemptAt: new Date("2026-03-14T00:00:00.000Z"), lastErrorCode: `monthly_limit_deferred:${ms("2026-03-12T12:00:00.000Z")}` });
    // Recheck NIT-N1: the ended backlog is audited next to the deferral of the one asked about.
    const audit = await expiredAudits();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ targetId: newer, after: { rows: 3, limit: 1, usedThisMonth: 1 } });
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("does not send week-old mail when there is room again", async () => {
    at("2026-03-25T12:00:00.000Z");
    const vendor = await createVendor(1);
    await alreadySent(vendor, 1);
    const old = await queue(vendor, "sequence_email", 2);
    expect(await dispatchEmailDelivery(old[0]!)).toEqual({ status: "deferred_monthly_limit" });
    // The job did not run for a while; also after a change to a plan without a limit.
    vi.setSystemTime(new Date("2026-04-02T00:00:00.000Z"));
    await getDb().billingPlan.updateMany({ where: { id: { in: created.plans } }, data: { includedEmails: 0 } });
    const [fresh] = await queue(vendor, "sequence_email", 1);
    expect(await dispatchEmailDelivery(old[0]!)).toEqual({ status: "expired_monthly_limit" });
    expect(await statusesOf([...old, fresh!])).toEqual(["suppressed", "suppressed", "queued"]);
    expect(await dispatchEmailDelivery(fresh!)).toEqual({ status: "sent" });
    const audit = await getDb().auditLog.findMany({ where: { vendorId: vendor.id, action: "email_delivery_expired_monthly_limit" } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ targetId: old[0], after: { rows: 2, limit: 0 } });
    // Without a limit nothing was counted (review NIT-4).
    expect(audit[0]!.after).not.toHaveProperty("usedThisMonth");
  });

  it("keeps the release and the first hold through a failed send, and both limits apply together", async () => {
    vi.stubEnv("EMAIL_DAILY_LIMIT_ENFORCED", "true");
    vi.stubEnv("EMAIL_DAILY_LIMIT_PER_VENDOR", "2");
    at("2026-03-29T03:00:00.000Z");
    const heldSince = ms("2026-03-29T03:00:00.000Z");
    const vendor = await createVendor(3);
    await alreadySent(vendor, 3);
    const [id] = await queue(vendor, "sequence_email", 1);
    // Both limits are reached: the monthly one decides.
    expect(await dispatchEmailDelivery(id!)).toEqual({ status: "deferred_monthly_limit" });

    // April: room in the month, but the day's marketing share (80 % of 2 = 1) is used.
    vi.setSystemTime(new Date("2026-04-01T00:10:00.000Z"));
    await alreadySent(vendor, 1);
    const [other] = await queue(vendor, "sequence_email", 1);
    expect(await dispatchEmailDelivery(other!)).toEqual({ status: "deferred_daily_limit" });
    const tomorrow = new Date("2026-04-01T16:00:00.000Z"); // Taiwan midnight
    expect((await rowsOf([id!]))[0]).toMatchObject({ nextAttemptAt: tomorrow, lastErrorCode: `daily_limit_deferred:monthly_limit_deferred:${heldSince}` });

    // Released by the daily limit; the provider fails once.
    vi.setSystemTime(new Date("2026-04-01T16:30:00.000Z"));
    const releasedAt = Date.now();
    provider.send.mockRejectedValueOnce(new TransactionalEmailError("network"));
    expect(await dispatchEmailDelivery(id!)).toEqual({ status: "failed", errorCode: "network" });
    const released = `monthly_limit_released:${releasedAt}:${heldSince}`;
    expect((await rowsOf([id!]))[0]).toMatchObject({ status: "failed", lastErrorCode: `${released}:network` });

    // The month fills up before the retry: held again, still counted from the first hold.
    await alreadySent(vendor, 2);
    vi.setSystemTime(new Date("2026-04-01T17:00:00.000Z"));
    expect(await dispatchEmailDelivery(id!)).toEqual({ status: "deferred_monthly_limit" });
    expect((await rowsOf([id!]))[0]).toMatchObject({ status: "failed", attemptCount: 1, lastErrorCode: `monthly_limit_deferred:${heldSince}:network` });
    vi.setSystemTime(new Date("2026-04-05T03:00:00.001Z"));
    expect(await dispatchEmailDelivery(id!)).toEqual({ status: "expired_monthly_limit" });
  });

  it("retries a released e-mail after the 7 days and after a manual requeue, as long as there is room", async () => {
    at("2026-04-10T03:00:00.000Z");
    const vendor = await createVendor(5);
    const [retry, manual] = await queue(vendor, "sequence_email", 2);
    const marker = `monthly_limit_released:${Date.now() - HOUR}:${Date.now() - 8 * DAY}`;
    const createdAt = new Date(Date.now() - 8 * DAY);
    await getDb().emailDelivery.update({ where: { id: retry! }, data: { createdAt, status: "failed", attemptCount: 1, lastErrorCode: `${marker}:network` } });
    await getDb().emailDelivery.update({ where: { id: manual! }, data: { createdAt, status: "exhausted", attemptCount: 5, nextAttemptAt: null, lastErrorCode: `${marker}:network` } });
    expect(await dispatchEmailDelivery(retry!)).toEqual({ status: "sent" });
    await expect(requeueEmailDelivery({ vendorId: vendor.id, deliveryId: manual!, actorId: "member-1", actorLabel: "owner" })).resolves.toEqual({ status: "requeued", previousStatus: "exhausted" });
    expect((await rowsOf([manual!]))[0]).toMatchObject({ status: "queued", lastErrorCode: marker });
    expect(await dispatchEmailDelivery(manual!)).toEqual({ status: "sent" });
  });

  it("audits the held backlog it ends when it lets the rest go (A22-02 recheck NIT-N1)", async () => {
    at("2026-03-24T12:00:00.000Z");
    const vendor = await createVendor(1);
    await alreadySent(vendor, 1);
    const old = await queue(vendor, "sequence_email", 2);
    expect(await dispatchEmailDelivery(old[0]!)).toEqual({ status: "deferred_monthly_limit" });
    // 6 days 12 hours later: still held, not ended.
    vi.setSystemTime(new Date("2026-03-31T00:00:00.000Z"));
    const [newer] = await queue(vendor, "sequence_email", 1);
    expect(await dispatchEmailDelivery(newer!)).toEqual({ status: "deferred_monthly_limit" });
    // April: the newer one is sent; the old ones, held for more than 7 days, end, and the audit says so.
    vi.setSystemTime(new Date("2026-04-01T00:30:00.000Z"));
    expect(await dispatchEmailDelivery(newer!)).toEqual({ status: "sent" });
    expect(await statusesOf(old)).toEqual(["suppressed", "suppressed"]);
    const audit = await getDb().auditLog.findMany({ where: { vendorId: vendor.id, action: "email_delivery_expired_monthly_limit" } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ targetId: newer, after: { rows: 2, limit: 1, usedThisMonth: 0 } });
  });

  it("marks the rest of the backlog in SQL exactly as it marks one row", async () => {
    at("2026-03-10T03:00:00.000Z");
    const now = new Date();
    const since = now.getTime() - DAY;
    const vendor = await createVendor(1);
    await alreadySent(vendor, 1);
    const previous = [
      null,
      "network",
      "daily_limit_deferred",
      "daily_limit_deferred:network",
      `daily_limit_released:${since}`,
      `daily_limit_released:${since}:network`,
      `daily_limit_deferred:daily_limit_released:${since}:network`,
      `monthly_limit_deferred:${since}`,
      `monthly_limit_deferred:${since}:network`,
      `monthly_limit_released:${since + 5}:${since}`,
      `monthly_limit_released:${since + 5}:${since}:stale_delivery_lease`,
      `daily_limit_deferred:monthly_limit_deferred:${since}:network`,
      `daily_limit_deferred:monthly_limit_released:${since + 5}:${since}:network`,
      `monthly_limit_resumed:${since}`,
      `monthly_limit_resumed:${since}:network`,
      `daily_limit_deferred:monthly_limit_resumed:${since}:network`,
      // Review NIT-1: a damaged time longer than 15 digits is not a hold time, in SQL as in TypeScript, and never fails the cast.
      "monthly_limit_deferred:12345678901234567",
      "monthly_limit_released:12345678901234567:1:network",
    ];
    const [first, ...rest] = await queue(vendor, "sequence_email", previous.length + 1);
    for (const [index, id] of rest.entries()) await getDb().emailDelivery.update({ where: { id }, data: { lastErrorCode: previous[index]! } });
    expect(await dispatchEmailDelivery(first!)).toEqual({ status: "deferred_monthly_limit" });
    expect((await rowsOf(rest)).map((row) => row.lastErrorCode)).toEqual(previous.map((code) => monthlyLimitDeferredCode(code, now)));
  });

  it("does not limit a vendor whose newest active plan has no limit, or who never had a plan (review MINOR-3)", async () => {
    at("2026-03-10T03:00:00.000Z");
    const unlimited = await createVendor(null);
    await subscribe(unlimited, 1, { startedAt: new Date("2026-01-01T00:00:00.000Z") });
    await subscribe(unlimited, 0, { startedAt: new Date("2026-02-01T00:00:00.000Z") });
    // Never had a plan: checkouts that were never paid do not count.
    const neverPlan = await createVendor(null);
    await subscribe(neverPlan, 1, { status: "pending_payment" });
    await subscribe(neverPlan, 1, { status: "payment_failed" });
    await subscribe(neverPlan, 1, { status: "payment_superseded" });
    for (const vendor of [unlimited, neverPlan]) {
      await expect(vendorMonthlyEmailLimit(getDb(), vendor.id)).resolves.toBe(0);
      await alreadySent(vendor, 3);
      const [id] = await queue(vendor, "sequence_email", 1);
      expect(await dispatchEmailDelivery(id!)).toEqual({ status: "sent" });
      await expect(loadEmailMonthlyUsage(getDb(), vendor.id)).resolves.toEqual({ used: 4, limit: 0 });
    }
  });

  it("keeps the last plan's limit for a vendor whose plan ended, was refunded or whose renewal failed (review MINOR-3)", async () => {
    at("2026-03-10T03:00:00.000Z");
    const ended = await createVendor(null);
    await subscribe(ended, 2, { status: "ended", startedAt: new Date("2026-01-01T00:00:00.000Z") });
    await subscribe(ended, 1, { status: "ended", startedAt: new Date("2026-02-01T00:00:00.000Z") });
    await subscribe(ended, 0, { status: "payment_failed", startedAt: new Date("2026-03-01T00:00:00.000Z") });
    const refunded = await createVendor(null);
    await subscribe(refunded, 1, { status: "payment_refunded" });
    for (const vendor of [ended, refunded]) {
      await expect(vendorMonthlyEmailLimit(getDb(), vendor.id)).resolves.toBe(1);
      await alreadySent(vendor, 1);
      const [id] = await queue(vendor, "sequence_email", 1);
      expect(await dispatchEmailDelivery(id!)).toEqual({ status: "deferred_monthly_limit" });
      await expect(loadEmailMonthlyUsage(getDb(), vendor.id)).resolves.toEqual({ used: 1, limit: 1 });
    }
    // An active plan decides again.
    await subscribe(refunded, 5, { startedAt: new Date("2026-03-09T00:00:00.000Z") });
    await expect(vendorMonthlyEmailLimit(getDb(), refunded.id)).resolves.toBe(5);
  });

  it("never takes a scheduled or cancelled cheaper plan as the vendor's plan (A22-03)", async () => {
    at("2026-03-10T03:00:00.000Z");
    const nextMonth = new Date("2026-04-01T00:00:00.000Z");
    // The current plan, with a cheaper one booked for next month.
    const active = await createVendor(1);
    await subscribe(active, 5, { status: "scheduled", startedAt: nextMonth });
    // The last plan ended; a newer booking was cancelled, another is still booked.
    const ended = await createVendor(null);
    await subscribe(ended, 2, { status: "ended", startedAt: new Date("2026-02-01T00:00:00.000Z") });
    await subscribe(ended, 0, { status: "schedule_cancelled", startedAt: nextMonth });
    await subscribe(ended, 0, { status: "scheduled", startedAt: nextMonth });
    // Nothing but a cancelled booking: never had a plan.
    const cancelledOnly = await createVendor(null);
    await subscribe(cancelledOnly, 1, { status: "schedule_cancelled", startedAt: nextMonth });

    await expect(vendorMonthlyEmailLimit(getDb(), active.id)).resolves.toBe(1);
    await expect(vendorMonthlyEmailLimit(getDb(), ended.id)).resolves.toBe(2);
    await expect(vendorMonthlyEmailLimit(getDb(), cancelledOnly.id)).resolves.toBe(0);
    await alreadySent(active, 1);
    await alreadySent(ended, 2);
    await alreadySent(cancelledOnly, 3);
    await expect(vendorsAtMonthlyEmailLimit(getDb(), [active.id, ended.id, cancelledOnly.id], new Date()))
      .resolves.toEqual(new Set([active.id, ended.id]));
  });

  it("counts the 7 days only while the limit really holds: the backlog is released at the first check with room (review MINOR-1)", async () => {
    at("2026-03-25T12:00:00.000Z");
    const heldSince = ms("2026-03-25T12:00:00.000Z");
    const vendor = await createVendor(2);
    await alreadySent(vendor, 2);
    const ids = await queue(vendor, "sequence_email", 4);
    await getDb().emailDelivery.update({ where: { id: ids[3]! }, data: { status: "failed", attemptCount: 1, lastErrorCode: "network" } });
    expect(await dispatchEmailDelivery(ids[0]!)).toEqual({ status: "deferred_monthly_limit" });

    // April: room again. The first check sends one and lets the rest of the backlog go.
    vi.setSystemTime(new Date("2026-04-01T00:30:00.000Z"));
    expect(await dispatchEmailDelivery(ids[0]!)).toEqual({ status: "sent" });
    expect((await rowsOf(ids.slice(1))).map((row) => [row.status, row.lastErrorCode])).toEqual([
      ["queued", `monthly_limit_resumed:${heldSince}`],
      ["queued", `monthly_limit_resumed:${heldSince}`],
      ["failed", `monthly_limit_resumed:${heldSince}:network`],
    ]);
    // It goes out by itself: no manual requeue while it waits its turn.
    const search = await loadEmailDeliverySearchResult(vendor.id, { query: ids[3]!, status: "ALL", trigger: "ALL", page: 1 });
    expect(search.items[0]).toMatchObject({ id: ids[3], canRetry: false });
    // Released mail waits to be sent, so the delayed-step worker counts it.
    expect(await countPendingSequenceEmails(getDb(), vendor.id, new Date())).toBe(3);

    // More than 7 days after the first hold and 36 hours after it was let go: still sent,
    // neither the 7 days nor the 6-hour rule count the time it waited its turn.
    vi.setSystemTime(new Date("2026-04-02T13:00:00.000Z"));
    expect(await dispatchEmailDelivery(ids[1]!)).toEqual({ status: "sent" });
    expect(sequenceSnapshot.check.mock.calls.at(-1)![0]).toMatchObject({ id: ids[1], createdAt: new Date("2026-04-02T13:00:00.000Z") });
    // The month is full again: a let-go e-mail the limit would hold once more, first held more
    // than 7 days ago, ends at once, with the rest of the backlog that old.
    expect(await dispatchEmailDelivery(ids[2]!)).toEqual({ status: "expired_monthly_limit" });
    expect(await statusesOf(ids)).toEqual(["sent", "sent", "suppressed", "suppressed"]);
  });
});
