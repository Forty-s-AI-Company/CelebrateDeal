import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// F-4 PR 2 (docs/product/delayed-steps-design.md §8): delayed steps of
// automation rules on the disposable PostgreSQL database. The registration and
// booking events go through the real dispatchAutomationEvent, the steps
// through the real worker (processDueDelayedStepRuns) and the merchant changes
// through the real Server Actions; only the session, CSRF, Next.js, e-mail
// provider and monitoring boundaries are synthetic.
const runtime = vi.hoisted(() => ({
  actor: null as null | { user: { id: string }; vendor: { id: string; betaFeatureGrants?: string[] }; member: { role: string } },
  projectId: "",
}));
const monitoring = vi.hoisted(() => ({ captureOperationalError: vi.fn() }));
const provider = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: monitoring.captureOperationalError }));
vi.mock("@/lib/email-delivery-immediate", () => ({ scheduleImmediateEmailDispatch: vi.fn() }));
vi.mock("@/lib/email", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/email")>()), sendTransactionalEmail: provider.send }));
vi.mock("next/navigation", () => ({ redirect: (url: string): never => { throw new Error(`redirect:${url}`); } }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));
vi.mock("@/lib/auth", () => ({
  requireVendorManagerMember: async () => {
    if (!runtime.actor) throw new Error("redirect:/login");
    return { auth: {}, ...runtime.actor };
  },
  // The funnel editor's automation panel (funnel-automation-service.ts).
  requireVendorManagerContext: async () => {
    if (!runtime.actor) throw new Error("redirect:/login");
    return { auth: { user: runtime.actor.user, member: { id: "member", role: runtime.actor.member.role } }, vendor: runtime.actor.vendor };
  },
}));
vi.mock("@/lib/sales-project-scope", () => ({ requireEditableSalesProjectScope: async () => ({ projectId: runtime.projectId }) }));

import {
  createAutomationRuleStepAction,
  deleteAutomationRuleAction,
  deleteAutomationRuleStepAction,
  toggleAutomationRuleAction,
  updateAutomationRuleStepAction,
} from "@/app/actions/automation-actions";
import { POST as unsubscribe } from "@/app/api/email/unsubscribe/route";
import {
  AUTOMATION_STEP_MAX_DELAY_MINUTES,
  AUTOMATION_STEP_MIN_DELAY_MINUTES,
  createAutomationRuleStep,
  deleteAutomationRuleStep,
  dueAutomationRunsWithoutEmail,
  EMAIL_FREE_SCAN_LIMIT,
  MAX_AUTOMATION_RULE_STEPS,
  runDelayedStepWorker as processDueDelayedStepRuns,
  updateAutomationRuleStep,
} from "@/lib/automation-delayed-steps";
import { processDueDelayedStepRuns as sequenceOnlyWorker } from "@/lib/delayed-step-runs";
import { AUTOMATION_STEP_EMAIL_TRIGGER } from "@/lib/automation-email-trigger";
import {
  automationCustomerKeyHash,
  automationStepExecutionLogId,
  dispatchAutomationEvent,
  type AutomationEvent,
} from "@/lib/automation-workflow";
import { getDb } from "@/lib/db";
import {
  DELAYED_STEP_LEASE_MS,
  DELAYED_STEP_MAX_ATTEMPTS,
  DELAYED_STEP_STALE_AFTER_MS,
  isCurrentAutomationStepEmailDelivery,
  SEQUENCE_EMAIL_DISPATCH_LIMIT,
  SEQUENCE_EMAIL_SEND_STALE_MS,
} from "@/lib/delayed-step-runs";
import { dispatchEmailDelivery, isCurrentEmailDeliverySnapshot, processDueSequenceEmailDeliveries } from "@/lib/email-delivery";
import { createEmailRecipientHash, createEmailUnsubscribeToken, protectEmailDeliveryPayload, revealEmailDeliveryPayload } from "@/lib/email-delivery-pii";
import { protectLineOfficialAccountCredentials } from "@/lib/line-credentials";
import { setFunnelAutomationRuleEnabled } from "@/lib/funnel-automation-service";
import { recordLiveRegistrationAttendance } from "@/lib/live-registration-attendance";

const db = getDb();
const APP_URL = "https://automation-steps.example.test";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const createdVendorIds: string[] = [];

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "automation-steps-disposable-secret-longer-than-thirty-two-bytes");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", APP_URL);
  // Synthetic provider settings: the worker only checks that they exist.
  vi.stubEnv("RESEND_API_KEY", "re_synthetic_automation_steps");
  vi.stubEnv("EMAIL_FROM", "CelebrateDeal <no-reply@example.test>");
  provider.send.mockReset();
  provider.send.mockResolvedValue({ id: "synthetic-provider-message" });
  monitoring.captureOperationalError.mockClear();
  runtime.actor = null;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await db.vendor.deleteMany({ where: { id: { in: createdVendorIds.splice(0) } } });
  vi.unstubAllEnvs();
});

const TAG_ACTION = { type: "add_customer_tag", tag: "第二天" };
const EMAIL_ACTION = { type: "send_email_notification", template: "repurchase_followup" };

async function tenant(options: { line?: boolean; grant?: boolean } = {}) {
  const suffix = randomUUID().slice(0, 12);
  const vendor = await db.vendor.create({
    data: {
      name: `延遲步驟商家 ${suffix}`,
      slug: `automation-steps-${suffix}`,
      email: `merchant-${suffix}@example.test`,
      // Closed beta (review M3): every test vendor holds the grant unless a test says otherwise.
      betaFeatureGrants: options.grant === false ? [] : ["automation_delayed_steps"],
    },
  });
  createdVendorIds.push(vendor.id);
  const form = await db.registrationForm.create({
    data: { vendorId: vendor.id, name: "報名表", slug: `steps-form-${suffix}`, headline: "報名", fields: [{ key: "email", label: "Email", type: "email", required: true }] },
  });
  const product = await db.product.create({
    data: { vendorId: vendor.id, name: "回購商品", slug: `steps-product-${suffix}`, priceCents: 100_000, isActive: true },
  });
  const consultation = await db.consultationEvent.create({
    data: { vendorId: vendor.id, title: "1 對 1 諮詢", weeklySchedule: {}, intakeFormFields: [] },
  });
  if (options.line) {
    await db.lineOfficialAccount.create({
      data: {
        vendorId: vendor.id,
        ...protectLineOfficialAccountCredentials(vendor.id, {
          messagingChannelId: "2000123456",
          messagingChannelSecret: "synthetic-messaging-secret-1234567890",
          messagingAccessToken: "synthetic-access-token-with-at-least-thirty-two-chars",
          loginChannelId: null,
          loginChannelSecret: null,
        }),
      },
    });
  }
  return { vendor, form, product, consultation };
}

type Tenant = Awaited<ReturnType<typeof tenant>>;

async function rule(t: Tenant, options: { trigger?: string; actions?: unknown[]; isActive?: boolean; condition?: unknown } = {}) {
  return db.automationRule.create({
    data: {
      vendorId: t.vendor.id,
      name: `規則 ${randomUUID().slice(0, 6)}`,
      trigger: options.trigger ?? "form_registered",
      condition: (options.condition ?? { type: "always" }) as Prisma.InputJsonValue,
      actions: (options.actions ?? [{ type: "add_customer_tag", tag: "報名" }]) as Prisma.InputJsonArray,
      isActive: options.isActive ?? true,
    },
  });
}

async function step(t: Tenant, ruleId: string, delayMinutes: number, actions: unknown[] = [TAG_ACTION], isActive = true) {
  return db.automationRuleStep.create({
    data: {
      vendorId: t.vendor.id,
      ruleId,
      delayMinutes,
      condition: { type: "always" } as Prisma.InputJsonValue,
      actions: actions as Prisma.InputJsonArray,
      isActive,
    },
  });
}

async function registration(t: Tenant, options: { verified?: boolean; email?: string } = {}) {
  const verified = options.verified ?? true;
  return db.formSubmission.create({
    data: {
      formId: t.form.id,
      name: "王小明",
      email: options.email ?? `lead-${randomUUID().slice(0, 8)}@example.test`,
      verificationStatus: verified ? "VERIFIED" : "UNVERIFIED",
      verifiedAt: verified ? new Date() : null,
    },
  });
}

/** Each booking gets its own start: (vendorId, eventId, startTime) is unique and Date.now() can repeat within a millisecond. */
let bookingSeq = 0;
async function booking(t: Tenant, email = `client-${randomUUID().slice(0, 8)}@example.test`) {
  const start = new Date(Date.now() + 3 * DAY + bookingSeq++ * MINUTE);
  return db.consultationBooking.create({
    data: {
      vendorId: t.vendor.id,
      eventId: t.consultation.id,
      startTime: start,
      endTime: new Date(start.getTime() + 30 * MINUTE),
      clientName: "林小姐",
      clientEmail: email,
      clientPhone: "0912000000",
      meetingUrl: "https://meet.example.test/room",
    },
  });
}

function registered(t: Tenant, submission: { id: string; email: string }, vendorId = t.vendor.id): Promise<Array<{ ruleId: string; status: string }>> {
  const event: AutomationEvent = {
    vendorId,
    eventId: `form-registered:${submission.id}`,
    trigger: "form_registered",
    subjectType: "buyer_registration",
    subjectId: submission.id,
    subjectKeyHash: automationCustomerKeyHash(vendorId, submission.email),
    recipientEmail: submission.email,
  };
  return dispatchAutomationEvent(db, event);
}

function booked(t: Tenant, row: { id: string; clientEmail: string }, trigger: "consultation_booked" | "consultation_no_show" = "consultation_booked") {
  return dispatchAutomationEvent(db, {
    vendorId: t.vendor.id,
    eventId: `${trigger}:${row.id}`,
    trigger,
    subjectType: "buyer_registration",
    subjectId: row.id,
    subjectKeyHash: automationCustomerKeyHash(t.vendor.id, row.clientEmail),
    recipientEmail: row.clientEmail,
    consultationUrl: "https://meet.example.test/room",
  });
}

function runsOf(t: Tenant) {
  return db.delayedStepRun.findMany({ where: { vendorId: t.vendor.id }, orderBy: { createdAt: "asc" } });
}

async function onlyRun(t: Tenant) {
  const runs = await runsOf(t);
  expect(runs).toHaveLength(1);
  return runs[0]!;
}

function stepMails(t: Tenant) {
  return db.emailDelivery.findMany({ where: { vendorId: t.vendor.id, trigger: AUTOMATION_STEP_EMAIL_TRIGGER }, orderBy: { createdAt: "asc" } });
}

/** One job round for this vendor: the step e-mails already queued count as sent first (as the round's dispatch would). */
async function work(t: Tenant, now: Date) {
  await db.emailDelivery.updateMany({
    where: { vendorId: t.vendor.id, trigger: AUTOMATION_STEP_EMAIL_TRIGGER, status: { in: ["queued", "failed"] } },
    data: { status: "sent", sentAt: new Date(), nextAttemptAt: null },
  });
  return processDueDelayedStepRuns({ now, vendorId: t.vendor.id });
}

const after = (anchor: Date, offsetMs: number) => new Date(anchor.getTime() + offsetMs);

