"use server";

import { requestedLiveStatus } from "@/lib/live-status-transition";
import { sumLedgerCents } from "@/lib/ledger-cents";
import { resolveSalesProjectBinding, SalesProjectBindingError } from "@/lib/sales-project-binding";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { Prisma, type PaymentTransaction, type PrismaClient } from "@prisma/client";
import { requireVendorFinance, requireVendorManager } from "@/lib/auth";
import { liveManagerAuditActor, writeEvergreenCreateAudit, type EvergreenAuditActor } from "@/lib/evergreen-audit";
import { auditSnapshot, requestAuditMeta, writeAuditLog } from "@/lib/audit";
import { AffiliatePayoutInputError, AffiliatePayoutMutationConflict, closeZeroAffiliatePayoutByMerchant, isAffiliatePayoutMutationConflict, isRepeatedAffiliatePayoutOutcome, isZeroAffiliatePayout, payoutAmountAllowsOutcome, payoutCommissionAmount, payoutOutcomeCommissions, reportPersistentPayoutUniqueConflict } from "@/lib/affiliate-payout-accounting";
import { moveLateAffiliateCommissions } from "@/lib/affiliate-commission-period";
import { affiliatePaidRemunerationFields, affiliateRemunerationPaymentProof, assertAffiliatePayoutFinanceActor } from "@/lib/affiliate-remuneration-quotes";
import { affiliatePayoutsDisabled, AffiliatePayoutsDisabledError } from "@/lib/affiliate-payout-switch";
import { requireRecentMfa } from "@/lib/recent-mfa";
import { requireFinanceAdminStepUp } from "@/lib/finance-step-up";
import { appendCommissionLedgerEntry, commissionLedgerPayableState } from "@/lib/affiliate-commission-accounting";
import { encryptBankAccount, maskBankAccount, resolveStoredBankAccount } from "@/lib/bank-account";
import { monthRange, payoutBatchNumber } from "@/lib/billing";
import { BillingCycleError, generateSettlementForVendor, settlementLockBillingError } from "@/lib/billing-cycle";
import { settlementGeneratedPath } from "@/lib/settlement-generated-path";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import {
  applyPaymentRefundAccounting,
  calculateNetReferenceAmountCents,
} from "@/lib/payment-refund-accounting";
import { executePayUniRefund } from "@/lib/payuni-refund-execution";
import { toSlug } from "@/lib/format";
import { isLiveSlugRace, liveSlugTakenPath, resolveLiveSlugConflict } from "@/lib/live-slug";
import { parseLiveQuotaPolicyForm, LiveQuotaPolicyValidationError, type LiveQuotaPolicy } from "@/lib/live-quota-policy";
import { liveInvalidFieldName, liveStudioDraftFromFormData } from "@/lib/live-studio-draft-client";
import type { LiveStudioDraftPayload } from "@/lib/live-studio-draft";
import { submittedEvergreenWriteData } from "@/lib/live-studio-evergreen";
import type { evergreenWriteData } from "@/lib/evergreen-settings";
import { LIVE_STUDIO_LAST_STEP_INDEX } from "@/lib/live-studio-steps";
import {
  expectedTemplateTrigger,
  haveValidLiveNotificationRuleTemplates,
  parseLiveNotificationRules,
  reconcileLiveNotificationRules,
  type LiveNotificationRuleInput,
} from "@/lib/live-notification-rules";
import { EVERGREEN_ACTIVATION_SELECT, isActiveEvergreenLive, type EvergreenActivationRecord } from "@/lib/evergreen-activation";
import {
  createLiveReminderReconciliationSnapshot,
  queueLiveReminderReconciliation,
  queueLiveReminderReconciliationForCurrentLive,
  type LiveReminderReconciliationSnapshot,
  type LiveReminderTemplateSnapshot,
} from "@/lib/live-reminder-reconciliation";
import {
  materializeLiveNotificationRules,
  supersedeLiveNotificationDeliveriesForLifecycle,
} from "@/lib/live-notification-delivery";
import type { ParsedFixedSession } from "@/lib/live-fixed-sessions";
import { FixedSessionCapacityBelowRegistrationsError, syncLiveSessions } from "@/lib/live-fixed-sessions-store";
import {
  applyLiveSessionChanges,
  LiveSessionModeConflict,
  queueFixedSessionCancellationNoticesSafely,
  resolveSubmittedFixedSessions,
  submittedLiveSchedule,
} from "@/lib/live-fixed-sessions-studio";
import { captureOperationalError } from "@/lib/monitoring";
import { recordLearnerLiveStartedSources } from "@/lib/learner-live-notifications";
import { replaceLiveProductBindings } from "@/lib/live-product-bindings";
import { dispatchLiveStartedLineNotificationsSafely } from "@/lib/line-live-started";
import { recordLivePublicationSafely } from "@/lib/vendor-activation-milestones";
import { assertPaymentMethodReferenceForQuota, PaymentMethodReferenceRequiredError } from "@/lib/payment-method-reference";
import { isCardBindingRequiredForVendor } from "@/lib/feature-gates";
import {
  hasUsableMessageTemplateContent,
  LIVE_REMINDER_EMAIL_TEMPLATE_WHERE,
  REGISTRATION_CONFIRMATION_EMAIL_TEMPLATE_WHERE,
} from "@/lib/message-template";
import { parseSafeExternalHttpUrl } from "@/lib/external-url";
import { parseRegistrationFormFields } from "@/lib/registration-form-fields";
import {
  getLivePublishReadiness,
  requiresLivePublishReadiness,
} from "@/lib/live-publish-readiness";
import { resolveReadyImageAsset } from "@/lib/image-assets";
import { liveReadyVideoWhere, requireBindableVideos, VideoUnavailableForBindingError } from "@/lib/live-video-readiness";
import { isRefusedSelfReportedWaitingUrl, liveWaitingVideoWhere } from "@/lib/live-waiting-video";
import { parseZonedDateTimeLocal } from "@/lib/zoned-date-time";
import { canMarkPayoutBatchExported, canTransitionPayoutItem, derivePayoutBatchStatus, PayoutItemTargetStatus } from "@/lib/payout-state";
import { selectPayoutAccount } from "@/lib/payout-account";
import { confirmedReturnedAccounts, returnedPayoutAccounts } from "@/lib/payout-returned-account";
import { CoursePayoutMutationConflict, syncCoursePayoutsForSettlement } from "@/lib/course-payout-accounting";
import { parseWholeYuanToCents, parseYuanWithCentsToCents } from "@/lib/money-input";
import { applyPostRefundAfterCommit, applyPostRefundInTransaction, postRefundEventType } from "@/lib/payment-post-refund";
import {
  approveSettlementAdjustment,
  closePendingAdjustmentsOnLock,
  parseSettlementAdjustmentInput,
  rejectSettlementAdjustment,
  SettlementAdjustmentError,
  submitSettlementAdjustment,
} from "@/lib/settlement-adjustment";
import { runSerializable } from "@/lib/serializable-retry";
import { assertSettlementLockable, refundSettlementMonthKey, settlementLockErrorCode, settlementLockErrorRedirect } from "@/lib/settlement-period";
import { refundReturnPath, refundReturnPathWithError, refundReturnPathWithSuccess } from "@/lib/refund-return-path";
import { payUniRefundErrorCode } from "@/lib/payuni-refund-outcome";
import { paymentProviderAllowedInRuntime } from "@/lib/payment-providers/runtime-policy";

function text(formData: FormData, key: string, fallback = "") {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : fallback;
}

function optionalText(formData: FormData, key: string) {
  const value = text(formData, key);
  return value.length > 0 ? value : null;
}

function safeExternalUrl(value: string | null, label: string) {
  if (!value) return null;

  const safeUrl = parseSafeExternalHttpUrl(value);
  if (!safeUrl) throw new Error(`${label}必須是有效的 HTTP 或 HTTPS 完整網址。`);
  return safeUrl;
}

/** F-049: optional fee fields; blank is zero, anything malformed is null. */
function optionalFeeCents(formData: FormData, key: string) {
  const value = text(formData, key);
  return value ? parseYuanWithCentsToCents(value) : 0;
}

class RefundValidationError extends Error {}
class PayoutBatchClaimConflict extends Error {}
class SettlementMutationConflict extends Error {}

// P2002 included (F-066): a unique index such as PayoutItem
// (vendorId, settlementId) rejecting a concurrent duplicate is a conflict,
// reported like a lost CAS rather than as a server error.
function isDatabaseTransactionConflict(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error &&
    (error.code === "P2002" || error.code === "P2025" || error.code === "P2034");
}

function isSettlementMutationConflict(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error &&
    (error.code === "P2002" || error.code === "P2025" || error.code === "P2034");
}

function isSerializationConflict(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2034";
}


const REFUND_TRANSACTION_MAX_ATTEMPTS = 3;

async function finishRefundAction(input: {
  transaction: PaymentTransaction;
  updated: PaymentTransaction;
  actor: { id: string; label: string };
  /** Already validated by `refundReturnPath`. */
  returnPath: string;
}) {
  await writeAuditLog({
    vendorId: input.transaction.vendorId,
    actorId: input.actor.id,
    actorLabel: input.actor.label,
    action: "refund_payment_transaction",
    targetType: "PaymentTransaction",
    targetId: input.transaction.id,
    before: auditSnapshot(input.transaction),
    after: auditSnapshot(input.updated),
  });
  revalidateRefundPages();
  redirect(refundReturnPathWithSuccess(input.returnPath));
}

function revalidateRefundPages() {
  revalidatePath("/admin/billing/dashboard");
  revalidatePath("/admin/billing/refunds");
  revalidatePath("/admin/billing/settlements");
}

async function requireLiveQuotaPaymentMethod(
  db: PrismaClient,
  vendorId: string,
  quotaPolicy: Pick<LiveQuotaPolicy, "customAllocations" | "memberQuotas" | "pageQuotas" | "quotaPayerScope">,
  id: string | null,
  draftId: string,
) {
  const quotaMemberIds = [
    ...quotaPolicy.customAllocations.map((allocation) => allocation.membershipId),
    ...quotaPolicy.memberQuotas.map((quota) => quota.membershipId),
  ];
  if (quotaMemberIds.length === 0 && quotaPolicy.pageQuotas.length === 0) return;
  if (!await isCardBindingRequiredForVendor(db, vendorId)) return; // funnel_binding closed (F-002)
  try {
    await assertPaymentMethodReferenceForQuota(db, {
      vendorId,
      payerScope: quotaPolicy.quotaPayerScope,
      memberIds: quotaMemberIds,
    });
  } catch (error) {
    if (error instanceof PaymentMethodReferenceRequiredError) redirect(
      id
        ? `/lives/${encodeURIComponent(id)}/edit?error=payment_method_required`
        : `/lives/new?error=payment_method_required&draft=${encodeURIComponent(draftId)}`,
    );
    throw error;
  }
}

