import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { writeAuditLog } from "@/lib/audit";
import { getDb } from "@/lib/db";
import { EMAIL_DELIVERY_LEASE_MS, EMAIL_DELIVERY_SENT_STATUSES, isEmailDeliverySentStatus } from "@/lib/email-delivery-status";
import { sendTransactionalEmail, TransactionalEmailError } from "@/lib/email";
import { richTextToEmailHtml, richTextToPlainText } from "@/lib/rich-text";
import {
  createEmailUnsubscribeUrl,
  createPlatformRecipientHash,
  protectEmailDeliveryPayload,
  revealEmailDeliveryPayload,
  type VendorEmailBrandSource,
} from "@/lib/email-delivery-pii";
import { hasOnlySupportedMessageTemplateVariables, renderMessageTemplate } from "@/lib/message-template";
import { createLiveViewerUrl } from "@/lib/live-public-url";
import { createLiveSessionSwitchToken, createLiveSessionSwitchUrl, LIVE_SESSION_SWITCH_TTL_SECONDS } from "@/lib/live-session-switch-token";
import { appendPersonalWatchLink, createLiveWatchLinkUrl } from "@/lib/live-watch-link-token";
import {
  EVERGREEN_ACTIVATION_SELECT,
  evergreenScheduleForLive,
  evergreenVideoDurationSeconds,
  isActiveEvergreenLive,
  type EvergreenActivationRecord,
} from "@/lib/evergreen-activation";
import { isFixedSessionLive } from "@/lib/live-fixed-sessions";
import { normalizeBlacklistIdentifier } from "@/lib/blacklist-identifiers";
import { isEmailBlacklistedForVendor } from "@/lib/email-blacklist";
import { STUDENT_PORTAL_CLOCK_SKEW_SECONDS } from "@/lib/student-portal-clock-skew";
import { safeRecipientNameOr } from "@/lib/safe-recipient-name";
import { stableLiveReminderDeliveryId } from "@/lib/live-reminder-delivery-identity";
// Values used at module load come from the dependency-free trigger module:
// delayed-step-runs.ts reaches this module again through the automation
// engine (delayed-step-runs -> automation-delayed-steps -> automation-workflow
// -> email-delivery-immediate -> email-delivery), so this module may be
// evaluated before delayed-step-runs.ts has finished; its functions are only
// called later.
import { AUTOMATION_EMAIL_TRIGGER, AUTOMATION_STEP_EMAIL_TRIGGER, DELAYED_STEP_EMAIL_TRIGGERS, SEQUENCE_EMAIL_TRIGGER } from "@/lib/automation-email-trigger";
import { captureOperationalError } from "@/lib/monitoring";
import { isTransientTransactionConflict, withSerializableRetry } from "@/lib/serializable-retry";
import {
  createFormSubmissionVerificationToken,
  createFormSubmissionVerificationUrl,
} from "@/lib/form-submission-verification";
import {
  postLiveFollowupIdempotencyPrefix,
  resolveLiveCompletionAt,
  resolvePostLiveDeliveryAt,
  rotatingPostLivePageSkip,
  stablePostLiveFollowupDeliveryId,
} from "@/lib/post-live-followup";
import {
  isCurrentLiveNotificationDeliverySnapshot,
  materializeLiveNotificationsForSubmission,
} from "@/lib/live-notification-delivery";
import { ACTIVE_VENDOR_RELATION, isVendorSuspendedById } from "@/lib/vendor-suspension-state";
import { ensureEmailUnsubscribeFooter, formatLiveStartAt } from "@/lib/email-delivery-format";
import {
  AUTOMATION_STEP_PURCHASED_SUPERSEDED_CODE,
  isAutomationStepEmailStoppedByPurchase,
  isCurrentAutomationStepEmailDelivery,
  isCurrentSequenceEmailDelivery,
  isSequenceEmailStoppedByPurchase,
  SEQUENCE_EMAIL_DISPATCH_LIMIT,
  SEQUENCE_PURCHASED_SUPERSEDED_CODE,
} from "@/lib/delayed-step-runs";
import {
  dailyLimitClass,
  dailyLimitDeferredCode,
  dailyLimitThreshold,
  dailyUsageWhere,
  EMAIL_DAILY_LIMIT_BACKLOG_BATCH,
  EMAIL_DAILY_LIMIT_DEFERRED_CODE,
  EMAIL_DAILY_LIMIT_DEFERRED_STATUS,
  EMAIL_DAILY_LIMIT_EXPIRING_TRIGGERS,
  EMAIL_DAILY_LIMIT_LOCK_NAMESPACE,
  EMAIL_DAILY_LIMIT_MARKETING_TRIGGERS,
  EMAIL_DAILY_LIMIT_SKIPPED_CODE,
  EMAIL_DAILY_LIMIT_SKIPPED_STATUS,
  EMAIL_MONTHLY_LIMIT_BACKLOG_BATCH,
  EMAIL_MONTHLY_LIMIT_DEFERRED_CODE,
  EMAIL_MONTHLY_LIMIT_DEFERRED_STATUS,
  EMAIL_MONTHLY_LIMIT_EXPIRED_CODE,
  EMAIL_MONTHLY_LIMIT_EXPIRED_STATUS,
  EMAIL_MONTHLY_LIMIT_HOLD_MAX_MS,
  EMAIL_MONTHLY_LIMIT_RESUMED_CODE,
  EMAIL_DELIVERY_DISPATCH_ROUTE_BUDGET_MS,
  emailDailyLimitPolicy,
  emailDeliveryBatchLimit,
  isMonthlyLimitHeldCode,
  LIMIT_BACKLOG_CODE_WHERE,
  type LimitRelease,
  limitReleaseAtClaim,
  limitReleasedCode,
  monthlyLimitDeferredCode,
  monthlyLimitResumedCode,
  monthlyLimitHeldSince,
  MonthlyEmailUsageRound,
  nextMonthlyLimitCheck,
  parseLimitReleasedCode,
  REGISTRATION_VERIFICATION_RECIPIENT_DAILY_LIMIT,
  REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT,
  REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE,
  taipeiDayWindow,
  underlyingDeliveryErrorCode,
} from "@/lib/email-delivery-limits";

const DELIVERY_LEASE_MS = EMAIL_DELIVERY_LEASE_MS;
const MAX_ATTEMPTS = 5;

export type RegistrationConfirmationInput = {
  vendorId: string;
  vendorName: string;
  liveId: string;
  liveSlug: string;
  liveTitle: string;
  formSubmissionId: string;
  recipientName: string;
  recipientEmail: string;
  liveScheduledAt: Date;
  /**
   * Overrides {{live_start_at}}. An evergreen Live passes the visitor's own
   * session time (or a neutral phrase) because scheduledAt is not their start.
   */
  liveStartAtText?: string;
  emailBrand?: VendorEmailBrandSource;
  template: {
    id: string;
    vendorId: string;
    channel: string;
    trigger: string;
    subject: string | null;
    body: string;
    isActive: boolean;
  } | null;
};

export type LiveReminderDeliveryInput = RegistrationConfirmationInput & {
  reminderOffsetMinutes: number;
  /** An active evergreen Live has no shared start, so no fixed-time reminder is scheduled. */
  evergreenActive?: boolean;
};

export type PostLiveFollowupDeliveryInput = RegistrationConfirmationInput & {
  rule: {
    id: string;
    vendorId: string;
    liveId: string;
    trigger: string;
    offsetMinutes: number;
    isActive: boolean;
  };
  streamMode: string;
  endedAt: Date | null;
  videoDurationSec: number | null;
  verificationStatus: string;
};

export type LiveReminderReconciliationGuard = {
  jobId: string;
  configDigest: string;
};

export type FormSubmissionVerificationDeliveryInput = {
  vendorId: string;
  vendorName: string;
  liveId: string | null;
  formSubmissionId: string;
  /** Never put in the e-mail (A2-13): the address is not confirmed yet. */
  recipientName: string;
  recipientEmail: string;
  verificationVersion: number;
  verificationExpiresAt: Date;
  emailBrand?: VendorEmailBrandSource;
};

function stableDeliveryId(input: Pick<RegistrationConfirmationInput, "vendorId" | "formSubmissionId"> & { templateId: string }) {
  const digest = createHash("sha256")
    .update(JSON.stringify([input.vendorId, input.formSubmissionId, input.templateId, "registration_confirmed"]))
    .digest("hex")
    .slice(0, 32);
  return `email_${digest}`;
}

/**
 * A confirmed registration must be actionable even when a merchant's custom
 * template forgot to insert {{live_url}}. This is intentionally limited to
 * the post-verification confirmation; reminders and follow-ups remain fully
 * merchant-authored apart from their mandatory unsubscribe footer.
 */
function ensureRegistrationLiveEntry(body: string, liveUrl: string) {
  const renderedBody = body.trim();
  if (renderedBody.includes(liveUrl)) return renderedBody;
  return [renderedBody, `直播入口：${liveUrl}`].filter(Boolean).join("\n\n");
}

function isUniqueConflict(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2002";
}

async function isCurrentReconciliationJob(
  tx: Prisma.TransactionClient,
  input: Pick<LiveReminderDeliveryInput, "vendorId" | "liveId">,
  guard: LiveReminderReconciliationGuard | undefined,
) {
  if (!guard) return true;
  const current = await tx.liveReminderReconciliationJob.findFirst({
    where: {
      id: guard.jobId,
      vendorId: input.vendorId,
      liveId: input.liveId,
      configDigest: guard.configDigest,
      lifecycle: "processing",
    },
    select: { id: true },
  });
  return Boolean(current);
}

/**
 * Creates one immutable delivery snapshot per registration/template pair.
 * Calling this again is safe and returns the already-created ledger row.
 */
export async function ensureRegistrationConfirmationDelivery(input: RegistrationConfirmationInput) {
  try {
    await materializeLiveNotificationsForSubmission({
      vendorId: input.vendorId,
      liveId: input.liveId,
      submissionId: input.formSubmissionId,
    });
  } catch (error) {
    reportDeliveryFailure(error, "verified_submission_materialize", "failed");
  }
  const template = input.template;
  if (
    !template?.isActive
    || template.vendorId !== input.vendorId
    || template.channel !== "email"
    || template.trigger !== "registration_confirmed"
    || !template.subject
    || !hasOnlySupportedMessageTemplateVariables(template.subject)
    || !hasOnlySupportedMessageTemplateVariables(template.body)
  ) {
    return { status: "not_configured" as const };
  }

  const db = getDb();
  const deliveryId = stableDeliveryId({
    vendorId: input.vendorId,
    formSubmissionId: input.formSubmissionId,
    templateId: template.id,
  });
  const unsubscribeUrl = createEmailUnsubscribeUrl(deliveryId);
  const variables = {
    name: input.recipientName,
    live_title: input.liveTitle,
    live_url: createLiveViewerUrl(input.liveSlug),
    live_start_at: input.liveStartAtText ?? formatLiveStartAt(input.liveScheduledAt),
    vendor_name: input.vendorName,
    unsubscribe_url: unsubscribeUrl,
  };
  const subject = renderMessageTemplate(template.subject, variables).replace(/\s+/gu, " ").trim();
  const body = ensureEmailUnsubscribeFooter(
    ensureRegistrationLiveEntry(renderMessageTemplate(template.body, variables), variables.live_url),
    unsubscribeUrl,
  );
  const protectedPayload = protectEmailDeliveryPayload({
    recipientEmail: input.recipientEmail,
    subject,
    body,
    brand: input.emailBrand,
  }, {
    vendorId: input.vendorId,
    deliveryId,
  });
  const suppression = await db.emailSuppression.findUnique({
    where: {
      vendorId_recipientHash: {
        vendorId: input.vendorId,
        recipientHash: protectedPayload.recipientHash,
      },
    },
    select: { id: true, resubscribedAt: true },
  });
  const isSuppressed = Boolean(suppression && !suppression.resubscribedAt);
  const idempotencyKey = `registration-confirmed/${deliveryId}`;

  try {
    const delivery = await db.emailDelivery.create({
      data: {
        id: deliveryId,
        vendorId: input.vendorId,
        sourceTemplateId: template.id,
        sourceLiveId: input.liveId,
        sourceFormSubmissionId: input.formSubmissionId,
        trigger: "registration_confirmed",
        ...protectedPayload,
        idempotencyKey,
        status: isSuppressed ? "suppressed" : "queued",
        maxAttempts: MAX_ATTEMPTS,
        nextAttemptAt: isSuppressed ? null : new Date(),
        lastErrorCode: isSuppressed ? "recipient_suppressed" : null,
      },
      select: { id: true, status: true },
    });
    return { status: delivery.status === "suppressed" ? "suppressed" as const : "queued" as const, deliveryId: delivery.id };
  } catch (error) {
    if (!isUniqueConflict(error)) throw error;
    const existing = await db.emailDelivery.findUnique({
      where: { id: deliveryId },
      select: { id: true, status: true },
    });
    if (!existing) throw error;
    return { status: "duplicate" as const, deliveryId: existing.id, deliveryStatus: existing.status };
  }
}

/**
 * Creates one scheduled reminder for a verified registration. A schedule or
 * offset change receives a new deterministic id and supersedes older unsent
 * reminders for the same registration.
 */
