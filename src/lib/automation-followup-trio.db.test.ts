import { randomBytes, randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// WO-B5「追單三件套」on the disposable PostgreSQL database: the Server
// Action, the rules, steps, audit logs, the watch pass, the delayed-step worker
// and the e-mail dispatch are real. Synthetic: the session, CSRF, Next.js,
// the e-mail provider, the post-response send and monitoring. Orders are
// written directly (their checkout is covered by its own tests); no payment,
// e-mail or LINE service is called.
const runtime = vi.hoisted(() => ({
  actor: null as null | { user: { id: string }; vendor: { id: string; betaFeatureGrants: string[] }; member: { role: string } },
}));
const monitoring = vi.hoisted(() => ({ captureOperationalError: vi.fn() }));
const provider = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@/lib/monitoring", async (original) => ({
  ...await original<typeof import("@/lib/monitoring")>(),
  captureOperationalError: monitoring.captureOperationalError,
}));
vi.mock("@/lib/email-delivery-immediate", async (original) => ({
  ...await original<typeof import("@/lib/email-delivery-immediate")>(),
  scheduleImmediateEmailDispatch: vi.fn(),
}));
vi.mock("@/lib/email", async (original) => ({ ...await original<typeof import("@/lib/email")>(), sendTransactionalEmail: provider.send }));
vi.mock("next/navigation", () => ({ redirect: (url: string): never => { throw new Error(`redirect:${url}`); } }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));
vi.mock("@/lib/auth", () => ({
  requireVendorManagerMember: async () => {
    if (!runtime.actor) throw new Error("redirect:/login");
    return { auth: {}, ...runtime.actor };
  },
}));

import { applyFollowupTrioAction } from "@/app/actions/automation-followup-trio-actions";
import { toggleAutomationRuleAction } from "@/app/actions/automation-actions";
import { runDelayedStepWorker } from "@/lib/automation-delayed-steps";
import { AUTOMATION_STEP_EMAIL_TRIGGER } from "@/lib/automation-email-trigger";
import { applyFollowupTrio, followupTrioRuleId, loadFollowupTrioState } from "@/lib/automation-followup-trio";
import { FOLLOWUP_TRIO_DEFAULT_EMAILS, FOLLOWUP_TRIO_KINDS, FOLLOWUP_TRIO_WATCHED_TAG, type FollowupTrioKind } from "@/lib/automation-followup-trio-content";
import { automationCustomerKeyHash } from "@/lib/automation-workflow";
import { getDb } from "@/lib/db";
import { AUTOMATION_STEP_PURCHASED_SUPERSEDED_CODE } from "@/lib/delayed-step-runs";
import { dispatchEmailDelivery } from "@/lib/email-delivery";
import { runWatchProgressAutomation, watchProgressEventId } from "@/lib/watch-progress-automation";

vi.setConfig({ testTimeout: 60_000 });

const db = getDb();
const vendorIds: string[] = [];
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const VIDEO_SECONDS = 600;
const ALL_GRANTS = ["automation_form_no_show", "automation_watch_progress", "automation_delayed_steps"];
const ago = (ms: number) => new Date(Date.now() - ms);
const after = (anchor: Date, ms: number) => new Date(anchor.getTime() + ms);

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "followup-trio-disposable-secret-longer-than-thirty-two-bytes");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://followup-trio.example.test");
  vi.stubEnv("RESEND_API_KEY", "re_synthetic_followup_trio");
  vi.stubEnv("EMAIL_FROM", "CelebrateDeal <no-reply@example.test>");
  provider.send.mockReset();
  provider.send.mockResolvedValue({ id: "synthetic-provider-message" });
  monitoring.captureOperationalError.mockClear();
  runtime.actor = null;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await db.vendor.deleteMany({ where: { id: { in: vendorIds.splice(0) } } });
});

async function tenant(grants: string[] = ALL_GRANTS) {
  const key = randomUUID().slice(0, 12);
  const vendor = await db.vendor.create({
    data: { name: `追單商家 ${key}`, slug: `followup-trio-${key}`, email: `vendor-${key}@example.test`, passwordHash: "synthetic-only", betaFeatureGrants: grants },
  });
  vendorIds.push(vendor.id);
  const form = await db.registrationForm.create({
    data: { vendorId: vendor.id, name: "報名表", slug: `trio-form-${key}`, headline: "報名", fields: [{ key: "email", label: "Email", type: "email", required: true }] },
  });
  const video = await db.video.create({
    data: { vendorId: vendor.id, title: "預錄影片", videoUrl: "https://media.example.test/trio.mp4", durationSec: VIDEO_SECONDS, status: "ready", sourceType: "url" },
  });
  return { vendor, form, video };
}

type Tenant = Awaited<ReturnType<typeof tenant>>;