/**
 * Where a live and its registration form must agree: a new live needs a project
 * once the vendor has one to choose, and a form that already sits in one project
 * cannot be attached to a live in another. Returns the `?error=` code, or null.
 */
async function redirectOnLiveProjectViolation(input: {
  db: ReturnType<typeof getDb>;
  vendorId: string;
  liveId: string | null;
  submittedProjectId: string | undefined;
  existingLive: { projectId: string | null; formId: string | null } | null;
  registrationForm: { id: string; projectId: string | null } | null;
  createDraftSuffix: string;
}) {
  const isCreate = input.liveId === null;
  const liveProjectId = isCreate ? input.submittedProjectId : input.existingLive?.projectId;
  let violation: "project_required" | "form_project_mismatch" | null = null;
  if (isCreate && !liveProjectId) {
    // A vendor with no selectable project at all keeps creating unbound lives.
    const selectable = await input.db.salesProject.count({ where: { vendorId: input.vendorId, status: { not: "archived" } } });
    if (selectable > 0) violation = "project_required";
  }
  // Only a new live or a changed form is compared: older data that already disagrees stays editable.
  const formChanged = isCreate || input.existingLive?.formId !== input.registrationForm?.id;
  const formProjectId = input.registrationForm?.projectId;
  if (formChanged && formProjectId && liveProjectId && formProjectId !== liveProjectId) violation = "form_project_mismatch";
  if (!violation) return;
  redirect(input.liveId
    ? `/lives/${encodeURIComponent(input.liveId)}/edit?error=${violation}`
    : `/lives/new?error=${violation}${input.createDraftSuffix}`);
}

function hasInvalidLiveReferences(input: {
  liveMissing: boolean;
  productCount: number;
  expectedProductCount: number;
  videoMissing: boolean;
  waitingVideoMissing: boolean;
  formMissing: boolean;
  templateMissing: boolean;
  reminderTemplateMissing: boolean;
  scriptMissing: boolean;
  affiliateMissing: boolean;
  customMembershipMissing: boolean;
  quotaPageCount: number;
  expectedQuotaPageCount: number;
}) {
  return input.liveMissing
    || input.productCount !== input.expectedProductCount
    || input.videoMissing
    || input.waitingVideoMissing
    || input.formMissing
    || input.templateMissing
    || input.reminderTemplateMissing
    || input.scriptMissing
    || input.affiliateMissing
    || input.customMembershipMissing
    || input.quotaPageCount !== input.expectedQuotaPageCount;
}

function isMissingDefaultAffiliate(
  code: string | null,
  affiliate: { id: string } | null,
) {
  return code !== null && affiliate === null;
}

function optionalDraftReference(value: string | undefined) {
  return value ? value : null;
}

/**
 * 開播前等候影片: the id to store, and whether a submitted id is refused: it did
 * not resolve to a short ready VOD of this vendor, it is the Live's own main
 * video (the unmetered waiting loop must never carry the show, review M-1), or
 * it is a merchant-entered URL (self-reported length) that is not a direct .mp4,
 * .webm or .mov file or points at Cloudflare Stream (review m-A, #736 m-1).
 */
function waitingVideoBinding(
  submittedId: string | null,
  resolved: { id: string; sourceType: string; videoUrl: string } | null,
  mainVideoId: string | null,
) {
  const missing = submittedId !== null
    && (!resolved || submittedId === mainVideoId || isRefusedSelfReportedWaitingUrl(resolved));
  return { waitingVideoId: missing ? null : resolved?.id ?? null, missing };
}

type LiveMutationData = {
  title: string;
  slug: string;
  description: string | null;
  scheduledAt: Date;
  status: string;
  videoId: string | null;
  formId: string | null;
  messageTemplateId: string | null;
  liveReminderTemplateId: string | null;
  liveReminderOffsetMinutes: number;
  interactionScriptId: string | null;
  heroImageUrl: string | null;
  heroImageAssetId: string | null;
  waitingVideoId: string | null;
  accentCopy: string | null;
  replayEnabled: boolean;
  replayAvailableUntil: Date | null;
  streamMode: string;
  quotaPolicy: Prisma.InputJsonValue;
  sessionMode: string;
  sessionRegistrationCutoffMinutes: number;
  sessionReplayWindowHours: number | null;
} & Partial<ReturnType<typeof evergreenWriteData>>;

class LiveLegacyBindingConflict extends Error {}

function parseLiveDraftClaim(formData: FormData, liveId: string | null) {
  const draftId = optionalText(formData, "liveDraftId");
  const revisionText = text(formData, "liveDraftRevision");
  const revision = /^\d{1,9}$/u.test(revisionText) ? Number.parseInt(revisionText, 10) : 0;
  const conflictPath = liveId
    ? `/lives/${encodeURIComponent(liveId)}/edit?error=draft_conflict`
    : `/lives/new?error=draft_conflict${draftId ? `&draft=${encodeURIComponent(draftId)}` : ""}`;
  if (!draftId || draftId.length > 128 || revision < 1) redirect(conflictPath);
  return { draftId, revision, conflictPath };
}

async function commitLiveDraft(input: {
  db: PrismaClient;
  vendorId: string;
  liveId: string | null;
  draftId: string;
  revision: number;
  expectedDraftPayload: LiveStudioDraftPayload;
  data: LiveMutationData;
  productIds: string[];
  reminderReconciliationSnapshot: LiveReminderReconciliationSnapshot | null;
  notificationRules: LiveNotificationRuleInput[];
  expectedLegacyBinding: { templateId: string | null; offsetMinutes: number } | null;
  /** Validated 指定場次 rows, or null for a Live with one shared start. */
  fixedSessions: ParsedFixedSession[] | null;
  auditActor: EvergreenAuditActor | null; // the signed-in manager, resolved before the transaction
}) {
  const transitionAt = new Date();
  if (input.liveId) {
    try {
      return await input.db.$transaction(async (tx) => {
      const claimedDraft = await tx.liveStudioDraft.updateMany({
        where: {
          id: input.draftId,
          vendorId: input.vendorId,
          liveId: input.liveId,
          revision: input.revision,
          payload: { equals: input.expectedDraftPayload as Prisma.InputJsonValue },
          consumedAt: null,
          expiresAt: { gt: transitionAt },
        },
        data: { revision: { increment: 1 } },
      });
      if (claimedDraft.count !== 1) return null; await requireBindableVideos(tx, input.vendorId, [input.data.videoId, input.data.waitingVideoId]);
      const expectedBinding = input.expectedLegacyBinding;
      if (!expectedBinding) throw new LiveLegacyBindingConflict();
      const bindingClaim = await tx.live.updateMany({
        where: {
          id: input.liveId!,
          vendorId: input.vendorId,
          liveReminderTemplateId: expectedBinding.templateId,
          liveReminderOffsetMinutes: expectedBinding.offsetMinutes,
        },
        data: { liveReminderOffsetMinutes: expectedBinding.offsetMinutes },
      });
      if (bindingClaim.count !== 1) throw new LiveLegacyBindingConflict();
      const currentLive = await tx.live.findFirst({
        where: { id: input.liveId!, vendorId: input.vendorId },
        select: { status: true, startedAt: true, endedAt: true, sessionMode: true, isEvergreen: true },
      });
      if (!currentLive) return null;
      const lifecycleData: LiveMutationData & { startedAt?: Date | null; endedAt?: Date | null } = { ...input.data };
      if (currentLive.status === "scheduled" && input.data.status === "live" && !currentLive.startedAt) {
        lifecycleData.startedAt = transitionAt;
      }
      if (currentLive.status === "live" && input.data.status === "ended" && !currentLive.endedAt) {
        lifecycleData.endedAt = transitionAt;
      }
      const startsNewSession = ["ended", "draft"].includes(currentLive.status) && input.data.status === "scheduled";
      if (startsNewSession) {
        lifecycleData.startedAt = null;
        lifecycleData.endedAt = null;
      }
      await tx.live.update({ where: { id: input.liveId!, vendorId: input.vendorId }, data: lifecycleData });
      await applyLiveSessionChanges(tx, {
        vendorId: input.vendorId,
        liveId: input.liveId!,
        fixedSessions: input.fixedSessions,
        previousSessionMode: currentLive.sessionMode,
      });
      if (currentLive.status === "scheduled" && input.data.status === "live") {
        await supersedeLiveNotificationDeliveriesForLifecycle(tx, {
          vendorId: input.vendorId,
          liveId: input.liveId!,
          triggers: ["before_live"],
        });
      } else if (currentLive.status === "live" && input.data.status === "ended") {
        await supersedeLiveNotificationDeliveriesForLifecycle(tx, {
          vendorId: input.vendorId,
          liveId: input.liveId!,
          triggers: ["before_live", "during_live"],
        });
      } else if (startsNewSession) {
        await supersedeLiveNotificationDeliveriesForLifecycle(tx, {
          vendorId: input.vendorId,
          liveId: input.liveId!,
          triggers: ["before_live", "during_live"],
        });
      }
      await replaceLiveProductBindings(tx, { vendorId: input.vendorId, liveId: input.liveId!, productIds: input.productIds }, { auditActor: input.auditActor, previousLive: currentLive, startsNewSession });
      if (currentLive.status === "scheduled" && input.data.status === "live") {
        await recordLearnerLiveStartedSources(tx, { vendorId: input.vendorId, liveId: input.liveId!, startedAt: lifecycleData.startedAt ?? currentLive.startedAt ?? transitionAt });
      }
      const notificationReconciliation = await reconcileLiveNotificationRules(tx, {
        vendorId: input.vendorId,
        liveId: input.liveId!,
        rules: input.notificationRules,
      });
      // A fixed-session Live (before or after this save) reconciles from the
      // state just written, because the session rows are part of its digest.
      const usesFixedSessions = input.fixedSessions !== null || currentLive.sessionMode === "fixed_sessions";
      const reminderReconciliation = usesFixedSessions
        ? await queueLiveReminderReconciliationForCurrentLive(tx, { vendorId: input.vendorId, liveId: input.liveId!, now: transitionAt })
        : input.reminderReconciliationSnapshot
          ? await queueLiveReminderReconciliation(tx, input.reminderReconciliationSnapshot, transitionAt)
          : null;
      return {
        id: input.liveId!,
        created: false,
        liveStartedAt: currentLive.status === "scheduled" && input.data.status === "live" ? transitionAt : null,
        reminderReconciliationStatus: reminderReconciliation?.status ?? null,
        notificationRuleIds: notificationReconciliation.materializeRuleIds,
      };
      });
    } catch (error) {
      if (error instanceof LiveLegacyBindingConflict
        || (typeof error === "object" && error !== null && "code" in error && error.code === "P2034")) return null;
      throw error;
    }
  }

  return input.db.$transaction(async (tx) => {
    // Validate the tenant-scoped project before consuming the draft or creating resources.
    const projectId = await resolveSalesProjectBinding(tx, input.vendorId, input.expectedDraftPayload.projectId ?? null);
    const claimedDraft = await tx.liveStudioDraft.updateMany({
      where: {
        id: input.draftId,
        vendorId: input.vendorId,
        liveId: null,
        revision: input.revision,
        payload: { equals: input.expectedDraftPayload as Prisma.InputJsonValue },
        consumedAt: null,
        expiresAt: { gt: transitionAt },
      },
      data: { consumedAt: transitionAt },
    });
    if (claimedDraft.count !== 1) return null; await requireBindableVideos(tx, input.vendorId, [input.data.videoId, input.data.waitingVideoId]);
    const live = await tx.live.create({
      data: {
        ...input.data,
        ...(projectId ? { projectId } : {}),
        vendorId: input.vendorId,
        products: {
          // LiveProduct's live relation is the composite (vendorId, liveId), so
          // the nested create inherits vendorId from this live; passing it again
          // is rejected by Prisma ("Unknown argument `vendorId`"). The composite
          // (vendorId, productId) FK still binds every product to this vendor.
          create: input.productIds.map((productId, index) => ({
            productId,
            sortOrder: index + 1,
            isPinned: index === 0,
          })),
        },
      },
    });
    if (input.data.isEvergreen && input.auditActor) await writeEvergreenCreateAudit(tx, { vendorId: input.vendorId, liveId: live.id, data: input.data, sourceVideoId: live.videoId, actor: input.auditActor });
    if (input.fixedSessions) {
      await syncLiveSessions(tx, { vendorId: input.vendorId, liveId: live.id, sessions: input.fixedSessions });
    }
    const notificationReconciliation = await reconcileLiveNotificationRules(tx, {
      vendorId: input.vendorId,
      liveId: live.id,
      rules: input.notificationRules,
    });
    return { id: live.id, created: true, liveStartedAt: null, reminderReconciliationStatus: null, notificationRuleIds: notificationReconciliation.materializeRuleIds };
  });
}