export async function ensureLiveReminderDelivery(
  input: LiveReminderDeliveryInput,
  now = new Date(),
  options: { reconciliationGuard?: LiveReminderReconciliationGuard } = {},
) {
  const template = input.template;
  if (
    !template?.isActive
    || template.vendorId !== input.vendorId
    || template.channel !== "email"
    || template.trigger !== "live_reminder"
    || !template.subject
    || !hasOnlySupportedMessageTemplateVariables(template.subject)
    || !hasOnlySupportedMessageTemplateVariables(template.body)
  ) {
    return { status: "not_configured" as const };
  }
  if (input.evergreenActive === true || input.liveScheduledAt <= now) return { status: "not_scheduled" as const };

  const reminderAt = new Date(input.liveScheduledAt.getTime() - input.reminderOffsetMinutes * 60_000);
  const nextAttemptAt = reminderAt > now ? reminderAt : now;
  const db = getDb();
  const deliveryId = stableLiveReminderDeliveryId({
    vendorId: input.vendorId,
    liveId: input.liveId,
    liveSlug: input.liveSlug,
    liveTitle: input.liveTitle,
    formSubmissionId: input.formSubmissionId,
    template: {
      id: template.id,
      subject: template.subject,
      body: template.body,
    },
    liveScheduledAt: input.liveScheduledAt,
    reminderOffsetMinutes: input.reminderOffsetMinutes,
  });
  const unsubscribeUrl = createEmailUnsubscribeUrl(deliveryId);
  const variables = {
    name: input.recipientName,
    live_title: input.liveTitle,
    live_url: createLiveViewerUrl(input.liveSlug),
    live_start_at: formatLiveStartAt(input.liveScheduledAt),
    vendor_name: input.vendorName,
    unsubscribe_url: unsubscribeUrl,
  };
  // Q-17: each registrant's own watch link, so watching on another device
  // than the one that confirmed the e-mail still counts as attendance.
  const personalWatchUrl = createLiveWatchLinkUrl({
    vendorId: input.vendorId,
    liveId: input.liveId,
    submissionId: input.formSubmissionId,
    sessionStartAt: input.liveScheduledAt,
  }, now);
  const protectedPayload = protectEmailDeliveryPayload({
    recipientEmail: input.recipientEmail,
    subject: renderMessageTemplate(template.subject, variables).replace(/\s+/gu, " ").trim(),
    body: ensureEmailUnsubscribeFooter(
      appendPersonalWatchLink(renderMessageTemplate(template.body, variables), personalWatchUrl),
      unsubscribeUrl,
    ),
    brand: input.emailBrand,
  }, {
    vendorId: input.vendorId,
    deliveryId,
  });
  const suppression = await db.emailSuppression.findUnique({
    where: {
      vendorId_recipientHash: {
        vendorId: input.vendorId,
        recipientHash: protectedPayload.recipientHash,
      },
    },
    select: { id: true, resubscribedAt: true },
  });
  const isSuppressed = Boolean(suppression && !suppression.resubscribedAt);
  const idempotencyKey = `live-reminder/${deliveryId}`;

  const supersedeOlderReminder: Prisma.EmailDeliveryUpdateManyArgs = {
    where: {
      vendorId: input.vendorId,
      sourceLiveId: input.liveId,
      sourceFormSubmissionId: input.formSubmissionId,
      trigger: "live_reminder",
      id: { not: deliveryId },
      status: { in: ["queued", "failed"] },
    },
    data: {
      status: "superseded",
      nextAttemptAt: null,
      claimedAt: null,
      lastErrorCode: "schedule_superseded",
    },
  };

  try {
    const delivery = await db.$transaction(async (tx) => {
      if (!await isCurrentReconciliationJob(tx, input, options.reconciliationGuard)) return null;
      await tx.emailDelivery.updateMany(supersedeOlderReminder);
      return tx.emailDelivery.create({
        data: {
          id: deliveryId,
          vendorId: input.vendorId,
          sourceTemplateId: template.id,
          sourceLiveId: input.liveId,
          sourceFormSubmissionId: input.formSubmissionId,
          trigger: "live_reminder",
          ...protectedPayload,
          idempotencyKey,
          status: isSuppressed ? "suppressed" : "queued",
          maxAttempts: MAX_ATTEMPTS,
          nextAttemptAt: isSuppressed ? null : nextAttemptAt,
          lastErrorCode: isSuppressed ? "recipient_suppressed" : null,
        },
        select: { id: true, status: true, nextAttemptAt: true },
      });
    }, { isolationLevel: "Serializable" });
    if (!delivery) return { status: "config_superseded" as const };
    return {
      status: delivery.status === "suppressed" ? "suppressed" as const : "scheduled" as const,
      deliveryId: delivery.id,
      nextAttemptAt: delivery.nextAttemptAt,
    };
  } catch (error) {
    if (!isUniqueConflict(error)) throw error;
    return db.$transaction(async (tx) => {
      if (!await isCurrentReconciliationJob(tx, input, options.reconciliationGuard)) {
        return { status: "config_superseded" as const };
      }
      const existing = await tx.emailDelivery.findUnique({
        where: { id: deliveryId },
        select: { id: true, status: true, nextAttemptAt: true, updatedAt: true },
      });
      if (!existing) throw error;

      if (existing.status === "superseded") {
        const claimed = await tx.emailDelivery.updateMany({
          where: {
            id: deliveryId,
            vendorId: input.vendorId,
            status: "superseded",
            updatedAt: existing.updatedAt,
          },
          data: {
            // The content rendered now, not the one stored when the row was
            // first queued (A2-13: a snapshot queued before a rendering fix
            // comes back with the fixed content). Same id, recipient and
            // unsubscribe link, so nothing else about the delivery changes.
            ...protectedPayload,
            status: isSuppressed ? "suppressed" : "queued",
            nextAttemptAt: isSuppressed ? null : nextAttemptAt,
            claimedAt: null,
            failedAt: null,
            lastErrorCode: isSuppressed ? "recipient_suppressed" : null,
          },
        });
        if (claimed.count === 1) {
          await tx.emailDelivery.updateMany(supersedeOlderReminder);
          return {
            status: isSuppressed ? "suppressed" as const : "reactivated" as const,
            deliveryId: existing.id,
            nextAttemptAt: isSuppressed ? null : nextAttemptAt,
          };
        }
      }

      await tx.emailDelivery.updateMany(supersedeOlderReminder);
      return {
        status: "duplicate" as const,
        deliveryId: existing.id,
        deliveryStatus: existing.status,
        nextAttemptAt: existing.nextAttemptAt,
      };
    }, { isolationLevel: "Serializable" });
  }
}

/** Queues one post-live snapshot for one verified registration and rule revision. */
export async function ensurePostLiveFollowupDelivery(
  input: PostLiveFollowupDeliveryInput,
  now = new Date(),
) {
  const template = input.template;
  const rule = input.rule;
  if (
    input.verificationStatus !== "VERIFIED"
    || !rule.isActive
    || rule.vendorId !== input.vendorId
    || rule.liveId !== input.liveId
    || rule.trigger !== "post_live_followup"
    || !template?.isActive
    || template.vendorId !== input.vendorId
    || template.channel !== "email"
    || template.trigger !== "post_live_followup"
    || !template.subject
    || !hasOnlySupportedMessageTemplateVariables(template.subject)
    || !hasOnlySupportedMessageTemplateVariables(template.body)
  ) return { status: "not_configured" as const };

  const completionAt = resolveLiveCompletionAt({
    streamMode: input.streamMode,
    scheduledAt: input.liveScheduledAt,
    endedAt: input.endedAt,
    videoDurationSec: input.videoDurationSec,
  });
  const deliveryAt = resolvePostLiveDeliveryAt({
    streamMode: input.streamMode,
    scheduledAt: input.liveScheduledAt,
    endedAt: input.endedAt,
    videoDurationSec: input.videoDurationSec,
  }, rule.offsetMinutes);
  if (!completionAt || !deliveryAt || deliveryAt > now) return { status: "not_due" as const };
  // The send-time guard rejects an address it cannot normalize, so a row for
  // it could never be sent; skip it here (as the guard does) instead of
  // queuing it, or of failing the whole run while building its payload.
  const normalizedEmail = normalizeBlacklistIdentifier("email", input.recipientEmail);
  if (!normalizedEmail) return { status: "not_configured" as const };

  const deliveryId = stablePostLiveFollowupDeliveryId({
    vendorId: input.vendorId,
    liveId: input.liveId,
    liveSlug: input.liveSlug,
    liveTitle: input.liveTitle,
    liveScheduledAt: input.liveScheduledAt,
    formSubmissionId: input.formSubmissionId,
    ruleId: rule.id,
    offsetMinutes: rule.offsetMinutes,
    completionAt,
    template: { id: template.id, subject: template.subject, body: template.body },
  });
  const variables = {
    name: input.recipientName,
    live_title: input.liveTitle,
    live_url: createLiveViewerUrl(input.liveSlug),
    live_start_at: formatLiveStartAt(input.liveScheduledAt),
    vendor_name: input.vendorName,
    unsubscribe_url: createEmailUnsubscribeUrl(deliveryId),
  };
  const protectedPayload = protectEmailDeliveryPayload({
    recipientEmail: input.recipientEmail,
    subject: renderMessageTemplate(template.subject, variables).replace(/\s+/gu, " ").trim(),
    body: ensureEmailUnsubscribeFooter(renderMessageTemplate(template.body, variables), variables.unsubscribe_url),
    brand: input.emailBrand,
  }, { vendorId: input.vendorId, deliveryId });
  const db = getDb();
  const [suppression, blacklist] = await Promise.all([
    db.emailSuppression.findUnique({
      where: {
        vendorId_recipientHash: {
          vendorId: input.vendorId,
          recipientHash: protectedPayload.recipientHash,
        },
      },
      select: { id: true, resubscribedAt: true },
    }),
    db.blacklist.findFirst({
      where: {
        vendorId: input.vendorId,
        identifierType: "email",
        identifier: normalizedEmail,
        isActive: true,
        unblockedAt: null,
      },
      select: { id: true },
    }),
  ]);
  const isSuppressed = Boolean(suppression && !suppression.resubscribedAt);
  const isBlacklisted = Boolean(blacklist);
  const idempotencyPrefix = postLiveFollowupIdempotencyPrefix(rule.id);
  const idempotencyKey = `${idempotencyPrefix}${deliveryId}`;
  // A revision of this rule that reached, or is being handed to, the provider.
  // Either one means the recipient gets (or got) this follow-up, so no other
  // revision may be created or reactivated next to it.
  const sentOrSendingRevision: Prisma.EmailDeliveryWhereInput = {
    vendorId: input.vendorId,
    sourceLiveId: input.liveId,
    sourceFormSubmissionId: input.formSubmissionId,
    trigger: "post_live_followup",
    idempotencyKey: { startsWith: idempotencyPrefix },
    // WO-D4: a provider outcome (delivered, bounced, ...) also means it was sent.
    status: { in: [...EMAIL_DELIVERY_SENT_STATUSES, "sending"] },
  };
  const supersedeOlder: Prisma.EmailDeliveryUpdateManyArgs = {
    where: {
      vendorId: input.vendorId,
      sourceLiveId: input.liveId,
      sourceFormSubmissionId: input.formSubmissionId,
      trigger: "post_live_followup",
      id: { not: deliveryId },
      idempotencyKey: { startsWith: idempotencyPrefix },
      status: { in: ["queued", "failed"] },
    },
    data: {
      status: "superseded",
      nextAttemptAt: null,
      claimedAt: null,
      lastErrorCode: "config_superseded",
    },
  };

  try {
    const delivery = await db.$transaction(async (tx) => {
      const alreadySent = await tx.emailDelivery.findFirst({ where: sentOrSendingRevision, select: { id: true } });
      if (alreadySent) return { id: alreadySent.id, status: "sent", nextAttemptAt: null };
      await tx.emailDelivery.updateMany(supersedeOlder);
      return tx.emailDelivery.create({
        data: {
          id: deliveryId,
          vendorId: input.vendorId,
          sourceTemplateId: template.id,
          sourceLiveId: input.liveId,
          sourceFormSubmissionId: input.formSubmissionId,
          trigger: "post_live_followup",
          ...protectedPayload,
          idempotencyKey,
          status: isSuppressed || isBlacklisted ? "suppressed" : "queued",
          maxAttempts: MAX_ATTEMPTS,
          nextAttemptAt: isSuppressed || isBlacklisted ? null : now,
          lastErrorCode: isBlacklisted ? "recipient_blacklisted" : isSuppressed ? "recipient_suppressed" : null,
        },
        select: { id: true, status: true, nextAttemptAt: true },
      });
    }, { isolationLevel: "Serializable" });
    return {
      status: isEmailDeliverySentStatus(delivery.status)
        ? "already_sent" as const
        : delivery.status === "suppressed" ? "suppressed" as const : "queued" as const,
      deliveryId: delivery.id,
      nextAttemptAt: delivery.nextAttemptAt,
    };
  } catch (error) {
    if (!isUniqueConflict(error)) throw error;
    // The same revision already exists. If it was superseded (e.g. evergreen
    // was switched on and then off again) and nothing under this rule reached
    // the recipient, bring it back with a freshly encrypted payload, like
    // before_live / during_live do; otherwise it is a plain duplicate.
    return db.$transaction(async (tx) => {
      const existing = await tx.emailDelivery.findFirst({
        where: {
          id: deliveryId,
          vendorId: input.vendorId,
          sourceLiveId: input.liveId,
          sourceFormSubmissionId: input.formSubmissionId,
          trigger: "post_live_followup",
          idempotencyKey,
        },
        select: { id: true, status: true, nextAttemptAt: true, updatedAt: true },
      });
      if (!existing) throw error;
      const duplicate = {
        status: "duplicate" as const,
        deliveryId: existing.id,
        deliveryStatus: existing.status,
        nextAttemptAt: existing.nextAttemptAt,
      };
      if (existing.status !== "superseded") return duplicate;
      const alreadySent = await tx.emailDelivery.findFirst({ where: sentOrSendingRevision, select: { id: true } });
      if (alreadySent) return { status: "already_sent" as const, deliveryId: alreadySent.id, nextAttemptAt: null };
      const blocked = isSuppressed || isBlacklisted;
      const reactivated = await tx.emailDelivery.updateMany({
        where: { id: existing.id, vendorId: input.vendorId, status: "superseded", updatedAt: existing.updatedAt },
        data: {
          sourceTemplateId: template.id,
          ...protectedPayload,
          status: blocked ? "suppressed" : "queued",
          attemptCount: 0,
          nextAttemptAt: blocked ? null : now,
          claimedAt: null,
          failedAt: null,
          lastErrorCode: isBlacklisted ? "recipient_blacklisted" : isSuppressed ? "recipient_suppressed" : null,
        },
      });
      if (reactivated.count !== 1) return duplicate;
      await tx.emailDelivery.updateMany(supersedeOlder);
      return {
        status: blocked ? "suppressed" as const : "reactivated" as const,
        deliveryId: existing.id,
        nextAttemptAt: blocked ? null : now,
      };
    }, { isolationLevel: "Serializable" });
  }
}

/**
 * Latest session start whose follow-up is due now: start + video length +
 * rule offset <= now. Null when the length is unknown (no follow-up can be due).
 */
function fixedSessionPostLiveCutoff(
  live: { status: string; endedAt: Date | null; video: { durationSec: number | null } | null },
  offsetMinutes: number,
  now: Date,
) {
  const durationSec = live.video?.durationSec ?? null;
  if (!durationSec || durationSec <= 0 || !Number.isInteger(offsetMinutes) || offsetMinutes < 0 || offsetMinutes > 10_080) return null;
  const due = now.getTime() - durationSec * 1_000 - offsetMinutes * 60_000;
  const playedUntil = fixedSessionPlayedUntil(live, durationSec);
  if (playedUntil === null) return null;
  return new Date(Math.min(due, playedUntil));
}

/**
 * m-F rule: a fixed session gets a follow-up only if it actually played to
 * its end. A Live taken back to draft played nothing further; a Live the
 * merchant ended played only the sessions that had finished by `endedAt`.
 * Returns the latest session start that qualifies (exclusive of later
 * sessions), +Infinity while the Live is still running, or null for none.
 */
function fixedSessionPlayedUntil(live: { status: string; endedAt: Date | null }, durationSec: number) {
  if (live.status === "scheduled" || live.status === "live") return Number.POSITIVE_INFINITY;
  if (live.status === "ended" && live.endedAt) return live.endedAt.getTime() - durationSec * 1_000;
  return null;
}

/**
 * How far back the job looks for evergreen sessions whose follow-up is due.
 * An evergreen Live runs forever, so without a lower bound the rows scanned
 * per rule would grow without limit. A follow-up more than 72 hours overdue
 * (for example after a long job outage, or a session recorded long after it
 * ended) is deliberately not sent late.
 */
export const EVERGREEN_FOLLOWUP_LOOKBACK_MS = 72 * 60 * 60 * 1_000;

/**
 * Latest evergreen session start whose follow-up is due now (start + video
 * length + rule offset <= now), or null when the length or offset is unusable.
 */
function evergreenPostLiveCutoff(durationSec: number | null | undefined, offsetMinutes: number, now: Date) {
  const duration = evergreenVideoDurationSeconds(durationSec);
  if (!duration || !Number.isInteger(offsetMinutes) || offsetMinutes < 0 || offsetMinutes > 10_080) return null;
  return new Date(now.getTime() - duration * 1_000 - offsetMinutes * 60_000);
}

type PostLiveFollowupRule = Prisma.LiveNotificationRuleGetPayload<{
  include: { messageTemplate: true; live: { include: { vendor: true; video: true } } };
}>;

type DueEvergreenAssignment = {
  id: string;
  sessionStartAt: Date;
  formSubmissionId: string;
  name: string;
  email: string;
  verificationStatus: string;
};

