import { Prisma } from "@prisma/client";
import * as Sentry from "@sentry/nextjs";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { getDb } from "@/lib/db";
import { EXPIRY_CLEANUP_LIMIT, EXPIRY_CLEANUP_SCAN_FACTOR, InventoryUnavailableError } from "@/lib/inventory-reservations";
import { captureOperationalError } from "@/lib/monitoring";
import { classifyPaymentWebhookErrorClass, classifyPaymentWebhookFailure, paymentWebhookErrorStage, paymentWebhookFailureMessage } from "@/lib/payment-webhook-errors";
import { MANUAL_RECONCILIATION_STATUS } from "@/lib/payment-webhook-manual-reconciliation";
import { PaymentWebhookPayload, processPaymentWebhook, type PaymentWebhookExpectedScope } from "@/lib/payment-webhooks";

// Current PayUni payment events are keyed TradeNo:TradeStatus (F-037).
const PAYUNI_TRADE_STATE_EVENT_ID = /^.+:[0-9]{1,2}$/;

/**
 * A PayUni paid decision stored before F-037 came from a normalizer that
 * ignored TradeStatus and PaymentType, and its stored snapshot never kept
 * them (nor the unsigned outer Status). The current contract cannot re-prove
 * such a decision, so it is never replayed automatically (R448-02).
 */
export function isUnprovableLegacyPayUniPaidEvent(event: { provider: string; eventId: string; eventType: string; payload: unknown }) {
  if (event.provider !== "payuni" || PAYUNI_TRADE_STATE_EVENT_ID.test(event.eventId)) return false;
  const payload = event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
    ? event.payload as { normalized?: { eventType?: unknown } } : {};
  return event.eventType === "paid" || payload.normalized?.eventType === "paid";
}

const WEBHOOK_RETRY_LEASE_MS = 1000 * 60 * 10;

/**
 * A21-04: no new event starts this long after the job's request began. The
 * route may run 300 s; one event needs at most about 45 s (three Serializable
 * attempts of 15 s), so the last one started still ends inside the request
 * instead of being cut off and waiting for its lease to expire.
 */
export const WEBHOOK_RETRY_DEADLINE_MS = 240_000;