function isForeignKeyViolation(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2003";
}

async function commitLiveDraftOrRedirect(
  input: Parameters<typeof commitLiveDraft>[0],
  invalidReferencePath: string,
  slugTakenPath: string,
  invalidDraftPath: string,
) {
  try {
    return await commitLiveDraft(input);
  } catch (error) {
    if (error instanceof SalesProjectBindingError || error instanceof VideoUnavailableForBindingError) redirect(invalidReferencePath);
    // Nothing was written: the transaction rolled back.
    if (error instanceof FixedSessionCapacityBelowRegistrationsError || error instanceof LiveSessionModeConflict) {
      redirect(`${invalidDraftPath}&field=${error instanceof LiveSessionModeConflict ? "sessionMode" : "fixedSessions"}`);
    }
    // A reference that stopped belonging to this vendor between validation and
    // the write trips a composite tenant FK; the transaction rolled back.
    if (isForeignKeyViolation(error)) redirect(invalidReferencePath);
    if (await isLiveSlugRace(input.db, error, input.data.slug, input.liveId)) redirect(slugTakenPath);
    throw error;
  }
}

/** 直播網址全站唯一：送出前先檢查（順序見 resolveLiveSlugConflict），撞名時回到欄位錯誤並保留草稿。 */
async function requireLiveSlugAvailable(
  db: PrismaClient,
  input: Parameters<typeof resolveLiveSlugConflict>[1] & { draftClaim: { conflictPath: string }; slugTakenPath: string },
) {
  const conflict = await resolveLiveSlugConflict(db, input);
  if (conflict) redirect(conflict === "draft_conflict" ? input.draftClaim.conflictPath : input.slugTakenPath);
}

function parseSubmittedLiveDraft(
  formData: FormData,
  liveId: string | null,
  draftId: string,
  vendorTimeZone: string,
) {
  const suffix = liveId ? "" : `&draft=${encodeURIComponent(draftId)}`;
  const invalidDraftPath = liveId
    ? `/lives/${encodeURIComponent(liveId)}/edit?error=invalid_draft`
    : `/lives/new?error=invalid_draft${suffix}`;
  let payload: LiveStudioDraftPayload;
  try {
    // The client saves the claimed draft from the final step; the payload claim compares it exactly.
    payload = liveStudioDraftFromFormData(formData, LIVE_STUDIO_LAST_STEP_INDEX);
  } catch (error) {
    const field = liveInvalidFieldName(error);
    redirect(field ? `${invalidDraftPath}&field=${encodeURIComponent(field)}` : invalidDraftPath);
  }
  // Project context is create-only; edits cannot move an existing live.
  if (liveId && payload.projectId) redirect(invalidDraftPath);
  const slug = toSlug(payload.slug);
  // A fixed-session Live derives scheduledAt from its sessions (resolveSubmittedFixedSessions).
  const fixedSessions = payload.sessionMode === "fixed_sessions";
  if (!payload.title || !slug || (!payload.scheduledAt && !fixedSessions)) {
    redirect(invalidDraftPath);
  }
  let scheduledAt: Date;
  let replayAvailableUntil: Date | null = null;
  try {
    scheduledAt = payload.scheduledAt ? parseZonedDateTimeLocal(payload.scheduledAt, vendorTimeZone) : new Date(0);
    if (payload.replayEnabled && payload.replayAvailableUntil) {
      replayAvailableUntil = parseZonedDateTimeLocal(payload.replayAvailableUntil, vendorTimeZone);
    }
  } catch {
    redirect(invalidDraftPath);
  }
  return { payload, scheduledAt, replayAvailableUntil, slug, suffix, invalidDraftPath };
}

function requireValidReplayDeadline(input: {
  replayAvailableUntil: Date | null;
  scheduledAt: Date;
  streamMode: LiveStudioDraftPayload["streamMode"];
  video: { durationSec: number | null } | null;
  invalidDraftPath: string;
}) {
  if (!input.replayAvailableUntil) return;
  // Every rejection below is about the replay deadline, so the studio focuses that field.
  const invalidReplayDeadlinePath = `${input.invalidDraftPath}&field=replayAvailableUntil`;
  let earliestDeadline = input.scheduledAt;
  if (input.streamMode === "vod") {
    const durationSec = input.video?.durationSec;
    if (typeof durationSec !== "number" || !Number.isSafeInteger(durationSec) || durationSec <= 0) {
      redirect(invalidReplayDeadlinePath);
    }
    const naturalCompletionMs = input.scheduledAt.getTime() + durationSec * 1_000;
    if (!Number.isSafeInteger(naturalCompletionMs)) redirect(invalidReplayDeadlinePath);
    earliestDeadline = new Date(naturalCompletionMs);
  }
  if (input.replayAvailableUntil.getTime() <= earliestDeadline.getTime()) {
    redirect(invalidReplayDeadlinePath);
  }
}

function parseSubmittedLiveQuotaPolicy(
  payload: LiveStudioDraftPayload,
  liveId: string | null,
  createDraftSuffix: string,
) {
  try {
    return parseLiveQuotaPolicyForm({
      affiliateMode: payload.affiliateMode,
      defaultAffiliateCode: payload.defaultAffiliateCode || null,
      maxConcurrentViewers: Number.parseInt(payload.maxConcurrentViewers, 10),
      stopWhenCreditsBelow: Number.parseInt(payload.stopWhenCreditsBelow, 10),
      quotaPayerScope: payload.quotaPayerScope,
      usageAttributionMode: payload.usageAttributionMode,
      splitOwnerBps: Number.parseInt(payload.splitOwnerBps, 10),
      splitPromoterBps: Number.parseInt(payload.splitPromoterBps, 10),
      customAllocations: payload.customAllocations || null,
      memberQuotas: payload.memberQuotas || null,
      pageQuotas: payload.pageQuotas || null,
    });
  } catch (error) {
    if (error instanceof LiveQuotaPolicyValidationError) redirect(
      liveId
        ? `/lives/${encodeURIComponent(liveId)}/edit?error=invalid_policy`
        : `/lives/new?error=invalid_policy${createDraftSuffix}`,
    );
    throw error;
  }
}

async function resolveSubmittedLiveReferences(input: {
  db: PrismaClient;
  vendorId: string;
  liveId: string | null;
  productIds: string[];
  videoId: string | null;
  formId: string | null;
  messageTemplateId: string | null;
  liveReminderTemplateId: string | null;
  notificationRules: LiveNotificationRuleInput[];
  interactionScriptId: string | null;
  defaultAffiliateCode: string | null;
  heroImageAssetId: string | null;
  waitingVideoId: string | null;
  quotaPageIds: string[];
  invalidReferencePath: string;
}) {
  const [existingLive, products, video, registrationForm, messageTemplate, liveReminderTemplate, notificationTemplates, interactionScript, defaultAffiliate, heroImageAsset, quotaPages, waitingVideo] = await Promise.all([
    input.liveId
      ? input.db.live.findFirst({
          where: { id: input.liveId, vendorId: input.vendorId },
          select: {
            ...EVERGREEN_ACTIVATION_SELECT,
            id: true,
            slug: true,
            title: true,
            scheduledAt: true,
            liveReminderTemplateId: true,
            liveReminderOffsetMinutes: true,
            projectId: true,
            formId: true,
          },
        })
      : Promise.resolve(null),
    input.productIds.length > 0
      ? input.db.product.findMany({ where: { vendorId: input.vendorId, id: { in: input.productIds }, isActive: true, fulfillmentTypeConfirmed: true }, select: { id: true } })
      : Promise.resolve([]),
    input.videoId ? input.db.video.findFirst({ where: liveReadyVideoWhere(input.vendorId, input.videoId), select: { id: true, durationSec: true } }) : Promise.resolve(null),
    input.formId ? input.db.registrationForm.findFirst({
      where: { id: input.formId, vendorId: input.vendorId, isActive: true },
      select: { id: true, fields: true, projectId: true },
    }) : Promise.resolve(null),
    input.messageTemplateId ? input.db.messageTemplate.findFirst({
      where: {
        id: input.messageTemplateId,
        vendorId: input.vendorId,
        ...REGISTRATION_CONFIRMATION_EMAIL_TEMPLATE_WHERE,
      },
      select: { id: true, subject: true, body: true },
    }) : Promise.resolve(null),
    input.liveReminderTemplateId ? input.db.messageTemplate.findFirst({
      where: {
        id: input.liveReminderTemplateId,
        vendorId: input.vendorId,
        ...LIVE_REMINDER_EMAIL_TEMPLATE_WHERE,
      },
      select: {
        id: true,
        vendorId: true,
        channel: true,
        trigger: true,
        subject: true,
        body: true,
        isActive: true,
        updatedAt: true,
      },
    }) : Promise.resolve(null),
    input.notificationRules.length > 0 ? input.db.messageTemplate.findMany({
      where: {
        vendorId: input.vendorId,
        id: { in: [...new Set(input.notificationRules.map((rule) => rule.messageTemplateId))] },
        channel: "email",
        isActive: true,
      },
      select: {
        id: true,
        vendorId: true,
        channel: true,
        trigger: true,
        subject: true,
        body: true,
        isActive: true,
        updatedAt: true,
      },
    }) : Promise.resolve([]),
    input.interactionScriptId ? input.db.interactionScript.findFirst({ where: { id: input.interactionScriptId, vendorId: input.vendorId, status: "published" }, select: { id: true } }) : Promise.resolve(null),
    input.defaultAffiliateCode ? input.db.affiliate.findFirst({
      where: { vendorId: input.vendorId, code: input.defaultAffiliateCode, isActive: true },
      select: { id: true },
    }) : Promise.resolve(null),
    resolveReadyImageAsset(input.db, { vendorId: input.vendorId, assetId: input.heroImageAssetId })
      .catch(() => redirect(input.invalidReferencePath)),
    input.quotaPageIds.length > 0
      ? input.db.partnerFunnelPage.findMany({ where: { vendorId: input.vendorId, id: { in: input.quotaPageIds } }, select: { id: true } })
      : Promise.resolve([]),
    // 開播前等候影片: a ready VOD of the current vendor up to 5 minutes long (the composite FK enforces the vendor again);
    // the source type and URL only decide whether a self-reported URL is refused (not a direct file, or on Stream).
    input.waitingVideoId
      ? input.db.video.findFirst({ where: liveWaitingVideoWhere(input.vendorId, input.waitingVideoId), select: { id: true, sourceType: true, videoUrl: true } })
      : Promise.resolve(null),
  ]);
  return { existingLive, products, video, registrationForm, messageTemplate, liveReminderTemplate, notificationTemplates, interactionScript, defaultAffiliate, heroImageAsset, quotaPages, waitingVideo };
}

