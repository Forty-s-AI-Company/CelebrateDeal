import type { Prisma } from "@prisma/client";
import { AUTOMATION_EMAIL_TRIGGER, DELAYED_STEP_EMAIL_TRIGGERS } from "@/lib/automation-email-trigger";
import { EMAIL_DELIVERY_LEASE_MS, EMAIL_DELIVERY_SENT_STATUSES } from "@/lib/email-delivery-status";
import { utcMonthKey } from "@/lib/settlement-month-scope";

/**
 * WO-B10: e-mail throughput per job round and the per-vendor daily limit.
 * A22-02: the per-vendor monthly limit of the vendor's plan (at the end).
 *
 * Every setting of WO-B10 is a deployment environment variable with a platform default.
 * An invalid value fails preflight (`getEnvCheckReport`) and falls back to the
 * default at run time, so a typo never stops mail or silently enforces a limit.
 * Client-safe: no server imports (the delivery log component reads the codes).
 */

/** Time-bound e-mails one job round may dispatch (`processDueEmailDeliveries`). */
export const EMAIL_DELIVERY_BATCH_LIMIT_ENV = "EMAIL_DELIVERY_BATCH_LIMIT";
/** The limit before WO-B10: 20 per round, every 5 minutes. */
export const EMAIL_DELIVERY_BATCH_LIMIT_DEFAULT = 20;
/** The round's time budget, not this number, is what bounds a round; this only stops an absurd value. */
export const EMAIL_DELIVERY_BATCH_LIMIT_MAX = 500;

/** Longest single provider call (src/lib/email.ts aborts after 10 s). */
export const EMAIL_PROVIDER_CALL_MAX_MS = 10_000;
/**
 * Kept for the passes between the time-bound dispatch and the sequence work
 * (review M2): learner notifications stop at their own 20 s deadline
 * (LEARNER_NOTIFICATION_JOB_LIMITS.deadlineMs); LINE materializing and
 * dispatch, future reminder repair and the retry-draft purge get the other 5 s.
 */
export const EMAIL_DELIVERY_FOLLOWING_PASSES_RESERVE_MS = 25_000;
/**
 * Wall-clock budget of the time-bound dispatch pass, counted from the start of
 * the job round: no new send starts after it. Chosen so that
 * budget + one provider call + the reserve above equals the sequence work's
 * start cutoff (EMAIL_SEQUENCE_START_CUTOFF_MS, 60 s; a test checks the sum):
 * a larger EMAIL_DELIVERY_BATCH_LIMIT never pushes the round's sequence and
 * delayed-step work out, and the round stays far inside maxDuration (300 s).
 */
export const EMAIL_DELIVERY_DISPATCH_ROUTE_BUDGET_MS = 25_000;
/**
 * Time-bound mail always gets at least this long, even when earlier passes of
 * the round ran late (they all end by about 55 s): reminders and confirmations
 * come before the deferrable sequence work.
 */
export const EMAIL_DELIVERY_DISPATCH_MIN_WINDOW_MS = 10_000;

/** Per-vendor daily e-mail limit (a Taiwan calendar day). */
export const EMAIL_DAILY_LIMIT_PER_VENDOR_ENV = "EMAIL_DAILY_LIMIT_PER_VENDOR";
/**
 * Placeholder until the owner sets the number (D-3). With enforcement off
 * (the default) it is not shown to merchants.
 */
export const EMAIL_DAILY_LIMIT_PER_VENDOR_DEFAULT = 1_000;
export const EMAIL_DAILY_LIMIT_PER_VENDOR_MAX = 1_000_000;
/** `true` applies the limit; unset, blank or `false` only counts usage. */
export const EMAIL_DAILY_LIMIT_ENFORCED_ENV = "EMAIL_DAILY_LIMIT_ENFORCED";
/**
 * Marketing mail stops at this share of the limit, so the rest of the day's
 * limit stays for reminders that cannot wait (and a resumed backlog cannot
 * take a whole new day from them).
 */
export const EMAIL_DAILY_LIMIT_MARKETING_SHARE = 0.8;

