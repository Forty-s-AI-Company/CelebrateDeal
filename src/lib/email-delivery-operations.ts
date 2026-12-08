import type { Prisma, PrismaClient } from "@prisma/client";
import { getDb } from "@/lib/db";
import { createEmailRecipientHash, createPlatformRecipientHash, revealEmailDeliveryPayload } from "@/lib/email-delivery-pii";
import { isCurrentEmailDeliverySnapshot, lockVerificationRecipient, supersededCodeForTrigger } from "@/lib/email-delivery";
import { EMAIL_SUPPRESSION_RECIPIENT_REQUEST_REASON } from "@/lib/email-suppression-reasons";
import { EMAIL_DELIVERY_QUERY_MAX_LENGTH } from "@/lib/email-delivery-operations-contract";
import { formatDateTime } from "@/lib/format";
import {
  dailyLimitReleasedCode,
  isDailyLimitDeferredCode,
  loadEmailDailyUsage,
  parseDailyLimitReleasedCode,
  RECIPIENT_LIMIT_RELEASES_PER_MAILBOX_PER_VENDOR_DAILY,
  RECIPIENT_LIMIT_RELEASES_PER_VENDOR_DAILY,
  REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE,
  underlyingDeliveryErrorCode,
  type EmailDailyLimitPolicy,
  type EmailDailyUsage,
} from "@/lib/email-delivery-limits";
import { DELAYED_STEP_EMAIL_TRIGGERS } from "@/lib/automation-email-trigger";

export const EMAIL_DELIVERY_PAGE_SIZE = 25;
export { EMAIL_DELIVERY_QUERY_MAX_LENGTH };

export type EmailDeliveryStatusFilter =
  | "ALL"
  | "ATTENTION"
  | "queued"
  | "sending"
  | "sent"
  | "failed"
  | "exhausted"
  | "suppressed"
  | "superseded"
  // WO-D4: reported by the e-mail provider after the message was sent.
  | "delivered"
  | "delivery_delayed"
  | "bounced"
  | "complained"
  | "provider_failed"
  | "provider_suppressed";

export type EmailDeliveryTriggerFilter =
  | "ALL"
  | "registration_confirmed"
  | "form_submission_verification"
  | "live_reminder"
  | "post_live_followup"
  | "sequence_email"
  | "automation_step";

export type EmailDeliverySearchCriteria = {
  query: string;
  status: EmailDeliveryStatusFilter;
  trigger: EmailDeliveryTriggerFilter;
  page: number;
};

export type EmailDeliveryListItem = {
  id: string;
  recipientMaskedEmail: string;
  status: string;
  trigger: string;
  attemptCount: number;
  maxAttempts: number;
  manualRetryCount: number;
  createdAtLabel: string;
  sentAtLabel: string | null;
  nextAttemptAtLabel: string | null;
  lastManualRetryAtLabel: string | null;
  lastErrorCode: string | null;
  canRetry: boolean;
  /** A7-02 review M-1 (C): a verification e-mail the per-mailbox cap held back, not yet resent by hand. */
  canReleaseRecipientLimit: boolean;
};

export type EmailDeliverySearchResult = {
  criteria: EmailDeliverySearchCriteria;
  items: EmailDeliveryListItem[];
  counts: Record<string, number>;
  /** WO-B10: this vendor's mail today against the daily limit (Taiwan day). */
  dailyUsage: EmailDailyUsage;
  totalItems: number;
  page: number;
  totalPages: number;
  pageSize: number;
};

export type EmailDeliverySearchParseResult =
  | { success: true; data: EmailDeliverySearchCriteria; retryDeliveryId: string | null; releaseDeliveryId: string | null }
  | { success: false; message: string };

type EmailDeliverySearchDatabase = Pick<PrismaClient, "emailDelivery" | "emailSuppression">;

const DELIVERY_ID_PATTERN = /^[A-Za-z0-9_-]{1,160}$/u;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const STATUS_FILTERS = new Set<EmailDeliveryStatusFilter>([
  "ALL", "ATTENTION", "queued", "sending", "sent", "failed", "exhausted", "suppressed", "superseded",
  "delivered", "delivery_delayed", "bounced", "complained", "provider_failed", "provider_suppressed",
]);
const TRIGGER_FILTERS = new Set<EmailDeliveryTriggerFilter>([
  "ALL", "registration_confirmed", "form_submission_verification", "live_reminder", "post_live_followup", "sequence_email", "automation_step",
]);