describe("觸發：事件發生時建立 run", () => {
  it("creates one run per rule and event after the immediate actions, with references only", async () => {
    const t = await tenant();
    const r = await rule(t);
    await step(t, r.id, 1_440);
    await step(t, r.id, 60);
    const lead = await registration(t, { email: "Lead.Steps@Example.test" });
    await expect(registered(t, lead)).resolves.toEqual([{ ruleId: r.id, status: "completed" }]);
    const log = await db.automationExecutionLog.findFirstOrThrow({ where: { vendorId: t.vendor.id, ruleId: r.id } });
    const run = await onlyRun(t);
    expect(run).toMatchObject({
      automationRuleId: r.id,
      emailSequenceId: null,
      sourceExecutionLogId: log.id,
      formSubmissionId: lead.id,
      consultationBookingId: null,
      subjectKeyHash: automationCustomerKeyHash(t.vendor.id, lead.email),
      recipientHash: null,
      status: "active",
      cursorDelayMinutes: -1,
      anchorAt: log.createdAt,
      nextRunAt: after(log.createdAt, 60 * MINUTE),
    });
    // The immediate tag was written before the run; the run holds no address.
    await expect(db.customerTagAssignment.count({ where: { vendorId: t.vendor.id, tag: "報名" } })).resolves.toBe(1);
    expect(JSON.stringify(run)).not.toContain(lead.email);

    // A replay of the same event (same execution) never creates a second run.
    await expect(registered(t, lead)).resolves.toEqual([{ ruleId: r.id, status: "duplicate" }]);
    await expect(runsOf(t)).resolves.toHaveLength(1);
    // A first attempt whose run could not be written gets it from the replay.
    await db.delayedStepRun.deleteMany({ where: { vendorId: t.vendor.id } });
    await registered(t, lead);
    await expect(onlyRun(t)).resolves.toMatchObject({ sourceExecutionLogId: log.id, anchorAt: log.createdAt });
  });

  it("creates no run for a rule without active steps", async () => {
    const t = await tenant();
    const noSteps = await rule(t);
    const inactiveOnly = await rule(t);
    await step(t, inactiveOnly.id, 60, [TAG_ACTION], false);
    const lead = await registration(t);
    await registered(t, lead);
    await expect(db.automationExecutionLog.count({ where: { vendorId: t.vendor.id, ruleId: { in: [noSteps.id, inactiveOnly.id] } } })).resolves.toBe(2);
    await expect(runsOf(t)).resolves.toEqual([]);
  });

  /** A form_no_show rule with one step, its Live and a registrant whose no-show event started a run (Q-11). */
  async function noShowRun(options: { replayEnabled?: boolean } = {}) {
    const t = await tenant();
    // Closed beta (review M-1): the worker stops form_no_show runs without this grant.
    await db.vendor.update({ where: { id: t.vendor.id }, data: { betaFeatureGrants: ["automation_delayed_steps", "automation_form_no_show"] } });
    const video = await db.video.create({ data: { vendorId: t.vendor.id, title: "預錄影片", videoUrl: "https://media.example.test/steps-no-show.mp4", durationSec: 600, status: "ready", sourceType: "url" } });
    const live = await db.live.create({ data: { vendorId: t.vendor.id, title: "缺席直播", slug: `steps-no-show-${randomUUID().slice(0, 12)}`, scheduledAt: new Date(Date.now() - DAY), status: "ended", formId: t.form.id, videoId: video.id, replayEnabled: options.replayEnabled ?? true } });
    const r = await rule(t, { trigger: "form_no_show" });
    await step(t, r.id, 60, [{ type: "add_customer_tag", tag: "缺席隔天" }, { type: "send_email_notification", template: "webinar_replay" }]);
    const lead = await registration(t);
    await db.formSubmission.update({ where: { id: lead.id }, data: { liveId: live.id } });
    await dispatchAutomationEvent(db, {
      vendorId: t.vendor.id,
      eventId: `form-no-show:${lead.id}:live-${live.scheduledAt.getTime()}`,
      trigger: "form_no_show",
      subjectType: "buyer_registration",
      subjectId: lead.id,
      subjectKeyHash: automationCustomerKeyHash(t.vendor.id, lead.email),
      recipientEmail: lead.email,
    });
    const run = await onlyRun(t);
    return { t, live, r, lead, run, due: after(run.anchorAt, 61 * MINUTE) };
  }

  it("starts a form_no_show rule's run on the registration and runs its step with the Live's page as the webinar link (Q-11)", async () => {
    const { t, live, r, lead, run, due } = await noShowRun();
    expect(run).toMatchObject({ automationRuleId: r.id, formSubmissionId: lead.id, consultationBookingId: null });
    await expect(work(t, due)).resolves.toEqual([{ runId: run.id, status: "executed", emailsQueued: 1 }]);
    const delivery = await db.emailDelivery.findFirstOrThrow({ where: { vendorId: t.vendor.id, trigger: AUTOMATION_STEP_EMAIL_TRIGGER } });
    const { subject, body } = revealEmailDeliveryPayload(delivery.payloadEncryptedEnvelope, { vendorId: t.vendor.id, deliveryId: delivery.id });
    expect(subject).toBe("錯過直播了嗎？回放在這裡");
    expect(body).toContain(`${APP_URL}/live/${live.slug}`);
    expect(body).toContain("如果你已經看過這場直播，請忽略這封信。");
    expect(body).not.toContain("諮詢");
  });

  it("skips a form_no_show step's replay e-mail without an open replay, and runs its other actions (review m-5)", async () => {
    const { t, run, due } = await noShowRun({ replayEnabled: false });
    await expect(work(t, due)).resolves.toEqual([{ runId: run.id, status: "executed" }]);
    const log = await db.automationExecutionLog.findFirstOrThrow({ where: { vendorId: t.vendor.id, eventId: { startsWith: "delayed-step:" } }, select: { status: true, actionResults: true } });
    expect(log.status).toBe("completed");
    expect(JSON.stringify(log.actionResults)).toContain('"reason":"replay_unavailable"');
    await expect(db.emailDelivery.count({ where: { vendorId: t.vendor.id, trigger: AUTOMATION_STEP_EMAIL_TRIGGER } })).resolves.toBe(0);
    await expect(db.customerTagAssignment.count({ where: { vendorId: t.vendor.id, tag: "缺席隔天" } })).resolves.toBe(1);
  });

  it("stops a form_no_show run once the registrant watched after it started (review m-7), but not for a watch before it", async () => {
    const watchedBefore = await noShowRun();
    await recordLiveRegistrationAttendance({ vendorId: watchedBefore.t.vendor.id, liveId: watchedBefore.live.id, formSubmissionId: watchedBefore.lead.id, now: new Date(watchedBefore.run.anchorAt.getTime() - MINUTE) });
    await expect(work(watchedBefore.t, watchedBefore.due)).resolves.toEqual([{ runId: watchedBefore.run.id, status: "executed", emailsQueued: 1 }]);

    const watchedAfter = await noShowRun();
    await recordLiveRegistrationAttendance({ vendorId: watchedAfter.t.vendor.id, liveId: watchedAfter.live.id, formSubmissionId: watchedAfter.lead.id, now: new Date(watchedAfter.run.anchorAt.getTime() + MINUTE) });
    await expect(work(watchedAfter.t, watchedAfter.due)).resolves.toEqual([{ runId: watchedAfter.run.id, status: "cancelled", cancelReason: "subject_gone" }]);
    await expect(db.emailDelivery.count({ where: { vendorId: watchedAfter.t.vendor.id } })).resolves.toBe(0);
  });

  it("refuses to add or change the steps of a watch rule with an old watch-seconds condition (condition_unsupported), even with every grant, but still deletes one (#651 review MINOR-5, re-review NIT)", async () => {
    const t = await tenant();
    await db.vendor.update({ where: { id: t.vendor.id }, data: { betaFeatureGrants: ["automation_delayed_steps", "automation_watch_progress", "automation_watch_duration"] } });
    const input = { delayMinutes: 120, condition: { type: "always" }, actions: [TAG_ACTION], isActive: true };
    for (const [trigger, legacy, current] of [
      ["viewer_watch_progress", { type: "watch_seconds_gte", seconds: 600 }, { type: "watch_percent_gte", percent: 50 }],
      ["webinar_attended_duration_gte", { type: "watch_seconds_gte_and_not_purchased", seconds: 1_800 }, { type: "watch_minutes_gte", minutes: 15 }],
    ] as const) {
      const old = await rule(t, { trigger, condition: legacy, isActive: false });
      const existing = await step(t, old.id, 60);
      await expect(createAutomationRuleStep({ linePushAllowed: true, vendorId: t.vendor.id, ruleId: old.id, step: input })).resolves.toEqual({ ok: false, code: "condition_unsupported" });
      await expect(updateAutomationRuleStep({ linePushAllowed: true, vendorId: t.vendor.id, ruleId: old.id, stepId: existing.id, step: input })).resolves.toEqual({ ok: false, code: "condition_unsupported" });
      await expect(db.automationRuleStep.findMany({ where: { ruleId: old.id }, select: { id: true, delayMinutes: true } })).resolves.toEqual([{ id: existing.id, delayMinutes: 60 }]);
      await expect(deleteAutomationRuleStep({ vendorId: t.vendor.id, ruleId: old.id, stepId: existing.id })).resolves.toMatchObject({ ok: true });
      // The same trigger with the condition it runs takes steps.
      const runnable = await rule(t, { trigger, condition: current });
      await expect(createAutomationRuleStep({ linePushAllowed: true, vendorId: t.vendor.id, ruleId: runnable.id, step: input })).resolves.toMatchObject({ ok: true });
    }
  });

  it("refuses to add or change a form_no_show rule's steps without its closed-beta grant, but still deletes one (re-review MINOR-3)", async () => {
    const t = await tenant();
    // automation_delayed_steps only: no automation_form_no_show.
    const r = await rule(t, { trigger: "form_no_show" });
    const existing = await step(t, r.id, 60);
    const input = { delayMinutes: 120, condition: { type: "always" }, actions: [TAG_ACTION], isActive: true };
    await expect(createAutomationRuleStep({ linePushAllowed: true, vendorId: t.vendor.id, ruleId: r.id, step: input })).resolves.toEqual({ ok: false, code: "trigger_unavailable" });
    await expect(updateAutomationRuleStep({ linePushAllowed: true, vendorId: t.vendor.id, ruleId: r.id, stepId: existing.id, step: input })).resolves.toEqual({ ok: false, code: "trigger_unavailable" });
    await expect(db.automationRuleStep.findMany({ where: { ruleId: r.id }, select: { id: true, delayMinutes: true } })).resolves.toEqual([{ id: existing.id, delayMinutes: 60 }]);
    await expect(deleteAutomationRuleStep({ vendorId: t.vendor.id, ruleId: r.id, stepId: existing.id })).resolves.toMatchObject({ ok: true });
    await expect(db.automationRuleStep.count({ where: { ruleId: r.id } })).resolves.toBe(0);
    // With the grant the same changes go through.
    await db.vendor.update({ where: { id: t.vendor.id }, data: { betaFeatureGrants: ["automation_delayed_steps", "automation_form_no_show"] } });
    await expect(createAutomationRuleStep({ linePushAllowed: true, vendorId: t.vendor.id, ruleId: r.id, step: input })).resolves.toMatchObject({ ok: true });
  });

  it("stops a form_no_show run once the vendor's closed-beta grant is closed (review M-1)", async () => {
    const { t, run, due } = await noShowRun();
    await db.vendor.update({ where: { id: t.vendor.id }, data: { betaFeatureGrants: ["automation_delayed_steps"] } });
    await expect(work(t, due)).resolves.toEqual([{ runId: run.id, status: "cancelled", cancelReason: "definition_paused" }]);
  });

  it("starts a booking's run and keeps the request outcome when writing the run fails", async () => {
    const t = await tenant();
    const r = await rule(t, { trigger: "consultation_booked" });
    await step(t, r.id, 120);
    const row = await booking(t);
    await booked(t, row);
    await expect(onlyRun(t)).resolves.toMatchObject({ automationRuleId: r.id, consultationBookingId: row.id, formSubmissionId: null });

    const other = await booking(t);
    const realTransaction = db.$transaction.bind(db);
    vi.spyOn(db, "$transaction")
      // A2-08: a request-path trigger claims its execution in its own short transaction first.
      .mockImplementationOnce(realTransaction as never)
      .mockRejectedValueOnce(new Error("synthetic run write failure"));
    await expect(booked(t, other)).resolves.toEqual([{ ruleId: r.id, status: "completed" }]);
    expect(monitoring.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), { source: "automation_delayed_steps", operation: "start_run" }, undefined);
    await expect(db.delayedStepRun.count({ where: { vendorId: t.vendor.id, consultationBookingId: other.id } })).resolves.toBe(0);
  });

  it("never starts a run for another tenant's registration or booking", async () => {
    const a = await tenant();
    const b = await tenant();
    const r = await rule(a);
    await step(a, r.id, 60);
    const bLead = await registration(b);
    // A's rule with an event that names B's registration: the subject is not A's.
    await registered(a, bLead, a.vendor.id);
    await expect(runsOf(a)).resolves.toEqual([]);
    await expect(runsOf(b)).resolves.toEqual([]);
    const ra = await rule(a, { trigger: "consultation_booked" });
    await step(a, ra.id, 60);
    const bBooking = await booking(b);
    await booked(a, bBooking);
    await expect(runsOf(a)).resolves.toEqual([]);
    // The composite foreign keys refuse a run that mixes tenants even when written directly.
    const log = await db.automationExecutionLog.findFirstOrThrow({ where: { vendorId: a.vendor.id, ruleId: ra.id } });
    await expect(db.delayedStepRun.create({
      data: { vendorId: a.vendor.id, automationRuleId: ra.id, sourceExecutionLogId: log.id, consultationBookingId: bBooking.id, subjectKeyHash: "k", anchorAt: new Date(), nextRunAt: new Date() },
    })).rejects.toMatchObject({ code: "P2003" });
    await expect(db.delayedStepRun.create({
      data: { vendorId: b.vendor.id, automationRuleId: ra.id, sourceExecutionLogId: log.id, consultationBookingId: bBooking.id, subjectKeyHash: "k", anchorAt: new Date(), nextRunAt: new Date() },
    })).rejects.toMatchObject({ code: "P2003" });
  });
});

