import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import {
  AUTOMATION_EXECUTION_RECLAIM_AFTER_MS,
  AUTOMATION_WATCH_DURATION_FEATURE,
  AUTOMATION_WATCH_PROGRESS_FEATURE,
  automationConditionStopsOnPurchase,
  automationCustomerKeyHash,
  dispatchAutomationEvent,
  parseAutomationRule,
  watchDurationRuleMinutes,
  watchProgressRulePercent,
} from "@/lib/automation-workflow";
import { getDb } from "@/lib/db";
import { hasSubjectPurchasedSince, utcTimestamp } from "@/lib/delayed-step-runs";
import { WATCH_PROGRESS_LIVE_SELECT, watchProgressLengthSeconds, watchProgressPercent } from "@/lib/live-watch-progress";
import { captureOperationalError } from "@/lib/monitoring";

/**
 * Q-11: the `viewer_watch_progress` automation trigger, 「觀看直播達到指定進度」
 * (docs/domain-workflows.md「自動化規則」→「觀看直播達到指定進度」).
 *
 * The e-mail job (/api/jobs/email-deliveries, every 5 minutes) calls
 * `runWatchProgressAutomation` right after the no-show pass. A rule's
 * condition is `watch_percent_gte` (a whole percent, 1 to 100).
 *
 * Closed beta: only vendors holding the platform grant
 * `automation_watch_progress` are scanned (default off).
 *
 * The progress of one registration is its server-counted watch time
 * (LiveWatchProgress.watchedSeconds, src/lib/live-watch-progress.ts: wall-clock
 * time admitted while its own session played, never a number the browser
 * sent) divided by the session length (watchProgressLengthSeconds: the
 * video's length for a VOD-based Live, the broadcast's length once a real live
 * stream ended). A registration reaches a rule's threshold when all of these
 * hold, every condition bound to the vendor of the rule:
 * - its LiveWatchProgress row is of this vendor and due within the last
 *   WATCH_PROGRESS_LOOKBACK_MS (its last credit, or for a real live stream the
 *   later of that and the stream's `endedAt`, review MINOR-3: a stream ended
 *   a day after its viewers left is still judged), and its registration is
 *   VERIFIED, of the same Live and through a form of this vendor;
 * - the Live is this vendor's and its length is known;
 * - `watchedSeconds × 100 ≥ percent × length`;
 * - the rule is active, vendor-wide, parseable, has a percentage condition, and
 *   had not changed after the registration's last credit (`updatedAt` at or
 *   before `lastCreditedAt`: a rule created, edited or switched on later only
 *   runs for someone still watching after it, never for viewing that ended
 *   before it existed);
 * - its execution log for this event is missing, a `running` one older than
 *   the reclaim threshold, or a first attempt that ended `failed /
 *   action_failed` at least WATCH_PROGRESS_FAILED_RETRY_AFTER_MS ago (retried
 *   once, as the no-show pass does).
 * Right before the dispatch, a rule the same person already ran through
 * another registration of the same Live is recorded `skipped /
 * duplicate_person` instead (rulesSamePersonRan, #651 review MINOR-3,
 * re-review MINOR-A).
 *
 * The event id is `watch-progress:{submissionId}:{percent}` and the execution
 * log's idempotency key is built from it and the rule, so one registration
 * runs one rule at most once per threshold: refreshing, a second device, a
 * replayed job round or two concurrent rounds cannot repeat it. The time is
 * cumulative per registration across the Live's sessions (each threshold
 * still fires once), and an evergreen or fixed-session Live is judged against
 * its video length.
 *
 * The same pass runs `webinar_attended_duration_gte` (Q-11, 「觀看直播累計達指定
 * 時間」, closed beta `automation_watch_duration`) over the same rows. Its
 * condition is `watch_minutes_gte` and a registration reaches it when
 * `watchedSeconds ≥ minutes × 60`: no session length is involved, so a real
 * live stream is judged while it is still on air, and a row is due at its last
 * credit (no `endedAt` branch: the review MINOR-3 back-fill only exists
 * because a stream's percentage waits for its end). Its look-back is therefore
 * the plain `(vendorId, lastCreditedAt)` index range (the first branch of
 * review MINOR-A). Every other condition above holds for it too (vendor-bound
 * row, VERIFIED registration of the same Live through a form of the vendor,
 * active vendor-wide rule unchanged since the last credit, the same
 * execution-log filter). Its event id is `watch-duration:{submissionId}:{minutes}`.
 * Both triggers share the run's event limit, vendor rotation and deadline.
 *
 * Each run dispatches at most WATCH_PROGRESS_EVENT_LIMIT events,
 * round-robin across vendors (each vendor's earliest first: due for a
 * percentage, about when the threshold was crossed for minutes), scans
 * at most WATCH_PROGRESS_VENDOR_LIMIT vendors (starting at a different one
 * every minute). The scan stops at two thirds of the deadline; no event starts
 * after the deadline.
 */