const utcTimestamp = (value: Date) => Prisma.sql`(${value.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

function nextRetryDate() {
  return new Date(Date.now() + 1000 * 60 * 15);
}

export type WebhookRetryAlertReason = "exhausted" | "inventory_unavailable";

const SAFE_ALERT_IDENTIFIER = /^[A-Za-z0-9_.:@+-]{1,128}$/u;

function safeAlertIdentifier(value: unknown) {
  return typeof value === "string" && SAFE_ALERT_IDENTIFIER.test(value) ? value : "unavailable";
}

/** Reads only the order number from a stored webhook payload; never other fields. */
function storedOrderNumber(payload: unknown) {
  if (!payload || typeof payload !== "object") return undefined;
  const normalized = (payload as { normalized?: unknown }).normalized;
  const source = normalized && typeof normalized === "object" ? normalized : payload;
  return (source as { orderNumber?: unknown }).orderNumber;
}

/**
 * Error-level Sentry alert for a payment webhook that needs a human (PR #447
 * review M2 / B03-07): the retry budget is exhausted, or a late `paid` found its
 * released inventory sold out. Only the internal event id and the order number
 * are attached; no buyer data, payload or provider message.
 */
export function reportWebhookRetryAlert(input: {
  eventId: string;
  orderNumber: unknown;
  provider: string;
  reason: WebhookRetryAlertReason;
}) {
  try {
    Sentry.captureMessage("webhook_retry_requires_attention", {
      level: "error",
      fingerprint: ["webhook-retry-requires-attention", input.reason],
      tags: { source: "webhook_retry", reason: input.reason, provider: safeAlertIdentifier(input.provider) },
      extra: { eventId: safeAlertIdentifier(input.eventId), orderNumber: safeAlertIdentifier(input.orderNumber) },
    });
  } catch {
    // Alerting must never change the retry state machine.
  }
}

/** Counts of one expiry pass, as `releaseExpiredInventoryReservations` returns them. */
type InventoryHoldBacklogCounts = {
  examined: number;
  released: number;
  held: number;
  heldForPaidWebhook: number;
  deferred: number;
};

function safeCount(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * What the held stock is waiting for: a paid notification that has no outcome
 * yet, finance closing a manual reconciliation, or (`mixed`) both, when only
 * the two counts together reach the limit. `scan_limit` comes on top of those:
 * the kept rows fill everything one pass may read, so expired reservations
 * behind them (of any vendor) are not released at all.
 */
export type InventoryHoldBacklogKind = "scan_limit" | "paid_notification" | "manual_reconciliation" | "mixed";

const HOUR_MS = 60 * 60 * 1000;

/**
 * An unchanged backlog is repeated only after this long. A paid notification
 * that is stuck belongs to a buyer who already paid, so it is repeated sooner
 * than a finance work list.
 */
export const INVENTORY_HOLD_BACKLOG_REPEAT_MS: Readonly<Record<InventoryHoldBacklogKind, number>> = {
  scan_limit: 6 * HOUR_MS,
  paid_notification: 6 * HOUR_MS,
  mixed: 6 * HOUR_MS,
  manual_reconciliation: 24 * HOUR_MS,
};
const INVENTORY_HOLD_BACKLOG_LONGEST_REPEAT_MS = Math.max(...Object.values(INVENTORY_HOLD_BACKLOG_REPEAT_MS));

const INVENTORY_HOLD_BACKLOG_TARGET_TYPE = "InventoryHoldBacklog";
const INVENTORY_HOLD_BACKLOG_CLEARED = "cleared";
/** Far above one day of marks; were it ever reached, an alert repeats sooner. */
const INVENTORY_HOLD_BACKLOG_MARKS_READ = 500;
const INVENTORY_HOLD_ALERT_FLUSH_MS = 2_000;

/**
 * Every kind with its level (0 = no alert) and whether its backlog is over.
 * The level is the backlog in whole pass limits (1 = 100 rows, 2 = 200, ...);
 * one pass reads at most SCAN_FACTOR limits, so there is no higher level.
 */
function inventoryHoldBacklogs(held: number, heldForPaidWebhook: number) {
  const total = held + heldForPaidWebhook;
  const level = (count: number) => Math.min(EXPIRY_CLEANUP_SCAN_FACTOR, Math.floor(count / EXPIRY_CLEANUP_LIMIT));
  const scanFull = total >= EXPIRY_CLEANUP_LIMIT * EXPIRY_CLEANUP_SCAN_FACTOR;
  const reached = total >= EXPIRY_CLEANUP_LIMIT;
  const onlyTogether = reached && held < EXPIRY_CLEANUP_LIMIT && heldForPaidWebhook < EXPIRY_CLEANUP_LIMIT;
  return [
    { kind: "scan_limit", level: scanFull ? 1 : 0, over: !scanFull },
    { kind: "paid_notification", level: level(heldForPaidWebhook), over: heldForPaidWebhook < EXPIRY_CLEANUP_LIMIT },
    { kind: "manual_reconciliation", level: level(held), over: held < EXPIRY_CLEANUP_LIMIT },
    // One count reaching the limit alone does not end a mixed backlog.
    { kind: "mixed", level: onlyTogether ? 1 : 0, over: !reached },
  ] satisfies Array<{ kind: InventoryHoldBacklogKind; level: number; over: boolean }>;
}

type InventoryHoldBacklogMark = { targetId: string | null; createdAt: Date };

/**
 * The same durable de-duplication as the payment-method setup callback:
 * AuditLog rows on the (targetType, targetId) index mark what was alerted
 * (`<kind>:<level>`) and when that backlog ended (`<kind>:cleared`). Newest
 * first; a failed lookup returns no marks, so the alert is sent again.
 */
async function recentInventoryHoldBacklogMarks(now: Date): Promise<InventoryHoldBacklogMark[]> {
  try {
    return await getDb().auditLog.findMany({
      where: {
        targetType: INVENTORY_HOLD_BACKLOG_TARGET_TYPE,
        createdAt: { gt: new Date(now.getTime() - INVENTORY_HOLD_BACKLOG_LONGEST_REPEAT_MS) },
      },
      select: { targetId: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      take: INVENTORY_HOLD_BACKLOG_MARKS_READ,
    });
  } catch {
    return [];
  }
}

/** The alerts of one kind since its backlog last ended, as { level, createdAt }. */
function alertsSinceCleared(marks: InventoryHoldBacklogMark[], kind: InventoryHoldBacklogKind) {
  const own = marks.filter((mark) => mark.targetId?.startsWith(`${kind}:`));
  const clearedAt = own.findIndex((mark) => mark.targetId === `${kind}:${INVENTORY_HOLD_BACKLOG_CLEARED}`);
  return (clearedAt === -1 ? own : own.slice(0, clearedAt))
    .map((mark) => ({ level: Number(mark.targetId!.slice(kind.length + 1)), createdAt: mark.createdAt }));
}

/**
 * A17 review MINOR-2, A19-05: error-level alert when the reservations kept
 * `reserved` in one expiry pass reached the pass's row limit. Called on every
 * run (each five minutes), also below the limit:
 *
 * - an alert of the same kind at this level or a higher one inside
 *   INVENTORY_HOLD_BACKLOG_REPEAT_MS holds the alert back, so a backlog that
 *   grows by another 100 rows alerts at once and an unchanged one does not;
 * - when a kind that was alerted is over, one `cleared` mark is written, so
 *   the next backlog of that kind alerts at once. A healthy run writes nothing.
 *
 * Same message prefix and fingerprint family as the other webhook-retry
 * alerts, reason `inventory_hold_backlog`; the message suffix, the
 * `waiting_for` tag and the last fingerprint part name the kind, so the kinds
 * are separate Sentry issues. Counts only: no buyer, payment, order or vendor
 * data. Never throws.
 */
export async function reportInventoryHoldBacklogAlert(counts: InventoryHoldBacklogCounts, now = new Date()) {
  const backlogs = inventoryHoldBacklogs(safeCount(counts.held), safeCount(counts.heldForPaidWebhook));
  const marks = await recentInventoryHoldBacklogMarks(now);

  const sent = backlogs.filter(({ kind, level }) => {
    if (level === 0) return false;
    const repeatAfter = now.getTime() - INVENTORY_HOLD_BACKLOG_REPEAT_MS[kind];
    const alerted = alertsSinceCleared(marks, kind).some((mark) => mark.level >= level && mark.createdAt.getTime() > repeatAfter);
    return !alerted && sendInventoryHoldBacklogAlert(kind, counts);
  });
  // An alert that did not leave is not marked, so the next run sends it.
  if (sent.length > 0 && await inventoryHoldAlertsLeft()) {
    for (const { kind, level } of sent) await markInventoryHoldBacklog("inventory_hold_backlog_alerted", kind, String(level), counts);
  }

  for (const { kind, over } of backlogs) {
    if (over && alertsSinceCleared(marks, kind).length > 0) {
      await markInventoryHoldBacklog("inventory_hold_backlog_cleared", kind, INVENTORY_HOLD_BACKLOG_CLEARED, counts);
    }
  }
}

async function markInventoryHoldBacklog(action: string, kind: InventoryHoldBacklogKind, state: string, counts: InventoryHoldBacklogCounts) {
  try {
    await writeAuditLog({
      actorLabel: "job:webhook-retry",
      action,
      targetType: INVENTORY_HOLD_BACKLOG_TARGET_TYPE,
      targetId: `${kind}:${state}`,
      after: auditSnapshot({
        waitingFor: kind,
        held: safeCount(counts.held),
        heldForPaidWebhook: safeCount(counts.heldForPaidWebhook),
      }),
    });
  } catch {
    // Not marked, so the next run tries again; never the job's outcome.
  }
}

/**
 * Whether Sentry is configured and handed over its queue in time. The SDK does
 * not report an event the Sentry server refused (quota, rate limit).
 */
async function inventoryHoldAlertsLeft() {
  try {
    return Sentry.isEnabled() && await Sentry.flush(INVENTORY_HOLD_ALERT_FLUSH_MS);
  } catch {
    return false;
  }
}

function sendInventoryHoldBacklogAlert(kind: InventoryHoldBacklogKind, counts: InventoryHoldBacklogCounts) {
  try {
    Sentry.captureMessage(`webhook_retry_requires_attention: inventory held, waiting for ${kind}`, {
      level: "error",
      fingerprint: ["webhook-retry-requires-attention", "inventory_hold_backlog", kind],
      tags: { source: "webhook_retry", reason: "inventory_hold_backlog", waiting_for: kind },
      extra: {
        examined: safeCount(counts.examined),
        released: safeCount(counts.released),
        held: safeCount(counts.held),
        heldForPaidWebhook: safeCount(counts.heldForPaidWebhook),
        deferred: safeCount(counts.deferred),
      },
    });
    return true;
  } catch {
    // Alerting must never change the job's outcome.
    return false;
  }
}

type RetryableWebhookEvent = {
  id: string;
  vendorId: string | null;
  provider: string;
  status: string;
  retryCount: number;
  maxRetries: number;
  updatedAt: Date;
  payload?: unknown;
};

/**
 * Reclaims only a retry claim whose owner has stopped making progress. The
 * `updatedAt` fence prevents an old scan from changing a claim a newer worker
 * has already touched. This recovers the next scheduling opportunity; it does
 * not pretend to cancel a still-running processor call.
 */
export async function recoverStaleWebhookRetryClaim(event: RetryableWebhookEvent, now = new Date()) {
  const db = getDb();
  if (event.status !== "retrying") return { status: "not_retrying" as const, event };
  if (event.updatedAt > new Date(now.getTime() - WEBHOOK_RETRY_LEASE_MS)) {
    return { status: "not_stale" as const, event };
  }

  const exhausted = event.retryCount >= event.maxRetries;
  const recovered = await db.webhookEvent.updateMany({
    where: {
      id: event.id,
      status: "retrying",
      retryCount: event.retryCount,
      updatedAt: event.updatedAt,
    },
    data: exhausted
      ? {
          status: "exhausted",
          nextRetryAt: null,
          errorMessage: "Webhook retry lease expired after maximum retries",
        }
      : {
          status: "failed",
          nextRetryAt: now,
          errorMessage: "Webhook retry lease expired",
        },
  });

  if (recovered.count !== 1) return { status: "claimed_elsewhere" as const, event };
  if (exhausted) {
    reportWebhookRetryAlert({ eventId: event.id, orderNumber: storedOrderNumber(event.payload), provider: event.provider, reason: "exhausted" });
    return { status: "exhausted" as const, event };
  }
  return retryWebhookEvent(event.id);
}

export async function retryWebhookEvent(eventId: string, actorLabel = "job:webhook-retry", expectedVersion?: { retryCount: number; updatedAt: Date; paymentScope?: PaymentWebhookExpectedScope }) {
  const db = getDb();
  const event = await db.webhookEvent.findUnique({ where: { id: eventId } });
  if (!event) return { status: "missing" as const };
  // Fixed recovery validates a particular stored payload/version before dispatch.
  // A scheduler or callback that changed it must win rather than being retried here.
  if (expectedVersion && (event.retryCount !== expectedVersion.retryCount
    || event.updatedAt.getTime() !== expectedVersion.updatedAt.getTime())) return { status: "claimed_elsewhere" as const, event };
  if (isUnprovableLegacyPayUniPaidEvent(event)) {
    const held = await db.webhookEvent.updateMany({
      where: { id: event.id, status: "failed", retryCount: event.retryCount, updatedAt: event.updatedAt },
      data: {
        status: MANUAL_RECONCILIATION_STATUS,
        nextRetryAt: null,
        errorMessage: "Legacy PayUni paid decision cannot be re-proven; manual reconciliation required",
      },
    });
    if (held.count !== 1) return { status: "claimed_elsewhere" as const, event };
    captureOperationalError(new Error("Legacy PayUni payment event requires manual reconciliation"), {
      source: "webhook_retry", operation: "manual_reconciliation", provider: event.provider,
      status: MANUAL_RECONCILIATION_STATUS, webhookEventId: event.id,
    }, { level: "error", fingerprint: ["webhook-retry-legacy-payuni-paid"] });
    await writeAuditLog({
      vendorId: event.vendorId,
      actorLabel,
      action: "webhook_retry_manual_reconciliation",
      targetType: "WebhookEvent",
      targetId: event.id,
      after: auditSnapshot({ errorCode: "legacy_payuni_paid_unprovable", status: MANUAL_RECONCILIATION_STATUS }),
    });
    return { status: MANUAL_RECONCILIATION_STATUS, event };
  }
  if (event.retryCount >= event.maxRetries) {
    const exhausted = await db.webhookEvent.updateMany({
      where: { id: event.id, status: "failed", retryCount: event.retryCount, updatedAt: event.updatedAt },
      data: { status: "exhausted", nextRetryAt: null },
    });
    if (exhausted.count !== 1) return { status: "claimed_elsewhere" as const, event };
    reportWebhookRetryAlert({ eventId: event.id, orderNumber: storedOrderNumber(event.payload), provider: event.provider, reason: "exhausted" });
    return { status: "exhausted" as const, event };
  }

  const claimedRetryCount = event.retryCount + 1;
  const claimed = await db.webhookEvent.updateMany({
    where: {
      id: event.id,
      status: "failed",
      retryCount: event.retryCount,
      updatedAt: event.updatedAt,
    },
    data: {
      status: "retrying",
      retryCount: { increment: 1 },
      nextRetryAt: null,
    },
  });
  if (claimed.count !== 1) return { status: "claimed_elsewhere" as const, event };

  const claimedEvent = {
    ...event,
    status: "retrying",
    retryCount: claimedRetryCount,
    nextRetryAt: null,
  };
  const eventPayload = event.payload as { normalized?: unknown };
  const parsed = PaymentWebhookPayload.safeParse(eventPayload.normalized ?? event.payload);
  if (!parsed.success) {
    const status = claimedRetryCount >= event.maxRetries ? "exhausted" : "failed";
    const finalized = await db.webhookEvent.updateMany({
      where: { id: event.id, status: "retrying", retryCount: claimedRetryCount },
      data: {
        status,
        errorMessage: "Stored payload is invalid",
        nextRetryAt: status === "exhausted" ? null : nextRetryDate(),
      },
    });
    if (finalized.count !== 1) return { status: "claimed_elsewhere" as const, event: claimedEvent };
    if (status === "exhausted") {
      reportWebhookRetryAlert({ eventId: event.id, orderNumber: storedOrderNumber(event.payload), provider: event.provider, reason: "exhausted" });
    }
    return { status, event };
  }

  try {
    const scope = expectedVersion?.paymentScope;
    if (scope && parsed.data.vendorId !== undefined && parsed.data.vendorId !== scope.vendorId) {
      throw new Error("Recovery webhook tenant does not match the reserved payment.");
    }
    // Bind an omitted provider tenant to the validated server payment, while
    // retaining vendorSlug so the core rejects a reassigned/conflicting slug.
    const result = scope
      ? await processPaymentWebhook({ ...parsed.data, vendorId: scope.vendorId }, claimedEvent, scope)
      : await processPaymentWebhook(parsed.data, claimedEvent);
    await db.webhookEvent.updateMany({
      where: { id: event.id, status: "processed", retryCount: claimedRetryCount },
      data: { nextRetryAt: null, errorMessage: null },
    });
    await writeAuditLog({
      vendorId: result.vendor.id,
      actorLabel,
      action: "retry_webhook_event",
      targetType: "WebhookEvent",
      targetId: event.id,
      before: auditSnapshot(claimedEvent),
      after: auditSnapshot(result),
    });
    return { status: "processed" as const, event: claimedEvent, result };
  } catch (error) {
    const status = claimedRetryCount >= event.maxRetries ? "exhausted" : "failed";
    const errorCode = classifyPaymentWebhookFailure(error);
    const errorClass = classifyPaymentWebhookErrorClass(error);
    const errorStage = paymentWebhookErrorStage(error);
    const message = paymentWebhookFailureMessage(errorCode);
    const finalized = await db.webhookEvent.updateMany({
      where: { id: event.id, status: "retrying", retryCount: claimedRetryCount },
      data: {
        status,
        errorMessage: message,
        nextRetryAt: status === "exhausted" ? null : nextRetryDate(),
      },
    });
    if (finalized.count !== 1) return { status: "claimed_elsewhere" as const, event: claimedEvent };
    // B03-07: a late paid whose released reservation can no longer be
    // re-acquired rolls back. Alert on every such attempt, not only the last.
    const inventoryUnavailable = error instanceof InventoryUnavailableError;
    if (inventoryUnavailable || status === "exhausted") {
      reportWebhookRetryAlert({
        eventId: event.id,
        orderNumber: parsed.data.orderNumber,
        provider: event.provider,
        reason: inventoryUnavailable ? "inventory_unavailable" : "exhausted",
      });
    }
    captureOperationalError(error, {
      source: "webhook_retry",
      operation: "retry_claim",
      provider: event.provider,
      status,
    });
    await writeAuditLog({
      vendorId: event.vendorId,
      actorLabel,
      action: status === "exhausted" ? "webhook_retry_exhausted" : "webhook_retry_failed",
      targetType: "WebhookEvent",
      targetId: event.id,
      before: auditSnapshot(claimedEvent),
      after: auditSnapshot({ errorCode, errorClass, errorStage, status }),
    });
    return { status, event: claimedEvent, error: message, errorCode, inventoryUnavailable };
  }
}

type DueWebhookRetry = { id: string; status: string; retryCount: number; updatedAt: Date };

/**
 * The events one run takes, shared across merchants (A21-04, same method as
 * payment-paid-automation-catchup.ts): every merchant's most urgent event
 * comes before any merchant's second, so one merchant with hundreds of failures
 * no longer delays another merchant's paid orders. An event gets its `vendorId`
 * only once it is processed, so a failed one is attributed through the payment
 * with its (provider, order number), which is unique; this decides the turn
 * only, the processing resolves the merchant itself. Events without a known
 * payment share one turn. Within a merchant the order is unchanged: claims with an
 * expired lease first (oldest claim first), then due failures by `nextRetryAt`.
 */
function findDueWebhookRetries(db: ReturnType<typeof getDb>, now: Date, limit: number) {
  const leaseCutoff = new Date(now.getTime() - WEBHOOK_RETRY_LEASE_MS);
  return db.$queryRaw<DueWebhookRetry[]>(Prisma.sql`
    WITH "due" AS (
      SELECT w."id", COALESCE(w."vendorId", p."vendorId") AS "vendorId", w."status", w."retryCount", w."updatedAt",
             CASE WHEN w."status" = 'retrying' THEN 0 ELSE 1 END AS "kind",
             CASE WHEN w."status" = 'retrying' THEN w."updatedAt" ELSE w."nextRetryAt" END AS "dueAt"
      FROM "WebhookEvent" w
      LEFT JOIN "PaymentTransaction" p
        ON p."providerName" = w."provider"
       AND p."orderNumber" = COALESCE(w."payload"->'normalized'->>'orderNumber', w."payload"->>'orderNumber')
      WHERE (w."status" = 'retrying' AND w."updatedAt" <= ${utcTimestamp(leaseCutoff)})
         OR (w."status" = 'failed' AND w."nextRetryAt" <= ${utcTimestamp(now)})
    ),
    "ranked" AS (
      SELECT d.*, ROW_NUMBER() OVER (PARTITION BY d."vendorId" ORDER BY d."kind", d."dueAt", d."id") AS "vendorRank"
      FROM "due" d
    )
    SELECT "id", "status", "retryCount", "updatedAt"
    FROM "ranked"
    WHERE "vendorRank" <= ${limit}
    ORDER BY "vendorRank", "kind", "dueAt", "id"
    LIMIT ${limit}
  `);
}

/**
 * One event through the unchanged claim, lease and attempt rules. A failed
 * event is taken only as it was listed: when an overlapping run has already
 * tried it (and it failed again), it is due later, not a second time now.
 */
async function runDueWebhookRetry(due: DueWebhookRetry, now: Date) {
  if (due.status !== "retrying") return retryWebhookEvent(due.id, undefined, { retryCount: due.retryCount, updatedAt: due.updatedAt });
  const event = await getDb().webhookEvent.findUnique({ where: { id: due.id } });
  // Read again: an event another worker finished or took meanwhile is left alone.
  return event ? recoverStaleWebhookRetryClaim(event, now) : { status: "missing" as const };
}

/**
 * One run: at most `limit` events, and none started after `deadlineAt` (epoch
 * ms). What is left keeps its state and is due again in the next run;
 * `onDeadline` is told how many of this run's events that is.
 */
export async function processDueWebhookRetries(limit = 20, options: { deadlineAt?: number; onDeadline?: (left: number) => void } = {}) {
  const now = new Date();
  const deadlineAt = options.deadlineAt ?? now.getTime() + WEBHOOK_RETRY_DEADLINE_MS;
  const results = [];
  const dueEvents = await findDueWebhookRetries(getDb(), now, limit);
  for (const [index, due] of dueEvents.entries()) {
    if (Date.now() >= deadlineAt) {
      options.onDeadline?.(dueEvents.length - index);
      break;
    }
    const result = await runDueWebhookRetry(due, now);
    results.push({
      eventId: due.id,
      status: result.status,
      inventoryUnavailable: "inventoryUnavailable" in result && result.inventoryUnavailable === true,
    });
  }
  return results;
}