const utcTimestamp = (value: Date) => Prisma.sql`(${value.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

/**
 * One keyset page of due assignments that still need a follow-up under this
 * rule: the registration is VERIFIED and of this Live and vendor, the session
 * start lies in (lowerBound, dueBefore], and the registrant has no
 * EmailDelivery of this rule that is not `superseded` (queued, sending, sent,
 * failed or suppressed). Rows already handled are therefore never revisited,
 * and a row comes back only after its delivery was superseded (send-time
 * guard, template edit, settings re-save), when a new revision may be due.
 * The NOT EXISTS uses EmailDelivery(vendorId, sourceFormSubmissionId).
 */
function dueEvergreenAssignments(input: {
  vendorId: string;
  liveId: string;
  ruleId: string;
  lowerBound: Date;
  dueBefore: Date;
  after: { sessionStartAt: Date; id: string } | null;
  take: number;
}) {
  const idempotencyPrefix = postLiveFollowupIdempotencyPrefix(input.ruleId);
  const cursor = input.after
    ? Prisma.sql`AND (assignment."sessionStartAt", assignment."id") > (${utcTimestamp(input.after.sessionStartAt)}, ${input.after.id})`
    : Prisma.empty;
  return getDb().$queryRaw<DueEvergreenAssignment[]>`
    SELECT
      assignment."id",
      assignment."sessionStartAt",
      submission."id" AS "formSubmissionId",
      submission."name",
      submission."email",
      submission."verificationStatus"::text AS "verificationStatus"
    FROM "EvergreenSessionAssignment" AS assignment
    INNER JOIN "FormSubmission" AS submission
      ON submission."id" = assignment."formSubmissionId" AND submission."liveId" = assignment."liveId"
    INNER JOIN "RegistrationForm" AS form ON form."id" = submission."formId"
    WHERE assignment."vendorId" = ${input.vendorId}
      AND assignment."liveId" = ${input.liveId}
      AND assignment."sessionStartAt" > ${utcTimestamp(input.lowerBound)}
      AND assignment."sessionStartAt" <= ${utcTimestamp(input.dueBefore)}
      AND submission."verificationStatus" = 'VERIFIED'
      AND form."vendorId" = ${input.vendorId}
      ${cursor}
      AND NOT EXISTS (
        SELECT 1 FROM "EmailDelivery" AS delivery
        WHERE delivery."vendorId" = ${input.vendorId}
          AND delivery."sourceFormSubmissionId" = assignment."formSubmissionId"
          AND delivery."sourceLiveId" = ${input.liveId}
          AND delivery."trigger" = 'post_live_followup'
          AND starts_with(delivery."idempotencyKey", ${idempotencyPrefix})
          AND delivery."status" <> 'superseded'
      )
    ORDER BY assignment."sessionStartAt" ASC, assignment."id" ASC
    LIMIT ${input.take}`;
}

/**
 * One recipient's follow-up must not stop the others. Its Serializable
 * transactions can abort with a PostgreSQL serialization failure or deadlock
 * (P2034, or P2010 carrying 40001 / 40P01) when another worker touches the same
 * rows. Re-running the whole call is safe: the delivery id and idempotency key
 * are deterministic and the transaction rechecks sent/sending revisions, so a
 * retry never queues a second e-mail. After the last attempt the recipient is
 * reported as `conflict` (nothing was written; the next run tries again) and
 * the run goes on. Any other error is a real bug and still propagates.
 */
const POST_LIVE_FOLLOWUP_RETRY = { attempts: 3, retryOn: isTransientTransactionConflict } as const;

async function ensurePostLiveFollowupDeliveryIsolated(
  input: PostLiveFollowupDeliveryInput,
  now: Date,
): Promise<{ status: string }> {
  try {
    return await withSerializableRetry(() => ensurePostLiveFollowupDelivery(input, now), POST_LIVE_FOLLOWUP_RETRY);
  } catch (error) {
    if (!isTransientTransactionConflict(error)) throw error;
    try {
      captureOperationalError(error, { source: "post_live_followup", operation: "ensure_delivery", status: "conflict" });
    } catch {
      // Monitoring must never change the job outcome.
    }
    return { status: "conflict" };
  }
}

/**
 * Queues the follow-ups of one rule on an active per-visitor evergreen Live:
 * one per VERIFIED registrant whose recorded session (EvergreenSessionAssignment)
 * ended at least the rule offset ago, within the look-back window, oldest
 * session first. Up to `recipientLimit` registrants are handed to
 * ensurePostLiveFollowupDelivery per run; an address that can never be sent
 * to (ensure would answer not_configured and write nothing) is skipped without
 * using the limit, so it cannot hold back the registrants after it.
 */
async function queueEvergreenPostLiveFollowups(rule: PostLiveFollowupRule, now: Date, recipientLimit: number) {
  const live = rule.live;
  const results: Array<{ status: string }> = [];
  const dueBefore = evergreenPostLiveCutoff(live.video?.durationSec, rule.offsetMinutes, now);
  if (!dueBefore) return [{ status: "not_scheduled" }];
  // The schedule fingerprint is deliberately not checked: a session
  // assigned before the merchant changed the schedule still happened (the
  // visitor may have watched it), so its follow-up keeps its recorded time.
  const lowerBound = new Date(dueBefore.getTime() - EVERGREEN_FOLLOWUP_LOOKBACK_MS);
  let after: DueEvergreenAssignment | null = null;
  let handed = 0;
  while (handed < recipientLimit) {
    const page: DueEvergreenAssignment[] = await dueEvergreenAssignments({
      vendorId: rule.vendorId, liveId: live.id, ruleId: rule.id, lowerBound, dueBefore, after, take: recipientLimit,
    });
    for (const assignment of page) {
      after = assignment;
      if (handed >= recipientLimit) break;
      if (!normalizeBlacklistIdentifier("email", assignment.email)) continue;
      handed += 1;
      const result = await ensurePostLiveFollowupDeliveryIsolated({
        vendorId: rule.vendorId,
        vendorName: live.vendor.name,
        liveId: live.id,
        liveSlug: live.slug,
        liveTitle: live.title,
        formSubmissionId: assignment.formSubmissionId,
        recipientName: assignment.name,
        recipientEmail: assignment.email,
        liveScheduledAt: assignment.sessionStartAt,
        template: rule.messageTemplate,
        rule,
        streamMode: "vod",
        endedAt: null,
        videoDurationSec: live.video?.durationSec ?? null,
        verificationStatus: assignment.verificationStatus,
        emailBrand: {
          senderName: live.vendor.senderName,
          supportEmail: live.vendor.supportEmail,
          contactUrl: live.vendor.contactUrl,
        },
      }, now);
      results.push({ status: result.status });
      // With a sendable address, not_configured means the rule or template
      // itself is unusable: every other row would answer the same.
      if (result.status === "not_configured") return results;
    }
    if (page.length < recipientLimit) break;
  }
  return results;
}

/**
 * The single start every registrant of this Live shares, or null when each
 * registrant has their own (an active evergreen Live without a merchant
 * anchor). With a merchant anchor (evergreenSessionStartAt) an evergreen Live
 * is one fixed session at the CURRENT anchor; otherwise the Live's own
 * scheduledAt lifecycle applies.
 */
function sharedPostLiveSchedule(
  live: EvergreenActivationRecord & { scheduledAt: Date; endedAt: Date | null; streamMode: string },
  vendorTimezone: string | null | undefined,
  now: Date,
): SharedPostLiveSchedule | null {
  const evergreen = evergreenScheduleForLive(live, vendorTimezone, now);
  if (evergreen?.sharedStartAt) {
    return { streamMode: "vod", scheduledAt: evergreen.sharedStartAt, endedAt: null, watchedSince: evergreen.sharedStartAt };
  }
  if (evergreen) return null;
  // A Live that is flagged evergreen but no longer active (ended, taken back
  // to draft, ...) keeps its original scheduledAt lifecycle (#582), now for
  // registrants who watched only (A4-02). A Live never flagged evergreen, and
  // a fixed-session Live, keep following up every verified registrant.
  const wasEvergreen = live.isEvergreen === true && !isFixedSessionLive(live);
  return {
    streamMode: live.streamMode,
    scheduledAt: live.scheduledAt,
    endedAt: live.endedAt,
    ...(wasEvergreen ? { watchedSince: EVERGREEN_ANY_ADMISSION } : {}),
  };
}

/**
 * Q-17 / A4-02: on an evergreen Live every follow-up goes only to registrants
 * who watched. The per-visitor mode reads EvergreenSessionAssignment (written
 * when a verified browser opens the viewer page); the shared-start and
 * after-evergreen paths have no such row, so they read the admission record
 * LiveRegistrationAttendance (written by /api/live-admission, which also
 * covers the personal watch link). `watchedSince` is the earliest
 * `lastAdmittedAt` that counts: the shared start (the session or its replay),
 * or EVERGREEN_ANY_ADMISSION (any admission) once evergreen has ended.
 */
const EVERGREEN_ANY_ADMISSION = null;

type SharedPostLiveSchedule = {
  streamMode: string;
  scheduledAt: Date;
  endedAt: Date | null;
  watchedSince?: Date | null;
};

/** Skip reason reported (never stored) for a registrant of an evergreen Live who has no admission record. */
export const POST_LIVE_FOLLOWUP_NOT_WATCHED = "not_watched";

/** Prisma filter: the registration was admitted to play this Live at or after `since` (any time when null). */
function watchedAttendanceFilter(vendorId: string, liveId: string, since: Date | null) {
  return {
    registrationAttendances: {
      some: { vendorId, liveId, ...(since ? { lastAdmittedAt: { gte: since } } : {}) },
    },
  } satisfies Prisma.FormSubmissionWhereInput;
}

export async function processDuePostLiveFollowups(
  /** `vendorId` scopes one run to a single tenant (tests, operations); the job runs unscoped. */
  options: { now?: Date; ruleLimit?: number; recipientLimitPerRule?: number; vendorId?: string } = {},
) {
  const now = options.now ?? new Date();
  const ruleLimit = Math.min(Math.max(options.ruleLimit ?? 20, 1), 50);
  const recipientLimit = Math.min(Math.max(options.recipientLimitPerRule ?? 100, 1), 250);
  const db = getDb();
  const ruleWhere = {
    ...(options.vendorId ? { vendorId: options.vendorId } : {}),
    trigger: "post_live_followup",
    isActive: true,
  } as const;
  const ruleCount = await db.liveNotificationRule.count({ where: ruleWhere });
  const rules = await db.liveNotificationRule.findMany({
    where: ruleWhere,
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    skip: rotatingPostLivePageSkip(ruleCount, ruleLimit, now),
    take: ruleLimit,
    include: {
      messageTemplate: true,
      live: { include: { vendor: true, video: true } },
    },
  });
  const results: Array<{ status: string }> = [];

  for (const rule of rules) {
    const live = rule.live;
    // An active evergreen Live gives every visitor their own session, so the
    // shared scheduledAt says nothing about when a registrant's webinar ends.
    // Each VERIFIED registrant whose session was recorded
    // (EvergreenSessionAssignment) is followed up after that session, like a
    // fixed session; registrants without a recorded session get nothing while
    // evergreen stays active. With a merchant anchor every registrant shares
    // one session, so the regular path below runs on the current anchor.
    const shared = sharedPostLiveSchedule(live, live.vendor.timezone, now);
    if (!shared) {
      results.push(...await queueEvergreenPostLiveFollowups(rule, now, recipientLimit));
      continue;
    }
    const fixedSessionsDueBefore = isFixedSessionLive(live)
      ? fixedSessionPostLiveCutoff(live, rule.offsetMinutes, now)
      : null;
    const deliveryAt = isFixedSessionLive(live) ? null : resolvePostLiveDeliveryAt({
      ...shared,
      videoDurationSec: live.video?.durationSec ?? null,
    }, rule.offsetMinutes);
    if (isFixedSessionLive(live) ? !fixedSessionsDueBefore : !deliveryAt || deliveryAt > now) {
      results.push({ status: "not_due" });
      continue;
    }
    // A fixed-session Live (指定場次) follows up each registrant after their own
    // session; cancelled sessions and registrants without one are skipped.
    const submissionWhere: Prisma.FormSubmissionWhereInput = {
      liveId: live.id,
      verificationStatus: "VERIFIED" as const,
      form: { vendorId: rule.vendorId },
      ...(fixedSessionsDueBefore
        ? { liveSession: { is: { vendorId: rule.vendorId, liveId: live.id, status: { not: "cancelled" }, startAt: { lte: fixedSessionsDueBefore } } } }
        : {}),
    };
    // Evergreen shared start / after evergreen (Q-17, A4-02): only registrants
    // with an admission record are followed up. The others are reported as
    // `not_watched` (one entry each, up to the per-rule limit) and nothing is
    // queued, so they never use up the limit of those who did watch.
    if (shared.watchedSince !== undefined) {
      const watched = watchedAttendanceFilter(rule.vendorId, live.id, shared.watchedSince);
      const unwatched = await db.formSubmission.count({
        where: { ...submissionWhere, NOT: watched },
      });
      for (let skipped = 0; skipped < Math.min(unwatched, recipientLimit); skipped += 1) {
        results.push({ status: POST_LIVE_FOLLOWUP_NOT_WATCHED });
      }
      submissionWhere.AND = [watched];
    }
    const submissionCount = await db.formSubmission.count({ where: submissionWhere });
    const submissions = await db.formSubmission.findMany({
      where: submissionWhere,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      skip: rotatingPostLivePageSkip(submissionCount, recipientLimit, now),
      take: recipientLimit,
      select: { id: true, name: true, email: true, verificationStatus: true, liveSession: { select: { startAt: true } } },
    });
    for (const submission of submissions) {
      const sessionStartAt = fixedSessionsDueBefore ? submission.liveSession?.startAt ?? null : null;
      if (fixedSessionsDueBefore && !sessionStartAt) continue;
      const result = await ensurePostLiveFollowupDeliveryIsolated({
        vendorId: rule.vendorId,
        vendorName: live.vendor.name,
        liveId: live.id,
        liveSlug: live.slug,
        liveTitle: live.title,
        formSubmissionId: submission.id,
        recipientName: submission.name,
        recipientEmail: submission.email,
        liveScheduledAt: sessionStartAt ?? shared.scheduledAt,
        template: rule.messageTemplate,
        rule,
        streamMode: sessionStartAt ? "vod" : shared.streamMode,
        endedAt: sessionStartAt ? null : shared.endedAt,
        videoDurationSec: live.video?.durationSec ?? null,
        verificationStatus: submission.verificationStatus,
        emailBrand: {
          senderName: live.vendor.senderName,
          supportEmail: live.vendor.supportEmail,
          contactUrl: live.vendor.contactUrl,
        },
      }, now);
      results.push({ status: result.status });
    }
  }
  return results;
}

function stableVerificationDeliveryId(input: Pick<
  FormSubmissionVerificationDeliveryInput,
  "vendorId" | "formSubmissionId" | "verificationVersion"
>) {
  const digest = createHash("sha256")
    .update(JSON.stringify([
      input.vendorId,
      input.formSubmissionId,
      input.verificationVersion,
      "form_submission_verification",
    ]))
    .digest("hex")
    .slice(0, 32);
  return `email_${digest}`;
}

/** One line of the vendor's own text (Live title, vendor name); never used for a recipient's name. */
function safeDisplayText(value: string, fallback: string) {
  const normalized = value.replace(/\s+/gu, " ").trim();
  return normalized ? normalized.slice(0, 160) : fallback;
}

/** The greeting of a platform-written notice when the recipient's own name cannot be used. */
const SYSTEM_NOTICE_GREETING = "您好";

/**
 * Queues one platform-owned ownership verification email. The raw token only
 * exists inside the encrypted delivery envelope and is never stored in a
 * searchable database column or monitoring context.
 *
 * A7-02 (SEC-09): over the per-mailbox cap the row is still written, as
 * `suppressed` / REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE (the merchant's
 * delivery log shows why), and the result is `recipient_limited`; the caller
 * answers the registration exactly as if the e-mail had been queued.
 *
 * A7-02 review M-1 (A): each vendor may still queue one verification e-mail
 * per mailbox in any 24 hours over the cap, so someone spraying an address
 * across many vendors cannot stop a real registrant's e-mail elsewhere. That
 * e-mail still carries the hash and counts towards the cap.
 */
export async function ensureFormSubmissionVerificationDelivery(
  input: FormSubmissionVerificationDeliveryInput,
  now = new Date(),
) {
  const db = getDb();
  const deliveryId = stableVerificationDeliveryId(input);
  const token = createFormSubmissionVerificationToken({
    submissionId: input.formSubmissionId,
    expiresAt: input.verificationExpiresAt,
    version: input.verificationVersion,
  });
  const verificationUrl = createFormSubmissionVerificationUrl(token);
  // A2-13 (#670 review MINOR-1): this goes to an address nobody has confirmed
  // yet, typed by whoever filled in the form, so the name typed with it is
  // never put in: every verification e-mail opens with the same greeting.
  // `input.recipientName` is deliberately unused.
  const vendorName = safeDisplayText(input.vendorName, "活動主辦單位");
  const protectedPayload = protectEmailDeliveryPayload({
    recipientEmail: input.recipientEmail,
    subject: `請確認 ${vendorName} 的報名 Email`,
    body: `${SYSTEM_NOTICE_GREETING}：\n\n請開啟以下連結，並在頁面上按下確認，完成 Email 驗證：\n${verificationUrl}\n\n連結將於 48 小時後失效。如果不是你本人送出，可以忽略這封信。`,
    brand: input.emailBrand,
  }, {
    vendorId: input.vendorId,
    deliveryId,
  });
  // 使用者主動要求的驗證信不受行銷退訂影響；寄送時仍檢查期限與版本。
  const idempotencyKey = `form-submission-verification/${deliveryId}`;
  // A7-02 (SEC-09): one cap per mailbox across every vendor (see
  // REGISTRATION_VERIFICATION_RECIPIENT_*); the address is never stored in clear.
  const platformRecipientHash = createPlatformRecipientHash(input.recipientEmail);

  try {
    return await db.$transaction(async (tx) => {
      // Serializes this mailbox only, so two concurrent registrations cannot
      // both take its last slot. One delivery id always belongs to one
      // mailbox, so a concurrent duplicate of this delivery waits here too.
      await lockVerificationRecipient(tx, platformRecipientHash);
      const existing = await tx.emailDelivery.findUnique({
        where: { id: deliveryId },
        select: { id: true, vendorId: true, status: true, lastErrorCode: true },
      });
      if (existing) {
        // The cap held this e-mail back earlier: the registrant submitting
        // again sends it, once the mailbox is under the cap.
        if (
          existing.vendorId === input.vendorId
          && existing.status === "suppressed"
          && existing.lastErrorCode === REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE
          && !await verificationRecipientCapReached(tx, platformRecipientHash, input.vendorId, now)
        ) {
          const released = await tx.emailDelivery.updateMany({
            where: { id: deliveryId, vendorId: input.vendorId, status: "suppressed", lastErrorCode: REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE },
            // createdAt moves to now: the cap counts rows by it, and this
            // e-mail is queued now (its old time would let it escape the count).
            data: { status: "queued", nextAttemptAt: now, lastErrorCode: null, platformRecipientHash, createdAt: now },
          });
          if (released.count === 1) return { status: "queued" as const, deliveryId };
        }
        return { status: "duplicate" as const, deliveryId: existing.id, deliveryStatus: existing.status };
      }
      const capped = await verificationRecipientCapReached(tx, platformRecipientHash, input.vendorId, now);
      const delivery = await tx.emailDelivery.create({
        data: {
          id: deliveryId,
          vendorId: input.vendorId,
          sourceTemplateId: "system_form_submission_verification_v1",
          sourceLiveId: input.liveId,
          sourceFormSubmissionId: input.formSubmissionId,
          trigger: "form_submission_verification",
          ...protectedPayload,
          idempotencyKey,
          status: capped ? "suppressed" : "queued",
          maxAttempts: MAX_ATTEMPTS,
          nextAttemptAt: capped ? null : now,
          lastErrorCode: capped ? REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE : null,
          // Only e-mails actually queued carry the hash, so the rows the cap
          // reads per mailbox stay bounded (the daily limit, plus at most one
          // per vendor and the merchants' one-time resends), however many
          // held-back attempts someone makes.
          platformRecipientHash: capped ? null : platformRecipientHash,
          // The same clock as the cap.
          createdAt: now,
        },
        select: { id: true },
      });
      return { status: capped ? "recipient_limited" as const : "queued" as const, deliveryId: delivery.id };
    });
  } catch (error) {
    if (!isUniqueConflict(error)) throw error;
    const existing = await db.emailDelivery.findUnique({
      where: { id: deliveryId },
      select: { id: true, status: true },
    });
    if (!existing) throw error;
    return { status: "duplicate" as const, deliveryId: existing.id, deliveryStatus: existing.status };
  }
}

const VERIFICATION_RECIPIENT_LOCK_NAMESPACE = "registration-verification-recipient:";
const HOUR_MS = 60 * 60_000;

/**
 * A7-02: serializes every change to one mailbox's verification e-mail count
 * until the transaction ends. Must be the first statement of a READ COMMITTED
 * transaction (Prisma's default here); 不可改成更高隔離層級. Under REPEATABLE
 * READ or SERIALIZABLE the snapshot is taken when this statement starts,
 * before the lock is granted, so the count read after it would miss the rows
 * the previous lock holder just committed and two registrations could share
 * the last slot.
 */
export async function lockVerificationRecipient(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  platformRecipientHash: string,
) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${VERIFICATION_RECIPIENT_LOCK_NAMESPACE + platformRecipientHash}, 0))`;
}