function requireSubmittedLivePublishReadiness(input: {
  liveId: string | null;
  draftId: string;
  requestedStatus: string;
  replayEnabled: boolean;
  studioPreset: LiveStudioDraftPayload["studioPreset"];
  productCount: number;
  productsReady: boolean;
  videoReady: boolean;
  registrationFormFields: unknown;
  registrationEmail: { subject: string | null; body: string } | null;
  liveReminderEmail: { subject: string | null; body: string } | null;
  interactionScriptReady: boolean;
}) {
  const readiness = getLivePublishReadiness({
    studioPreset: input.studioPreset,
    productCount: input.productCount,
    productsReady: input.productsReady,
    videoReady: input.videoReady,
    formReady: parseRegistrationFormFields(input.registrationFormFields).success,
    registrationEmailReady: Boolean(input.registrationEmail && hasUsableMessageTemplateContent(input.registrationEmail)),
    liveReminderEmailReady: Boolean(input.liveReminderEmail && hasUsableMessageTemplateContent(input.liveReminderEmail)),
    interactionScriptReady: input.interactionScriptReady,
  });
  if (!requiresLivePublishReadiness(input.requestedStatus, input.replayEnabled) || readiness.ready) return;
  redirect(
    input.liveId
      ? `/lives/${encodeURIComponent(input.liveId)}/edit?error=publish_not_ready`
      : `/lives/new?error=publish_not_ready&draft=${encodeURIComponent(input.draftId)}`,
  );
}

/** The shared evergreen rule applied to the Live as this edit will write it. */
function evergreenActiveAfterLiveUpdate(
  existingLive: Omit<EvergreenActivationRecord, "video"> | null,
  next: { status: string; streamMode: string; video: { durationSec: number | null } | null },
) {
  if (!existingLive) return false;
  return isActiveEvergreenLive({
    ...existingLive,
    status: next.status,
    streamMode: next.streamMode,
    video: next.video ? { durationSec: next.video.durationSec } : null,
  });
}

function liveReminderSnapshotAfterUpdate(input: {
  vendorId: string;
  liveId: string | null;
  existingLive: {
    slug: string;
    title: string;
    status: string;
    scheduledAt: Date;
    liveReminderTemplateId: string | null;
    liveReminderOffsetMinutes: number;
    isEvergreen?: boolean | null;
  } | null;
  /** Post-write evergreen state: an active evergreen Live has no fixed-time reminder. */
  evergreenActive: boolean;
  requestedTitle: string;
  requestedSlug: string;
  requestedStatus: string;
  scheduledAt: Date;
  reminderOffsetMinutes: number;
  template: LiveReminderTemplateSnapshot | null;
}) {
  const existing = input.existingLive;
  if (!input.liveId || !existing) return null;
  const previousActive = ["scheduled", "live"].includes(existing.status);
  const nextActive = ["scheduled", "live"].includes(input.requestedStatus);
  const templateId = input.template?.id ?? null;
  const changed = existing.slug !== input.requestedSlug
    || existing.title !== input.requestedTitle
    || existing.scheduledAt.getTime() !== input.scheduledAt.getTime()
    || existing.liveReminderTemplateId !== templateId
    || existing.liveReminderOffsetMinutes !== input.reminderOffsetMinutes
    || (previousActive !== nextActive && (existing.liveReminderTemplateId !== null || templateId !== null))
    // An evergreen-flagged Live may switch between evergreen and fixed time on any edit.
    || existing.isEvergreen === true || input.evergreenActive;
  if (!changed) return null;
  return createLiveReminderReconciliationSnapshot({
    vendorId: input.vendorId,
    liveId: input.liveId,
    liveSlug: input.requestedSlug,
    liveTitle: input.requestedTitle,
    liveStatus: input.requestedStatus,
    scheduledAt: input.scheduledAt,
    reminderOffsetMinutes: input.reminderOffsetMinutes,
    template: input.template,
    evergreenActive: input.evergreenActive,
  });
}

function liveReminderReconciliationNotice(status: string | null) {
  if (!status) return null;
  return ["cancelled", "reused_cancelled"].includes(status)
    ? "reminders_cancelled"
    : "reminders_reconciling";
}

function parseSubmittedNotificationRuleDraft(
  submittedDraft: LiveStudioDraftPayload,
  invalidDraftPath: string,
) {
  const parsed = parseLiveNotificationRules(submittedDraft.notificationRules);
  if (!parsed.success) redirect(invalidDraftPath);
  return parsed.data;
}

function requireValidNotificationRuleTemplates(input: {
  rules: LiveNotificationRuleInput[];
  templates: Array<{ id: string; vendorId: string; channel: string; trigger: string; isActive: boolean }>;
  vendorId: string;
  invalidReferencePath: string;
}) {
  if (!haveValidLiveNotificationRuleTemplates(input.rules, input.templates, input.vendorId)) {
    redirect(input.invalidReferencePath);
  }
}

async function resolveAuthoritativeLegacyReminder(input: {
  db: PrismaClient;
  vendorId: string;
  existingLive: {
    liveReminderTemplateId: string | null;
    liveReminderOffsetMinutes: number;
  } | null;
  submittedOffsetMinutes: number;
  notificationRules: LiveNotificationRuleInput[];
  notificationTemplates: LiveReminderTemplateSnapshot[];
}) {
  if (!input.existingLive) {
    const firstActiveBeforeLiveRule = input.notificationRules
      .filter((rule) => rule.trigger === "before_live" && rule.isActive)
      .sort((left, right) => left.sortOrder - right.sortOrder)[0];
    const reminderTemplate = firstActiveBeforeLiveRule
      ? input.notificationTemplates.find((template) => (
          template.id === firstActiveBeforeLiveRule.messageTemplateId
          && template.vendorId === input.vendorId
          && template.channel === "email"
          && template.isActive
          && template.trigger === expectedTemplateTrigger(firstActiveBeforeLiveRule.trigger)
        ))
      : undefined;

    return reminderTemplate && firstActiveBeforeLiveRule
      ? {
          templateId: reminderTemplate.id,
          offsetMinutes: firstActiveBeforeLiveRule.offsetMinutes,
          template: reminderTemplate,
          missing: false,
        }
      : { templateId: null, offsetMinutes: input.submittedOffsetMinutes, template: null, missing: false };
  }
  const templateId = input.existingLive.liveReminderTemplateId;
  const template = templateId
    ? await input.db.messageTemplate.findFirst({
        where: { id: templateId, vendorId: input.vendorId },
        select: {
          id: true,
          vendorId: true,
          channel: true,
          trigger: true,
          subject: true,
          body: true,
          isActive: true,
          updatedAt: true,
        },
      })
    : null;
  return {
    templateId,
    offsetMinutes: input.existingLive.liveReminderOffsetMinutes,
    template,
    missing: Boolean(templateId && !template),
  };
}