/** Progress rows credited longer ago than this are not looked at any more. */
export const WATCH_PROGRESS_LOOKBACK_MS = 24 * 60 * 60_000;
/** Events dispatched per run, shared fairly across vendors. */
export const WATCH_PROGRESS_EVENT_LIMIT = 50;
/** Vendors scanned per run; the starting vendor rotates every minute. */
export const WATCH_PROGRESS_VENDOR_LIMIT = 50;
/** Lives looked at per vendor and run (those with progress credited in the look-back window). */
const LIVE_SCAN_LIMIT = 200;
/** The pass never runs longer than this. */
export const WATCH_PROGRESS_DEADLINE_MS = 15_000;
/**
 * The pass ends at most this far into the e-mail job round. It runs right
 * after the no-show pass (which ends by 35 s), so the round's dispatch, LINE,
 * learner notifications and the sequence work keep the rest.
 */
export const WATCH_PROGRESS_ROUTE_BUDGET_MS = 45_000;
/** A deadline shorter than this is not worth starting the pass for. */
export const WATCH_PROGRESS_MIN_DEADLINE_MS = 3_000;
const SCAN_SHARE_OF_DEADLINE = 2 / 3;
/** Due events whose last credit is within this of the look-back limit are reported when a run leaves them. */
export const WATCH_PROGRESS_BACKLOG_ALERT_MS = 2 * 60 * 60_000;
/** A first-attempt `failed` execution is retried once, this long after it ended. */
export const WATCH_PROGRESS_FAILED_RETRY_AFTER_MS = 10 * 60_000;
/** Failure codes worth one retry: an action threw (transient database or outbox errors). */
export const WATCH_PROGRESS_RETRYABLE_ERROR_CODES = ["action_failed"] as const;

const EVENT_PREFIX = "watch-progress:";
const DURATION_EVENT_PREFIX = "watch-duration:";

/** min(15 s, 45 s − elapsed), or null to skip the pass this round when less than 3 s are left. */
export function watchProgressDeadline(routeElapsedMs: number): number | null {
  if (!Number.isFinite(routeElapsedMs)) return null;
  const left = WATCH_PROGRESS_ROUTE_BUDGET_MS - Math.max(0, routeElapsedMs);
  const deadline = Math.min(WATCH_PROGRESS_DEADLINE_MS, left);
  return deadline >= WATCH_PROGRESS_MIN_DEADLINE_MS ? deadline : null;
}

/** The event id of one registration reaching one threshold. */
export function watchProgressEventId(submissionId: string, percent: number) {
  return `${EVENT_PREFIX}${submissionId}:${percent}`;
}

/** The event id of one registration reaching one watch-time threshold (webinar_attended_duration_gte). */
export function watchDurationEventId(submissionId: string, minutes: number) {
  return `${DURATION_EVENT_PREFIX}${submissionId}:${minutes}`;
}

export type WatchProgressSummary = {
  /** Vendors with a runnable rule that this run scanned. */
  vendors: number;
  /** Events the run will dispatch (at most WATCH_PROGRESS_EVENT_LIMIT). */
  candidates: number;
  /** Events dispatched this run (the rest hit the deadline). */
  examined: number;
  completed: number;
  /** Rules whose condition did not match (not counting duplicatePerson). */
  skipped: number;
  failed: number;
  duplicate: number;
  /** Rules recorded `skipped / duplicate_person`: the same person already ran them through another registration of the Live (#663 review NIT-1). */
  duplicatePerson: number;
  /** Vendor scans or dispatches that threw (reported; the next run tries again). */
  errors: number;
  scanCutShort: boolean;
  backlogNearLookback: boolean;
};

type Db = ReturnType<typeof getDb>;

type WatchTrigger = "viewer_watch_progress" | "webinar_attended_duration_gte";

type PercentRule = { id: string; percent: number };
type MinutesRule = { id: string; minutes: number };
/** `stopOnPurchase`: ids of the rules whose condition stops on a purchase (WO-B5, automationConditionStopsOnPurchase). */
type RunnableRules = { percent: PercentRule[]; minutes: MinutesRule[]; stopOnPurchase: string[] };

