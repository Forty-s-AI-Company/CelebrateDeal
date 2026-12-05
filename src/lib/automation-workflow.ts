import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { getCanonicalAppUrl, isExplicitLocalE2eRuntime } from "@/lib/app-url";
import { isFeatureEnabled, type FeatureGateVendor } from "@/lib/vendor-feature-toggles";
import { hashInteractionBearer } from "@/lib/live-interaction";
import {
  DERIVED_KEY_ROTATIONS,
  issuedBeforeRotation,
  macCandidatesWithRotation,
  recordLegacyDerivedKeyUse,
  signWithRotation,
} from "@/lib/derived-key-rotation";
import { automationCustomerKeyHash } from "@/lib/customer-key-hash";
import { automationConditionStopsOnPurchase } from "@/lib/automation-stop-on-purchase";
import { createEmailRecipientHash, createEmailUnsubscribeUrl, protectEmailDeliveryPayload } from "@/lib/email-delivery-pii";
import { ensureEmailUnsubscribeFooter } from "@/lib/email-delivery-format";
import { isEmailBlacklistedForVendor } from "@/lib/email-blacklist";
import {
  AUTOMATION_EMAIL_TRIGGER,
  AUTOMATION_STEP_EMAIL_TRIGGER,
  automationStepEmailIdempotencyKey,
  automationStepEventId,
  parseAutomationStepEventId,
} from "@/lib/automation-email-trigger";
import { captureOperationalError } from "@/lib/monitoring";
import { isLockWaitGivenUp } from "@/lib/serializable-retry";
import { scheduleImmediateEmailDispatch } from "@/lib/email-delivery-immediate";
import { isSafeExternalHttpsUrl } from "@/lib/safe-url";
import {
  buildAutomationLineMessage,
  enqueueLineNotification,
  stableLineIdempotencyKey,
} from "@/lib/line-notification";
import { isLineActionUrl } from "@/lib/line-action-url";
import { voucherActionSendsLine } from "@/lib/automation-line-push-policy";
import { fixedSessionReplayAvailableUntil } from "@/lib/live-fixed-sessions";
import { isExistingLiveVideoReady, type LiveVideoReadiness } from "@/lib/live-video-readiness";
import { PAYMENT_PAID_RUN_ORDER_SELECT, paymentPaidRunOrderCounts, paymentPaidRunOrderWhere } from "@/lib/payment-paid-run-order";

import {
  AUTOMATION_EMAIL_TEMPLATES,
  AUTOMATION_TRIGGERS,
  type AutomationTrigger,
} from "@/lib/automation-email-template-availability";
import {
  genericEmailContentUsable,
  genericEmailVariablesUsed,
  normalizeGenericEmailContent,
  renderGenericEmail,
  type GenericEmailVariable,
} from "@/lib/automation-generic-email";

export {
  AUTOMATION_EMAIL_TEMPLATES,
  AUTOMATION_EMAIL_TEMPLATE_LABELS,
  AUTOMATION_TRIGGERS,
  AUTOMATION_TRIGGER_LABELS,
  automationActionsEmailTemplates,
  automationActionsEmailTemplatesUsable,
  automationActionsIssueVoucher,
  automationEmailTemplateAdvice,
  automationEmailTemplateUsable,
  usableAutomationEmailTemplates,
  type AutomationEmailTemplate,
  type AutomationTrigger,
} from "@/lib/automation-email-template-availability";


/**
 * The single list of triggers a merchant may put on a new rule, or switch a
 * rule on with (F-4 gap 2). The UI and every Server Action read it.
 *
 * All seven have a production caller today: the form submission route, the
 * two consultation actions, the first paid transition of a canonical order in
 * the payment webhook (F-4 PR 3, src/lib/payment-paid-automation.ts) and the
 * e-mail job's no-show and watch passes (Q-11, src/lib/form-no-show-automation.ts,
 * src/lib/watch-progress-automation.ts: `viewer_watch_progress` and
 * `webinar_attended_duration_gte` share one pass over LiveWatchProgress). A
 * trigger without a caller would be left out here: existing rules with a
 * hidden trigger stay listed and can be switched off or deleted, but not
 * created, switched on or edited into one.
 */
export const AVAILABLE_AUTOMATION_TRIGGERS = [
  "form_registered",
  "form_no_show",
  "viewer_watch_progress",
  "webinar_attended_duration_gte",
  "consultation_booked",
  "consultation_no_show",
  "payment_paid",
] as const satisfies readonly AutomationTrigger[];
export type AvailableAutomationTrigger = typeof AVAILABLE_AUTOMATION_TRIGGERS[number];

export function isAvailableAutomationTrigger(value: unknown): value is AvailableAutomationTrigger {
  return typeof value === "string" && (AVAILABLE_AUTOMATION_TRIGGERS as readonly string[]).includes(value);
}

/**
 * Closed beta of `form_no_show` (Q-11, review M-1): attendance is only known
 * for the browser that verified the registration, so a registrant who watched
 * on another device counts as a no-show. The platform opens it per vendor in
 * /admin/vendor-features.
 */
export const AUTOMATION_FORM_NO_SHOW_FEATURE = "automation_form_no_show" as const;

/**
 * Closed beta of `viewer_watch_progress` (Q-11): the progress is the time a
 * registration was admitted while its session played, known only on devices
 * that carry the registration's signed cookie (as for form_no_show), and the
 * percentage is a new product rule. The platform opens it per vendor in
 * /admin/vendor-features.
 */
export const AUTOMATION_WATCH_PROGRESS_FEATURE = "automation_watch_progress" as const;

/**
 * Closed beta of `webinar_attended_duration_gte` (Q-11): the same
 * server-counted watch time as viewer_watch_progress, compared with a number
 * of minutes instead of a share of the session. Its own grant (not shared
 * with automation_watch_progress) so the platform opens, and can withdraw,
 * each trigger on its own, and a vendor granted the percentage trigger does
 * not silently receive a second one. The platform opens it per vendor in
 * /admin/vendor-features.
 */
export const AUTOMATION_WATCH_DURATION_FEATURE = "automation_watch_duration" as const;

type AutomationTriggerBetaFeature = typeof AUTOMATION_FORM_NO_SHOW_FEATURE | typeof AUTOMATION_WATCH_PROGRESS_FEATURE | typeof AUTOMATION_WATCH_DURATION_FEATURE;

/** The closed-beta grant a trigger needs on top of being available, if any. */
const AUTOMATION_TRIGGER_BETA_FEATURES: Partial<Record<AvailableAutomationTrigger, AutomationTriggerBetaFeature>> = {
  form_no_show: AUTOMATION_FORM_NO_SHOW_FEATURE,
  viewer_watch_progress: AUTOMATION_WATCH_PROGRESS_FEATURE,
  webinar_attended_duration_gte: AUTOMATION_WATCH_DURATION_FEATURE,
};

/** The closed-beta grant `trigger` needs (form_no_show, viewer_watch_progress, webinar_attended_duration_gte), or null. */
export function automationTriggerBetaFeature(trigger: string) {
  return isAvailableAutomationTrigger(trigger) ? AUTOMATION_TRIGGER_BETA_FEATURES[trigger] ?? null : null;
}

/**
 * `isAvailableAutomationTrigger` for one vendor: `form_no_show`,
 * `viewer_watch_progress` and `webinar_attended_duration_gte` also need the
 * vendor's own closed-beta grant. Every merchant-facing path (the page,
 * creating, switching on, recipes, dry runs, delayed-step changes) and every
 * runner (the no-show and watch passes, the delayed-step worker) asks this.
 */
export function isAutomationTriggerAvailableForVendor(trigger: unknown, vendor: FeatureGateVendor | null | undefined): trigger is AvailableAutomationTrigger {
  if (!isAvailableAutomationTrigger(trigger)) return false;
  const feature = AUTOMATION_TRIGGER_BETA_FEATURES[trigger];
  return !feature || isFeatureEnabled(vendor, feature);
}

/**
 * Whether a condition is one the watch pass runs for this trigger:
 * `viewer_watch_progress` only with the watch percentage,
 * `webinar_attended_duration_gte` only with the watch minutes. Rules saved
 * while those triggers were hidden carry a watch-seconds condition
 * (`watch_seconds_gte`, or the old recipe's
 * `watch_seconds_gte_and_not_purchased`) that the pass never runs
 * (20261118090100 and 20261118100000 switched them off). Any other trigger
 * keeps whatever condition it has.
 */
export function isAutomationConditionRunnableForTrigger(trigger: unknown, condition: unknown) {
  if (trigger === "viewer_watch_progress") return watchProgressRulePercent(condition) !== null;
  if (trigger === "webinar_attended_duration_gte") return watchDurationRuleMinutes(condition) !== null;
  return true;
}

/**
 * Whether a stored rule can run for this vendor: its trigger is available
 * and its condition is one the trigger runs (isAutomationConditionRunnableForTrigger),
 * so a legacy watch-seconds rule cannot be switched on or simulated either.
 */
export function isAutomationRuleRunnableForVendor(rule: { trigger: unknown; condition: unknown }, vendor: FeatureGateVendor | null | undefined) {
  return isAutomationTriggerAvailableForVendor(rule.trigger, vendor) && isAutomationConditionRunnableForTrigger(rule.trigger, rule.condition);
}

/**
 * WO-B5 review m-1: a stop-on-purchase rule keeps every message in its delayed
 * steps (its immediate action is only a tag), so without the vendor's
 * `automation_delayed_steps` grant it would only tag and never send. Such a
 * rule cannot be switched on then (toggleAutomationRuleAction), and
 * /settings/automations shows why.
 */
export function automationRuleBlockedWithoutDelayedSteps(rule: { condition: unknown }, vendor: FeatureGateVendor | null | undefined) {
  return automationConditionStopsOnPurchase(rule.condition) && !isFeatureEnabled(vendor, "automation_delayed_steps");
}

/** The threshold of a `viewer_watch_progress` rule's condition, or null for any other (legacy) condition. */
export function watchProgressRulePercent(condition: unknown) {
  const parsed = AutomationConditionSchema.safeParse(condition);
  return parsed.success && parsed.data.type === "watch_percent_gte" ? parsed.data.percent : null;
}

/** The threshold of a `webinar_attended_duration_gte` rule's condition, in minutes, or null for any other (legacy) condition. */
export function watchDurationRuleMinutes(condition: unknown) {
  const parsed = AutomationConditionSchema.safeParse(condition);
  return parsed.success && parsed.data.type === "watch_minutes_gte" ? parsed.data.minutes : null;
}

/** Thresholds offered in /settings/automations; the server accepts any whole number of minutes from 1 to WATCH_DURATION_MAX_MINUTES. */
export const WATCH_DURATION_MINUTE_OPTIONS = [5, 15, 30, 60] as const;
/** 24 hours, the old watch-seconds ceiling (86 400 s). */
export const WATCH_DURATION_MAX_MINUTES = 1_440;

export function isWatchDurationMinutes(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= WATCH_DURATION_MAX_MINUTES;
}

/**
 * Shown on every `webinar_attended_duration_gte` rule and the rule form: what
 * the watch time counts (the same server-counted time as the watch progress),
 * and that it adds up across sessions.
 */
export const WATCH_DURATION_DETECTION_NOTE = "累計觀看時間＝已完成 Email 驗證的報名者，在自己的場次播放期間（不含回放）停留在觀看頁的時間。不需要等直播結束：真人直播在播出中達到門檻後約 5 分鐘內就會執行。同一筆報名在不同場次的觀看時間會累加（例如改期或指定場次重看），每條規則對每位報名者仍只執行一次。只能辨識在報名驗證的瀏覽器，或從提醒信、開播通知的個人連結進場的裝置；在其他裝置直接打開直播頁觀看的時間不會計入。同一個人多台裝置同時觀看只算一次時間。";

/** Thresholds offered in /settings/automations; the server accepts any whole percent from 1 to 100. */
export const WATCH_PROGRESS_PERCENT_OPTIONS = [25, 50, 75, 90] as const;

export function isWatchProgressPercent(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100;
}

/**
 * Shown on every `viewer_watch_progress` rule and the rule form: what the
 * progress counts, so a merchant does not read it as video position.
 */
export const WATCH_PROGRESS_DETECTION_NOTE = "觀看進度＝已完成 Email 驗證的報名者，在自己的場次播放期間（不含回放）停留在觀看頁的時間，除以影片長度；真人直播在結束後以實際播放長度計算。真人直播在結束後約 5 分鐘內一次判斷所有門檻，請在直播結束時按「結束」。同一筆報名在不同場次的觀看時間會累加。只能辨識在報名驗證的瀏覽器，或從提醒信、開播通知的個人連結進場的裝置；在其他裝置直接打開直播頁觀看的時間不會計入。同一個人多台裝置同時觀看只算一次時間。";

/** The triggers a vendor may choose (AVAILABLE_AUTOMATION_TRIGGERS less the ones its grants do not open). */
export function availableAutomationTriggersForVendor(vendor: FeatureGateVendor | null | undefined) {
  return AVAILABLE_AUTOMATION_TRIGGERS.filter((trigger) => isAutomationTriggerAvailableForVendor(trigger, vendor));
}