export async function upsertLiveAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const vendor = await requireVendorManager();
  const id = optionalText(formData, "id");
  const draftClaim = parseLiveDraftClaim(formData, id);
  const parsedSubmission = parseSubmittedLiveDraft(formData, id, draftClaim.draftId, vendor.timezone);
  const submittedDraft = parsedSubmission.payload;
  const notificationRules = parseSubmittedNotificationRuleDraft(submittedDraft, parsedSubmission.invalidDraftPath);
  const createDraftSuffix = parsedSubmission.suffix;
  const rawProductIds = submittedDraft.productIds;
  const productIds = [...new Set(rawProductIds.map((productId) => productId.trim()).filter(Boolean))];
  const videoId = optionalDraftReference(submittedDraft.videoId);
  const formId = optionalDraftReference(submittedDraft.formId);
  const messageTemplateId = optionalDraftReference(submittedDraft.messageTemplateId);
  const interactionScriptId = optionalDraftReference(submittedDraft.interactionScriptId);
  const heroImageAssetId = optionalDraftReference(submittedDraft.heroImageAssetId);
  const waitingVideoId = optionalDraftReference(submittedDraft.waitingVideoId);
  const quotaPolicy = parseSubmittedLiveQuotaPolicy(submittedDraft, id, createDraftSuffix);
  const invalidReferencePath = id
    ? `/lives/${encodeURIComponent(id)}/edit?error=invalid_reference`
    : `/lives/new?error=invalid_reference${createDraftSuffix}`;
  const referenceIds = [id, videoId, formId, messageTemplateId, interactionScriptId, heroImageAssetId, waitingVideoId, ...productIds, ...notificationRules.map((rule) => rule.messageTemplateId)].filter(
    (value): value is string => value !== null,
  );
  if (productIds.length > 100 || rawProductIds.length !== productIds.length || referenceIds.some((value) => value.length > 128)) {
    redirect(invalidReferencePath);
  }
  const db = getDb();
  const slugTakenPath = liveSlugTakenPath(id, createDraftSuffix);
  const quotaMembershipIds = [
    ...quotaPolicy.customAllocations.map((allocation) => allocation.membershipId),
    ...quotaPolicy.memberQuotas.map((quota) => quota.membershipId),
  ];
  const quotaPageIds = quotaPolicy.pageQuotas.map((quota) => quota.pageId);
  const references = await resolveSubmittedLiveReferences({
    db,
    vendorId: vendor.id,
    liveId: id,
    productIds,
    videoId,
    formId,
    messageTemplateId,
    liveReminderTemplateId: null,
    notificationRules,
    interactionScriptId,
    defaultAffiliateCode: quotaPolicy.defaultAffiliateCode,
    heroImageAssetId,
    waitingVideoId,
    quotaPageIds,
    invalidReferencePath,
  });
  const {
    existingLive,
    products,
    video,
    registrationForm,
    messageTemplate,
    liveReminderTemplate: ignoredSubmittedReminderTemplate,
    notificationTemplates,
    interactionScript,
    defaultAffiliate,
    heroImageAsset,
    quotaPages,
    waitingVideo,
  } = references;
  const waitingVideoBound = waitingVideoBinding(waitingVideoId, waitingVideo, videoId);
  void ignoredSubmittedReminderTemplate;
  // 排除條件只用已驗證屬於目前 vendor 的 live，避免用別人的 live id 探測 slug 歸屬。
  await requireLiveSlugAvailable(db, { vendorId: vendor.id, slug: parsedSubmission.slug, existingLive, draftClaim, slugTakenPath });
  const authoritativeReminder = await resolveAuthoritativeLegacyReminder({
    db,
    vendorId: vendor.id,
    existingLive,
    submittedOffsetMinutes: Number(submittedDraft.liveReminderOffsetMinutes),
    notificationRules,
    notificationTemplates,
  });
  const liveReminderTemplate = authoritativeReminder.template;
  const customMemberships = quotaMembershipIds.length > 0
    ? await db.teamMembership.findMany({
        where: {
          vendorId: vendor.id,
          id: { in: [...new Set(quotaMembershipIds)] },
          status: "ACTIVE",
          leftAt: null,
        },
        select: { id: true, teamId: true },
      })
    : [];
  const membershipKeys = new Set(customMemberships.map((membership) => `${membership.teamId}:${membership.id}`));
  const hasInvalidCustomMembership = quotaPolicy.customAllocations.some(
    (allocation) => !membershipKeys.has(`${allocation.teamId}:${allocation.membershipId}`),
  );
  const hasInvalidMemberQuota = quotaPolicy.memberQuotas.some(
    (quota) => !membershipKeys.has(`${quota.teamId}:${quota.membershipId}`),
  );
  const hasInvalidReference = hasInvalidLiveReferences({
    liveMissing: id !== null && !existingLive,
    productCount: products.length,
    expectedProductCount: productIds.length,
    videoMissing: videoId !== null && !video,
    waitingVideoMissing: waitingVideoBound.missing,
    formMissing: formId !== null && !registrationForm,
    templateMissing: messageTemplateId !== null && !messageTemplate,
    reminderTemplateMissing: authoritativeReminder.missing,
    scriptMissing: interactionScriptId !== null && !interactionScript,
    affiliateMissing: isMissingDefaultAffiliate(quotaPolicy.defaultAffiliateCode, defaultAffiliate),
    customMembershipMissing: hasInvalidCustomMembership || hasInvalidMemberQuota,
    quotaPageCount: quotaPages.length,
    expectedQuotaPageCount: new Set(quotaPageIds).size,
  });
  if (hasInvalidReference) {
    redirect(invalidReferencePath);
  }
  await redirectOnLiveProjectViolation({ db, vendorId: vendor.id, liveId: id, submittedProjectId: submittedDraft.projectId, existingLive, registrationForm, createDraftSuffix });
  const requestedStatus = requestedLiveStatus(formData, id, draftClaim.draftId, existingLive?.status ?? null);
  const schedule = submittedLiveSchedule(await resolveSubmittedFixedSessions({
    db,
    vendorId: vendor.id,
    liveId: id,
    payload: submittedDraft,
    existingLive,
    video,
    requestedStatus,
    timeZone: vendor.timezone,
    invalidDraftPath: parsedSubmission.invalidDraftPath,
  }), parsedSubmission.scheduledAt);
  const scheduledAt = schedule.scheduledAt;
  requireValidNotificationRuleTemplates({
    rules: notificationRules,
    templates: notificationTemplates,
    vendorId: vendor.id,
    invalidReferencePath,
  });
  requireValidReplayDeadline({
    replayAvailableUntil: parsedSubmission.replayAvailableUntil,
    scheduledAt,
    streamMode: submittedDraft.streamMode,
    video,
    invalidDraftPath: parsedSubmission.invalidDraftPath,
  });
  await requireLiveQuotaPaymentMethod(db, vendor.id, quotaPolicy, id, draftClaim.draftId);
  requireSubmittedLivePublishReadiness({
    liveId: id,
    draftId: draftClaim.draftId,
    requestedStatus,
    replayEnabled: submittedDraft.replayEnabled,
    studioPreset: submittedDraft.studioPreset,
    productCount: productIds.length,
    productsReady: products.length === productIds.length,
    videoReady: Boolean(video),
    registrationFormFields: registrationForm?.fields,
    registrationEmail: messageTemplate,
    liveReminderEmail: liveReminderTemplate,
    interactionScriptReady: Boolean(interactionScript),
  });
  const evergreenData = submittedEvergreenWriteData({
    liveId: id,
    evergreen: submittedDraft.evergreen,
    streamMode: submittedDraft.streamMode,
    sessionMode: schedule.fields.sessionMode,
    video,
    createSuffix: createDraftSuffix,
    invalidDraftPath: parsedSubmission.invalidDraftPath,
  });
  let heroImageUrl;
  try {
    heroImageUrl = heroImageAsset?.publicUrl ?? safeExternalUrl(submittedDraft.heroImageUrl || null, "直播主視覺網址");
  } catch {
    redirect(invalidReferencePath);
  }
  const data = {
    title: submittedDraft.title,
    slug: parsedSubmission.slug,
    description: submittedDraft.description || null,
    scheduledAt,
    status: requestedStatus,
    videoId,
    formId,
    messageTemplateId,
    liveReminderTemplateId: authoritativeReminder.templateId,
    liveReminderOffsetMinutes: authoritativeReminder.offsetMinutes,
    interactionScriptId,
    heroImageUrl,
    heroImageAssetId: heroImageAsset?.id ?? null,
    waitingVideoId: waitingVideoBound.waitingVideoId,
    accentCopy: submittedDraft.accentCopy || null,
    replayEnabled: submittedDraft.replayEnabled,
    replayAvailableUntil: parsedSubmission.replayAvailableUntil,
    streamMode: submittedDraft.streamMode,
    quotaPolicy: quotaPolicy as Prisma.InputJsonValue,
    ...schedule.fields,
    ...evergreenData,
  };

  const reminderReconciliationSnapshot = liveReminderSnapshotAfterUpdate({
    vendorId: vendor.id,
    liveId: id,
    existingLive,
    evergreenActive: evergreenActiveAfterLiveUpdate(existingLive, { status: requestedStatus, streamMode: data.streamMode, video }),
    requestedTitle: data.title,
    requestedSlug: data.slug,
    requestedStatus,
    scheduledAt,
    reminderOffsetMinutes: data.liveReminderOffsetMinutes,
    template: liveReminderTemplate,
  });

  const committed = await commitLiveDraftOrRedirect({
    db,
    vendorId: vendor.id,
    liveId: id,
    draftId: draftClaim.draftId,
    revision: draftClaim.revision,
    expectedDraftPayload: submittedDraft,
    data,
    productIds,
    notificationRules,
    reminderReconciliationSnapshot,
    expectedLegacyBinding: existingLive ? {
      templateId: existingLive.liveReminderTemplateId,
      offsetMinutes: existingLive.liveReminderOffsetMinutes,
    } : null,
    fixedSessions: schedule.fixedSessions,
    auditActor: await liveManagerAuditActor(),
  }, invalidReferencePath, slugTakenPath, parsedSubmission.invalidDraftPath);
  if (!committed) redirect(draftClaim.conflictPath);
  // Activation milestone, after the save committed; it never fails the save.
  await recordLivePublicationSafely(db, { vendorId: vendor.id, liveId: committed.id, previousLive: existingLive, requestedStatus, at: new Date() });
  await queueFixedSessionCancellationNoticesSafely({ vendorId: vendor.id, liveId: committed.id, fixedSessions: schedule.fixedSessions !== null });
  await dispatchLiveStartedLineNotificationsSafely(db, vendor.id, committed);
  try {
    await materializeLiveNotificationRules({ vendorId: vendor.id, liveId: committed.id, ruleIds: committed.notificationRuleIds });
  } catch (error) {
    try {
      captureOperationalError(error, { source: "live_notification", operation: "rule_materialize", status: "failed" });
    } catch {
      // Durable cron repair remains available if optional eager materialization fails.
    }
  }
  revalidatePath("/(app)", "layout");
  if (committed.created) redirect(`/lives/${committed.id}/preview`);
  const reconciliationNotice = liveReminderReconciliationNotice(committed.reminderReconciliationStatus);
  redirect(`/lives/${committed.id}/edit${reconciliationNotice ? `?notice=${reconciliationNotice}` : ""}`);
}

export async function generateSettlementAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { member } = await requireFinanceAdminStepUp("/admin/billing/settlements");
  const vendorId = text(formData, "vendorId");
  const monthKey = text(formData, "monthKey");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(monthKey)) {
    redirect("/admin/billing/settlements?error=missing");
  }

  let result;
  try {
    result = await generateSettlementForVendor(vendorId, monthKey);
  } catch (error) {
    if (error instanceof BillingCycleError) {
      if (error.code === "locked") redirect("/admin/billing/settlements?error=locked");
      if (error.code === "negative_payout") redirect("/admin/billing/settlements?error=negative_payout");
      if (error.code === "missing_subscription") redirect("/admin/billing/settlements?error=missing_subscription");
      if (error.code === "conflict") redirect("/admin/billing/settlements?error=conflict");
      if (error.code === "unsupported_currency") redirect("/admin/billing/settlements?error=unsupported_currency");
      if (error.code === "unclassified_payment_purpose") redirect("/admin/billing/settlements?error=unclassified_payment_purpose");
      if (error.code === "carry_forward_target_locked") redirect("/admin/billing/settlements?error=carry_forward_target_locked");
      redirect("/admin/billing/settlements?error=missing");
    }
    if (error instanceof SettlementMutationConflict || isSettlementMutationConflict(error)) {
      redirect("/admin/billing/settlements?error=conflict");
    }
    throw error;
  }

  await writeAuditLog({
    vendorId,
    actorId: member.id,
    actorLabel: member.role,
    action: "generate_settlement",
    targetType: "Settlement",
    targetId: result.settlement.id,
    before: auditSnapshot(result.existingSettlement),
    after: auditSnapshot({ settlement: result.settlement, calculation: result.calculation, invoice: result.invoice }),
  });

  revalidatePath("/admin/billing/settlements");
  revalidatePath("/billing/settlements");
  revalidatePath("/billing/invoices");
  redirect(settlementGeneratedPath(result));
}