function readText(formData: FormData, name: string) {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

function validDeliveryId(value: string) {
  return DELIVERY_ID_PATTERN.test(value);
}

export function parseEmailDeliverySearchInput(formData: FormData): EmailDeliverySearchParseResult {
  const operation = readText(formData, "operation");
  const reset = operation === "reset";
  const query = reset ? "" : readText(formData, "query").trim();
  if (query.length > EMAIL_DELIVERY_QUERY_MAX_LENGTH) {
    return { success: false, message: `搜尋內容不可超過 ${EMAIL_DELIVERY_QUERY_MAX_LENGTH} 個字。` };
  }
  if (query && (query.includes("@") ? !EMAIL_PATTERN.test(query) : !validDeliveryId(query))) {
    return { success: false, message: "請輸入完整收件 Email 或完整寄送編號。" };
  }

  const statusRaw = reset ? "ALL" : readText(formData, "status");
  const triggerRaw = reset ? "ALL" : readText(formData, "trigger");
  const status = STATUS_FILTERS.has(statusRaw as EmailDeliveryStatusFilter)
    ? statusRaw as EmailDeliveryStatusFilter
    : "ALL";
  const trigger = TRIGGER_FILTERS.has(triggerRaw as EmailDeliveryTriggerFilter)
    ? triggerRaw as EmailDeliveryTriggerFilter
    : "ALL";

  const retryOperation = operation.startsWith("retry:");
  const releaseOperation = operation.startsWith("release:");
  const pageRaw = reset ? "1" : readText(formData, retryOperation || releaseOperation ? "currentPage" : "page");
  const parsedPage = Number.parseInt(pageRaw, 10);
  const page = Number.isSafeInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1;

  const retryDeliveryId = retryOperation ? operation.slice("retry:".length) : null;
  if (retryDeliveryId !== null && !validDeliveryId(retryDeliveryId)) {
    return { success: false, message: "找不到要重新排程的寄送紀錄。" };
  }
  const releaseDeliveryId = releaseOperation ? operation.slice("release:".length) : null;
  if (releaseDeliveryId !== null && !validDeliveryId(releaseDeliveryId)) {
    return { success: false, message: "找不到要補寄的寄送紀錄。" };
  }

  return { success: true, data: { query, status, trigger, page }, retryDeliveryId, releaseDeliveryId };
}

export function buildEmailDeliveryWhere(
  vendorId: string,
  criteria: EmailDeliverySearchCriteria,
): Prisma.EmailDeliveryWhereInput {
  const where: Prisma.EmailDeliveryWhereInput = { vendorId };
  if (criteria.query) {
    if (criteria.query.includes("@")) {
      where.recipientHash = createEmailRecipientHash(criteria.query, vendorId);
    } else {
      where.id = criteria.query;
    }
  }
  if (criteria.status === "ATTENTION") {
    // A7-02 recheck R-2: a verification e-mail the per-mailbox cap held back
    // and nobody has resent yet also needs the merchant's attention.
    where.OR = [
      { status: { in: ["failed", "exhausted"] } },
      { status: "suppressed", lastErrorCode: REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE, manualRetryCount: 0 },
    ];
  }
  else if (criteria.status !== "ALL") where.status = criteria.status;
  if (criteria.trigger !== "ALL") where.trigger = criteria.trigger;
  return where;
}

export async function loadEmailDeliverySearchResult(
  vendorId: string,
  criteria: EmailDeliverySearchCriteria,
  database: EmailDeliverySearchDatabase = getDb(),
  now = new Date(),
  dailyLimitPolicy?: EmailDailyLimitPolicy,
): Promise<EmailDeliverySearchResult> {
  const where = buildEmailDeliveryWhere(vendorId, criteria);
  const [totalItems, grouped, activeSuppressionCount, recipientLimitHeldCount, dailyUsage] = await Promise.all([
    database.emailDelivery.count({ where }),
    database.emailDelivery.groupBy({
      by: ["status"],
      where: { vendorId },
      _count: { _all: true },
    }),
    database.emailSuppression.count({
      where: { vendorId, resubscribedAt: null },
    }),
    // A7-02 recheck R-4: held-back verification e-mails not resent yet count
    // as needing attention, as in the ATTENTION filter.
    database.emailDelivery.count({
      where: { vendorId, status: "suppressed", lastErrorCode: REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE, manualRetryCount: 0 },
    }),
    loadEmailDailyUsage(database, vendorId, now, dailyLimitPolicy),
  ]);
  const totalPages = Math.max(1, Math.ceil(totalItems / EMAIL_DELIVERY_PAGE_SIZE));
  const page = Math.min(criteria.page, totalPages);
  const deliveries = await database.emailDelivery.findMany({
    where,
    select: {
      id: true,
      recipientMaskedEmail: true,
      status: true,
      trigger: true,
      attemptCount: true,
      maxAttempts: true,
      manualRetryCount: true,
      createdAt: true,
      sentAt: true,
      nextAttemptAt: true,
      lastManualRetryAt: true,
      lastErrorCode: true,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: (page - 1) * EMAIL_DELIVERY_PAGE_SIZE,
    take: EMAIL_DELIVERY_PAGE_SIZE,
  });

  return {
    criteria: { ...criteria, page },
    items: deliveries.map((delivery) => ({
      id: delivery.id,
      recipientMaskedEmail: delivery.recipientMaskedEmail,
      status: delivery.status,
      trigger: delivery.trigger,
      attemptCount: delivery.attemptCount,
      maxAttempts: delivery.maxAttempts,
      manualRetryCount: delivery.manualRetryCount,
      createdAtLabel: formatDateTime(delivery.createdAt),
      sentAtLabel: delivery.sentAt ? formatDateTime(delivery.sentAt) : null,
      nextAttemptAtLabel: delivery.nextAttemptAt ? formatDateTime(delivery.nextAttemptAt) : null,
      lastManualRetryAtLabel: delivery.lastManualRetryAt ? formatDateTime(delivery.lastManualRetryAt) : null,
      lastErrorCode: delivery.lastErrorCode,
      canRetry: canManuallyRequeueEmailDelivery(delivery.status, delivery.lastErrorCode),
      canReleaseRecipientLimit: canReleaseRecipientLimitedVerification(delivery),
    })),
    counts: {
      ...Object.fromEntries(grouped.map((entry) => [entry.status, entry._count._all])),
      activeSuppressions: activeSuppressionCount,
      recipientLimitHeld: recipientLimitHeldCount,
    },
    dailyUsage,
    totalItems,
    page,
    totalPages,
    pageSize: EMAIL_DELIVERY_PAGE_SIZE,
  };
}

export type RequeueEmailDeliveryResult =
  | { status: "requeued"; previousStatus: string }
  | { status: "missing" | "ineligible" | "stale" | "conflict" };

export function canManuallyRequeueEmailDelivery(status: string, lastErrorCode: string | null) {
  // WO-D4: only failed and exhausted rows qualify. Sent rows and the provider
  // outcomes after them (delivered, delivery_delayed, bounced, complained)
  // reached the provider and are never sent again from here.
  // WO-B10 review R-m2: mail the daily limit deferred already has its send
  // time; requeueing it would either be deferred again or, measured from its
  // creation, be replaced as too old. The log shows when it will go out.
  if (isDailyLimitDeferredCode(lastErrorCode)) return false;
  if (status === "failed") return true;
  if (status !== "exhausted") return false;
  // provider_rejected can represent either a permanent 4xx or a transient
  // provider response. The sanitized row does not retain enough detail to
  // distinguish them, so exhausted provider rejections stay fail-closed.
  // A released delayed-step e-mail carries its failure after a marker.
  const failureCode = underlyingDeliveryErrorCode(lastErrorCode);
  return failureCode !== "provider_rejected"
    && failureCode !== "recipient_suppressed"
    && failureCode !== "config_superseded"
    && failureCode !== "verification_superseded";
}

export async function requeueEmailDelivery(input: {
  vendorId: string;
  deliveryId: string;
  actorId: string;
  actorLabel: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  now?: Date;
  database?: PrismaClient;
}): Promise<RequeueEmailDeliveryResult> {
  const database = input.database ?? getDb();
  const now = input.now ?? new Date();
  return database.$transaction(async (tx) => {
    const candidate = await tx.emailDelivery.findFirst({
      where: { id: input.deliveryId, vendorId: input.vendorId },
      select: {
        id: true,
        vendorId: true,
        sourceLiveId: true,
        sourceFormSubmissionId: true,
        trigger: true,
        // The send-time checks of sequence and delayed automation e-mails read their key.
        idempotencyKey: true,
        createdAt: true,
        status: true,
        attemptCount: true,
        maxAttempts: true,
        lastErrorCode: true,
        updatedAt: true,
      },
    });
    if (!candidate) return { status: "missing" as const };
    if (!canManuallyRequeueEmailDelivery(candidate.status, candidate.lastErrorCode)) {
      return { status: "ineligible" as const };
    }

    // Review R-m1: a sequence or delayed automation e-mail the daily limit
    // held is as old as its release, here and after the requeue.
    const released = DELAYED_STEP_EMAIL_TRIGGERS.includes(candidate.trigger as (typeof DELAYED_STEP_EMAIL_TRIGGERS)[number])
      ? parseDailyLimitReleasedCode(candidate.lastErrorCode)
      : null;
    const snapshotCandidate = released && released.releasedAt > candidate.createdAt
      ? { ...candidate, createdAt: released.releasedAt }
      : candidate;
    const current = await isCurrentEmailDeliverySnapshot(snapshotCandidate, now, tx);
    if (!current) {
      const stale = await tx.emailDelivery.updateMany({
        where: {
          id: candidate.id,
          vendorId: input.vendorId,
          status: candidate.status,
          updatedAt: candidate.updatedAt,
        },
        data: {
          status: "superseded",
          nextAttemptAt: null,
          claimedAt: null,
          lastErrorCode: candidate.trigger === "form_submission_verification"
            ? "verification_superseded"
            : supersededCodeForTrigger(candidate.trigger),
        },
      });
      if (stale.count !== 1) return { status: "conflict" as const };
      await tx.auditLog.create({
        data: {
          vendorId: input.vendorId,
          actorId: input.actorId,
          actorLabel: input.actorLabel,
          action: "email_delivery_retry_rejected_stale",
          targetType: "EmailDelivery",
          targetId: candidate.id,
          before: { status: candidate.status, attemptCount: candidate.attemptCount, errorCode: candidate.lastErrorCode },
          after: { status: "superseded" },
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
        },
      });
      return { status: "stale" as const };
    }

    const resetAttempts = candidate.status === "exhausted" || candidate.attemptCount >= candidate.maxAttempts;
    const updated = await tx.emailDelivery.updateMany({
      where: {
        id: candidate.id,
        vendorId: input.vendorId,
        status: candidate.status,
        updatedAt: candidate.updatedAt,
      },
      data: {
        status: "queued",
        attemptCount: resetAttempts ? 0 : candidate.attemptCount,
        nextAttemptAt: now,
        claimedAt: null,
        failedAt: null,
        lastErrorCode: released ? dailyLimitReleasedCode(released.releasedAt) : null,
        manualRetryCount: { increment: 1 },
        lastManualRetryAt: now,
      },
    });
    if (updated.count !== 1) return { status: "conflict" as const };

    await tx.auditLog.create({
      data: {
        vendorId: input.vendorId,
        actorId: input.actorId,
        actorLabel: input.actorLabel,
        action: "email_delivery_requeued",
        targetType: "EmailDelivery",
        targetId: candidate.id,
        before: {
          status: candidate.status,
          attemptCount: candidate.attemptCount,
          errorCode: candidate.lastErrorCode,
        },
        after: {
          status: "queued",
          attemptCount: resetAttempts ? 0 : candidate.attemptCount,
          scheduledAt: now.toISOString(),
        },
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
      },
    });
    return { status: "requeued" as const, previousStatus: candidate.status };
  }, { isolationLevel: "Serializable" });
}

/**
 * A7-02 review M-1 (C): a verification e-mail the per-mailbox cap held back
 * (`suppressed` / REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE) that this
 * vendor has not resent by hand yet.
 */
export function canReleaseRecipientLimitedVerification(delivery: {
  status: string;
  trigger: string;
  lastErrorCode: string | null;
  manualRetryCount: number;
}) {
  return delivery.status === "suppressed"
    && delivery.trigger === "form_submission_verification"
    && delivery.lastErrorCode === REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE
    && delivery.manualRetryCount === 0;
}

const RELEASE_VENDOR_LOCK_NAMESPACE = "registration-verification-release-vendor:";

export type ReleaseRecipientLimitedVerificationResult =
  | { status: "released" }
  | {
    status:
      | "missing"
      | "ineligible"
      | "recipient_suppressed"
      | "recipient_release_limited"
      | "vendor_release_limited"
      | "stale"
      | "conflict";
  };

/**
 * A7-02 review M-1 (C): the vendor's owner or admin sends one verification
 * e-mail the per-mailbox cap held back, once. The caller has checked the
 * session role and CSRF; every write here is bound to `vendorId`.
 *
 * - Once: only a row with no manual action yet qualifies, and the update
 *   counts one, so the same row never qualifies again.
 * - Recheck R-1: each resend bypasses the per-mailbox cap, so resends have
 *   their own caps: one per mailbox per vendor in any 24 hours (a vendor
 *   cannot resend `victim+1@…`, `victim+2@…` rows one after another) and
 *   RECIPIENT_LIMIT_RELEASES_PER_VENDOR_DAILY per vendor in any 24 hours.
 *   A resent row carries the platform hash, `manualRetryCount > 0` and its
 *   resend time as `createdAt`, so the first is read through the partial
 *   index "EmailDelivery_platformRecipientHash_createdAt_idx" and the second
 *   through `[vendorId, trigger, createdAt]`. A per-vendor advisory lock,
 *   taken before the mailbox lock (the order is always vendor, then mailbox;
 *   registrations take only the mailbox lock), keeps concurrent resends to
 *   different mailboxes within the vendor's total.
 * - Recheck R-3: this is the only bounce / complaint check a verification
 *   e-mail ever gets: dispatch exempts verification e-mails from every
 *   suppression (`isSuppressionExempt`). It reads only this vendor's
 *   suppression list (rows are per vendor and recipient hash), so a bounce or
 *   complaint recorded under another vendor is not seen, nor is one that
 *   arrives between this check and the send. Unsubscribes do not stop it
 *   (any reason other than `recipient_request` does).
 * - The resent e-mail bypasses the cap but counts towards it, like the
 *   per-vendor first e-mail (it carries the platform hash from now on).
 * - The audit row holds ids and statuses only, never the address.
 *
 * READ COMMITTED on purpose (see lockVerificationRecipient); the compare-and-
 * set update keeps two concurrent clicks to one resend.
 */
export async function releaseRecipientLimitedVerification(input: {
  vendorId: string;
  deliveryId: string;
  actorId: string;
  actorLabel: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  now?: Date;
  database?: PrismaClient;
}): Promise<ReleaseRecipientLimitedVerificationResult> {
  const database = input.database ?? getDb();
  const now = input.now ?? new Date();
  const candidate = await database.emailDelivery.findFirst({
    where: { id: input.deliveryId, vendorId: input.vendorId },
    select: {
      id: true,
      vendorId: true,
      sourceLiveId: true,
      sourceFormSubmissionId: true,
      trigger: true,
      idempotencyKey: true,
      createdAt: true,
      status: true,
      lastErrorCode: true,
      manualRetryCount: true,
      recipientHash: true,
      payloadEncryptedEnvelope: true,
      updatedAt: true,
    },
  });
  if (!candidate) return { status: "missing" };
  if (!canReleaseRecipientLimitedVerification(candidate)) return { status: "ineligible" };
  const platformRecipientHash = createPlatformRecipientHash(
    revealEmailDeliveryPayload(candidate.payloadEncryptedEnvelope, { vendorId: candidate.vendorId, deliveryId: candidate.id }).recipientEmail,
  );
  const unchanged = {
    id: candidate.id,
    vendorId: input.vendorId,
    status: "suppressed",
    trigger: "form_submission_verification",
    lastErrorCode: REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE,
    manualRetryCount: 0,
    updatedAt: candidate.updatedAt,
  } satisfies Prisma.EmailDeliveryWhereInput;

  return database.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${RELEASE_VENDOR_LOCK_NAMESPACE + input.vendorId}, 0))`;
    await lockVerificationRecipient(tx, platformRecipientHash);
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60_000);
    const releasedToMailbox = await tx.emailDelivery.findMany({
      where: { platformRecipientHash, vendorId: input.vendorId, manualRetryCount: { gt: 0 }, createdAt: { gt: dayAgo } },
      select: { id: true },
      take: RECIPIENT_LIMIT_RELEASES_PER_MAILBOX_PER_VENDOR_DAILY,
    });
    if (releasedToMailbox.length >= RECIPIENT_LIMIT_RELEASES_PER_MAILBOX_PER_VENDOR_DAILY) {
      return { status: "recipient_release_limited" as const };
    }
    const releasedByVendor = await tx.emailDelivery.findMany({
      where: {
        vendorId: input.vendorId,
        trigger: "form_submission_verification",
        createdAt: { gt: dayAgo },
        manualRetryCount: { gt: 0 },
        platformRecipientHash: { not: null },
      },
      select: { id: true },
      take: RECIPIENT_LIMIT_RELEASES_PER_VENDOR_DAILY,
    });
    if (releasedByVendor.length >= RECIPIENT_LIMIT_RELEASES_PER_VENDOR_DAILY) {
      return { status: "vendor_release_limited" as const };
    }
    const suppression = await tx.emailSuppression.findUnique({
      where: { vendorId_recipientHash: { vendorId: input.vendorId, recipientHash: candidate.recipientHash } },
      select: { reason: true, resubscribedAt: true },
    });
    if (suppression && !suppression.resubscribedAt && suppression.reason !== EMAIL_SUPPRESSION_RECIPIENT_REQUEST_REASON) {
      return { status: "recipient_suppressed" as const };
    }

    if (!(await isCurrentEmailDeliverySnapshot(candidate, now, tx))) {
      // The registration was verified, replaced or has expired: the held-back
      // link would no longer work, so the row stops for good.
      const stale = await tx.emailDelivery.updateMany({
        where: unchanged,
        data: { status: "superseded", nextAttemptAt: null, claimedAt: null, lastErrorCode: "verification_superseded" },
      });
      if (stale.count !== 1) return { status: "conflict" as const };
      await tx.auditLog.create({
        data: {
          vendorId: input.vendorId,
          actorId: input.actorId,
          actorLabel: input.actorLabel,
          action: "email_delivery_retry_rejected_stale",
          targetType: "EmailDelivery",
          targetId: candidate.id,
          before: { status: candidate.status, errorCode: candidate.lastErrorCode },
          after: { status: "superseded" },
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
        },
      });
      return { status: "stale" as const };
    }

    const released = await tx.emailDelivery.updateMany({
      where: unchanged,
      data: {
        status: "queued",
        nextAttemptAt: now,
        claimedAt: null,
        failedAt: null,
        lastErrorCode: null,
        manualRetryCount: { increment: 1 },
        lastManualRetryAt: now,
        platformRecipientHash,
        // The cap counts rows by createdAt: this e-mail is queued now.
        createdAt: now,
      },
    });
    if (released.count !== 1) return { status: "conflict" as const };
    await tx.auditLog.create({
      data: {
        vendorId: input.vendorId,
        actorId: input.actorId,
        actorLabel: input.actorLabel,
        action: "email_delivery_recipient_limit_released",
        targetType: "EmailDelivery",
        targetId: candidate.id,
        before: { status: candidate.status, errorCode: candidate.lastErrorCode },
        after: { status: "queued", scheduledAt: now.toISOString() },
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
      },
    });
    return { status: "released" as const };
  });
}