/**
 * Shown on the recipe and on every `form_no_show` rule (review M-1 (a)):
 * attendance is recognised only in the browser that verified the registration,
 * or on a device that entered through the personal watch link of a reminder
 * or live-start notice (Q-17). Review m-1: such a device follows the public
 * schedule of a fixed-session Live, so before the other sessions end it is
 * not admitted to the replay of its own session.
 */
export const FORM_NO_SHOW_DETECTION_NOTE = "只能辨識在報名驗證的瀏覽器，或從提醒信、開播通知的個人連結進場的裝置；在其他裝置或瀏覽器直接打開直播頁觀看（例如用手機的 App 內建瀏覽器驗證、之後在電腦直接開直播頁）的人，會被算成未出席。指定場次直播在其他場次結束前，從個人連結觀看自己場次的回放不會記為出席。";

/**
 * Triggers whose rules may have delayed steps (F-4 PR 2): their subject is a
 * registration, a consultation booking or (Q-09) a canonical order, which a
 * DelayedStepRun can point at and the worker can read again later.
 * `form_no_show` (Q-11) has the same subject as `form_registered`: the
 * registrant's VERIFIED FormSubmission. `payment_paid` (Q-09) points at the
 * paid CommerceOrder (`commerceOrderId`); the worker stops its run once the
 * order is fully refunded, cancelled or a test order (paymentPaidRunOrderCounts).
 * `viewer_watch_progress` and `webinar_attended_duration_gte` (Q-11) also
 * point at the registration that reached the threshold.
 * Step changes on any other rule are refused (`steps_unsupported`), no run is
 * started and the worker stops one.
 */
export const DELAYED_STEP_AUTOMATION_TRIGGERS = [
  "form_registered",
  "form_no_show",
  "viewer_watch_progress",
  "webinar_attended_duration_gte",
  "consultation_booked",
  "consultation_no_show",
  "payment_paid",
] as const satisfies readonly AvailableAutomationTrigger[];

/**
 * The event subject a delayed-step run of this trigger is created for: the
 * order for `payment_paid` (`buyer_order`), the registration or booking for
 * the others (`buyer_registration`, as their events have always said).
 */
export function delayedStepSubjectType(trigger: string): AutomationEvent["subjectType"] {
  return trigger === "payment_paid" ? "buyer_order" : "buyer_registration";
}

/**
 * The public viewer page of a Live, for `{{webinar_url}}` (its replay once the
 * session ended). Undefined when the app URL is not configured: the e-mail
 * then leaves that line out (renderAutomationEmailBody).
 */
export function automationWebinarUrl(liveSlug: string | null | undefined) {
  if (!liveSlug) return undefined;
  try {
    return new URL(`/live/${encodeURIComponent(liveSlug)}`, getCanonicalAppUrl()).toString();
  } catch {
    return undefined;
  }
}

export type AutomationReplayLive = {
  vendorId: string;
  slug: string;
  replayEnabled: boolean;
  replayAvailableUntil: Date | null;
  sessionReplayWindowHours?: number | null;
  video: (LiveVideoReadiness & { vendorId: string; durationSec: number | null }) | null;
};

/** Prisma select of the Live's video for automationReplayOpen. */
export const AUTOMATION_REPLAY_VIDEO_SELECT = {
  vendorId: true,
  durationSec: true,
  sourceType: true,
  status: true,
  cloudflareReadyToStream: true,
  cloudflareLiveInputUid: true,
  liveInputStatus: true,
} as const;

/**
 * Whether the Live's replay is open now, by the viewer page's own rules:
 * replay on and before `replayAvailableUntil`; for a fixed session
 * (指定場次) also inside its per-session window; and the Live's own video
 * (same vendor) ready to play by the playback source's rule
 * (isExistingLiveVideoReady, re-review NIT-1).
 */
export function automationReplayOpen(live: AutomationReplayLive, fixedSession: { startAt: Date } | null, now: Date) {
  if (live.replayEnabled !== true) return false;
  if (!live.video || live.video.vendorId !== live.vendorId || !isExistingLiveVideoReady(live.video)) return false;
  if (live.replayAvailableUntil && now.getTime() >= live.replayAvailableUntil.getTime()) return false;
  if (fixedSession) {
    const until = fixedSessionReplayAvailableUntil(fixedSession, {
      replayEnabled: true,
      replayAvailableUntil: live.replayAvailableUntil,
      sessionReplayWindowHours: live.sessionReplayWindowHours ?? null,
    }, live.video?.durationSec ?? 0);
    if (until && now.getTime() >= until.getTime()) return false;
  }
  return true;
}

/**
 * `{{webinar_url}}` of a no-show (Q-11, review m-5): the viewer page only
 * while its replay is open, so the replay e-mail is skipped
 * (`replay_unavailable`) instead of linking a page that shows nothing.
 */
export function formNoShowWebinarUrl(live: AutomationReplayLive, fixedSession: { startAt: Date } | null, now: Date) {
  return automationReplayOpen(live, fixedSession, now) ? automationWebinarUrl(live.slug) : undefined;
}

/** Triggers whose subject is a registration (FormSubmission), not a consultation booking. */
export function automationTriggerSubjectIsRegistration(trigger: string) {
  return trigger === "form_registered" || trigger === "form_no_show" || isWatchAutomationTrigger(trigger);
}

/** The two triggers of the watch pass (Q-11): their event is one registration's server-counted watch time. */
export function isWatchAutomationTrigger(trigger: string): trigger is "viewer_watch_progress" | "webinar_attended_duration_gte" {
  return trigger === "viewer_watch_progress" || trigger === "webinar_attended_duration_gte";
}

/**
 * A2-08: the triggers an incoming request fires (the form submission route,
 * the two consultation actions, the payment webhook's `after()` hook and its
 * catch-up) and whose event the e-mail job can rebuild from server records
 * (src/lib/automation-deferred-dispatch.ts). Their execution claim waits at
 * most 2 s for the rule row (claimRuleExecution); past that, the rule is
 * recorded in AutomationDeferredDispatch for the job instead of holding the
 * request for as long as a merchant save keeps the row. The job-run triggers
 * (no-show and watch passes) keep waiting: no request is held there, and their
 * own scans have no rebuild for a deferred rule.
 */
export const DEFERRABLE_AUTOMATION_TRIGGERS = [
  "form_registered",
  "consultation_booked",
  "consultation_no_show",
  "payment_paid",
] as const satisfies readonly AvailableAutomationTrigger[];
export type DeferrableAutomationTrigger = typeof DEFERRABLE_AUTOMATION_TRIGGERS[number];

export function isDeferrableAutomationTrigger(value: unknown): value is DeferrableAutomationTrigger {
  return typeof value === "string" && (DEFERRABLE_AUTOMATION_TRIGGERS as readonly string[]).includes(value);
}

/** The event id every caller of a deferrable trigger uses for its subject (and the job rebuilds). */
export function deferrableAutomationEventId(trigger: DeferrableAutomationTrigger, subjectId: string) {
  const prefix = {
    form_registered: "form-registered",
    consultation_booked: "consultation-booked",
    consultation_no_show: "consultation-no-show",
    payment_paid: "payment-paid",
  }[trigger];
  return `${prefix}:${subjectId}`;
}

export function automationTriggerSupportsDelayedSteps(value: unknown): value is typeof DELAYED_STEP_AUTOMATION_TRIGGERS[number] {
  return typeof value === "string" && (DELAYED_STEP_AUTOMATION_TRIGGERS as readonly string[]).includes(value);
}

export function isAutomationTrigger(value: unknown): value is AutomationTrigger {
  return typeof value === "string" && (AUTOMATION_TRIGGERS as readonly string[]).includes(value);
}

const THRESHOLD_TRIGGERS: ReadonlySet<string> = new Set(["payment_paid", "viewer_watch_progress", "webinar_attended_duration_gte"]);

/** Whether a rule on this trigger takes an amount, watch-percent or watch-minutes threshold. */
export function automationTriggerNeedsThreshold(trigger: string) {
  return THRESHOLD_TRIGGERS.has(trigger);
}


// Re-exported so existing callers keep one import path; the implementation
// lives in a dependency-free module the order PII boundary also imports.
export { automationCustomerKeyHash };

const AutomationConditionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("always") }).strict(),
  z.object({ type: z.literal("order_amount_gte"), amountCents: z.number().int().min(1) }).strict(),
  z.object({ type: z.literal("watch_seconds_gte"), seconds: z.number().int().min(1).max(86_400) }).strict(),
  z.object({ type: z.literal("watch_seconds_gte_and_not_purchased"), seconds: z.number().int().min(1).max(86_400) }).strict(),
  // Q-11 viewer_watch_progress: the server-counted watch time reached this
  // whole percent of the session length (src/lib/watch-progress-automation.ts).
  // WO-B5 `stopOnPurchase`: see automationConditionStopsOnPurchase.
  z.object({ type: z.literal("watch_percent_gte"), percent: z.number().int().min(1).max(100), stopOnPurchase: z.literal(true).optional() }).strict(),
  // Q-11 webinar_attended_duration_gte: the same server-counted watch time
  // reached this many whole minutes (no session length involved).
  z.object({ type: z.literal("watch_minutes_gte"), minutes: z.number().int().min(1).max(1_440), stopOnPurchase: z.literal(true).optional() }).strict(),
]);

/**
 * WO-B5「看過沒買」: a watch rule whose condition carries `stopOnPurchase: true`
 * never reaches a registrant who bought from this vendor after registering
 * (the purchase of an e-mail sequence's 「買了就停」, hasSubjectPurchasedSince:
 * any product of this vendor, and a refunded order still counts, so a stopped
 * person never resumes). Judged at three points: the watch pass's event
 * (`hasPurchased`; without a known `false` the condition does not match), the
 * delayed-step worker before every step (the run stops as `purchased`) and
 * the send-time check of a queued step e-mail. Only the follow-up trio
 * (src/lib/automation-followup-trio.ts) writes it, and its immediate action is
 * a customer tag, so every message such a rule sends is a delayed step and
 * passes the last two checks. The predicate itself lives in a dependency-free
 * module (src/lib/automation-stop-on-purchase.ts) for those last two.
 */
export { automationConditionStopsOnPurchase };

const AUTOMATION_URL_PLACEHOLDERS = new Set(["{{voucher_url}}", "{{consultation_url}}", "{{webinar_url}}"]);

/**
 * Send-time check for stored rules. Deliberately the original, looser rule so
 * automations saved before the stricter create-time check keep sending.
 */
function isSafeAutomationButtonUrl(value: string | null | undefined) {
  if (!value || AUTOMATION_URL_PLACEHOLDERS.has(value)) return true;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Create-time check for a new LINE button URL: an approved placeholder or a
 * plain HTTPS URL with a host and no credentials, so a button cannot read as
 * "https://brand.example@evil.example".
 */
export function isSafeNewAutomationButtonUrl(value: string | null | undefined) {
  return !value || AUTOMATION_URL_PLACEHOLDERS.has(value) || isSafeExternalHttpsUrl(value);
}

export const AUTOMATION_BUTTON_URL_ERROR_MESSAGE = "LINE 按鈕網址只接受 HTTPS 網址（不可包含帳號或密碼，例如「名稱@網域」），或 {{voucher_url}}、{{consultation_url}}、{{webinar_url}}。";

const AutomationActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("line_push"),
    message: z.string().trim().min(1).max(1_500),
    buttonLabel: z.string().trim().min(1).max(40).nullable().optional(),
    buttonUrl: z.string().trim().max(2_000).nullable().optional(),
  }).strict(),
  z.object({
    type: z.literal("issue_repurchase_voucher"),
    productId: z.string().min(1).max(128),
    discountType: z.enum(["fixed", "percentage"]),
    discountValue: z.number().int().min(1).max(100_000_000),
    expiresInDays: z.number().int().min(1).max(365),
    // Owner-only (src/lib/automation-line-push-policy.ts): whether the voucher
    // is announced by LINE with the platform's fixed text. Absent on actions
    // stored before 2026-11-15, which keep sending (voucherActionSendsLine).
    lineNotification: z.boolean().optional(),
  }).strict(),
  z.object({ type: z.literal("add_customer_tag"), tag: z.string().trim().min(1).max(50) }).strict(),
  z.object({
    type: z.literal("send_email_notification"),
    template: z.enum(AUTOMATION_EMAIL_TEMPLATES),
    // Only `generic_message` (A2-04) carries its own text; the refine below keeps both sides honest.
    subject: z.string().max(100).optional(),
    body: z.string().max(2_000).optional(),
  }).strict(),
]).refine((action) => action.type !== "issue_repurchase_voucher" || action.discountType !== "percentage" || action.discountValue <= 99, {
  message: "Percentage vouchers must remain below 100%.",
}).refine((action) => {
  if (action.type !== "send_email_notification") return true;
  if (action.template !== "generic_message") return action.subject === undefined && action.body === undefined;
  const content = normalizeGenericEmailContent(action);
  return content !== null && content.subject === action.subject && content.body === action.body;
}, {
  message: "Only the generic e-mail template carries a one-line subject and a plain-text body, stored trimmed.",
}).refine((action) => action.type !== "line_push" || isSafeAutomationButtonUrl(action.buttonUrl), {
  message: "LINE button URL must be HTTPS or use an approved placeholder.",
});