const SETTLEMENTS_PATH = "/admin/billing/settlements";

function settlementAdjustmentErrorCode(error: unknown) {
  if (error instanceof SettlementAdjustmentError) return error.code;
  if (error instanceof SettlementMutationConflict || isSettlementMutationConflict(error)) return "conflict";
  return null;
}

export async function updateSettlementAdjustmentAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { member } = await requireFinanceAdminStepUp("/admin/billing/settlements");
  const id = text(formData, "id");
  let outcome: Awaited<ReturnType<typeof submitSettlementAdjustment>>["outcome"];
  try {
    // F-049: strict whole-NT$ amount, mandatory reason, second approval above the threshold.
    const input = parseSettlementAdjustmentInput(text(formData, "adjustmentAmount"), text(formData, "adjustmentReason"));
    outcome = (await submitSettlementAdjustment(getDb(), {
      settlementId: id,
      amountCents: input.amountCents,
      reason: input.reason,
      actor: { id: member.id, label: member.role },
    })).outcome;
  } catch (error) {
    const code = settlementAdjustmentErrorCode(error);
    if (code) redirect(`${SETTLEMENTS_PATH}?error=${code}`);
    throw error;
  }

  revalidatePath(SETTLEMENTS_PATH);
  redirect(outcome === "pending_approval" ? `${SETTLEMENTS_PATH}?status=adjustment_pending` : SETTLEMENTS_PATH);
}

export async function approveSettlementAdjustmentAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { member } = await requireFinanceAdminStepUp("/admin/billing/settlements");
  try {
    await approveSettlementAdjustment(getDb(), { requestId: text(formData, "requestId"), actor: { id: member.id, label: member.role } });
  } catch (error) {
    const code = settlementAdjustmentErrorCode(error);
    if (code) redirect(`${SETTLEMENTS_PATH}?error=${code}`);
    throw error;
  }
  revalidatePath(SETTLEMENTS_PATH);
  redirect(`${SETTLEMENTS_PATH}?status=adjustment_approved`);
}

export async function rejectSettlementAdjustmentAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { member } = await requireFinanceAdminStepUp("/admin/billing/settlements");
  try {
    await rejectSettlementAdjustment(getDb(), { requestId: text(formData, "requestId"), actor: { id: member.id, label: member.role } });
  } catch (error) {
    const code = settlementAdjustmentErrorCode(error);
    if (code) redirect(`${SETTLEMENTS_PATH}?error=${code}`);
    throw error;
  }
  revalidatePath(SETTLEMENTS_PATH);
  redirect(`${SETTLEMENTS_PATH}?status=adjustment_rejected`);
}

export async function lockSettlementAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { member } = await requireFinanceAdminStepUp("/admin/billing/settlements");
  const id = text(formData, "id");
  const settlement = await getDb().settlement.findUnique({ where: { id } });
  if (!settlement) {
    redirect("/admin/billing/settlements?error=missing");
  }
  if (settlement.lockedAt) {
    redirect("/admin/billing/settlements?error=locked");
  }
  if (settlement.finalPayoutAmountCents < 0) {
    redirect("/admin/billing/settlements?error=negative_payout");
  }
  const billingError = await settlementLockBillingError(settlement);
  if (billingError) redirect(`${SETTLEMENTS_PATH}?error=${billingError}&settlement=${settlement.id}`);

  const db = getDb();
  let updated;
  try {
    updated = await db.$transaction(async (tx) => {
      // A20-04: commissions stranded in an earlier locked month join the first open month, usually this one.
      await moveLateAffiliateCommissions(tx, { vendorId: settlement.vendorId, actor: member });
      const lockedAt = new Date();
      const result = await tx.settlement.updateMany({
        where: { id, lockedAt: null, updatedAt: settlement.updatedAt },
        data: {
          status: "locked",
          lockedAt,
          lockedBy: member.id,
          reviewedBy: member.id,
        },
      });
      if (result.count !== 1) throw new SettlementMutationConflict();

      const locked = await tx.settlement.findUnique({ where: { id } });
      if (!locked) throw new SettlementMutationConflict();
      // F-039: refunds or carries booked after the calculation need a regeneration; A9-01: open oversold refunds block.
      await assertSettlementLockable(tx, locked);
      // F-049 (review m-4): a pending large adjustment can no longer be approved.
      await closePendingAdjustmentsOnLock(tx, { settlement: locked, actor: { id: member.id, label: member.role }, now: lockedAt });
      await tx.affiliateCommission.updateMany({
        where: { vendorId: settlement.vendorId, monthKey: settlement.monthKey, status: { in: ["pending", "approved"] } },
        data: { status: "locked", settledAt: lockedAt },
      });

      // Affiliate payouts are merchant-owned payables, not platform payout
      // items. Derive them from the immutable ledger and keep the identity
      // boundary in the database's vendor/affiliate/month unique key.
      const lockedCommissions = await tx.affiliateCommission.findMany({
        where: {
          vendorId: settlement.vendorId,
          monthKey: settlement.monthKey,
          status: "locked",
          affiliateId: { not: null },
        },
        select: {
          id: true,
          affiliateId: true,
          commissionBaseAmountCents: true,
          netReferenceAmountCents: true,
        },
      });
      const payoutSnapshotsByAffiliate = new Map<string, {
        commissionAmountCents: number;
        heldAmountCents: number;
        grossSalesAmountCents: number;
        netReferenceAmountCents: number;
      }>();
      for (const commission of lockedCommissions) {
        if (!commission.affiliateId) continue;
        const payable = await commissionLedgerPayableState(tx, settlement.vendorId, commission.id);
        const balance = payable.balanceCents;
        const current = payoutSnapshotsByAffiliate.get(commission.affiliateId) ?? {
          commissionAmountCents: 0,
          heldAmountCents: 0,
          grossSalesAmountCents: 0,
          netReferenceAmountCents: 0,
        };
        const next = {
          commissionAmountCents: current.commissionAmountCents + balance,
          heldAmountCents: current.heldAmountCents + payable.heldCents,
          grossSalesAmountCents: current.grossSalesAmountCents + commission.commissionBaseAmountCents,
          netReferenceAmountCents: current.netReferenceAmountCents + commission.netReferenceAmountCents,
        };
        if (next.commissionAmountCents < 0) throw new SettlementMutationConflict();
        payoutSnapshotsByAffiliate.set(commission.affiliateId, next);
      }

      for (const [affiliateId, snapshot] of payoutSnapshotsByAffiliate) {
        const { commissionAmountCents, heldAmountCents, grossSalesAmountCents, netReferenceAmountCents } = snapshot;
        // A zero balance is a valid locked commission state but is not an
        // amount payable to a merchant's affiliate.
        if (commissionAmountCents === 0) continue;

        const existingPayout = await tx.affiliatePayout.findUnique({
          where: {
            vendorId_affiliateId_monthKey: {
              vendorId: settlement.vendorId,
              affiliateId,
              monthKey: settlement.monthKey,
            },
          },
        });
        if (existingPayout) {
          if (
            existingPayout.commissionAmountCents !== commissionAmountCents
            || (existingPayout.heldAmountCents ?? 0) !== heldAmountCents
            || existingPayout.adjustmentAmountCents !== 0
            || existingPayout.finalAmountCents !== commissionAmountCents
            || (typeof existingPayout.grossSalesAmountCents === "number" && existingPayout.grossSalesAmountCents !== grossSalesAmountCents)
            || (typeof existingPayout.netReferenceAmountCents === "number" && existingPayout.netReferenceAmountCents !== netReferenceAmountCents)
          ) {
            throw new SettlementMutationConflict();
          }
          continue;
        }

        await tx.affiliatePayout.create({
          data: {
            vendorId: settlement.vendorId,
            affiliateId,
            monthKey: settlement.monthKey,
            commissionAmountCents,
            heldAmountCents,
            adjustmentAmountCents: 0,
            finalAmountCents: commissionAmountCents,
            grossSalesAmountCents,
            netReferenceAmountCents,
            status: "pending",
          },
        });
      }
      // Course F/G payables are a separate merchant-owned read model. They
      // are grouped by recipient membership and original transaction month;
      // this never implies a bank/KYC/tax check or an external payment.
      await syncCoursePayoutsForSettlement(tx, {
        vendorId: settlement.vendorId,
        monthKey: settlement.monthKey,
        ...monthRange(settlement.monthKey),
      });
      return locked;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (settlementLockErrorCode(error)) redirect(settlementLockErrorRedirect(error, settlement.id));
    if (error instanceof SettlementMutationConflict || error instanceof CoursePayoutMutationConflict || isSettlementMutationConflict(error)) {
      redirect("/admin/billing/settlements?error=conflict");
    }
    throw error;
  }

  await writeAuditLog({
    vendorId: settlement.vendorId,
    actorId: member.id,
    actorLabel: member.role,
    action: "lock_settlement",
    targetType: "Settlement",
    targetId: settlement.id,
    before: auditSnapshot(settlement),
    after: auditSnapshot(updated),
  });

  revalidatePath("/admin/billing/settlements");
  revalidatePath("/billing/settlements");
  redirect("/admin/billing/settlements");
}

export async function recordAffiliatePayoutOutcomeAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { vendor, member, user, session } = await requireVendorFinance("/affiliates/commissions");
  // F-025: marking a payout paid or void changes what an affiliate is owed.
  requireRecentMfa({ user, session }, { nextPath: "/affiliates/commissions" });
  const id = text(formData, "id");
  const status = text(formData, "status");
  const reason = text(formData, "reason");
  const outcomeReference = optionalText(formData, "outcomeReference");
  if (
    !id
    || id.length > 200
    || (status !== "paid" && status !== "void")
    || reason.length < 1
    || reason.length > 500
    || (status === "paid" && (!outcomeReference || outcomeReference.length > 200))
  ) {
    redirect("/affiliates/commissions?error=invalid_payout");
  }
  // F-052: the platform switch stops every paid outcome; void stays available.
  if (status === "paid" && affiliatePayoutsDisabled()) redirect("/affiliates/commissions?error=payouts_disabled");

  const auditMeta = await requestAuditMeta();
  try {
    // A20-04: only database work runs inside, so a database conflict (also the ledger key of a twin request) re-runs all of it.
    await runSerializable(getDb(), async (tx) => {
      const payout = await tx.affiliatePayout.findFirst({
        where: { id, vendorId: vendor.id },
      });
      if (payout?.vendorId !== vendor.id) throw new AffiliatePayoutMutationConflict();
      if (payout.payoutItemId !== null || !payoutAmountAllowsOutcome(payout, status)) throw new AffiliatePayoutMutationConflict();
      if (payout.status === "paid" && !payout.paidAt) throw new AffiliatePayoutMutationConflict();
      if (payout.status === "void" && payout.paidAt) throw new AffiliatePayoutMutationConflict();
      const exportedTransfer = text(formData, "exportedTransfer");
      if (isRepeatedAffiliatePayoutOutcome(payout, { status, reason, outcomeReference, remunerationSnapshotId: text(formData, "remunerationSnapshotId"), exportedTransfer })) return;
      if (payout.status !== "pending") throw new AffiliatePayoutMutationConflict();

      // Recheck the payer at the write boundary; session authorization may be stale.
      await assertAffiliatePayoutFinanceActor(tx, vendor.id, member.id);
      // A19-03: 0 can only be closed, with the same checks as the automatic close.
      if (isZeroAffiliatePayout(payout)) return closeZeroAffiliatePayoutByMerchant(tx, payout, { reason, exportedTransfer, actor: member });

      const commissions = await payoutOutcomeCommissions(tx, payout);
      const balances = [] as Array<{ id: string; amountCents: number }>;
      let commissionTotalCents = 0;
      for (const commission of commissions) {
        const payable = await commissionLedgerPayableState(tx, vendor.id, commission.id);
        const amountCents = payoutCommissionAmount(commission.status, status, payable);
        if (amountCents === null) continue;
        balances.push({ id: commission.id, amountCents });
        commissionTotalCents += amountCents;
      }
      if (commissionTotalCents !== payout.commissionAmountCents) throw new AffiliatePayoutMutationConflict();

      const remuneration = status === "paid" ? await affiliateRemunerationPaymentProof(tx, { vendorId: vendor.id, affiliateId: payout.affiliateId }, payout.id, formData) : null;

      const transitionedAt = new Date();
      if (status === "void") {
        for (const balance of balances) {
          if (balance.amountCents === 0) continue;
          await appendCommissionLedgerEntry(tx, {
            vendorId: vendor.id,
            affiliateCommissionId: balance.id,
            entryType: "reversal",
            providerName: "merchant",
            eventIdentity: `affiliate-payout:void:${payout.id}:${balance.id}`,
            amountCents: -balance.amountCents,
            occurredAt: transitionedAt,
          });
        }
      }

      const payoutClaim = await tx.affiliatePayout.updateMany({
        where: { id: payout.id, vendorId: vendor.id, status: "pending", payoutItemId: null },
        data: {
          status,
          outcomeReference: status === "paid" ? outcomeReference : null,
          outcomeReason: reason,
          paidAt: status === "paid" ? transitionedAt : null,
          ...affiliatePaidRemunerationFields(remuneration),
        },
      });
      if (payoutClaim.count !== 1) throw new AffiliatePayoutMutationConflict();

      const commissionClaim = await tx.affiliateCommission.updateMany({
        where: {
          vendorId: vendor.id,
          id: { in: balances.map((commission) => commission.id) },
          status: "locked",
        },
        data: { status, settledAt: transitionedAt },
      });
      if (commissionClaim.count !== balances.length) throw new AffiliatePayoutMutationConflict();

      const updated = await tx.affiliatePayout.findUnique({ where: { id: payout.id } });
      if (!updated || updated.vendorId !== vendor.id || updated.status !== status) {
        throw new AffiliatePayoutMutationConflict();
      }
      await tx.auditLog.create({
        data: {
          vendorId: vendor.id,
          actorId: member.id,
          actorLabel: member.role,
          action: status === "paid" ? "mark_affiliate_payout_paid" : "mark_affiliate_payout_void",
          targetType: "AffiliatePayout",
          targetId: payout.id,
          before: auditSnapshot(payout),
          after: auditSnapshot({ payout: updated, reference: status === "paid" ? outcomeReference : null, reason, transitionedAt }),
          ipAddress: auditMeta.ipAddress,
          userAgent: auditMeta.userAgent,
        },
      });
    }, { attempts: 3, retryOn: isAffiliatePayoutMutationConflict });
  } catch (error) {
    if (error instanceof AffiliatePayoutsDisabledError) redirect("/affiliates/commissions?error=payouts_disabled");
    if (error instanceof AffiliatePayoutInputError) redirect(`/affiliates/commissions?error=${error.code}`);
    if (error instanceof AffiliatePayoutMutationConflict || isAffiliatePayoutMutationConflict(error)) {
      reportPersistentPayoutUniqueConflict(error);
      redirect("/affiliates/commissions?error=conflict");
    }
    throw error;
  }

  revalidatePath("/affiliates/commissions");
  redirect("/affiliates/commissions?success=saved");
}

