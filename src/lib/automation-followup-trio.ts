import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import {
  AUTOMATION_DELAYED_STEPS_FEATURE,
  AUTOMATION_FORM_NO_SHOW_FEATURE,
  AUTOMATION_WATCH_PROGRESS_FEATURE,
  automationActionsEmailTemplatesUsable,
  automationConditionStopsOnPurchase,
  parseAutomationRule,
  type AvailableAutomationTrigger,
} from "@/lib/automation-workflow";
import { genericEmailContentUsable, normalizeGenericEmailContent } from "@/lib/automation-generic-email";
import {
  FOLLOWUP_TRIO_DEFAULT_EMAILS,
  FOLLOWUP_TRIO_EDITABLE_KINDS,
  FOLLOWUP_TRIO_FEATURE_LABELS,
  FOLLOWUP_TRIO_KINDS,
  FOLLOWUP_TRIO_PURCHASED_MIN_AMOUNT_CENTS,
  FOLLOWUP_TRIO_RULE_TEXT,
  FOLLOWUP_TRIO_WATCHED_DELAY_MINUTES,
  FOLLOWUP_TRIO_WATCHED_TAG,
  FOLLOWUP_TRIO_WATCH_PERCENT,
  type FollowupTrioEditableKind,
  type FollowupTrioEmail,
  type FollowupTrioKind,
  type FollowupTrioRuleState,
} from "@/lib/automation-followup-trio-content";
import { isFeatureEnabled, type FeatureGateVendor, type GatedFeature } from "@/lib/vendor-feature-toggles";
import { auditSnapshot } from "@/lib/audit";
import { rescheduleActiveRunsForAutomationRule } from "@/lib/automation-delayed-steps";
import { reportCancelledRuleLockWait } from "@/lib/automation-rule-lock";
import { isRuleWriteBusy } from "@/lib/serializable-retry";

/**
 * WO-B5「追單三件套」(docs/domain-workflows.md「追單三件套」): the three
 * follow-up rules the live studio applies in one click.
 *
 * - 未到場: `form_no_show`, the platform's replay e-mail (`webinar_replay`),
 *   sent by the e-mail job about 30 minutes after the registrant's session.
 * - 看過沒買: `viewer_watch_progress` at FOLLOWUP_TRIO_WATCH_PERCENT with
 *   `stopOnPurchase` (automationConditionStopsOnPurchase): the immediate action
 *   is only a customer tag, the e-mail is a delayed step one day later, and a
 *   purchase since first registering for that Live keeps it from being
 *   tagged, stops the run and supersedes a queued e-mail
 *   (hasRegistrantPurchasedSinceRegistering).
 * - 已購買: `payment_paid` from NT$1, the merchant's thank-you text. It fires
 *   for every paid order of the vendor; when the vendor already has other
 *   payment_paid rules it is not created unless the merchant asks for it
 *   (review m-4).
 *
 * Every rule is created switched off (`isActive: false`) and nothing runs
 * until the merchant switches it on in /settings/automations, where switching
 * on checks the trigger's grant again (and, for 看過沒買, the delayed-step
 * grant: automationRuleBlockedWithoutDelayedSteps). A rule whose closed-beta
 * grants the vendor does not hold is not created (`needs_platform`); the
 * platform opens them in /admin/vendor-features, never this code.
 *
 * All or nothing (review m-3): one transaction writes every rule, step and
 * audit log of a press, so a failure leaves nothing behind.
 *
 * Idempotent: each rule's id is derived from the vendor and the kind
 * (followupTrioRuleId) and inserted with ON CONFLICT DO NOTHING, so pressing
 * the button twice (or in two tabs at once) leaves one rule and one step. A
 * rule the merchant deleted is created again by the next apply, and so is the
 * e-mail step of a 看過沒買 rule whose steps were all deleted (review m-2),
 * but only while that rule is switched off (re-review R-1): restoring it on a
 * rule that is on would start its e-mails without the merchant switching
 * anything on.
 * No id comes from the request: the vendor is the session's, and every read
 * and write is bound to it.
 */

type Database = Pick<PrismaClient, "automationRule" | "$transaction">;

const TRIO_TRANSACTION_OPTIONS = { maxWait: 5_000, timeout: 15_000 } as const;

type TrioRuleDefinition = {
  trigger: AvailableAutomationTrigger;
  features: readonly GatedFeature[];
  condition: Record<string, unknown>;
  actions: Array<Record<string, unknown>>;
  step?: { delayMinutes: number; actions: Array<Record<string, unknown>> };
};