export type AutomationCondition = z.infer<typeof AutomationConditionSchema>;
export type AutomationAction = z.infer<typeof AutomationActionSchema>;

export const AUTOMATION_RECIPES = [
  {
    id: "high_intent_chaser",
    name: "高意向追單漏斗",
    description: "觀看滿 30 分鐘且尚未購買，自動派發 9 折券並用 LINE 追單。",
    trigger: "webinar_attended_duration_gte",
    condition: { type: "watch_seconds_gte_and_not_purchased", seconds: 1_800 },
    actions: [
      { type: "issue_repurchase_voucher", productId: "{{product_id}}", discountType: "percentage", discountValue: 10, expiresInDays: 3 },
      { type: "line_push", message: "您離突破只差最後一步！贈送您專屬 9 折加碼折扣 {{voucher_url}}", buttonLabel: "領取專屬折扣", buttonUrl: "{{voucher_url}}" },
    ],
  },
  {
    id: "consultation_confirmer",
    name: "諮詢預約提醒與防爽約",
    description: "預約成功後加上諮詢標籤，並寄送 Email 與 LINE 確認。",
    trigger: "consultation_booked",
    condition: { type: "always" },
    actions: [
      { type: "add_customer_tag", tag: "諮詢學員" },
      { type: "send_email_notification", template: "consultation_confirmation" },
      { type: "line_push", message: "您的 1 對 1 諮詢已預約成功，請加入行事曆。{{consultation_url}}", buttonLabel: "查看預約", buttonUrl: "{{consultation_url}}" },
    ],
  },
  {
    id: "vip_auto_tiering",
    name: "高客單 VIP 自動尊榮升級",
    description: "單筆付款滿 NT$30,000，自動升級 VIP 並派發回購券。",
    trigger: "payment_paid",
    condition: { type: "order_amount_gte", amountCents: 3_000_000 },
    actions: [
      { type: "add_customer_tag", tag: "VIP 客戶" },
      { type: "issue_repurchase_voucher", productId: "{{product_id}}", discountType: "percentage", discountValue: 10, expiresInDays: 30 },
    ],
  },
  {
    id: "no_show_reactivation",
    name: "開播缺席喚醒再行銷",
    description: "報名後沒來看直播的人，在場次結束後自動寄送直播回放連結（直播沒開回放時不寄）。",
    trigger: "form_no_show",
    condition: { type: "always" },
    actions: [{ type: "send_email_notification", template: "webinar_replay" }],
  },
] as const satisfies ReadonlyArray<{
  id: string;
  name: string;
  description: string;
  trigger: AutomationTrigger;
  condition: unknown;
  actions: readonly unknown[];
}>;

export type AutomationRecipeId = typeof AUTOMATION_RECIPES[number]["id"];

/**
 * Recipes offered to merchants: only those whose trigger and condition can run
 * today. 「高意向追單漏斗」 stays out: its condition is the old watch seconds
 * and "not purchased yet", which the watch pass does not judge (Q-11).
 */
export const AVAILABLE_AUTOMATION_RECIPES = AUTOMATION_RECIPES.filter((recipe) => (
  isAvailableAutomationTrigger(recipe.trigger) && isAutomationConditionRunnableForTrigger(recipe.trigger, recipe.condition)
));

export function materializeAutomationRecipe(recipeId: string, productId?: string) {
  const recipe = AUTOMATION_RECIPES.find((candidate) => candidate.id === recipeId);
  if (!recipe) return null;
  const raw = JSON.parse(JSON.stringify(recipe)) as typeof recipe;
  const actions = raw.actions.map((action) => {
    if (typeof action === "object" && action && "productId" in action && action.productId === "{{product_id}}") {
      return { ...action, productId };
    }
    return action;
  });
  const parsed = parseAutomationRule({ id: recipe.id, condition: raw.condition, actions });
  return parsed ? { name: recipe.name, description: recipe.description, trigger: recipe.trigger, condition: parsed.condition, actions: parsed.actions } : null;
}

export function maskAutomationTarget(value: string | null | undefined) {
  if (!value) return "—";
  const normalized = value.trim();
  if (normalized.includes("@")) {
    const [local = "", domain = ""] = normalized.split("@");
    return `${local.slice(0, 1)}***@${domain}`;
  }
  return normalized.length <= 8 ? `${normalized.slice(0, 2)}***` : `${normalized.slice(0, 4)}…${normalized.slice(-4)}`;
}

const EMAIL_SKIP_NOTES: Record<AutomationEmailSkipReason, string> = {
  recipient_suppressed: "Email 未寄出：收件人已退訂或停止接收",
  recipient_blacklisted: "Email 未寄出：收件人在本商家黑名單中",
  recipient_unverified: "Email 未寄出：收件人的 Email 尚未在本商家完成驗證",
  replay_unavailable: "Email 未寄出：這場直播目前沒有開放回放",
  no_content: "Email 未寄出：這封信沒有可寄送的內容（缺少需要的連結）",
  invalid_content: "Email 未寄出：自訂訊息的主旨或內文不符規則（含連結、換行、超過長度或不能用的變數）",
};

/**
 * A2-09: why a LINE action (a LINE push, or a voucher's LINE notification)
 * was recorded `skipped`. Each is a setting that a retry of the same
 * execution cannot change, so it never fails the rule or the delayed step:
 * the other actions run and the execution completes. Fixed codes only; the
 * log never holds the link, the address or a LINE id.
 */
export const AUTOMATION_LINE_SKIP_REASONS = [
  // The button link is not an absolute HTTPS URL (an http deployment's voucher, replay or booking link).
  "line_button_url_not_https",
  // The message is empty once its links are filled in (it held only a link this event does not have).
  "line_message_empty",
  // The vendor has no active LINE Official Account.
  "line_account_unavailable",
  // The event's subject has no linked (or only a revoked) LINE identity at this vendor.
  "line_recipient_not_linked",
] as const;
export type AutomationLineSkipReason = typeof AUTOMATION_LINE_SKIP_REASONS[number];

const LINE_SKIP_NOTES: Record<AutomationLineSkipReason, string> = {
  line_button_url_not_https: "LINE 未發送：按鈕連結不是 HTTPS 網址（例如預約的會議連結）",
  line_message_empty: "LINE 未發送：訊息填入連結後沒有內容",
  line_account_unavailable: "LINE 未發送：商家尚未連結 LINE 官方帳號",
  line_recipient_not_linked: "LINE 未發送：收件人尚未綁定 LINE",
};

/** Reason of a failed automation e-mail action whose unsubscribe link could not be built. */
export const AUTOMATION_UNSUBSCRIBE_URL_UNAVAILABLE = "unsubscribe_url_unavailable";

/** Merchant-readable notes for e-mail and LINE actions an execution skipped or could not queue (stored actionResults are untrusted JSON). */
export function automationExecutionNotes(actionResults: unknown) {
  // A delayed step's log keeps { actions, results } (see stepActionResults).
  const results = Array.isArray(actionResults)
    ? actionResults
    : actionResults && typeof actionResults === "object" && Array.isArray((actionResults as { results?: unknown }).results)
      ? (actionResults as { results: unknown[] }).results
      : null;
  if (!results) return [];
  const notes = results.flatMap((result) => {
    if (!result || typeof result !== "object") return [];
    const { type, status, reason } = result as Record<string, unknown>;
    if (type === "line_push") {
      return status === "skipped" && typeof reason === "string" && Object.prototype.hasOwnProperty.call(LINE_SKIP_NOTES, reason)
        ? [LINE_SKIP_NOTES[reason as AutomationLineSkipReason]]
        : [];
    }
    if (type !== "send_email_notification") return [];
    if (status === "failed" && reason === AUTOMATION_UNSUBSCRIBE_URL_UNAVAILABLE) return ["Email 未寄出：系統暫時無法產生退訂連結"];
    if (status !== "skipped") return [];
    return typeof reason === "string" && Object.prototype.hasOwnProperty.call(EMAIL_SKIP_NOTES, reason) ? [EMAIL_SKIP_NOTES[reason as AutomationEmailSkipReason]] : [];
  });
  return [...new Set(notes)];
}

export type AutomationEvent = {
  vendorId: string;
  eventId: string;
  trigger: AutomationTrigger;
  /**
   * A trusted LandingPage id supplied by the server-side funnel submission
   * path. It is optional so vendor-wide rules retain their existing behaviour
   * for events that do not originate from a funnel.
   */
  funnelPageId?: string;
  /** Trusted server-resolved Live scope for watch automations. */
  liveId?: string;
  subjectType: "buyer_order" | "buyer_registration" | "viewer_session";
  subjectId: string;
  subjectKeyHash: string;
  orderAmountCents?: number;
  currency?: string;
  watchSecondsTotal?: number;
  /** Q-11 viewer_watch_progress: whole percent of the session watched, computed by the server (0 to 100). */
  watchPercent?: number;
  hasPurchased?: boolean;
  recipientEmail?: string;
  /**
   * Delayed steps only (F-4): false when nobody has confirmed `recipientEmail`
   * (an unverified registration, or a booking whose address has no verified
   * registration at this vendor). The e-mail action is then skipped as
   * `recipient_unverified`; the other actions still run. Immediate rules
   * never set it and keep their behaviour.
   */
  recipientVerified?: boolean;
  consultationUrl?: string;
  webinarUrl?: string;
};

type AutomationDb = Pick<
  PrismaClient,
  "automationRule" | "automationExecutionLog" | "automationDeferredDispatch" | "automationVoucherGrant" | "customerTagAssignment" | "product" | "lineOfficialAccount" | "lineUserIdentity" | "lineDelivery" | "emailDelivery" | "emailSuppression" | "blacklist" | "delayedStepRun" | "formSubmission" | "consultationBooking" | "commerceOrder" | "vendor" | "$queryRaw" | "$transaction"
>;

/** Closed-beta grant of delayed automation steps (F-4, M3). */
export const AUTOMATION_DELAYED_STEPS_FEATURE = "automation_delayed_steps" as const;

type ParsedRule = {
  id: string;
  version: number;
  condition: AutomationCondition;
  actions: AutomationAction[];
};

export function parseAutomationRule(input: { id: string; version?: number; condition: unknown; actions: unknown }): ParsedRule | null {
  const condition = AutomationConditionSchema.safeParse(input.condition);
  const actions = z.array(AutomationActionSchema).min(1).max(10).safeParse(input.actions);
  return condition.success && actions.success
    ? { id: input.id, version: input.version ?? 1, condition: condition.data, actions: actions.data }
    : null;
}

export function automationConditionMatches(condition: AutomationCondition, event: AutomationEvent) {
  if (condition.type === "always") return true;
  if (condition.type === "order_amount_gte") {
    return event.trigger === "payment_paid" && (event.orderAmountCents ?? -1) >= condition.amountCents;
  }
  // WO-B5: a stop-on-purchase watch condition needs a known "not bought" (fails closed).
  const notBought = !("stopOnPurchase" in condition) || condition.stopOnPurchase !== true || event.hasPurchased === false;
  if (condition.type === "watch_percent_gte") {
    return event.trigger === "viewer_watch_progress" && (event.watchPercent ?? -1) >= condition.percent && notBought;
  }
  if (condition.type === "watch_minutes_gte") {
    return event.trigger === "webinar_attended_duration_gte" && (event.watchSecondsTotal ?? -1) >= condition.minutes * 60 && notBought;
  }
  const isWatchTrigger = isWatchAutomationTrigger(event.trigger);
  if (condition.type === "watch_seconds_gte_and_not_purchased") {
    return isWatchTrigger && event.hasPurchased === false && (event.watchSecondsTotal ?? -1) >= condition.seconds;
  }
  return isWatchTrigger && (event.watchSecondsTotal ?? -1) >= condition.seconds;
}

export function dryRunAutomationRule(input: { condition: unknown; actions: unknown }, event: AutomationEvent) {
  const rule = parseAutomationRule({ id: "dry-run", condition: input.condition, actions: input.actions });
  if (!rule) return { status: "invalid_rule" as const, conditionMatched: false, actionTypes: [] as string[] };
  const conditionMatched = automationConditionMatches(rule.condition, event);
  return {
    status: conditionMatched ? "would_dispatch" as const : "would_skip" as const,
    conditionMatched,
    actionTypes: conditionMatched ? rule.actions.map((action) => action.type) : [],
  };
}