/**
 * `EmailDelivery.lastErrorCode` marker of a delivery the limit moved to a later
 * time. Not a failure. A delivery that had already failed keeps its reason
 * after a colon (`daily_limit_deferred:network`); the claim clears both.
 */
export const EMAIL_DAILY_LIMIT_DEFERRED_CODE = "daily_limit_deferred";
/** Final `lastErrorCode` (status `suppressed`) of a reminder not sent because the limit was reached. */
export const EMAIL_DAILY_LIMIT_SKIPPED_CODE = "daily_limit_skipped";

/**
 * A7-02 (SEC-09): registration verification e-mails one mailbox may be sent
 * across every vendor and form, in a rolling hour and a rolling 24 hours.
 * Anyone can type any address into a public form, so without a cap the
 * platform could be used to flood someone's inbox. A real person registers
 * for a handful of events at a time, and a repeated submission of the same
 * registration never sends a second e-mail, so 5 and 20 leave ample room.
 */
export const REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT = 5;
export const REGISTRATION_VERIFICATION_RECIPIENT_DAILY_LIMIT = 20;
/**
 * Final `lastErrorCode` (status `suppressed`) of a verification e-mail the cap
 * held back. The registration itself succeeds; submitting it again once the
 * mailbox is under the cap sends this same e-mail.
 */
export const REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE = "recipient_verification_limit";
/**
 * A7-02 recheck R-1: a vendor's hand resends ("補寄一次") of verification
 * e-mails the cap held back. Each bypasses the per-mailbox cap, so they have
 * their own: one per mailbox per vendor in any 24 hours, and this many per
 * vendor in any 24 hours.
 */
export const RECIPIENT_LIMIT_RELEASES_PER_MAILBOX_PER_VENDOR_DAILY = 1;
export const RECIPIENT_LIMIT_RELEASES_PER_VENDOR_DAILY = 20;
/** dispatchEmailDelivery results (also allowed job response statuses). */
export const EMAIL_DAILY_LIMIT_DEFERRED_STATUS = "deferred_daily_limit" as const;
export const EMAIL_DAILY_LIMIT_SKIPPED_STATUS = "skipped_daily_limit" as const;

export function isDailyLimitDeferredCode(code: string | null | undefined): code is string {
  return code === EMAIL_DAILY_LIMIT_DEFERRED_CODE || (typeof code === "string" && code.startsWith(`${EMAIL_DAILY_LIMIT_DEFERRED_CODE}:`));
}

/** The marker for a delivery being deferred, keeping the reason it had already failed with. */
export function dailyLimitDeferredCode(previous: string | null | undefined) {
  if (isDailyLimitDeferredCode(previous)) return previous;
  return previous ? `${EMAIL_DAILY_LIMIT_DEFERRED_CODE}:${previous}` : EMAIL_DAILY_LIMIT_DEFERRED_CODE;
}

/** The failure reason a deferred delivery had before it was deferred, if any. */
export function failureBeforeDailyLimitDeferral(code: string | null | undefined) {
  return isDailyLimitDeferredCode(code) && code.length > EMAIL_DAILY_LIMIT_DEFERRED_CODE.length + 1
    ? code.slice(EMAIL_DAILY_LIMIT_DEFERRED_CODE.length + 1)
    : null;
}

/**
 * Review R-m1: a sequence or delayed automation e-mail the limit held is
 * judged "older than 6 hours" from its release, not its creation. The claim
 * clears the deferral marker, so from the claim on the release time travels in
 * `lastErrorCode` as `daily_limit_released:<epoch ms>[:<failure code>]` until
 * the e-mail is sent or ends: a retry after a transient failure, a recovered
 * stale lease and a manual requeue keep measuring from the release.
 */
export const EMAIL_DAILY_LIMIT_RELEASED_CODE = "daily_limit_released";

const RELEASED_PATTERN = /^daily_limit_released:(\d{1,15})(?::(.+))?$/u;