describe("worker：到點執行", () => {
  it("runs a registration's step N hours after the event: re-reads the recipient, logs it once, queues the e-mail on the sequence quota", async () => {
    const t = await tenant();
    const r = await rule(t);
    const first = await step(t, r.id, 60, [TAG_ACTION, EMAIL_ACTION]);
    const second = await step(t, r.id, 1_440, [{ type: "add_customer_tag", tag: "第三天" }]);
    const lead = await registration(t);
    await registered(t, lead);
    const run = await onlyRun(t);
    // Not yet due.
    await expect(work(t, after(run.anchorAt, 59 * MINUTE))).resolves.toEqual([]);
    // Due: one step, its log, tag and e-mail.
    await expect(work(t, after(run.anchorAt, 61 * MINUTE))).resolves.toEqual([{ runId: run.id, status: "executed", emailsQueued: 1 }]);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({
      status: "active", cursorDelayMinutes: 60, nextRunAt: after(run.anchorAt, 1_440 * MINUTE), claimedAt: null, attemptCount: 0,
    });
    const stepLog = await db.automationExecutionLog.findUniqueOrThrow({ where: { id: automationStepExecutionLogId(t.vendor.id, run.id, first.id) } });
    expect(stepLog).toMatchObject({ ruleId: r.id, status: "completed", conditionMatched: true, eventId: `delayed-step:${run.id}:${first.id}`, trigger: "form_registered", subjectKeyHash: run.subjectKeyHash });
    await expect(db.customerTagAssignment.findFirstOrThrow({ where: { vendorId: t.vendor.id, tag: "第二天" } })).resolves.toMatchObject({ sourceExecutionLogId: stepLog.id });
    const [mail] = await stepMails(t);
    expect(mail).toMatchObject({ trigger: "automation_step", status: "queued", sourceTemplateId: "automation_repurchase_followup_v1" });
    const payload = revealEmailDeliveryPayload(mail!.payloadEncryptedEnvelope, { vendorId: t.vendor.id, deliveryId: mail!.id });
    expect(payload.recipientEmail).toBe(lead.email);
    expect(payload.body).toMatch(new RegExp(`退訂：${APP_URL}/unsubscribe\\?token=`, "u"));
    // The job sends it with the sequence e-mails, not with the time-bound mail.
    const sent = await processDueSequenceEmailDeliveries({ limit: 50 });
    expect(sent).toContainEqual({ deliveryId: mail!.id, status: "sent" });

    // The last step completes the run.
    await expect(work(t, after(run.anchorAt, 1_441 * MINUTE))).resolves.toEqual([{ runId: run.id, status: "executed" }]);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ status: "completed", cursorDelayMinutes: 1_440, nextRunAt: null });
    await expect(db.automationExecutionLog.count({ where: { id: automationStepExecutionLogId(t.vendor.id, run.id, second.id) } })).resolves.toBe(1);
    await expect(work(t, after(run.anchorAt, 3 * DAY))).resolves.toEqual([]);
  });

  it("leaves automation runs alone in a worker round without the automation processor", async () => {
    const t = await tenant();
    const r = await rule(t);
    await step(t, r.id, 60);
    await registered(t, await registration(t));
    const run = await onlyRun(t);
    await expect(sequenceOnlyWorker({ now: after(run.anchorAt, 2 * DAY), vendorId: t.vendor.id })).resolves.toEqual([]);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ status: "active", cursorDelayMinutes: -1, attemptCount: 0, claimedAt: null });
  });

  it("runs at most one step per round and skips a step more than 24 hours late without running it", async () => {
    const t = await tenant();
    const r = await rule(t);
    const s1 = await step(t, r.id, 60, [{ type: "add_customer_tag", tag: "一" }]);
    const s2 = await step(t, r.id, 120, [{ type: "add_customer_tag", tag: "二" }]);
    const s3 = await step(t, r.id, 3 * 1_440, [{ type: "add_customer_tag", tag: "三" }]);
    const lead = await registration(t);
    await registered(t, lead);
    const run = await onlyRun(t);
    // Both s1 and s2 are due: only s1 this round.
    await expect(work(t, after(run.anchorAt, 3 * HOUR))).resolves.toEqual([{ runId: run.id, status: "executed" }]);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ cursorDelayMinutes: 60 });
    // The job stalls: s2 is now more than a day late and is skipped in bulk, without a log.
    const late = after(run.anchorAt, 2 * HOUR + DELAYED_STEP_STALE_AFTER_MS + MINUTE);
    await expect(work(t, late)).resolves.toEqual([]);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ cursorDelayMinutes: 120, nextRunAt: after(run.anchorAt, 3 * DAY) });
    await expect(db.automationExecutionLog.count({ where: { id: automationStepExecutionLogId(t.vendor.id, run.id, s2.id) } })).resolves.toBe(0);
    await expect(db.customerTagAssignment.count({ where: { vendorId: t.vendor.id, tag: "二" } })).resolves.toBe(0);
    await expect(work(t, after(run.anchorAt, 3 * DAY + MINUTE))).resolves.toEqual([{ runId: run.id, status: "executed" }]);
    await expect(db.customerTagAssignment.count({ where: { vendorId: t.vendor.id, tag: { in: ["一", "三"] } } })).resolves.toBe(2);
    void s1; void s3;
  });

  it("re-evaluates the step's condition now and records an unmatched condition without actions", async () => {
    const t = await tenant();
    const r = await rule(t);
    // A condition of the existing schema that a registration never meets.
    await db.automationRuleStep.create({
      data: { vendorId: t.vendor.id, ruleId: r.id, delayMinutes: 60, condition: { type: "order_amount_gte", amountCents: 100 } as Prisma.InputJsonValue, actions: [TAG_ACTION] as Prisma.InputJsonArray },
    });
    const lead = await registration(t);
    await registered(t, lead);
    const run = await onlyRun(t);
    await expect(work(t, after(run.anchorAt, 61 * MINUTE))).resolves.toEqual([{ runId: run.id, status: "condition_not_met" }]);
    await expect(db.automationExecutionLog.findFirstOrThrow({ where: { vendorId: t.vendor.id, eventId: { startsWith: "delayed-step:" } } })).resolves.toMatchObject({ status: "skipped", conditionMatched: false });
    await expect(db.customerTagAssignment.count({ where: { vendorId: t.vendor.id, tag: "第二天" } })).resolves.toBe(0);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ status: "completed" });
  });

  it("mails a registration only once it is verified, and follows the vendor's unsubscribe list without stopping the run", async () => {
    const t = await tenant();
    const r = await rule(t);
    await step(t, r.id, 60, [EMAIL_ACTION, TAG_ACTION]);
    await step(t, r.id, 120, [EMAIL_ACTION]);
    const lead = await registration(t, { verified: false });
    await registered(t, lead);
    const run = await onlyRun(t);
    await expect(work(t, after(run.anchorAt, 61 * MINUTE))).resolves.toEqual([{ runId: run.id, status: "executed" }]);
    await expect(stepMails(t)).resolves.toEqual([]);
    const firstLog = await db.automationExecutionLog.findFirstOrThrow({ where: { vendorId: t.vendor.id, eventId: { startsWith: "delayed-step:" } } });
    expect(firstLog.actionResults).toMatchObject({ results: expect.arrayContaining([expect.objectContaining({ type: "send_email_notification", status: "skipped", reason: "recipient_unverified" })]) });
    // Verified now, but unsubscribed from this vendor: skipped and recorded, the run goes on.
    await db.formSubmission.update({ where: { id: lead.id }, data: { verificationStatus: "VERIFIED", verifiedAt: new Date() } });
    await db.emailSuppression.create({ data: { vendorId: t.vendor.id, recipientHash: createEmailRecipientHash(lead.email, t.vendor.id), recipientMaskedEmail: "l***@example.test", reason: "recipient_request", source: "unsubscribe_link" } });
    await expect(work(t, after(run.anchorAt, 121 * MINUTE))).resolves.toEqual([{ runId: run.id, status: "executed" }]);
    await expect(stepMails(t)).resolves.toEqual([]);
    const logs = await db.automationExecutionLog.findMany({ where: { vendorId: t.vendor.id, eventId: { startsWith: "delayed-step:" } }, orderBy: { createdAt: "asc" } });
    expect(logs[1]!.actionResults).toMatchObject({ actions: [EMAIL_ACTION], results: [expect.objectContaining({ status: "skipped", reason: "recipient_suppressed" })] });
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ status: "completed" });
  });
});

describe("worker：停止條件", () => {
  async function dueRun(trigger: "form_registered" | "consultation_booked" = "form_registered") {
    const t = await tenant();
    const r = await rule(t, { trigger });
    await step(t, r.id, 60);
    if (trigger === "form_registered") {
      await registered(t, await registration(t));
    } else {
      await booked(t, await booking(t));
    }
    const run = await onlyRun(t);
    return { t, r, run, due: after(run.anchorAt, 61 * MINUTE) };
  }

  it("stops when the rule is switched off, and switching it on again does not revive the run", async () => {
    const { t, r, run, due } = await dueRun();
    await db.automationRule.update({ where: { id: r.id }, data: { isActive: false } });
    await expect(work(t, due)).resolves.toEqual([{ runId: run.id, status: "cancelled", cancelReason: "definition_paused" }]);
    await db.automationRule.update({ where: { id: r.id }, data: { isActive: true } });
    await expect(work(t, due)).resolves.toEqual([]);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ status: "cancelled", nextRunAt: null });
  });

  it("stops when the rule's trigger is no longer offered to merchants", async () => {
    const { t, r, run, due } = await dueRun();
    await db.automationRule.update({ where: { id: r.id }, data: { trigger: "viewer_watch_progress" } });
    await expect(work(t, due)).resolves.toEqual([{ runId: run.id, status: "cancelled", cancelReason: "definition_paused" }]);
  });

  it("stops with subject_gone when the merchant cancelled the booking, and drops the run with a deleted registration", async () => {
    const booked1 = await dueRun("consultation_booked");
    await db.consultationBooking.update({ where: { id: booked1.run.consultationBookingId! }, data: { status: "cancelled" } });
    await expect(work(booked1.t, booked1.due)).resolves.toEqual([{ runId: booked1.run.id, status: "cancelled", cancelReason: "subject_gone" }]);
    const registered1 = await dueRun();
    await db.formSubmission.delete({ where: { id: registered1.run.formSubmissionId! } });
    await expect(runsOf(registered1.t)).resolves.toEqual([]);
    await expect(work(registered1.t, registered1.due)).resolves.toEqual([]);
  });

  it("keeps a suspended vendor's runs without running them", async () => {
    const { t, run, due } = await dueRun();
    await db.vendor.update({ where: { id: t.vendor.id }, data: { suspendedAt: new Date(), suspendedReason: "合成" } });
    await expect(work(t, due)).resolves.toEqual([]);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ status: "active", attemptCount: 0, cursorDelayMinutes: -1 });
    await db.vendor.update({ where: { id: t.vendor.id }, data: { suspendedAt: null, suspendedReason: null } });
    await expect(work(t, due)).resolves.toEqual([{ runId: run.id, status: "executed" }]);
  });

  it("cancels a run as failed after the retry limit", async () => {
    const { t, run, due } = await dueRun();
    await db.delayedStepRun.update({ where: { id: run.id }, data: { attemptCount: DELAYED_STEP_MAX_ATTEMPTS } });
    await expect(work(t, due)).resolves.toEqual([{ runId: run.id, status: "cancelled", cancelReason: "failed" }]);
  });
});

describe("冪等：租約過期重領、兩個 worker 併發", () => {
  it("resumes a step that failed half-way on the same execution log: no voucher, tag, LINE message or e-mail is issued twice", async () => {
    const t = await tenant({ line: true });
    const r = await rule(t);
    const voucher = { type: "issue_repurchase_voucher", productId: t.product.id, discountType: "fixed", discountValue: 10_000, expiresInDays: 3 };
    const line = { type: "line_push", message: "專屬優惠 {{voucher_url}}", buttonLabel: "領取", buttonUrl: "{{voucher_url}}" };
    const s = await step(t, r.id, 60, [voucher, TAG_ACTION, line, EMAIL_ACTION]);
    const lead = await registration(t);
    await db.lineUserIdentity.create({
      data: { vendorId: t.vendor.id, subjectType: "buyer_registration", subjectId: lead.id, lineUserIdHash: createHash("sha256").update(randomUUID()).digest("hex"), lineUserIdEncrypted: "v1.synthetic" },
    });
    await registered(t, lead);
    const run = await onlyRun(t);
    const due = after(run.anchorAt, 61 * MINUTE);
    // The worker dies at the e-mail: voucher, tag and LINE are written, the step fails, the lease stays.
    vi.spyOn(db.emailDelivery, "create").mockRejectedValueOnce(new Error("synthetic crash"));
    await expect(work(t, due)).resolves.toEqual([{ runId: run.id, status: "failed" }]);
    const logId = automationStepExecutionLogId(t.vendor.id, run.id, s.id);
    await expect(db.automationExecutionLog.findUniqueOrThrow({ where: { id: logId } })).resolves.toMatchObject({ status: "failed", errorCode: "action_failed" });
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ cursorDelayMinutes: -1, attemptCount: 1, claimedAt: due });
    // Still leased: not claimable before the lease expires.
    await expect(work(t, after(due, DELAYED_STEP_LEASE_MS - MINUTE))).resolves.toEqual([]);
    // Lease expired: the same step resumes on the same log.
    await expect(work(t, after(due, DELAYED_STEP_LEASE_MS + MINUTE))).resolves.toEqual([{ runId: run.id, status: "executed", emailsQueued: 1 }]);
    await expect(db.automationExecutionLog.findUniqueOrThrow({ where: { id: logId } })).resolves.toMatchObject({ status: "completed" });
    await expect(db.automationVoucherGrant.count({ where: { vendorId: t.vendor.id, sourceExecutionLogId: logId } })).resolves.toBe(1);
    await expect(db.customerTagAssignment.count({ where: { vendorId: t.vendor.id, tag: "第二天" } })).resolves.toBe(1);
    await expect(db.lineDelivery.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(1);
    await expect(stepMails(t)).resolves.toHaveLength(1);

    // A completed step met again (e.g. after a settle that never committed) only moves the cursor.
    await db.delayedStepRun.update({ where: { id: run.id }, data: { status: "active", cursorDelayMinutes: -1, nextRunAt: due, claimedAt: null } });
    await expect(work(t, due)).resolves.toEqual([{ runId: run.id, status: "skipped_already_sent" }]);
    await expect(db.automationVoucherGrant.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(1);
    await expect(db.lineDelivery.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(1);
    await expect(stepMails(t)).resolves.toHaveLength(1);
  });

  it("lets only one of two concurrent workers claim a run", async () => {
    const t = await tenant();
    const r = await rule(t);
    await step(t, r.id, 60, [TAG_ACTION, EMAIL_ACTION]);
    await registered(t, await registration(t));
    const run = await onlyRun(t);
    const due = after(run.anchorAt, 61 * MINUTE);
    const rounds = await Promise.all([processDueDelayedStepRuns({ now: due, vendorId: t.vendor.id }), processDueDelayedStepRuns({ now: due, vendorId: t.vendor.id })]);
    const statuses = rounds.flat().map((result) => result.status);
    expect(statuses.filter((status) => status === "executed")).toHaveLength(1);
    expect(statuses.filter((status) => status !== "executed" && status !== "claimed_elsewhere")).toEqual([]);
    await expect(stepMails(t)).resolves.toHaveLength(1);
    await expect(db.automationExecutionLog.count({ where: { vendorId: t.vendor.id, eventId: { startsWith: "delayed-step:" } } })).resolves.toBe(1);
  });
});

describe("與序列信共用額度", () => {
  async function pendingMails(t: Tenant, count: number, trigger: string) {
    for (let index = 0; index < count; index += 1) {
      const id = `email_${randomUUID().replace(/-/gu, "")}`;
      await db.emailDelivery.create({
        data: {
          id,
          vendorId: t.vendor.id,
          sourceTemplateId: "synthetic",
          trigger,
          ...protectEmailDeliveryPayload({ recipientEmail: `queued-${index}@example.test`, subject: "合成", body: "合成" }, { vendorId: t.vendor.id, deliveryId: id }),
          idempotencyKey: `synthetic/${id}`,
          status: "queued",
          nextAttemptAt: new Date(Date.now() + DAY),
        },
      });
    }
  }

  it("creates step e-mails only into the room the sequence queue leaves, and counts them in that queue", async () => {
    const t = await tenant();
    const r = await rule(t);
    // Two templates that still have content without a link (a link-only body is skipped as no_content, m-6).
    await step(t, r.id, 60, [EMAIL_ACTION, { type: "send_email_notification", template: "consultation_confirmation" }]);
    await registered(t, await registration(t));
    const run = await onlyRun(t);
    const due = after(run.anchorAt, 61 * MINUTE);
    // A full queue (sequence e-mails count too): nothing is claimed.
    await pendingMails(t, SEQUENCE_EMAIL_DISPATCH_LIMIT, "sequence_email");
    await expect(processDueDelayedStepRuns({ now: due, vendorId: t.vendor.id })).resolves.toEqual([]);
    // Room for one, but the step needs two: the lease is given back without using an attempt.
    await db.emailDelivery.deleteMany({ where: { vendorId: t.vendor.id, trigger: "sequence_email" } });
    await pendingMails(t, SEQUENCE_EMAIL_DISPATCH_LIMIT - 1, "sequence_email");
    await expect(processDueDelayedStepRuns({ now: due, vendorId: t.vendor.id })).resolves.toEqual([{ runId: run.id, status: "waiting_capacity" }]);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ status: "active", cursorDelayMinutes: -1, attemptCount: 0, claimedAt: null, nextRunAt: run.nextRunAt });
    // Room for both: both are queued and count against the same queue as sequence e-mails.
    await db.emailDelivery.deleteMany({ where: { vendorId: t.vendor.id, trigger: "sequence_email" } });
    await pendingMails(t, SEQUENCE_EMAIL_DISPATCH_LIMIT - 2, AUTOMATION_STEP_EMAIL_TRIGGER);
    await expect(processDueDelayedStepRuns({ now: due, vendorId: t.vendor.id })).resolves.toEqual([{ runId: run.id, status: "executed", emailsQueued: 2 }]);
    await expect(db.emailDelivery.count({ where: { vendorId: t.vendor.id, trigger: { in: ["sequence_email", AUTOMATION_STEP_EMAIL_TRIGGER] }, status: "queued" } })).resolves.toBe(SEQUENCE_EMAIL_DISPATCH_LIMIT);
  });

  it("supersedes a step e-mail still unsent after six hours and suppresses a blacklisted recipient at send time", async () => {
    await expect(isCurrentAutomationStepEmailDelivery({ trigger: "automation", vendorId: "any", createdAt: new Date(0) }, new Date(), db)).resolves.toBe(true);
    await expect(isCurrentAutomationStepEmailDelivery({ trigger: AUTOMATION_STEP_EMAIL_TRIGGER, vendorId: "any" }, new Date(), db)).resolves.toBe(false);
    const t = await tenant();
    const r = await rule(t);
    await step(t, r.id, 60, [EMAIL_ACTION]);
    const lead = await registration(t);
    await registered(t, lead);
    const run = await onlyRun(t);
    await work(t, after(run.anchorAt, 61 * MINUTE));
    const [mail] = await stepMails(t);
    await expect(isCurrentEmailDeliverySnapshot(mail!, new Date(mail!.createdAt.getTime() + SEQUENCE_EMAIL_SEND_STALE_MS + MINUTE))).resolves.toBe(false);
    await db.emailDelivery.update({ where: { id: mail!.id }, data: { createdAt: new Date(Date.now() - SEQUENCE_EMAIL_SEND_STALE_MS - MINUTE), nextAttemptAt: new Date(Date.now() - MINUTE) } });
    await expect(dispatchEmailDelivery(mail!.id)).resolves.toEqual({ status: "superseded" });
    await expect(db.emailDelivery.findUniqueOrThrow({ where: { id: mail!.id } })).resolves.toMatchObject({ lastErrorCode: "automation_step_superseded" });

    const other = await registration(t);
    await registered(t, other);
    const otherRun = (await runsOf(t)).find((row) => row.formSubmissionId === other.id)!;
    await work(t, after(otherRun.anchorAt, 61 * MINUTE));
    const queued = (await stepMails(t)).find((row) => row.status === "queued")!;
    await db.blacklist.create({ data: { vendorId: t.vendor.id, identifierType: "email", identifier: other.email.toLowerCase(), reason: "合成" } });
    await expect(dispatchEmailDelivery(queued.id)).resolves.toEqual({ status: "suppressed" });
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("does not stop an automation run when the recipient unsubscribes (only its e-mails are skipped)", async () => {
    const t = await tenant();
    const r = await rule(t);
    await step(t, r.id, 60, [EMAIL_ACTION]);
    await step(t, r.id, 120, [TAG_ACTION]);
    const lead = await registration(t);
    await registered(t, lead);
    const run = await onlyRun(t);
    await work(t, after(run.anchorAt, 61 * MINUTE));
    const [mail] = await stepMails(t);
    const request = new Request(`${APP_URL}/api/email/unsubscribe`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: APP_URL },
      body: new URLSearchParams({ token: createEmailUnsubscribeToken(mail!.id) }),
    });
    await unsubscribe(request);
    await expect(db.emailSuppression.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(1);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ status: "active" });
    await expect(work(t, after(run.anchorAt, 121 * MINUTE))).resolves.toEqual([{ runId: run.id, status: "executed" }]);
  });
});