export async function createPayoutBatchAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { member } = await requireFinanceAdminStepUp("/admin/billing/settlements");
  const settlementIds = Array.from(new Set(
    formData.getAll("settlementIds")
      .filter((value): value is string => typeof value === "string" && value.length > 0),
  ));
  if (settlementIds.length === 0) {
    redirect("/admin/billing/payouts?error=empty");
  }

  const db = getDb();
  const settlements = await db.settlement.findMany({
    where: {
      id: { in: settlementIds },
      lockedAt: { not: null },
      payoutBatchId: null,
      finalPayoutAmountCents: { gt: 0 },
    },
    include: { vendor: { include: { paymentAccounts: true } } },
  });

  if (settlements.length !== settlementIds.length) {
    redirect("/admin/billing/payouts?error=no_locked");
  }

  const bankAccountsBySettlementId = new Map<string, ReturnType<typeof resolveStoredBankAccount>>();
  try {
    for (const settlement of settlements) {
      const account = selectPayoutAccount(settlement.vendor.paymentAccounts);
      bankAccountsBySettlementId.set(settlement.id, resolveStoredBankAccount({
        vendorId: settlement.vendorId,
        bankAccountEncrypted: account.bankAccountEncrypted,
        legacyAccountName: account.bankAccountLegacyName,
        legacyBankCode: account.bankCodeLegacy,
        legacyAccountNumber: account.bankAccountLegacyNumber,
      }));
    }
  } catch {
    redirect("/admin/billing/settlements?error=invalid_payout_account");
  }
  const returnedAccountConfirmed = confirmedReturnedAccounts(await returnedPayoutAccounts(db, settlements.map((settlement) => settlement.vendorId)), formData);
  if (!returnedAccountConfirmed) redirect("/admin/billing/settlements?error=returned_account");

  const now = new Date();
  const batchNumber = payoutBatchNumber(now);
  // F-068: settlement and batch totals are BigInt; sum exactly.
  const totalAmountCents = sumLedgerCents(settlements.map((settlement) => settlement.finalPayoutAmountCents));

  let batch;
  try {
    batch = await db.$transaction(async (tx) => {
      const createdBatch = await tx.payoutBatch.create({
        data: {
          batchNumber,
          batchDate: now,
          totalAmountCents,
          totalCount: settlements.length,
          status: "draft",
          exportedFilePath: `/admin/billing/payouts/${batchNumber}/csv`,
        },
      });

      for (const settlement of settlements) {
        // Claim the settlement before creating a payout item. updateMany makes
        // the eligibility check and bind one atomic row-locking operation, so
        // concurrent batches cannot both consume the same settlement.
        const claim = await tx.settlement.updateMany({
          where: {
            id: settlement.id,
            lockedAt: { not: null },
            payoutBatchId: null,
            finalPayoutAmountCents: { gt: 0 },
          },
          data: {
            payoutBatchId: createdBatch.id,
            batchNumber,
            status: "ready_for_payout",
            payoutDate: now,
          },
        });
        if (claim.count !== 1) {
          throw new PayoutBatchClaimConflict();
        }

        const bankAccount = bankAccountsBySettlementId.get(settlement.id)!;
        const bankAccountDisplay = maskBankAccount(bankAccount);
        await tx.payoutItem.create({
          data: {
            payoutBatchId: createdBatch.id,
            vendorId: settlement.vendorId,
            settlementId: settlement.id,
            bankAccountDisplayName: bankAccountDisplay.accountName,
            bankCodeDisplay: bankAccountDisplay.bankCode,
            bankAccountDisplayNumber: bankAccountDisplay.accountNumber,
            bankAccountEncrypted: encryptBankAccount(bankAccount, settlement.vendorId),
            payoutAmountCents: settlement.finalPayoutAmountCents,
            status: "pending",
          },
        });
      }

      return createdBatch;
    });
  } catch (error) {
    if (error instanceof PayoutBatchClaimConflict || isDatabaseTransactionConflict(error)) {
      redirect("/admin/billing/payouts?error=conflict");
    }
    throw error;
  }

  await writeAuditLog({
    vendorId: settlements[0]?.vendorId ?? null,
    actorId: member.id,
    actorLabel: member.role,
    action: "create_payout_batch",
    targetType: "PayoutBatch",
    targetId: batch.id,
    before: auditSnapshot({ settlementIds }),
    after: auditSnapshot({ batch, settlements: settlements.map((settlement) => settlement.id), returnedAccountConfirmed }),
  });

  revalidatePath("/admin/billing/payouts");
  revalidatePath("/admin/billing/settlements");
  redirect("/admin/billing/payouts");
}