/** Acts as the tenant's owner, with the grants the session would carry (or other ones, as a revoked grant). */
function actAs(t: Tenant, grants: string[] = t.vendor.betaFeatureGrants) {
  runtime.actor = { user: { id: `owner-${t.vendor.id}` }, vendor: { id: t.vendor.id, betaFeatureGrants: grants }, member: { role: "owner" } };
}

function form(entries: Record<string, string> = {}) {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) data.set(key, value);
  return data;
}

function trioRules(t: Tenant) {
  return db.automationRule.findMany({ where: { vendorId: t.vendor.id }, orderBy: { id: "asc" }, include: { steps: true } });
}

const ruleId = (t: Tenant, kind: FollowupTrioKind) => followupTrioRuleId(t.vendor.id, kind);

function live(t: Tenant) {
  return db.live.create({
    data: { vendorId: t.vendor.id, formId: t.form.id, videoId: t.video.id, title: "追單直播", slug: `trio-live-${randomUUID().slice(0, 12)}`, scheduledAt: ago(HOUR), status: "scheduled", streamMode: "vod" },
  });
}

function registrant(t: Tenant, liveId: string, options: { formId?: string; email?: string; createdAt?: Date } = {}) {
  const createdAt = options.createdAt ?? ago(6 * HOUR);
  return db.formSubmission.create({
    data: {
      formId: options.formId ?? t.form.id,
      liveId,
      name: "王小明",
      email: options.email ?? `lead-${randomUUID().slice(0, 8)}@example.test`,
      verificationStatus: "VERIFIED",
      verifiedAt: new Date(createdAt.getTime() + HOUR / 2),
      createdAt,
    },
  });
}

/** A second registration form of the tenant (a funnel page's form next to the site's own). */
function secondForm(t: Tenant) {
  return db.registrationForm.create({
    data: { vendorId: t.vendor.id, name: "漏斗報名表", slug: `trio-form-b-${randomUUID().slice(0, 12)}`, headline: "報名", fields: [{ key: "email", label: "Email", type: "email", required: true }] },
  });
}

/**
 * Review M-1(a): the same address registered for the same Live through form
 * A (6 h ago) and, later, form B (2 h ago); B is the registration that
 * watched half.
 */
async function registeredTwice(t: Tenant) {
  const session = await live(t);
  const formB = await secondForm(t);
  const email = `twice-${randomUUID().slice(0, 8)}@example.test`;
  const first = await registrant(t, session.id, { email, createdAt: ago(6 * HOUR) });
  const second = await registrant(t, session.id, { formId: formB.id, email, createdAt: ago(2 * HOUR) });
  await watchedHalf(t, session.id, second.id);
  return { first, second, email };
}

function watchedHalf(t: Tenant, liveId: string, formSubmissionId: string) {
  return db.liveWatchProgress.create({
    data: { vendorId: t.vendor.id, liveId, formSubmissionId, watchedSeconds: VIDEO_SECONDS / 2, firstCreditedAt: ago(20 * MINUTE), lastCreditedAt: ago(10 * MINUTE) },
  });
}

/** A paid, non-test order of this registrant's address at this vendor (what a real checkout and paid webhook leave). */
function purchase(t: Tenant, email: string, paidAt = new Date(), status: "paid" | "refunded" = "paid") {
  return db.commerceOrder.create({
    data: {
      vendorId: t.vendor.id,
      automationCustomerKeyHash: automationCustomerKeyHash(t.vendor.id, email),
      orderNumber: `TRIO-${randomUUID().slice(0, 12)}`,
      checkoutIdempotencyKey: randomUUID(),
      checkoutIdentityHash: randomBytes(32).toString("base64url"),
      status,
      subtotalAmountCents: 1_000,
      totalAmountCents: 1_000,
      paidAmountCents: 1_000,
      refundedAmountCents: status === "refunded" ? 1_000 : 0,
      paidAt,
      refundedAt: status === "refunded" ? paidAt : null,
      buyerEncryptedEnvelope: "synthetic-not-real-pii",
      buyerMaskedName: "合成買家",
      buyerMaskedEmail: "s***@example.test",
    },
  });
}

/** Applies the trio as the owner and switches the 看過沒買 rule on, dated before the watch credits so the pass picks them up. */
async function watchedRuleOn(t: Tenant) {
  actAs(t);
  await expect(applyFollowupTrioAction(form())).resolves.toMatchObject({ status: "success" });
  await expect(toggleAutomationRuleAction(form({ ruleId: ruleId(t, "watched_not_bought") }))).rejects.toThrow("updated=toggled");
  await db.automationRule.update({ where: { id: ruleId(t, "watched_not_bought") }, data: { updatedAt: ago(3 * HOUR) } });
}

function watchLogs(t: Tenant) {
  return db.automationExecutionLog.findMany({
    where: { vendorId: t.vendor.id, trigger: "viewer_watch_progress" },
    select: { ruleId: true, eventId: true, status: true, subjectKeyHash: true },
  });
}

