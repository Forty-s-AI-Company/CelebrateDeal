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

/**
 * WO-B5「追單三件套」(docs/domain-workflows.md「追單三件套」): the three
 * follow-up rules the live studio applies in one click.
 *
 * - 未到場: `form_no_show`, the platform's replay e-mail (`webinar_replay`),
 *   sent by the e-mail job about 30 minutes after the registrant's session.
 * - 看過沒買: `viewer_watch_progress` at FOLLOWUP_TRIO_WATCH_PERCENT with
 *   `stopOnPurchase` (automationConditionStopsOnPurchase): the immediate action
 *   is only a customer tag, the e-mail is a delayed step one day later, and a
 *   purchase since registering keeps it from being tagged, stops the run and
 *   supersedes a queued e-mail.
 * - 已購買: `payment_paid` from NT$1, the merchant's thank-you text.
 *
 * Every rule is created switched off (`isActive: false`) and nothing runs
 * until the merchant switches it on in /settings/automations, where switching
 * on checks the trigger's grant again. A rule whose closed-beta grants the
 * vendor does not hold is not created (`needs_platform`); the platform opens
 * them in /admin/vendor-features, never this code.
 *
 * Idempotent: each rule's id is derived from the vendor and the kind
 * (followupTrioRuleId), and it is inserted with ON CONFLICT DO NOTHING in the
 * same transaction as its step, so pressing the button twice (or in two tabs
 * at once) leaves one rule and one step. A rule the merchant deleted is
 * created again by the next apply. No id comes from the request: the vendor
 * is the session's, and every read and write is bound to it.
 */

type Database = Pick<PrismaClient, "automationRule" | "$transaction">;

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

function stateOf(kind: FollowupTrioKind, vendor: FeatureGateVendor, stored: { isActive: boolean } | undefined): FollowupTrioRuleState {
  const missing = missingFeatures(vendor, kind);
  return {
    kind,
    status: stored ? (stored.isActive ? "active" : "inactive") : "not_created",
    available: missing.length === 0,
    missingFeatures: missing.map((feature) => FOLLOWUP_TRIO_FEATURE_LABELS[feature] ?? feature),
  };
}

/** The studio's view of the vendor's three rules. */
export async function loadFollowupTrioState(db: Pick<PrismaClient, "automationRule">, vendor: FeatureGateVendor & { id: string }): Promise<FollowupTrioRuleState[]> {
  const ids = FOLLOWUP_TRIO_KINDS.map((kind) => followupTrioRuleId(vendor.id, kind));
  const stored = await db.automationRule.findMany({ where: { vendorId: vendor.id, id: { in: ids } }, select: { id: true, isActive: true } });
  const byId = new Map(stored.map((rule) => [rule.id, rule]));
  return FOLLOWUP_TRIO_KINDS.map((kind) => stateOf(kind, vendor, byId.get(followupTrioRuleId(vendor.id, kind))));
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

export type FollowupTrioApplyOutcome = "created" | "exists" | "needs_platform";

export type FollowupTrioCreatedRule = {
  id: string;
  kind: FollowupTrioKind;
  snapshot: { name: string; trigger: string; isActive: false; condition: unknown; actions: unknown; step: unknown };
};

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

/**
 * Creates each missing rule the vendor's grants allow, switched off. Returns
 * every kind's outcome and the rules this call created (for the audit log).
 */
export async function applyFollowupTrio(
  db: Database,
  input: { vendor: FeatureGateVendor & { id: string }; emails: Record<FollowupTrioEditableKind, FollowupTrioEmail> },
) {
  const vendorId = input.vendor.id;
  const outcomes: Array<{ kind: FollowupTrioKind; outcome: FollowupTrioApplyOutcome }> = [];
  const created: FollowupTrioCreatedRule[] = [];
  for (const kind of FOLLOWUP_TRIO_KINDS) {
    if (missingFeatures(input.vendor, kind).length > 0) {
      outcomes.push({ kind, outcome: "needs_platform" });
      continue;
    }
    const definition = validatedDefinition(kind, input.emails);
    const id = followupTrioRuleId(vendorId, kind);
    const text = FOLLOWUP_TRIO_RULE_TEXT[kind];
    const inserted = await db.$transaction(async (tx) => {
      const { count } = await tx.automationRule.createMany({
        data: [{
          id,
          vendorId,
          name: text.name,
          description: text.description,
          trigger: definition.trigger,
          condition: definition.condition as Prisma.InputJsonValue,
          actions: definition.actions as Prisma.InputJsonArray,
          isActive: false,
        }],
        skipDuplicates: true,
      });
      if (count === 0) return false;
      if (definition.step) {
        await tx.automationRuleStep.create({
          data: {
            vendorId,
            ruleId: id,
            delayMinutes: definition.step.delayMinutes,
            condition: { type: "always" },
            actions: definition.step.actions as Prisma.InputJsonArray,
            isActive: true,
          },
        });
      }
      return true;
    });
    if (!inserted) {
      // The id is this vendor's own; a row under it that is not this vendor's would be a hash collision.
      const existing = await db.automationRule.findFirst({ where: { id, vendorId }, select: { id: true } });
      if (!existing) throw new Error("Follow-up trio rule id is taken outside this vendor.");
      outcomes.push({ kind, outcome: "exists" });
      continue;
    }
    outcomes.push({ kind, outcome: "created" });
    created.push({
      id,
      kind,
      snapshot: { name: text.name, trigger: definition.trigger, isActive: false, condition: definition.condition, actions: definition.actions, step: definition.step ?? null },
    });
  }
  return { outcomes, created };
}