/**
 * Whether this vendor's next verification e-mail to this mailbox is held back:
 * the mailbox was already sent REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT
 * verification e-mails in the last hour, or the daily limit in the last 24
 * hours, under any vendor, and this vendor already queued one in the last 24
 * hours (review M-1 A: each vendor's first one goes out). Both queries use the
 * partial index "EmailDelivery_platformRecipientHash_createdAt_idx" (only
 * queued verification e-mails carry the hash): the first reads at most the
 * daily limit of rows; the second runs only over the cap and filters that
 * mailbox's last-24-hour rows by vendor.
 */
async function verificationRecipientCapReached(
  tx: Pick<Prisma.TransactionClient, "emailDelivery">,
  platformRecipientHash: string,
  vendorId: string,
  now: Date,
) {
  const dayAgo = new Date(now.getTime() - 24 * HOUR_MS);
  const recent = await tx.emailDelivery.findMany({
    where: { platformRecipientHash, createdAt: { gt: dayAgo } },
    orderBy: { createdAt: "desc" },
    take: REGISTRATION_VERIFICATION_RECIPIENT_DAILY_LIMIT,
    select: { createdAt: true },
  });
  const hourAgo = now.getTime() - HOUR_MS;
  const overCap = recent.length >= REGISTRATION_VERIFICATION_RECIPIENT_DAILY_LIMIT
    || recent.filter((row) => row.createdAt.getTime() > hourAgo).length >= REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT;
  if (!overCap) return false;
  const vendorAlreadySent = await tx.emailDelivery.findFirst({
    where: { platformRecipientHash, vendorId, createdAt: { gt: dayAgo } },
    select: { id: true },
  });
  return vendorAlreadySent !== null;
}

export type FixedSessionCancelledDeliveryInput = {
  vendorId: string;
  vendorName: string;
  liveId: string;
  liveTitle: string;
  sessionId: string;
  sessionStartAt: Date;
  /** Identity of this cancellation; a session cancelled again gets new notices. */
  cancelledAt: Date;
  formSubmissionId: string;
  recipientName: string;
  recipientEmail: string;
  /** Where to choose another session (landing page, registration form or viewer page). */
  rechooseUrl: string;
  emailBrand?: VendorEmailBrandSource;
};

const FIXED_SESSION_CANCELLED_TRIGGER = "fixed_session_cancelled";
const RECIPIENT_REQUEST_SUPPRESSION = "recipient_request";

/** Whether a suppression row (by reason) lets this trigger through at send time. */
export function isSuppressionExempt(trigger: string, reason: string) {
  if (["student_portal_magic_link", "form_submission_verification"].includes(trigger)) return true;
  return FIXED_SESSION_SERVICE_TRIGGERS.has(trigger) && reason === RECIPIENT_REQUEST_SUPPRESSION;
}

const FIXED_SESSION_ALREADY_REGISTERED_TRIGGER = "fixed_session_already_registered";
/**
 * Service notices about the registrant's own 指定場次 booking that a
 * merchant-list unsubscribe does not stop. Only the cancellation notice: the
 * merchant causes it, never a third party. The already-registered notice is
 * triggered by whoever types the email, so it honours every unsubscribe
 * (see ensureFixedSessionAlreadyRegisteredDelivery).
 */
export const FIXED_SESSION_SERVICE_TRIGGERS: ReadonlySet<string> = new Set([FIXED_SESSION_CANCELLED_TRIGGER]);
/** At most this many already-registered notices per registration in any 24 hours. */
export const FIXED_SESSION_ALREADY_REGISTERED_MAX_PER_SUBMISSION = 3;
/**
 * The notice carries a 24-hour 「更換場次」 link, so its identity and cap run
 * in the same 24-hour windows: once a link can have expired, asking for the
 * same session again yields a fresh notice instead of silence.
 */
const ALREADY_REGISTERED_WINDOW_MS = LIVE_SESSION_SWITCH_TTL_SECONDS * 1_000;
const ALREADY_REGISTERED_LOCK_NAMESPACE = "fixed-session-already-registered:";

export type FixedSessionAlreadyRegisteredDeliveryInput = {
  vendorId: string;
  vendorName: string;
  liveId: string;
  liveSlug: string;
  liveTitle: string;
  /** The session the registration holds (named in the notice). */
  sessionId: string;
  sessionLabel: string;
  /** The session the request asked for: one notice per registration and target. */
  targetSessionId: string;
  formSubmissionId: string;
  recipientName: string;
  /** The registration is VERIFIED; otherwise its name is never put in the notice. */
  recipientVerified?: boolean;
  recipientEmail: string;
  emailBrand?: VendorEmailBrandSource;
};

/**
 * Dedupe identity: one notice per (registration, requested session, 24-hour
 * window). `window` null is the pre-link identity of rows queued before
 * windows existed (their idempotencyKey has no `w<window>` segment).
 */
function stableAlreadyRegisteredDeliveryId(input: { vendorId: string; formSubmissionId: string; targetSessionId: string }, window: number | null) {
  const parts: Array<string | number> = [input.vendorId, input.formSubmissionId, input.targetSessionId, FIXED_SESSION_ALREADY_REGISTERED_TRIGGER];
  if (window !== null) parts.push(window);
  const digest = createHash("sha256")
    .update(JSON.stringify(parts))
    .digest("hex")
    .slice(0, 32);
  return `email_${digest}`;
}

/**
 * Someone registered this email again for another 指定場次 without the
 * registration's own browser, and the registration could not move. The
 * response to that request says nothing (it looks like any registration);
 * the real registrant is told here: 「你已報名 X 場；如需換場請在原裝置操作」.
 *
 * A third party can trigger it, so it is capped and stoppable:
 * - at most one per (registration, requested session) in each 24-hour
 *   window: the triple is the stable delivery id, so repeats converge on
 *   that row;
 * - at most FIXED_SESSION_ALREADY_REGISTERED_MAX_PER_SUBMISSION per
 *   registration in the last 24 hours, counted under a per-registration
 *   advisory lock so concurrent requests cannot exceed it. A rolling cap,
 *   not a lifetime one: a lifetime cap would let anyone who knows the email
 *   spend it and leave the registrant without a working switch link;
 * - it carries an unsubscribe link and is exempt from no suppression: an
 *   unsubscribe (`recipient_request`), bounce, complaint or the merchant
 *   blacklist stops it, here and again at send time.
 *
 * It also carries a 「更換場次」 link (live-session-switch-token.ts): signed,
 * 24 hours, single use, bound to this registration and the session it holds.
 * Only the inbox owner gets it, so it is the new-device way to switch.
 */