/** The closed-beta grants each rule needs (payment_paid needs none). */
const TRIO_FEATURES: Record<FollowupTrioKind, readonly GatedFeature[]> = {
  no_show: [AUTOMATION_FORM_NO_SHOW_FEATURE],
  watched_not_bought: [AUTOMATION_WATCH_PROGRESS_FEATURE, AUTOMATION_DELAYED_STEPS_FEATURE],
  purchased: [],
};

function genericEmailAction(email: FollowupTrioEmail) {
  return { type: "send_email_notification", template: "generic_message", subject: email.subject, body: email.body };
}

function trioRuleDefinition(kind: FollowupTrioKind, emails: Record<FollowupTrioEditableKind, FollowupTrioEmail>): TrioRuleDefinition {
  if (kind === "no_show") {
    return {
      trigger: "form_no_show",
      features: TRIO_FEATURES.no_show,
      condition: { type: "always" },
      actions: [{ type: "send_email_notification", template: "webinar_replay" }],
    };
  }
  if (kind === "watched_not_bought") {
    return {
      trigger: "viewer_watch_progress",
      features: TRIO_FEATURES.watched_not_bought,
      condition: { type: "watch_percent_gte", percent: FOLLOWUP_TRIO_WATCH_PERCENT, stopOnPurchase: true },
      actions: [{ type: "add_customer_tag", tag: FOLLOWUP_TRIO_WATCHED_TAG }],
      step: { delayMinutes: FOLLOWUP_TRIO_WATCHED_DELAY_MINUTES, actions: [genericEmailAction(emails.watched_not_bought)] },
    };
  }
  return {
    trigger: "payment_paid",
    features: TRIO_FEATURES.purchased,
    condition: { type: "order_amount_gte", amountCents: FOLLOWUP_TRIO_PURCHASED_MIN_AMOUNT_CENTS },
    actions: [genericEmailAction(emails.purchased)],
  };
}

/** The rule id of one kind for one vendor: stable, so a second apply finds (and never duplicates) the first one's rule. */
export function followupTrioRuleId(vendorId: string, kind: FollowupTrioKind) {
  return `aft_${createHash("sha256").update(`automation-followup-trio:v1:${vendorId}:${kind}`).digest("hex").slice(0, 32)}`;
}

function missingFeatures(vendor: FeatureGateVendor, kind: FollowupTrioKind) {
  return TRIO_FEATURES[kind].filter((feature) => !isFeatureEnabled(vendor, feature));
}

type StoredTrioRule = { isActive: boolean; _count: { steps: number } };

function stateOf(kind: FollowupTrioKind, vendor: FeatureGateVendor, stored: StoredTrioRule | undefined, otherPaymentRules: number): FollowupTrioRuleState {
  const missing = missingFeatures(vendor, kind);
  return {
    kind,
    status: stored ? (stored.isActive ? "active" : "inactive") : "not_created",
    available: missing.length === 0,
    missingFeatures: missing.map((feature) => FOLLOWUP_TRIO_FEATURE_LABELS[feature] ?? feature),
    ...(kind === "watched_not_bought" ? { stepMissing: Boolean(stored && stored._count.steps === 0) } : {}),
    ...(kind === "purchased" ? { otherPaymentRules } : {}),
  };
}

/**
 * The studio's view of the vendor's three rules: one read of this vendor's
 * trio rules (with their step count, review m-2) and its other payment_paid
 * rules (review m-4).
 */
export async function loadFollowupTrioState(db: Pick<PrismaClient, "automationRule">, vendor: FeatureGateVendor & { id: string }): Promise<FollowupTrioRuleState[]> {
  const ids = FOLLOWUP_TRIO_KINDS.map((kind) => followupTrioRuleId(vendor.id, kind));
  const stored = await db.automationRule.findMany({
    where: { vendorId: vendor.id, OR: [{ id: { in: ids } }, { trigger: "payment_paid" }] },
    select: { id: true, isActive: true, trigger: true, _count: { select: { steps: true } } },
  });
  const byId = new Map(stored.map((rule) => [rule.id, rule]));
  const otherPaymentRules = stored.filter((rule) => rule.trigger === "payment_paid" && !ids.includes(rule.id)).length;
  return FOLLOWUP_TRIO_KINDS.map((kind) => stateOf(kind, vendor, byId.get(followupTrioRuleId(vendor.id, kind)), otherPaymentRules));
}

/**
 * The edited texts from the request, each checked as the rule form checks a
 * `generic_message` (normalized, link-free, only the variables its trigger
 * supplies). A missing pair falls back to the default text; an invalid one is
 * reported by kind.
 */