describe("後台：步驟的新增、修改與刪除", () => {
  function form(entries: Record<string, string>) {
    const data = new FormData();
    for (const [key, value] of Object.entries(entries)) data.set(key, value);
    return data;
  }
  function as(t: Tenant) {
    runtime.actor = { user: { id: `user-${t.vendor.id}` }, vendor: { id: t.vendor.id, betaFeatureGrants: ["automation_delayed_steps"] }, member: { role: "admin" } };
  }

  it("adds, edits and deletes a step through the Server Actions, keeping the step id and writing audit logs", async () => {
    const t = await tenant();
    const r = await rule(t, { trigger: "consultation_booked" });
    as(t);
    await expect(createAutomationRuleStepAction(form({ ruleId: r.id, delayValue: "2", delayUnit: "days", actionTag: "on", customerTag: "第二天", stepActive: "on" }))).rejects.toThrow("redirect:/settings/automations?updated=step_created");
    const created = await db.automationRuleStep.findFirstOrThrow({ where: { vendorId: t.vendor.id, ruleId: r.id } });
    expect(created).toMatchObject({ delayMinutes: 2_880, isActive: true, condition: { type: "always" }, actions: [{ type: "add_customer_tag", tag: "第二天" }] });
    await expect(updateAutomationRuleStepAction(form({ ruleId: r.id, stepId: created.id, delayValue: "5", delayUnit: "hours", actionEmail: "on", emailTemplate: "consultation_confirmation" }))).rejects.toThrow("redirect:/settings/automations?updated=step_updated");
    await expect(db.automationRuleStep.findUniqueOrThrow({ where: { id: created.id } })).resolves.toMatchObject({ delayMinutes: 300, isActive: false, actions: [{ type: "send_email_notification", template: "consultation_confirmation" }] });
    // Validation: delay range, no action, duplicate delay, unsafe button URL.
    await expect(createAutomationRuleStepAction(form({ ruleId: r.id, delayValue: "0", delayUnit: "hours", actionTag: "on", customerTag: "x" }))).rejects.toThrow("error=invalid_delay");
    await expect(createAutomationRuleStepAction(form({ ruleId: r.id, delayValue: "91", delayUnit: "days", actionTag: "on", customerTag: "x" }))).rejects.toThrow("error=invalid_delay");
    await expect(createAutomationRuleStepAction(form({ ruleId: r.id, delayValue: "3", delayUnit: "minutes", actionTag: "on", customerTag: "x" }))).rejects.toThrow("error=invalid_delay");
    await expect(createAutomationRuleStepAction(form({ ruleId: r.id, delayValue: "1", delayUnit: "days" }))).rejects.toThrow("error=no_action");
    await expect(createAutomationRuleStepAction(form({ ruleId: r.id, delayValue: "5", delayUnit: "hours", actionTag: "on", customerTag: "x" }))).rejects.toThrow("error=duplicate_delay");
    await expect(createAutomationRuleStepAction(form({ ruleId: r.id, delayValue: "1", delayUnit: "days", actionLine: "on", lineMessage: "hi", buttonLabel: "go", buttonUrl: "https://brand.example@evil.example" }))).rejects.toThrow("error=invalid_button_url");
    await expect(deleteAutomationRuleStepAction(form({ ruleId: r.id, stepId: created.id }))).rejects.toThrow("redirect:/settings/automations?updated=step_deleted");
    await expect(db.automationRuleStep.count({ where: { ruleId: r.id } })).resolves.toBe(0);
    const audit = await db.auditLog.findMany({ where: { vendorId: t.vendor.id, targetType: "AutomationRuleStep" }, orderBy: { createdAt: "asc" }, select: { action: true, targetId: true } });
    expect(audit).toEqual([
      { action: "create_automation_rule_step", targetId: created.id },
      { action: "update_automation_rule_step", targetId: created.id },
      { action: "delete_automation_rule_step", targetId: created.id },
    ]);
  });

  it("binds every rule, step and product id to the session's vendor and enforces the limits", async () => {
    const a = await tenant();
    const b = await tenant();
    const ra = await rule(a);
    const rb = await rule(b);
    const sb = await step(b, rb.id, 60);
    const input = { delayMinutes: 120, condition: { type: "always" }, actions: [TAG_ACTION], isActive: true };
    // A's vendor with B's rule, B's step under A's rule, B's product in A's voucher.
    await expect(createAutomationRuleStep({ linePushAllowed: true, vendorId: a.vendor.id, ruleId: rb.id, step: input })).resolves.toEqual({ ok: false, code: "not_found" });
    await expect(updateAutomationRuleStep({ linePushAllowed: true, vendorId: a.vendor.id, ruleId: ra.id, stepId: sb.id, step: input })).resolves.toEqual({ ok: false, code: "not_found" });
    await expect(updateAutomationRuleStep({ linePushAllowed: true, vendorId: a.vendor.id, ruleId: rb.id, stepId: sb.id, step: input })).resolves.toEqual({ ok: false, code: "not_found" });
    await expect(deleteAutomationRuleStep({ vendorId: a.vendor.id, ruleId: rb.id, stepId: sb.id })).resolves.toEqual({ ok: false, code: "not_found" });
    await expect(createAutomationRuleStep({ linePushAllowed: true, vendorId: a.vendor.id, ruleId: ra.id, step: { ...input, actions: [{ type: "issue_repurchase_voucher", productId: b.product.id, discountType: "fixed", discountValue: 100, expiresInDays: 3 }] } })).resolves.toEqual({ ok: false, code: "invalid_product" });
    await expect(db.automationRuleStep.findUniqueOrThrow({ where: { id: sb.id } })).resolves.toMatchObject({ ruleId: rb.id, delayMinutes: 60 });
    // Not even a direct write can hang A's step on B's rule (composite foreign key).
    await expect(db.automationRuleStep.create({ data: { vendorId: a.vendor.id, ruleId: rb.id, delayMinutes: 90, condition: {}, actions: [TAG_ACTION] as Prisma.InputJsonArray } })).rejects.toMatchObject({ code: "P2003" });
    // Through the action: B's ids from A's session are "not found".
    runtime.actor = { user: { id: "user-a" }, vendor: { id: a.vendor.id, betaFeatureGrants: ["automation_delayed_steps"] }, member: { role: "owner" } };
    await expect(deleteAutomationRuleStepAction(form({ ruleId: rb.id, stepId: sb.id }))).rejects.toThrow("error=not_found");
    await expect(db.automationRuleStep.count({ where: { id: sb.id } })).resolves.toBe(1);
    // Limits and ranges.
    for (let index = 0; index < MAX_AUTOMATION_RULE_STEPS; index += 1) {
      await expect(createAutomationRuleStep({ linePushAllowed: true, vendorId: a.vendor.id, ruleId: ra.id, step: { ...input, delayMinutes: (index + 1) * 60 } })).resolves.toMatchObject({ ok: true });
    }
    await expect(createAutomationRuleStep({ linePushAllowed: true, vendorId: a.vendor.id, ruleId: ra.id, step: { ...input, delayMinutes: 100 * 60 } })).resolves.toEqual({ ok: false, code: "step_limit" });
    for (const delayMinutes of [AUTOMATION_STEP_MIN_DELAY_MINUTES - 1, AUTOMATION_STEP_MAX_DELAY_MINUTES + 1, 90.5]) {
      await expect(updateAutomationRuleStep({ linePushAllowed: true, vendorId: a.vendor.id, ruleId: ra.id, stepId: (await db.automationRuleStep.findFirstOrThrow({ where: { ruleId: ra.id } })).id, step: { ...input, delayMinutes } })).resolves.toEqual({ ok: false, code: "invalid_delay" });
    }
    await expect(db.automationRuleStep.create({ data: { vendorId: a.vendor.id, ruleId: ra.id, delayMinutes: 59, condition: {}, actions: [TAG_ACTION] as Prisma.InputJsonArray } })).rejects.toThrow(/AutomationRuleStep_delayMinutes_check/u);
    await expect(db.automationRuleStep.create({ data: { vendorId: a.vendor.id, ruleId: ra.id, delayMinutes: 5_000, condition: {}, actions: [] as Prisma.InputJsonArray } })).rejects.toThrow(/AutomationRuleStep_actions_check/u);
    // A hidden trigger: no new or edited step, but deleting one still works.
    const hidden = await rule(a, { trigger: "viewer_watch_progress" });
    const hiddenStep = await step(a, hidden.id, 60);
    await expect(createAutomationRuleStep({ linePushAllowed: true, vendorId: a.vendor.id, ruleId: hidden.id, step: input })).resolves.toEqual({ ok: false, code: "trigger_unavailable" });
    await expect(updateAutomationRuleStep({ linePushAllowed: true, vendorId: a.vendor.id, ruleId: hidden.id, stepId: hiddenStep.id, step: input })).resolves.toEqual({ ok: false, code: "trigger_unavailable" });
    await expect(deleteAutomationRuleStep({ vendorId: a.vendor.id, ruleId: hidden.id, stepId: hiddenStep.id })).resolves.toMatchObject({ ok: true });
    // Q-09: payment_paid rules take delayed steps like the other available triggers.
    const paid = await rule(a, { trigger: "payment_paid" });
    const paidCreated = await createAutomationRuleStep({ linePushAllowed: true, vendorId: a.vendor.id, ruleId: paid.id, step: input });
    expect(paidCreated).toMatchObject({ ok: true });
    const paidStepId = (paidCreated as { id: string }).id;
    await expect(updateAutomationRuleStep({ linePushAllowed: true, vendorId: a.vendor.id, ruleId: paid.id, stepId: paidStepId, step: { ...input, delayMinutes: 180 } })).resolves.toMatchObject({ ok: true, id: paidStepId });
    // B's session still cannot touch A's payment_paid rule.
    await expect(createAutomationRuleStep({ linePushAllowed: true, vendorId: b.vendor.id, ruleId: paid.id, step: input })).resolves.toEqual({ ok: false, code: "not_found" });
    await expect(deleteAutomationRuleStep({ vendorId: a.vendor.id, ruleId: paid.id, stepId: paidStepId })).resolves.toMatchObject({ ok: true });
    runtime.actor = { user: { id: "user-a" }, vendor: { id: a.vendor.id, betaFeatureGrants: ["automation_delayed_steps"] }, member: { role: "owner" } };
    await expect(createAutomationRuleStepAction(form({ ruleId: paid.id, delayValue: "1", delayUnit: "days", actionTag: "on", customerTag: "x", stepActive: "on" })))
      .rejects.toThrow("updated=step_created");
    await expect(db.automationRuleStep.findMany({ where: { ruleId: paid.id }, select: { vendorId: true, delayMinutes: true, condition: true } }))
      .resolves.toEqual([{ vendorId: a.vendor.id, delayMinutes: 1_440, condition: { type: "always" } }]);
  });

  it("stops a payment_paid run that points at no order (only a direct write can make one; Q-09)", async () => {
    const t = await tenant();
    const paid = await rule(t, { trigger: "payment_paid" });
    await step(t, paid.id, 60);
    const submission = await registration(t);
    const log = await db.automationExecutionLog.create({
      data: { vendorId: t.vendor.id, ruleId: paid.id, idempotencyKey: `synthetic-${randomUUID()}`, eventId: "synthetic", trigger: "payment_paid", subjectType: "buyer_order", subjectKeyHash: "synthetic-key", status: "completed" },
    });
    const anchorAt = new Date(Date.now() - 2 * HOUR);
    const run = await db.delayedStepRun.create({
      data: { vendorId: t.vendor.id, automationRuleId: paid.id, sourceExecutionLogId: log.id, formSubmissionId: submission.id, subjectKeyHash: "synthetic-key", anchorAt, cursorDelayMinutes: -1, status: "active", nextRunAt: after(anchorAt, HOUR) },
    });
    await work(t, new Date());
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ status: "cancelled", cancelReason: "subject_gone" });
    await expect(db.customerTagAssignment.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(0);
  });

  it("follows §3 for people part-way through: a moved step never runs twice, an earlier new step is not back-filled, a switched-off step is skipped", async () => {
    const t = await tenant();
    const r = await rule(t);
    const s60 = await step(t, r.id, 60, [{ type: "add_customer_tag", tag: "一" }]);
    const s180 = await step(t, r.id, 180, [{ type: "add_customer_tag", tag: "三" }]);
    const s300 = await step(t, r.id, 300, [{ type: "add_customer_tag", tag: "五" }]);
    await registered(t, await registration(t));
    const run = await onlyRun(t);
    await expect(work(t, after(run.anchorAt, 61 * MINUTE))).resolves.toEqual([{ runId: run.id, status: "executed" }]);
    const input = (delayMinutes: number, tag: string, isActive = true) => ({ delayMinutes, condition: { type: "always" }, actions: [{ type: "add_customer_tag", tag }], isActive });
    // The executed step moves after the next one: same id, so it is not run again for this person.
    await expect(updateAutomationRuleStep({ linePushAllowed: true, vendorId: t.vendor.id, ruleId: r.id, stepId: s60.id, step: input(240, "一") })).resolves.toMatchObject({ ok: true, id: s60.id });
    // A new step after this person's position runs at its time (the save re-times the run).
    await expect(createAutomationRuleStep({ linePushAllowed: true, vendorId: t.vendor.id, ruleId: r.id, step: input(120, "二") })).resolves.toMatchObject({ ok: true });
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ cursorDelayMinutes: 60, nextRunAt: after(run.anchorAt, 120 * MINUTE) });
    await expect(work(t, after(run.anchorAt, 121 * MINUTE))).resolves.toEqual([{ runId: run.id, status: "executed" }]);
    // A new step before this person's position: never back-filled.
    await expect(createAutomationRuleStep({ linePushAllowed: true, vendorId: t.vendor.id, ruleId: r.id, step: input(90, "早") })).resolves.toMatchObject({ ok: true });
    // A switched-off step is skipped.
    await expect(updateAutomationRuleStep({ linePushAllowed: true, vendorId: t.vendor.id, ruleId: r.id, stepId: s180.id, step: input(180, "三", false) })).resolves.toMatchObject({ ok: true });
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ cursorDelayMinutes: 120, nextRunAt: after(run.anchorAt, 240 * MINUTE) });
    // At 240 the moved step meets its own execution: only the cursor moves.
    await expect(work(t, after(run.anchorAt, 241 * MINUTE))).resolves.toEqual([{ runId: run.id, status: "skipped_already_sent" }]);
    await expect(work(t, after(run.anchorAt, 301 * MINUTE))).resolves.toEqual([{ runId: run.id, status: "executed" }]);
    const tags = await db.customerTagAssignment.findMany({ where: { vendorId: t.vendor.id, tag: { in: ["一", "二", "三", "五", "早"] } }, select: { tag: true } });
    expect(tags.map((row) => row.tag).sort()).toEqual(["一", "二", "五"].sort());
    await expect(db.automationExecutionLog.count({ where: { id: automationStepExecutionLogId(t.vendor.id, run.id, s60.id) } })).resolves.toBe(1);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ status: "completed" });
    void s300;
  });

  it("never deletes a rule with runs; switching it off stops them; deleting a rule without history removes its steps", async () => {
    const t = await tenant();
    const r = await rule(t);
    await step(t, r.id, 60);
    await registered(t, await registration(t));
    const run = await onlyRun(t);
    as(t);
    await expect(toggleAutomationRuleAction(form({ ruleId: r.id }))).rejects.toThrow("updated=toggled");
    await expect(deleteAutomationRuleAction(form({ ruleId: r.id }))).rejects.toThrow("error=delete_has_history");
    await expect(db.automationRule.count({ where: { id: r.id } })).resolves.toBe(1);
    // Switching off stopped the run at once (review M1).
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ status: "cancelled", cancelReason: "definition_paused" });
    await expect(work(t, after(run.anchorAt, 61 * MINUTE))).resolves.toEqual([]);
    // A rule that never ran (and so has no run) is deleted with its steps.
    const unused = await rule(t, { isActive: false });
    const unusedStep = await step(t, unused.id, 60);
    await expect(deleteAutomationRuleAction(form({ ruleId: unused.id }))).rejects.toThrow("updated=deleted");
    await expect(db.automationRuleStep.count({ where: { id: unusedStep.id } })).resolves.toBe(0);
  });

  it("drops the runs with the vendor and keeps a round going when one run's rule disappears mid-round", async () => {
    const t = await tenant();
    const r1 = await rule(t);
    await step(t, r1.id, 60);
    const r2 = await rule(t);
    await step(t, r2.id, 60);
    await registered(t, await registration(t));
    const runs = await runsOf(t);
    expect(runs).toHaveLength(2);
    const due = after(runs[1]!.anchorAt, 61 * MINUTE);
    // Deleting a rule directly (as a vendor cascade would) removes its steps and runs.
    await db.automationRule.delete({ where: { id: r1.id } });
    await expect(runsOf(t)).resolves.toHaveLength(1);
    await expect(work(t, due)).resolves.toEqual([{ runId: runs.find((row) => row.automationRuleId === r2.id)!.id, status: "executed" }]);
  });
});