export async function ensureFixedSessionAlreadyRegisteredDelivery(input: FixedSessionAlreadyRegisteredDeliveryInput, now = new Date()) {
  const db = getDb();
  const window = Math.floor(now.getTime() / ALREADY_REGISTERED_WINDOW_MS);
  const deliveryId = stableAlreadyRegisteredDeliveryId(input, window);
  // A2-13: whoever types the address triggers this notice, and the registration
  // it names may be unconfirmed: its name is used only once it is VERIFIED.
  const recipientName = input.recipientVerified === true
    ? safeRecipientNameOr(input.recipientName, SYSTEM_NOTICE_GREETING)
    : SYSTEM_NOTICE_GREETING;
  const liveTitle = safeDisplayText(input.liveTitle, "直播");
  const vendorName = safeDisplayText(input.vendorName, "活動主辦單位");
  // Single use and bound to the session held now: a switch, or 24 hours, ends it.
  const switchUrl = createLiveSessionSwitchUrl(createLiveSessionSwitchToken({
    vendorId: input.vendorId,
    submissionId: input.formSubmissionId,
    sessionId: input.sessionId,
  }, now));
  const protectedPayload = protectEmailDeliveryPayload({
    recipientEmail: input.recipientEmail,
    subject: `你已報名「${liveTitle}」的場次`,
    body: [
      `${recipientName}：`,
      `剛才有人用這個 Email 報名「${liveTitle}」的其他場次。你已報名 ${input.sessionLabel} 場次，報名沒有變更。`,
      `如需換場，請在原本報名的裝置上操作；或在這台裝置開啟下面的「更換場次」連結，確認後回到報名頁，用同一個 Email 選擇新場次。`,
      `更換場次：${switchUrl}`,
      `（連結 ${LIVE_SESSION_SWITCH_TTL_SECONDS / 3_600} 小時內有效，只能使用一次；完成換場後即失效。請勿轉寄此信。）`,
      `直播頁：${createLiveViewerUrl(input.liveSlug)}`,
      `主辦單位：${vendorName}`,
      `若不是你本人操作，可以忽略此信。`,
      `退訂：${createEmailUnsubscribeUrl(deliveryId)}`,
    ].join("\n\n"),
    brand: input.emailBrand,
  }, { vendorId: input.vendorId, deliveryId });
  const normalizedEmail = normalizeBlacklistIdentifier("email", input.recipientEmail);
  try {
    return await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${ALREADY_REGISTERED_LOCK_NAMESPACE + input.formSubmissionId}, 0))`;
      if (await tx.emailDelivery.findUnique({ where: { id: deliveryId }, select: { id: true } })) return { status: "duplicate" as const, deliveryId };
      const earlier = await tx.emailDelivery.count({
        where: {
          vendorId: input.vendorId,
          sourceFormSubmissionId: input.formSubmissionId,
          trigger: FIXED_SESSION_ALREADY_REGISTERED_TRIGGER,
          createdAt: { gt: new Date(now.getTime() - ALREADY_REGISTERED_WINDOW_MS) },
        },
      });
      if (earlier >= FIXED_SESSION_ALREADY_REGISTERED_MAX_PER_SUBMISSION) return { status: "capped" as const, deliveryId: null };
      const blacklist = normalizedEmail ? await tx.blacklist.findFirst({
        where: { vendorId: input.vendorId, identifierType: "email", identifier: normalizedEmail, isActive: true, unblockedAt: null },
        select: { id: true },
      }) : null;
      const suppression = await tx.emailSuppression.findUnique({
        where: { vendorId_recipientHash: { vendorId: input.vendorId, recipientHash: protectedPayload.recipientHash } },
        select: { resubscribedAt: true },
      });
      const errorCode = blacklist ? "recipient_blacklisted" : suppression && !suppression.resubscribedAt ? "recipient_suppressed" : null;
      const delivery = await tx.emailDelivery.create({
        data: {
          id: deliveryId,
          vendorId: input.vendorId,
          sourceTemplateId: "system_fixed_session_already_registered_v3",
          sourceLiveId: input.liveId,
          sourceFormSubmissionId: input.formSubmissionId,
          trigger: FIXED_SESSION_ALREADY_REGISTERED_TRIGGER,
          ...protectedPayload,
          idempotencyKey: `fixed-session-already-registered/${input.sessionId}/${input.targetSessionId}/w${window}/${deliveryId}`,
          status: errorCode ? "suppressed" : "queued",
          maxAttempts: MAX_ATTEMPTS,
          nextAttemptAt: errorCode ? null : now,
          lastErrorCode: errorCode,
          // The same clock as the 24-hour cap above.
          createdAt: now,
        },
        select: { id: true, status: true },
      });
      return { status: delivery.status === "suppressed" ? "suppressed" as const : "queued" as const, deliveryId: delivery.id };
    });
  } catch (error) {
    if (!isUniqueConflict(error)) throw error;
    return { status: "duplicate" as const, deliveryId };
  }
}

/** Sends the notice only while the registration still holds the session it names. */
async function isCurrentFixedSessionAlreadyRegisteredDelivery(delivery: EmailDeliverySnapshotIdentity, database: DeliverySnapshotDatabase) {
  if (delivery.trigger !== FIXED_SESSION_ALREADY_REGISTERED_TRIGGER) return true;
  const match = /^fixed-session-already-registered\/([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9_-]{1,128})\/(?:w(\d{1,12})\/)?/u.exec(delivery.idempotencyKey ?? "");
  if (!match || !delivery.sourceLiveId || !delivery.sourceFormSubmissionId) return false;
  const submission = await database.formSubmission.findFirst({
    where: { id: delivery.sourceFormSubmissionId, liveId: delivery.sourceLiveId, liveSessionId: match[1], form: { vendorId: delivery.vendorId } },
    select: { id: true, email: true, liveSession: { select: { vendorId: true, status: true } } },
  });
  if (!submission?.liveSession || submission.liveSession.vendorId !== delivery.vendorId || submission.liveSession.status === "cancelled") return false;
  const normalizedEmail = normalizeBlacklistIdentifier("email", submission.email);
  if (!normalizedEmail || await database.blacklist.findFirst({
    where: { vendorId: delivery.vendorId, identifierType: "email", identifier: normalizedEmail, isActive: true, unblockedAt: null },
    select: { id: true },
  })) return false;
  const window = match[3] === undefined ? null : Number(match[3]);
  return stableAlreadyRegisteredDeliveryId({ vendorId: delivery.vendorId, formSubmissionId: submission.id, targetSessionId: match[2]! }, window) === delivery.id;
}

function stableFixedSessionCancelledDeliveryId(input: Pick<FixedSessionCancelledDeliveryInput, "vendorId" | "formSubmissionId" | "sessionId" | "cancelledAt">) {
  const digest = createHash("sha256")
    .update(JSON.stringify([input.vendorId, input.formSubmissionId, input.sessionId, input.cancelledAt.toISOString(), FIXED_SESSION_CANCELLED_TRIGGER]))
    .digest("hex")
    .slice(0, 32);
  return `email_${digest}`;
}

function fixedSessionCancelledIdempotencyKey(sessionId: string, cancelledAtMs: number, deliveryId: string) {
  return `fixed-session-cancelled/${sessionId}/${cancelledAtMs}/${deliveryId}`;
}

/**
 * Queues one platform-written notice to a verified registrant whose fixed
 * session (指定場次) was cancelled: 「你報名的場次已取消，請重新選擇場次」 with a
 * link to choose again. One row per registration and cancellation; calling
 * again returns the existing row.
 *
 * Transactional service notice about the registrant's own booking: fixed
 * platform copy with no merchant marketing content and no unsubscribe link.
 * A merchant-list unsubscribe (`recipient_request`) does not stop it; the
 * merchant blacklist and any other suppression reason (bounce, complaint) do.
 * It is re-checked at send time.
 */
export async function ensureFixedSessionCancelledDelivery(input: FixedSessionCancelledDeliveryInput) {
  const db = getDb();
  const deliveryId = stableFixedSessionCancelledDeliveryId(input);
  const recipientName = safeRecipientNameOr(input.recipientName, SYSTEM_NOTICE_GREETING);
  const liveTitle = safeDisplayText(input.liveTitle, "直播");
  const vendorName = safeDisplayText(input.vendorName, "活動主辦單位");
  const protectedPayload = protectEmailDeliveryPayload({
    recipientEmail: input.recipientEmail,
    subject: `你報名的「${liveTitle}」場次已取消`,
    body: [
      `${recipientName}：`,
      `你報名的場次已取消，請重新選擇場次。`,
      `直播：${liveTitle}`,
      `原場次：${formatLiveStartAt(input.sessionStartAt)}`,
      `重新選擇場次：${input.rechooseUrl}`,
      `主辦單位：${vendorName}`,
      `這是依你的報名寄出的服務通知，不含行銷內容；若不再需要這個場次，可以忽略此信。`,
    ].join("\n\n"),
    brand: input.emailBrand,
  }, { vendorId: input.vendorId, deliveryId });
  const normalizedEmail = normalizeBlacklistIdentifier("email", input.recipientEmail);
  // Only the merchant blacklist blocks it here; EmailSuppression is applied at
  // send time (dispatchEmailDelivery), where a recipient_request unsubscribe is exempt.
  const blacklist = normalizedEmail ? await db.blacklist.findFirst({
    where: { vendorId: input.vendorId, identifierType: "email", identifier: normalizedEmail, isActive: true, unblockedAt: null },
    select: { id: true },
  }) : null;
  const suppressed = Boolean(blacklist);
  try {
    const delivery = await db.emailDelivery.create({
      data: {
        id: deliveryId,
        vendorId: input.vendorId,
        sourceTemplateId: "system_fixed_session_cancelled_v1",
        sourceLiveId: input.liveId,
        sourceFormSubmissionId: input.formSubmissionId,
        trigger: FIXED_SESSION_CANCELLED_TRIGGER,
        ...protectedPayload,
        idempotencyKey: fixedSessionCancelledIdempotencyKey(input.sessionId, input.cancelledAt.getTime(), deliveryId),
        status: suppressed ? "suppressed" : "queued",
        maxAttempts: MAX_ATTEMPTS,
        nextAttemptAt: suppressed ? null : new Date(),
        lastErrorCode: blacklist ? "recipient_blacklisted" : null,
      },
      select: { id: true, status: true },
    });
    return { status: delivery.status === "suppressed" ? "suppressed" as const : "queued" as const, deliveryId: delivery.id };
  } catch (error) {
    if (!isUniqueConflict(error)) throw error;
    const existing = await db.emailDelivery.findUnique({ where: { id: deliveryId }, select: { id: true, status: true } });
    if (!existing) throw error;
    return { status: "duplicate" as const, deliveryId: existing.id, deliveryStatus: existing.status };
  }
}

/** Sends a cancellation notice only while the registration still sits in that same cancellation. */
async function isCurrentFixedSessionCancelledDelivery(
  delivery: EmailDeliverySnapshotIdentity,
  database: DeliverySnapshotDatabase,
) {
  if (delivery.trigger !== FIXED_SESSION_CANCELLED_TRIGGER) return true;
  const match = /^fixed-session-cancelled\/([A-Za-z0-9_-]{1,128})\/(\d{1,15})\//u.exec(delivery.idempotencyKey ?? "");
  if (!match || !delivery.sourceLiveId || !delivery.sourceFormSubmissionId) return false;
  const submission = await database.formSubmission.findFirst({
    where: {
      id: delivery.sourceFormSubmissionId,
      liveId: delivery.sourceLiveId,
      liveSessionId: match[1],
      verificationStatus: "VERIFIED",
      form: { vendorId: delivery.vendorId },
    },
    select: { id: true, email: true, liveSession: { select: { id: true, vendorId: true, status: true, cancelledAt: true } } },
  });
  const session = submission?.liveSession;
  if (!session || session.vendorId !== delivery.vendorId || session.status !== "cancelled" || !session.cancelledAt) return false;
  if (session.cancelledAt.getTime() !== Number(match[2])) return false;
  const normalizedEmail = normalizeBlacklistIdentifier("email", submission.email);
  if (!normalizedEmail || await database.blacklist.findFirst({
    where: { vendorId: delivery.vendorId, identifierType: "email", identifier: normalizedEmail, isActive: true, unblockedAt: null },
    select: { id: true },
  })) return false;
  return stableFixedSessionCancelledDeliveryId({
    vendorId: delivery.vendorId,
    formSubmissionId: submission.id,
    sessionId: session.id,
    cancelledAt: session.cancelledAt,
  }) === delivery.id;
}

function nextAttemptDate(attemptCount: number, now = new Date()) {
  const minutes = Math.min(60, 5 * (2 ** Math.max(0, attemptCount - 1)));
  return new Date(now.getTime() + minutes * 60_000);
}

function deliveryError(error: unknown) {
  if (error instanceof TransactionalEmailError) {
    const retryable = error.code === "configuration"
      || error.code === "network"
      || error.providerStatus === 409
      || error.providerStatus === 429
      || (error.providerStatus !== null && error.providerStatus >= 500);
    return { code: error.code, retryable };
  }
  return { code: "internal", retryable: true };
}

type ClaimedDelivery = {
  id: string;
  createdAt: Date;
  vendorId: string;
  sourceLiveId: string | null;
  sourceFormSubmissionId: string | null;
  trigger: string;
  payloadEncryptedEnvelope: string;
  recipientHash: string;
  idempotencyKey: string;
  attemptCount: number;
  maxAttempts: number;
};

type DeliverySnapshotDatabase = Pick<Prisma.TransactionClient, "live" | "liveNotificationRule" | "formSubmission" | "blacklist" | "evergreenSessionAssignment" | "delayedStepRun" | "vendor" | "automationExecutionLog" | "automationRule" | "commerceOrder" | "$queryRaw">
  & Partial<Pick<Prisma.TransactionClient, "studentPortalAccessToken">>;

export type EmailDeliverySnapshotIdentity = Pick<
  ClaimedDelivery,
  "id" | "vendorId" | "sourceLiveId" | "sourceFormSubmissionId" | "trigger"
> & { idempotencyKey?: string; createdAt?: Date };

async function isCurrentLiveReminderDelivery(
  delivery: EmailDeliverySnapshotIdentity,
  now: Date,
  database: DeliverySnapshotDatabase,
) {
  if (delivery.trigger !== "live_reminder") return true;
  if (!delivery.sourceLiveId || !delivery.sourceFormSubmissionId) return false;
  const live = await database.live.findFirst({
    where: { id: delivery.sourceLiveId, vendorId: delivery.vendorId },
    select: {
      id: true,
      vendorId: true,
      slug: true,
      title: true,
      ...EVERGREEN_ACTIVATION_SELECT,
      scheduledAt: true,
      liveReminderOffsetMinutes: true,
      liveReminderTemplate: {
        select: { id: true, vendorId: true, channel: true, trigger: true, subject: true, body: true, isActive: true },
      },
      video: { select: { durationSec: true } },
    },
  });
  const template = live?.liveReminderTemplate;
  // A fixed-session Live (指定場次) reminds each registrant before their own
  // session; a cancelled session (or none) gets no reminder.
  const recipientStartAt = live && isFixedSessionLive(live)
    ? await fixedSessionReminderStart(database, delivery, live)
    : live?.scheduledAt ?? null;
  if (
    !live
    || !recipientStartAt
    || !new Set(["scheduled", "live"]).has(live.status)
    // A reminder queued before evergreen was enabled must not be sent.
    || isActiveEvergreenLive(live, { now })
    || recipientStartAt <= now
    || !template?.isActive
    || template.vendorId !== delivery.vendorId
    || template.channel !== "email"
    || template.trigger !== "live_reminder"
    || !template.subject
    || !hasOnlySupportedMessageTemplateVariables(template.subject)
    || !hasOnlySupportedMessageTemplateVariables(template.body)
  ) return false;

  return stableLiveReminderDeliveryId({
    vendorId: delivery.vendorId,
    liveId: live.id,
    liveSlug: live.slug,
    liveTitle: live.title,
    formSubmissionId: delivery.sourceFormSubmissionId,
    template: { id: template.id, subject: template.subject, body: template.body },
    liveScheduledAt: recipientStartAt,
    reminderOffsetMinutes: live.liveReminderOffsetMinutes,
  }) === delivery.id;
}

async function fixedSessionReminderStart(
  database: DeliverySnapshotDatabase,
  delivery: EmailDeliverySnapshotIdentity,
  live: { id: string; vendorId: string },
) {
  if (!delivery.sourceFormSubmissionId) return null;
  const submission = await database.formSubmission.findFirst({
    where: {
      id: delivery.sourceFormSubmissionId,
      liveId: live.id,
      verificationStatus: "VERIFIED",
      form: { vendorId: live.vendorId },
    },
    select: { liveSession: { select: { vendorId: true, liveId: true, startAt: true, status: true } } },
  });
  const session = submission?.liveSession;
  if (!session || session.vendorId !== live.vendorId || session.liveId !== live.id || session.status === "cancelled") return null;
  return session.startAt;
}

/** The address normalizes and is not on this vendor's active blacklist. */
async function isSendableEmailAddress(database: DeliverySnapshotDatabase, vendorId: string, email: string) {
  const normalizedEmail = normalizeBlacklistIdentifier("email", email);
  if (!normalizedEmail) return false;
  const blocked = await database.blacklist.findFirst({
    where: { vendorId, identifierType: "email", identifier: normalizedEmail, isActive: true, unblockedAt: null },
    select: { id: true },
  });
  return !blocked;
}

/** True when no admission record is required (`since` undefined) or the registration has one. */
async function hasRequiredWatch(
  database: DeliverySnapshotDatabase,
  vendorId: string,
  liveId: string,
  formSubmissionId: string,
  since: Date | null | undefined,
) {
  if (since === undefined) return true;
  const watched = await database.formSubmission.count({
    where: { id: formSubmissionId, liveId, ...watchedAttendanceFilter(vendorId, liveId, since) },
  });
  return watched > 0;
}

async function isCurrentPostLiveFollowupDelivery(
  delivery: EmailDeliverySnapshotIdentity,
  now: Date,
  database: DeliverySnapshotDatabase,
) {
  if (delivery.trigger !== "post_live_followup") return true;
  if (!delivery.sourceLiveId || !delivery.sourceFormSubmissionId) return false;
  const [live, submission] = await Promise.all([
    database.live.findFirst({
      where: { id: delivery.sourceLiveId, vendorId: delivery.vendorId },
      select: {
        // Includes status, streamMode and sessionMode.
        ...EVERGREEN_ACTIVATION_SELECT,
        id: true,
        vendorId: true,
        slug: true,
        title: true,
        scheduledAt: true,
        endedAt: true,
        video: { select: { durationSec: true } },
        notificationRules: {
          where: { trigger: "post_live_followup", isActive: true },
          select: {
            id: true,
            vendorId: true,
            liveId: true,
            trigger: true,
            offsetMinutes: true,
            isActive: true,
            messageTemplate: {
              select: { id: true, vendorId: true, channel: true, trigger: true, subject: true, body: true, isActive: true },
            },
          },
        },
      },
    }),
    database.formSubmission.findFirst({
      where: {
        id: delivery.sourceFormSubmissionId,
        liveId: delivery.sourceLiveId,
        verificationStatus: "VERIFIED",
        form: { vendorId: delivery.vendorId },
      },
      select: { id: true, email: true, liveSession: { select: { vendorId: true, liveId: true, startAt: true, status: true } } },
    }),
  ]);
  if (!live || !submission) return false;
  // While per-visitor evergreen is active a follow-up is anchored on the
  // registrant's own recorded session; with a merchant anchor, on the current
  // anchor (no assignment is read). One queued before evergreen was enabled
  // (anchored on scheduledAt), for an earlier session the registrant has since
  // replaced, or for an anchor the merchant has since moved no longer matches
  // the current revision id below.
  const shared = sharedPostLiveSchedule(live, null, now);
  const evergreenSession = shared
    ? undefined
    : await database.evergreenSessionAssignment.findFirst({
        where: { vendorId: delivery.vendorId, liveId: live.id, formSubmissionId: submission.id },
        select: { sessionStartAt: true },
      });
  if (evergreenSession === null) return false;
  // Q-17 / A4-02: a follow-up queued for a registrant who has no admission
  // record (before this rule existed, or for a Live that turned evergreen
  // later) is not sent.
  if (shared && !await hasRequiredWatch(database, delivery.vendorId, live.id, submission.id, shared.watchedSince)) return false;
  // A fixed-session registrant's follow-up is anchored on their own session.
  const session = submission.liveSession;
  const fixed = !evergreenSession && live.sessionMode === "fixed_sessions";
  if (fixed && (!session || session.vendorId !== delivery.vendorId || session.liveId !== live.id || session.status === "cancelled")) return false;
  if (fixed && session && session.startAt.getTime() > (fixedSessionPlayedUntil(live, live.video?.durationSec ?? 0) ?? Number.NEGATIVE_INFINITY)) return false;
  const schedule = evergreenSession
    ? { streamMode: "vod", scheduledAt: evergreenSession.sessionStartAt, endedAt: null }
    : fixed && session
      ? { streamMode: "vod", scheduledAt: session.startAt, endedAt: null }
      : shared ?? { streamMode: live.streamMode, scheduledAt: live.scheduledAt, endedAt: live.endedAt };
  if (!await isSendableEmailAddress(database, delivery.vendorId, submission.email)) return false;
  const completionAt = resolveLiveCompletionAt({
    ...schedule,
    videoDurationSec: live.video?.durationSec ?? null,
  });
  if (!completionAt) return false;

  return live.notificationRules.some((rule) => {
    const template = rule.messageTemplate;
    const deliveryAt = resolvePostLiveDeliveryAt({
      ...schedule,
      videoDurationSec: live.video?.durationSec ?? null,
    }, rule.offsetMinutes);
    if (
      !deliveryAt
      || deliveryAt > now
      || rule.vendorId !== delivery.vendorId
      || rule.liveId !== live.id
      || !template.isActive
      || template.vendorId !== delivery.vendorId
      || template.channel !== "email"
      || template.trigger !== "post_live_followup"
      || !template.subject
      || !hasOnlySupportedMessageTemplateVariables(template.subject)
      || !hasOnlySupportedMessageTemplateVariables(template.body)
    ) return false;
    return stablePostLiveFollowupDeliveryId({
      vendorId: delivery.vendorId,
      liveId: live.id,
      liveSlug: live.slug,
      liveTitle: live.title,
      liveScheduledAt: schedule.scheduledAt,
      formSubmissionId: submission.id,
      ruleId: rule.id,
      offsetMinutes: rule.offsetMinutes,
      completionAt,
      template: { id: template.id, subject: template.subject, body: template.body },
    }) === delivery.id;
  });
}

async function isCurrentFormVerificationDelivery(
  delivery: EmailDeliverySnapshotIdentity,
  now: Date,
  database: DeliverySnapshotDatabase,
) {
  if (delivery.trigger !== "form_submission_verification") return true;
  if (!delivery.sourceFormSubmissionId) return false;
  const submission = await database.formSubmission.findFirst({
    where: {
      id: delivery.sourceFormSubmissionId,
      form: { vendorId: delivery.vendorId },
    },
    select: {
      id: true,
      verificationStatus: true,
      verificationVersion: true,
      verificationExpiresAt: true,
    },
  });
  if (
    !submission
    || submission.verificationStatus !== "UNVERIFIED"
    || !submission.verificationExpiresAt
    || submission.verificationExpiresAt <= now
  ) return false;

  return stableVerificationDeliveryId({
    vendorId: delivery.vendorId,
    formSubmissionId: submission.id,
    verificationVersion: submission.verificationVersion,
  }) === delivery.id;
}

/**
 * Final send-time guard shared by the worker and merchant retry workflow.
 * It prevents a stale reminder or expired verification token from reaching
 * the provider after the source record changes.
 */
async function isCurrentStudentPortalDelivery(
  delivery: EmailDeliverySnapshotIdentity,
  now: Date,
  database: DeliverySnapshotDatabase,
) {
  if (delivery.trigger !== "student_portal_magic_link") return true;
  const digest = /^student-portal:([a-f0-9]{64})$/u.exec(delivery.idempotencyKey ?? "")?.[1];
  if (!digest || !database.studentPortalAccessToken) return false;
  // Queue identity and capability digest encode the same SHA-256 bytes.
  // Recheck the tenant, purpose and live one-time state immediately before send.
  return Boolean(await database.studentPortalAccessToken.findFirst({
    where: {
      vendorId: delivery.vendorId,
      tokenHash: Buffer.from(digest, "hex").toString("base64url"),
      purpose: "magic_link",
      consumedAt: null,
      // The send runs right after the link is created, possibly on a server
      // whose clock is slightly behind; a too-strict bound here would mark a
      // valid sign-in e-mail superseded and the learner would never get it.
      issuedAt: { lte: new Date(now.getTime() + STUDENT_PORTAL_CLOCK_SKEW_SECONDS * 1_000) },
      expiresAt: { gt: now },
    },
    select: { id: true },
  }));
}

export async function isCurrentEmailDeliverySnapshot(
  delivery: EmailDeliverySnapshotIdentity,
  now = new Date(),
  database: DeliverySnapshotDatabase = getDb(),
) {
  return await isCurrentLiveReminderDelivery(delivery, now, database)
    && await isCurrentLiveNotificationDeliverySnapshot(delivery, now, database)
    && await isCurrentPostLiveFollowupDelivery(delivery, now, database)
    && await isCurrentFormVerificationDelivery(delivery, now, database)
    && await isCurrentFixedSessionCancelledDelivery(delivery, database)
    && await isCurrentFixedSessionAlreadyRegisteredDelivery(delivery, database)
    && await isCurrentStudentPortalDelivery(delivery, now, database)
    && await isCurrentSequenceEmailDelivery(delivery, now, database)
    && await isCurrentAutomationStepEmailDelivery(delivery, now, database);
}

function reportDeliveryFailure(error: unknown, operation: string, status: string) {
  try {
    captureOperationalError(error, { source: "email_delivery", operation, status });
  } catch {
    // Monitoring must never change the durable delivery state.
  }
}

async function writeDeliveryAuditSafely(input: Parameters<typeof writeAuditLog>[0], status: string) {
  try {
    await writeAuditLog(input);
  } catch (error) {
    reportDeliveryFailure(error, "audit", status);
  }
}

async function finalizeSuppressed(delivery: ClaimedDelivery, errorCode = "recipient_suppressed") {
  const result = await getDb().emailDelivery.updateMany({
    where: { id: delivery.id, status: "sending", attemptCount: delivery.attemptCount },
    data: {
      status: "suppressed",
      nextAttemptAt: null,
      claimedAt: null,
      lastErrorCode: errorCode,
    },
  });
  return result.count === 1 ? { status: "suppressed" as const } : { status: "claimed_elsewhere" as const };
}

/**
 * Triggers whose queued mail is suppressed (`recipient_blacklisted`) at send
 * time when the recipient is on this vendor's Email blacklist: learner sign-in
 * links (owner policy 2026-11-10) and automation e-mails, immediate and
 * delayed (F-4, checked at creation too). Sequence e-mails have their own
 * check in isCurrentSequenceEmailDelivery.
 */
const SEND_TIME_BLACKLIST_TRIGGERS: ReadonlySet<string> = new Set(["student_portal_magic_link", AUTOMATION_EMAIL_TRIGGER, AUTOMATION_STEP_EMAIL_TRIGGER]);

/** Send-time blacklist guard; reads the recipient only from the encrypted payload. */
async function isDeliveryRecipientBlacklisted(
  db: Parameters<typeof isEmailBlacklistedForVendor>[0],
  delivery: ClaimedDelivery,
) {
  let recipientEmail: string;
  try {
    recipientEmail = revealEmailDeliveryPayload(delivery.payloadEncryptedEnvelope, {
      vendorId: delivery.vendorId,
      deliveryId: delivery.id,
    }).recipientEmail;
  } catch {
    // An unreadable payload fails, and is reported, in the provider step.
    return false;
  }
  return isEmailBlacklistedForVendor(db, delivery.vendorId, recipientEmail);
}

async function finalizeSuperseded(delivery: ClaimedDelivery, errorCode = "config_superseded") {
  const result = await getDb().emailDelivery.updateMany({
    where: { id: delivery.id, status: "sending", attemptCount: delivery.attemptCount },
    data: {
      status: "superseded",
      nextAttemptAt: null,
      claimedAt: null,
      lastErrorCode: errorCode,
    },
  });
  return result.count === 1 ? { status: "superseded" as const } : { status: "claimed_elsewhere" as const };
}

type DeliveryClaimCandidate = Pick<ClaimedDelivery, "id" | "vendorId" | "attemptCount" | "trigger"> & {
  status: string;
  updatedAt: Date;
  lastErrorCode: string | null;
  nextAttemptAt: Date | null;
};

const DELAYED_STEP_TRIGGER_SET: ReadonlySet<string> = new Set(DELAYED_STEP_EMAIL_TRIGGERS);

/**
 * When an e-mail a limit held was released: the send-time "older than 6 hours"
 * check of a sequence or delayed automation e-mail counts from then, not from
 * its creation (review M1, R-m1). Mail of other triggers has no such check, so
 * it keeps a release only for the time the monthly limit first held it (A22-02).
 */
function deliveryLimitRelease(delivery: { trigger: string; lastErrorCode: string | null; nextAttemptAt: Date | null }, now: Date) {
  const release = limitReleaseAtClaim(delivery.lastErrorCode, delivery.nextAttemptAt, now);
  return release && (release.heldSince || DELAYED_STEP_TRIGGER_SET.has(delivery.trigger)) ? release : null;
}

/**
 * Compare-and-set lease of one row: only the reader of this exact version wins
 * it. The claim clears the last error, except that an e-mail a limit released
 * keeps its release (limitReleasedCode) for later attempts.
 */
function claimDeliveryArgs(candidate: DeliveryClaimCandidate, release: LimitRelease | null, now: Date) {
  return {
    where: {
      id: candidate.id,
      status: candidate.status,
      attemptCount: candidate.attemptCount,
      updatedAt: candidate.updatedAt,
    },
    data: {
      status: "sending",
      attemptCount: { increment: 1 },
      nextAttemptAt: null,
      claimedAt: now,
      lastErrorCode: release ? limitReleasedCode(release) : null,
    },
  } satisfies Prisma.EmailDeliveryUpdateManyArgs;
}

/** Recheck NIT-N1: held backlog that letting the rest go ended, audited after the claim. */
type LimitEffects = { expiredBacklog: { rows: number; used: number; limit: number } | null };

type LimitHold = {
  outcome: "deferred_daily" | "skipped_daily" | "deferred_monthly" | "expired_monthly";
  rows: number;
  used: number;
  limit: number;
  resumeAt: Date | null;
};

/**
 * WO-B10 and A22-02, for reminders and marketing mail (transactional mail
 * never comes here): the vendor's usage checks and the claim run under one
 * vendor-scoped advisory lock, so two job rounds (or a round and a
 * post-response hook) never both take the vendor's last slot.
 *
 * The monthly limit (marketing mail only) is checked first, see
 * holdForMonthlyLimit. Over its class's daily threshold (dailyLimitThreshold,
 * only while the daily limit is enforced, `limits.daily`):
 * - marketing mail moves to the start of the next Taiwan day, marked with
 *   dailyLimitDeferredCode (an earlier failure reason is kept after the
 *   marker). It is not claimed, so no attempt is used and its status stays;
 *   up to EMAIL_DAILY_LIMIT_BACKLOG_BATCH more due marketing rows of the same
 *   vendor move with it, so they do not take this round's slots from others.
 * - a reminder (useless tomorrow) ends as `suppressed` with
 *   EMAIL_DAILY_LIMIT_SKIPPED_CODE, together with the vendor's other due
 *   reminders: the log says the limit stopped it, not that it was replaced.
 */
async function claimWithinLimits(
  candidate: DeliveryClaimCandidate,
  release: LimitRelease | null,
  limits: { daily: number | null; monthly: number },
  monthlyUsage: MonthlyEmailUsageRound,
  effects: LimitEffects,
): Promise<"claimed" | "claimed_elsewhere" | LimitHold> {
  const kind = dailyLimitClass(candidate.trigger);
  return getDb().$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${EMAIL_DAILY_LIMIT_LOCK_NAMESPACE + candidate.vendorId}, 0))`;
    const now = new Date();
    if (kind === "marketing") {
      const used = limits.monthly > 0 ? await monthlyUsage.used(tx, candidate.vendorId, now) : 0;
      const held = await holdForMonthlyLimit(tx, candidate, { used, limit: limits.monthly }, now, effects);
      if (held) return held;
    }
    const limit = limits.daily ?? Number.POSITIVE_INFINITY;
    const used = limits.daily === null ? 0 : await tx.emailDelivery.count({ where: dailyUsageWhere(candidate.vendorId, now) });
    if (used < dailyLimitThreshold(kind, limit)) {
      const claimed = await tx.emailDelivery.updateMany(claimDeliveryArgs(candidate, release, now));
      return claimed.count === 1 ? "claimed" as const : "claimed_elsewhere" as const;
    }
    const sameVersion = sameVersionWhere(candidate);
    if (kind === "expiring") {
      const skipped = await tx.emailDelivery.updateMany({ where: sameVersion, data: DAILY_LIMIT_SKIP_DATA });
      if (skipped.count !== 1) return "claimed_elsewhere" as const;
      const others = await tx.emailDelivery.findMany({
        where: {
          vendorId: candidate.vendorId,
          status: { in: ["queued", "failed"] },
          nextAttemptAt: { lte: now },
          trigger: { in: [...EMAIL_DAILY_LIMIT_EXPIRING_TRIGGERS] },
        },
        orderBy: { nextAttemptAt: "asc" },
        take: EMAIL_DAILY_LIMIT_BACKLOG_BATCH,
        select: { id: true },
      });
      const backlog = others.length === 0 ? { count: 0 } : await tx.emailDelivery.updateMany({
        where: { id: { in: others.map((row) => row.id) }, vendorId: candidate.vendorId, status: { in: ["queued", "failed"] } },
        data: DAILY_LIMIT_SKIP_DATA,
      });
      return { outcome: "skipped_daily" as const, rows: 1 + backlog.count, used, limit, resumeAt: null };
    }
    const resumeAt = taipeiDayWindow(now).end;
    // Review MINOR-1: past the monthly check, mail it held is released, also when the daily limit defers it now.
    const previousCode = release?.heldSince && isMonthlyLimitHeldCode(candidate.lastErrorCode)
      ? monthlyLimitResumedCode(candidate.lastErrorCode, release.heldSince)
      : candidate.lastErrorCode;
    const deferred = await tx.emailDelivery.updateMany({
      where: sameVersion,
      data: { nextAttemptAt: resumeAt, lastErrorCode: dailyLimitDeferredCode(previousCode) },
    });
    if (deferred.count !== 1) return "claimed_elsewhere" as const;
    const backlog = await tx.$executeRaw`
      UPDATE "EmailDelivery"
      SET "nextAttemptAt" = ${utcTimestamp(resumeAt)},
          "lastErrorCode" = CASE
            WHEN "lastErrorCode" IS NULL THEN ${EMAIL_DAILY_LIMIT_DEFERRED_CODE}::text
            WHEN "lastErrorCode" = ${EMAIL_DAILY_LIMIT_DEFERRED_CODE}::text
              OR starts_with("lastErrorCode", ${`${EMAIL_DAILY_LIMIT_DEFERRED_CODE}:`}::text) THEN "lastErrorCode"
            ELSE ${`${EMAIL_DAILY_LIMIT_DEFERRED_CODE}:`}::text || "lastErrorCode"
          END,
          "updatedAt" = ${utcTimestamp(now)}
      WHERE "id" IN (
        SELECT "id" FROM "EmailDelivery"
        WHERE "vendorId" = ${candidate.vendorId}
          AND "status" IN ('queued', 'failed')
          AND "nextAttemptAt" <= ${utcTimestamp(now)}
          AND "trigger" IN (${Prisma.join([...EMAIL_DAILY_LIMIT_MARKETING_TRIGGERS])})
        ORDER BY "nextAttemptAt" ASC
        LIMIT ${EMAIL_DAILY_LIMIT_BACKLOG_BATCH}
      )
        AND "vendorId" = ${candidate.vendorId}
        AND "status" IN ('queued', 'failed')`;
    return { outcome: "deferred_daily" as const, rows: 1 + backlog, used, limit, resumeAt };
  }, {
    // Waiting for the vendor's lock counts toward the timeout; the usage counts
    // read only the period's rows through the (vendorId, status, sentAt) index
    // (A8-05). A failure here rolls the whole claim back (review m1).
    maxWait: 5_000,
    timeout: 15_000,
  });
}