export function parseFollowupTrioEmails(input: Partial<Record<FollowupTrioEditableKind, { subject?: unknown; body?: unknown }>>) {
  const emails = { ...FOLLOWUP_TRIO_DEFAULT_EMAILS };
  const invalid: FollowupTrioEditableKind[] = [];
  for (const kind of FOLLOWUP_TRIO_EDITABLE_KINDS) {
    const raw = input[kind];
    if (!raw || (raw.subject === undefined && raw.body === undefined)) continue;
    const content = normalizeGenericEmailContent(raw);
    const trigger = kind === "purchased" ? "payment_paid" : "viewer_watch_progress";
    if (!content || !genericEmailContentUsable(trigger, content)) {
      invalid.push(kind);
      continue;
    }
    emails[kind] = content;
  }
  return invalid.length ? { ok: false as const, invalid } : { ok: true as const, emails };
}

/**
 * - `created`: the rule (and its step) was written switched off.
 * - `step_restored`: the 看過沒買 rule existed switched off without any step; its e-mail step was written again (review m-2).
 * - `step_missing_active`: the 看過沒買 rule is switched on without any step; the step is not
 *   restored, since that would start its e-mails at once (re-review R-1). Switch it off first.
 * - `exists`: nothing to do.
 * - `needs_platform`: a closed-beta grant is missing; nothing written.
 * - `skipped`: 已購買 not created because the merchant chose so, or by default
 *   because the vendor has other payment_paid rules (review m-4).
 */
export type FollowupTrioApplyOutcome = "created" | "step_restored" | "step_missing_active" | "exists" | "needs_platform" | "skipped";

/** Who pressed the button, for the audit logs written inside the apply transaction (review m-3). */
export type FollowupTrioAuditActor = { actorId: string; actorLabel: string; ipAddress: string | null; userAgent: string | null };

/** 已購買: create it, skip it, or (no choice sent) create it only when the vendor has no other payment_paid rule. */
export type FollowupTrioPurchasedChoice = "create" | "skip" | undefined;

/** The definition, parsed as the engine will parse it, or an Error: a constant that stopped parsing must never be written. */
function validatedDefinition(kind: FollowupTrioKind, emails: Record<FollowupTrioEditableKind, FollowupTrioEmail>) {
  const definition = trioRuleDefinition(kind, emails);
  const rule = parseAutomationRule({ id: kind, condition: definition.condition, actions: definition.actions });
  const step = definition.step
    ? parseAutomationRule({ id: kind, condition: { type: "always" }, actions: definition.step.actions })
    : null;
  const valid = rule
    && automationActionsEmailTemplatesUsable(definition.trigger, rule.actions)
    && (!definition.step || (step && automationActionsEmailTemplatesUsable(definition.trigger, step.actions)))
    // 「看過沒買」 must keep every message in a delayed step (automationConditionStopsOnPurchase).
    && (!automationConditionStopsOnPurchase(definition.condition) || rule.actions.every((action) => action.type === "add_customer_tag"));
  if (!valid) throw new Error(`Follow-up trio rule ${kind} does not validate.`);
  return definition;
}

type ApplyContext = { tx: Prisma.TransactionClient; vendorId: string; actor: FollowupTrioAuditActor };

function trioAuditLog(context: ApplyContext, action: string, ruleId: string, after: unknown) {
  return context.tx.auditLog.create({
    data: {
      vendorId: context.vendorId,
      actorId: context.actor.actorId,
      actorLabel: context.actor.actorLabel,
      action,
      targetType: "AutomationRule",
      targetId: ruleId,
      after: auditSnapshot(after),
      ipAddress: context.actor.ipAddress,
      userAgent: context.actor.userAgent,
    },
  });
}

function createTrioStep(context: ApplyContext, ruleId: string, step: NonNullable<TrioRuleDefinition["step"]>) {
  return context.tx.automationRuleStep.create({
    data: {
      vendorId: context.vendorId,
      ruleId,
      delayMinutes: step.delayMinutes,
      condition: { type: "always" },
      actions: step.actions as Prisma.InputJsonArray,
      isActive: true,
    },
  });
}

/**
 * An existing trio rule: `exists`, or for 看過沒買 whose steps were all
 * deleted, its e-mail step written again under the rule's row lock (the same
 * lock as a step saved in /settings/automations), with its runs rescheduled.
 * The lock also holds the rule's on/off state still: a rule that is switched
 * on keeps its missing step (`step_missing_active`, re-review R-1).
 */