describe("審查修正（PR #601）", () => {
  function form(entries: Record<string, string>) {
    const data = new FormData();
    for (const [key, value] of Object.entries(entries)) data.set(key, value);
    return data;
  }

  it("M1: switching a rule off in /settings/automations stops its runs at once; switching it on before the step is due revives nothing", async () => {
    const t = await tenant();
    const r = await rule(t);
    await step(t, r.id, 60);
    await registered(t, await registration(t));
    const run = await onlyRun(t);
    runtime.actor = { user: { id: "user-m1" }, vendor: { id: t.vendor.id, betaFeatureGrants: ["automation_delayed_steps"] }, member: { role: "owner" } };
    await expect(toggleAutomationRuleAction(form({ ruleId: r.id }))).rejects.toThrow("updated=toggled");
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ status: "cancelled", cancelReason: "definition_paused", nextRunAt: null });
    await expect(toggleAutomationRuleAction(form({ ruleId: r.id }))).rejects.toThrow("updated=toggled");
    await expect(db.automationRule.findUniqueOrThrow({ where: { id: r.id } })).resolves.toMatchObject({ isActive: true });
    await expect(work(t, after(run.anchorAt, 61 * MINUTE))).resolves.toEqual([]);
    await expect(db.automationExecutionLog.count({ where: { vendorId: t.vendor.id, eventId: { startsWith: "delayed-step:" } } })).resolves.toBe(0);
  });

  it("M1: the funnel editor switch does the same", async () => {
    const t = await tenant();
    const project = await db.salesProject.create({ data: { vendorId: t.vendor.id, name: "合成專案", slug: `steps-project-${randomUUID()}`, mode: "live_course", primaryFlow: "live" } });
    const page = await db.landingPage.create({ data: { vendorId: t.vendor.id, projectId: project.id, name: "單頁網站", slug: `steps-page-${randomUUID()}`, draftContent: {} } });
    const r = await db.automationRule.create({
      data: { vendorId: t.vendor.id, name: "漏斗標籤", trigger: "form_registered", funnelPageId: page.id, condition: { type: "always" }, actions: [{ type: "add_customer_tag", tag: "漏斗" }] },
    });
    await step(t, r.id, 60);
    const lead = await registration(t);
    await dispatchAutomationEvent(db, {
      vendorId: t.vendor.id, eventId: `form-registered:${lead.id}`, trigger: "form_registered", subjectType: "buyer_registration",
      subjectId: lead.id, subjectKeyHash: automationCustomerKeyHash(t.vendor.id, lead.email), recipientEmail: lead.email, funnelPageId: page.id,
    });
    const run = await onlyRun(t);
    runtime.actor = { user: { id: "user-m1f" }, vendor: { id: t.vendor.id }, member: { role: "owner" } };
    runtime.projectId = project.id;
    await setFunnelAutomationRuleEnabled({ pageId: page.id, ruleId: r.id, version: 1, isActive: false });
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ status: "cancelled", cancelReason: "definition_paused" });
    await setFunnelAutomationRuleEnabled({ pageId: page.id, ruleId: r.id, version: 2, isActive: true });
    await expect(work(t, after(run.anchorAt, 61 * MINUTE))).resolves.toEqual([]);
    await expect(db.customerTagAssignment.count({ where: { vendorId: t.vendor.id, tag: "第二天" } })).resolves.toBe(0);
  });

  it("A22-02 recheck MAJOR-1 and MINOR-1: at the monthly e-mail limit a mixed step still runs its other actions; an e-mail-only step waits, without the 24-hour skip", async () => {
    const t = await tenant();
    const mixed = await rule(t);
    await step(t, mixed.id, 60, [TAG_ACTION, EMAIL_ACTION]);
    const mailOnly = await rule(t);
    await step(t, mailOnly.id, 60, [EMAIL_ACTION]);
    const lead = await registration(t);
    await registered(t, lead);
    const mixedRun = await db.delayedStepRun.findFirstOrThrow({ where: { vendorId: t.vendor.id, automationRuleId: mixed.id } });
    const mailRun = await db.delayedStepRun.findFirstOrThrow({ where: { vendorId: t.vendor.id, automationRuleId: mailOnly.id } });
    // Fixed December times, so the month's usage does not depend on today's date.
    const anchor = new Date("2026-12-01T01:00:00.123Z");
    await db.delayedStepRun.updateMany({ where: { vendorId: t.vendor.id }, data: { anchorAt: anchor, nextRunAt: after(anchor, 60 * MINUTE) } });
    const plan = await db.billingPlan.create({ data: { name: `A22-02 ${randomUUID().slice(0, 8)}`, code: `a22-02-${randomUUID().slice(0, 12)}`, includedEmails: 1 } });
    try {
      await db.vendorSubscription.create({ data: { vendorId: t.vendor.id, planId: plan.id, startedAt: new Date("2026-11-01T00:00:00.000Z") } });
      const usedId = `email_a22_02_${randomUUID().replaceAll("-", "")}`;
      await db.emailDelivery.create({
        data: {
          id: usedId, vendorId: t.vendor.id, sourceTemplateId: "a22-02", trigger: "registration_confirmed", payloadEncryptedEnvelope: "synthetic",
          recipientHash: "a22-02", recipientMaskedEmail: "a***@example.test", idempotencyKey: usedId, status: "sent", sentAt: new Date("2026-12-01T00:30:00.000Z"),
        },
      });

      await expect(processDueDelayedStepRuns({ now: after(anchor, 61 * MINUTE), vendorId: t.vendor.id })).resolves.toEqual([{ runId: mixedRun.id, status: "executed", emailsQueued: 1 }]);
      // The tag is written; its e-mail is queued and the dispatch holds it.
      await expect(db.customerTagAssignment.count({ where: { vendorId: t.vendor.id, tag: "第二天" } })).resolves.toBe(1);
      await expect(stepMails(t)).resolves.toHaveLength(1);
      // The e-mail-only step was not claimed: it waits for the next check of the limit.
      const firstHeld = after(anchor, 61 * MINUTE);
      expect(await db.delayedStepRun.findUniqueOrThrow({ where: { id: mailRun.id } })).toMatchObject({ cursorDelayMinutes: -1, attemptCount: 0, claimedAt: null, nextRunAt: new Date("2026-12-02T00:00:00.000Z"), monthlyLimitHeldAt: firstHeld });
      // The mixed step ran: its run holds nothing.
      expect(await db.delayedStepRun.findUniqueOrThrow({ where: { id: mixedRun.id } })).toMatchObject({ monthlyLimitHeldAt: null });

      // Two days late, still full: not skipped.
      await expect(processDueDelayedStepRuns({ now: new Date("2026-12-03T00:01:00.000Z"), vendorId: t.vendor.id })).resolves.toEqual([]);
      expect(await db.delayedStepRun.findUniqueOrThrow({ where: { id: mailRun.id } })).toMatchObject({ cursorDelayMinutes: -1, nextRunAt: new Date("2026-12-04T00:00:00.000Z"), monthlyLimitHeldAt: firstHeld });
      // A bigger plan: it runs, three days late.
      await db.billingPlan.update({ where: { id: plan.id }, data: { includedEmails: 5 } });
      await expect(processDueDelayedStepRuns({ now: new Date("2026-12-04T00:01:00.000Z"), vendorId: t.vendor.id })).resolves.toEqual([{ runId: mailRun.id, status: "executed", emailsQueued: 1 }]);
      expect(await db.delayedStepRun.findUniqueOrThrow({ where: { id: mailRun.id } })).toMatchObject({ status: "completed", monthlyLimitHeldAt: null });
    } finally {
      await db.vendor.deleteMany({ where: { id: t.vendor.id } });
      await db.billingPlan.delete({ where: { id: plan.id } });
    }
  });

  it("A22-02 review MINOR-2: a step that mails waits while the run's earlier step e-mail is unsent, so held mail never goes out in a burst", async () => {
    const t = await tenant();
    const r = await rule(t);
    await step(t, r.id, 60, [EMAIL_ACTION]);
    await step(t, r.id, 120, [EMAIL_ACTION]);
    await step(t, r.id, 180, [TAG_ACTION]);
    const lead = await registration(t);
    await registered(t, lead);
    const run = await onlyRun(t);
    await expect(processDueDelayedStepRuns({ now: after(run.anchorAt, 61 * MINUTE), vendorId: t.vendor.id })).resolves.toEqual([{ runId: run.id, status: "executed", emailsQueued: 1 }]);
    const [held] = await stepMails(t);
    // Held by the monthly limit until the next UTC day.
    const nextCheck = after(run.anchorAt, DAY);
    await db.emailDelivery.update({ where: { id: held!.id }, data: { nextAttemptAt: nextCheck, lastErrorCode: `monthly_limit_deferred:${run.anchorAt.getTime()}` } });
    await expect(processDueDelayedStepRuns({ now: after(run.anchorAt, 121 * MINUTE), vendorId: t.vendor.id })).resolves.toEqual([{ runId: run.id, status: "waiting_previous" }]);
    expect(await db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ cursorDelayMinutes: 60, nextRunAt: nextCheck, claimedAt: null, attemptCount: 0, status: "active" });
    await expect(stepMails(t)).resolves.toHaveLength(1);

    // Still queued for the round (not held): a short wait.
    await db.emailDelivery.update({ where: { id: held!.id }, data: { nextAttemptAt: after(run.anchorAt, 120 * MINUTE), lastErrorCode: null } });
    await db.delayedStepRun.update({ where: { id: run.id }, data: { nextRunAt: after(run.anchorAt, 120 * MINUTE) } });
    await expect(processDueDelayedStepRuns({ now: after(run.anchorAt, 121 * MINUTE), vendorId: t.vendor.id })).resolves.toEqual([{ runId: run.id, status: "waiting_previous" }]);
    expect((await db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).nextRunAt).toEqual(after(run.anchorAt, 126 * MINUTE));

    // Sent: the next step mails.
    await expect(work(t, after(run.anchorAt, 127 * MINUTE))).resolves.toEqual([{ runId: run.id, status: "executed", emailsQueued: 1 }]);
    // A step without an e-mail does not wait for one.
    await db.emailDelivery.updateMany({ where: { vendorId: t.vendor.id }, data: { status: "queued", sentAt: null, nextAttemptAt: nextCheck, lastErrorCode: `monthly_limit_deferred:${run.anchorAt.getTime()}` } });
    await expect(processDueDelayedStepRuns({ now: after(run.anchorAt, 181 * MINUTE), vendorId: t.vendor.id })).resolves.toEqual([{ runId: run.id, status: "executed" }]);
  });

  it("M2: a booking address gets the step e-mail only with a verified registration of the same address at this vendor", async () => {
    const t = await tenant();
    const other = await tenant();
    const r = await rule(t, { trigger: "consultation_booked" });
    await step(t, r.id, 60, [EMAIL_ACTION, TAG_ACTION]);
    await step(t, r.id, 120, [EMAIL_ACTION]);
    const email = `Client.${randomUUID().slice(0, 6)}@Example.test`;
    // Another vendor's verified registration and this vendor's unverified one do not count.
    await registration(other, { email: email.toLowerCase() });
    await registration(t, { email, verified: false });
    const row = await booking(t, email);
    await booked(t, row);
    const run = await onlyRun(t);
    await expect(work(t, after(run.anchorAt, 61 * MINUTE))).resolves.toEqual([{ runId: run.id, status: "executed" }]);
    await expect(stepMails(t)).resolves.toEqual([]);
    const first = await db.automationExecutionLog.findFirstOrThrow({ where: { vendorId: t.vendor.id, eventId: { startsWith: "delayed-step:" } } });
    expect(first.actionResults).toMatchObject({ results: expect.arrayContaining([expect.objectContaining({ status: "skipped", reason: "recipient_unverified" }), expect.objectContaining({ type: "add_customer_tag", status: "tagged" })]) });
    // A verified registration with the same address (other case, spaces) at this vendor: the next step mails it.
    await registration(t, { email: `  ${email.toUpperCase()} ` });
    await expect(work(t, after(run.anchorAt, 121 * MINUTE))).resolves.toEqual([{ runId: run.id, status: "executed", emailsQueued: 1 }]);
    const [mail] = await stepMails(t);
    expect(revealEmailDeliveryPayload(mail!.payloadEncryptedEnvelope, { vendorId: t.vendor.id, deliveryId: mail!.id }).recipientEmail.toLowerCase()).toBe(email.toLowerCase());
  });

  it("M2: a consultation_booked run stops on a cancelled or no-show booking and goes on after a completed one", async () => {
    for (const [status, expected] of [["no_show", "cancelled"], ["completed", "executed"]] as const) {
      const t = await tenant();
      const r = await rule(t, { trigger: "consultation_booked" });
      await step(t, r.id, 60);
      const row = await booking(t);
      await booked(t, row);
      const run = await onlyRun(t);
      await db.consultationBooking.update({ where: { id: row.id }, data: { status } });
      await expect(work(t, after(run.anchorAt, 61 * MINUTE))).resolves.toEqual([expected === "cancelled"
        ? { runId: run.id, status: "cancelled", cancelReason: "subject_gone" }
        : { runId: run.id, status: "executed" }]);
    }
  });

  it("M3: without the automation_delayed_steps grant nothing starts, runs wait, the step actions refuse and queued step e-mails are not sent", async () => {
    const closed = await tenant({ grant: false });
    const r = await rule(closed);
    await step(closed, r.id, 60);
    await registered(closed, await registration(closed));
    await expect(runsOf(closed)).resolves.toEqual([]);
    runtime.actor = { user: { id: "user-m3" }, vendor: { id: closed.vendor.id, betaFeatureGrants: [] }, member: { role: "owner" } };
    for (const run of [
      () => createAutomationRuleStepAction(form({ ruleId: r.id, delayValue: "1", delayUnit: "days", actionTag: "on", customerTag: "x" })),
      () => updateAutomationRuleStepAction(form({ ruleId: r.id, stepId: "s", delayValue: "1", delayUnit: "days", actionTag: "on", customerTag: "x" })),
      () => deleteAutomationRuleStepAction(form({ ruleId: r.id, stepId: "s" })),
    ]) {
      await expect(run()).rejects.toMatchObject({ name: "FeatureDisabledError", feature: "automation_delayed_steps" });
    }
    await expect(db.automationRuleStep.count({ where: { ruleId: r.id } })).resolves.toBe(1);

    // A grant closed after runs started: the runs stay, untouched, and a queued step e-mail is superseded.
    const t = await tenant();
    const rt = await rule(t);
    await step(t, rt.id, 60, [EMAIL_ACTION]);
    await step(t, rt.id, 120, [TAG_ACTION]);
    await registered(t, await registration(t));
    const run = await onlyRun(t);
    await work(t, after(run.anchorAt, 61 * MINUTE));
    const [mail] = await stepMails(t);
    await db.emailDelivery.update({ where: { id: mail!.id }, data: { status: "queued", sentAt: null, nextAttemptAt: new Date(Date.now() - MINUTE) } });
    await db.vendor.update({ where: { id: t.vendor.id }, data: { betaFeatureGrants: [] } });
    await expect(dispatchEmailDelivery(mail!.id)).resolves.toEqual({ status: "superseded" });
    await expect(processDueDelayedStepRuns({ now: after(run.anchorAt, 121 * MINUTE), vendorId: t.vendor.id })).resolves.toEqual([]);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ status: "active", cursorDelayMinutes: 60, attemptCount: 0 });
    // Granted again: it goes on.
    await db.vendor.update({ where: { id: t.vendor.id }, data: { betaFeatureGrants: ["automation_delayed_steps"] } });
    await expect(work(t, after(run.anchorAt, 121 * MINUTE))).resolves.toEqual([{ runId: run.id, status: "executed" }]);
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("M3: a step without an e-mail runs while the e-mail queue is full and while no e-mail provider is configured; a step with one waits", async () => {
    const t = await tenant();
    const tagRule = await rule(t);
    await step(t, tagRule.id, 60, [TAG_ACTION]);
    const mailRule = await rule(t);
    await step(t, mailRule.id, 60, [EMAIL_ACTION]);
    await registered(t, await registration(t));
    const runs = await runsOf(t);
    const tagRun = runs.find((row) => row.automationRuleId === tagRule.id)!;
    const mailRun = runs.find((row) => row.automationRuleId === mailRule.id)!;
    const due = after(tagRun.anchorAt, 61 * MINUTE);
    // A full sequence queue.
    for (let index = 0; index < SEQUENCE_EMAIL_DISPATCH_LIMIT; index += 1) {
      const id = `email_${randomUUID().replace(/-/gu, "")}`;
      await db.emailDelivery.create({
        data: {
          id, vendorId: t.vendor.id, sourceTemplateId: "synthetic", trigger: "sequence_email",
          ...protectEmailDeliveryPayload({ recipientEmail: `queued-${index}@example.test`, subject: "合成", body: "合成" }, { vendorId: t.vendor.id, deliveryId: id }),
          idempotencyKey: `synthetic/${id}`, status: "queued", nextAttemptAt: new Date(Date.now() + DAY),
        },
      });
    }
    await expect(processDueDelayedStepRuns({ now: due, vendorId: t.vendor.id })).resolves.toEqual([{ runId: tagRun.id, status: "executed" }]);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: mailRun.id } })).resolves.toMatchObject({ status: "active", cursorDelayMinutes: -1, attemptCount: 0, claimedAt: null });
    await expect(db.customerTagAssignment.count({ where: { vendorId: t.vendor.id, tag: "第二天" } })).resolves.toBe(1);

    // No provider at all: the e-mail-free step of another run still runs.
    await db.emailDelivery.deleteMany({ where: { vendorId: t.vendor.id, trigger: "sequence_email" } });
    const lead = await registration(t);
    await registered(t, lead);
    const second = (await runsOf(t)).find((row) => row.formSubmissionId === lead.id && row.automationRuleId === tagRule.id)!;
    vi.stubEnv("RESEND_API_KEY", "");
    const reported: unknown[] = [];
    const round = await processDueDelayedStepRuns({ now: after(second.anchorAt, 61 * MINUTE), vendorId: t.vendor.id, onConfigurationError: (error) => reported.push(error) });
    expect(round).toEqual([{ runId: second.id, status: "executed" }]);
    expect(reported).toHaveLength(1);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: mailRun.id } })).resolves.toMatchObject({ status: "active", cursorDelayMinutes: -1, attemptCount: 0 });
    await expect(stepMails(t)).resolves.toEqual([]);
  });

  it("m1: a run started while the merchant moves the first step uses the saved delay, not the one read when the event began", async () => {
    const t = await tenant();
    const r = await rule(t);
    const first = await step(t, r.id, 7 * 1_440);
    const lead = await registration(t);
    // The step moves to 1 hour between the event reading the rule and starting the run
    // (here: as the event records its execution's completion; A2-08 moved the log's
    // insert into the claim's own short transaction).
    const original = db.automationExecutionLog.update.bind(db.automationExecutionLog);
    const moveFirstStep = async (args: Parameters<typeof original>[0]) => {
      await updateAutomationRuleStep({ linePushAllowed: true, vendorId: t.vendor.id, ruleId: r.id, stepId: first.id, step: { delayMinutes: 60, condition: { type: "always" }, actions: [TAG_ACTION], isActive: true } });
      return original(args);
    };
    vi.spyOn(db.automationExecutionLog, "update").mockImplementationOnce(moveFirstStep as never);
    await registered(t, lead);
    const run = await onlyRun(t);
    expect(run.nextRunAt).toEqual(after(run.anchorAt, 60 * MINUTE));
    await expect(work(t, after(run.anchorAt, 61 * MINUTE))).resolves.toEqual([{ runId: run.id, status: "executed" }]);
  });

  it("m2: a step resumed after the merchant reordered its actions runs the actions it started with, so nothing is sent twice", async () => {
    const t = await tenant({ line: true });
    const r = await rule(t);
    const line = { type: "line_push", message: "第二天的提醒" };
    const s = await step(t, r.id, 60, [EMAIL_ACTION, line]);
    const lead = await registration(t);
    await db.lineUserIdentity.create({
      data: { vendorId: t.vendor.id, subjectType: "buyer_registration", subjectId: lead.id, lineUserIdHash: createHash("sha256").update(randomUUID()).digest("hex"), lineUserIdEncrypted: "v1.synthetic" },
    });
    await registered(t, lead);
    const run = await onlyRun(t);
    const due = after(run.anchorAt, 61 * MINUTE);
    // The e-mail is queued, then the LINE message fails: the step fails, the lease stays.
    vi.spyOn(db.lineDelivery, "create").mockRejectedValueOnce(new Error("synthetic LINE failure"));
    await expect(work(t, due)).resolves.toEqual([{ runId: run.id, status: "failed", emailsQueued: 1 }]);
    // The merchant swaps the two actions before the retry.
    await updateAutomationRuleStep({ linePushAllowed: true, vendorId: t.vendor.id, ruleId: r.id, stepId: s.id, step: { delayMinutes: 60, condition: { type: "always" }, actions: [line, EMAIL_ACTION], isActive: true } });
    await db.delayedStepRun.update({ where: { id: run.id }, data: { claimedAt: new Date(due.getTime() - DELAYED_STEP_LEASE_MS - MINUTE) } });
    await expect(work(t, due)).resolves.toEqual([{ runId: run.id, status: "executed" }]);
    await expect(stepMails(t)).resolves.toHaveLength(1);
    await expect(db.lineDelivery.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(1);
    const log = await db.automationExecutionLog.findUniqueOrThrow({ where: { id: automationStepExecutionLogId(t.vendor.id, run.id, s.id) } });
    expect(log).toMatchObject({ status: "completed", actionResults: { actions: [EMAIL_ACTION, line] } });
  });
});