function sameVersionWhere(candidate: DeliveryClaimCandidate) {
  return {
    id: candidate.id,
    vendorId: candidate.vendorId,
    status: candidate.status,
    attemptCount: candidate.attemptCount,
    updatedAt: candidate.updatedAt,
  };
}

/**
 * A22-02, inside the vendor's lock: what the monthly limit does to a due
 * marketing e-mail, or null when it may be sent.
 * - Usage at the limit: it waits until the next UTC day (a new month starts
 *   then too), marked with monthlyLimitDeferredCode. Like the daily limit, no
 *   attempt is used, the status stays, and the vendor's other due marketing
 *   mail moves with it.
 * - Held for more than EMAIL_MONTHLY_LIMIT_HOLD_MAX_MS: it ends as
 *   `suppressed`, also when there is room again, with every other due e-mail
 *   of the vendor that waited as long. One that was already released (a retry
 *   after a failure, or the rest of a backlog) only ends when the limit would
 *   hold it once more.
 * - Review MINOR-1: the first check that finds room releases the vendor's
 *   whole due held backlog (releaseMonthlyBacklog), so its 7 days count only
 *   the time the limit really held it, not the time it then waits its turn.
 */
async function holdForMonthlyLimit(
  tx: Prisma.TransactionClient,
  candidate: DeliveryClaimCandidate,
  usage: { used: number; limit: number },
  now: Date,
  effects: LimitEffects,
): Promise<"claimed_elsewhere" | LimitHold | null> {
  const full = usage.limit > 0 && usage.used >= usage.limit;
  const heldSince = monthlyLimitHeldSince(candidate.lastErrorCode);
  const held = isMonthlyLimitHeldCode(candidate.lastErrorCode);
  const expired = heldSince !== null
    && now.getTime() - heldSince.getTime() > EMAIL_MONTHLY_LIMIT_HOLD_MAX_MS
    && (full || held);
  if (!full && !expired) {
    const ended = held ? await releaseMonthlyBacklog(tx, candidate, now) : 0;
    effects.expiredBacklog = ended > 0 ? { rows: ended, ...usage } : null;
    return null;
  }
  const resumeAt = nextMonthlyLimitCheck(now);
  const updated = await tx.emailDelivery.updateMany({
    where: sameVersionWhere(candidate),
    data: expired
      ? { status: "suppressed", nextAttemptAt: null, claimedAt: null, lastErrorCode: EMAIL_MONTHLY_LIMIT_EXPIRED_CODE }
      : { nextAttemptAt: resumeAt, lastErrorCode: monthlyLimitDeferredCode(candidate.lastErrorCode, now) },
  });
  if (updated.count !== 1) return "claimed_elsewhere";
  const expiredOthers = full ? await expireMonthlyBacklog(tx, candidate.vendorId, now, true) : await releaseMonthlyBacklog(tx, candidate, now);
  const deferredOthers = full ? await deferMonthlyBacklog(tx, candidate.vendorId, now, resumeAt) : 0;
  // Recheck NIT-N1: ending older backlog next to a deferral is audited too.
  if (!expired && expiredOthers > 0) effects.expiredBacklog = { rows: expiredOthers, ...usage };
  return expired
    ? { outcome: "expired_monthly", rows: 1 + expiredOthers, ...usage, resumeAt: null }
    : { outcome: "deferred_monthly", rows: 1 + deferredOthers, ...usage, resumeAt };
}