function executionIdempotencyKey(rule: ParsedRule, event: AutomationEvent) {
  // Provider retries do not always reuse the same webhook event id. Bind both
  // supported triggers to their durable business subject so one paid order (or
  // one viewer crossing a threshold) cannot execute the same rule twice.
  // A no-show (Q-11) is one registration missing one session: its event id
  // (`form-no-show:{submissionId}:{sessionKey}`) is built only by the job from
  // server records, so each session of a registration runs a rule once.
  // A watch-progress event (Q-11) is one registration reaching one threshold:
  // its event id (`watch-progress:{submissionId}:{percent}`) is also built only
  // by its job, so a registration runs a rule once per threshold, whatever
  // device, refresh or retry produced the credited time.
  // A watch-duration event (Q-11) is the same with minutes:
  // `watch-duration:{submissionId}:{minutes}`. It used to key on the viewer
  // (`viewer:{liveId}:{subjectKeyHash}`) while the trigger had no caller, so
  // no stored log carries that key; the event id keeps a heartbeat- or
  // client-made id from ever reaching it.
  const eventIdentity = event.trigger === "viewer_watch_progress"
    ? `watch-progress:${event.eventId}:version:${rule.version}`
    : event.trigger === "webinar_attended_duration_gte"
      ? `watch-duration:${event.eventId}:version:${rule.version}`
      : event.trigger === "form_no_show"
        ? `no-show:${event.eventId}:version:${rule.version}`
        : `order:${event.subjectId}:version:${rule.version}`;
  return createHash("sha256").update(`automation:v1:${event.vendorId}:${rule.id}:${event.trigger}:${eventIdentity}`).digest("hex");
}

function deterministicActionId(executionLogId: string, actionIndex: number) {
  return `aut_${createHash("sha256").update(`${executionLogId}:${actionIndex}`).digest("hex").slice(0, 28)}`;
}

// Rotated after #485 (tier 3). New grants use the new key. A grant row stores
// only the bearer's hash, so links already sent keep working until the voucher
// expires; the legacy key is needed only to rebuild the link of a pre-rotation
// grant when its execution is retried (until the hard stop in
// derived-key-purposes.ts).
const VOUCHER_BEARER_KEY = DERIVED_KEY_ROTATIONS.automationVoucherBearer;

function voucherBearerMessage(executionLogId: string, actionIndex: number) {
  return `${executionLogId}:${actionIndex}`;
}

function deterministicVoucherBearer(executionLogId: string, actionIndex: number) {
  return signWithRotation(VOUCHER_BEARER_KEY, voucherBearerMessage(executionLogId, actionIndex));
}

/**
 * The bearer an existing grant row was created with, current key first. The
 * legacy key only counts for a grant created before the rotation took effect.
 */
function existingVoucherBearer(executionLogId: string, actionIndex: number, grant: { claimTokenHash: string; createdAt: Date }) {
  const match = macCandidatesWithRotation(VOUCHER_BEARER_KEY, voucherBearerMessage(executionLogId, actionIndex))
    .filter((candidate) => candidate.version === "current" || issuedBeforeRotation(grant.createdAt.getTime()))
    .find((candidate) => hashInteractionBearer(candidate.mac) === grant.claimTokenHash);
  if (match?.version === "legacy") recordLegacyDerivedKeyUse(VOUCHER_BEARER_KEY.label);
  return match?.mac ?? null;
}