export function dailyLimitReleasedCode(releasedAt: Date, failureCode?: string | null) {
  return `${EMAIL_DAILY_LIMIT_RELEASED_CODE}:${releasedAt.getTime()}${failureCode ? `:${failureCode}` : ""}`;
}

export function parseDailyLimitReleasedCode(code: string | null | undefined): { releasedAt: Date; failureCode: string | null } | null {
  const match = RELEASED_PATTERN.exec(code ?? "");
  if (!match) return null;
  return { releasedAt: new Date(Number(match[1])), failureCode: match[2] ?? null };
}

/** When a delivery the limit held was (or will be) released; null for one it never held. */
export function dailyLimitReleaseTime(code: string | null | undefined, nextAttemptAt: Date | null | undefined) {
  if (isDailyLimitDeferredCode(code)) return nextAttemptAt ?? null;
  return parseDailyLimitReleasedCode(code)?.releasedAt ?? null;
}

/** The plain failure code behind the limit markers (for the log's reason and the retry rules). */
export function underlyingDeliveryErrorCode(code: string | null | undefined): string | null {
  if (!code) return null;
  if (isDailyLimitDeferredCode(code)) return underlyingDeliveryErrorCode(failureBeforeDailyLimitDeferral(code));
  const monthly = parseMonthlyLimitCode(code);
  if (monthly) return monthly.failureCode;
  const released = parseDailyLimitReleasedCode(code);
  if (released) return released.failureCode;
  return code;
}

/**
 * Review M1: what the limit does to each kind of mail.
 * - `transactional`: counted, never held. Sign-in and verification links,
 *   registration confirmations, fixed-session notices, order receipts,
 *   vouchers, and immediate automation e-mails (consultation confirmations
 *   and other event replies). Unknown triggers are treated the same way.
 * - `expiring`: reminders that are useless tomorrow. Over the limit they end
 *   at once as `suppressed` with EMAIL_DAILY_LIMIT_SKIPPED_CODE.
 * - `marketing`: sequence, delayed automation and post-live follow-up mail.
 *   Held first (at EMAIL_DAILY_LIMIT_MARKETING_SHARE of the limit) and
 *   deferred to the next Taiwan day.
 */
export type DailyLimitClass = "transactional" | "expiring" | "marketing";

export const EMAIL_DAILY_LIMIT_EXPIRING_TRIGGERS: readonly string[] = ["live_reminder", "before_live", "during_live"];
export const EMAIL_DAILY_LIMIT_MARKETING_TRIGGERS: readonly string[] = [...DELAYED_STEP_EMAIL_TRIGGERS, "post_live_followup"];
/** Listed for the tests and the documentation; any other trigger is transactional too. */
export const EMAIL_DAILY_LIMIT_TRANSACTIONAL_TRIGGERS: readonly string[] = [
  "form_submission_verification",
  "student_portal_magic_link",
  "registration_confirmed",
  "fixed_session_cancelled",
  "fixed_session_already_registered",
  "order_paid",
  "manual_customer_voucher",
  AUTOMATION_EMAIL_TRIGGER,
];
const EXPIRING = new Set(EMAIL_DAILY_LIMIT_EXPIRING_TRIGGERS);
const MARKETING = new Set(EMAIL_DAILY_LIMIT_MARKETING_TRIGGERS);

export function dailyLimitClass(trigger: string): DailyLimitClass {
  if (EXPIRING.has(trigger)) return "expiring";
  if (MARKETING.has(trigger)) return "marketing";
  return "transactional";
}

/** Usage at which a class is held: marketing first, then expiring reminders; transactional never. */
export function dailyLimitThreshold(kind: DailyLimitClass, limit: number) {
  if (kind === "transactional") return Number.POSITIVE_INFINITY;
  if (kind === "marketing") return Math.max(1, Math.floor(limit * EMAIL_DAILY_LIMIT_MARKETING_SHARE));
  return limit;
}

/** Advisory-lock namespace: one vendor's limit check and claim run one at a time. */
export const EMAIL_DAILY_LIMIT_LOCK_NAMESPACE = "email-daily-limit:";
/** Rows of one vendor's due marketing backlog deferred together with the row that hit the limit. */
export const EMAIL_DAILY_LIMIT_BACKLOG_BATCH = 500;