/** The vendor's due marketing rows; the same set as the daily limit's backlog. */
function dueMarketingBacklog(vendorId: string, now: Date, extra: Prisma.Sql = Prisma.empty) {
  return Prisma.sql`"vendorId" = ${vendorId}
    AND "status" IN ('queued', 'failed')
    AND "id" IN (
      SELECT "id" FROM "EmailDelivery"
      WHERE "vendorId" = ${vendorId}
        AND "status" IN ('queued', 'failed')
        AND "nextAttemptAt" <= ${utcTimestamp(now)}
        AND "trigger" IN (${Prisma.join([...EMAIL_DAILY_LIMIT_MARKETING_TRIGGERS])})
        ${extra}
      ORDER BY "nextAttemptAt" ASC
      LIMIT ${EMAIL_MONTHLY_LIMIT_BACKLOG_BATCH}
    )`;
}

/**
 * monthlyLimitHeldSince in SQL (epoch ms as text, or NULL). Times have at most
 * 15 digits, as in the TypeScript patterns, so `::bigint` never overflows on a
 * damaged value (review NIT-1).
 */
const HELD_SINCE_SQL = Prisma.sql`substring("lastErrorCode" from '^(?:daily_limit_deferred:)?monthly_limit_(?:deferred|resumed|released:[0-9]{1,15}):([0-9]{1,15})(?::|$)')`;
/** underlyingDeliveryErrorCode in SQL. */
const FAILURE_CODE_SQL = Prisma.sql`NULLIF(regexp_replace("lastErrorCode", '^(?:daily_limit_deferred(?::|$))?(?:(?:daily_limit_released:[0-9]{1,15}|monthly_limit_(?:deferred|resumed):[0-9]{1,15}|monthly_limit_released:[0-9]{1,15}:[0-9]{1,15})(?::|$))?', ''), '')`;
/** isMonthlyLimitHeldCode in SQL. */
const HELD_SQL = Prisma.sql`"lastErrorCode" ~ '^(?:daily_limit_deferred:)?monthly_limit_deferred:[0-9]{1,15}(?::|$)'`;

/** `full`: every one held for too long; otherwise only those still held (not released). */
function expireMonthlyBacklog(tx: Prisma.TransactionClient, vendorId: string, now: Date, full: boolean) {
  const cutoff = BigInt(now.getTime() - EMAIL_MONTHLY_LIMIT_HOLD_MAX_MS);
  const waiting = full ? Prisma.empty : Prisma.sql`AND ${HELD_SQL}`;
  return tx.$executeRaw`
    UPDATE "EmailDelivery"
    SET "status" = 'suppressed',
        "nextAttemptAt" = NULL,
        "claimedAt" = NULL,
        "lastErrorCode" = ${EMAIL_MONTHLY_LIMIT_EXPIRED_CODE}::text,
        "updatedAt" = ${utcTimestamp(now)}
    WHERE ${dueMarketingBacklog(vendorId, now, Prisma.sql`AND ${HELD_SINCE_SQL}::bigint < ${cutoff}::bigint ${waiting}`)}`;
}

/**
 * Review MINOR-1: with room again, the vendor's due held backlog (except the
 * row being claimed, which its claim releases) ends if it was held for too
 * long and is marked monthlyLimitResumedCode otherwise, keeping its first hold
 * and last failure; each row is released when it is claimed, so the 6-hour
 * rule never counts the time it waits its turn.
 * Returns the rows that ended.
 */
async function releaseMonthlyBacklog(tx: Prisma.TransactionClient, candidate: DeliveryClaimCandidate, now: Date) {
  const expired = await expireMonthlyBacklog(tx, candidate.vendorId, now, false);
  await tx.$executeRaw`
    UPDATE "EmailDelivery"
    SET "lastErrorCode" = ${`${EMAIL_MONTHLY_LIMIT_RESUMED_CODE}:`}::text
          || ${HELD_SINCE_SQL}
          || COALESCE(':' || ${FAILURE_CODE_SQL}, ''),
        "updatedAt" = ${utcTimestamp(now)}
    WHERE ${dueMarketingBacklog(candidate.vendorId, now, Prisma.sql`AND ${HELD_SQL} AND "id" <> ${candidate.id}`)}`;
  return expired;
}

function deferMonthlyBacklog(tx: Prisma.TransactionClient, vendorId: string, now: Date, resumeAt: Date) {
  return tx.$executeRaw`
    UPDATE "EmailDelivery"
    SET "nextAttemptAt" = ${utcTimestamp(resumeAt)},
        "lastErrorCode" = ${`${EMAIL_MONTHLY_LIMIT_DEFERRED_CODE}:`}::text
          || COALESCE(${HELD_SINCE_SQL}, ${String(now.getTime())}::text)
          || COALESCE(':' || ${FAILURE_CODE_SQL}, ''),
        "updatedAt" = ${utcTimestamp(now)}
    WHERE ${dueMarketingBacklog(vendorId, now)}`;
}

const DAILY_LIMIT_SKIP_DATA = {
  status: "suppressed",
  nextAttemptAt: null,
  claimedAt: null,
  lastErrorCode: EMAIL_DAILY_LIMIT_SKIPPED_CODE,
} satisfies Prisma.EmailDeliveryUpdateManyMutationInput;

/**
 * Review m4: with enforcement off, mail the limit deferred is released in the
 * next job round instead of waiting for the next day. The marker stays until
 * the claim clears it, so the send-time check still measures a deferred
 * sequence e-mail's age from its release, not from its creation.
 */
export async function releaseDailyLimitDeferrals(now = new Date(), policy = emailDailyLimitPolicy()) {
  if (policy.enforced) return 0;
  const released = await getDb().emailDelivery.updateMany({
    where: {
      status: { in: ["queued", "failed"] },
      nextAttemptAt: { gt: now },
      lastErrorCode: { startsWith: EMAIL_DAILY_LIMIT_DEFERRED_CODE },
    },
    data: { nextAttemptAt: now },
  });
  return released.count;
}

/** Dispatch result and audit action of each hold. */
const LIMIT_HOLDS = {
  deferred_daily: { status: EMAIL_DAILY_LIMIT_DEFERRED_STATUS, action: "email_delivery_deferred_daily_limit" },
  skipped_daily: { status: EMAIL_DAILY_LIMIT_SKIPPED_STATUS, action: "email_delivery_skipped_daily_limit" },
  deferred_monthly: { status: EMAIL_MONTHLY_LIMIT_DEFERRED_STATUS, action: "email_delivery_deferred_monthly_limit" },
  expired_monthly: { status: EMAIL_MONTHLY_LIMIT_EXPIRED_STATUS, action: "email_delivery_expired_monthly_limit" },
} as const satisfies Record<LimitHold["outcome"], { status: string; action: string }>;

/**
 * WO-B10, A22-02: reminders (while the daily limit is enforced) and marketing
 * mail (then too, and whenever the vendor's plan has a monthly limit or the
 * e-mail was held by one) wait for the vendor's limit check; everything else
 * takes the plain compare-and-set lease. A hold by a limit is audited (with
 * the reason the row had already failed with, review m4) and returned as the
 * dispatch result.
 */
async function claimForDispatch(
  candidate: DeliveryClaimCandidate,
  release: LimitRelease | null,
  actorLabel: string,
  monthlyUsage: MonthlyEmailUsageRound,
) {
  const policy = emailDailyLimitPolicy();
  const kind = dailyLimitClass(candidate.trigger);
  const daily = policy.enforced && kind !== "transactional" ? policy.limit : null;
  const monthly = kind === "marketing" ? await monthlyUsage.limit(getDb(), candidate.vendorId) : 0;
  const effects: LimitEffects = { expiredBacklog: null };
  const claim = daily !== null || monthly > 0 || release?.heldSince
    ? await claimWithinLimits(candidate, release, { daily, monthly }, monthlyUsage, effects)
    : (await getDb().emailDelivery.updateMany(claimDeliveryArgs(candidate, release, new Date()))).count === 1
      ? "claimed" as const
      : "claimed_elsewhere" as const;
  if (effects.expiredBacklog) {
    const ended = effects.expiredBacklog;
    await writeDeliveryAuditSafely({
      vendorId: candidate.vendorId,
      actorLabel,
      action: LIMIT_HOLDS.expired_monthly.action,
      targetType: "EmailDelivery",
      targetId: candidate.id,
      after: { rows: ended.rows, ...(ended.limit > 0 ? { usedThisMonth: ended.used } : {}), limit: ended.limit },
    }, LIMIT_HOLDS.expired_monthly.status);
  }
  if (claim === "claimed") return claim;
  if (claim === "claimed_elsewhere") return { status: claim };
  const { status, action } = LIMIT_HOLDS[claim.outcome];
  const previousErrorCode = underlyingDeliveryErrorCode(candidate.lastErrorCode);
  await writeDeliveryAuditSafely({
    vendorId: candidate.vendorId,
    actorLabel,
    action,
    targetType: "EmailDelivery",
    targetId: candidate.id,
    after: {
      rows: claim.rows,
      // Review NIT-4: without a monthly limit nothing was counted.
      ...(!claim.outcome.endsWith("_monthly") ? { usedToday: claim.used } : claim.limit > 0 ? { usedThisMonth: claim.used } : {}),
      limit: claim.limit,
      ...(claim.resumeAt ? { resumeAt: claim.resumeAt.toISOString() } : {}),
      ...(previousErrorCode ? { previousErrorCode } : {}),
    },
  }, status);
  return { status };
}