function isUniqueConflict(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

function isForeignKeyViolation(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003";
}

function isRecordNotFound(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025";
}

/**
 * Records how an execution ended. Returns false when its log row is gone:
 * the only way is a cascade from deleting the rule (or the vendor) while it
 * ran, and that rule is then simply over for this event.
 */
async function finishExecution(db: AutomationDb, logId: string, data: Prisma.AutomationExecutionLogUpdateInput) {
  try {
    await db.automationExecutionLog.update({ where: { id: logId }, data });
    return true;
  } catch (error) {
    if (isRecordNotFound(error)) return false;
    throw error;
  }
}

function replaceArtifacts(value: string | null | undefined, artifacts: { voucherUrl?: string; consultationUrl?: string; webinarUrl?: string }) {
  if (!value) return value ?? null;
  return value
    .replaceAll("{{voucher_url}}", artifacts.voucherUrl ?? "")
    .replaceAll("{{consultation_url}}", artifacts.consultationUrl ?? "")
    .replaceAll("{{webinar_url}}", artifacts.webinarUrl ?? "");
}

const ARTIFACT_PLACEHOLDERS = [
  ["{{voucher_url}}", "voucherUrl"],
  ["{{consultation_url}}", "consultationUrl"],
  ["{{webinar_url}}", "webinarUrl"],
] as const;

/**
 * An automation e-mail body with its links filled in. A line whose link the
 * event does not have (for example the consultation link of a no-show, which
 * has no booking) is left out instead of ending in an empty label.
 */
export function renderAutomationEmailBody(body: string, artifacts: { voucherUrl?: string; consultationUrl?: string; webinarUrl?: string }) {
  const lines = body.split("\n").filter((line) => ARTIFACT_PLACEHOLDERS.every(([placeholder, key]) => !line.includes(placeholder) || Boolean(artifacts[key])));
  return replaceArtifacts(lines.join("\n"), artifacts) ?? "";
}

const EMAIL_COPY = {
  consultation_confirmation: { subject: "1 對 1 諮詢預約確認", body: "您的諮詢已預約成功。請將時間加入行事曆，並由下方連結進入：\n{{consultation_url}}" },
  class_reminder: { subject: "課程即將開始", body: "課程即將開始，請由下方連結進入：\n{{webinar_url}}" },
  repurchase_followup: { subject: "為您保留的專屬優惠", body: "謝謝您的參與，專屬優惠請由下方連結領取：\n{{voucher_url}}" },
  webinar_replay: { subject: "錯過直播也別擔心：精華回放與諮詢邀請", body: "精華回放：{{webinar_url}}\n預約 1 對 1 諮詢：{{consultation_url}}" },
} as const;

export type AutomationEmailSkipReason = "recipient_suppressed" | "recipient_blacklisted" | "recipient_unverified" | "replay_unavailable" | "no_content" | "invalid_content";

/**
 * Q-11 (review m-5): a no-show gets its own wording, without the consultation
 * invitation of the generic replay template, and every no-show e-mail tells a
 * registrant who did watch (on another device) to ignore it (M-1 (a)).
 */
const FORM_NO_SHOW_EMAIL_COPY: Partial<Record<keyof typeof EMAIL_COPY, { subject: string; body: string }>> = {
  webinar_replay: { subject: "錯過直播了嗎？回放在這裡", body: "這場直播已經結束，我們還沒看到你進場。\n直播回放：{{webinar_url}}" },
};
const FORM_NO_SHOW_IGNORE_LINE = "如果你已經看過這場直播，請忽略這封信。";

function automationEmailCopy(trigger: AutomationTrigger, template: keyof typeof EMAIL_COPY) {
  return (trigger === "form_no_show" ? FORM_NO_SHOW_EMAIL_COPY[template] : undefined) ?? EMAIL_COPY[template];
}

/**
 * Creation-time gate for an automation e-mail, bound to this vendor only:
 * an unsubscribe (or other EmailSuppression not yet resubscribed) or an
 * active merchant Email blacklist entry stops it. Another vendor's lists
 * never apply.
 */
async function automationEmailRecipientBlock(
  db: Pick<AutomationDb, "emailSuppression" | "blacklist">,
  vendorId: string,
  recipientEmail: string,
  recipientHash: string,
): Promise<AutomationEmailSkipReason | null> {
  const [suppression, blacklisted] = await Promise.all([
    db.emailSuppression.findUnique({
      where: { vendorId_recipientHash: { vendorId, recipientHash } },
      select: { resubscribedAt: true },
    }),
    isEmailBlacklistedForVendor(db, vendorId, recipientEmail),
  ]);
  if (suppression && !suppression.resubscribedAt) return "recipient_suppressed";
  if (blacklisted) return "recipient_blacklisted";
  return null;
}

type ActionContext = {
  /**
   * `EmailDelivery.trigger` of the e-mails this execution queues: immediate
   * rules use AUTOMATION_EMAIL_TRIGGER, delayed steps
   * AUTOMATION_STEP_EMAIL_TRIGGER (dispatched on the sequence quota).
   */
  emailTrigger: string;
  /**
   * `EmailDelivery.idempotencyKey` of the e-mails it queues. Delayed steps name
   * their execution log (automationStepEmailIdempotencyKey) so the send-time
   * check can find the rule and the run; immediate rules keep the hashed key.
   */
  emailIdempotencyKey?: (executionLogId: string, actionIndex: number) => string;
};

/**
 * The subject and body of a `generic_message` action for this event, with its
 * variables filled from the server's own records of this vendor (never from
 * the event payload). The registrant's name is only used once that person
 * confirmed the address (a public form lets anybody type any address, so an
 * unconfirmed name is a stranger's text in this vendor's mail); a booking
 * carries no confirmation of its own, so its name comes from the verified
 * registration of the same address at this vendor, if any.
 */
async function renderGenericAutomationEmail(
  db: AutomationDb,
  event: AutomationEvent,
  content: { subject: string; body: string },
  vendorName: string | undefined,
) {
  const used = genericEmailVariablesUsed(content);
  const values: Partial<Record<GenericEmailVariable, string>> = { vendor_name: vendorName };
  if (used.has("name") || used.has("live_title")) {
    if (event.trigger === "consultation_booked" || event.trigger === "consultation_no_show") {
      // Exact match on the normalized address, parameter-bound (an ILIKE would
      // treat `_` and `%` in the address as wildcards and could return another
      // person's name). Uses FormSubmission_verified_email_normalized_idx.
      const normalized = event.recipientEmail?.trim().toLowerCase() ?? "";
      const rows = normalized
        ? await db.$queryRaw<Array<{ name: string }>>`
          SELECT f."name" FROM "FormSubmission" f
          JOIN "RegistrationForm" rf ON rf."id" = f."formId"
          WHERE rf."vendorId" = ${event.vendorId}
            AND f."verificationStatus" = 'VERIFIED'
            AND lower(btrim(f."email")) = lower(btrim(${normalized}))
          ORDER BY f."createdAt" DESC
          LIMIT 1
        `
        : [];
      values.name = rows[0]?.name;
    } else if (event.trigger !== "payment_paid") {
      const submission = await db.formSubmission.findFirst({
        where: { id: event.subjectId, form: { vendorId: event.vendorId } },
        select: { name: true, verificationStatus: true, live: { select: { vendorId: true, title: true } } },
      });
      if (submission?.verificationStatus === "VERIFIED") values.name = submission.name;
      if (submission?.live?.vendorId === event.vendorId) values.live_title = submission.live.title;
    }
  }
  return renderGenericEmail(content, values);
}

type AutomationEmailContent = {
  subject: string;
  body: string;
  /** The vendor's own sender name and contact details (the sender adds the footer). */
  brand: { senderName: string | null; supportEmail: string | null; contactUrl: string | null } | undefined;
};

/**
 * The subject and body one e-mail action sends for this event, or why it sends
 * nothing. The generic template (A2-04) brings its own text and has no link to
 * wait for; the others are the fixed copy with the event's links filled in.
 * Every template carries the vendor's brand (sender name, reply-to, contact
 * footer), read here by the event's own vendor.
 */
async function resolveAutomationEmailContent(
  db: AutomationDb,
  event: AutomationEvent,
  action: Extract<AutomationAction, { type: "send_email_notification" }>,
  artifacts: { voucherUrl?: string; consultationUrl?: string; webinarUrl?: string },
): Promise<AutomationEmailContent | { skip: AutomationEmailSkipReason }> {
  const vendor = await db.vendor.findUnique({ where: { id: event.vendorId }, select: { name: true, senderName: true, supportEmail: true, contactUrl: true } });
  const brand = vendor ? { senderName: vendor.senderName, supportEmail: vendor.supportEmail, contactUrl: vendor.contactUrl } : undefined;
  if (action.template === "generic_message") {
    // A stored text that is not valid for this trigger is recorded as such, not as "no content".
    const stored = normalizeGenericEmailContent(action);
    if (!stored || !genericEmailContentUsable(event.trigger, stored)) return { skip: "invalid_content" };
    const generic = await renderGenericAutomationEmail(db, event, stored, vendor?.name);
    return generic.body.trim() ? { ...generic, brand } : { skip: "no_content" };
  }
  const copy = automationEmailCopy(event.trigger, action.template);
  // Q-11 (m-5): a no-show replay e-mail without an open replay (replay off
  // or expired: the event then carries no webinar link) is not sent.
  if (event.trigger === "form_no_show" && copy.body.includes("{{webinar_url}}") && !event.webinarUrl) return { skip: "replay_unavailable" };
  // m-6: every line needed a link this event does not have. Never send an
  // empty e-mail (any trigger); recorded as skipped, nothing retries it.
  const body = renderAutomationEmailBody(copy.body, artifacts);
  return body.trim() ? { subject: copy.subject, body, brand } : { skip: "no_content" };
}

async function executeAction(
  db: AutomationDb,
  rule: ParsedRule,
  event: AutomationEvent,
  executionLogId: string,
  action: AutomationAction,
  actionIndex: number,
  artifacts: { voucherUrl?: string; consultationUrl?: string; webinarUrl?: string },
  queuedEmailIds: string[],
  context: ActionContext,
) {
  if (action.type === "add_customer_tag") {
    const tag = action.tag.trim().toLocaleLowerCase("zh-TW");
    await db.customerTagAssignment.upsert({
      where: { vendorId_customerKeyHash_tag: { vendorId: event.vendorId, customerKeyHash: event.subjectKeyHash, tag } },
      create: { vendorId: event.vendorId, customerKeyHash: event.subjectKeyHash, tag, sourceExecutionLogId: executionLogId },
      update: {},
    });
    return { type: action.type, status: "tagged", tag } as const;
  }

  if (action.type === "issue_repurchase_voucher") {
    if (event.subjectType === "viewer_session") return { type: action.type, status: "recipient_not_linked" } as const;
    const product = await db.product.findFirst({
      where: { id: action.productId, vendorId: event.vendorId, isActive: true },
      select: { id: true, currency: true },
    });
    if (!product) return { type: action.type, status: "product_unavailable" } as const;
    const id = deterministicActionId(executionLogId, actionIndex);
    const bearer = deterministicVoucherBearer(executionLogId, actionIndex);
    try {
      await db.automationVoucherGrant.create({
        data: {
          id,
          vendorId: event.vendorId,
          customerKeyHash: event.subjectKeyHash,
          productId: product.id,
          claimTokenHash: hashInteractionBearer(bearer),
          discountType: action.discountType,
          discountValue: action.discountValue,
          currency: product.currency,
          sourceExecutionLogId: executionLogId,
          expiresAt: new Date(Date.now() + action.expiresInDays * 86_400_000),
        },
      });
    } catch (error) {
      if (!isUniqueConflict(error)) throw error;
      const existing = await db.automationVoucherGrant.findUnique({
        where: { id },
        select: { vendorId: true, claimTokenHash: true, createdAt: true },
      });
      const existingBearer = existing?.vendorId === event.vendorId
        ? existingVoucherBearer(executionLogId, actionIndex, existing)
        : null;
      // Never send a link that cannot redeem: fail the execution instead (for
      // example a pre-rotation grant retried after the legacy key was retired).
      if (!existingBearer) throw new Error("Existing voucher grant matches no accepted bearer key.");
      const voucherUrl = new URL("/api/automation/vouchers/redeem", getCanonicalAppUrl());
      voucherUrl.searchParams.set("token", existingBearer);
      artifacts.voucherUrl = voucherUrl.toString();
      return { type: action.type, status: "already_issued" } as const;
    }
    const voucherUrl = new URL("/api/automation/vouchers/redeem", getCanonicalAppUrl());
    voucherUrl.searchParams.set("token", bearer);
    artifacts.voucherUrl = voucherUrl.toString();
    return { type: action.type, status: "issued", grantId: id } as const;
  }

  if (action.type === "send_email_notification") {
    if (!event.recipientEmail) return { type: action.type, status: "recipient_not_linked" } as const;
    // Delayed steps never mail an address nobody has confirmed (F-4, M2).
    if (event.recipientVerified === false) {
      return { type: action.type, status: "skipped", reason: "recipient_unverified", template: action.template } as const;
    }
    const id = deterministicActionId(executionLogId, actionIndex);
    const content = await resolveAutomationEmailContent(db, event, action, artifacts);
    if ("skip" in content) return { type: action.type, status: "skipped", reason: content.skip, template: action.template } as const;
    const rendered = content.body;
    const body = event.trigger === "form_no_show" ? `${rendered}\n\n${FORM_NO_SHOW_IGNORE_LINE}` : rendered;
    // The recipient lists come first, so an unsubscribed or blacklisted
    // person is recorded as skipped even when the link below cannot be built.
    const blocked = await automationEmailRecipientBlock(db, event.vendorId, event.recipientEmail, createEmailRecipientHash(event.recipientEmail, event.vendorId));
    if (blocked) {
      // Not an error: the execution completes and the log records why, so
      // nothing retries it. dispatchEmailDelivery checks both again at send.
      return { type: action.type, status: "skipped", reason: blocked, template: action.template } as const;
    }
    // Marketing mail (F-4 gap 1): the same signed /unsubscribe link and
    // footer as sequence e-mails. The token names this delivery, so the
    // unsubscribe lands on this vendor's EmailSuppression only.
    let unsubscribeUrl: string;
    try {
      unsubscribeUrl = createEmailUnsubscribeUrl(id);
    } catch (error) {
      // Missing public URL or signing key: never queue the mail without its
      // link. This action fails on its own; the rest of the rule still runs
      // and the execution is recorded as failed (see runAutomationEvent).
      captureOperationalError(error, { area: "automation_email", operation: "unsubscribe_url", vendorId: event.vendorId });
      return { type: action.type, status: "failed", reason: AUTOMATION_UNSUBSCRIBE_URL_UNAVAILABLE, template: action.template } as const;
    }
    const protectedPayload = protectEmailDeliveryPayload({
      recipientEmail: event.recipientEmail,
      subject: content.subject,
      body: ensureEmailUnsubscribeFooter(body, unsubscribeUrl),
      ...(content.brand ? { brand: content.brand } : {}),
    }, { vendorId: event.vendorId, deliveryId: id });
    try {
      await db.emailDelivery.create({ data: {
        id,
        vendorId: event.vendorId,
        sourceTemplateId: `automation_${action.template}_v1`,
        trigger: context.emailTrigger,
        ...protectedPayload,
        idempotencyKey: context.emailIdempotencyKey
          ? context.emailIdempotencyKey(executionLogId, actionIndex)
          : stableLineIdempotencyKey(["automation-email", executionLogId, actionIndex]),
        status: "queued",
        nextAttemptAt: new Date(),
      } });
      queuedEmailIds.push(id);
      return { type: action.type, status: "queued", template: action.template } as const;
    } catch (error) {
      if (!isUniqueConflict(error)) throw error;
      return { type: action.type, status: "duplicate", template: action.template } as const;
    }
  }

  if (event.subjectType === "viewer_session") return { type: action.type, status: "recipient_not_linked" } as const;
  return {
    type: action.type,
    ...await queueAutomationLine(db, { ...event, subjectType: event.subjectType }, {
      // Bind delivery deduplication to the durable execution claim. Watch
      // heartbeats have changing event ids, but a reclaimed execution must reuse
      // the same LINE outbox key.
      idempotencyKey: stableLineIdempotencyKey(["automation", executionLogId, actionIndex]),
      message: replaceArtifacts(action.message, artifacts) ?? action.message,
      buttonLabel: action.buttonLabel,
      buttonUrl: replaceArtifacts(action.buttonUrl, artifacts),
    }),
  } as const;
}

/**
 * Queues one automation LINE message in the LINE outbox (LineDelivery; the
 * LINE API is called later by processDueLineDeliveries, which retries a 5xx,
 * a 408/429 or a network error on the same row and X-Line-Retry-Key, apart
 * from the rule). A2-09: a message that can never be sent is `skipped` with a
 * fixed reason instead of throwing, so it never fails the rule or the delayed
 * step and never makes the worker retry a step whose other actions already
 * ran: the button link is not HTTPS (an http deployment builds http voucher,
 * replay and booking links; LINE accepts only HTTPS), the message is empty
 * once its links are filled in, the vendor has no active LINE Official
 * Account, or the subject has no linked LINE identity. Anything else (the
 * outbox write or the payload encryption failing) still throws: the
 * execution is recorded `failed` and retried as before, and every action
 * repeats safely (deterministic ids and keys).
 */
/**
 * #673 review MINOR-1: in production the app's own links are HTTPS
 * (getCanonicalAppUrl refuses anything else, Vercel previews included), so a
 * non-HTTPS LINE button there comes from outside the app (an http booking
 * meeting URL) and is worth a warning. Local, test and the explicit local e2e
 * runtime build http links by design and are not reported; nor are the other
 * skip reasons (ordinary missing setup). The fingerprint is the reason code
 * only, so every occurrence groups into one issue; no id is sent.
 */
function reportLineButtonNotHttps() {
  if (process.env.NODE_ENV !== "production" || isExplicitLocalE2eRuntime()) return;
  try {
    captureOperationalError(
      new Error("Automation LINE button link is not HTTPS."),
      { source: "automation_line", operation: "line_button_url_not_https" },
      { level: "warning", fingerprint: ["line_button_url_not_https"] },
    );
  } catch {
    // Monitoring never changes the rule's outcome.
  }
}

async function queueAutomationLine(
  db: AutomationDb,
  event: AutomationEvent & { subjectType: "buyer_order" | "buyer_registration" },
  input: { idempotencyKey: string; message: string; buttonLabel?: string | null; buttonUrl: string | null },
): Promise<{ status: "queued" | "duplicate" } | { status: "skipped"; reason: AutomationLineSkipReason }> {
  if (!input.message.trim()) return { status: "skipped", reason: "line_message_empty" };
  // buildAutomationLineMessage adds a button only with both a label and a link.
  if (input.buttonLabel && input.buttonUrl && !isLineActionUrl(input.buttonUrl)) {
    reportLineButtonNotHttps();
    return { status: "skipped", reason: "line_button_url_not_https" };
  }
  const result = await enqueueLineNotification(db, {
    vendorId: event.vendorId,
    subjectType: event.subjectType,
    subjectId: event.subjectId,
    trigger: "automation",
    idempotencyKey: input.idempotencyKey,
    messages: [buildAutomationLineMessage({ message: input.message, buttonLabel: input.buttonLabel, buttonUrl: input.buttonUrl })],
  });
  if (result.status !== "not_linked") return { status: result.status };
  return { status: "skipped", reason: result.reason === "account_unavailable" ? "line_account_unavailable" : "line_recipient_not_linked" };
}

/**
 * Claims each rule/event pair before running actions. A replay sees the unique
 * execution log and cannot issue a second voucher, tag, or LINE outbox row.
 *
 * Every email queued across all matched rules is handed to one post-response
 * hook, bounded by its shared per-call cap; the job sends anything beyond it.
 *
 * `db` must be the regular client, never an interactive transaction client.
 * A rule deleted mid-event is recovered from a caught foreign-key error (P2003)
 * or missing row (P2025) by issuing further queries; inside a PostgreSQL
 * transaction the failed statement would abort it and those queries would
 * fail too. Every caller today passes getDb() (payment_paid:
 * src/lib/payment-paid-automation.ts, after the payment transaction committed).
 *
 * A2-08: for a deferrable trigger (DEFERRABLE_AUTOMATION_TRIGGERS, the ones a
 * request fires) a rule whose row a merchant save holds is not waited for
 * longer than about 2 s: its result is `deferred` and the e-mail job runs it
 * later. Every other trigger's claim waits for the save as before.
 */
export async function dispatchAutomationEvent(db: AutomationDb, event: AutomationEvent, options: AutomationDispatchOptions = {}) {
  const queuedEmailIds: string[] = [];
  try {
    return await runAutomationEvent(db, event, queuedEmailIds, options);
  } finally {
    // Rows already written stay queued even if a later rule fails.
    scheduleImmediateEmailDispatch(queuedEmailIds);
  }
}

export type AutomationDispatchOptions = {
  /**
   * Only rules whose `updatedAt` is at or before this instant run. The
   * `payment_paid` catch-up (src/lib/payment-paid-automation-catchup.ts)
   * passes the time the payment was recorded, so a rule created, edited or
   * switched back on after the payment never runs for it late. The live
   * dispatch passes nothing and keeps running every active rule.
   */
  rulesUnchangedSince?: Date;
  /**
   * Only these rules (still bound to the event's vendor, trigger and the
   * active flag) run. The catch-up passes the rules its scan chose, so the
   * dispatch never reclaims another rule's `failed` execution on the way.
   */
  onlyRuleIds?: string[];
  /**
   * Narrows which `failed` executions this dispatch may reclaim: only those
   * whose `errorCode` is listed and that were never reclaimed before
   * (`startedAt` still equals `createdAt`), checked in the reclaim's own
   * conditional write. The catch-up passes its retryable codes, so two
   * concurrent passes (or a pass that read the log before another one retried
   * it) retry a failure at most once and never reclaim one recorded as
   * non-transient meanwhile. Without it (the live dispatch) any `failed`
   * execution is reclaimable, as before.
   */
  failedReclaim?: { errorCodes: readonly string[] };
  /**
   * These rules (of those the dispatch runs) claim their execution as usual
   * but record it `skipped` with this `errorCode` instead of running any
   * action or delayed step. The watch pass passes the rules the same person
   * already ran through another registration (`duplicate_person`, #651
   * re-review MINOR-A), so the event has a log and its scan never picks it
   * up again.
   */
  skipRules?: { ruleIds: readonly string[]; errorCode: string };
};

/** The rule filter both dispatch paths add to their rule reads. */
export function automationDispatchRuleFilter(options: AutomationDispatchOptions): Prisma.AutomationRuleWhereInput {
  return {
    ...(options.rulesUnchangedSince ? { updatedAt: { lte: options.rulesUnchangedSince } } : {}),
    ...(options.onlyRuleIds ? { id: { in: options.onlyRuleIds } } : {}),
  };
}

/**
 * A `running` execution log older than this is presumed dead (its process was
 * stopped mid-run) and the same event may reclaim it. Every caller runs well
 * inside it: route `maxDuration` is at most 300 s.
 */
export const AUTOMATION_EXECUTION_RECLAIM_AFTER_MS = 5 * 60_000;

type ActionArtifacts = { voucherUrl?: string; consultationUrl?: string; webinarUrl?: string };

/**
 * Runs a rule's (or a delayed step's) actions in their fixed order: vouchers
 * first, so the other actions can link to them, then a LINE follow-up for a
 * voucher when the actions have no LINE push of their own and that voucher's
 * LINE notification is on (owner-only, voucherActionSendsLine: an explicit
 * `false` turns it off, an action stored without the flag keeps sending). A
 * delayed step that resumes runs its snapshot, so the flag it had when it
 * first ran decides. Results are pushed
 * into `actionResults` as they finish, so a thrown action leaves the earlier
 * ones recorded. Every output has a deterministic id or idempotency key bound
 * to `logId`, so running the same execution again repeats nothing.
 */
async function runRuleActions(
  db: AutomationDb,
  rule: ParsedRule,
  event: AutomationEvent,
  logId: string,
  queuedEmailIds: string[],
  actionResults: unknown[],
  context: ActionContext,
) {
  const artifacts: ActionArtifacts = {
    consultationUrl: event.consultationUrl,
    webinarUrl: event.webinarUrl,
  };
  const orderedActions = rule.actions
    .map((action, index) => ({ action, index }))
    .sort((left, right) => Number(right.action.type === "issue_repurchase_voucher") - Number(left.action.type === "issue_repurchase_voucher"));
  // The link of the last voucher issued by an action whose LINE notification is on.
  let lineVoucherUrl: string | undefined;
  for (const { action, index } of orderedActions) {
    const result = await executeAction(db, rule, event, logId, action, index, artifacts, queuedEmailIds, context);
    actionResults.push(result);
    if (action.type === "issue_repurchase_voucher" && (result.status === "issued" || result.status === "already_issued") && voucherActionSendsLine(action)) {
      lineVoucherUrl = artifacts.voucherUrl;
    }
  }
  if (lineVoucherUrl && !rule.actions.some((action) => action.type === "line_push") && event.subjectType !== "viewer_session") {
    const delivery = await queueAutomationLine(db, { ...event, subjectType: event.subjectType }, {
      idempotencyKey: stableLineIdempotencyKey(["automation-voucher", logId]),
      message: "感謝支持，您的專屬回購折價券已經準備好了。",
      buttonLabel: "立即使用",
      buttonUrl: lineVoucherUrl,
    });
    actionResults.push({ type: "line_push", ...delivery, source: "voucher_delivery" });
  }
}

/** The first action result that reports its own failure (today only an automation e-mail without an unsubscribe link). */
function reportedActionFailure(actionResults: unknown[]) {
  return actionResults.find((result): result is { status: "failed"; reason: string } => (
    Boolean(result) && typeof result === "object" && (result as { status?: unknown }).status === "failed"
  ));
}

type StoredRule = {
  id: string;
  version: number;
  condition: unknown;
  actions: unknown;
  /** The rule's first active delayed step (absent on rows read without it). */
  steps?: Array<{ delayMinutes: number }>;
};

/**
 * A2-08: the claim's own short transaction for a deferrable trigger. The log's
 * foreign key to the rule takes a key-share lock on the rule row, which waits
 * while a merchant save holds that row FOR UPDATE (every rule writer does, in
 * a transaction with a 15 s timeout). `lock_timeout` bounds each lock wait at
 * 2 s (Q-13's value); `statement_timeout` bounds the statement at 3 s, so a
 * second waiter queued behind the first (tuple lock, then the holder's
 * transaction) cannot wait 2 s twice. Either one rolls the insert back and is
 * reported as a lock wait given up (isLockWaitGivenUp: 55P03, or 57014).
 */
const DEFERRABLE_CLAIM_TRANSACTION_OPTIONS = { maxWait: 5_000, timeout: 10_000 } as const;

function insertExecutionLog(db: AutomationDb, data: Prisma.AutomationExecutionLogUncheckedCreateInput, boundedWait: boolean) {
  const select = { id: true, createdAt: true } as const;
  if (!boundedWait) return db.automationExecutionLog.create({ data, select });
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_catalog.set_config('lock_timeout', '2s', true), pg_catalog.set_config('statement_timeout', '3s', true)`;
    return tx.automationExecutionLog.create({ data, select });
  }, DEFERRABLE_CLAIM_TRANSACTION_OPTIONS);
}

/**
 * #671 review MINOR-1: the claim's transaction could not start or get a
 * connection in time (P2028 transaction API error, P2024 pool timeout). Nothing
 * was written, so for a deferrable trigger it is deferred like a lock wait
 * given up instead of losing the rule.
 */
function isClaimTransactionUnavailable(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && (error.code === "P2028" || error.code === "P2024");
}

/**
 * The execution's idempotency key of a deferrable trigger (#671 review
 * MINOR-2): bound to the vendor, the rule and its version, and the event's
 * subject, never to the event id (executionIdempotencyKey builds the same
 * string). The deferred-dispatch job uses it to read the log another process
 * claimed.
 */
export function deferrableExecutionIdempotencyKey(input: { vendorId: string; ruleId: string; ruleVersion: number; trigger: DeferrableAutomationTrigger; subjectId: string }) {
  return createHash("sha256").update(`automation:v1:${input.vendorId}:${input.ruleId}:${input.trigger}:order:${input.subjectId}:version:${input.ruleVersion}`).digest("hex");
}

/**
 * Claims the rule/event pair: a new execution log, or a failed (or stale
 * running) one reclaimed for the same event. Any other existing log makes the
 * event a duplicate. `deferred` (A2-08, deferrable triggers only): the rule
 * row stayed held past the bounded wait; nothing was written.
 */
async function claimRuleExecution(
  db: AutomationDb,
  rule: ParsedRule,
  event: AutomationEvent,
  firstStep: { delayMinutes: number } | undefined,
  options: Pick<AutomationDispatchOptions, "failedReclaim">,
): Promise<{ log: { id: string; createdAt?: Date } } | { status: "rule_deleted" | "duplicate" | "deferred" }> {
  const { failedReclaim } = options;
  const idempotencyKey = executionIdempotencyKey(rule, event);
  const boundedWait = isDeferrableAutomationTrigger(event.trigger);
  try {
    const log = await insertExecutionLog(db, {
      vendorId: event.vendorId,
      ruleId: rule.id,
      idempotencyKey,
      eventId: event.eventId,
      // AutomationExecutionLog.liveId → Live is ON DELETE RESTRICT: a
      // watch-progress or watch-duration log (Q-11) never names the Live,
      // like a no-show's, so it never stops the merchant from deleting that Live.
      liveId: isWatchAutomationTrigger(event.trigger) ? undefined : event.liveId,
      trigger: event.trigger,
      subjectType: event.subjectType,
      subjectKeyHash: event.subjectKeyHash,
      status: "running",
    }, boundedWait);
    return { log };
  } catch (error) {
    // A2-08: a merchant save held the rule row past the bounded wait (or the
    // claim's transaction never started, #671 MINOR-1). The transaction rolled
    // back (no log), and the caller records the rule for the job instead of
    // holding the request; the event's other rules go on.
    if (boundedWait && (isLockWaitGivenUp(error) || isClaimTransactionUnavailable(error))) return { status: "deferred" };
    if (isForeignKeyViolation(error)) {
      // The rule was deleted after it was selected above (the delete holds
      // the rule row FOR UPDATE, so this insert waited and then lost its
      // parent). Confirm that, rather than assume it for every foreign key
      // of the log, and move on to the event's other rules.
      const stillThere = await db.automationRule.findFirst({ where: { id: rule.id, vendorId: event.vendorId }, select: { id: true } });
      if (stillThere) throw error;
      return { status: "rule_deleted" };
    }
    if (!isUniqueConflict(error)) throw error;
  }
  const existing = await db.automationExecutionLog.findUnique({
    where: { vendorId_idempotencyKey: { vendorId: event.vendorId, idempotencyKey } },
    select: { id: true, status: true, startedAt: true, createdAt: true, conditionMatched: true },
  });
  if (!existing || existing.status === "completed" || existing.status === "skipped") {
    // A replayed event: the delayed steps start at most once (the run's
    // unique key), but a first attempt that could not create the run gets
    // it now.
    if (existing?.status === "completed" && existing.conditionMatched && firstStep) {
      await startDelayedSteps(db, delayedStepStartInput(rule.id, event, existing.id, existing.createdAt));
    }
    return { status: "duplicate" };
  }
  const now = new Date();
  // Compare and write in one statement: a concurrent reclaim moves `startedAt`
  // (or rewrites `errorCode`), and this update then matches nothing.
  const failedReclaimable: Prisma.AutomationExecutionLogWhereInput = failedReclaim
    ? {
      status: "failed",
      errorCode: { in: [...failedReclaim.errorCodes] },
      startedAt: { equals: db.automationExecutionLog.fields.createdAt },
    }
    : { status: "failed" };
  const reclaimed = await db.automationExecutionLog.updateMany({
    where: {
      id: existing.id,
      vendorId: event.vendorId,
      OR: [
        failedReclaimable,
        { status: "running", startedAt: { lt: new Date(now.getTime() - AUTOMATION_EXECUTION_RECLAIM_AFTER_MS) } },
      ],
    },
    data: { status: "running", startedAt: now, completedAt: null, errorCode: null },
  });
  if (reclaimed.count !== 1) return { status: "duplicate" };
  return { log: { id: existing.id, createdAt: existing.createdAt } };
}

/**
 * What the execution log's completion write records about the run the event
 * owes (Q-13): the subject, when the rule has an active step, the event can
 * have a run and the vendor takes delayed steps. Every path marks it the same
 * way (the payment_paid live path, its catch-up, every other trigger);
 * startDelayedSteps settles it.
 */
async function pendingRunMark(
  event: AutomationEvent,
  firstStep: { delayMinutes: number } | undefined,
  vendorOpenForDelayedSteps: () => Promise<boolean>,
): Promise<Prisma.AutomationExecutionLogUpdateInput> {
  const owesRun = Boolean(firstStep) && eventCanStartDelayedSteps(event) && await vendorOpenForDelayedSteps();
  return owesRun ? { delayedStepsPendingSubjectId: event.subjectId, delayedStepsPendingAttempts: 0 } : {};
}

/** Monitoring of a deferred claim: safe keys only (no ids); it never changes the event's outcome. */
function reportDeferredDispatch(error: unknown, operation: "claim_deferred" | "claim_defer_failed") {
  try {
    captureOperationalError(error, { source: "automation_dispatch", operation }, operation === "claim_deferred" ? { level: "warning" } : undefined);
  } catch {
    // Monitoring must never change the event's outcome.
  }
}

/**
 * A2-08: the rule's execution could not be claimed within the bounded wait (a
 * merchant save holds the rule row). The rule and the event's subject are
 * recorded for the e-mail job (runDeferredAutomationDispatches), which runs
 * the same dispatch later; the execution log's unique key keeps it to one
 * execution whoever claims first (the job, a webhook replay, the payment
 * catch-up). The table has no foreign key to the rule, so this insert never
 * waits on the held row; a second deferral of the same event is a no-op.
 * `deferred` when recorded; `deferred_unrecorded` (reported) when even that
 * write failed: nothing ran and nothing is left for the job (for payment_paid
 * the webhook-retry catch-up still finds the order without a log).
 */
async function recordDeferredDispatch(db: AutomationDb, ruleId: string, event: AutomationEvent): Promise<"deferred" | "deferred_unrecorded"> {
  const trigger = event.trigger;
  if (!isDeferrableAutomationTrigger(trigger)) return "deferred_unrecorded";
  let created = 0;
  try {
    // #671 review NIT: the row waits on nothing but the vendor row's key
    // share; a short lock_timeout keeps even that from holding the request.
    ({ count: created } = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_catalog.set_config('lock_timeout', '2s', true)`;
      return tx.automationDeferredDispatch.createMany({
        data: [{ vendorId: event.vendorId, ruleId, trigger, subjectId: event.subjectId }],
        skipDuplicates: true,
      });
    }, DEFERRABLE_CLAIM_TRANSACTION_OPTIONS));
  } catch (error) {
    reportDeferredDispatch(error, "claim_defer_failed");
    return "deferred_unrecorded";
  }
  // #671 review NIT: only a new row is reported; the job deferring a row it
  // already has (the rule still held) is not reported again.
  if (created > 0) reportDeferredDispatch(new Error("Automation rule held by a merchant save; deferred to the job."), "claim_deferred");
  return "deferred";
}