function parsePositiveInteger(value: string | undefined | null, fallback: number, max: number) {
  const normalized = value?.trim() ?? "";
  if (normalized === "") return { valid: true, value: fallback };
  if (!/^\d+$/u.test(normalized)) return { valid: false, value: fallback };
  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) return { valid: false, value: fallback };
  return { valid: true, value: parsed };
}

export function parseEmailDeliveryBatchLimit(value: string | undefined | null) {
  return parsePositiveInteger(value, EMAIL_DELIVERY_BATCH_LIMIT_DEFAULT, EMAIL_DELIVERY_BATCH_LIMIT_MAX);
}

export function parseEmailDailyLimitPerVendor(value: string | undefined | null) {
  return parsePositiveInteger(value, EMAIL_DAILY_LIMIT_PER_VENDOR_DEFAULT, EMAIL_DAILY_LIMIT_PER_VENDOR_MAX);
}

export function parseEmailDailyLimitEnforced(value: string | undefined | null): { valid: boolean; enforced: boolean } {
  const normalized = value?.trim().toLowerCase() ?? "";
  if (normalized === "true") return { valid: true, enforced: true };
  if (normalized === "" || normalized === "false") return { valid: true, enforced: false };
  return { valid: false, enforced: false };
}

export function emailDeliveryBatchLimit(env: NodeJS.ProcessEnv = process.env) {
  return parseEmailDeliveryBatchLimit(env[EMAIL_DELIVERY_BATCH_LIMIT_ENV]).value;
}

export type EmailDailyLimitPolicy = { limit: number; enforced: boolean };

export function emailDailyLimitPolicy(env: NodeJS.ProcessEnv = process.env): EmailDailyLimitPolicy {
  return {
    limit: parseEmailDailyLimitPerVendor(env[EMAIL_DAILY_LIMIT_PER_VENDOR_ENV]).value,
    enforced: parseEmailDailyLimitEnforced(env[EMAIL_DAILY_LIMIT_ENFORCED_ENV]).enforced,
  };
}

/**
 * When the time-bound dispatch pass of a round starts its last send
 * (epoch ms): EMAIL_DELIVERY_DISPATCH_ROUTE_BUDGET_MS after the round
 * started, but never less than EMAIL_DELIVERY_DISPATCH_MIN_WINDOW_MS from now.
 */
export function emailDeliveryDispatchDeadline(roundStartedAt: number, now = Date.now()) {
  return Math.max(roundStartedAt + EMAIL_DELIVERY_DISPATCH_ROUTE_BUDGET_MS, now + EMAIL_DELIVERY_DISPATCH_MIN_WINDOW_MS);
}

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1_000;
const DAY_MS = 24 * 60 * 60 * 1_000;

/** The Taiwan calendar day (UTC+8, no daylight saving) containing `now`: [start, end). */
export function taipeiDayWindow(now: Date) {
  const start = Math.floor((now.getTime() + TAIPEI_OFFSET_MS) / DAY_MS) * DAY_MS - TAIPEI_OFFSET_MS;
  return { start: new Date(start), end: new Date(start + DAY_MS) };
}

/**
 * E-mails that count against a vendor's limit today: sent today (Taiwan day)
 * plus those being sent right now. Always bound to one vendor.
 */
export function dailyUsageWhere(vendorId: string, now: Date): Prisma.EmailDeliveryWhereInput {
  const day = taipeiDayWindow(now);
  return {
    vendorId,
    OR: [
      // WO-D4: rows the provider webhook later moved on (delivered, bounced, ...) still count.
      { status: { in: [...EMAIL_DELIVERY_SENT_STATUSES] }, sentAt: { gte: day.start, lt: day.end } },
      { status: "sending" },
    ],
  };
}

/** Deliveries of one vendor waiting because of the limit. */
export function dailyLimitDeferredWhere(vendorId: string): Prisma.EmailDeliveryWhereInput {
  return {
    vendorId,
    status: { in: ["queued", "failed"] },
    lastErrorCode: { startsWith: EMAIL_DAILY_LIMIT_DEFERRED_CODE },
  };
}