export async function updatePayoutItemStatusAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { member } = await requireFinanceAdminStepUp("/admin/billing/payouts");
  const id = text(formData, "id");
  const parsedStatus = PayoutItemTargetStatus.safeParse(text(formData, "status"));
  const failReason = optionalText(formData, "failReason");
  const outcomeReference = optionalText(formData, "outcomeReference");
  if (!parsedStatus.success
    || (parsedStatus.data === "failed" && (!failReason || failReason.length > 500))
    || (parsedStatus.data === "paid" && (!outcomeReference || outcomeReference.length > 200))) {
    redirect("/admin/billing/payouts?error=invalid_status");
  }
  const status = parsedStatus.data;
  const item = await getDb().payoutItem.findUnique({ where: { id }, include: { payoutBatch: true } });
  if (!item || !canTransitionPayoutItem(item.status, status)) {
    redirect("/admin/billing/payouts?error=invalid_transition");
  }

  const data: Prisma.PayoutItemUpdateInput = {
    status,
    failReason: status === "failed" ? failReason : null,
    outcomeReference: status === "paid" ? outcomeReference : null,
  };

  if (status === "paid") {
    data.paidAt = new Date();
  }

  if (status === "retrying") {
    data.retriedAt = new Date();
    data.retryCount = { increment: 1 };
  }

  const updated = await (async () => {
    try {
      return await getDb().$transaction(async (tx) => {
        const savedItem = await tx.payoutItem.update({ where: { id, status: item.status }, data });
        const items = await tx.payoutItem.findMany({ where: { payoutBatchId: item.payoutBatchId } });
        const itemStatuses = items.map((batchItem) => batchItem.id === id ? status : batchItem.status);
        const batchStatus = derivePayoutBatchStatus(itemStatuses, item.payoutBatch.status);

        await tx.payoutBatch.update({
          where: { id: item.payoutBatchId },
          data: {
            status: batchStatus,
            executedAt: batchStatus === "completed" ? new Date() : item.payoutBatch.executedAt,
          },
        });

        if (item.settlementId && status === "paid") {
          const paidAt = new Date();
          const settlementTransition = await tx.settlement.updateMany({
            where: {
              id: item.settlementId,
              vendorId: item.vendorId,
              payoutBatchId: item.payoutBatchId,
              finalPayoutAmountCents: item.payoutAmountCents,
              status: "ready_for_payout",
            },
            data: { status: "paid", paidAt },
          });
          if (settlementTransition.count !== 1) throw new PayoutBatchClaimConflict();
          // This platform payout settles the vendor only. Merchant-owned
          // affiliate commissions remain locked until the merchant records
          // the separate AffiliatePayout outcome with its own evidence.
        }

        return savedItem;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof PayoutBatchClaimConflict || isDatabaseTransactionConflict(error)) {
        redirect("/admin/billing/payouts?error=invalid_transition");
      }
      throw error;
    }
  })();

  await writeAuditLog({
    vendorId: item.vendorId,
    actorId: member.id,
    actorLabel: member.role,
    action: `mark_payout_${status}`,
    targetType: "PayoutItem",
    targetId: item.id,
    before: auditSnapshot(item),
    after: auditSnapshot(updated),
  });

  revalidatePath("/admin/billing/payouts");
  revalidatePath("/billing/payouts");
  redirect("/admin/billing/payouts");
}

export async function markPayoutBatchExportedAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { member } = await requireFinanceAdminStepUp("/admin/billing/payouts");
  const id = text(formData, "id");
  const before = await getDb().payoutBatch.findUnique({ where: { id } });
  if (!before || !canMarkPayoutBatchExported(before.status)) {
    redirect("/admin/billing/payouts?error=invalid_transition");
  }

  const exportedAt = new Date();
  const result = await getDb().payoutBatch.updateMany({
    where: { id, status: "draft" },
    data: {
      status: "exported",
      exportedAt,
    },
  });
  if (result.count !== 1) {
    redirect("/admin/billing/payouts?error=invalid_transition");
  }
  const updated = { ...before, status: "exported", exportedAt };
  await writeAuditLog({
    actorId: member.id,
    actorLabel: member.role,
    action: "export_payout_batch",
    targetType: "PayoutBatch",
    targetId: id,
    before: auditSnapshot(before),
    after: auditSnapshot(updated),
  });
  revalidatePath("/admin/billing/payouts");
  redirect("/admin/billing/payouts");
}

export async function refundPaymentTransactionAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  // A6: return to the page the form was posted from (dashboard or the refund
  // search page), only after the allowlist check; anything else is the dashboard.
  const returnPath = refundReturnPath(formData.get("returnTo"));
  const { member } = await requireFinanceAdminStepUp(returnPath);
  const id = text(formData, "id");
  const db = getDb();

  // An already-refunded PayUni transaction must be rejected before validating
  // the editable refund fields. The dashboard intentionally leaves those
  // fields blank for terminal transactions, so validating them first would
  // hide the real idempotency result behind the generic `error=refund` path.
  const providerTransaction = await db.paymentTransaction.findUnique({ where: { id } });
  if (
    providerTransaction?.providerName === "payuni"
    && providerTransaction.status !== "paid"
    && providerTransaction.status !== "partially_refunded"
  ) {
    redirect(refundReturnPathWithError(returnPath, "refund_already_processed"));
  }

  // F-049: refunds are whole NT$; "1e3", "12abc" or "40.5" never become an amount.
  const refundAmountCents = parseWholeYuanToCents(text(formData, "refundAmount"));
  const gatewayFeeRefundCents = optionalFeeCents(formData, "gatewayFeeRefund");
  const platformFeeRefundCents = optionalFeeCents(formData, "platformFeeRefund");
  const reason = optionalText(formData, "reason");
  // F-039: the settlement month comes from the server's refund completion
  // time (refundSettlementMonthKey); a posted monthKey is ignored.
  if (
    refundAmountCents === null ||
    refundAmountCents <= 0 ||
    gatewayFeeRefundCents === null ||
    platformFeeRefundCents === null
  ) {
    redirect(refundReturnPathWithError(returnPath, "refund"));
  }

  if (providerTransaction?.providerName === "payuni") {
    const result = await executePayUniRefund({
      db,
      vendorId: providerTransaction.vendorId, // A8-03: server record's vendor binds every refund read/write
      transactionId: id,
      refundAmountCents,
      gatewayFeeRefundCents,
      platformFeeRefundCents,
      reason,
      actor: { id: member.id, label: member.role },
    });
    if (result.disposition === "completed") {
      revalidateRefundPages();
      redirect(refundReturnPathWithSuccess(returnPath));
    }
    // A8-03 (review M-1): "PayUni refunded, not booked" never reads "refund not created".
    redirect(refundReturnPathWithError(returnPath, payUniRefundErrorCode(result)));
  }

  // F-003: below this point a refund is only booked locally, no provider is
  // called. Production fails closed; PayUni refunds all returned above.
  if (!paymentProviderAllowedInRuntime(providerTransaction?.providerName)) {
    redirect(refundReturnPathWithError(returnPath, "refund_provider_unsupported"));
  }

  const { transaction, updated, postRefund } = await (async () => {
    for (let attempt = 1; attempt <= REFUND_TRANSACTION_MAX_ATTEMPTS; attempt += 1) {
      try {
        return await db.$transaction(async (tx) => {
          const transaction = await tx.paymentTransaction.findUnique({ where: { id } });
          if (!transaction) throw new RefundValidationError();
          if (transaction.status !== "paid" && transaction.status !== "partially_refunded") {
            throw new RefundValidationError();
          }

          const remainingRefundAmountCents = transaction.grossAmountCents - transaction.refundedAmountCents;
          if (refundAmountCents > remainingRefundAmountCents) throw new RefundValidationError();

          const processedFeeRefunds = await tx.refundRecord.aggregate({
            where: { paymentTransactionId: transaction.id, status: "processed" },
            _sum: {
              gatewayFeeRefundCents: true,
              platformFeeRefundCents: true,
            },
          });
          const refundedGatewayFeeCents = processedFeeRefunds._sum.gatewayFeeRefundCents ?? 0;
          const refundedPlatformFeeCents = processedFeeRefunds._sum.platformFeeRefundCents ?? 0;
          if (
            refundedGatewayFeeCents + gatewayFeeRefundCents > transaction.gatewayFeeCents ||
            refundedPlatformFeeCents + platformFeeRefundCents > transaction.platformFeeCents
          ) {
            throw new RefundValidationError();
          }

          const refundedAmountCents = transaction.refundedAmountCents + refundAmountCents;
          const status = refundedAmountCents >= transaction.grossAmountCents ? "refunded" : "partially_refunded";
          const refundOccurredAt = new Date();
          const settlementMonthKey = await refundSettlementMonthKey(tx, transaction.vendorId, refundOccurredAt);
          const refund = await tx.refundRecord.create({
            data: {
              vendorId: transaction.vendorId,
              paymentTransactionId: transaction.id,
              monthKey: settlementMonthKey,
              processedAt: refundOccurredAt,
              refundAmountCents,
              gatewayFeeRefundCents,
              platformFeeRefundCents,
              reason,
            },
          });
          const updated = await tx.paymentTransaction.update({
            where: { id },
            data: {
              status,
              refundedAmountCents,
              refundReason: reason,
              refundedAt: refundOccurredAt,
            },
          });
          const refundedFeeTotals = await tx.refundRecord.aggregate({
            where: { paymentTransactionId: updated.id, status: "processed" },
            _sum: { gatewayFeeRefundCents: true, platformFeeRefundCents: true },
          });
          const accounting = await applyPaymentRefundAccounting(tx, {
            vendorId: transaction.vendorId,
            transactionId: transaction.id,
            orderNumber: transaction.orderNumber,
            providerName: transaction.providerName,
            eventIdentity: `refund:${refund.id}`,
            refundRecordId: refund.id,
            refundAmountCents,
            netReferenceAmountCents: calculateNetReferenceAmountCents({
              netAmountCents: updated.netAmountCents,
              refundedAmountCents: updated.refundedAmountCents,
              gatewayFeeRefundCents: refundedFeeTotals._sum.gatewayFeeRefundCents ?? 0,
              platformFeeRefundCents: refundedFeeTotals._sum.platformFeeRefundCents ?? 0,
            }),
            isFullRefund: refundedAmountCents >= transaction.grossAmountCents,
            transactionOccurredAt: transaction.occurredAt,
            occurredAt: refundOccurredAt,
            settlementMonthKey,
          });
          // F-045 (review m-3): manual refunds of other providers share the
          // post-refund hook with the PayUni and webhook paths.
          const eventType = postRefundEventType(refundedAmountCents, transaction.grossAmountCents);
          await applyPostRefundInTransaction(tx, {
            transaction: updated,
            eventType,
            trustedCheckoutMetadata: transaction.metadata,
            occurredAt: refundOccurredAt,
          });

          return {
            transaction,
            updated,
            postRefund: {
              vendorId: transaction.vendorId,
              paymentTransactionId: transaction.id,
              eventType,
              occurredAt: refundOccurredAt,
              refundAmountCents,
              previousRefundedAmountCents: transaction.refundedAmountCents,
              commerceOrderRefund: accounting.commerceOrderRefund,
            },
          };
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      } catch (error) {
        if (isSerializationConflict(error) && attempt < REFUND_TRANSACTION_MAX_ATTEMPTS) {
          continue;
        }

        if (error instanceof RefundValidationError || isDatabaseTransactionConflict(error)) {
          redirect(refundReturnPathWithError(returnPath, "refund"));
        }
        throw error;
      }
    }

    throw new Error("Refund transaction retry loop exited unexpectedly");
  })();

  // After commit: invoice void/allowance never undoes the committed refund.
  await applyPostRefundAfterCommit(db, postRefund);
  await finishRefundAction({ transaction, updated, actor: { id: member.id, label: member.role }, returnPath });
}