type Candidate = {
  vendorId: string;
  trigger: WatchTrigger;
  submissionId: string;
  email: string;
  /** The registration's creation: a purchase counts from here on (WO-B5, as for a sequence's 「買了就停」). */
  registeredAt: Date;
  liveId: string;
  watchedSeconds: number;
  /** viewer_watch_progress only: the session length the percentage is of. */
  lengthSec: number | null;
  lastCreditedAt: Date;
  /** When the row became judgeable: its last credit, or (percentage only) a real live stream's end if later. */
  dueAt: Date;
  /**
   * The order within a vendor (#651 review MINOR-2): `dueAt` for a percentage;
   * for minutes, about when the threshold was crossed
   * (`lastCreditedAt − (watchedSeconds − minutes × 60)`, never before the first
   * credit), so a viewer who crossed it while still watching is not pushed
   * back by every new credit. Only the order: the look-back and the backlog
   * alert still use `dueAt`.
   */
  orderAt: Date;
  /** The percent (viewer_watch_progress) or the minutes (webinar_attended_duration_gte) of the event. */
  threshold: number;
  ruleIds: string[];
};

/** The event id the candidate is dispatched with. */
function candidateEventId(candidate: Pick<Candidate, "trigger" | "submissionId" | "threshold">) {
  return candidate.trigger === "viewer_watch_progress"
    ? watchProgressEventId(candidate.submissionId, candidate.threshold)
    : watchDurationEventId(candidate.submissionId, candidate.threshold);
}

/**
 * Vendors with a runnable rule and those rules, in a rotating order. Each
 * trigger counts only for a vendor holding its own closed-beta grant.
 */