/** Reminders of one vendor the limit stopped today (status and code are final; updatedAt is when). */
export function dailyLimitSkippedTodayWhere(vendorId: string, now: Date): Prisma.EmailDeliveryWhereInput {
  const day = taipeiDayWindow(now);
  return {
    vendorId,
    status: "suppressed",
    lastErrorCode: EMAIL_DAILY_LIMIT_SKIPPED_CODE,
    updatedAt: { gte: day.start, lt: day.end },
  };
}

export type EmailDailyUsage = {
  usedToday: number;
  /** Null while the limit is not enforced: the placeholder number is not shown (review m5). */
  limit: number | null;
  enforced: boolean;
  deferred: number;
  skippedToday: number;
};

type DailyUsageDatabase = { emailDelivery: Pick<Prisma.TransactionClient["emailDelivery"], "count"> };

/** The merchant's own usage for the delivery log page. */
export async function loadEmailDailyUsage(
  database: DailyUsageDatabase,
  vendorId: string,
  now = new Date(),
  policy: EmailDailyLimitPolicy = emailDailyLimitPolicy(),
): Promise<EmailDailyUsage> {
  const [usedToday, deferred, skippedToday] = await Promise.all([
    database.emailDelivery.count({ where: dailyUsageWhere(vendorId, now) }),
    database.emailDelivery.count({ where: dailyLimitDeferredWhere(vendorId) }),
    database.emailDelivery.count({ where: dailyLimitSkippedTodayWhere(vendorId, now) }),
  ]);
  return { usedToday, limit: policy.enforced ? policy.limit : null, enforced: policy.enforced, deferred, skippedToday };
}

/**
 * A22-02 (owner decision 2026-12-29): e-mails a vendor's plan includes each
 * UTC month (`BillingPlan.includedEmails`, 0 = no limit), the same months as
 * usage and settlement. Every e-mail counts; only `marketing` mail (see
 * dailyLimitClass) is held once the month's usage reaches the limit. It is
 * checked again every UTC day, which is also when a new month starts, and ends
 * as `suppressed` once it has been held for more than EMAIL_MONTHLY_LIMIT_HOLD_MAX_MS.
 *
 * `EmailDelivery.lastErrorCode` markers:
 * - `monthly_limit_deferred:<held since, epoch ms>[:<failure code>]` while held;
 * - `monthly_limit_resumed:<held since, epoch ms>[:<failure code>]` once there
 *   is room again but the e-mail still waits its turn (review MINOR-1): no
 *   longer held, and released when it is claimed;
 * - `monthly_limit_released:<released, epoch ms>:<held since, epoch ms>[:<failure code>]`
 *   from the claim after the hold until the e-mail is sent or ends, so a retry
 *   keeps both times.
 * A held e-mail the daily limit then defers becomes `daily_limit_deferred:<marker>`.
 */
export const EMAIL_MONTHLY_LIMIT_DEFERRED_CODE = "monthly_limit_deferred";
export const EMAIL_MONTHLY_LIMIT_RESUMED_CODE = "monthly_limit_resumed";
export const EMAIL_MONTHLY_LIMIT_RELEASED_CODE = "monthly_limit_released";
/** Final `lastErrorCode` (status `suppressed`) of marketing mail held for too long. */
export const EMAIL_MONTHLY_LIMIT_EXPIRED_CODE = "monthly_limit_expired";
/** dispatchEmailDelivery results (also allowed job response statuses). */
export const EMAIL_MONTHLY_LIMIT_DEFERRED_STATUS = "deferred_monthly_limit" as const;
export const EMAIL_MONTHLY_LIMIT_EXPIRED_STATUS = "expired_monthly_limit" as const;
export const EMAIL_MONTHLY_LIMIT_HOLD_MAX_MS = 7 * DAY_MS;
/**
 * Due marketing rows of one vendor held (or ended) together. Larger than the
 * daily limit's batch: a hold can last for days, and every day the whole
 * backlog comes due once and must leave the round's queue at once.
 */