describe("第二輪審查修正（PR #601）", () => {
  it("MINOR-1: finds the exact verified address among many similar ones (exact match after trim + lowercase)", async () => {
    const t = await tenant();
    const r = await rule(t, { trigger: "consultation_booked" });
    await step(t, r.id, 60, [EMAIL_ACTION]);
    const base = `client.${randomUUID().slice(0, 6)}`;
    // 25 verified addresses that contain the booking address but are not it.
    for (let index = 0; index < 25; index += 1) await registration(t, { email: `x${index}${base}@example.test.tw` });
    await registration(t, { email: `  ${base.toUpperCase()}@EXAMPLE.TEST ` });
    const row = await booking(t, `${base}@example.test`);
    await booked(t, row);
    const run = await onlyRun(t);
    await expect(work(t, after(run.anchorAt, 61 * MINUTE))).resolves.toEqual([{ runId: run.id, status: "executed", emailsQueued: 1 }]);
    // Only similar addresses: not confirmed.
    const other = await tenant();
    const ro = await rule(other, { trigger: "consultation_booked" });
    await step(other, ro.id, 60, [EMAIL_ACTION]);
    await registration(other, { email: `a${base}@example.test` });
    await registration(other, { email: `${base}@example.test.tw` });
    await booked(other, await booking(other, `${base}@example.test`));
    const otherRun = await onlyRun(other);
    await work(other, after(otherRun.anchorAt, 61 * MINUTE));
    await expect(stepMails(other)).resolves.toEqual([]);
  });

  it("MINOR-2: a resumed step counts the e-mails of its snapshot, so no e-mail is created without room or an e-mail provider", async () => {
    const t = await tenant({ line: true });
    const r = await rule(t);
    const line = { type: "line_push", message: "第二天的提醒" };
    const s = await step(t, r.id, 60, [line, EMAIL_ACTION]);
    const lead = await registration(t);
    await db.lineUserIdentity.create({
      data: { vendorId: t.vendor.id, subjectType: "buyer_registration", subjectId: lead.id, lineUserIdHash: createHash("sha256").update(randomUUID()).digest("hex"), lineUserIdEncrypted: "v1.synthetic" },
    });
    await registered(t, lead);
    const run = await onlyRun(t);
    const due = after(run.anchorAt, 61 * MINUTE);
    // The LINE message fails first: nothing else ran.
    vi.spyOn(db.lineDelivery, "create").mockRejectedValueOnce(new Error("synthetic LINE failure"));
    await expect(work(t, due)).resolves.toEqual([{ runId: run.id, status: "failed" }]);
    // The merchant removes the e-mail; the job runs without an e-mail provider.
    await updateAutomationRuleStep({ linePushAllowed: true, vendorId: t.vendor.id, ruleId: r.id, stepId: s.id, step: { delayMinutes: 60, condition: { type: "always" }, actions: [line], isActive: true } });
    await db.delayedStepRun.update({ where: { id: run.id }, data: { claimedAt: new Date(due.getTime() - DELAYED_STEP_LEASE_MS - MINUTE) } });
    const before = await db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } });
    vi.stubEnv("RESEND_API_KEY", "");
    await expect(processDueDelayedStepRuns({ now: due, vendorId: t.vendor.id, onConfigurationError: () => undefined })).resolves.toEqual([{ runId: run.id, status: "waiting_capacity" }]);
    await expect(stepMails(t)).resolves.toEqual([]);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ attemptCount: before.attemptCount, claimedAt: null, cursorDelayMinutes: -1 });
    // With a provider and room it resumes its snapshot: one LINE message and one e-mail.
    vi.stubEnv("RESEND_API_KEY", "re_synthetic_automation_steps");
    await expect(work(t, due)).resolves.toEqual([{ runId: run.id, status: "executed", emailsQueued: 1 }]);
    await expect(stepMails(t)).resolves.toHaveLength(1);
    await expect(db.lineDelivery.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(1);
  });

  it("MINOR-2 (fail closed) and Q-12: a resumed step whose recorded snapshot does not parse is retried once, then stops the run, never running the current actions", async () => {
    const t = await tenant();
    const r = await rule(t);
    const s = await step(t, r.id, 60, [TAG_ACTION]);
    await step(t, r.id, 120, [TAG_ACTION]);
    await registered(t, await registration(t));
    const run = await onlyRun(t);
    const logId = automationStepExecutionLogId(t.vendor.id, run.id, s.id);
    await db.automationExecutionLog.create({
      data: { id: logId, vendorId: t.vendor.id, ruleId: r.id, idempotencyKey: `synthetic-${randomUUID()}`, eventId: `delayed-step:${run.id}:${s.id}`, trigger: "form_registered", subjectType: "buyer_registration", status: "failed", actionResults: { actions: "junk", results: [] } },
    });
    const due = after(run.anchorAt, 61 * MINUTE);
    const snapshotReports = () => monitoring.captureOperationalError.mock.calls.filter(([, context]) => (context as { operation?: string }).operation === "automation_step_snapshot_invalid");
    // First claim (review MINOR-1): the lease is kept, nothing is reported yet, the run stays active.
    await expect(work(t, due)).resolves.toEqual([{ runId: run.id, status: "failed" }]);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({
      status: "active", claimedAt: due, attemptCount: 1, cursorDelayMinutes: -1,
    });
    expect(snapshotReports()).toEqual([]);
    // Still leased: not claimable before the lease expires.
    await expect(work(t, after(due, DELAYED_STEP_LEASE_MS - MINUTE))).resolves.toEqual([]);
    // Second claim, after the lease expired: the run stops (the retry limit would end the same way after DELAYED_STEP_MAX_ATTEMPTS rounds).
    const retry = after(due, DELAYED_STEP_LEASE_MS + MINUTE);
    await expect(work(t, retry)).resolves.toEqual([{ runId: run.id, status: "cancelled", cancelReason: "failed" }]);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({
      status: "cancelled", cancelReason: "failed", nextRunAt: null, claimedAt: null, attemptCount: 2, cursorDelayMinutes: -1,
    });
    await expect(db.automationExecutionLog.findUniqueOrThrow({ where: { id: logId } })).resolves.toMatchObject({ status: "failed", errorCode: "snapshot_invalid" });
    await expect(db.customerTagAssignment.count({ where: { vendorId: t.vendor.id, tag: "第二天" } })).resolves.toBe(0);
    // Reported once, with safe keys only (no vendor, run, rule or step id).
    expect(snapshotReports()).toEqual([[expect.any(Error), { source: "delayed_step_run", operation: "automation_step_snapshot_invalid", status: "cancelled" }]]);
    // Nothing left to retry: later rounds (lease expired again, the next step due) take nothing.
    await expect(work(t, after(retry, DELAYED_STEP_LEASE_MS + MINUTE))).resolves.toEqual([]);
    await expect(work(t, after(run.anchorAt, 121 * MINUTE))).resolves.toEqual([]);
    expect(snapshotReports()).toHaveLength(1);
    await expect(db.automationExecutionLog.count({ where: { vendorId: t.vendor.id, eventId: { startsWith: "delayed-step:" } } })).resolves.toBe(1);
  });

  it("MINOR-3: a rule switched off after the worker read it runs nothing, and a queued step e-mail of a stopped rule or run is not sent", async () => {
    const t = await tenant();
    const r = await rule(t);
    await step(t, r.id, 60, [TAG_ACTION, EMAIL_ACTION]);
    const lead = await registration(t);
    await registered(t, lead);
    const run = await onlyRun(t);
    // Switched off between the worker reading the rule and running the step.
    const original = db.formSubmission.findFirst.bind(db.formSubmission);
    const switchOff = async (args: Parameters<typeof original>[0]) => {
      await db.automationRule.update({ where: { id: r.id }, data: { isActive: false } });
      return original(args);
    };
    vi.spyOn(db.formSubmission, "findFirst").mockImplementationOnce(switchOff as never);
    await expect(work(t, after(run.anchorAt, 61 * MINUTE))).resolves.toEqual([{ runId: run.id, status: "cancelled", cancelReason: "definition_paused" }]);
    await expect(db.customerTagAssignment.count({ where: { vendorId: t.vendor.id, tag: "第二天" } })).resolves.toBe(0);
    await expect(db.automationExecutionLog.count({ where: { vendorId: t.vendor.id, eventId: { startsWith: "delayed-step:" } } })).resolves.toBe(0);
    await expect(stepMails(t)).resolves.toEqual([]);

    // Send time: a queued step e-mail goes only while its rule is on and its run not stopped.
    const t2 = await tenant();
    const r2 = await rule(t2);
    await step(t2, r2.id, 60, [EMAIL_ACTION]);
    const leads = [await registration(t2), await registration(t2)];
    for (const one of leads) await registered(t2, one);
    const runs = await runsOf(t2);
    await processDueDelayedStepRuns({ now: after(runs[0]!.anchorAt, 61 * MINUTE), vendorId: t2.vendor.id });
    const mails = await stepMails(t2);
    expect(mails).toHaveLength(2);
    for (const mail of mails) expect(mail.idempotencyKey).toMatch(/^automation-step-email\/aes_[a-f0-9]{28}\/0$/u);
    // A completed run with the rule on: still sendable.
    await expect(isCurrentEmailDeliverySnapshot(mails[0]!, new Date())).resolves.toBe(true);
    // A cancelled run: superseded.
    const firstLog = await db.automationExecutionLog.findFirstOrThrow({ where: { id: mails[0]!.idempotencyKey.split("/")[1]! } });
    const firstRunId = firstLog.eventId.split(":")[1]!;
    await db.delayedStepRun.update({ where: { id: firstRunId }, data: { status: "cancelled", cancelReason: "unsubscribed", nextRunAt: null } });
    await expect(dispatchEmailDelivery(mails[0]!.id)).resolves.toEqual({ status: "superseded" });
    await expect(db.emailDelivery.findUniqueOrThrow({ where: { id: mails[0]!.id } })).resolves.toMatchObject({ lastErrorCode: "automation_step_superseded" });
    // The rule switched off: superseded too.
    await db.automationRule.update({ where: { id: r2.id }, data: { isActive: false } });
    await expect(dispatchEmailDelivery(mails[1]!.id)).resolves.toEqual({ status: "superseded" });
    expect(provider.send).not.toHaveBeenCalled();
  });
});