/**
 * A watch event whose rule does not match is left without an execution log
 * (the pass only picks events past the threshold, so this is a threshold the
 * event does not reach). WO-B5: a rule held back only by a purchase
 * (automationConditionStopsOnPurchase) is recorded `skipped` instead, so the
 * scan does not pick the same event again every round; a purchase never
 * stops counting, so the rule is over for this event, as the owner decided
 * for sequences (stopped on any purchase, a refund does not resume).
 */
function watchRuleSkippedWithoutLog(condition: AutomationCondition, event: AutomationEvent, matched: boolean) {
  if (matched || !isWatchAutomationTrigger(event.trigger)) return false;
  const heldOnlyByPurchase = automationConditionStopsOnPurchase(condition)
    && automationConditionMatches(condition, { ...event, hasPurchased: false });
  return !heldOnlyByPurchase;
}

async function runAutomationEvent(db: AutomationDb, event: AutomationEvent, queuedEmailIds: string[], options: AutomationDispatchOptions) {
  if (isWatchAutomationTrigger(event.trigger) && !event.liveId) {
    return [{ ruleId: "__scope__", status: "missing_live_scope" }];
  }
  const rules: StoredRule[] = await db.automationRule.findMany({
    where: {
      vendorId: event.vendorId,
      trigger: event.trigger,
      isActive: true,
      ...automationDispatchRuleFilter(options),
      // An unscoped rule remains vendor-wide. A scoped rule can only run for
      // the exact trusted funnel page that emitted the event.
      OR: [{ funnelPageId: null }, ...(event.funnelPageId ? [{ funnelPageId: event.funnelPageId }] : [])],
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      version: true,
      condition: true,
      actions: true,
      // F-4: whether the rule has delayed steps, and when the first one is due.
      steps: { where: { vendorId: event.vendorId, isActive: true }, orderBy: { delayMinutes: "asc" }, take: 1, select: { delayMinutes: true } },
    },
  });
  const results: Array<{ ruleId: string; status: string }> = [];
  // Q-13 review MINOR-2: whether this vendor takes delayed steps at all (the
  // closed-beta grant, not suspended), read once per event and only when a
  // rule has steps. A vendor that does not never gets a pending mark, so
  // re-opening its grant later never back-fills these events. A failed read
  // counts as "takes them": startDelayedSteps settles it from its own read.
  let vendorTakesDelayedSteps: Promise<boolean> | undefined;
  const vendorOpenForDelayedSteps = () => (vendorTakesDelayedSteps ??= db.vendor
    .findUnique({ where: { id: event.vendorId }, select: { betaFeatureGrants: true, suspendedAt: true } })
    .then((vendor) => Boolean(vendor && !vendor.suspendedAt && isFeatureEnabled(vendor, AUTOMATION_DELAYED_STEPS_FEATURE)))
    .catch(() => true));

  for (const storedRule of rules) {
    const rule = parseAutomationRule(storedRule);
    if (!rule) {
      results.push({ ruleId: storedRule.id, status: "invalid_rule" });
      continue;
    }
    const firstStep = storedRule.steps?.[0];
    const matched = automationConditionMatches(rule.condition, event);
    if (watchRuleSkippedWithoutLog(rule.condition, event, matched)) {
      results.push({ ruleId: rule.id, status: "skipped" });
      continue;
    }
    const claim = await claimRuleExecution(db, rule, event, firstStep, options);
    if ("status" in claim) {
      results.push({ ruleId: rule.id, status: claim.status === "deferred" ? await recordDeferredDispatch(db, rule.id, event) : claim.status });
      continue;
    }
    const { log } = claim;

    if (!matched) {
      const recorded = await finishExecution(db, log.id, { status: "skipped", conditionMatched: false, completedAt: new Date() });
      results.push({ ruleId: rule.id, status: recorded ? "skipped" : "rule_deleted" });
      continue;
    }

    if (options.skipRules?.ruleIds.includes(rule.id)) {
      // Matched, but the caller holds this rule back (watch triggers: the
      // same person already ran it). No action, no delayed-step run.
      const recorded = await finishExecution(db, log.id, { status: "skipped", conditionMatched: true, errorCode: options.skipRules.errorCode, completedAt: new Date() });
      results.push({ ruleId: rule.id, status: recorded ? "skipped" : "rule_deleted" });
      continue;
    }

    const actionResults: unknown[] = [];
    let status: "completed" | "failed" | "rule_deleted";
    // Q-13: the run this event owes is recorded with the log's completion
    // (same write), so a run that cannot be created right after (the rule row
    // held by a merchant save past the lock timeout, or the process stopped)
    // is created later by the job (startPendingAutomationRuns).
    // The vendor gate is read before the log's completion write (MINOR-2);
    // a reclaimed execution starts the job's attempt count again.
    const pendingRun = await pendingRunMark(event, firstStep, vendorOpenForDelayedSteps);
    try {
      await runRuleActions(db, rule, event, log.id, queuedEmailIds, actionResults, { emailTrigger: AUTOMATION_EMAIL_TRIGGER });
      // An action that reports its own failure (today only an automation
      // e-mail without an unsubscribe link) lets the other actions run, but
      // the execution is recorded as failed, like a thrown action, so the
      // same event can reclaim it. A reclaim repeats every action safely: the
      // tag is an upsert, the voucher, LINE and e-mail rows have
      // deterministic ids or idempotency keys.
      const reportedFailure = reportedActionFailure(actionResults);
      const recorded = await finishExecution(db, log.id, {
        status: reportedFailure ? "failed" : "completed",
        conditionMatched: true,
        actionResults: actionResults as Prisma.InputJsonArray,
        ...(reportedFailure ? { errorCode: reportedFailure.reason } : {}),
        ...pendingRun,
        completedAt: new Date(),
      });
      status = !recorded ? "rule_deleted" : reportedFailure ? "failed" : "completed";
    } catch {
      // A thrown action ends this rule only (as before). When the rule was
      // deleted meanwhile (e.g. a tag whose sourceExecutionLogId no longer
      // exists), the failed-state write finds no log row either; that is the
      // P2025 finishExecution absorbs, and the event's other rules still run.
      const recorded = await finishExecution(db, log.id, {
        status: "failed",
        conditionMatched: true,
        actionResults: actionResults as Prisma.InputJsonArray,
        errorCode: "action_failed",
        ...pendingRun,
        completedAt: new Date(),
      });
      status = recorded ? "failed" : "rule_deleted";
    }
    // F-4: the rule's delayed steps start after its immediate actions,
    // whatever they did (the steps re-check everything when they are due).
    // Never fails the event: see startDelayedSteps.
    if (status !== "rule_deleted" && firstStep) {
      await startDelayedSteps(db, delayedStepStartInput(rule.id, event, log.id, log.createdAt));
    }
    results.push({ ruleId: rule.id, status });
  }
  return results;
}