async function completeExistingRule(context: ApplyContext, kind: FollowupTrioKind, id: string, definition: TrioRuleDefinition): Promise<FollowupTrioApplyOutcome> {
  const existing = definition.step
    ? await context.tx.$queryRaw<Array<{ id: string; isActive: boolean }>>`
        SELECT "id", "isActive" FROM "AutomationRule" WHERE "id" = ${id} AND "vendorId" = ${context.vendorId} FOR UPDATE
      `
    : await context.tx.automationRule.findMany({ where: { id, vendorId: context.vendorId }, select: { id: true, isActive: true } });
  // The id is this vendor's own; a row under it that is not this vendor's would be a hash collision.
  if (!existing[0]) throw new Error("Follow-up trio rule id is taken outside this vendor.");
  if (!definition.step) return "exists";
  const steps = await context.tx.automationRuleStep.count({ where: { vendorId: context.vendorId, ruleId: id } });
  if (steps > 0) return "exists";
  if (existing[0].isActive) return "step_missing_active";
  await createTrioStep(context, id, definition.step);
  await rescheduleActiveRunsForAutomationRule(context.tx, { vendorId: context.vendorId, ruleId: id, now: new Date() });
  await trioAuditLog(context, "restore_automation_followup_trio_step", id, { kind, step: definition.step });
  return "step_restored";
}

async function applyTrioRule(context: ApplyContext, kind: FollowupTrioKind, definition: TrioRuleDefinition): Promise<FollowupTrioApplyOutcome> {
  const id = followupTrioRuleId(context.vendorId, kind);
  const text = FOLLOWUP_TRIO_RULE_TEXT[kind];
  const { count } = await context.tx.automationRule.createMany({
    data: [{
      id,
      vendorId: context.vendorId,
      name: text.name,
      description: text.description,
      trigger: definition.trigger,
      condition: definition.condition as Prisma.InputJsonValue,
      actions: definition.actions as Prisma.InputJsonArray,
      isActive: false,
    }],
    skipDuplicates: true,
  });
  if (count === 0) return completeExistingRule(context, kind, id, definition);
  if (definition.step) await createTrioStep(context, id, definition.step);
  await trioAuditLog(context, "create_automation_followup_trio", id, {
    kind, name: text.name, trigger: definition.trigger, isActive: false, condition: definition.condition, actions: definition.actions, step: definition.step ?? null,
  });
  return "created";
}

/**
 * Creates each missing rule the vendor's grants allow, switched off, in one
 * transaction with its steps and audit logs (all or nothing, review m-3).
 * Returns every kind's outcome, or `busy` when a rule stayed locked (by the
 * worker, a step edit or a toggle) past the lock timeout: then nothing was
 * written (re-review N-1, the same 5 s as the step editor and the toggle).
 */
export async function applyFollowupTrio(
  db: Database,
  input: {
    vendor: FeatureGateVendor & { id: string };
    emails: Record<FollowupTrioEditableKind, FollowupTrioEmail>;
    purchased?: FollowupTrioPurchasedChoice;
    actor: FollowupTrioAuditActor;
  },
) {
  const definitions = new Map(FOLLOWUP_TRIO_KINDS
    .filter((kind) => missingFeatures(input.vendor, kind).length === 0)
    .map((kind) => [kind, validatedDefinition(kind, input.emails)]));
  try {
    return { status: "applied" as const, outcomes: await db.$transaction((tx) => applyInTransaction(tx, input, definitions), TRIO_TRANSACTION_OPTIONS) };
  } catch (error) {
    if (!isRuleWriteBusy(error)) throw error;
    reportCancelledRuleLockWait(error);
    return { status: "busy" as const };
  }
}

/** One press inside its transaction; each rule lock waits at most 5 s (re-review N-1). */
async function applyInTransaction(
  tx: Prisma.TransactionClient,
  input: { vendor: { id: string }; purchased?: FollowupTrioPurchasedChoice; actor: FollowupTrioAuditActor },
  definitions: Map<FollowupTrioKind, TrioRuleDefinition>,
) {
  const vendorId = input.vendor.id;
  await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
  const context: ApplyContext = { tx, vendorId, actor: input.actor };
  const skipPurchased = input.purchased === "skip" || (input.purchased === undefined && await tx.automationRule.count({
    where: { vendorId, trigger: "payment_paid", id: { not: followupTrioRuleId(vendorId, "purchased") } },
  }) > 0);
  const result: Array<{ kind: FollowupTrioKind; outcome: FollowupTrioApplyOutcome }> = [];
  for (const kind of FOLLOWUP_TRIO_KINDS) {
    const definition = definitions.get(kind);
    if (!definition) result.push({ kind, outcome: "needs_platform" });
    else if (kind === "purchased" && skipPurchased) {
      const existing = await tx.automationRule.findFirst({ where: { id: followupTrioRuleId(vendorId, kind), vendorId }, select: { id: true } });
      result.push({ kind, outcome: existing ? "exists" : "skipped" });
    }
    else result.push({ kind, outcome: await applyTrioRule(context, kind, definition) });
  }
  return result;
}