describe("Q-12：延遲步驟的細節", () => {
  it("a later step that fails until the run is cancelled as failed does not withdraw the e-mail its first attempt already queued", async () => {
    const t = await tenant({ line: true });
    const r = await rule(t);
    const line = { type: "line_push", message: "第三天的提醒" };
    await step(t, r.id, 60, [EMAIL_ACTION]);
    await step(t, r.id, 120, [EMAIL_ACTION, line]);
    const lead = await registration(t);
    await db.lineUserIdentity.create({
      data: { vendorId: t.vendor.id, subjectType: "buyer_registration", subjectId: lead.id, lineUserIdHash: createHash("sha256").update(randomUUID()).digest("hex"), lineUserIdEncrypted: "v1.synthetic" },
    });
    await registered(t, lead);
    const run = await onlyRun(t);
    await expect(processDueDelayedStepRuns({ now: after(run.anchorAt, 61 * MINUTE), vendorId: t.vendor.id })).resolves.toEqual([{ runId: run.id, status: "executed", emailsQueued: 1 }]);
    // A22-02 review MINOR-2: a step that mails waits for the run's earlier unsent e-mail, so step 1's goes out first.
    const [first] = await stepMails(t);
    await expect(dispatchEmailDelivery(first!.id)).resolves.toEqual({ status: "sent" });
    // Step 2 queues its e-mail, then its LINE message fails on every attempt.
    vi.spyOn(db.lineDelivery, "create").mockRejectedValue(new Error("synthetic LINE failure"));
    const due2 = after(run.anchorAt, 121 * MINUTE);
    await expect(processDueDelayedStepRuns({ now: due2, vendorId: t.vendor.id })).resolves.toEqual([{ runId: run.id, status: "failed", emailsQueued: 1 }]);
    let now = due2;
    for (let attempt = 2; attempt <= DELAYED_STEP_MAX_ATTEMPTS; attempt += 1) {
      now = after(now, DELAYED_STEP_LEASE_MS + MINUTE);
      await expect(processDueDelayedStepRuns({ now, vendorId: t.vendor.id })).resolves.toEqual([{ runId: run.id, status: "failed" }]);
    }
    now = after(now, DELAYED_STEP_LEASE_MS + MINUTE);
    await expect(processDueDelayedStepRuns({ now, vendorId: t.vendor.id })).resolves.toEqual([{ runId: run.id, status: "cancelled", cancelReason: "failed" }]);
    // The retries resumed the step: they never waited for the step's own e-mail.
    const mails = await stepMails(t);
    expect(mails.map((mail) => mail.status)).toEqual(["sent", "queued"]);
    // It still goes out: the failure stops the run, not what it already queued.
    await expect(dispatchEmailDelivery(mails[1]!.id)).resolves.toEqual({ status: "sent" });
    expect(provider.send).toHaveBeenCalledTimes(2);
    await expect(db.automationExecutionLog.count({ where: { vendorId: t.vendor.id, eventId: { startsWith: "delayed-step:" }, status: "failed" } })).resolves.toBe(1);
  });

  it("only `failed` is exempt: a run stopped for its rule or its subject still withdraws its queued step e-mails", async () => {
    const t = await tenant();
    const r = await rule(t, { trigger: "consultation_booked" });
    await step(t, r.id, 60, [EMAIL_ACTION]);
    const address = `client-${randomUUID().slice(0, 8)}@example.test`;
    await registration(t, { email: address });
    const row = await booking(t, address);
    await booked(t, row);
    const run = await onlyRun(t);
    await expect(processDueDelayedStepRuns({ now: after(run.anchorAt, 61 * MINUTE), vendorId: t.vendor.id })).resolves.toEqual([{ runId: run.id, status: "executed", emailsQueued: 1 }]);
    const [mail] = await stepMails(t);
    // Completed run: sendable.
    await expect(isCurrentEmailDeliverySnapshot(mail!, new Date())).resolves.toBe(true);
    for (const cancelReason of ["subject_gone", "definition_paused", "definition_deleted"] as const) {
      await db.delayedStepRun.update({ where: { id: run.id }, data: { status: "cancelled", cancelReason, nextRunAt: null } });
      await expect(isCurrentEmailDeliverySnapshot(mail!, new Date())).resolves.toBe(false);
    }
    await db.delayedStepRun.update({ where: { id: run.id }, data: { status: "cancelled", cancelReason: "failed", nextRunAt: null } });
    await expect(isCurrentEmailDeliverySnapshot(mail!, new Date())).resolves.toBe(true);
  });

  describe("不含 Email 的補跑在商家之間輪流", () => {
    // Runs placed in 2001 so this unscoped round sees no other test's runs.
    const ANCHOR = new Date("2001-03-04T00:00:00.000Z");
    const NOW = after(ANCHOR, 2 * HOUR);

    async function vendorWithDueRuns(count: number, firstDueOffsetMs: number) {
      const t = await tenant();
      const r = await rule(t);
      await step(t, r.id, 60, [TAG_ACTION]);
      for (let index = 0; index < count; index += 1) await registered(t, await registration(t));
      const runs = await runsOf(t);
      expect(runs).toHaveLength(count);
      const ordered = [];
      for (const [index, row] of runs.entries()) {
        const nextRunAt = after(ANCHOR, firstDueOffsetMs + index * MINUTE);
        ordered.push(await db.delayedStepRun.update({ where: { id: row.id }, data: { anchorAt: after(nextRunAt, -60 * MINUTE), nextRunAt } }));
      }
      return { t, runIds: ordered.map((row) => row.id) };
    }

    async function threeVendors() {
      // A's runs are all due before B's and C's: by due time alone A would take every slot.
      const a = await vendorWithDueRuns(5, 60 * MINUTE);
      const b = await vendorWithDueRuns(2, 70 * MINUTE);
      const c = await vendorWithDueRuns(1, 80 * MINUTE);
      return { a, b, c };
    }

    it("takes every vendor's oldest due run before any vendor's second, within the per-round limit", async () => {
      const { a, b, c } = await threeVendors();
      const order = (await dueAutomationRunsWithoutEmail(db, { now: NOW, vendorId: undefined, exclude: [], limit: 200 })).map((row) => row.id);
      expect(order).toEqual([a.runIds[0], b.runIds[0], c.runIds[0], a.runIds[1], b.runIds[1], a.runIds[2], a.runIds[3], a.runIds[4]]);
      // The limit caps the round, after the round-robin.
      const capped = (await dueAutomationRunsWithoutEmail(db, { now: NOW, vendorId: undefined, exclude: [], limit: 4 })).map((row) => row.id);
      expect(capped).toEqual([a.runIds[0], b.runIds[0], c.runIds[0], a.runIds[1]]);
      // Never more than EMAIL_FREE_SCAN_LIMIT, whatever the caller asks for.
      expect(EMAIL_FREE_SCAN_LIMIT).toBe(200);
      const huge = await dueAutomationRunsWithoutEmail(db, { now: NOW, vendorId: a.t.vendor.id, exclude: [a.runIds[0]!], limit: 10_000 });
      expect(huge.map((row) => row.id)).toEqual(a.runIds.slice(1));
      await expect(dueAutomationRunsWithoutEmail(db, { now: NOW, vendorId: undefined, exclude: [], limit: 0 })).resolves.toEqual([]);
    });

    it("a worker round without e-mail capacity shares its run budget between the vendors instead of draining the oldest vendor first", async () => {
      const { a, b, c } = await threeVendors();
      // No e-mail provider: no e-mail capacity, so only the e-mail-free catch-up runs.
      vi.stubEnv("RESEND_API_KEY", "");
      const first = await processDueDelayedStepRuns({ now: NOW, budget: { runs: 3 }, onConfigurationError: () => undefined });
      expect(first).toEqual([
        { runId: a.runIds[0], status: "executed" },
        { runId: b.runIds[0], status: "executed" },
        { runId: c.runIds[0], status: "executed" },
      ]);
      const second = await processDueDelayedStepRuns({ now: NOW, budget: { runs: 3 }, onConfigurationError: () => undefined });
      expect(second).toEqual([
        { runId: a.runIds[1], status: "executed" },
        { runId: b.runIds[1], status: "executed" },
        { runId: a.runIds[2], status: "executed" },
      ]);
      await expect(db.customerTagAssignment.count({ where: { vendorId: c.t.vendor.id, tag: "第二天" } })).resolves.toBe(1);
      await expect(db.customerTagAssignment.count({ where: { vendorId: b.t.vendor.id, tag: "第二天" } })).resolves.toBe(2);
    });
  });
});