export const EMAIL_MONTHLY_LIMIT_BACKLOG_BATCH = 5_000;

const MONTHLY_PATTERN = /^monthly_limit_(?:(deferred)|(resumed)|released:(\d{1,15})):(\d{1,15})(?::(.+))?$/u;

/** A monthly marker (not one behind a daily deferral); `releasedAt` is set only once the e-mail was claimed after the hold. */
function parseMonthlyLimitCode(code: string | null | undefined) {
  const match = MONTHLY_PATTERN.exec(code ?? "");
  if (!match) return null;
  return {
    state: match[1] ? "held" as const : match[2] ? "resumed" as const : "released" as const,
    releasedAt: match[3] === undefined ? null : new Date(Number(match[3])),
    heldSince: new Date(Number(match[4])),
    failureCode: match[5] ?? null,
  };
}

/** When the monthly limit first held this delivery; null for one it never held. */
export function monthlyLimitHeldSince(code: string | null | undefined) {
  return parseMonthlyLimitCode(failureBeforeDailyLimitDeferral(code) ?? code)?.heldSince ?? null;
}

/** Held by the monthly limit and not released since (also behind a later daily deferral). */
export function isMonthlyLimitHeldCode(code: string | null | undefined) {
  return parseMonthlyLimitCode(failureBeforeDailyLimitDeferral(code) ?? code)?.state === "held";
}

/** Let go by the monthly limit but not claimed yet: it waits its turn and goes out by itself. */
export function isMonthlyLimitResumedCode(code: string | null | undefined) {
  return parseMonthlyLimitCode(code)?.state === "resumed";
}

/** The marker of held mail the limit lets go before it is claimed, keeping its first hold and last failure. */
export function monthlyLimitResumedCode(previous: string | null | undefined, heldSince: Date) {
  const failureCode = underlyingDeliveryErrorCode(previous);
  return `${EMAIL_MONTHLY_LIMIT_RESUMED_CODE}:${heldSince.getTime()}${failureCode ? `:${failureCode}` : ""}`;
}

/** Waiting for either limit right now. */
export function isLimitDeferredCode(code: string | null | undefined) {
  return isDailyLimitDeferredCode(code) || parseMonthlyLimitCode(code)?.state === "held";
}

/** `lastErrorCode` filter of the rows waiting for either limit. */
export const LIMIT_DEFERRED_CODE_WHERE = {
  OR: [
    { lastErrorCode: { startsWith: EMAIL_DAILY_LIMIT_DEFERRED_CODE } },
    { lastErrorCode: { startsWith: EMAIL_MONTHLY_LIMIT_DEFERRED_CODE } },
  ],
} satisfies Prisma.EmailDeliveryWhereInput;

/**
 * Mail a limit held back, also once the monthly limit let it go and it waits
 * its turn (review MINOR-1): it is sent after fresh mail (dueDeliveryPage), so
 * a released backlog never queues ahead of new reminders and confirmations.
 */
export const LIMIT_BACKLOG_CODE_WHERE = {
  OR: [...LIMIT_DEFERRED_CODE_WHERE.OR, { lastErrorCode: { startsWith: EMAIL_MONTHLY_LIMIT_RESUMED_CODE } }],
} satisfies Prisma.EmailDeliveryWhereInput;

/** The marker for a delivery the monthly limit holds: the first hold time and the last failure stay, other markers go. */
export function monthlyLimitDeferredCode(previous: string | null | undefined, now: Date) {
  const heldSince = monthlyLimitHeldSince(previous) ?? now;
  const failureCode = underlyingDeliveryErrorCode(previous);
  return `${EMAIL_MONTHLY_LIMIT_DEFERRED_CODE}:${heldSince.getTime()}${failureCode ? `:${failureCode}` : ""}`;
}

/** What a delivery one of the limits held carries from its release on. */
export type LimitRelease = { releasedAt: Date; heldSince: Date | null };