/** What startDelayedSteps needs: the rule, the event's execution log and its subject (the event or the log's pending mark). */
export type DelayedStepStartInput = {
  vendorId: string;
  ruleId: string;
  logId: string;
  /** The event's first execution (the log's createdAt); every step is due relative to it. */
  anchorAt: Date | undefined;
  trigger: string;
  subjectType: string;
  subjectId: string;
  subjectKeyHash: string | null | undefined;
};

/**
 * `started`: this call created the run. `already_started`: the run existed
 * before (a replay or a concurrent start). `not_needed`: no run for this
 * event, settled. `deferred`: the rule row stayed locked past the lock
 * timeout; the log still owes the run. `failed`: another error, reported; the
 * log still owes the run.
 */
export type DelayedStepStartOutcome = "started" | "already_started" | "not_needed" | "deferred" | "failed";

/** The pure part of "this event can have a delayed-step run": trigger, subject kind and customer key. */
function eventCanStartDelayedSteps(event: { trigger: string; subjectType: string; subjectKeyHash?: string | null }) {
  // Q-09: payment_paid's subject is the order (buyer_order); every other trigger's is a registration or booking.
  return automationTriggerSupportsDelayedSteps(event.trigger)
    && event.subjectType === delayedStepSubjectType(event.trigger)
    && Boolean(event.subjectKeyHash);
}

/**
 * The run's subject reference, read now and bound to the vendor, or null when
 * the event has none (any more):
 * - a registration (`form_registered`, `form_no_show`) through its form;
 * - a booking (the consultation triggers) by vendorId;
 * - an order (`payment_paid`, Q-09) by vendorId, and only while it still counts
 *   as a purchase (not a test order, not fully refunded or cancelled), so the
 *   job's back-fill of an owed run (startPendingAutomationRuns) never starts
 *   one for an order refunded meanwhile.
 *
 * `stepsUnchangedSince` (payment_paid only, Q-09 re-review MINOR-A): when the
 * payment was recorded (the order's first `payment.paid` event; `paidAt` if
 * none). The caller creates no run when any active step of the rule was added
 * or edited after it, so a step added after the payment never applies to it.
 * Read here, from the order, so the live path, the #613 catch-up and the
 * e-mail job's back-fill of an owed run all apply the same cut-off.
 */
async function delayedStepSubject(
  db: AutomationDb,
  input: Pick<DelayedStepStartInput, "vendorId" | "trigger" | "subjectId">,
): Promise<{ reference: { formSubmissionId: string } | { consultationBookingId: string } | { commerceOrderId: string }; stepsUnchangedSince?: Date } | null> {
  if (automationTriggerSubjectIsRegistration(input.trigger)) {
    // FormSubmission has no vendorId: the registration is bound through its form.
    const row = await db.formSubmission.findFirst({ where: { id: input.subjectId, form: { vendorId: input.vendorId } }, select: { id: true } });
    return row ? { reference: { formSubmissionId: row.id } } : null;
  }
  if (input.trigger === "payment_paid") {
    const order = await db.commerceOrder.findFirst({
      where: paymentPaidRunOrderWhere({ vendorId: input.vendorId, orderId: input.subjectId }),
      select: {
        ...PAYMENT_PAID_RUN_ORDER_SELECT,
        paidAt: true,
        events: {
          where: { vendorId: input.vendorId, eventType: "payment.paid" },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: 1,
          select: { createdAt: true },
        },
      },
    });
    if (!order || !paymentPaidRunOrderCounts(order)) return null;
    const recordedAt = order.events[0]?.createdAt ?? order.paidAt;
    // A paid order always has its payment time; without one there is no cut-off to apply safely.
    if (!recordedAt) return null;
    return { reference: { commerceOrderId: order.id }, stepsUnchangedSince: recordedAt };
  }
  const row = await db.consultationBooking.findFirst({ where: { id: input.subjectId, vendorId: input.vendorId }, select: { id: true } });
  return row ? { reference: { consultationBookingId: row.id } } : null;
}

function delayedStepStartInput(ruleId: string, event: AutomationEvent, logId: string, anchorAt: Date | undefined): DelayedStepStartInput {
  return {
    vendorId: event.vendorId,
    ruleId,
    logId,
    anchorAt,
    trigger: event.trigger,
    subjectType: event.subjectType,
    subjectId: event.subjectId,
    subjectKeyHash: event.subjectKeyHash,
  };
}

/** Active steps added or edited after `since` (Q-09 MINOR-A; a step's updatedAt is set on create too). */
function stepsChangedSinceWhere(vendorId: string, since: Date): Prisma.AutomationRuleStepWhereInput {
  return { vendorId, isActive: true, OR: [{ createdAt: { gt: since } }, { updatedAt: { gt: since } }] };
}

/** Clears the run a log owes (only when it still owes one, so a settled log is not written again). */
function clearPendingRun(db: Pick<AutomationDb, "automationExecutionLog">, input: Pick<DelayedStepStartInput, "vendorId" | "logId">) {
  return db.automationExecutionLog.updateMany({
    where: { id: input.logId, vendorId: input.vendorId, delayedStepsPendingSubjectId: { not: null } },
    data: { delayedStepsPendingSubjectId: null },
  });
}

/**
 * F-4 (docs/product/delayed-steps-design.md §8): one DelayedStepRun per rule
 * and triggering event, anchored at the event's first execution, due when the
 * rule's first active step is. Only for a trigger merchants may use today and
 * whose subject the worker can read again later (DELAYED_STEP_AUTOMATION_
 * TRIGGERS): the registration of
 * `form_registered` and `form_no_show`, the booking of the two consultation
 * triggers, the paid order of `payment_paid` (Q-09; the live webhook path and
 * the webhook-retry catch-up both reach this through
 * dispatchPaymentPaidAutomationForOrder → dispatchAutomationEvent). The run
 * stores references only (rule, execution log, subject, customer key), never
 * the event's e-mail address.
 *
 * Best effort and idempotent: the unique (vendorId, automationRuleId,
 * sourceExecutionLogId) makes a replay a no-op, and any error is reported and
 * swallowed, so the immediate actions already done and the registration or
 * booking request are never affected.
 *
 * Q-13: the execution log carries the run it still owes
 * (`delayedStepsPendingSubjectId`, written with the log's completion). Every
 * settled outcome clears it: the run was created (or already existed), or
 * none is needed (no grant, suspended vendor, subject gone, rule switched
 * off, no active step). A lock wait given up or another error leaves it, and
 * the e-mail job creates the run later with the same anchor
 * (startPendingAutomationRuns in automation-delayed-steps.ts, which calls
 * this function too).
 */