async function vendorsWithRules(db: Db, now: Date, onlyVendorIds: string[] | undefined) {
  const rules = await db.automationRule.findMany({
    where: {
      isActive: true,
      funnelPageId: null,
      vendor: { suspendedAt: null },
      // Closed beta: a vendor without the trigger's grant is never scanned for it.
      OR: [
        { trigger: "viewer_watch_progress", vendor: { betaFeatureGrants: { has: AUTOMATION_WATCH_PROGRESS_FEATURE } } },
        { trigger: "webinar_attended_duration_gte", vendor: { betaFeatureGrants: { has: AUTOMATION_WATCH_DURATION_FEATURE } } },
      ],
      ...(onlyVendorIds ? { vendorId: { in: onlyVendorIds } } : {}),
    },
    orderBy: [{ vendorId: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    select: { id: true, vendorId: true, version: true, trigger: true, condition: true, actions: true },
  });
  const byVendor = new Map<string, RunnableRules>();
  for (const rule of rules) {
    // An unparseable rule, or one with the old watch-seconds condition, never
    // writes a log, so it would be chosen again every run: leave it out.
    if (!parseAutomationRule(rule)) continue;
    const entry = byVendor.get(rule.vendorId) ?? { percent: [], minutes: [], stopOnPurchase: [] };
    if (rule.trigger === "viewer_watch_progress") {
      const percent = watchProgressRulePercent(rule.condition);
      if (percent === null) continue;
      entry.percent.push({ id: rule.id, percent });
    } else {
      const minutes = watchDurationRuleMinutes(rule.condition);
      if (minutes === null) continue;
      entry.minutes.push({ id: rule.id, minutes });
    }
    if (automationConditionStopsOnPurchase(rule.condition)) entry.stopOnPurchase.push(rule.id);
    byVendor.set(rule.vendorId, entry);
  }
  const vendors = [...byVendor.keys()];
  const offset = vendors.length ? Math.floor(now.getTime() / 60_000) % vendors.length : 0;
  return [...vendors.slice(offset), ...vendors.slice(0, offset)]
    .slice(0, WATCH_PROGRESS_VENDOR_LIMIT)
    .map((vendorId) => ({ vendorId, rules: byVendor.get(vendorId) ?? { percent: [], minutes: [], stopOnPurchase: [] } }));
}

/** Earliest first (orderAt); then registration, trigger and threshold, so the order is stable. */
function compareCandidates(a: Candidate, b: Candidate) {
  return a.orderAt.getTime() - b.orderAt.getTime()
    || (a.submissionId < b.submissionId ? -1 : a.submissionId > b.submissionId ? 1 : 0)
    || (a.trigger === b.trigger ? 0 : a.trigger === "viewer_watch_progress" ? -1 : 1)
    || a.threshold - b.threshold;
}

/**
 * One person's event of one trigger and threshold on one Live (#651 review
 * MINOR-3): the e-mail is normalized as automationCustomerKeyHash does, so two
 * registrations with one key are one person.
 */
function personEventKey(candidate: Candidate) {
  return `${candidate.trigger}|${candidate.liveId}|${candidate.email.trim().toLowerCase()}|${candidate.threshold}`;
}

/**
 * One vendor's events of both triggers, earliest first, at most `limit`. Each
 * scan stands alone (#651 review MINOR-1): one that throws is reported through
 * `onScanError` and the other's events still go ahead. Of two registrations of
 * one person reaching the same threshold on the same Live in this run, only
 * the first is kept (MINOR-3); a later round dispatches the other, which
 * rulesSamePersonRan then records `skipped / duplicate_person`.
 */
async function scanVendor(
  db: Db,
  vendorId: string,
  rules: RunnableRules,
  now: Date,
  limit: number,
  onScanError: (error: unknown) => void,
): Promise<Candidate[]> {
  const scans: Array<() => Promise<Candidate[]>> = [
    ...(rules.percent.length ? [() => scanProgress(db, vendorId, rules.percent, now, limit)] : []),
    ...(rules.minutes.length ? [() => scanDuration(db, vendorId, rules.minutes, now, limit)] : []),
  ];
  const found: Candidate[] = [];
  for (const scan of scans) {
    try {
      found.push(...await scan());
    } catch (error) {
      onScanError(error);
    }
  }
  const people = new Set<string>();
  return found.sort(compareCandidates).filter((candidate) => {
    const key = personEventKey(candidate);
    if (people.has(key)) return false;
    people.add(key);
    return true;
  }).slice(0, limit);
}

/**
 * The `errorCode` of a watch event's execution log recorded `skipped` because
 * the same person already ran that rule and threshold through another
 * registration of the same Live (#651 re-review MINOR-A).
 */
export const WATCH_DUPLICATE_PERSON_ERROR_CODE = "duplicate_person";

/**
 * #651 review MINOR-3: of the candidate's rules, those the same person (the
 * same `subjectKeyHash`: this vendor and the same normalized e-mail, the key
 * automationCustomerKeyHash builds) already has an execution log of, for this
 * trigger and threshold, through another registration of the same Live, so
 * one person registered through two forms runs a rule once (one voucher). The
 * key is an HMAC the database cannot compute, so the person's other
 * registrations are found by the Live and the stored e-mail, normalized as
 * the key normalizes it, and their logs by the event id
 * (`{prefix}{submissionId}:{threshold}`); any status of that log counts (its
 * own registration retries a failed or stale running one) except a
 * `skipped / duplicate_person` one, which this check wrote and which never
 * ran the rule (#663 review MAJOR-1). Every input is bound to the vendor: the
 * other registration's form, the log, and the rules (the scan read them for
 * this vendor).
 *
 * Re-review MINOR-A: this used to be a NOT EXISTS inside both scans, which
 * the planner could only run over every registration of the platform (a
 * Seq Scan of FormSubmission) or of each Live. It now runs once per event
 * the pass dispatches (at most WATCH_PROGRESS_EVENT_LIMIT a round), by the
 * partial index FormSubmission_live_email_normalized_idx ("liveId",
 * lower(btrim(email))) and the log's (vendorId, eventId) index. The dispatch
 * records those rules `skipped / duplicate_person`, so the scan's own
 * execution-log filter drops the event from the next round on: the person's
 * second registration takes one slot of one round, never every round's.
 */
async function rulesSamePersonRan(db: Db, candidate: Candidate): Promise<string[]> {
  const prefix = candidate.trigger === "viewer_watch_progress" ? EVENT_PREFIX : DURATION_EVENT_PREFIX;
  const rows = await db.$queryRaw<Array<{ ruleId: string }>>`
    SELECT DISTINCT other."ruleId"
    FROM "FormSubmission" s2
    JOIN "RegistrationForm" f2 ON f2."id" = s2."formId" AND f2."vendorId" = ${candidate.vendorId}
    JOIN "AutomationExecutionLog" other
      ON other."vendorId" = ${candidate.vendorId}
     AND other."eventId" = ${prefix} || s2."id" || ':' || ${candidate.threshold}::int::text
    WHERE s2."liveId" = ${candidate.liveId}
      AND lower(btrim(s2."email")) = lower(btrim(${candidate.email}))
      AND s2."id" <> ${candidate.submissionId}
      AND other."ruleId" = ANY(${candidate.ruleIds}::text[])
      -- #663 review MAJOR-1: a registration this check held back has not run
      -- the rule. Counting its log would let two registrations hold each
      -- other back (one failed and waiting for its retry, the other then
      -- recorded duplicate_person, the retry then held back too) and the
      -- person would never get the voucher.
      AND NOT (other."status" = 'skipped' AND other."errorCode" = ${WATCH_DUPLICATE_PERSON_ERROR_CODE})
  `;
  return rows.map((row) => row.ruleId);
}

/** One vendor's registrations past a percentage rule's threshold that still owe it, earliest-due first, at most `limit` rows. */
async function scanProgress(db: Db, vendorId: string, rules: PercentRule[], now: Date, limit: number): Promise<Candidate[]> {
  const lookbackFrom = new Date(now.getTime() - WATCH_PROGRESS_LOOKBACK_MS);
  const liveRows = await db.$queryRaw<Array<{ liveId: string }>>`
    SELECT DISTINCT p."liveId"
    FROM "LiveWatchProgress" p
    WHERE p."vendorId" = ${vendorId}
      AND p."lastCreditedAt" > ${utcTimestamp(lookbackFrom)}
    LIMIT ${LIVE_SCAN_LIMIT}
  `;
  // Review MINOR-3: a real live stream is judged once it ended, so one that
  // ended in the window counts even when its viewers' last credit is older.
  const endedStreams = await db.live.findMany({
    where: { vendorId, streamMode: "live", status: "ended", endedAt: { gt: lookbackFrom }, watchProgress: { some: { vendorId } } },
    orderBy: [{ endedAt: "asc" }, { id: "asc" }],
    take: LIVE_SCAN_LIMIT,
    select: { id: true },
  });
  const endedStreamIds = endedStreams.map((live) => live.id);
  const liveIds = [...new Set([...liveRows.map((row) => row.liveId), ...endedStreamIds])];
  if (liveIds.length === 0) return [];
  const lives = await db.live.findMany({
    where: { vendorId, id: { in: liveIds } },
    select: WATCH_PROGRESS_LIVE_SELECT,
  });
  const lengths = lives.flatMap((live) => {
    const seconds = watchProgressLengthSeconds(live);
    // A real live stream's rows are due from its end at the earliest.
    const endedAt = live.streamMode === "live" && live.endedAt ? live.endedAt.toISOString() : null;
    return seconds ? [{ liveId: live.id, seconds, endedAt }] : [];
  });
  if (lengths.length === 0) return [];
  const staleRunningBefore = new Date(now.getTime() - AUTOMATION_EXECUTION_RECLAIM_AFTER_MS);
  const failedRetryBefore = new Date(now.getTime() - WATCH_PROGRESS_FAILED_RETRY_AFTER_MS);
  const retryableCodes = [...WATCH_PROGRESS_RETRYABLE_ERROR_CODES];
  const rows = await db.$queryRaw<Array<Omit<Candidate, "vendorId" | "trigger">>>(Prisma.sql`
    WITH "length" AS (
      SELECT t."liveId", t."seconds", (t."endedAt"::timestamptz AT TIME ZONE 'UTC') AS "endedAt"
      FROM unnest(${lengths.map((entry) => entry.liveId)}::text[], ${lengths.map((entry) => entry.seconds)}::int[], ${lengths.map((entry) => entry.endedAt)}::text[]) AS t("liveId", "seconds", "endedAt")
    ),
    "threshold" AS (
      SELECT * FROM unnest(${rules.map((rule) => rule.id)}::text[], ${rules.map((rule) => rule.percent)}::int[]) AS t("ruleId", "percent")
    )
    SELECT p."formSubmissionId" AS "submissionId", s."email", s."createdAt" AS "registeredAt", p."liveId", p."watchedSeconds",
           len."seconds" AS "lengthSec", p."lastCreditedAt",
           GREATEST(p."lastCreditedAt", len."endedAt") AS "dueAt", GREATEST(p."lastCreditedAt", len."endedAt") AS "orderAt",
           th."percent" AS "threshold",
           array_agg(r."id" ORDER BY r."createdAt" ASC, r."id" ASC) AS "ruleIds"
    FROM "LiveWatchProgress" p
    JOIN "length" len ON len."liveId" = p."liveId"
    JOIN "FormSubmission" s ON s."id" = p."formSubmissionId" AND s."liveId" = p."liveId"
    JOIN "RegistrationForm" f ON f."id" = s."formId"
    JOIN "threshold" th ON p."watchedSeconds"::bigint * 100 >= th."percent"::bigint * len."seconds"
    JOIN "AutomationRule" r ON r."id" = th."ruleId"
      AND r."vendorId" = ${vendorId}
      AND r."trigger" = 'viewer_watch_progress'
      AND r."isActive" = true
      AND r."funnelPageId" IS NULL
      AND r."updatedAt" <= p."lastCreditedAt"
    WHERE p."vendorId" = ${vendorId}
      AND f."vendorId" = ${vendorId}
      AND s."verificationStatus" = 'VERIFIED'
      -- Review MINOR-A: the first branch is the (vendorId, lastCreditedAt)
      -- index range; only the real live streams that ended in the window take
      -- the second, by (liveId, formSubmissionId). An evergreen or VOD Live's
      -- old rows are never read again. Same rows as GREATEST(lastCreditedAt,
      -- endedAt) > look-back, since those streams' endedAt is in the window.
      AND (
        p."lastCreditedAt" > ${utcTimestamp(lookbackFrom)}
        OR p."liveId" = ANY(${endedStreamIds}::text[])
      )
      AND NOT EXISTS (
        SELECT 1 FROM "AutomationExecutionLog" l
        WHERE l."vendorId" = ${vendorId}
          AND l."eventId" = ${EVENT_PREFIX} || p."formSubmissionId" || ':' || th."percent"::text
          AND l."ruleId" = r."id"
          AND NOT (l."status" = 'running' AND l."startedAt" < ${utcTimestamp(staleRunningBefore)})
          AND NOT (
            l."status" = 'failed'
            AND l."errorCode" = ANY(${retryableCodes}::text[])
            AND l."startedAt" = l."createdAt"
            AND l."completedAt" < ${utcTimestamp(failedRetryBefore)}
          )
      )
    GROUP BY p."formSubmissionId", s."email", s."createdAt", p."liveId", p."watchedSeconds", len."seconds", p."lastCreditedAt", len."endedAt", th."percent"
    ORDER BY "dueAt" ASC, p."formSubmissionId" ASC, th."percent" ASC
    LIMIT ${limit}
  `);
  return rows.map((row) => ({ ...row, vendorId, trigger: "viewer_watch_progress" as const }));
}

/**
 * One vendor's registrations past a watch-minutes rule's threshold that still
 * owe it, earliest-credited first, at most `limit` rows. The same bindings as
 * scanProgress; no session length, so no Live length and no `endedAt` branch.
 */
async function scanDuration(db: Db, vendorId: string, rules: MinutesRule[], now: Date, limit: number): Promise<Candidate[]> {
  const lookbackFrom = new Date(now.getTime() - WATCH_PROGRESS_LOOKBACK_MS);
  const staleRunningBefore = new Date(now.getTime() - AUTOMATION_EXECUTION_RECLAIM_AFTER_MS);
  const failedRetryBefore = new Date(now.getTime() - WATCH_PROGRESS_FAILED_RETRY_AFTER_MS);
  const retryableCodes = [...WATCH_PROGRESS_RETRYABLE_ERROR_CODES];
  const rows = await db.$queryRaw<Array<Omit<Candidate, "vendorId" | "trigger" | "lengthSec">>>(Prisma.sql`
    WITH "threshold" AS (
      SELECT * FROM unnest(${rules.map((rule) => rule.id)}::text[], ${rules.map((rule) => rule.minutes)}::int[]) AS t("ruleId", "minutes")
    )
    SELECT p."formSubmissionId" AS "submissionId", s."email", s."createdAt" AS "registeredAt", p."liveId", p."watchedSeconds",
           p."lastCreditedAt", p."lastCreditedAt" AS "dueAt",
           GREATEST(
             p."firstCreditedAt",
             p."lastCreditedAt" - ((p."watchedSeconds" - th."minutes" * 60) * interval '1 second')
           ) AS "orderAt",
           th."minutes" AS "threshold",
           array_agg(r."id" ORDER BY r."createdAt" ASC, r."id" ASC) AS "ruleIds"
    -- No join on "Live": the row's composite FK (vendorId, liveId) → Live
    -- (vendorId, id) already binds its Live to this vendor, and joining it
    -- would lead the planner from the vendor's Lives through every old row
    -- of each (review MINOR-A).
    FROM "LiveWatchProgress" p
    JOIN "FormSubmission" s ON s."id" = p."formSubmissionId" AND s."liveId" = p."liveId"
    JOIN "RegistrationForm" f ON f."id" = s."formId"
    JOIN "threshold" th ON p."watchedSeconds"::bigint >= th."minutes"::bigint * 60
    JOIN "AutomationRule" r ON r."id" = th."ruleId"
      AND r."vendorId" = ${vendorId}
      AND r."trigger" = 'webinar_attended_duration_gte'
      AND r."isActive" = true
      AND r."funnelPageId" IS NULL
      AND r."updatedAt" <= p."lastCreditedAt"
    WHERE p."vendorId" = ${vendorId}
      AND f."vendorId" = ${vendorId}
      AND s."verificationStatus" = 'VERIFIED'
      -- The (vendorId, lastCreditedAt) index range (review MINOR-A's first
      -- branch): a watch-time row is due at its last credit, so there is no
      -- ended-stream branch.
      AND p."lastCreditedAt" > ${utcTimestamp(lookbackFrom)}
      AND NOT EXISTS (
        SELECT 1 FROM "AutomationExecutionLog" l
        WHERE l."vendorId" = ${vendorId}
          AND l."eventId" = ${DURATION_EVENT_PREFIX} || p."formSubmissionId" || ':' || th."minutes"::text
          AND l."ruleId" = r."id"
          AND NOT (l."status" = 'running' AND l."startedAt" < ${utcTimestamp(staleRunningBefore)})
          AND NOT (
            l."status" = 'failed'
            AND l."errorCode" = ANY(${retryableCodes}::text[])
            AND l."startedAt" = l."createdAt"
            AND l."completedAt" < ${utcTimestamp(failedRetryBefore)}
          )
      )
    GROUP BY p."formSubmissionId", s."email", s."createdAt", p."liveId", p."watchedSeconds", p."firstCreditedAt", p."lastCreditedAt", th."minutes"
    ORDER BY "orderAt" ASC, p."formSubmissionId" ASC, th."minutes" ASC
    LIMIT ${limit}
  `);
  return rows.map((row) => ({ ...row, vendorId, trigger: "webinar_attended_duration_gte" as const, lengthSec: null }));
}

/** Each vendor's first candidate, then each vendor's second, ... */
function roundRobin(perVendor: Candidate[][], limit: number) {
  const merged: Candidate[] = [];
  for (let index = 0; merged.length < limit; index += 1) {
    const round = perVendor.flatMap((candidates) => {
      const candidate = candidates[index];
      return candidate ? [candidate] : [];
    });
    if (round.length === 0) break;
    merged.push(...round.slice(0, limit - merged.length));
  }
  return merged;
}

export type WatchProgressReport = "vendor_scan" | "dispatch" | "rule_failed" | "backlog_near_lookback";

function report(error: unknown, operation: WatchProgressReport, fingerprint?: string[]) {
  try {
    captureOperationalError(error, { source: "watch_progress_automation", operation }, fingerprint ? { fingerprint } : undefined);
  } catch {
    // Monitoring must never stop the job.
  }
}

/** Groups repeated reports of one failing event: an opaque digest (no ids reach Sentry) plus the error kind. */
function dispatchFingerprint(candidate: Candidate, error: unknown) {
  const digest = createHash("sha256").update(`${candidate.vendorId}:${candidateEventId(candidate)}`).digest("hex").slice(0, 16);
  const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "";
  const kind = /^P\d{4}$/.test(code) ? code : error instanceof Error && /^[A-Za-z]{1,60}$/.test(error.name) ? error.name : "unknown";
  return ["watch-progress-dispatch", digest, kind];
}

/**
 * One watch-progress pass. A thrown rule read rejects (the job reports it); a
 * vendor scan or dispatch that throws is reported and the pass goes on.
 */
export async function runWatchProgressAutomation(options: {
  db?: Db;
  now?: Date;
  limit?: number;
  deadlineMs?: number;
  clock?: () => number;
  /** Scopes one run to these tenants (tests, operations); the job runs unscoped. */
  vendorIds?: string[];
} = {}): Promise<WatchProgressSummary> {
  const db = options.db ?? getDb();
  const clock = options.clock ?? Date.now;
  const startedAt = clock();
  const now = options.now ?? new Date(startedAt);
  const limit = Math.max(0, Math.min(options.limit ?? WATCH_PROGRESS_EVENT_LIMIT, WATCH_PROGRESS_EVENT_LIMIT));
  const deadlineMs = Math.min(options.deadlineMs ?? WATCH_PROGRESS_DEADLINE_MS, WATCH_PROGRESS_DEADLINE_MS);
  const summary: WatchProgressSummary = {
    vendors: 0, candidates: 0, examined: 0, completed: 0, skipped: 0, failed: 0, duplicate: 0, duplicatePerson: 0, errors: 0,
    scanCutShort: false, backlogNearLookback: false,
  };
  if (limit === 0 || deadlineMs <= 0) return summary;
  const scanStop = () => clock() - startedAt >= deadlineMs * SCAN_SHARE_OF_DEADLINE;

  const vendors = await vendorsWithRules(db, now, options.vendorIds);
  const stopOnPurchaseRuleIds = new Set(vendors.flatMap(({ rules }) => rules.stopOnPurchase));
  const perVendor: Candidate[][] = [];
  for (const { vendorId, rules } of vendors) {
    if (scanStop()) {
      summary.scanCutShort = true;
      break;
    }
    summary.vendors += 1;
    const onScanError = (error: unknown) => {
      summary.errors += 1;
      report(error, "vendor_scan");
    };
    try {
      // One row more than the run can take, so a left-over event is seen.
      perVendor.push(await scanVendor(db, vendorId, rules, now, limit + 1, onScanError));
    } catch (error) {
      onScanError(error);
    }
  }
  const candidates = roundRobin(perVendor, limit);
  summary.candidates = candidates.length;

  const dispatched = new Set<Candidate>();
  for (const candidate of candidates) {
    if (clock() - startedAt >= deadlineMs) break;
    summary.examined += 1;
    dispatched.add(candidate);
    try {
      // Read right before the dispatch, after every earlier event of this round ran.
      const samePersonRan = await rulesSamePersonRan(db, candidate);
      const subjectKeyHash = automationCustomerKeyHash(candidate.vendorId, candidate.email);
      // WO-B5: only read when one of the event's rules stops on a purchase
      // (bound to this vendor and this person's key, paid since registering).
      const hasPurchased = candidate.ruleIds.some((ruleId) => stopOnPurchaseRuleIds.has(ruleId))
        ? await hasSubjectPurchasedSince(db, { vendorId: candidate.vendorId, subjectKeyHash, since: candidate.registeredAt })
        : undefined;
      const results = await dispatchAutomationEvent(db, {
        vendorId: candidate.vendorId,
        eventId: candidateEventId(candidate),
        trigger: candidate.trigger,
        liveId: candidate.liveId,
        subjectType: "buyer_registration",
        subjectId: candidate.submissionId,
        subjectKeyHash,
        recipientEmail: candidate.email,
        ...(hasPurchased === undefined ? {} : { hasPurchased }),
        // Server-counted seconds: watch_minutes_gte compares them with minutes × 60.
        watchSecondsTotal: candidate.watchedSeconds,
        ...(candidate.trigger === "viewer_watch_progress" && candidate.lengthSec
          ? { watchPercent: watchProgressPercent(candidate.watchedSeconds, candidate.lengthSec) }
          : {}),
      }, {
        // The scan's rule choice, re-checked by the dispatch's own rule read.
        rulesUnchangedSince: candidate.lastCreditedAt,
        onlyRuleIds: candidate.ruleIds,
        failedReclaim: { errorCodes: WATCH_PROGRESS_RETRYABLE_ERROR_CODES },
        ...(samePersonRan.length
          ? { skipRules: { ruleIds: samePersonRan, errorCode: WATCH_DUPLICATE_PERSON_ERROR_CODE } }
          : {}),
      });
      for (const result of results) {
        if (result.status === "completed") summary.completed += 1;
        else if (result.status === "skipped" && samePersonRan.includes(result.ruleId)) summary.duplicatePerson += 1;
        else if (result.status === "skipped") summary.skipped += 1;
        else if (result.status === "failed") summary.failed += 1;
        else if (result.status === "duplicate") summary.duplicate += 1;
      }
      if (results.some((result) => result.status === "failed")) {
        report(new Error("Watch progress automation rule failed."), "rule_failed");
      }
    } catch (error) {
      summary.errors += 1;
      report(error, "dispatch", dispatchFingerprint(candidate, error));
    }
  }

  // Events this run found but left (cap or deadline) that will soon leave the
  // look-back window would be lost for good.
  const alertBefore = now.getTime() - WATCH_PROGRESS_LOOKBACK_MS + WATCH_PROGRESS_BACKLOG_ALERT_MS;
  summary.backlogNearLookback = perVendor.some((rows) => rows.some((row) => !dispatched.has(row) && row.dueAt.getTime() <= alertBefore));
  if (summary.backlogNearLookback) {
    report(new Error("Watch progress events near the end of the look-back window were left for a later run."), "backlog_near_lookback", ["watch-progress-backlog-near-lookback"]);
  }
  return summary;
}