export function limitReleasedCode(release: LimitRelease, failureCode?: string | null) {
  if (!release.heldSince) return dailyLimitReleasedCode(release.releasedAt, failureCode);
  return `${EMAIL_MONTHLY_LIMIT_RELEASED_CODE}:${release.releasedAt.getTime()}:${release.heldSince.getTime()}${failureCode ? `:${failureCode}` : ""}`;
}

/** The release a delivery already claimed once after a hold carries, if any. */
export function parseLimitReleasedCode(code: string | null | undefined): LimitRelease | null {
  const monthly = parseMonthlyLimitCode(code);
  if (monthly) return monthly.releasedAt ? { releasedAt: monthly.releasedAt, heldSince: monthly.heldSince } : null;
  const daily = parseDailyLimitReleasedCode(code);
  return daily ? { releasedAt: daily.releasedAt, heldSince: null } : null;
}

/**
 * The release of a delivery about to be claimed at `now`. A backlog the
 * monthly limit held can take longer than 6 hours to send after it is let go,
 * so such an e-mail is released when it is claimed, not when it came due; the
 * 7 days since `heldSince` still bound how long it waits.
 */
export function limitReleaseAtClaim(code: string | null | undefined, nextAttemptAt: Date | null | undefined, now: Date): LimitRelease | null {
  const released = parseLimitReleasedCode(code);
  if (released) return released;
  const heldSince = monthlyLimitHeldSince(code);
  if (heldSince) return { releasedAt: now, heldSince };
  const releasedAt = dailyLimitReleaseTime(code, nextAttemptAt);
  return releasedAt ? { releasedAt, heldSince: null } : null;
}

/** The UTC month containing `now`: [start, end). */
export function utcMonthWindow(now: Date) {
  const start = new Date(`${utcMonthKey(now)}-01T00:00:00.000Z`);
  return { start, end: new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1)) };
}

/**
 * When mail the monthly limit holds is looked at again: the next UTC day, so
 * never later than the start of a new month. Always a whole UTC hour: a
 * delayed step the limit holds is told apart by it (isHeldByEmailLimit).
 */
export function nextMonthlyLimitCheck(now: Date) {
  return new Date((Math.floor(now.getTime() / DAY_MS) + 1) * DAY_MS);
}

type MonthlyLimitDatabase = {
  emailDelivery: Pick<Prisma.TransactionClient["emailDelivery"], "count">;
  vendorSubscription: Pick<Prisma.TransactionClient["vendorSubscription"], "findFirst">;
};

/**
 * Review MINOR-3: a plan that once ran and stopped (ended, refunded in full,
 * or not renewed) keeps limiting the vendor; only a vendor that never had a
 * plan is not limited. Plans that never started (pending_payment,
 * payment_failed, payment_superseded) do not count.
 */
const LAPSED_PLAN_STATUSES = ["ended", "payment_refunded"];
/** The same order as the plan page and the usage page. */
export const CURRENT_PLAN_ORDER = [{ startedAt: "desc" }, { createdAt: "desc" }] satisfies Prisma.VendorSubscriptionOrderByWithRelationInput[];

/**
 * The vendor's monthly limit: its newest active plan's, as the plan page
 * shows; without one, the newest plan that ran. 0 = no limit, also for a
 * vendor that never had a plan.
 */
export async function vendorMonthlyEmailLimit(database: Pick<MonthlyLimitDatabase, "vendorSubscription">, vendorId: string) {
  const select = { plan: { select: { includedEmails: true } } } as const;
  const subscription = await database.vendorSubscription.findFirst({ where: { vendorId, status: "active" }, orderBy: CURRENT_PLAN_ORDER, select })
    ?? await database.vendorSubscription.findFirst({ where: { vendorId, status: { in: LAPSED_PLAN_STATUSES } }, orderBy: CURRENT_PLAN_ORDER, select });
  return Math.max(0, subscription?.plan.includedEmails ?? 0);
}

/**
 * Review MAJOR-1: which of these vendors have used their whole month, read
 * together once per delayed-step round (vendorMonthlyEmailLimit and
 * MonthlyEmailUsageRound for many vendors at once).
 */
