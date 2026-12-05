import type { Prisma } from "@prisma/client";
import { DELAYED_STEP_EMAIL_TRIGGERS } from "@/lib/automation-email-trigger";

/**
 * WO-B10: e-mail throughput per job round and the per-vendor daily limit.
 *
 * Every setting is a deployment environment variable with a platform default.
 * An invalid value fails preflight (`getEnvCheckReport`) and falls back to the
 * default at run time, so a typo never stops mail or silently enforces a limit.
 */

/** Time-bound e-mails one job round may dispatch (`processDueEmailDeliveries`). */
export const EMAIL_DELIVERY_BATCH_LIMIT_ENV = "EMAIL_DELIVERY_BATCH_LIMIT";
/** The limit before WO-B10: 20 per round, every 5 minutes. */
export const EMAIL_DELIVERY_BATCH_LIMIT_DEFAULT = 20;
/** The round's time budget, not this number, is what bounds a round; this only stops an absurd value. */
export const EMAIL_DELIVERY_BATCH_LIMIT_MAX = 500;

/**
 * Wall-clock budget of the time-bound dispatch pass, counted from the start of
 * the job round. The pass starts no new send after it; a provider call already
 * started can take up to 10 s more (src/lib/email.ts timeout). The earlier
 * passes of a round normally take well under a second, so the pass usually has
 * about 45 s, then ends by about 55 s: before the sequence work's start cutoff
 * (EMAIL_SEQUENCE_START_CUTOFF_MS, 60 s) and far inside the route's
 * maxDuration (300 s).
 */
export const EMAIL_DELIVERY_DISPATCH_ROUTE_BUDGET_MS = 45_000;
/**
 * Time-bound mail always gets at least this long, even when earlier passes of
 * the round ran late: worst case (every earlier pass at its own deadline, about
 * 60 s) it still ends by about 80 s.
 */
export const EMAIL_DELIVERY_DISPATCH_MIN_WINDOW_MS = 10_000;

/** Per-vendor daily e-mail limit (a Taiwan calendar day). */
export const EMAIL_DAILY_LIMIT_PER_VENDOR_ENV = "EMAIL_DAILY_LIMIT_PER_VENDOR";
/**
 * Placeholder until the owner sets the number (D-3). With enforcement off
 * (the default) it is only shown to merchants next to their usage.
 */
export const EMAIL_DAILY_LIMIT_PER_VENDOR_DEFAULT = 1_000;
export const EMAIL_DAILY_LIMIT_PER_VENDOR_MAX = 1_000_000;
/** `true` defers mail over the limit; unset, blank or `false` only counts it. */
export const EMAIL_DAILY_LIMIT_ENFORCED_ENV = "EMAIL_DAILY_LIMIT_ENFORCED";

/** `EmailDelivery.lastErrorCode` of a delivery moved to the next day by the limit. Not a failure. */
export const EMAIL_DAILY_LIMIT_DEFERRED_CODE = "daily_limit_deferred";
/** dispatchEmailDelivery result for such a delivery (also an allowed job response status). */
export const EMAIL_DAILY_LIMIT_DEFERRED_STATUS = "deferred_daily_limit" as const;

/**
 * Triggers the limit counts but never defers:
 * - Sign-in and Email verification links: holding them a day locks the person
 *   out (they expire within minutes).
 * - Sequence and delayed automation step e-mails (F-3, F-4): their send-time
 *   check supersedes one still unsent 6 hours after it was created
 *   (SEQUENCE_EMAIL_SEND_STALE_MS), so a next-day deferral would drop it.
 *   Their backlog belongs in the delayed-step worker, which creates the
 *   e-mails only into free capacity; a per-vendor limit there is a follow-up.
 */
export const EMAIL_DAILY_LIMIT_NOT_DEFERRED_TRIGGERS: readonly string[] = [
  "form_submission_verification",
  "student_portal_magic_link",
  ...DELAYED_STEP_EMAIL_TRIGGERS,
];
const NOT_DEFERRED = new Set(EMAIL_DAILY_LIMIT_NOT_DEFERRED_TRIGGERS);

export function isDailyLimitDeferrable(trigger: string) {
  return !NOT_DEFERRED.has(trigger);
}

/** Advisory-lock namespace: one vendor's limit check and claim run one at a time. */
export const EMAIL_DAILY_LIMIT_LOCK_NAMESPACE = "email-daily-limit:";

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
      { status: "sent", sentAt: { gte: day.start, lt: day.end } },
      { status: "sending" },
    ],
  };
}

/** Deliveries of one vendor waiting for the next day because of the limit. */
export function dailyLimitDeferredWhere(vendorId: string): Prisma.EmailDeliveryWhereInput {
  return {
    vendorId,
    status: { in: ["queued", "failed"] },
    lastErrorCode: EMAIL_DAILY_LIMIT_DEFERRED_CODE,
  };
}

export type EmailDailyUsage = {
  usedToday: number;
  limit: number;
  enforced: boolean;
  deferred: number;
};

type DailyUsageDatabase = { emailDelivery: Pick<Prisma.TransactionClient["emailDelivery"], "count"> };

/** The merchant's own usage for the delivery log page. */
export async function loadEmailDailyUsage(
  database: DailyUsageDatabase,
  vendorId: string,
  now = new Date(),
  policy: EmailDailyLimitPolicy = emailDailyLimitPolicy(),
): Promise<EmailDailyUsage> {
  const [usedToday, deferred] = await Promise.all([
    database.emailDelivery.count({ where: dailyUsageWhere(vendorId, now) }),
    database.emailDelivery.count({ where: dailyLimitDeferredWhere(vendorId) }),
  ]);
  return { usedToday, limit: policy.limit, enforced: policy.enforced, deferred };
}