// Q-18: a new or edited step may only use an e-mail template that has its link on
// the rule's trigger (or next to a voucher in the same step); a step stored
// before that keeps running exactly as it was.
describe("Q-18: e-mail templates by trigger", () => {
  const email = (template: string) => ({ type: "send_email_notification", template });
  const input = (actions: unknown[], delayMinutes = 60) => ({ delayMinutes, condition: { type: "always" }, actions, isActive: true });
  const stored = (t: Tenant, ruleId: string) => db.automationRuleStep.findMany({ where: { vendorId: t.vendor.id, ruleId }, orderBy: { delayMinutes: "asc" } });

  it.each([
    ["form_registered", "class_reminder"],
    ["form_registered", "repurchase_followup"],
    ["consultation_booked", "webinar_replay"],
    ["consultation_no_show", "class_reminder"],
    ["form_no_show", "consultation_confirmation"],
    ["form_no_show", "class_reminder"],
  ])("refuses to add a %s step with %s and stores nothing", async (trigger, template) => {
    const t = await tenant();
    await db.vendor.update({ where: { id: t.vendor.id }, data: { betaFeatureGrants: ["automation_delayed_steps", "automation_form_no_show"] } });
    const r = await rule(t, { trigger });
    await expect(createAutomationRuleStep({ vendorId: t.vendor.id, ruleId: r.id, linePushAllowed: true, step: input([email(template)]) })).resolves.toEqual({ ok: false, code: "email_template_unavailable" });
    await expect(stored(t, r.id)).resolves.toEqual([]);
  });

  it.each([
    ["consultation_booked", "consultation_confirmation"],
    ["consultation_no_show", "consultation_confirmation"],
    ["form_no_show", "webinar_replay"],
  ])("adds a %s step with %s", async (trigger, template) => {
    const t = await tenant();
    await db.vendor.update({ where: { id: t.vendor.id }, data: { betaFeatureGrants: ["automation_delayed_steps", "automation_form_no_show"] } });
    const r = await rule(t, { trigger });
    await expect(createAutomationRuleStep({ vendorId: t.vendor.id, ruleId: r.id, linePushAllowed: true, step: input([email(template)]) })).resolves.toMatchObject({ ok: true });
    await expect(stored(t, r.id)).resolves.toHaveLength(1);
  });

  // A2-04: the link-free template works as a delayed step on every trigger.
  describe("generic_message", () => {
    const generic = (subject: string, body: string) => ({ type: "send_email_notification", template: "generic_message", subject, body });

    it.each(["form_registered", "payment_paid", "viewer_watch_progress", "webinar_attended_duration_gte", "consultation_booked", "form_no_show"])("adds a %s step with its own subject and body", async (trigger) => {
      const t = await tenant();
      await db.vendor.update({ where: { id: t.vendor.id }, data: { betaFeatureGrants: ["automation_delayed_steps", "automation_form_no_show", "automation_watch_progress", "automation_watch_duration"] } });
      const r = await rule(t, { trigger, ...(trigger === "viewer_watch_progress" ? { condition: { type: "watch_percent_gte", percent: 50 } } : {}), ...(trigger === "webinar_attended_duration_gte" ? { condition: { type: "watch_minutes_gte", minutes: 15 } } : {}) });
      await expect(createAutomationRuleStep({ vendorId: t.vendor.id, ruleId: r.id, linePushAllowed: true, step: input([generic("謝謝你", "{{vendor_name}} 感謝")]) })).resolves.toMatchObject({ ok: true });
      await expect(stored(t, r.id)).resolves.toMatchObject([{ actions: [generic("謝謝你", "{{vendor_name}} 感謝")] }]);
    });

    it("refuses a bad subject or a variable the trigger cannot supply, and stores nothing", async () => {
      const t = await tenant();
      const r = await rule(t);
      await expect(createAutomationRuleStep({ vendorId: t.vendor.id, ruleId: r.id, linePushAllowed: true, step: input([generic("a\r\nBcc: x@evil.test", "內文")]) })).resolves.toEqual({ ok: false, code: "invalid_step" });
      await expect(createAutomationRuleStep({ vendorId: t.vendor.id, ruleId: r.id, linePushAllowed: true, step: input([generic("謝謝", "{{voucher_url}}")]) })).resolves.toEqual({ ok: false, code: "invalid_email_content" });
      await expect(createAutomationRuleStep({ vendorId: t.vendor.id, ruleId: r.id, linePushAllowed: true, step: input([{ type: "send_email_notification", template: "generic_message" }]) })).resolves.toEqual({ ok: false, code: "invalid_step" });
      await expect(stored(t, r.id)).resolves.toEqual([]);
    });
  });

  it("adds a 追購通知 step on any trigger only next to the step's own voucher", async () => {
    const t = await tenant();
    const r = await rule(t);
    const voucher = { type: "issue_repurchase_voucher", productId: t.product.id, discountType: "fixed", discountValue: 10_000, expiresInDays: 7 };
    await expect(createAutomationRuleStep({ vendorId: t.vendor.id, ruleId: r.id, linePushAllowed: true, step: input([email("repurchase_followup")]) })).resolves.toEqual({ ok: false, code: "email_template_unavailable" });
    // A voucher on the rule's immediate actions does not count: the step has its own link.
    const withImmediate = await rule(t, { actions: [voucher] });
    await expect(createAutomationRuleStep({ vendorId: t.vendor.id, ruleId: withImmediate.id, linePushAllowed: true, step: input([email("repurchase_followup")]) })).resolves.toEqual({ ok: false, code: "email_template_unavailable" });
    await expect(createAutomationRuleStep({ vendorId: t.vendor.id, ruleId: r.id, linePushAllowed: true, step: input([voucher, email("repurchase_followup")]) })).resolves.toMatchObject({ ok: true });
  });

  it("refuses to edit a step into a template without a link, but lets an edit keep the one a stored step already has", async () => {
    const t = await tenant();
    const r = await rule(t);
    const legacy = await step(t, r.id, 60, [EMAIL_ACTION]);
    // Only the delay changes: the stored template stays.
    await expect(updateAutomationRuleStep({ vendorId: t.vendor.id, ruleId: r.id, stepId: legacy.id, linePushAllowed: true, step: input([EMAIL_ACTION], 120) })).resolves.toMatchObject({ ok: true });
    // Another template with no link is still refused, and the step is left as it was.
    await expect(updateAutomationRuleStep({ vendorId: t.vendor.id, ruleId: r.id, stepId: legacy.id, linePushAllowed: true, step: input([email("class_reminder")], 120) })).resolves.toEqual({ ok: false, code: "email_template_unavailable" });
    await expect(stored(t, r.id)).resolves.toMatchObject([{ id: legacy.id, delayMinutes: 120, actions: [EMAIL_ACTION] }]);
    // Dropping the e-mail is fine.
    await expect(updateAutomationRuleStep({ vendorId: t.vendor.id, ruleId: r.id, stepId: legacy.id, linePushAllowed: true, step: input([TAG_ACTION], 120) })).resolves.toMatchObject({ ok: true });
  });

  it("still runs a step stored with a template that has no link, as it did before", async () => {
    const t = await tenant();
    const r = await rule(t);
    // Stored directly (as before this check): 追購通知 with no voucher on a registration rule.
    await step(t, r.id, 60, [TAG_ACTION, EMAIL_ACTION]);
    const lead = await registration(t);
    await registered(t, lead);
    const run = await onlyRun(t);
    await expect(work(t, after(run.anchorAt, 61 * MINUTE))).resolves.toEqual([{ runId: run.id, status: "executed", emailsQueued: 1 }]);
    // Nothing about it changes: the mail is still queued (its other lines remain), the step completes.
    const log = await db.automationExecutionLog.findFirstOrThrow({ where: { vendorId: t.vendor.id, ruleId: r.id, status: "completed" }, orderBy: { createdAt: "desc" } });
    expect(log.actionResults).toMatchObject({ results: [{ status: "tagged" }, { type: "send_email_notification", status: "queued", template: "repurchase_followup" }] });
  });
});