export async function startDelayedSteps(db: AutomationDb, input: DelayedStepStartInput): Promise<DelayedStepStartOutcome> {
  try {
    if (!eventCanStartDelayedSteps(input)) {
      await clearPendingRun(db, input);
      return "not_needed";
    }
    // Closed beta (M3): only a vendor holding the grant, and not suspended.
    const vendor = await db.vendor.findUnique({ where: { id: input.vendorId }, select: { betaFeatureGrants: true, suspendedAt: true } });
    const subject = !vendor || vendor.suspendedAt || !isFeatureEnabled(vendor, AUTOMATION_DELAYED_STEPS_FEATURE)
      ? null
      : await delayedStepSubject(db, input);
    if (!subject) {
      await clearPendingRun(db, input);
      return "not_needed";
    }
    const anchorAt = input.anchorAt ?? new Date();
    const subjectKeyHash = input.subjectKeyHash as string;
    // m1: the first due time comes from the steps as they are now, read after
    // the rule row FOR SHARE. A merchant saving steps holds that row FOR UPDATE
    // (automation-delayed-steps.ts), and switching the rule off does too, so
    // this run either waits for the save and uses its steps, or the save
    // re-times this run after it. A rule switched off meanwhile gets no run.
    // The log's pending mark is cleared in the same transaction, so it goes
    // away exactly when the outcome is settled.
    return await db.$transaction(async (tx) => {
      // The registration or booking request waits at most this long for a
      // merchant save; a timeout is reported below as deferred and the event
      // goes on.
      await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "AutomationRule"
        WHERE "id" = ${input.ruleId} AND "vendorId" = ${input.vendorId} AND "isActive"
        FOR SHARE
      `;
      // Q-09 MINOR-A: a payment_paid run never applies a step added or
      // edited after the payment (subject.stepsUnchangedSince). Read after
      // the rule row FOR SHARE, so a merchant save is either seen or waited for.
      const stepsChanged = locked.length > 0 && subject.stepsUnchangedSince
        ? await tx.automationRuleStep.findFirst({ where: { ruleId: input.ruleId, ...stepsChangedSinceWhere(input.vendorId, subject.stepsUnchangedSince) }, select: { id: true } })
        : null;
      const first = locked.length === 0 || stepsChanged ? null : await tx.automationRuleStep.findFirst({
        where: { vendorId: input.vendorId, ruleId: input.ruleId, isActive: true },
        orderBy: { delayMinutes: "asc" },
        select: { delayMinutes: true },
      });
      let created = 0;
      if (first) {
        ({ count: created } = await tx.delayedStepRun.createMany({
          data: [{
            vendorId: input.vendorId,
            automationRuleId: input.ruleId,
            sourceExecutionLogId: input.logId,
            ...subject.reference,
            subjectKeyHash,
            anchorAt,
            cursorDelayMinutes: -1,
            status: "active",
            nextRunAt: new Date(anchorAt.getTime() + first.delayMinutes * 60_000),
          }],
          skipDuplicates: true,
        }));
      }
      await clearPendingRun(tx, input);
      return !first ? "not_needed" : created > 0 ? "started" : "already_started";
    });
  } catch (error) {
    // A rule deleted in between (its log cascades with it), or the subject
    // deleted after it was read, is simply over. The transaction rolled back,
    // so the log's mark (if the log is still there) is cleared on its own;
    // that write failing only leaves the mark for the job to settle.
    if (isForeignKeyViolation(error)) {
      await clearPendingRun(db, input).catch(() => undefined);
      return "not_needed";
    }
    // Q-13: a merchant save held the rule row past the lock timeout. The log
    // still owes the run and the job creates it; a warning keeps it visible.
    const deferred = isLockWaitGivenUp(error);
    try {
      captureOperationalError(
        error,
        { source: "automation_delayed_steps", operation: deferred ? "start_run_deferred" : "start_run" },
        deferred ? { level: "warning" } : undefined,
      );
    } catch {
      // Monitoring must never change the event's outcome.
    }
    return deferred ? "deferred" : "failed";
  }
}

export type AutomationStepOutcome = {
  /**
   * `snapshot_invalid`: a resumed step's recorded action list does not parse;
   * nothing ran; the worker retries it once, then stops the run (Q-12).
   */
  status: "completed" | "skipped" | "already_done" | "invalid_step" | "rule_deleted" | "rule_inactive" | "failed" | "snapshot_invalid";
  /** E-mails this execution queued (AUTOMATION_STEP_EMAIL_TRIGGER), for the worker's send quota. */
  emailsQueued: number;
};

/** Deterministic id of one delayed step's execution log: a reclaimed step reuses it, so every action id derived from it repeats. */
export function automationStepExecutionLogId(vendorId: string, runId: string, stepId: string) {
  return `aes_${createHash("sha256").update(`automation-step:v1:${vendorId}:${runId}:${stepId}`).digest("hex").slice(0, 28)}`;
}

function automationStepIdempotencyKey(input: { vendorId: string; ruleId: string; runId: string; stepId: string }) {
  return createHash("sha256").update(`automation-step:v1:${input.vendorId}:${input.ruleId}:${input.runId}:${input.stepId}`).digest("hex");
}

/**
 * Executes one due delayed step for the worker (src/lib/automation-delayed-
 * steps.ts), which holds the run's lease and rebuilt `event` from the run's
 * stored references (recipient read again, never from the original event).
 *
 * One AutomationExecutionLog per run and step: its id and idempotency key are
 * both derived from (vendor, run, step), so a lease that expired and was
 * claimed again finds the same log. A completed or skipped log means the step
 * is done (`already_done`, nothing runs again); a running or failed one is
 * resumed, and every action id, LINE key and voucher bearer derived from the
 * log id repeats, so nothing is sent or issued twice. The step's condition is
 * evaluated against `event` now. E-mails are queued with
 * AUTOMATION_STEP_EMAIL_TRIGGER and are not dispatched here: the job sends
 * them on the sequence quota.
 */
export async function executeAutomationStep(
  db: AutomationDb,
  input: { ruleId: string; runId: string; stepId: string; condition: unknown; actions: unknown; event: AutomationEvent },
): Promise<AutomationStepOutcome> {
  const { event } = input;
  // MINOR-3: the rule and the run are read again, FOR SHARE, right before
  // anything runs. Switching the rule off holds its row FOR UPDATE while it
  // stops the runs, so a switch-off that committed after the worker read the
  // rule is seen here and nothing runs. (One committed later still can; the
  // send-time check stops its e-mails.)
  const current = await db.$transaction(async (tx) => {
    const rule = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "AutomationRule"
      WHERE "id" = ${input.ruleId} AND "vendorId" = ${event.vendorId} AND "isActive"
      FOR SHARE
    `;
    if (rule.length === 0) return false;
    const run = await tx.delayedStepRun.findFirst({
      where: { id: input.runId, vendorId: event.vendorId, automationRuleId: input.ruleId, status: "active" },
      select: { id: true },
    });
    return Boolean(run);
  });
  if (!current) return { status: "rule_inactive", emailsQueued: 0 };

  const logId = automationStepExecutionLogId(event.vendorId, input.runId, input.stepId);
  const plan = await planStepExecution(db, { vendorId: event.vendorId, ruleId: input.ruleId, logId, condition: input.condition, actions: input.actions });
  if (plan.kind === "done") return { status: "already_done", emailsQueued: 0 };
  if (plan.kind === "invalid_step") return { status: "invalid_step", emailsQueued: 0 };
  if (plan.kind === "invalid_snapshot") {
    // Fail closed: never fall back to the current actions (their indexes
    // could point at other outputs). The same build never parses it on a
    // retry (Q-12), so the worker retries once (another build may run by
    // then, review MINOR-1) and then stops the run instead of spending its
    // remaining attempts on it.
    const recorded = await finishExecution(db, logId, { status: "failed", errorCode: "snapshot_invalid", completedAt: new Date() });
    return { status: recorded ? "snapshot_invalid" : "rule_deleted", emailsQueued: 0 };
  }
  const rule = plan.rule;
  if (plan.kind === "start") {
    const idempotencyKey = automationStepIdempotencyKey({ vendorId: event.vendorId, ruleId: input.ruleId, runId: input.runId, stepId: input.stepId });
    try {
      await db.automationExecutionLog.create({
        data: {
          id: logId,
          vendorId: event.vendorId,
          ruleId: input.ruleId,
          idempotencyKey,
          eventId: automationStepEventId(input.runId, input.stepId),
          trigger: event.trigger,
          subjectType: event.subjectType,
          subjectKeyHash: event.subjectKeyHash,
          status: "running",
          // m2: the actions this execution runs, kept for a resume.
          actionResults: stepActionResults(rule.actions, []),
        },
        select: { id: true },
      });
    } catch (error) {
      if (isForeignKeyViolation(error)) return { status: "rule_deleted", emailsQueued: 0 };
      // The worker holds the run's lease, so no other execution of this step
      // is expected; a conflict fails this attempt and the retry resumes.
      throw error;
    }
  } else {
    const resumed = await db.automationExecutionLog.updateMany({
      where: { id: logId, vendorId: event.vendorId, status: { in: ["running", "failed"] } },
      data: { status: "running", startedAt: new Date(), completedAt: null, errorCode: null },
    });
    if (resumed.count !== 1) return { status: "already_done", emailsQueued: 0 };
  }

  if (!automationConditionMatches(rule.condition, event)) {
    const recorded = await finishExecution(db, logId, { status: "skipped", conditionMatched: false, completedAt: new Date() });
    return { status: recorded ? "skipped" : "rule_deleted", emailsQueued: 0 };
  }

  const actionResults: unknown[] = [];
  const queuedEmailIds: string[] = [];
  const context: ActionContext = { emailTrigger: AUTOMATION_STEP_EMAIL_TRIGGER, emailIdempotencyKey: automationStepEmailIdempotencyKey };
  try {
    await runRuleActions(db, rule, event, logId, queuedEmailIds, actionResults, context);
  } catch {
    const recorded = await finishExecution(db, logId, {
      status: "failed",
      conditionMatched: true,
      actionResults: stepActionResults(rule.actions, actionResults),
      errorCode: "action_failed",
      completedAt: new Date(),
    });
    return { status: recorded ? "failed" : "rule_deleted", emailsQueued: queuedEmailIds.length };
  }
  const reportedFailure = reportedActionFailure(actionResults);
  const recorded = await finishExecution(db, logId, {
    status: reportedFailure ? "failed" : "completed",
    conditionMatched: true,
    actionResults: stepActionResults(rule.actions, actionResults),
    ...(reportedFailure ? { errorCode: reportedFailure.reason } : {}),
    completedAt: new Date(),
  });
  return { status: !recorded ? "rule_deleted" : reportedFailure ? "failed" : "completed", emailsQueued: queuedEmailIds.length };
}

type StepPlan =
  | { kind: "done" }
  | { kind: "invalid_step" }
  | { kind: "invalid_snapshot" }
  | { kind: "start" | "resume"; rule: ParsedRule };

/**
 * What one step's execution runs: its current actions the first time; the
 * actions its execution log recorded when it is resumed (m2), never the
 * current ones; nothing once the log is completed or skipped.
 */
async function planStepExecution(
  db: Pick<AutomationDb, "automationExecutionLog">,
  input: { vendorId: string; ruleId: string; logId: string; condition: unknown; actions: unknown },
): Promise<StepPlan> {
  const existing = await db.automationExecutionLog.findFirst({
    where: { id: input.logId, vendorId: input.vendorId },
    select: { status: true, actionResults: true },
  });
  if (existing?.status === "completed" || existing?.status === "skipped") return { kind: "done" };
  if (existing) {
    const snapshot = parseAutomationRule({ id: input.ruleId, condition: input.condition, actions: stepActionSnapshot(existing.actionResults) });
    return snapshot ? { kind: "resume", rule: snapshot } : { kind: "invalid_snapshot" };
  }
  const rule = parseAutomationRule({ id: input.ruleId, condition: input.condition, actions: input.actions });
  return rule ? { kind: "start", rule } : { kind: "invalid_step" };
}

/**
 * E-mails the step's execution would queue (review MINOR-2): the snapshot's
 * when it resumes, 0 when it is done or cannot run. The worker compares this
 * with the round's e-mail room before running the step.
 */
export async function plannedAutomationStepEmailCount(
  db: Pick<AutomationDb, "automationExecutionLog">,
  input: { vendorId: string; ruleId: string; runId: string; stepId: string; condition: unknown; actions: unknown },
) {
  const plan = await planStepExecution(db, { ...input, logId: automationStepExecutionLogId(input.vendorId, input.runId, input.stepId) });
  return plan.kind === "start" || plan.kind === "resume"
    ? plan.rule.actions.filter((action) => action.type === "send_email_notification").length
    : 0;
}

/**
 * `actionResults` of a delayed step's execution log: the actions it runs
 * (its snapshot, m2) and their results. Immediate executions keep the plain
 * results array.
 */
function stepActionResults(actions: AutomationAction[], results: unknown[]): Prisma.InputJsonObject {
  return { actions: actions as Prisma.InputJsonArray, results: results as Prisma.InputJsonArray };
}

function stepActionSnapshot(actionResults: unknown) {
  return actionResults && typeof actionResults === "object" && !Array.isArray(actionResults)
    ? (actionResults as { actions?: unknown }).actions
    : undefined;
}

/** Whether an execution log belongs to a delayed step (shown as such in the back office). */
export function isAutomationStepExecution(log: { eventId: string }) {
  return parseAutomationStepEventId(log.eventId) !== null;
}

export { automationStepEventId };