function stepMails(t: Tenant) {
  return db.emailDelivery.findMany({ where: { vendorId: t.vendor.id, trigger: AUTOMATION_STEP_EMAIL_TRIGGER }, orderBy: { createdAt: "asc" } });
}

describe("一鍵套用追單三件套 (WO-B5)", () => {
  it("creates the three rules switched off for the session's vendor only, with the delayed e-mail step and audit logs", async () => {
    const a = await tenant();
    const b = await tenant();
    actAs(a);
    const result = await applyFollowupTrioAction(form());
    expect(result).toEqual({
      status: "success",
      rules: [
        { kind: "no_show", status: "inactive", available: true, missingFeatures: [] },
        { kind: "watched_not_bought", status: "inactive", available: true, missingFeatures: [], stepMissing: false },
        { kind: "purchased", status: "inactive", available: true, missingFeatures: [], otherPaymentRules: 0 },
      ],
      outcomes: FOLLOWUP_TRIO_KINDS.map((kind) => ({ kind, outcome: "created" })),
    });

    const rules = await trioRules(a);
    expect(rules.map((rule) => rule.id).sort()).toEqual(FOLLOWUP_TRIO_KINDS.map((kind) => ruleId(a, kind)).sort());
    expect(rules.every((rule) => rule.isActive === false)).toBe(true);
    const byId = new Map(rules.map((rule) => [rule.id, rule]));
    expect(byId.get(ruleId(a, "no_show"))).toMatchObject({
      trigger: "form_no_show", condition: { type: "always" }, actions: [{ type: "send_email_notification", template: "webinar_replay" }], steps: [],
    });
    const watched = byId.get(ruleId(a, "watched_not_bought"))!;
    expect(watched).toMatchObject({
      trigger: "viewer_watch_progress",
      condition: { type: "watch_percent_gte", percent: 50, stopOnPurchase: true },
      actions: [{ type: "add_customer_tag", tag: FOLLOWUP_TRIO_WATCHED_TAG }],
    });
    expect(watched.steps).toEqual([expect.objectContaining({
      vendorId: a.vendor.id,
      delayMinutes: 1_440,
      isActive: true,
      actions: [{ type: "send_email_notification", template: "generic_message", ...FOLLOWUP_TRIO_DEFAULT_EMAILS.watched_not_bought }],
    })]);
    expect(byId.get(ruleId(a, "purchased"))).toMatchObject({
      trigger: "payment_paid",
      condition: { type: "order_amount_gte", amountCents: 100 },
      actions: [{ type: "send_email_notification", template: "generic_message", ...FOLLOWUP_TRIO_DEFAULT_EMAILS.purchased }],
      steps: [],
    });
    await expect(db.auditLog.count({ where: { vendorId: a.vendor.id, action: "create_automation_followup_trio" } })).resolves.toBe(3);

    await expect(trioRules(b)).resolves.toEqual([]);
    await expect(db.auditLog.count({ where: { vendorId: b.vendor.id } })).resolves.toBe(0);
  });

  it("is idempotent: a second press, two at once, and a press after deleting one rule leave one rule per kind", async () => {
    const t = await tenant();
    actAs(t);
    await applyFollowupTrioAction(form());
    const second = await applyFollowupTrioAction(form());
    expect(second).toMatchObject({ status: "success", outcomes: FOLLOWUP_TRIO_KINDS.map((kind) => ({ kind, outcome: "exists" })) });
    await expect(db.automationRule.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(3);
    await expect(db.automationRuleStep.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(1);
    await expect(db.auditLog.count({ where: { vendorId: t.vendor.id, action: "create_automation_followup_trio" } })).resolves.toBe(3);

    // Two tabs at once on a fresh vendor.
    const other = await tenant();
    const actor = { actorId: "owner-other", actorLabel: "owner", ipAddress: null, userAgent: null };
    const results = await Promise.all([0, 1].map(() => applyFollowupTrio(db, { vendor: other.vendor, emails: FOLLOWUP_TRIO_DEFAULT_EMAILS, actor })));
    expect(results.map((result) => result.status)).toEqual(["applied", "applied"]);
    expect(results.flatMap((result) => (result.status === "applied" ? result.outcomes : [])).filter(({ outcome }) => outcome === "created").map(({ kind }) => kind).sort()).toEqual([...FOLLOWUP_TRIO_KINDS].sort());
    await expect(db.auditLog.count({ where: { vendorId: other.vendor.id, action: "create_automation_followup_trio" } })).resolves.toBe(3);
    await expect(db.automationRule.count({ where: { vendorId: other.vendor.id } })).resolves.toBe(3);
    await expect(db.automationRuleStep.count({ where: { vendorId: other.vendor.id } })).resolves.toBe(1);

    // A rule the merchant deleted comes back on the next press; the others stay untouched.
    await db.automationRule.delete({ where: { id: ruleId(t, "watched_not_bought") } });
    const again = await applyFollowupTrioAction(form());
    expect(again).toMatchObject({ outcomes: [
      { kind: "no_show", outcome: "exists" },
      { kind: "watched_not_bought", outcome: "created" },
      { kind: "purchased", outcome: "exists" },
    ] });
    await expect(db.automationRuleStep.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(1);
  });

  it("creates nothing whose closed-beta grant is missing (需由平台開通), and the missing rule once the platform grants it", async () => {
    const t = await tenant([]);
    actAs(t);
    const result = await applyFollowupTrioAction(form());
    expect(result).toEqual({
      status: "success",
      rules: [
        { kind: "no_show", status: "not_created", available: false, missingFeatures: ["未出席追蹤"] },
        { kind: "watched_not_bought", status: "not_created", available: false, missingFeatures: ["觀看進度追蹤", "延遲寄送"], stepMissing: false },
        { kind: "purchased", status: "inactive", available: true, missingFeatures: [], otherPaymentRules: 0 },
      ],
      outcomes: [
        { kind: "no_show", outcome: "needs_platform" },
        { kind: "watched_not_bought", outcome: "needs_platform" },
        { kind: "purchased", outcome: "created" },
      ],
    });
    await expect(db.automationRule.findMany({ where: { vendorId: t.vendor.id }, select: { id: true } })).resolves.toEqual([{ id: ruleId(t, "purchased") }]);
    // The vendor row is untouched: the action never opens a grant.
    await expect(db.vendor.findUniqueOrThrow({ where: { id: t.vendor.id }, select: { betaFeatureGrants: true } })).resolves.toEqual({ betaFeatureGrants: [] });

    actAs(t, ["automation_form_no_show"]);
    await expect(applyFollowupTrioAction(form())).resolves.toMatchObject({ outcomes: [
      { kind: "no_show", outcome: "created" },
      { kind: "watched_not_bought", outcome: "needs_platform" },
      { kind: "purchased", outcome: "exists" },
    ] });
  });

  it("refuses to switch on a rule whose grant was closed after it was created, but switches on 已購買", async () => {
    const t = await tenant();
    actAs(t);
    await applyFollowupTrioAction(form());
    actAs(t, []);
    await expect(toggleAutomationRuleAction(form({ ruleId: ruleId(t, "no_show") }))).rejects.toThrow("error=trigger_unavailable");
    await expect(toggleAutomationRuleAction(form({ ruleId: ruleId(t, "watched_not_bought") }))).rejects.toThrow("error=trigger_unavailable");
    await expect(toggleAutomationRuleAction(form({ ruleId: ruleId(t, "purchased") }))).rejects.toThrow("updated=toggled");
    await expect(db.automationRule.findMany({ where: { vendorId: t.vendor.id, isActive: true }, select: { id: true } })).resolves.toEqual([{ id: ruleId(t, "purchased") }]);
  });

  it("review m-1: refuses to switch on 看過沒買 once only the delayed-step grant was closed (it would only tag)", async () => {
    const t = await tenant();
    actAs(t);
    await applyFollowupTrioAction(form());
    actAs(t, ["automation_form_no_show", "automation_watch_progress"]);
    await expect(toggleAutomationRuleAction(form({ ruleId: ruleId(t, "watched_not_bought") }))).rejects.toThrow("error=delayed_steps_unavailable");
    await expect(toggleAutomationRuleAction(form({ ruleId: ruleId(t, "no_show") }))).rejects.toThrow("updated=toggled");
    await expect(db.automationRule.findUniqueOrThrow({ where: { id: ruleId(t, "watched_not_bought") } })).resolves.toMatchObject({ isActive: false });
    // Switching it off always works.
    actAs(t);
    await expect(toggleAutomationRuleAction(form({ ruleId: ruleId(t, "watched_not_bought") }))).rejects.toThrow("updated=toggled");
    actAs(t, ["automation_form_no_show", "automation_watch_progress"]);
    await expect(toggleAutomationRuleAction(form({ ruleId: ruleId(t, "watched_not_bought") }))).rejects.toThrow("updated=toggled");
    await expect(db.automationRule.findUniqueOrThrow({ where: { id: ruleId(t, "watched_not_bought") } })).resolves.toMatchObject({ isActive: false });
  });

  it("review m-2: a press restores the e-mail step of a 看過沒買 rule whose steps were all deleted, once", async () => {
    const t = await tenant();
    actAs(t);
    await applyFollowupTrioAction(form());
    await db.automationRuleStep.deleteMany({ where: { vendorId: t.vendor.id, ruleId: ruleId(t, "watched_not_bought") } });
    const before = await applyFollowupTrioAction(form());
    expect(before).toMatchObject({ status: "success", outcomes: [
      { kind: "no_show", outcome: "exists" },
      { kind: "watched_not_bought", outcome: "step_restored" },
      { kind: "purchased", outcome: "exists" },
    ] });
    if (before.status !== "success") throw new Error("unreachable");
    expect(before.rules.find((rule) => rule.kind === "watched_not_bought")).toMatchObject({ status: "inactive", stepMissing: false });
    await expect(db.automationRuleStep.findMany({ where: { vendorId: t.vendor.id, ruleId: ruleId(t, "watched_not_bought") }, select: { delayMinutes: true, isActive: true, actions: true } })).resolves.toEqual([
      { delayMinutes: 1_440, isActive: true, actions: [{ type: "send_email_notification", template: "generic_message", ...FOLLOWUP_TRIO_DEFAULT_EMAILS.watched_not_bought }] },
    ]);
    await expect(db.auditLog.count({ where: { vendorId: t.vendor.id, action: "restore_automation_followup_trio_step" } })).resolves.toBe(1);
    await expect(applyFollowupTrioAction(form())).resolves.toMatchObject({ outcomes: [{ outcome: "exists" }, { outcome: "exists" }, { outcome: "exists" }] });
    await expect(db.automationRuleStep.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(1);
  });

  it("re-review R-1: never restores the step of a 看過沒買 rule that is switched on, and leaves its runs alone", async () => {
    const t = await tenant();
    await watchedRuleOn(t);
    const session = await live(t);
    const lead = await registrant(t, session.id);
    await watchedHalf(t, session.id, lead.id);
    await runWatchProgressAutomation({ vendorIds: [t.vendor.id] });
    const run = await db.delayedStepRun.findFirstOrThrow({ where: { vendorId: t.vendor.id } });
    expect(run.status).toBe("active");
    await db.automationRuleStep.deleteMany({ where: { vendorId: t.vendor.id, ruleId: ruleId(t, "watched_not_bought") } });

    const pressed = await applyFollowupTrioAction(form());
    expect(pressed).toMatchObject({ status: "success", outcomes: [
      { kind: "no_show", outcome: "exists" },
      { kind: "watched_not_bought", outcome: "step_missing_active" },
      { kind: "purchased", outcome: "exists" },
    ] });
    if (pressed.status !== "success") throw new Error("unreachable");
    expect(pressed.rules.find((rule) => rule.kind === "watched_not_bought")).toMatchObject({ status: "active", stepMissing: true });
    await expect(db.automationRuleStep.count({ where: { vendorId: t.vendor.id, ruleId: ruleId(t, "watched_not_bought") } })).resolves.toBe(0);
    await expect(db.auditLog.count({ where: { vendorId: t.vendor.id, action: "restore_automation_followup_trio_step" } })).resolves.toBe(0);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toEqual(run);
    await expect(db.automationRule.findUniqueOrThrow({ where: { id: ruleId(t, "watched_not_bought") } })).resolves.toMatchObject({ isActive: true });

    // Switched off in /settings/automations first, the next press restores it.
    await expect(toggleAutomationRuleAction(form({ ruleId: ruleId(t, "watched_not_bought") }))).rejects.toThrow("updated=toggled");
    await expect(applyFollowupTrioAction(form())).resolves.toMatchObject({ outcomes: [{ outcome: "exists" }, { outcome: "step_restored" }, { outcome: "exists" }] });
    await expect(db.automationRuleStep.count({ where: { vendorId: t.vendor.id, ruleId: ruleId(t, "watched_not_bought") } })).resolves.toBe(1);
    await expect(db.automationRule.findUniqueOrThrow({ where: { id: ruleId(t, "watched_not_bought") } })).resolves.toMatchObject({ isActive: false });
  });

  it("re-review N-1: answers busy and writes nothing when the rule stays locked past the lock timeout", async () => {
    const t = await tenant();
    actAs(t);
    await applyFollowupTrioAction(form());
    await db.automationRuleStep.deleteMany({ where: { vendorId: t.vendor.id, ruleId: ruleId(t, "watched_not_bought") } });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    // Another writer (a step edit, a toggle) holding the 看過沒買 rule's row lock.
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "AutomationRule" WHERE "id" = ${ruleId(t, "watched_not_bought")} FOR UPDATE`;
      locked();
      await released;
    }, { maxWait: 5_000, timeout: 30_000 });
    await isLocked;
    let result: Awaited<ReturnType<typeof applyFollowupTrioAction>>;
    try {
      result = await applyFollowupTrioAction(form());
    } finally {
      release();
      await holder;
    }
    expect(result).toEqual({ status: "error", message: "規則正在被其他人修改或執行，這次沒有建立或補回任何規則。請稍後再按一次「一鍵套用」。" });
    await expect(db.automationRuleStep.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(0);
    await expect(db.auditLog.count({ where: { vendorId: t.vendor.id, action: "restore_automation_followup_trio_step" } })).resolves.toBe(0);
  }, 30_000);

  it("review m-3: one failure leaves no rule, step or audit log of the press", async () => {
    const t = await tenant();
    const failingDb = {
      automationRule: db.automationRule,
      $transaction: ((callback: (tx: unknown) => Promise<unknown>, options?: unknown) => db.$transaction(async (tx) => callback(new Proxy(tx, {
        get(target, property, receiver) {
          if (property !== "automationRuleStep") return Reflect.get(target, property, receiver);
          return { create: async () => { throw new Error("synthetic step failure"); } };
        },
      })), options as never)) as typeof db.$transaction,
    };
    const actor = { actorId: "owner", actorLabel: "owner", ipAddress: null, userAgent: null };
    await expect(applyFollowupTrio(failingDb, { vendor: t.vendor, emails: FOLLOWUP_TRIO_DEFAULT_EMAILS, actor })).rejects.toThrow("synthetic step failure");
    await expect(db.automationRule.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(0);
    await expect(db.auditLog.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(0);
  });

  it("review m-4: skips 已購買 by default when the vendor already has a payment_paid rule, and creates it when the merchant asks", async () => {
    const t = await tenant();
    await db.automationRule.create({
      data: { vendorId: t.vendor.id, name: "商家自己的感謝信", trigger: "payment_paid", condition: { type: "order_amount_gte", amountCents: 100 }, actions: [{ type: "add_customer_tag", tag: "買家" }], isActive: true },
    });
    actAs(t);
    const first = await applyFollowupTrioAction(form());
    expect(first).toMatchObject({ status: "success", outcomes: [
      { kind: "no_show", outcome: "created" },
      { kind: "watched_not_bought", outcome: "created" },
      { kind: "purchased", outcome: "skipped" },
    ] });
    if (first.status !== "success") throw new Error("unreachable");
    expect(first.rules.find((rule) => rule.kind === "purchased")).toMatchObject({ status: "not_created", otherPaymentRules: 1 });
    await expect(db.automationRule.findUnique({ where: { id: ruleId(t, "purchased") } })).resolves.toBeNull();

    await expect(applyFollowupTrioAction(form({ purchased_choice: "skip" }))).resolves.toMatchObject({ outcomes: [{ outcome: "exists" }, { outcome: "exists" }, { outcome: "skipped" }] });
    await expect(applyFollowupTrioAction(form({ purchased_choice: "create" }))).resolves.toMatchObject({ outcomes: [{ outcome: "exists" }, { outcome: "exists" }, { kind: "purchased", outcome: "created" }] });
    await expect(db.automationRule.findUniqueOrThrow({ where: { id: ruleId(t, "purchased") } })).resolves.toMatchObject({ isActive: false, trigger: "payment_paid" });
  });

  it("re-review R-2: without the merchant's tick the server decides from the rules at the press, not from the page", async () => {
    const t = await tenant();
    actAs(t);
    // The page loaded without other payment rules ...
    await expect(loadFollowupTrioState(db, t.vendor)).resolves.toContainEqual(expect.objectContaining({ kind: "purchased", otherPaymentRules: 0 }));
    // ... then another tab added one before the press.
    await db.automationRule.create({
      data: { vendorId: t.vendor.id, name: "另一個分頁的感謝信", trigger: "payment_paid", condition: { type: "order_amount_gte", amountCents: 100 }, actions: [{ type: "add_customer_tag", tag: "買家" }], isActive: false },
    });
    await expect(applyFollowupTrioAction(form())).resolves.toMatchObject({ outcomes: [{ outcome: "created" }, { outcome: "created" }, { kind: "purchased", outcome: "skipped" }] });
    await expect(db.automationRule.findUnique({ where: { id: ruleId(t, "purchased") } })).resolves.toBeNull();
  });

  it("never reaches another tenant: B's press creates B's own rules, and B cannot switch on A's", async () => {
    const a = await tenant();
    const b = await tenant();
    actAs(a);
    await applyFollowupTrioAction(form());
    const before = await trioRules(a);

    actAs(b);
    for (const kind of FOLLOWUP_TRIO_KINDS) {
      await expect(toggleAutomationRuleAction(form({ ruleId: ruleId(a, kind) }))).rejects.toThrow("error=not_found");
    }
    await expect(applyFollowupTrioAction(form())).resolves.toMatchObject({ outcomes: FOLLOWUP_TRIO_KINDS.map((kind) => ({ kind, outcome: "created" })) });
    const bRules = await trioRules(b);
    expect(bRules.map((rule) => rule.id).sort()).toEqual(FOLLOWUP_TRIO_KINDS.map((kind) => ruleId(b, kind)).sort());
    expect(bRules.some((rule) => before.some((aRule) => aRule.id === rule.id))).toBe(false);
    await expect(trioRules(a)).resolves.toEqual(before);
  });

  it("rejects an e-mail text with a link and creates nothing", async () => {
    const t = await tenant();
    actAs(t);
    const result = await applyFollowupTrioAction(form({ purchased_subject: "謝謝", purchased_body: "請到 https://evil.example.test 領取" }));
    expect(result).toEqual({ status: "error", message: expect.stringContaining("不能含連結或網址"), invalid: ["purchased"] });
    await expect(db.automationRule.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(0);
  });

  it("asks for a fresh page when the session cannot be checked, and never reaches the database without a session", async () => {
    const t = await tenant();
    await expect(applyFollowupTrioAction(form())).rejects.toThrow("redirect:/login");
    await expect(db.automationRule.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(0);
  });
});

describe("看過沒買: a purchase stops it (WO-B5)", () => {
  it("tags and starts the run only for a registrant who has not bought since registering, and does not pick the buyer up again", async () => {
    const t = await tenant();
    await watchedRuleOn(t);
    const session = await live(t);
    const buyer = await registrant(t, session.id);
    const boughtBefore = await registrant(t, session.id);
    const viewer = await registrant(t, session.id);
    for (const lead of [buyer, boughtBefore, viewer]) await watchedHalf(t, session.id, lead.id);
    await purchase(t, buyer.email, ago(HOUR));
    // A purchase before registering is not a purchase after this Live.
    await purchase(t, boughtBefore.email, ago(7 * HOUR));

    await expect(runWatchProgressAutomation({ vendorIds: [t.vendor.id] })).resolves.toMatchObject({ candidates: 3, completed: 2, skipped: 1, errors: 0 });
    const keyOf = (email: string) => automationCustomerKeyHash(t.vendor.id, email);
    const logs = await watchLogs(t);
    expect(logs).toHaveLength(3);
    expect(logs).toContainEqual({ ruleId: ruleId(t, "watched_not_bought"), eventId: watchProgressEventId(buyer.id, 50), status: "skipped", subjectKeyHash: keyOf(buyer.email) });
    expect(logs).toContainEqual(expect.objectContaining({ eventId: watchProgressEventId(viewer.id, 50), status: "completed" }));
    expect(logs).toContainEqual(expect.objectContaining({ eventId: watchProgressEventId(boughtBefore.id, 50), status: "completed" }));
    const tags = await db.customerTagAssignment.findMany({ where: { vendorId: t.vendor.id }, select: { customerKeyHash: true, tag: true } });
    expect(tags).toHaveLength(2);
    expect(tags).not.toContainEqual(expect.objectContaining({ customerKeyHash: keyOf(buyer.email) }));
    expect(tags.every((tag) => tag.tag === FOLLOWUP_TRIO_WATCHED_TAG)).toBe(true);
    const runs = await db.delayedStepRun.findMany({ where: { vendorId: t.vendor.id }, select: { formSubmissionId: true, automationRuleId: true } });
    expect(runs.map((run) => run.formSubmissionId).sort()).toEqual([viewer.id, boughtBefore.id].sort());
    expect(runs.every((run) => run.automationRuleId === ruleId(t, "watched_not_bought"))).toBe(true);

    await expect(runWatchProgressAutomation({ vendorIds: [t.vendor.id] })).resolves.toMatchObject({ candidates: 0 });
    await expect(watchLogs(t)).resolves.toHaveLength(3);
  });

  it("cancels the run as purchased when the registrant buys before the e-mail is due, even after a refund", async () => {
    const t = await tenant();
    await watchedRuleOn(t);
    const session = await live(t);
    const lead = await registrant(t, session.id);
    await watchedHalf(t, session.id, lead.id);
    await runWatchProgressAutomation({ vendorIds: [t.vendor.id] });
    const run = await db.delayedStepRun.findFirstOrThrow({ where: { vendorId: t.vendor.id } });

    await purchase(t, lead.email, new Date(), "refunded");
    await expect(runDelayedStepWorker({ now: after(run.anchorAt, 1_441 * MINUTE), vendorId: t.vendor.id })).resolves.toEqual([
      expect.objectContaining({ runId: run.id, status: "cancelled" }),
    ]);
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({ status: "cancelled", cancelReason: "purchased" });
    await expect(stepMails(t)).resolves.toEqual([]);
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("supersedes the queued e-mail when the purchase lands after the step ran, and still sends a non-buyer's", async () => {
    const t = await tenant();
    await watchedRuleOn(t);
    const session = await live(t);
    const buyer = await registrant(t, session.id);
    const viewer = await registrant(t, session.id);
    for (const lead of [buyer, viewer]) await watchedHalf(t, session.id, lead.id);
    await runWatchProgressAutomation({ vendorIds: [t.vendor.id] });
    const runs = await db.delayedStepRun.findMany({ where: { vendorId: t.vendor.id } });
    expect(runs).toHaveLength(2);
    const due = new Date(Math.max(...runs.map((run) => run.anchorAt.getTime())) + 1_441 * MINUTE);
    await runDelayedStepWorker({ now: due, vendorId: t.vendor.id });
    const mails = await stepMails(t);
    expect(mails).toHaveLength(2);
    expect(mails.every((mail) => mail.status === "queued")).toBe(true);

    await purchase(t, buyer.email);
    const keyOf = (email: string) => automationCustomerKeyHash(t.vendor.id, email);
    const logOf = async (mailKey: string) => db.automationExecutionLog.findFirstOrThrow({ where: { id: mailKey.split("/")[1]!, vendorId: t.vendor.id } });
    const results = new Map<string, unknown>();
    for (const mail of mails) {
      const log = await logOf(mail.idempotencyKey);
      results.set(log.subjectKeyHash === keyOf(buyer.email) ? "buyer" : "viewer", await dispatchEmailDelivery(mail.id));
    }
    expect(results.get("buyer")).toEqual({ status: "superseded" });
    expect(results.get("viewer")).toEqual({ status: "sent" });
    const stored = await stepMails(t);
    expect(stored.find((mail) => mail.status === "superseded")).toMatchObject({ lastErrorCode: AUTOMATION_STEP_PURCHASED_SUPERSEDED_CODE });
    expect(provider.send).toHaveBeenCalledTimes(1);
  });
});

describe("看過沒買 counts purchases from the first registration for the Live (review M-1(a))", () => {
  it("holds the watch event of a second registration from another form when the order followed the first one", async () => {
    const t = await tenant();
    await watchedRuleOn(t);
    const { second, email } = await registeredTwice(t);
    await purchase(t, email, ago(4 * HOUR));
    await expect(runWatchProgressAutomation({ vendorIds: [t.vendor.id] })).resolves.toMatchObject({ candidates: 1, completed: 0, skipped: 1, errors: 0 });
    await expect(watchLogs(t)).resolves.toEqual([expect.objectContaining({ eventId: watchProgressEventId(second.id, 50), status: "skipped" })]);
    await expect(db.customerTagAssignment.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(0);
    await expect(db.delayedStepRun.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(0);
  });

  it("stops the run at its step, and supersedes its queued e-mail, with the same judgement", async () => {
    const t = await tenant();
    await watchedRuleOn(t);
    const atStep = await registeredTwice(t);
    const atSend = await registeredTwice(t);
    await runWatchProgressAutomation({ vendorIds: [t.vendor.id] });
    const runs = await db.delayedStepRun.findMany({ where: { vendorId: t.vendor.id } });
    expect(runs.map((run) => run.formSubmissionId).sort()).toEqual([atStep.second.id, atSend.second.id].sort());
    const due = new Date(Math.max(...runs.map((run) => run.anchorAt.getTime())) + 1_441 * MINUTE);

    // Paid between the two registrations, after the runs started: the worker stops the first person's run.
    await purchase(t, atStep.email, ago(4 * HOUR));
    const atStepRun = runs.find((run) => run.formSubmissionId === atStep.second.id)!;
    await runDelayedStepWorker({ now: due, vendorId: t.vendor.id });
    await expect(db.delayedStepRun.findUniqueOrThrow({ where: { id: atStepRun.id } })).resolves.toMatchObject({ status: "cancelled", cancelReason: "purchased" });

    // The second person's e-mail is queued, then the same kind of order appears: superseded at send time.
    const [mail] = await stepMails(t);
    expect(mail).toMatchObject({ status: "queued" });
    await purchase(t, atSend.email, ago(4 * HOUR));
    await expect(dispatchEmailDelivery(mail!.id)).resolves.toEqual({ status: "superseded" });
    await expect(db.emailDelivery.findUniqueOrThrow({ where: { id: mail!.id } })).resolves.toMatchObject({ lastErrorCode: AUTOMATION_STEP_PURCHASED_SUPERSEDED_CODE });
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("keeps sending to a returning customer whose order came before the first registration for this Live (owner decision M-1(b))", async () => {
    const t = await tenant();
    await watchedRuleOn(t);
    const { email } = await registeredTwice(t);
    await purchase(t, email, ago(7 * HOUR));
    await expect(runWatchProgressAutomation({ vendorIds: [t.vendor.id] })).resolves.toMatchObject({ candidates: 1, completed: 1, skipped: 0 });
    await expect(db.delayedStepRun.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(1);
  });
});

describe("看過沒買 counts only purchases at the same vendor", () => {
  it("does not hold B's registrant for an order the same address placed at A", async () => {
    const a = await tenant();
    const b = await tenant();
    await watchedRuleOn(b);
    const session = await live(b);
    const lead = await registrant(b, session.id);
    await watchedHalf(b, session.id, lead.id);
    await purchase(a, lead.email);
    await expect(runWatchProgressAutomation({ vendorIds: [b.vendor.id] })).resolves.toMatchObject({ candidates: 1, completed: 1, skipped: 0, errors: 0 });
    await expect(db.delayedStepRun.count({ where: { vendorId: b.vendor.id, formSubmissionId: lead.id } })).resolves.toBe(1);
  });
});