export async function vendorsAtMonthlyEmailLimit(
  database: {
    emailDelivery: Pick<Prisma.TransactionClient["emailDelivery"], "groupBy">;
    vendorSubscription: Pick<Prisma.TransactionClient["vendorSubscription"], "findMany">;
  },
  vendorIds: readonly string[],
  now: Date,
) {
  const full = new Set<string>();
  if (vendorIds.length === 0) return full;
  const subscriptions = await database.vendorSubscription.findMany({
    where: { vendorId: { in: [...vendorIds] }, status: { in: ["active", ...LAPSED_PLAN_STATUSES] } },
    orderBy: CURRENT_PLAN_ORDER,
    select: { vendorId: true, status: true, plan: { select: { includedEmails: true } } },
  });
  const limits = new Map<string, number>();
  for (const active of [true, false]) {
    for (const row of subscriptions) {
      if ((row.status === "active") === active && !limits.has(row.vendorId)) limits.set(row.vendorId, Math.max(0, row.plan.includedEmails));
    }
  }
  const limited = [...limits].filter(([, limit]) => limit > 0).map(([vendorId]) => vendorId);
  if (limited.length === 0) return full;
  const month = utcMonthWindow(now);
  const usage = await database.emailDelivery.groupBy({
    by: ["vendorId"],
    where: {
      vendorId: { in: limited },
      OR: [{ status: { in: [...EMAIL_DELIVERY_SENT_STATUSES] }, sentAt: { gte: month.start, lt: month.end } }, { status: "sending" }],
    },
    _count: { _all: true },
  });
  for (const row of usage) if (row._count._all >= limits.get(row.vendorId)!) full.add(row.vendorId);
  return full;
}

/**
 * One job round's memory. Each vendor's limit is read once, and the part of
 * the month that can no longer change (`sentAt` older than a send's lease) is
 * counted once; every check then only counts the last minutes and the mail
 * being sent now, so a round never adds up the month for each e-mail.
 */
export class MonthlyEmailUsageRound {
  private readonly limits = new Map<string, number>();
  private readonly settled = new Map<string, { monthStart: number; until: Date; sent: number }>();

  async limit(database: Pick<MonthlyLimitDatabase, "vendorSubscription">, vendorId: string) {
    const known = this.limits.get(vendorId);
    if (known !== undefined) return known;
    const limit = await vendorMonthlyEmailLimit(database, vendorId);
    this.limits.set(vendorId, limit);
    return limit;
  }

  /** Sent this UTC month plus being sent right now. */
  async used(database: Pick<MonthlyLimitDatabase, "emailDelivery">, vendorId: string, now: Date) {
    const month = utcMonthWindow(now);
    let settled = this.settled.get(vendorId);
    if (settled?.monthStart !== month.start.getTime()) {
      const until = new Date(Math.max(month.start.getTime(), now.getTime() - EMAIL_DELIVERY_LEASE_MS));
      const sent = await database.emailDelivery.count({
        where: { vendorId, status: { in: [...EMAIL_DELIVERY_SENT_STATUSES] }, sentAt: { gte: month.start, lt: until } },
      });
      settled = { monthStart: month.start.getTime(), until, sent };
      this.settled.set(vendorId, settled);
    }
    // One statement: an e-mail another round finishes meanwhile is counted either way.
    const recent = await database.emailDelivery.count({
      where: {
        vendorId,
        OR: [
          { status: { in: [...EMAIL_DELIVERY_SENT_STATUSES] }, sentAt: { gte: settled.until, lt: month.end } },
          { status: "sending" },
        ],
      },
    });
    return settled.sent + recent;
  }
}

export type EmailMonthlyUsage = { used: number; limit: number };

/** The merchant's own month for the usage page; `limit` 0 = no limit. */
export async function loadEmailMonthlyUsage(database: MonthlyLimitDatabase, vendorId: string, now = new Date()): Promise<EmailMonthlyUsage> {
  const round = new MonthlyEmailUsageRound();
  const [used, limit] = await Promise.all([round.used(database, vendorId, now), round.limit(database, vendorId)]);
  return { used, limit };
}