export async function dispatchEmailDelivery(
  deliveryId: string,
  actorLabel = "job:email-delivery",
  monthlyUsage = new MonthlyEmailUsageRound(),
) {
  const db = getDb();
  const candidate = await db.emailDelivery.findUnique({ where: { id: deliveryId } });
  if (!candidate) return { status: "missing" as const };
  if (!new Set(["queued", "failed"]).has(candidate.status)) return { status: "not_due" as const };
  if (candidate.nextAttemptAt && candidate.nextAttemptAt > new Date()) return { status: "not_due" as const };
  // F-036: nothing is sent for a suspended vendor (job and post-response hook
  // alike). The row is not claimed, so it stays queued until the suspension
  // is lifted; the send-time snapshot checks below still apply then.
  if (await isVendorSuspendedById(db, candidate.vendorId)) return { status: "vendor_suspended" as const };

  const attemptCount = candidate.attemptCount + 1;
  const release = deliveryLimitRelease(candidate, new Date());
  const claim = await claimForDispatch(candidate, release, actorLabel, monthlyUsage);
  if (claim !== "claimed") return claim;

  const delivery: ClaimedDelivery = { ...candidate, attemptCount };
  // A sequence or delayed automation step e-mail a limit held is as old as
  // its release, not its creation: otherwise the 6-hour staleness rule of its
  // send-time check would drop every deferred one (review M1), also on a retry
  // after the claim cleared the deferral marker (review R-m1).
  const snapshotDelivery: ClaimedDelivery = release && release.releasedAt > delivery.createdAt
    ? { ...delivery, createdAt: release.releasedAt }
    : delivery;
  const suppression = await db.emailSuppression.findUnique({
    where: {
      vendorId_recipientHash: {
        vendorId: delivery.vendorId,
        recipientHash: delivery.recipientHash,
      },
    },
    select: { resubscribedAt: true, reason: true },
  });
  // Requested authentication mail is not a marketing subscription. Its capability
  // still has to pass the send-time validity guard below. A fixed-session
  // cancellation notice is a service message: only a merchant-list
  // unsubscribe skips it, a bounce or complaint suppression still applies.
  if (suppression && !suppression.resubscribedAt && !isSuppressionExempt(delivery.trigger, suppression.reason)) return finalizeSuppressed(delivery);
  // F-3 PR 2「買了就停」: asked before the general snapshot check (which applies
  // the same rule) so the delivery log can say the recipient bought.
  if (await isSequenceEmailStoppedByPurchase(delivery, db)) return finalizeSuperseded(delivery, SEQUENCE_PURCHASED_SUPERSEDED_CODE);
  // WO-B5「看過沒買」: the same for a delayed step of a rule that stops on a purchase.
  if (await isAutomationStepEmailStoppedByPurchase(delivery, db)) return finalizeSuperseded(delivery, AUTOMATION_STEP_PURCHASED_SUPERSEDED_CODE);
  if (!(await isCurrentEmailDeliverySnapshot(snapshotDelivery, new Date()))) {
    return finalizeSuperseded(
      delivery,
      ["form_submission_verification", "student_portal_magic_link"].includes(delivery.trigger)
        ? "verification_superseded"
        : supersededCodeForTrigger(delivery.trigger),
    );
  }
  // Owner policy 2026-11-10: a learner sign-in link never reaches an address
  // this vendor has blacklisted, including one queued just before the block
  // committed (the request-time check in requestMagicLinkAction is the first
  // gate). Automation e-mails get the same send-time check (F-4).
  if (SEND_TIME_BLACKLIST_TRIGGERS.has(delivery.trigger) && await isDeliveryRecipientBlacklisted(db, delivery)) {
    return finalizeSuppressed(delivery, "recipient_blacklisted");
  }

  let sent: { id: string };
  try {
    const payload = revealEmailDeliveryPayload(delivery.payloadEncryptedEnvelope, {
      vendorId: delivery.vendorId,
      deliveryId: delivery.id,
    });
    sent = await sendTransactionalEmail({
      to: payload.recipientEmail,
      subject: payload.subject,
      text: richTextToPlainText(payload.body),
      html: richTextToEmailHtml(payload.body),
      idempotencyKey: delivery.idempotencyKey,
      ...(payload.brand ? { brand: payload.brand } : {}),
    });
  } catch (error) {
    const failure = deliveryError(error);
    const exhausted = !failure.retryable || attemptCount >= delivery.maxAttempts;
    const status = exhausted ? "exhausted" : "failed";
    const finalized = await db.emailDelivery.updateMany({
      where: { id: delivery.id, status: "sending", attemptCount },
      data: {
        status,
        failedAt: new Date(),
        claimedAt: null,
        nextAttemptAt: exhausted ? null : nextAttemptDate(attemptCount),
        // Review R-m1: the retry keeps measuring the 6-hour rule from the release.
        lastErrorCode: release ? limitReleasedCode(release, failure.code) : failure.code,
      },
    });
    if (finalized.count !== 1) return { status: "claimed_elsewhere" as const };
    reportDeliveryFailure(error, "provider_send", status);
    await writeDeliveryAuditSafely({
      vendorId: delivery.vendorId,
      actorLabel,
      action: exhausted ? "email_delivery_exhausted" : "email_delivery_failed",
      targetType: "EmailDelivery",
      targetId: delivery.id,
      after: { status, errorCode: failure.code, attemptCount },
    }, status);
    return { status, errorCode: failure.code };
  }

  const finalized = await db.emailDelivery.updateMany({
    where: { id: delivery.id, status: "sending", attemptCount },
    data: {
      status: "sent",
      providerMessageId: sent.id,
      sentAt: new Date(),
      claimedAt: null,
      nextAttemptAt: null,
      lastErrorCode: null,
    },
  });
  if (finalized.count !== 1) return { status: "claimed_elsewhere" as const };
  await writeDeliveryAuditSafely({
    vendorId: delivery.vendorId,
    actorLabel,
    action: "email_delivery_sent",
    targetType: "EmailDelivery",
    targetId: delivery.id,
    after: { status: "sent", trigger: candidate.trigger, attemptCount },
  }, "sent");
  return { status: "sent" as const };
}

/**
 * Wall-clock budget for the sequence-e-mail pass of one round. Each provider
 * call can take up to 10 s, so the pass stops starting new sends after this
 * (or earlier at the caller's deadline) and leaves the rest to the next round.
 */
export const SEQUENCE_EMAIL_DISPATCH_TIME_BUDGET_MS = 20_000;

/**
 * Sequence e-mails (F-3) and delayed automation step e-mails (F-4) are
 * dispatched on their own quota; every other trigger here.
 */
const TIME_BOUND_TRIGGERS = { notIn: [...DELAYED_STEP_EMAIL_TRIGGERS] };
const DELAYED_STEP_TRIGGERS = { in: [...DELAYED_STEP_EMAIL_TRIGGERS] };

/** lastErrorCode of a delivery the send-time snapshot checks superseded (not a verification mail). */
export function supersededCodeForTrigger(trigger: string) {
  if (trigger === SEQUENCE_EMAIL_TRIGGER) return "sequence_superseded";
  if (trigger === AUTOMATION_STEP_EMAIL_TRIGGER) return "automation_step_superseded";
  return "config_superseded";
}

function staleLeaseCode(previous: string | null) {
  const released = parseLimitReleasedCode(previous);
  return released ? limitReleasedCode(released, "stale_delivery_lease") : "stale_delivery_lease";
}

async function recoverStaleLeases(
  db: ReturnType<typeof getDb>,
  now: Date,
  limit: number,
  trigger: Prisma.EmailDeliveryWhereInput["trigger"],
) {
  const staleCutoff = new Date(now.getTime() - DELIVERY_LEASE_MS);
  const stale = await db.emailDelivery.findMany({
    where: { status: "sending", claimedAt: { lte: staleCutoff }, trigger },
    orderBy: { claimedAt: "asc" },
    take: limit,
  });
  const results: Array<{ deliveryId: string; status: string }> = [];
  for (const delivery of stale) {
    const exhausted = delivery.attemptCount >= delivery.maxAttempts;
    const recovered = await db.emailDelivery.updateMany({
      where: {
        id: delivery.id,
        status: "sending",
        attemptCount: delivery.attemptCount,
        updatedAt: delivery.updatedAt,
      },
      data: {
        status: exhausted ? "exhausted" : "failed",
        claimedAt: null,
        nextAttemptAt: exhausted ? null : now,
        // Review R-m1: a released delayed-step e-mail keeps its release time.
        lastErrorCode: staleLeaseCode(delivery.lastErrorCode),
      },
    });
    results.push({ deliveryId: delivery.id, status: recovered.count === 1 ? (exhausted ? "exhausted" : "recovered") : "claimed_elsewhere" });
  }
  return results;
}

function dueDeliveryWhere(now: Date, trigger: Prisma.EmailDeliveryWhereInput["trigger"]): Prisma.EmailDeliveryWhereInput {
  return {
    status: { in: ["queued", "failed"] },
    nextAttemptAt: { lte: now },
    trigger,
    // F-036: a suspended vendor's queue waits without starving other tenants.
    ...ACTIVE_VENDOR_RELATION,
  };
}

/** Guards the refill loop below; each extra page needs a limit hold first. */
const DISPATCH_MAX_PAGES = 10;

/** Dispatch result of a row whose dispatch threw; the row stays retryable (review m1). */
export const EMAIL_DISPATCH_ERROR_STATUS = "dispatch_error" as const;

const LIMIT_HOLD_STATUSES: ReadonlySet<string> = new Set(Object.values(LIMIT_HOLDS).map((hold) => hold.status));
const NOT_LIMIT_BACKLOG: Prisma.EmailDeliveryWhereInput = {
  OR: [{ lastErrorCode: null }, { NOT: LIMIT_BACKLOG_CODE_WHERE }],
};

/**
 * One page of due rows. Mail a limit held back comes after fresh mail, so a
 * backlog released at midnight never queues ahead of the new day's reminders
 * and confirmations (review M1); mail the monthly limit let go and that waits
 * its turn (monthlyLimitResumedCode) stays in that backlog. The rows of one hold come due
 * together, so they go out in the order they were created.
 */
async function dueDeliveryPage(
  db: ReturnType<typeof getDb>,
  now: Date,
  trigger: Prisma.EmailDeliveryWhereInput["trigger"],
  take: number,
) {
  const fresh = await db.emailDelivery.findMany({
    where: { AND: [dueDeliveryWhere(now, trigger), NOT_LIMIT_BACKLOG] },
    orderBy: { nextAttemptAt: "asc" },
    take,
    select: { id: true },
  });
  if (fresh.length >= take) return fresh;
  const backlog = await db.emailDelivery.findMany({
    where: { AND: [dueDeliveryWhere(now, trigger), LIMIT_BACKLOG_CODE_WHERE] },
    orderBy: [{ nextAttemptAt: "asc" }, { createdAt: "asc" }],
    take: take - fresh.length,
    select: { id: true },
  });
  return [...fresh, ...backlog];
}

/**
 * Dispatches due rows one at a time, each through the claim/lease in
 * dispatchEmailDelivery, until `limit` rows were handled or `stopAt` (epoch
 * ms) passed: no new send starts after `stopAt`. A row a limit held
 * (deferred, skipped or expired) does not use a slot. The vendor's due backlog of the
 * same kind went with it, so the next page holds other vendors' mail and one
 * vendor over its limit never delays the others by a round.
 *
 * Review m1: an error dispatching one row (a lock or transaction timeout, a
 * deadlock) is reported and recorded as `dispatch_error`; the round goes on.
 * An error inside the claim transaction rolls it back, so the row stays queued
 * or failed and is tried again in a later round. An error after the claim
 * leaves the row `sending` until stale-lease recovery returns it to `failed`.
 */
async function dispatchDueBatch(
  db: ReturnType<typeof getDb>,
  now: Date,
  trigger: Prisma.EmailDeliveryWhereInput["trigger"],
  limit: number,
  stopAt: number,
  results: Array<{ deliveryId: string; status: string }>,
) {
  let handled = 0;
  const monthlyUsage = new MonthlyEmailUsageRound();
  for (let page = 0; page < DISPATCH_MAX_PAGES && handled < limit; page += 1) {
    const due = await dueDeliveryPage(db, now, trigger, limit - handled);
    let heldOnPage = false;
    for (const delivery of due) {
      if (Date.now() >= stopAt) return results;
      let status: string;
      try {
        status = (await dispatchEmailDelivery(delivery.id, undefined, monthlyUsage)).status;
      } catch (error) {
        reportDeliveryFailure(error, "dispatch", EMAIL_DISPATCH_ERROR_STATUS);
        status = EMAIL_DISPATCH_ERROR_STATUS;
      }
      results.push({ deliveryId: delivery.id, status });
      // A row held together with an earlier one on this page is `not_due` now; neither uses a slot.
      if (LIMIT_HOLD_STATUSES.has(status)) heldOnPage = true;
      else if (status !== "not_due") handled += 1;
    }
    if (!heldOnPage) break;
  }
  return results;
}

/**
 * Time-bound mail (confirmations, reminders, follow-ups, notices): the round's
 * first dispatch pass, unchanged except that F-3 sequence e-mails and F-4
 * delayed automation step e-mails are left to processDueSequenceEmailDeliveries,
 * so they never take this quota (S1).
 *
 * WO-B10: `limit` defaults to EMAIL_DELIVERY_BATCH_LIMIT (20 when unset), and
 * no new send starts after `deadline` (epoch ms; by default
 * EMAIL_DELIVERY_DISPATCH_ROUTE_BUDGET_MS from now), so a larger limit never
 * pushes the round past its time budget. A plain number is the limit.
 */
export async function processDueEmailDeliveries(options: number | { limit?: number; deadline?: number } = {}) {
  const { limit: requestedLimit, deadline } = typeof options === "number" ? { limit: options, deadline: undefined } : options;
  const db = getDb();
  try {
    await releaseDailyLimitDeferrals();
  } catch (error) {
    // Released next round; this round's due mail still goes out.
    reportDeliveryFailure(error, "daily_limit_release", "failed");
  }
  const now = new Date();
  const limit = Math.max(0, requestedLimit ?? emailDeliveryBatchLimit());
  const stopAt = deadline ?? Date.now() + EMAIL_DELIVERY_DISPATCH_ROUTE_BUDGET_MS;
  const results = await recoverStaleLeases(db, now, limit, TIME_BOUND_TRIGGERS);
  const remaining = Math.max(0, limit - results.length);
  if (remaining === 0) return results;
  return dispatchDueBatch(db, now, TIME_BOUND_TRIGGERS, remaining, stopAt, results);
}

/**
 * F-3 sequence e-mails and F-4 delayed automation step e-mails, on their own
 * quota at the end of the job round. Stops
 * starting sends after SEQUENCE_EMAIL_DISPATCH_TIME_BUDGET_MS or at
 * `deadline` (epoch ms), whichever comes first; the rest waits.
 */
export async function processDueSequenceEmailDeliveries(options: { limit?: number; deadline?: number } = {}) {
  const db = getDb();
  const now = new Date();
  const limit = Math.max(0, options.limit ?? SEQUENCE_EMAIL_DISPATCH_LIMIT);
  const stopAt = Math.min(Date.now() + SEQUENCE_EMAIL_DISPATCH_TIME_BUDGET_MS, options.deadline ?? Number.POSITIVE_INFINITY);
  const results = await recoverStaleLeases(db, now, limit, DELAYED_STEP_TRIGGERS);
  const remaining = Math.max(0, limit - results.length);
  if (remaining === 0) return results;
  return dispatchDueBatch(db, now, DELAYED_STEP_TRIGGERS, remaining, stopAt, results);
}
