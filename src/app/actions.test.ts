import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assertServerActionSecurity: vi.fn(),
  affiliateRemunerationPaymentProof: vi.fn(),
  affiliateCreate: vi.fn(),
  affiliateFindFirst: vi.fn(),
  affiliateUpdate: vi.fn(),
  affiliateCommissionFindFirst: vi.fn(),
  affiliateCommissionFindMany: vi.fn(),
  affiliateCommissionFindUnique: vi.fn(),
  affiliateCommissionUpdateMany: vi.fn(),
  affiliateCommissionLedgerEntryAggregate: vi.fn(),
  affiliateCommissionLedgerEntryGroupBy: vi.fn(),
  affiliateCommissionLedgerEntryFindMany: vi.fn(),
  affiliateCommissionLedgerEntryFindUnique: vi.fn(),
  affiliateCommissionLedgerEntryCreate: vi.fn(),
  affiliatePayoutFindFirst: vi.fn(),
  affiliatePayoutFindUnique: vi.fn(),
  affiliatePayoutCreate: vi.fn(),
  affiliatePayoutFindMany: vi.fn(),
  affiliatePayoutCreateMany: vi.fn(),
  affiliatePayoutUpdateMany: vi.fn(),
  courseCommissionAllocationFindMany: vi.fn(),
  courseCommissionAllocationFindUnique: vi.fn(),
  courseCommissionLedgerEntryAggregate: vi.fn(),
  courseCommissionLedgerEntryFindUnique: vi.fn(),
  courseCommissionLedgerEntryCreate: vi.fn(),
  coursePayoutFindUnique: vi.fn(),
  coursePayoutFindUniqueOrThrow: vi.fn(),
  coursePayoutCreate: vi.fn(),
  coursePayoutUpdateMany: vi.fn(),
  reconcileCommerceOrderRefundForPayment: vi.fn(async () => null),
  authenticateUser: vi.fn(),
  calculateSettlement: vi.fn(),
  upsertUsageSnapshot: vi.fn(),
  cookies: vi.fn(),
  createUserSession: vi.fn(),
  findUnique: vi.fn(),
  generateSettlementForVendor: vi.fn(),
  generateRecoveryCodes: vi.fn(),
  headers: vi.fn(),
  invoiceFindUnique: vi.fn(),
  invoiceUpsert: vi.fn(),
  invoiceUpdate: vi.fn(),
  isAllowedSmokeTestRecipient: vi.fn(),
  interactionEventCreate: vi.fn(),
  interactionEventDeleteMany: vi.fn(),
  interactionRoleCreate: vi.fn(),
  interactionRoleCreateMany: vi.fn(),
  interactionRoleDelete: vi.fn(),
  interactionRoleFindMany: vi.fn(),
  interactionRoleUpdate: vi.fn(),
  interactionScriptCreate: vi.fn(),
  interactionScriptDelete: vi.fn(),
  interactionScriptUpdate: vi.fn(),
  imageAssetFindFirst: vi.fn(),
  liveFindFirst: vi.fn(),
  liveFindMany: vi.fn(),
  liveUpdateMany: vi.fn(),
  liveUpdate: vi.fn(),
  liveCreate: vi.fn(),
  videoLock: { unavailable: false },
  liveStudioDraftUpdateMany: vi.fn(),
  liveStudioDraftFindFirst: vi.fn(),
  liveProductDeleteMany: vi.fn(),
  liveProductCreate: vi.fn(),
  liveNotificationRuleFindMany: vi.fn(),
  liveNotificationRuleCreate: vi.fn(),
  liveNotificationRuleUpdate: vi.fn(),
  liveNotificationRuleDeleteMany: vi.fn(),
  emailDeliveryUpdateMany: vi.fn(),
  createLiveReminderReconciliationSnapshot: vi.fn(),
  queueLiveReminderReconciliation: vi.fn(),
  materializeLiveNotificationRules: vi.fn(),
  recordLearnerLiveStartedSources: vi.fn(),
  dispatchLiveStartedLineNotificationsSafely: vi.fn(),
  captureOperationalError: vi.fn(),
  productFindMany: vi.fn(),
  videoFindFirst: vi.fn(),
  videoCreate: vi.fn(),
  videoUpdate: vi.fn(),
  videoUpdateMany: vi.fn(),
  registrationFormFindFirst: vi.fn(),
  messageTemplateFindFirst: vi.fn(),
  messageTemplateFindMany: vi.fn(),
  messageTemplateCreate: vi.fn(),
  messageTemplateUpdate: vi.fn(),
  emailSequenceStepFindFirst: vi.fn(),
  interactionScriptFindFirst: vi.fn(),
  markCurrentSessionMfaVerified: vi.fn(),
  revokeCurrentSession: vi.fn(),
  paymentTransactionUpdate: vi.fn(),
  paymentMethodReferenceFindFirst: vi.fn(),
  paymentMethodReferenceFindMany: vi.fn(),
  payoutItemFindUnique: vi.fn(),
  payoutItemFindMany: vi.fn(),
  payoutItemCreate: vi.fn(),
  payoutItemUpdate: vi.fn(),
  payoutBatchCreate: vi.fn(),
  payoutBatchFindUnique: vi.fn(),
  payoutBatchUpdateMany: vi.fn(),
  payoutBatchUpdate: vi.fn(),
  redirect: vi.fn(),
  refundRecordAggregate: vi.fn(),
  assertPayUniRefundBookable: vi.fn(),
  refundRecordCount: vi.fn(),
  refundRecordCreate: vi.fn(),
  refundRecordUpdate: vi.fn(),
  getPaymentProvider: vi.fn(),
  submitSettlementAdjustment: vi.fn(),
  inventoryReservationFindUnique: vi.fn(),
  platformReferralCommissionFindUnique: vi.fn(),
  settlementAdjustmentRequestFindMany: vi.fn(),
  settlementAdjustmentRequestUpdateMany: vi.fn(),
  approveSettlementAdjustment: vi.fn(),
  rejectSettlementAdjustment: vi.fn(),
  requireFinanceAdmin: vi.fn(),
  requireAuth: vi.fn(),
  requireVendor: vi.fn(),
  requireVendorManagerContext: vi.fn(),
  requireVendorFinance: vi.fn(),
  requireVendorOwner: vi.fn(),
  revalidatePath: vi.fn(),
  checkRateLimit: vi.fn(),
  checkAccountRateLimit: vi.fn(),
  consumeAccountRateLimit: vi.fn(),
  accountLockRemainingSeconds: vi.fn(),
  lockAccount: vi.fn(),
  invitationFindFirst: vi.fn(),
  createVendorMemberInvitation: vi.fn(),
  revokeVendorMemberInvitation: vi.fn(),
  sendVendorMemberInvitationEmail: vi.fn(),
  after: vi.fn(),
  sendPasswordResetLink: vi.fn(),
  schedulePasswordResetLink: vi.fn(),
  consumePasswordResetToken: vi.fn(),
  findPasswordResetTokenAccount: vi.fn(),
  settlementFindUnique: vi.fn(),
  settlementFindMany: vi.fn(),
  settlementUpdateMany: vi.fn(),
  settlementCreate: vi.fn(),
  settlementUpsert: vi.fn(),
  partnerFunnelPageFindFirst: vi.fn(),
  partnerFunnelPageUpdateMany: vi.fn(),
  blacklistCreate: vi.fn(),
  studentPortalTokenLateDeleteMany: vi.fn(),
  registrationFormCreate: vi.fn(),
  registrationFormUpdate: vi.fn(),
  teamMembershipFindFirst: vi.fn(),
  teamMembershipFindMany: vi.fn(),
  teamMembershipRelationshipFindMany: vi.fn(),
  projectFindFirst: vi.fn(),
  projectCount: vi.fn(),
  transaction: vi.fn(),
  refundSettlementMonthKey: vi.fn(),
  assertSettlementLockable: vi.fn(),
  settlementLockBillingError: vi.fn(),
  settlementInvoiceBasis: vi.fn(),
  SettlementInputsChangedError: class SettlementInputsChangedError extends Error {},
  SettlementOversoldRefundPendingError: class SettlementOversoldRefundPendingError extends Error {},
  userCreate: vi.fn(),
  userFindUnique: vi.fn(),
  userMfaFactorUpdate: vi.fn(),
  reencryptLegacyMfaSecret: vi.fn(),
  userRecoveryCodeCreateMany: vi.fn(),
  userRecoveryCodeDeleteMany: vi.fn(),
  userRecoveryCodeFindMany: vi.fn(),
  userRecoveryCodeUpdate: vi.fn(),
  userRecoveryCodeUpdateMany: vi.fn(),
  userUpdate: vi.fn(),
  userUpdateMany: vi.fn(),
  verifyRecoveryCode: vi.fn(),
  verifyTotpCode: vi.fn(),
  decryptMfaSecret: vi.fn(),
  vendorFindUnique: vi.fn(),
  vendorUpdate: vi.fn(),
  vendorMemberFindFirst: vi.fn(),
  vendorMemberFindMany: vi.fn(),
  vendorMemberFindUnique: vi.fn(),
  vendorMemberCount: vi.fn(),
  vendorMemberUpdate: vi.fn(),
  vendorMemberUpsert: vi.fn(),
  userSessionFindMany: vi.fn(),
  userSessionUpdateMany: vi.fn(),
  userEmailChangeRequestUpdateMany: vi.fn(),
  writeAuditLog: vi.fn(),
  requestAuditMeta: vi.fn(),
  auditLogCreate: vi.fn(),
}));

vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/headers", () => ({ cookies: mocks.cookies, headers: mocks.headers }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
// F-049: the adjustment rules and their DB writes are covered by
// src/lib/settlement-adjustment.db.test.ts; actions only parse and route.
// F-045 (review m-3): pass-through spies prove every refund path reaches the shared hook.
vi.mock("@/lib/payment-post-refund", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/payment-post-refund")>();
  return {
    ...actual,
    applyPostRefundInTransaction: vi.fn(actual.applyPostRefundInTransaction),
    applyPostRefundAfterCommit: vi.fn(actual.applyPostRefundAfterCommit),
  };
});
vi.mock("@/lib/settlement-adjustment", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settlement-adjustment")>()),
  submitSettlementAdjustment: mocks.submitSettlementAdjustment,
  approveSettlementAdjustment: mocks.approveSettlementAdjustment,
  rejectSettlementAdjustment: mocks.rejectSettlementAdjustment,
}));
vi.mock("@/lib/settlement-period", () => ({
  // F-039: the settlement month of a refund comes from the server, not the form.
  refundSettlementMonthKey: mocks.refundSettlementMonthKey,
  settlementMonthKeyOf: (date: Date) => date.toISOString().slice(0, 7),
  assertSettlementLockable: mocks.assertSettlementLockable,
  // Same mapping as the real settlementLockErrorCode (settlement-period.test.ts), over the mocked error classes.
  settlementLockErrorCode: (error: unknown) => error instanceof mocks.SettlementInputsChangedError
    ? "stale_settlement"
    : error instanceof mocks.SettlementOversoldRefundPendingError ? "oversold_refund_pending" : null,
  // Same paths as the real settlementLockErrorRedirect (settlement-period.test.ts).
  settlementLockErrorRedirect: (error: unknown, settlementId: string) => error instanceof mocks.SettlementInputsChangedError
    ? "/admin/billing/settlements?error=stale_settlement"
    : `/admin/billing/settlements?error=oversold_refund_pending&settlement=${settlementId}`,
}));
// F-052: the withholding-snapshot proof has its own PostgreSQL contract
// (src/lib/affiliate-remuneration.db.test.ts); the action tests below verify
// how the action uses it.
vi.mock("@/lib/affiliate-remuneration-quotes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/affiliate-remuneration-quotes")>()),
  affiliateRemunerationPaymentProof: mocks.affiliateRemunerationPaymentProof,
}));
vi.mock("@/lib/audit", () => ({
  auditSnapshot: (value: unknown) => value,
  writeAuditLog: mocks.writeAuditLog,
  requestAuditMeta: mocks.requestAuditMeta,
}));
vi.mock("@/lib/auth", () => ({
  AUTH_COOKIE: "celebrate_session",
  LEGACY_VENDOR_COOKIE: "celebrate_vendor_id",
  authenticateUser: mocks.authenticateUser,
  createUserSession: mocks.createUserSession,
  markCurrentSessionMfaVerified: mocks.markCurrentSessionMfaVerified,
  revokeCurrentSession: mocks.revokeCurrentSession,
  requireAuth: mocks.requireAuth,
  requireFinanceAdmin: mocks.requireFinanceAdmin,
  requireVendor: mocks.requireVendor,
  requireVendorFinance: mocks.requireVendorFinance,
  requireVendorManager: mocks.requireVendor,
  requireVendorManagerContext: mocks.requireVendorManagerContext,
  requireVendorOwner: mocks.requireVendorOwner,
  sessionCookieOptions: vi.fn(),
}));
vi.mock("@/lib/billing", () => ({
  calculateSettlement: mocks.calculateSettlement,
  invoiceDueAt: (monthKey: string) => new Date(`${monthKey}-01T00:00:00.000Z`),
  invoiceNumber: (vendorSlug: string, monthKey: string, vendorId: string) => `${vendorSlug}-${monthKey}-${vendorId}`,
  monthRange: () => ({ start: new Date("2026-07-01T00:00:00.000Z"), end: new Date("2026-08-01T00:00:00.000Z") }),
  payoutBatchNumber: () => "PB-20260725-00001",
}));
vi.mock("@/lib/billing-cycle", () => {
  class BillingCycleError extends Error {
    constructor(public readonly code: string) {
      super(code);
    }
  }
  return {
    BillingCycleError,
    generateSettlementForVendor: mocks.generateSettlementForVendor,
    settlementLockBillingError: mocks.settlementLockBillingError,
    settlementInvoiceBasis: mocks.settlementInvoiceBasis,
    invoiceIdOfBasis: () => null,
    invoiceBasisIsBilled: (basis: string) => basis !== "no_plan",
  };
});
vi.mock("@/lib/usage-estimation", () => ({ upsertUsageSnapshot: mocks.upsertUsageSnapshot }));
vi.mock("@/lib/live-reminder-reconciliation", () => ({
  createLiveReminderReconciliationSnapshot: mocks.createLiveReminderReconciliationSnapshot,
  queueLiveReminderReconciliation: mocks.queueLiveReminderReconciliation,
}));
vi.mock("@/lib/live-notification-delivery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/live-notification-delivery")>()),
  materializeLiveNotificationRules: mocks.materializeLiveNotificationRules,
}));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.captureOperationalError }));
vi.mock("@/lib/mfa-secret-rotation", () => ({ reencryptLegacyMfaSecret: mocks.reencryptLegacyMfaSecret }));
vi.mock("@/lib/learner-live-notifications", () => ({ recordLearnerLiveStartedSources: mocks.recordLearnerLiveStartedSources }));
vi.mock("@/lib/line-live-started", () => ({
  dispatchLiveStartedLineNotificationsSafely: mocks.dispatchLiveStartedLineNotificationsSafely,
}));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: mocks.assertServerActionSecurity }));
vi.mock("@/lib/password-reset", () => ({
  schedulePasswordResetLink: mocks.schedulePasswordResetLink,
  sendPasswordResetLink: mocks.sendPasswordResetLink,
  consumePasswordResetToken: mocks.consumePasswordResetToken,
  findPasswordResetTokenAccount: mocks.findPasswordResetTokenAccount,
}));
vi.mock("@/lib/email", () => ({ isAllowedSmokeTestRecipient: mocks.isAllowedSmokeTestRecipient, sendVendorMemberInvitationEmail: mocks.sendVendorMemberInvitationEmail }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: mocks.after }));
vi.mock("@/lib/vendor-member-invitation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/vendor-member-invitation")>()),
  createVendorMemberInvitation: mocks.createVendorMemberInvitation,
  revokeVendorMemberInvitation: mocks.revokeVendorMemberInvitation,
}));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock("@/lib/account-rate-limit", () => ({
  checkAccountRateLimit: mocks.checkAccountRateLimit,
  consumeAccountRateLimit: mocks.consumeAccountRateLimit,
  accountLockRemainingSeconds: mocks.accountLockRemainingSeconds,
  lockAccount: mocks.lockAccount,
}));
vi.mock("@/lib/mfa", () => ({
  decryptMfaSecret: mocks.decryptMfaSecret,
  generateRecoveryCodes: mocks.generateRecoveryCodes,
  generateTotpUri: vi.fn(),
  hashRecoveryCodeAsync: async (code: string) => `test-hash:${code}`,
  MFA_RECOVERY_COOKIE: "mfa_recovery_codes",
  MFA_SETUP_COOKIE: "mfa_setup",
  parsePendingMfaSetup: vi.fn(),
  parseRecoveryCodes: vi.fn(),
  serializeRecoveryCodes: (codes: string[]) => JSON.stringify(codes),
  verifyRecoveryCodeAsync: mocks.verifyRecoveryCode,
  verifyTotpCode: mocks.verifyTotpCode,
}));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    paymentTransaction: {
      findUnique: mocks.findUnique,
      update: mocks.paymentTransactionUpdate,
    },
    paymentMethodReference: {
      findFirst: mocks.paymentMethodReferenceFindFirst,
      findMany: mocks.paymentMethodReferenceFindMany,
    },
    payoutItem: {
      create: mocks.payoutItemCreate,
      findMany: mocks.payoutItemFindMany,
      findUnique: mocks.payoutItemFindUnique,
    },
    payoutBatch: {
      create: mocks.payoutBatchCreate,
      findUnique: mocks.payoutBatchFindUnique,
      updateMany: mocks.payoutBatchUpdateMany,
    },
    invoice: {
      findUnique: mocks.invoiceFindUnique,
      update: mocks.invoiceUpdate,
    },
    refundRecord: { aggregate: mocks.refundRecordAggregate, update: mocks.refundRecordUpdate },
    settlement: {
      findMany: mocks.settlementFindMany,
      findUnique: mocks.settlementFindUnique,
      updateMany: mocks.settlementUpdateMany,
    },
    interactionEvent: { create: mocks.interactionEventCreate, deleteMany: mocks.interactionEventDeleteMany },
    interactionRole: {
      create: mocks.interactionRoleCreate,
      createMany: mocks.interactionRoleCreateMany,
      delete: mocks.interactionRoleDelete,
      findMany: mocks.interactionRoleFindMany,
      update: mocks.interactionRoleUpdate,
    },
    interactionScript: {
      create: mocks.interactionScriptCreate,
      delete: mocks.interactionScriptDelete,
      findFirst: mocks.interactionScriptFindFirst,
      update: mocks.interactionScriptUpdate,
    },
    imageAsset: { findFirst: mocks.imageAssetFindFirst },
    live: { create: mocks.liveCreate, findFirst: mocks.liveFindFirst, findMany: mocks.liveFindMany, updateMany: mocks.liveUpdateMany },
    liveProduct: { create: mocks.liveProductCreate, deleteMany: mocks.liveProductDeleteMany },
    liveNotificationRule: {
      findMany: mocks.liveNotificationRuleFindMany,
      create: mocks.liveNotificationRuleCreate,
      update: mocks.liveNotificationRuleUpdate,
      deleteMany: mocks.liveNotificationRuleDeleteMany,
    },
    emailDelivery: { updateMany: mocks.emailDeliveryUpdateMany },
    salesProject: { findFirst: mocks.projectFindFirst, count: mocks.projectCount },
    liveStudioDraft: { updateMany: mocks.liveStudioDraftUpdateMany, findFirst: mocks.liveStudioDraftFindFirst },
    // A8-09: lockVideosForBinding 的 FOR SHARE 查詢；每個要綁定的影片 id 回一列。
    $queryRaw: async (query: { values: unknown[] }) => (mocks.videoLock.unavailable ? [] : query.values.slice(1).map((id) => ({ id }))),
    product: { findMany: mocks.productFindMany },
    video: {
      create: mocks.videoCreate,
      findFirst: mocks.videoFindFirst,
      update: mocks.videoUpdate,
      updateMany: mocks.videoUpdateMany,
    },
    messageTemplate: {
      create: mocks.messageTemplateCreate,
      findFirst: mocks.messageTemplateFindFirst,
      findMany: mocks.messageTemplateFindMany,
      update: mocks.messageTemplateUpdate,
    },
    $transaction: mocks.transaction,
    user: { create: mocks.userCreate, findUnique: mocks.userFindUnique, update: mocks.userUpdate },
    userMfaFactor: { update: mocks.userMfaFactorUpdate },
    userRecoveryCode: {
      createMany: mocks.userRecoveryCodeCreateMany,
      deleteMany: mocks.userRecoveryCodeDeleteMany,
      findMany: mocks.userRecoveryCodeFindMany,
      update: mocks.userRecoveryCodeUpdate,
      updateMany: mocks.userRecoveryCodeUpdateMany,
    },
    vendor: { findUnique: mocks.vendorFindUnique, update: mocks.vendorUpdate },
    vendorMemberInvitation: { findMany: vi.fn(async () => []), findFirst: mocks.invitationFindFirst },
    vendorMember: {
      count: mocks.vendorMemberCount,
      findFirst: mocks.vendorMemberFindFirst,
      findMany: mocks.vendorMemberFindMany,
      findUnique: mocks.vendorMemberFindUnique,
      update: mocks.vendorMemberUpdate,
      upsert: mocks.vendorMemberUpsert,
    },
    teamMembership: { findFirst: mocks.teamMembershipFindFirst, findMany: mocks.teamMembershipFindMany },
    teamMembershipRelationship: { findMany: mocks.teamMembershipRelationshipFindMany },
    partnerFunnelPage: { findFirst: mocks.partnerFunnelPageFindFirst, updateMany: mocks.partnerFunnelPageUpdateMany },
    affiliate: { create: mocks.affiliateCreate, findFirst: mocks.affiliateFindFirst, update: mocks.affiliateUpdate },
    affiliateCommission: {
      findFirst: mocks.affiliateCommissionFindFirst,
      findMany: mocks.affiliateCommissionFindMany,
      findUnique: mocks.affiliateCommissionFindUnique,
      updateMany: mocks.affiliateCommissionUpdateMany,
    },
    affiliateCommissionLedgerEntry: {
      aggregate: mocks.affiliateCommissionLedgerEntryAggregate,
        findMany: mocks.affiliateCommissionLedgerEntryFindMany,
      findUnique: mocks.affiliateCommissionLedgerEntryFindUnique,
      create: mocks.affiliateCommissionLedgerEntryCreate,
    },
    affiliatePayout: {
      findFirst: mocks.affiliatePayoutFindFirst,
      findUnique: mocks.affiliatePayoutFindUnique,
      create: mocks.affiliatePayoutCreate,
      updateMany: mocks.affiliatePayoutUpdateMany,
    },
    courseCommissionAllocation: {
      findMany: mocks.courseCommissionAllocationFindMany,
      findUnique: mocks.courseCommissionAllocationFindUnique,
    },
    courseCommissionLedgerEntry: {
      aggregate: mocks.courseCommissionLedgerEntryAggregate,
      findUnique: mocks.courseCommissionLedgerEntryFindUnique,
      create: mocks.courseCommissionLedgerEntryCreate,
    },
    coursePayout: {
      groupBy: async () => [],
      findUnique: mocks.coursePayoutFindUnique,
      findUniqueOrThrow: mocks.coursePayoutFindUniqueOrThrow,
      create: mocks.coursePayoutCreate,
      updateMany: mocks.coursePayoutUpdateMany,
    },
    auditLog: { create: mocks.auditLogCreate },
    blacklist: { create: mocks.blacklistCreate },
    studentPortalAccessToken: { deleteMany: mocks.studentPortalTokenLateDeleteMany },
    registrationForm: {
      create: mocks.registrationFormCreate,
      findFirst: mocks.registrationFormFindFirst,
      update: mocks.registrationFormUpdate,
    },
    userSession: { findMany: mocks.userSessionFindMany, updateMany: mocks.userSessionUpdateMany },
    userEmailChangeRequest: { updateMany: mocks.userEmailChangeRequestUpdateMany },
  }),
}));
vi.mock("@/lib/payment-providers", () => ({ getPaymentProvider: mocks.getPaymentProvider }));
vi.mock("@/lib/commerce-orders", () => ({
  reconcileCommerceOrderRefundForPayment: mocks.reconcileCommerceOrderRefundForPayment,
}));
// A8-03: the PayUni refund rules run against PostgreSQL in
// src/lib/payuni-refund-precheck.db.test.ts; these action tests drive their outcome.
vi.mock("@/lib/payuni-refund-eligibility", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payuni-refund-eligibility")>()),
  assertPayUniRefundBookable: mocks.assertPayUniRefundBookable,
}));

import { createPayoutBatchAction, generateSettlementAction, lockSettlementAction, markPayoutBatchExportedAction, refundPaymentTransactionAction, updateSettlementAdjustmentAction, approveSettlementAdjustmentAction, rejectSettlementAdjustmentAction, recordAffiliatePayoutOutcomeAction, updatePayoutItemStatusAction, upsertLiveAction } from "./actions";
import { upsertAffiliateAction } from "@/app/actions/affiliate-actions";
import { saveBrandSettingsAction, saveBrandSettingsActionState, type BrandSettingsActionState } from "@/app/actions/brand-settings-actions";
import { createVendorMemberAction, deactivateVendorMemberAction, resendVendorMemberInvitationAction, revokeVendorMemberInvitationAction } from "@/app/actions/vendor-member-actions";
import { deleteInteractionRoleAction, deleteInteractionScriptAction, duplicateInteractionScriptAction, importSystemRolesAction, unbindInteractionScriptFromLiveAction, upsertBlacklistAction, upsertInteractionRoleAction, upsertInteractionRoleActionState, upsertInteractionScriptAction } from "@/app/actions/interaction-actions";
import { loginSourceEmailRateLimitKey } from "@/lib/auth-rate-limits";
import { InvalidCsrfTokenError } from "@/lib/csrf-error";
import { loginAction, logoutAction, requestPasswordResetAction, confirmPasswordResetAction, regenerateRecoveryCodesAction, sendPasswordResetSmokeAction, updatePasswordAction, verifyMfaAction } from "@/app/actions/auth-security-actions";
import { upsertTemplateAction, upsertVideoAction } from "@/app/actions/webinar-resource-actions";
import { savePartnerPageAction } from "./actions/team-funnel-partner-actions";
import { RefundProviderError } from "@/lib/payment-providers/types";
import SecuritySettingsPage from "./(app)/settings/security/page";
import { FormSubmitButton } from "@/components/form-submit-button";
import { Field } from "@/components/ui";
import { hashPassword, unusablePasswordHash } from "@/lib/password";
import { BillingCycleError } from "@/lib/billing-cycle";
import { AffiliatePayoutMutationConflict } from "@/lib/affiliate-payout-accounting";
import { AffiliatePayoutsDisabledError } from "@/lib/affiliate-payout-switch";
import { SettlementAdjustmentError } from "@/lib/settlement-adjustment";
import { applyPostRefundAfterCommit, applyPostRefundInTransaction } from "@/lib/payment-post-refund";
import { PayUniRefundIneligibleError } from "@/lib/payuni-refund-eligibility";
import { initialMessageTemplateActionState } from "@/lib/message-template";
import type { InteractionRoleActionState } from "@/lib/interaction-role-action-state";

/**
 * A8-03 (recheck n-2): the whole redirect, not a prefix. `toThrow("...error=refund")`
 * would also accept `error=refund_completion_pending`, the opposite instruction.
 */
function exactRedirect(path: string) {
  return new RegExp(`^redirect:${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
}

const transaction = {
  id: "payment-1",
  vendorId: "vendor-1",
  status: "paid",
  grossAmountCents: 10_000,
  refundedAmountCents: 6_000,
  gatewayFeeCents: 1_000,
  platformFeeCents: 400,
  occurredAt: new Date("2026-07-15T00:00:00.000Z"),
};

function refundFormData(
  refundAmount: string,
  gatewayFeeRefund = "0",
  platformFeeRefund = "0",
  monthKey = "2026-07",
) {
  const formData = new FormData();
  formData.set("id", transaction.id);
  formData.set("refundAmount", refundAmount);
  formData.set("gatewayFeeRefund", gatewayFeeRefund);
  formData.set("platformFeeRefund", platformFeeRefund);
  formData.set("monthKey", monthKey);
  return formData;
}

function settlementFormData(monthKey: string) {
  const formData = new FormData();
  formData.set("vendorId", "vendor-1");
  formData.set("monthKey", monthKey);
  return formData;
}

function vendorMemberFormData({
  name = "王小明",
  email = "member@example.com",
  role = "accountant",
}: {
  name?: string;
  email?: string;
  role?: string;
} = {}) {
  const formData = new FormData();
  formData.set("name", name);
  formData.set("email", email);
  formData.set("role", role);
  return formData;
}

function resendVendorMemberInvitationFormData(id = "member-2") {
  const formData = new FormData();
  formData.set("id", id);
  return formData;
}

function deactivateVendorMemberFormData(id = "member-2", confirmation = "member@example.com") {
  const formData = new FormData();
  formData.set("id", id);
  formData.set("confirmation", confirmation);
  return formData;
}

function passwordResetFormData(email = "member@example.com") {
  const formData = new FormData();
  formData.set("email", email);
  return formData;
}

function updatePasswordFormData({
  currentPassword = "current-password-123",
  password = "replacement-password-456",
  confirmPassword = password,
}: {
  currentPassword?: string;
  password?: string;
  confirmPassword?: string;
} = {}) {
  const formData = new FormData();
  formData.set("currentPassword", currentPassword);
  formData.set("password", password);
  formData.set("confirmPassword", confirmPassword);
  return formData;
}

function liveFormData() {
  const formData = new FormData();
  formData.set("title", "租戶限定直播");
  formData.set("slug", "tenant-live");
  formData.set("scheduledAt", "2026-08-08T20:00");
  formData.set("streamMode", "vod");
  formData.set("videoId", "video-1");
  formData.set("formId", "form-1");
  formData.set("messageTemplateId", "template-1");
  formData.set("liveReminderTemplateId", "reminder-template-1");
  formData.set("interactionScriptId", "script-1");
  formData.append("productIds", "product-1");
  formData.set("liveDraftId", "draft-1");
  formData.set("liveDraftRevision", "3");
  formData.set("affiliateMode", "enabled");
  formData.set("maxConcurrentViewers", "500");
  formData.set("stopWhenCreditsBelow", "300");
  formData.set("usageAttributionMode", "PROMOTER");
  formData.set("quotaPayerScope", "VENDOR");
  formData.set("splitOwnerBps", "3000");
  formData.set("splitPromoterBps", "7000");
  formData.set("replayEnabled", "on");
  return formData;
}

function videoFormData(id?: string) {
  const formData = new FormData();
  if (id) formData.set("id", id);
  formData.set("title", "受控影片");
  formData.set("videoUrl", "https://media.example.test/video.mp4");
  formData.set("sourceType", "cloudflare_live");
  formData.set("status", "processing");
  formData.set("cloudflareStreamUid", "forged-stream-uid");
  formData.set("cloudflareLiveInputUid", "forged-live-input-uid");
  formData.set("cloudflarePlaybackId", "forged-playback-id");
  formData.set("cloudflareReadyToStream", "on");
  formData.set("liveInputStatus", "connected");
  return formData;
}

function payoutStatusFormData(status: string, failReason?: string, outcomeReference?: string) {
  const formData = new FormData();
  formData.set("id", "payout-item-1");
  formData.set("status", status);
  if (failReason !== undefined) formData.set("failReason", failReason);
  if (outcomeReference !== undefined) formData.set("outcomeReference", outcomeReference);
  return formData;
}

function payoutBatchFormData(id = "batch-1") {
  const formData = new FormData();
  formData.set("id", id);
  return formData;
}

function loginFormData(email = " Member@Example.com ", password = "test-fixture-incorrect-password") {
  const formData = new FormData();
  formData.set("email", email);
  formData.set("password", password);
  return formData;
}

function mfaVerifyFormData(code = "123456", next = "/admin/billing/dashboard") {
  const formData = new FormData();
  formData.set("code", code);
  formData.set("next", next);
  return formData;
}

function recoveryRegenerationFormData(code = "123456") {
  const formData = new FormData();
  formData.set("code", code);
  return formData;
}

function interactionScriptFormData(triggerSec: string, ctaUrl?: string) {
  const formData = new FormData();
  formData.set("name", "測試留言組");
  formData.set("status", "draft");
  formData.set("eventType", ctaUrl === undefined ? "chat_message" : "cta_switch");
  formData.set("triggerSec", triggerSec);
  formData.set("eventTitle", "測試留言");
  formData.set("message", ctaUrl === undefined ? "測試留言內容" : "");
  formData.set("roleId", ctaUrl === undefined ? "role-1" : "");
  formData.set("productId", "");
  formData.set("ctaLabel", ctaUrl === undefined ? "" : "查看優惠");
  formData.set("ctaUrl", ctaUrl ?? "");
  return formData;
}

function scheduledInteractionRoleRecord(
  id = "role-1",
  overrides: Partial<{
    vendorId: string;
    name: string;
    avatarUrl: string | null;
    label: string;
    roleType: string;
    isActive: boolean;
    isScheduled: boolean;
  }> = {},
) {
  return {
    id,
    vendorId: "vendor-1",
    name: "直播小編",
    avatarUrl: null,
    label: "官方角色",
    roleType: "official",
    isActive: true,
    isScheduled: true,
    ...overrides,
  };
}

function unbindInteractionScriptFormData(liveId = "live-1", scriptId = "script-1") {
  const formData = new FormData();
  formData.set("id", scriptId);
  formData.set("liveId", liveId);
  return formData;
}

function formActions(node: unknown): unknown[] {
  if (Array.isArray(node)) return node.flatMap(formActions);
  if (!node || typeof node !== "object" || !("props" in node)) return [];

  const element = node as { type?: unknown; props?: { action?: unknown; children?: unknown } };
  return [
    ...(element.type === "form" ? [element.props?.action] : []),
    ...formActions(element.props?.children),
  ];
}

function elementsOfType(node: unknown, type: unknown): Array<{ props: Record<string, unknown> }> {
  if (Array.isArray(node)) return node.flatMap((child) => elementsOfType(child, type));
  if (!node || typeof node !== "object" || !("props" in node)) return [];

  const element = node as { type?: unknown; props?: Record<string, unknown> };
  return [
    ...(element.type === type && element.props ? [{ props: element.props }] : []),
    ...elementsOfType(element.props?.children, type),
  ];
}

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "test-actions-sensitive-data-secret-32-bytes");
  // Reset queued one-shot implementations too. Several action tests replace
  // transaction fixtures, so retaining an unconsumed mockResolvedValueOnce
  // would leak one case's database shape into the next case.
  vi.resetAllMocks();
  mocks.videoLock.unavailable = false;
  mocks.refundSettlementMonthKey.mockResolvedValue("2026-10");
  mocks.assertSettlementLockable.mockResolvedValue({ courseShares: [], coursePromoterPayer: "platform" });
  mocks.settlementLockBillingError.mockResolvedValue(null);
  mocks.settlementInvoiceBasis.mockResolvedValue("no_plan");
  mocks.assertServerActionSecurity.mockResolvedValue(undefined);
  mocks.authenticateUser.mockResolvedValue(null);
  mocks.cookies.mockResolvedValue({ delete: vi.fn(), set: vi.fn() });
  mocks.createUserSession.mockResolvedValue({ token: "test-fixture-session-token", expiresAt: new Date("2026-07-18T00:00:00.000Z") });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.checkAccountRateLimit.mockResolvedValue(null);
  mocks.consumeAccountRateLimit.mockResolvedValue({ allowed: true, count: 1, retryAfterSeconds: 60 });
  mocks.accountLockRemainingSeconds.mockResolvedValue(0);
  mocks.lockAccount.mockResolvedValue(undefined);
  mocks.invitationFindFirst.mockResolvedValue(null);
  mocks.requireFinanceAdmin.mockResolvedValue({ member: { id: "finance-1", role: "finance_admin" }, user: { id: "finance-1", mfaFactor: { id: "factor-finance-1" } }, session: { get mfaVerifiedAt() { return new Date(); } } });
  mocks.requireVendorFinance.mockResolvedValue({
    vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-1" },
    member: { id: "merchant-finance-1", role: "owner" },
  });
  mocks.requireAuth.mockResolvedValue({
    user: {
      id: "admin-1",
      platformRole: "platform_admin",
      mfaFactor: { secretEncrypted: "encrypted-totp-secret" },
    },
    vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-1" },
    member: { role: "platform_admin" },
  });
  mocks.requireVendorOwner.mockResolvedValue({
    user: { id: "owner-1", mfaFactor: { id: "factor-owner-1" } },
    session: { mfaVerifiedAt: new Date() },
    member: { role: "owner" },
    vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-1" },
  });
  mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
  mocks.requireVendorManagerContext.mockResolvedValue({
    auth: {
      user: { id: "manager-user-1" },
      member: { role: "admin" },
    },
    vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-1" },
  });
  mocks.headers.mockResolvedValue({
    get: (name: string) => ({
      "user-agent": "CelebrateDeal test",
      "x-forwarded-for": "203.0.113.10, 198.51.100.1",
    })[name] ?? null,
  });
  mocks.sendPasswordResetLink.mockResolvedValue({ token: "one-time-reset-token", resetUrl: "https://app.test/password-reset/confirm?token=one-time-reset-token" });
  mocks.decryptMfaSecret.mockReturnValue("totp-secret");
  mocks.generateRecoveryCodes.mockReturnValue(["recovery-code-1", "recovery-code-2"]);
  mocks.verifyTotpCode.mockReturnValue(true);
  mocks.verifyRecoveryCode.mockReturnValue(false);
  mocks.userRecoveryCodeFindMany.mockResolvedValue([]);
  mocks.userRecoveryCodeCreateMany.mockResolvedValue({ count: 2 });
  mocks.userRecoveryCodeDeleteMany.mockResolvedValue({ count: 0 });
  mocks.userMfaFactorUpdate.mockResolvedValue({ id: "factor-1" });
  mocks.userRecoveryCodeUpdate.mockResolvedValue({ id: "recovery-1" });
  mocks.userRecoveryCodeUpdateMany.mockResolvedValue({ count: 1 });
  mocks.markCurrentSessionMfaVerified.mockResolvedValue(undefined);
  mocks.findUnique.mockResolvedValue(transaction);
  mocks.refundRecordAggregate.mockResolvedValue({
    _sum: { gatewayFeeRefundCents: 0, platformFeeRefundCents: 0 },
  });
  mocks.refundRecordCount.mockResolvedValue(0);
  mocks.assertPayUniRefundBookable.mockImplementation(async (tx: { paymentTransaction: { findUnique: (args: unknown) => Promise<unknown> } }, input: { transactionId: string }) => {
    const found = await tx.paymentTransaction.findUnique({ where: { id: input.transactionId } });
    if (!found) throw new PayUniRefundIneligibleError("transaction_not_found");
    return found;
  });
  mocks.refundRecordCreate.mockResolvedValue({ id: "refund-1" });
  mocks.refundRecordUpdate.mockResolvedValue({ id: "refund-1", status: "processed" });
  mocks.vendorFindUnique.mockResolvedValue({ id: "vendor-1", slug: "vendor", betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"] });
  mocks.vendorMemberFindFirst.mockResolvedValue(null);
  mocks.vendorMemberFindMany.mockResolvedValue([]);
  mocks.settlementFindUnique.mockResolvedValue(null);
  mocks.settlementFindMany.mockResolvedValue([]);
  mocks.settlementUpdateMany.mockResolvedValue({ count: 1 });
  mocks.settlementCreate.mockResolvedValue({ id: "settlement-1" });
  mocks.invoiceFindUnique.mockResolvedValue(null);
  mocks.invoiceUpdate.mockResolvedValue({ id: "invoice-1" });
  mocks.affiliateCommissionFindMany.mockResolvedValue([]);
  mocks.affiliateCommissionFindFirst.mockResolvedValue(null);
  mocks.affiliateCommissionFindUnique.mockResolvedValue(null);
  mocks.affiliateCommissionLedgerEntryAggregate.mockResolvedValue({ _sum: { amountCents: 0 } });
  mocks.affiliateCommissionLedgerEntryGroupBy.mockResolvedValue([]);
  mocks.affiliateCommissionLedgerEntryFindMany.mockResolvedValue([]);
  mocks.affiliateCommissionLedgerEntryFindUnique.mockResolvedValue(null);
  mocks.affiliateCommissionLedgerEntryCreate.mockResolvedValue({ id: "ledger-entry-1" });
  mocks.affiliateCommissionUpdateMany.mockResolvedValue({ count: 1 });
  mocks.affiliatePayoutFindFirst.mockResolvedValue(null);
  mocks.affiliatePayoutFindUnique.mockResolvedValue(null);
  mocks.affiliatePayoutCreate.mockResolvedValue({ id: "affiliate-payout-1" });
  mocks.affiliatePayoutFindMany.mockResolvedValue([]);
  mocks.affiliatePayoutCreateMany.mockResolvedValue({ count: 1 });
  mocks.affiliatePayoutUpdateMany.mockResolvedValue({ count: 1 });
  mocks.courseCommissionAllocationFindMany.mockResolvedValue([]);
  mocks.courseCommissionAllocationFindUnique.mockResolvedValue(null);
  mocks.courseCommissionLedgerEntryAggregate.mockResolvedValue({ _sum: { amountCents: 0 } });
  mocks.courseCommissionLedgerEntryFindUnique.mockResolvedValue(null);
  mocks.courseCommissionLedgerEntryCreate.mockResolvedValue({ id: "course-ledger-entry-1" });
  mocks.coursePayoutFindUnique.mockResolvedValue(null);
  mocks.coursePayoutFindUniqueOrThrow.mockResolvedValue({ id: "course-payout-1" });
  mocks.coursePayoutCreate.mockResolvedValue({ id: "course-payout-1" });
  mocks.coursePayoutUpdateMany.mockResolvedValue({ count: 1 });
  mocks.auditLogCreate.mockResolvedValue({ id: "audit-1" });
  mocks.requestAuditMeta.mockResolvedValue({ ipAddress: "203.0.113.10", userAgent: "CelebrateDeal test" });
  mocks.payoutBatchCreate.mockResolvedValue({ id: "payout-batch-1" });
  mocks.payoutItemCreate.mockResolvedValue({ id: "payout-item-1" });
  mocks.payoutItemFindMany.mockResolvedValue([]);
  mocks.userSessionFindMany.mockResolvedValue([]);
  mocks.calculateSettlement.mockResolvedValue({
    monthlyFeeCents: 1_000,
    overflowFeeCents: 200,
    paymentServiceFeeCents: 300,
    transactionServiceFeeCents: 400,
    affiliateManagementFeeCents: 500,
    paymentGatewayFeeCents: 600,
    grossRevenueCents: 10_000,
    payoutableAmountCents: 8_000,
  });
  mocks.generateSettlementForVendor.mockResolvedValue({
    settlement: { id: "settlement-1" },
    existingSettlement: null,
    calculation: {
      monthlyFeeCents: 1_000,
      overflowFeeCents: 200,
      paymentServiceFeeCents: 300,
      transactionServiceFeeCents: 400,
      affiliateManagementFeeCents: 500,
      paymentGatewayFeeCents: 600,
      grossRevenueCents: 10_000,
      payoutableAmountCents: 8_000,
    },
    invoice: { id: "invoice-1" },
  });
  mocks.upsertUsageSnapshot.mockResolvedValue({ snapshot: {}, record: { id: "usage-snapshot-1" } });
  mocks.paymentTransactionUpdate.mockResolvedValue({ ...transaction, refundedAmountCents: 10_000, status: "refunded" });
  mocks.interactionRoleFindMany.mockResolvedValue([scheduledInteractionRoleRecord()]);
  mocks.interactionRoleCreate.mockResolvedValue({ id: "role-new" });
  mocks.interactionRoleCreateMany.mockResolvedValue({ count: 0 });
  mocks.interactionRoleDelete.mockResolvedValue({
    id: "role-1",
    name: "直播小編",
    label: "官方角色",
    roleType: "official",
    isActive: true,
  });
  mocks.interactionRoleUpdate.mockResolvedValue({ id: "role-1" });
  mocks.interactionScriptCreate.mockResolvedValue({ id: "script-new" });
  mocks.interactionScriptDelete.mockResolvedValue({ id: "script-1", name: "測試留言組", status: "draft" });
  mocks.interactionScriptUpdate.mockResolvedValue({ id: "script-1" });
  mocks.interactionEventDeleteMany.mockResolvedValue({ count: 1 });
  mocks.interactionEventCreate.mockResolvedValue({ id: "event-1" });
  mocks.messageTemplateCreate.mockResolvedValue({ id: "template-new" });
  mocks.messageTemplateUpdate.mockResolvedValue({ id: "template-1" });
  mocks.liveFindFirst.mockResolvedValue(null);
  mocks.liveFindMany.mockResolvedValue([]);
  mocks.projectFindFirst.mockResolvedValue(null);
  mocks.projectCount.mockResolvedValue(0);
  mocks.liveStudioDraftUpdateMany.mockResolvedValue({ count: 1 });
  mocks.liveStudioDraftFindFirst.mockResolvedValue({ id: "draft-1" });
  mocks.liveUpdate.mockResolvedValue({ id: "live-1" });
  mocks.liveUpdateMany.mockResolvedValue({ count: 1 });
  mocks.liveProductDeleteMany.mockResolvedValue({ count: 1 });
  mocks.liveProductCreate.mockResolvedValue({ id: "live-product-1" });
  mocks.liveNotificationRuleFindMany.mockResolvedValue([]);
  mocks.liveNotificationRuleCreate.mockResolvedValue({ id: "notification-rule-1" });
  mocks.liveNotificationRuleUpdate.mockResolvedValue({ id: "notification-rule-1" });
  mocks.liveNotificationRuleDeleteMany.mockResolvedValue({ count: 0 });
  mocks.emailDeliveryUpdateMany.mockResolvedValue({ count: 0 });
  mocks.messageTemplateFindMany.mockResolvedValue([]);
  mocks.createLiveReminderReconciliationSnapshot.mockImplementation((input: Record<string, unknown>) => ({
    ...input,
    templateId: (input.template as { id?: string } | null)?.id ?? null,
    templateRevision: "test-revision",
    configDigest: "test-config-digest",
    isDeliverable: Boolean(
      input.template
      && ["scheduled", "live"].includes(String(input.liveStatus))
    ),
  }));
  mocks.queueLiveReminderReconciliation.mockImplementation(async (_tx, snapshot: { isDeliverable: boolean }) => ({
    status: snapshot.isDeliverable ? "queued" : "cancelled",
    jobId: "reminder-job-1",
  }));
  mocks.materializeLiveNotificationRules.mockResolvedValue([]);
  mocks.dispatchLiveStartedLineNotificationsSafely.mockResolvedValue(undefined);
  mocks.isAllowedSmokeTestRecipient.mockReturnValue(true);
  mocks.inventoryReservationFindUnique.mockResolvedValue(null);
  mocks.platformReferralCommissionFindUnique.mockResolvedValue(null);
  mocks.settlementAdjustmentRequestFindMany.mockResolvedValue([]);
  mocks.settlementAdjustmentRequestUpdateMany.mockResolvedValue({ count: 1 });
  mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({
    paymentTransaction: {
      findUnique: mocks.findUnique,
      update: mocks.paymentTransactionUpdate,
    },
    refundRecord: {
      aggregate: mocks.refundRecordAggregate,
      count: mocks.refundRecordCount,
      create: mocks.refundRecordCreate,
      update: mocks.refundRecordUpdate,
    },
    affiliateCommission: {
      findFirst: mocks.affiliateCommissionFindFirst,
      findMany: mocks.affiliateCommissionFindMany,
      findUnique: mocks.affiliateCommissionFindUnique,
      updateMany: mocks.affiliateCommissionUpdateMany,
    },
    affiliateCommissionLedgerEntry: {
      aggregate: mocks.affiliateCommissionLedgerEntryAggregate,
        findMany: mocks.affiliateCommissionLedgerEntryFindMany,
      findUnique: mocks.affiliateCommissionLedgerEntryFindUnique,
      create: mocks.affiliateCommissionLedgerEntryCreate,
    },
    affiliatePayout: {
      findFirst: mocks.affiliatePayoutFindFirst,
      findUnique: mocks.affiliatePayoutFindUnique,
      create: mocks.affiliatePayoutCreate,
      updateMany: mocks.affiliatePayoutUpdateMany,
    },
    courseCommissionAllocation: {
      findMany: mocks.courseCommissionAllocationFindMany,
      findUnique: mocks.courseCommissionAllocationFindUnique,
    },
    courseCommissionLedgerEntry: {
      aggregate: mocks.courseCommissionLedgerEntryAggregate,
      findUnique: mocks.courseCommissionLedgerEntryFindUnique,
      create: mocks.courseCommissionLedgerEntryCreate,
    },
    coursePayout: {
      groupBy: async () => [],
      findUnique: mocks.coursePayoutFindUnique,
      findUniqueOrThrow: mocks.coursePayoutFindUniqueOrThrow,
      create: mocks.coursePayoutCreate,
      updateMany: mocks.coursePayoutUpdateMany,
    },
    // F-045 (review m-3): the shared post-refund hook reads the inventory reservation.
    inventoryReservation: { findUnique: mocks.inventoryReservationFindUnique },
    // A21-03: a refund looks up the payment's platform referral commission; these payments have none.
    platformReferralCommission: { findUnique: mocks.platformReferralCommissionFindUnique },
    interactionEvent: {
      create: mocks.interactionEventCreate,
      deleteMany: mocks.interactionEventDeleteMany,
    },
    interactionRole: {
      findMany: mocks.interactionRoleFindMany,
    },
    interactionScript: {
      create: mocks.interactionScriptCreate,
      findFirst: mocks.interactionScriptFindFirst,
      update: mocks.interactionScriptUpdate,
    },
    auditLog: { create: mocks.auditLogCreate },
    salesProject: { findFirst: mocks.projectFindFirst, count: mocks.projectCount },
    liveStudioDraft: { updateMany: mocks.liveStudioDraftUpdateMany, findFirst: mocks.liveStudioDraftFindFirst },
    // A8-09: lockVideosForBinding 的 FOR SHARE 查詢；每個要綁定的影片 id 回一列。
    $queryRaw: async (query: { values: unknown[] }) => (mocks.videoLock.unavailable ? [] : query.values.slice(1).map((id) => ({ id }))),
    live: { create: mocks.liveCreate, findFirst: mocks.liveFindFirst, findMany: mocks.liveFindMany, update: mocks.liveUpdate, updateMany: mocks.liveUpdateMany },
    messageTemplate: { create: mocks.messageTemplateCreate, update: mocks.messageTemplateUpdate },
    // F-3: the template save refuses to switch off a template an active sequence step sends.
    emailSequenceStep: { findFirst: mocks.emailSequenceStepFindFirst },
    liveProduct: { create: mocks.liveProductCreate, deleteMany: mocks.liveProductDeleteMany },
    liveNotificationRule: {
      findMany: mocks.liveNotificationRuleFindMany,
      create: mocks.liveNotificationRuleCreate,
      update: mocks.liveNotificationRuleUpdate,
      deleteMany: mocks.liveNotificationRuleDeleteMany,
    },
    emailDelivery: { updateMany: mocks.emailDeliveryUpdateMany },
    product: { findMany: mocks.productFindMany },
  }));
  mocks.redirect.mockImplementation((path: string) => {
    throw new Error(`redirect:${path}`);
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("loginAction", () => {
  it("blocks a source-wide limit before credential verification, session creation, or login-failure auditing", async () => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    const formData = loginFormData();

    await expect(loginAction(formData)).rejects.toThrow("redirect:/login?error=rate_limited");

    expect(mocks.checkRateLimit).toHaveBeenCalledWith(
      expect.any(Request),
      "login-source",
      20,
      15 * 60 * 1000,
    );
    const [rateLimitRequest] = mocks.checkRateLimit.mock.calls[0] as [Request];
    expect(rateLimitRequest.headers.get("x-forwarded-for")).toBe("203.0.113.10, 198.51.100.1");
    expect(mocks.authenticateUser).not.toHaveBeenCalled();
    expect(mocks.createUserSession).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("forwards only the trusted IP headers to the limiter and drops a forged cf-connecting-ip (A4-03)", async () => {
    mocks.headers.mockResolvedValueOnce({
      get: (name: string) => ({
        "cf-connecting-ip": "198.51.100.24",
        "x-forwarded-for": "203.0.113.10, 198.51.100.1",
        "user-agent": "CelebrateDeal test",
      })[name] ?? null,
    });
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));

    await expect(loginAction(loginFormData())).rejects.toThrow("redirect:/login?error=rate_limited");

    const [rateLimitRequest] = mocks.checkRateLimit.mock.calls[0] as [Request];
    expect(rateLimitRequest.headers.get("cf-connecting-ip")).toBeNull();
    expect(rateLimitRequest.headers.get("x-forwarded-for")).toBe("203.0.113.10, 198.51.100.1");
    expect(mocks.authenticateUser).not.toHaveBeenCalled();
  });

  it("blocks a source and normalized-email limit before credential verification, session creation, or login-failure auditing", async () => {
    mocks.checkRateLimit
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
    const formData = loginFormData();

    await expect(loginAction(formData)).rejects.toThrow("redirect:/login?error=rate_limited");

    expect(mocks.checkRateLimit).toHaveBeenNthCalledWith(
      1,
      expect.any(Request),
      "login-source",
      20,
      15 * 60 * 1000,
    );
    expect(mocks.checkRateLimit).toHaveBeenNthCalledWith(
      2,
      expect.any(Request),
      loginSourceEmailRateLimitKey("member@example.com"),
      5,
      15 * 60 * 1000,
    );
    expect(mocks.authenticateUser).not.toHaveBeenCalled();
    expect(mocks.createUserSession).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("keys the source-and-email limit by a keyed hash, never the address itself (A8-02 MINOR-6)", async () => {
    mocks.checkRateLimit
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(new Response(null, { status: 429 }));

    await expect(loginAction(loginFormData())).rejects.toThrow("redirect:/login?error=rate_limited");

    const key = mocks.checkRateLimit.mock.calls[1]?.[1] as string;
    expect(key).toMatch(/^login-source-email:[0-9a-f]{32}$/);
    expect(key).not.toContain("member");
    vi.stubEnv("CSRF_SECRET", "another-synthetic-root-secret-0123456789");
    expect(loginSourceEmailRateLimitKey("member@example.com")).not.toBe(key);
  });

  it("still checks the password of an address at the registration limit of 320 characters (A8-02 recheck MINOR-1)", async () => {
    const longestEmail = `${"a".repeat(308)}@example.com`;
    expect(longestEmail).toHaveLength(320);

    await expect(loginAction(loginFormData(longestEmail))).rejects.toThrow("redirect:/login?error=1");

    expect(mocks.checkRateLimit).toHaveBeenNthCalledWith(2, expect.any(Request), loginSourceEmailRateLimitKey(longestEmail), 5, 15 * 60 * 1000);
    expect(mocks.checkAccountRateLimit).toHaveBeenCalledWith("login_account", longestEmail);
    expect(mocks.authenticateUser).toHaveBeenCalledWith(longestEmail, "test-fixture-incorrect-password");
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({ targetId: longestEmail, after: { email: longestEmail } }));
  });

  it("fails an over-long e-mail after the source limit, without a per-email key, account counter or credential check (A8-02 MAJOR-2)", async () => {
    const longEmail = `${"a".repeat(400)}@example.com`;

    await expect(loginAction(loginFormData(longEmail))).rejects.toThrow("redirect:/login?error=1");

    expect(mocks.checkRateLimit).toHaveBeenCalledTimes(1);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(expect.any(Request), "login-source", 20, 15 * 60 * 1000);
    expect(mocks.checkAccountRateLimit).not.toHaveBeenCalledWith("login_account", expect.anything());
    expect(mocks.authenticateUser).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).toHaveBeenCalledExactlyOnceWith({
      actorLabel: "anonymous",
      action: "login_failed",
      targetType: "Auth",
      targetId: longEmail.slice(0, 320),
      after: { email: longEmail.slice(0, 320), emailTruncated: true },
    });
  });

  it("fails closed when the rate-limit service is unavailable without authenticating, creating a session, or auditing a failed login", async () => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 503 }));

    await expect(loginAction(loginFormData())).rejects.toThrow(
      "redirect:/login?error=temporarily_unavailable",
    );

    expect(mocks.authenticateUser).not.toHaveBeenCalled();
    expect(mocks.createUserSession).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("fails closed when the source-and-email limiter is unavailable without authenticating, creating a session, or auditing", async () => {
    mocks.checkRateLimit
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(new Response(null, { status: 503 }));

    await expect(loginAction(loginFormData())).rejects.toThrow(
      "redirect:/login?error=temporarily_unavailable",
    );

    expect(mocks.authenticateUser).not.toHaveBeenCalled();
    expect(mocks.createUserSession).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });
});

describe("updatePasswordAction", () => {
  const currentPassword = "current-password-123";

  /** The interactive transaction the action runs; `count` is what the compare-and-swap matches. */
  function passwordTransaction(count = 1) {
    mocks.userUpdateMany.mockResolvedValue({ count });
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      user: { updateMany: mocks.userUpdateMany },
      userSession: { updateMany: mocks.userSessionUpdateMany },
      userEmailChangeRequest: { updateMany: mocks.userEmailChangeRequestUpdateMany },
    }));
  }

  function authenticatedUser(platformRole = "user") {
    mocks.requireAuth.mockResolvedValue({
      user: {
        id: "user-1",
        email: "member@example.com",
        passwordHash: hashPassword(currentPassword, "current-password-test-salt"),
        platformRole,
      },
      session: { id: "session-1" },
      vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-1" },
      member: { role: "owner" },
    });
  }

  it("rejects an incorrect current password without changing credentials or sessions", async () => {
    authenticatedUser();
    const formData = updatePasswordFormData({ currentPassword: "incorrect-password" });

    await expect(updatePasswordAction(formData)).rejects.toThrow(
      "redirect:/settings/security?error=current_password",
    );

    expect(mocks.assertServerActionSecurity).toHaveBeenCalledWith(formData);
    expect(mocks.userUpdate).not.toHaveBeenCalled();
    expect(mocks.userSessionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it.each([
    ["a 7-character password", "bluewha", "short"],
    ["a listed common password", "Password123", "common"],
    ["a straight digit run", "23456789", "common"],
    ["a common word with a year", "dragon2026", "common"],
    ["a password over 128 characters", "x".repeat(129), "long"],
    ["a password containing the account e-mail name", "member-2026!", "personal"],
  ])("rejects %s before writing any credential data", async (_description, password, reason) => {
    authenticatedUser();

    await expect(updatePasswordAction(updatePasswordFormData({ password }))).rejects.toThrow(
      `redirect:/settings/security?error=${reason}`,
    );

    expect(mocks.userUpdate).not.toHaveBeenCalled();
    expect(mocks.userSessionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("accepts an 8-character password that is not common", async () => {
    authenticatedUser();
    mocks.cookies.mockResolvedValueOnce({ delete: vi.fn(), set: vi.fn() });
    passwordTransaction();

    await expect(updatePasswordAction(updatePasswordFormData({ password: "bluewhal" }))).rejects.toThrow(
      "redirect:/login?password_changed=1",
    );
    expect(mocks.transaction).toHaveBeenCalledOnce();
  });

  it("keeps a platform administrator at 12 characters: 11 is refused, 12 is accepted", async () => {
    authenticatedUser("platform_admin");

    await expect(updatePasswordAction(updatePasswordFormData({ password: "bluewhale12" }))).rejects.toThrow(
      "redirect:/settings/security?error=admin_short",
    );
    expect(mocks.userUpdate).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();

    mocks.cookies.mockResolvedValueOnce({ delete: vi.fn(), set: vi.fn() });
    passwordTransaction();
    await expect(updatePasswordAction(updatePasswordFormData({ password: "bluewhale123" }))).rejects.toThrow(
      "redirect:/login?password_changed=1",
    );
    expect(mocks.transaction).toHaveBeenCalledOnce();
  });

  it("rejects a mismatched confirmation before writing any credential data", async () => {
    authenticatedUser();

    await expect(updatePasswordAction(updatePasswordFormData({
      password: "replacement-password-456",
      confirmPassword: "different-password-789",
    }))).rejects.toThrow("redirect:/settings/security?error=password_mismatch");

    expect(mocks.userUpdate).not.toHaveBeenCalled();
    expect(mocks.userSessionUpdateMany).not.toHaveBeenCalled();
  });

  it("updates the password atomically, revokes every active session, and clears auth cookies", async () => {
    authenticatedUser();
    const deleteCookie = vi.fn();
    mocks.cookies.mockResolvedValueOnce({ delete: deleteCookie, set: vi.fn() });
    passwordTransaction();

    await expect(updatePasswordAction(updatePasswordFormData())).rejects.toThrow(
      "redirect:/login?password_changed=1",
    );

    // Compare-and-swap on the hash the current password was verified against.
    expect(mocks.userUpdateMany).toHaveBeenCalledWith({
      where: { id: "user-1", passwordHash: hashPassword(currentPassword, "current-password-test-salt") },
      data: { passwordHash: expect.stringMatching(/^scrypt:/) },
    });
    expect(mocks.userUpdate).not.toHaveBeenCalled();
    expect(mocks.userSessionUpdateMany).toHaveBeenCalledWith({
      where: { userId: "user-1", revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    // A pending login email change ends with the old password, in the same transaction.
    expect(mocks.userEmailChangeRequestUpdateMany).toHaveBeenCalledWith({
      where: { userId: "user-1", consumedAt: null, revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      actorId: "user-1",
      action: "update_password",
      after: { email: "member@example.com" },
    }));
    expect(JSON.stringify(mocks.writeAuditLog.mock.calls)).not.toContain("replacement-password-456");
    // F-036: the __Host- cookie can only be cleared with Secure and Path=/; the pre-rename cookie is cleared too.
    expect(deleteCookie).toHaveBeenCalledWith(expect.objectContaining({ name: "__Host-celebrate_session", secure: true, path: "/" }));
    expect(deleteCookie).toHaveBeenCalledWith(expect.objectContaining({ name: "celebrate_session", secure: true, path: "/" }));
    expect(deleteCookie).toHaveBeenCalledWith("celebrate_vendor_id");
  });

  it("refuses when the stored hash changed after the check (e.g. a login email change revert disabled it)", async () => {
    authenticatedUser();
    passwordTransaction(0);

    await expect(updatePasswordAction(updatePasswordFormData())).rejects.toThrow("redirect:/settings/security?error=current_password");
    expect(mocks.userUpdateMany).toHaveBeenCalledOnce();
    expect(mocks.userSessionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.userEmailChangeRequestUpdateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("answers current_password for an account whose password a revert made unusable", async () => {
    mocks.requireAuth.mockResolvedValue({
      user: { id: "user-1", email: "member@example.com", passwordHash: unusablePasswordHash("account_email_revert"), platformRole: "user" },
      session: { id: "session-1" },
      vendor: { id: "vendor-1" },
      member: { role: "owner" },
    });
    for (const attempt of [currentPassword, "", "unusable:account_email_revert"]) {
      await expect(updatePasswordAction(updatePasswordFormData({ currentPassword: attempt }))).rejects.toThrow("redirect:/settings/security?error=current_password");
    }
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.userUpdateMany).not.toHaveBeenCalled();
  });
});

describe("savePartnerPageAction", () => {
  it("ignores forged partner contact fields and never updates the user account", async () => {
    const membership = {
      id: "membership-1",
      vendorId: "vendor-1",
      teamId: "team-1",
      vendorMemberId: "vendor-member-1",
      status: "ACTIVE",
      leftAt: null,
      vendorMember: { userId: "user-1", status: "active", deactivatedAt: null },
    };
    mocks.requireAuth.mockResolvedValue({
      user: { id: "user-1" },
      member: { id: "vendor-member-1", status: "active", deactivatedAt: null },
    });
  mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
  mocks.requireVendorManagerContext.mockImplementation(async () => ({
    auth: { user: { id: "manager-user-1" }, member: { role: "admin" } },
    vendor: await mocks.requireVendor(),
  }));
    mocks.teamMembershipFindFirst.mockResolvedValue(membership);
    mocks.teamMembershipFindMany.mockResolvedValue([membership]);
    mocks.teamMembershipRelationshipFindMany.mockResolvedValue([]);
    mocks.partnerFunnelPageFindFirst.mockResolvedValue({
      id: "page-1",
      vendorId: "vendor-1",
      teamId: "team-1",
      promoterMembershipId: "membership-1",
      contentOwnerMembershipId: "membership-1",
      slug: "partner-page",
      templateVersion: { fieldLocks: [], productSlots: [] },
    });
    mocks.partnerFunnelPageUpdateMany.mockResolvedValue({ count: 1 });
    // A3-02: the copy is written inside the save's transaction.
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      partnerFunnelPage: { updateMany: mocks.partnerFunnelPageUpdateMany },
    }));
    const formData = new FormData();
    formData.set("_csrf", "test-fixture-csrf-token");
    formData.set("teamId", "team-1");
    formData.set("pageId", "page-1");
    formData.set("headline", "更新後的主標題");
    formData.set("ctaLabel", "立即報名");
    formData.set("partnerName", "偽造名稱");
    formData.set("partnerEmail", "forged@example.com");

    await expect(savePartnerPageAction({ status: "idle", message: "" }, formData)).resolves.toEqual({ status: "success", message: "夥伴頁已儲存。" });

    expect(mocks.partnerFunnelPageUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { headline: "更新後的主標題", subheadline: null, body: null, ctaLabel: "立即報名", ctaUrl: null },
    }));
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });
});

describe("upsertBlacklistAction", () => {
  function blacklistFormData(identifierType: string, identifier: string) {
    const formData = new FormData();
    formData.set("identifierType", identifierType);
    formData.set("identifier", identifier);
    formData.set("reason", "風險名單");
    return formData;
  }

  // F-030: the block and the learner portal revocation share one transaction.
  const studentPortalTokenDeleteMany = vi.fn();
  beforeEach(() => {
    studentPortalTokenDeleteMany.mockReset().mockResolvedValue({ count: 2 });
    mocks.studentPortalTokenLateDeleteMany.mockReset().mockResolvedValue({ count: 0 });
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      blacklist: { create: mocks.blacklistCreate },
      studentPortalAccessToken: { deleteMany: studentPortalTokenDeleteMany },
    }));
  });

  it("normalizes an email before storing it in the current vendor", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });

    await upsertBlacklistAction(blacklistFormData("email", " Blocked@Example.Test "));

    expect(mocks.blacklistCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        vendorId: "vendor-1",
        identifierType: "email",
        identifier: "blocked@example.test",
      }),
    });
    // Revocation is bound to the current vendor and the normalized email's customer key.
    expect(studentPortalTokenDeleteMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", customerKeyHash: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u) },
    });
    // Owner policy 2026-11-10: the same tenant-scoped revocation runs again after commit.
    expect(mocks.studentPortalTokenLateDeleteMany).toHaveBeenCalledExactlyOnceWith(studentPortalTokenDeleteMany.mock.calls[0]?.[0]);
    expect(mocks.studentPortalTokenLateDeleteMany.mock.invocationCallOrder[0]).toBeGreaterThan(studentPortalTokenDeleteMany.mock.invocationCallOrder[0]!);
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      after: { identifierType: "email", isActive: true, revokedStudentPortalTokenCount: 2 },
    }));
  });

  it("counts a link revoked only by the post-commit pass in the audit", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.studentPortalTokenLateDeleteMany.mockResolvedValue({ count: 1 });

    await upsertBlacklistAction(blacklistFormData("email", "raced@example.test"));

    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      after: { identifierType: "email", isActive: true, revokedStudentPortalTokenCount: 3 },
    }));
  });

  it("normalizes a keyword and keeps the raw keyword out of the audit snapshot", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.blacklistCreate.mockResolvedValue({ id: "blacklist-keyword-1" });

    await upsertBlacklistAction(blacklistFormData("keyword", "  ＦＯＯ\u200B  BAR  "));

    expect(mocks.blacklistCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        vendorId: "vendor-1",
        identifierType: "keyword",
        identifier: "foo bar",
      }),
    });
    expect(mocks.writeAuditLog).toHaveBeenCalledWith({
      vendorId: "vendor-1",
      action: "blacklist_created",
      targetType: "Blacklist",
      after: { identifierType: "keyword", isActive: true, revokedStudentPortalTokenCount: 0 },
    });
    expect(JSON.stringify(mocks.writeAuditLog.mock.calls[0])).not.toContain("foo bar");
    expect(studentPortalTokenDeleteMany).not.toHaveBeenCalled();
    expect(mocks.studentPortalTokenLateDeleteMany).not.toHaveBeenCalled();
  });

  it.each([
    ["unknown identifier type", "token", "value"],
    ["malformed email", "email", "not-an-email"],
    ["malformed phone", "phone", "phone-number"],
    ["keyword over 80 characters", "keyword", "a".repeat(81)],
  ])("rejects %s without persistence", async (_name, identifierType, identifier) => {
    await expect(upsertBlacklistAction(blacklistFormData(identifierType, identifier))).rejects.toThrow(
      "redirect:/blacklists?error=invalid_identifier",
    );
    expect(mocks.blacklistCreate).not.toHaveBeenCalled();
  });
});

describe("upsertAffiliateAction", () => {
  function affiliateFormData(rate: string) {
    const formData = new FormData();
    formData.set("name", "受控夥伴");
    formData.set("code", "partner");
    formData.set("commissionRateBps", rate);
    formData.set("isActive", "on");
    return formData;
  }

  it.each(["-1", "10001", "1.5", "not-a-number"])(
    "rejects the out-of-range commission rate %s before persistence",
    async (rate) => {
      mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });

      await expect(upsertAffiliateAction(affiliateFormData(rate))).rejects.toThrow(
        "redirect:/affiliates?error=invalid_commission_rate",
      );

      expect(mocks.affiliateCreate).not.toHaveBeenCalled();
      expect(mocks.affiliateUpdate).not.toHaveBeenCalled();
    },
  );

  it("persists the normalized upper-bound rate for the current vendor", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });

    await expect(upsertAffiliateAction(affiliateFormData("10000"))).rejects.toThrow(
      "redirect:/affiliates",
    );

    expect(mocks.affiliateCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        vendorId: "vendor-1",
        code: "PARTNER",
        commissionRateBps: 10_000,
      }),
    });
  });

  it.each([
    ["active", { isActive: true }, false, "redirect:/affiliates?deactivated=affiliate-1"],
    ["active", { isActive: true }, true, "redirect:/affiliates"],
    ["already inactive", { isActive: false }, false, "redirect:/affiliates"],
  ])("from %s: opens the deactivation dialog only for a save that switches the partner off", async (_state, before, isActive, expected) => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.affiliateFindFirst.mockResolvedValue(before);
    const formData = affiliateFormData("1000");
    formData.set("id", "affiliate-1");
    if (!isActive) formData.delete("isActive");

    await expect(upsertAffiliateAction(formData)).rejects.toThrow(new RegExp(`^${expected.replace("?", "\\?")}$`, "u"));

    expect(mocks.affiliateFindFirst).toHaveBeenCalledWith({ where: { id: "affiliate-1", vendorId: "vendor-1" }, select: { isActive: true } });
    expect(mocks.affiliateUpdate).toHaveBeenCalledWith({ where: { id: "affiliate-1", vendorId: "vendor-1" }, data: expect.objectContaining({ isActive }) });
  });
});

describe("saveBrandSettingsAction timezone validation", () => {
  function brandSettingsFormData(timezone: string) {
    const formData = new FormData();
    formData.set("name", "測試品牌");
    formData.set("slug", "test-brand");
    formData.set("primaryColor", "#2563eb");
    formData.set("ctaColor", "#f97316");
    formData.set("timezone", timezone);
    formData.set("supportEmail", "support@example.test");
    formData.set("senderName", "測試寄件人");
    formData.set("contactUrl", "https://example.test/contact?source=brand#support");
    formData.set("logoUrl", "https://submitted.example.test/logo.png");
    formData.set("logoUploadPhase", "idle");
    return formData;
  }

  function initialBrandSettingsState(): BrandSettingsActionState {
    return {
      status: "idle",
      message: "",
      values: {
        name: "目前品牌",
        slug: "current-brand",
        primaryColor: "#000000",
        ctaColor: "#ffffff",
        timezone: "Asia/Taipei",
        supportEmail: "current@example.test",
        senderName: "目前寄件人",
        contactUrl: "https://current.example.test/contact",
        logoUrl: "https://current.example.test/logo.png",
        logoAssetId: "current-logo-asset",
      },
    };
  }

  it("rejects an invalid IANA timezone before updating the vendor", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1", timezone: "Asia/Taipei" });

    await expect(saveBrandSettingsAction(brandSettingsFormData("Mars/Olympus_Mons"))).rejects.toThrow(
      "redirect:/settings/brand?error=invalid_timezone",
    );

    expect(mocks.vendorUpdate).not.toHaveBeenCalled();
  });

  it("persists a valid tenant timezone as submitted server-side brand configuration", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1", timezone: "Asia/Taipei" });

    await expect(saveBrandSettingsAction(brandSettingsFormData("America/New_York"))).resolves.toBeUndefined();

    expect(mocks.vendorUpdate).toHaveBeenCalledWith({
      where: { id: "vendor-1" },
      data: expect.objectContaining({ timezone: "America/New_York" }),
    });
  });

  it("returns every submitted public value for an invalid timezone without writing the vendor", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1", timezone: "Asia/Taipei" });
    const formData = brandSettingsFormData("Mars/Olympus_Mons");
    formData.set("name", "尚未儲存品牌");
    formData.set("slug", "unsaved-brand");
    formData.set("primaryColor", "#102030");
    formData.set("ctaColor", "#405060");
    formData.set("supportEmail", "unsaved@example.test");
    formData.set("senderName", "尚未儲存寄件人");
    formData.set("contactUrl", "https://unsaved.example.test/contact");
    formData.set("logoUrl", "https://unsaved.example.test/logo.png");
    formData.set("logoAssetId", "unsaved-logo-asset");

    const result = await saveBrandSettingsActionState(initialBrandSettingsState(), formData);

    expect(result).toEqual({
      status: "error",
      message: "時區格式無效，請輸入有效的 IANA 時區，例如 Asia/Taipei。",
      values: {
        name: "尚未儲存品牌",
        slug: "unsaved-brand",
        primaryColor: "#102030",
        ctaColor: "#405060",
        timezone: "Mars/Olympus_Mons",
        supportEmail: "unsaved@example.test",
        senderName: "尚未儲存寄件人",
        contactUrl: "https://unsaved.example.test/contact",
        logoUrl: "https://unsaved.example.test/logo.png",
        logoAssetId: "unsaved-logo-asset",
      },
    });
    expect(result.values).not.toHaveProperty("id");
    expect(mocks.vendorUpdate).not.toHaveBeenCalled();
  });

  it("rejects an oversized contact URL before updating and preserves every submitted value", async () => {
    const formData = brandSettingsFormData("Asia/Taipei");
    const oversizedContactUrl = "https://example.test/".padEnd(2049, "a");
    formData.set("name", "尚未儲存品牌");
    formData.set("slug", "unsaved-brand");
    formData.set("primaryColor", "#102030");
    formData.set("ctaColor", "#405060");
    formData.set("supportEmail", "unsaved@example.test");
    formData.set("senderName", "尚未儲存寄件人");
    formData.set("contactUrl", oversizedContactUrl);
    formData.set("logoUrl", "https://unsaved.example.test/logo.png");

    const result = await saveBrandSettingsActionState(initialBrandSettingsState(), formData);

    expect(result).toEqual({
      status: "error",
      message: "聯絡網址無效，請輸入不含帳密、非本機或內部 IP 的 HTTPS 絕對網址。",
      values: {
        name: "尚未儲存品牌",
        slug: "unsaved-brand",
        primaryColor: "#102030",
        ctaColor: "#405060",
        timezone: "Asia/Taipei",
        supportEmail: "unsaved@example.test",
        senderName: "尚未儲存寄件人",
        contactUrl: oversizedContactUrl,
        logoUrl: "https://unsaved.example.test/logo.png",
        logoAssetId: "",
      },
    });
    expect(oversizedContactUrl).toHaveLength(2049);
    expect(result.values.contactUrl).toBe(oversizedContactUrl);
    expect(mocks.vendorUpdate).not.toHaveBeenCalled();
  });

  it("updates and redirects only after the state action accepts the timezone", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1", timezone: "Asia/Taipei" });

    await expect(saveBrandSettingsActionState(initialBrandSettingsState(), brandSettingsFormData("America/New_York"))).rejects.toThrow(
      "redirect:/settings/brand",
    );

    expect(mocks.vendorUpdate).toHaveBeenCalledWith({
      where: { id: "vendor-1" },
      data: expect.objectContaining({ timezone: "America/New_York" }),
    });
  });

  it("prefers a tenant-owned ready Logo asset over a submitted URL", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1", timezone: "Asia/Taipei" });
    mocks.imageAssetFindFirst.mockResolvedValue({
      id: "logo-asset-1",
      publicUrl: "https://media.example.test/vendors/logo-asset-1.webp",
    });
    const formData = brandSettingsFormData("America/New_York");
    formData.set("logoAssetId", "logo-asset-1");
    formData.set("logoUploadPhase", "success");
    formData.set("logoUrl", "https://attacker.example.test/forged-logo.webp");

    await expect(saveBrandSettingsAction(formData)).resolves.toBeUndefined();

    expect(mocks.imageAssetFindFirst).toHaveBeenCalledWith({
      where: { id: "logo-asset-1", vendorId: "vendor-1", status: "ready" },
      select: { id: true, publicUrl: true },
    });
    expect(mocks.vendorUpdate).toHaveBeenCalledWith({
      where: { id: "vendor-1" },
      data: expect.objectContaining({
        logoUrl: "https://media.example.test/vendors/logo-asset-1.webp",
      }),
    });
  });

  it("uses the safe external URL only when no Logo asset is submitted", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1", timezone: "Asia/Taipei" });

    await expect(saveBrandSettingsAction(brandSettingsFormData("America/New_York"))).resolves.toBeUndefined();

    expect(mocks.imageAssetFindFirst).not.toHaveBeenCalled();
    expect(mocks.vendorUpdate).toHaveBeenCalledWith({
      where: { id: "vendor-1" },
      data: expect.objectContaining({ logoUrl: "https://submitted.example.test/logo.png" }),
    });
  });

  it.each(["", "idle", "success"])('accepts a Logo upload phase of "%s"', async (phase) => {
    const formData = brandSettingsFormData("America/New_York");
    formData.set("logoUploadPhase", phase);

    await expect(saveBrandSettingsActionState(initialBrandSettingsState(), formData)).rejects.toThrow(
      "redirect:/settings/brand",
    );

    expect(mocks.vendorUpdate).toHaveBeenCalled();
  });

  it.each(["ready", "provisioning", "uploading", "finalizing", "error"])(
    "returns a fixable state error and does not update for blocking Logo phase %s",
    async (phase) => {
      const formData = brandSettingsFormData("America/New_York");
      formData.set("logoUploadPhase", phase);

      const result = await saveBrandSettingsActionState(initialBrandSettingsState(), formData);

      expect(result).toEqual({
        status: "error",
        message: "品牌 Logo 上傳尚未完成，請完成上傳或移除未完成的檔案。",
        values: expect.objectContaining({
          name: "測試品牌",
          logoUrl: "https://submitted.example.test/logo.png",
          logoAssetId: "",
        }),
      });
      expect(mocks.vendorUpdate).not.toHaveBeenCalled();
    },
  );

  it("returns a safe state error for an invalid Logo asset without updating", async () => {
    mocks.imageAssetFindFirst.mockResolvedValue(null);
    const formData = brandSettingsFormData("America/New_York");
    formData.set("logoAssetId", "foreign-or-missing-asset");
    formData.set("logoUploadPhase", "success");

    const result = await saveBrandSettingsActionState(initialBrandSettingsState(), formData);

    expect(result).toEqual({
      status: "error",
      message: "品牌 Logo 圖片資產無效，請重新上傳。",
      values: expect.objectContaining({ logoAssetId: "foreign-or-missing-asset" }),
    });
    expect(mocks.vendorUpdate).not.toHaveBeenCalled();
  });

  it("rethrows Logo asset infrastructure errors from the state action", async () => {
    const infrastructureError = new Error("image asset database unavailable");
    mocks.imageAssetFindFirst.mockRejectedValue(infrastructureError);
    const formData = brandSettingsFormData("America/New_York");
    formData.set("logoAssetId", "logo-asset-1");
    formData.set("logoUploadPhase", "success");

    await expect(saveBrandSettingsActionState(initialBrandSettingsState(), formData)).rejects.toBe(infrastructureError);

    expect(mocks.vendorUpdate).not.toHaveBeenCalled();
  });

  it("rethrows Logo asset infrastructure errors from the direct action", async () => {
    const infrastructureError = new Error("image asset service unavailable");
    mocks.imageAssetFindFirst.mockRejectedValue(infrastructureError);
    const formData = brandSettingsFormData("America/New_York");
    formData.set("logoAssetId", "logo-asset-1");
    formData.set("logoUploadPhase", "success");

    await expect(saveBrandSettingsAction(formData)).rejects.toBe(infrastructureError);

    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(mocks.vendorUpdate).not.toHaveBeenCalled();
  });

  it("bounds every public state echo and fails closed before looking up an oversized asset", async () => {
    const formData = brandSettingsFormData("Asia/Taipei");
    formData.set("name", "n".repeat(161));
    formData.set("slug", "s".repeat(161));
    formData.set("primaryColor", "p".repeat(33));
    formData.set("ctaColor", "c".repeat(33));
    formData.set("supportEmail", "e".repeat(321));
    formData.set("senderName", "s");
    formData.set("contactUrl", "https://submitted.example.test/contact");
    formData.set("logoUrl", "u".repeat(2049));
    formData.set("logoAssetId", "a".repeat(129));
    formData.set("logoUploadPhase", "success");

    const result = await saveBrandSettingsActionState(initialBrandSettingsState(), formData);

    expect(result).toEqual({
      status: "error",
      message: "品牌 Logo 圖片資產無效，請重新上傳。",
      values: {
        name: "n".repeat(160),
        slug: "s".repeat(160),
        primaryColor: "p".repeat(32),
        ctaColor: "c".repeat(32),
        timezone: "Asia/Taipei",
        supportEmail: "e".repeat(320),
        senderName: "s",
        contactUrl: "https://submitted.example.test/contact",
        logoUrl: "u".repeat(2048),
        logoAssetId: "a".repeat(128),
      },
    });
    expect(mocks.imageAssetFindFirst).not.toHaveBeenCalled();
    expect(mocks.vendorUpdate).not.toHaveBeenCalled();
  });

  it("returns a safe state error for an invalid Logo URL instead of throwing", async () => {
    const formData = brandSettingsFormData("America/New_York");
    formData.set("logoUrl", "javascript:alert(1)");

    const result = await saveBrandSettingsActionState(initialBrandSettingsState(), formData);

    expect(result).toEqual({
      status: "error",
      message: "品牌 Logo 來源無效，請完成上傳、移除未完成的檔案，或改用有效的 HTTP/HTTPS 圖片網址。",
      values: expect.objectContaining({ logoUrl: "javascript:alert(1)", logoAssetId: "" }),
    });
    expect(mocks.vendorUpdate).not.toHaveBeenCalled();
  });

  it("rejects a Logo URL longer than 2048 characters before updating", async () => {
    const formData = brandSettingsFormData("America/New_York");
    formData.delete("logoAssetId");
    formData.set("logoUrl", `https://logo.example.test/${"a".repeat(2048)}`);

    const result = await saveBrandSettingsActionState(initialBrandSettingsState(), formData);

    expect(result).toEqual({
      status: "error",
      message: "品牌 Logo 來源無效，請完成上傳、移除未完成的檔案，或改用有效的 HTTP/HTTPS 圖片網址。",
      values: expect.objectContaining({ logoUrl: formData.get("logoUrl")?.toString().slice(0, 2048) }),
    });
    expect(mocks.imageAssetFindFirst).not.toHaveBeenCalled();
    expect(mocks.vendorUpdate).not.toHaveBeenCalled();
  });

  it("redirects a direct action with a safe error for an invalid Logo URL", async () => {
    const formData = brandSettingsFormData("America/New_York");
    formData.set("logoUrl", "data:text/html,<script>alert(1)</script>");

    await expect(saveBrandSettingsAction(formData)).rejects.toThrow("redirect:/settings/brand?error=invalid_logo");

    expect(mocks.vendorUpdate).not.toHaveBeenCalled();
  });

  it("clears both Logo sources when the submitted asset and URL are empty", async () => {
    const formData = brandSettingsFormData("America/New_York");
    formData.delete("logoAssetId");
    formData.set("logoUrl", "");
    formData.set("logoUploadPhase", "idle");

    await expect(saveBrandSettingsAction(formData)).resolves.toBeUndefined();

    expect(mocks.vendorUpdate).toHaveBeenCalledWith({
      where: { id: "vendor-1" },
      data: expect.objectContaining({ logoUrl: null }),
    });
    expect(mocks.vendorUpdate.mock.calls[0]?.[0]?.data).not.toHaveProperty("logoAssetId");
  });

  it("normalizes a sender name with trim and NFC, and persists contact URL components", async () => {
    const formData = brandSettingsFormData("America/New_York");
    formData.set("senderName", "  e\u0301quipe  ");
    formData.set("contactUrl", "https://example.test/contact?source=brand#support");

    await expect(saveBrandSettingsAction(formData)).resolves.toBeUndefined();

    expect(mocks.vendorUpdate).toHaveBeenCalledWith({
      where: { id: "vendor-1" },
      data: expect.objectContaining({ senderName: "équipe", contactUrl: "https://example.test/contact?source=brand#support" }),
    });
  });

  it.each([
    ["sender over 80 characters", "senderName", "s".repeat(81), "寄件人名稱無效"],
    ["sender control character", "senderName", "正常\u0007名稱", "寄件人名稱無效"],
    ["contact tab control character", "contactUrl", "https://example.test/contact\t?source=brand", "聯絡網址無效"],
    ["contact bell control character", "contactUrl", "https://example.test/contact\u0007", "聯絡網址無效"],
    ["contact non-HTTPS", "contactUrl", "http://example.test/contact", "聯絡網址無效"],
    ["contact credentials", "contactUrl", "https://user:password@example.test/contact", "聯絡網址無效"],
    ["contact localhost", "contactUrl", "https://shop.localhost/contact", "聯絡網址無效"],
    ["contact IPv4 private", "contactUrl", "https://192.168.1.10/contact", "聯絡網址無效"],
    ["contact IPv4 link-local", "contactUrl", "https://169.254.1.10/contact", "聯絡網址無效"],
    ["contact IPv6 loopback", "contactUrl", "https://[::1]/contact", "聯絡網址無效"],
    ["contact IPv6 unspecified", "contactUrl", "https://[::]/contact", "聯絡網址無效"],
    ["contact IPv6 unique-local", "contactUrl", "https://[fc00::7]/contact", "聯絡網址無效"],
    ["contact IPv6 link-local", "contactUrl", "https://[fe80::10]/contact", "聯絡網址無效"],
    ["contact IPv4-mapped private", "contactUrl", "https://[::ffff:10.0.0.1]/contact", "聯絡網址無效"],
  ] as const)("rejects %s and preserves the submitted value in action state", async (_label, field, value, message) => {
    const formData = brandSettingsFormData("America/New_York");
    formData.set(field, value);

    const result = await saveBrandSettingsActionState(initialBrandSettingsState(), formData);

    expect(result.status).toBe("error");
    expect(result.message).toContain(message);
    expect(result.values[field]).toBe(value);
    expect(mocks.vendorUpdate).not.toHaveBeenCalled();
  });

  it.each([["senderName", "   "], ["contactUrl", "   "]] as const)("stores empty %s as null", async (field, value) => {
    const formData = brandSettingsFormData("America/New_York");
    formData.set(field, value);

    await expect(saveBrandSettingsAction(formData)).resolves.toBeUndefined();

    expect(mocks.vendorUpdate).toHaveBeenCalledWith({
      where: { id: "vendor-1" },
      data: expect.objectContaining({ [field]: null }),
    });
  });

  it("writes only the brand settings allowlist and ignores overposted vendor fields", async () => {
    const formData = brandSettingsFormData("America/New_York");
    formData.set("id", "attacker-vendor");
    formData.set("passwordHash", "attacker-hash");
    formData.set("createdAt", "2099-01-01T00:00:00.000Z");
    formData.set("senderName", "合法寄件人");
    formData.set("contactUrl", "https://example.test/contact");

    await expect(saveBrandSettingsAction(formData)).resolves.toBeUndefined();

    const data = mocks.vendorUpdate.mock.calls[0]?.[0]?.data as Record<string, unknown>;
    expect(data).toEqual(expect.objectContaining({ senderName: "合法寄件人", contactUrl: "https://example.test/contact" }));
    expect(data).not.toHaveProperty("id");
    expect(data).not.toHaveProperty("passwordHash");
    expect(data).not.toHaveProperty("createdAt");
  });
});

describe("upsertLiveAction", () => {
  function allowCurrentVendorLiveReferences() {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1", timezone: "Asia/Taipei" });
    mocks.productFindMany.mockResolvedValue([{ id: "product-1" }]);
    mocks.videoFindFirst.mockResolvedValue({ id: "video-1", durationSec: 600 });
    mocks.registrationFormFindFirst.mockResolvedValue({
      id: "form-1",
      fields: [
        { key: "name", label: "姓名", type: "text", required: true },
        { key: "email", label: "Email", type: "email", required: true },
      ],
    });
    mocks.messageTemplateFindFirst.mockImplementation(async ({ where }: { where: { id?: string; trigger?: string } }) => (
      where.trigger === "live_reminder" || where.id === "reminder-template-1"
        ? {
            id: "reminder-template-1",
            vendorId: "vendor-1",
            channel: "email",
            trigger: "live_reminder",
            subject: "{{live_title}} 即將開始",
            body: "{{name}} {{unsubscribe_url}}",
            isActive: true,
            updatedAt: new Date("2026-08-09T00:00:00.000Z"),
          }
        : {
            id: "template-1",
            subject: "{{name}}，你已報名 {{live_title}}",
            body: "由 {{vendor_name}} 寄送。取消通知：{{unsubscribe_url}}",
          }
    ));
    mocks.interactionScriptFindFirst.mockResolvedValue({ id: "script-1" });
    mocks.affiliateFindFirst.mockResolvedValue({ id: "affiliate-1" });
    // 直播網址撞名檢查以 slug 查詢（全站唯一）；預設沒有人用，其餘查詢回傳目前這場直播。
    mocks.liveFindFirst.mockImplementation(async ({ where }: { where: { slug?: string } }) => (
      where.slug !== undefined
        ? null
        : {
            id: "live-1",
            slug: "tenant-live",
            title: "租戶限定直播",
            status: "draft",
            scheduledAt: new Date("2026-08-08T12:00:00.000Z"),
            liveReminderTemplateId: null,
            liveReminderOffsetMinutes: 60,
          }
    ));
    mocks.liveCreate.mockResolvedValue({ id: "live-1" });
  }

  it("binds a new live to a tenant project before consuming the draft", async () => {
    allowCurrentVendorLiveReferences();
    mocks.projectFindFirst.mockResolvedValue({ id: "project-1" });
    const data = liveFormData(); data.set("projectId", "project-1");
    await expect(upsertLiveAction(data)).rejects.toThrow("redirect:/lives/live-1/preview");
    expect(mocks.projectFindFirst).toHaveBeenCalledWith({ where: { id: "project-1", vendorId: "vendor-1", status: { not: "archived" } }, select: { id: true } });
    expect(mocks.liveCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ projectId: "project-1", vendorId: "vendor-1" }) });
    expect(mocks.projectFindFirst.mock.invocationCallOrder[0]).toBeLessThan(mocks.liveStudioDraftUpdateMany.mock.invocationCallOrder[0]);
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/(app)", "layout");
  });

  it("rejects unavailable project scope without consuming the draft or creating a live", async () => {
    allowCurrentVendorLiveReferences();
    const data = liveFormData(); data.set("projectId", "foreign-project");
    await expect(upsertLiveAction(data)).rejects.toThrow("error=invalid_reference");
    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
    expect(mocks.liveCreate).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("cannot move an existing live using forged project context", async () => {
    allowCurrentVendorLiveReferences();
    const data = liveFormData(); data.set("id", "live-1"); data.set("projectId", "project-1");
    await expect(upsertLiveAction(data)).rejects.toThrow("error=invalid_draft");
    expect(mocks.projectFindFirst).not.toHaveBeenCalled();
    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
    expect(mocks.liveUpdate).not.toHaveBeenCalled();
  });

  it("creates a live only after every relation is verified against the current vendor", async () => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("cloudflareLiveInputUid", "forged-live-input-uid");
    formData.set("affiliateMode", "disabled");
    formData.set("defaultAffiliateCode", "summer_partner");
    formData.set("maxConcurrentViewers", "1200");
    formData.set("stopWhenCreditsBelow", "450");

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/preview");

    expect(mocks.productFindMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", id: { in: ["product-1"] }, isActive: true, fulfillmentTypeConfirmed: true },
      select: { id: true },
    });
    for (const lookup of [
      mocks.videoFindFirst,
      mocks.registrationFormFindFirst,
      mocks.messageTemplateFindFirst,
      mocks.interactionScriptFindFirst,
    ]) {
      expect(lookup).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ vendorId: "vendor-1" }),
      }));
    }
    expect(mocks.interactionScriptFindFirst).toHaveBeenCalledWith({
      where: { id: "script-1", vendorId: "vendor-1", status: "published" },
      select: { id: true },
    });
    expect(mocks.messageTemplateFindFirst).toHaveBeenCalledWith({
      where: {
        id: "template-1",
        vendorId: "vendor-1",
        channel: "email",
        trigger: "registration_confirmed",
        isActive: true,
      },
      select: { id: true, subject: true, body: true },
    });
    expect(mocks.liveCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        vendorId: "vendor-1",
        status: "draft",
        videoId: "video-1",
        formId: "form-1",
        messageTemplateId: "template-1",
        interactionScriptId: "script-1",
        replayEnabled: true,
        replayAvailableUntil: null,
        // vendorId comes from the parent live via the composite (vendorId, liveId)
        // relation; Prisma rejects it inside the nested create (see live-create-products.db.test.ts).
        products: { create: [{ productId: "product-1", sortOrder: 1, isPinned: true }] },
      }),
    });
    expect(mocks.liveCreate.mock.calls[0]?.[0]?.data).not.toHaveProperty("cloudflareLiveInputUid");
    expect(mocks.liveCreate.mock.calls[0]?.[0]?.data.quotaPolicy).toEqual({
      version: 2,
      affiliateMode: "disabled",
      defaultAffiliateCode: "SUMMER_PARTNER",
      maxConcurrentViewers: 1200,
      stopWhenCreditsBelow: 450,
      quotaPayerScope: "VENDOR",
      usageAttributionMode: "PROMOTER",
      splitOwnerBps: 3000,
      splitPromoterBps: 7000,
      customAllocations: [],
      memberQuotas: [],
      pageQuotas: [],
    });
    expect(mocks.liveStudioDraftUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "draft-1",
        vendorId: "vendor-1",
        liveId: null,
        revision: 3,
        payload: { equals: expect.objectContaining({
          title: "租戶限定直播",
          affiliateMode: "disabled",
          // The publish claim compares the v3 payload saved from the final (發布) step.
          flowVersion: 3,
          activeStep: 3,
        }) },
        consumedAt: null,
        expiresAt: { gt: expect.any(Date) },
      },
      data: { consumedAt: expect.any(Date) },
    });
  });

  it("converts the tenant wall time to UTC and ignores a forged form timezone", async () => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("timezone", "America/New_York");

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/preview");

    expect(mocks.liveCreate.mock.calls[0]?.[0]?.data).toEqual(expect.objectContaining({
      scheduledAt: new Date("2026-08-08T12:00:00.000Z"),
    }));
  });

  it("creates a VOD replay deadline from the merchant wall time after natural completion", async () => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("replayAvailableUntil", "2026-08-08T21:00");

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/preview");

    expect(mocks.liveCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        scheduledAt: new Date("2026-08-08T12:00:00.000Z"),
        replayAvailableUntil: new Date("2026-08-08T13:00:00.000Z"),
      }),
    });
  });

  it("round-trips an edited replay deadline in America/New_York without timezone drift", async () => {
    allowCurrentVendorLiveReferences();
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1", timezone: "America/New_York" });
    const formData = liveFormData();
    formData.set("id", "live-1");
    formData.set("scheduledAt", "2026-08-08T20:00");
    formData.set("replayAvailableUntil", "2026-08-08T21:00");

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/edit");

    expect(mocks.liveUpdate).toHaveBeenCalledWith({
      where: { id: "live-1", vendorId: "vendor-1" },
      data: expect.objectContaining({
        scheduledAt: new Date("2026-08-09T00:00:00.000Z"),
        replayAvailableUntil: new Date("2026-08-09T01:00:00.000Z"),
      }),
    });
  });

  it.each([
    ["an empty deadline", "", true],
    ["disabled replay", "2026-08-08T21:00", false],
  ])("clears the stored replay deadline for %s", async (_label, deadline, replayEnabled) => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("id", "live-1");
    formData.set("replayAvailableUntil", deadline);
    if (!replayEnabled) formData.delete("replayEnabled");

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/edit");

    expect(mocks.liveUpdate).toHaveBeenCalledWith({
      where: { id: "live-1", vendorId: "vendor-1" },
      data: expect.objectContaining({ replayEnabled, replayAvailableUntil: null }),
    });
  });

  it.each([
    ["invalid local date", "Asia/Taipei", "2026-08-08T20:00", "not-a-date"],
    ["DST gap", "America/New_York", "2026-03-08T00:30", "2026-03-08T02:30"],
    ["DST overlap", "America/New_York", "2026-11-01T00:30", "2026-11-01T01:30"],
  ])("rejects a replay deadline in an %s", async (_label, timezone, scheduledAt, deadline) => {
    allowCurrentVendorLiveReferences();
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1", timezone });
    const formData = liveFormData();
    formData.set("scheduledAt", scheduledAt);
    formData.set("replayAvailableUntil", deadline);

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/new?error=invalid_draft&draft=draft-1",
    );

    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
    expect(mocks.liveCreate).not.toHaveBeenCalled();
    expect(mocks.liveUpdate).not.toHaveBeenCalled();
  });

  it("rejects a VOD replay deadline at or before natural completion", async () => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("replayAvailableUntil", "2026-08-08T20:10");

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/new?error=invalid_draft&draft=draft-1&field=replayAvailableUntil",
    );

    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("points a VOD replay deadline at the field when the video has no known duration", async () => {
    allowCurrentVendorLiveReferences();
    mocks.videoFindFirst.mockResolvedValue({ id: "video-1", durationSec: null });
    const formData = liveFormData();
    formData.set("replayAvailableUntil", "2026-08-09T21:00");

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/new?error=invalid_draft&draft=draft-1&field=replayAvailableUntil",
    );

    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("requires a Live Input replay deadline to be later than its scheduled time", async () => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("streamMode", "live");
    formData.set("replayAvailableUntil", "2026-08-08T20:00");

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/new?error=invalid_draft&draft=draft-1&field=replayAvailableUntil",
    );

    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("rejects an invalid tenant timezone before reading or consuming the live draft", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1", timezone: "Mars/Olympus_Mons" });

    await expect(upsertLiveAction(liveFormData())).rejects.toThrow(
      "redirect:/lives/new?error=invalid_draft&draft=draft-1",
    );

    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
    expect(mocks.liveCreate).not.toHaveBeenCalled();
    expect(mocks.liveUpdate).not.toHaveBeenCalled();
    expect(mocks.queueLiveReminderReconciliation).not.toHaveBeenCalled();
  });

  it("rejects a DST gap before creating or updating a live", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1", timezone: "America/New_York" });
    const formData = liveFormData();
    formData.set("scheduledAt", "2026-03-08T02:30");

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/new?error=invalid_draft&draft=draft-1",
    );

    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
    expect(mocks.liveCreate).not.toHaveBeenCalled();
    expect(mocks.liveUpdate).not.toHaveBeenCalled();
  });

  it("rolls back creation when another tab already advanced the draft revision", async () => {
    allowCurrentVendorLiveReferences();
    mocks.liveStudioDraftUpdateMany.mockResolvedValue({ count: 0 });

    await expect(upsertLiveAction(liveFormData())).rejects.toThrow(
      "redirect:/lives/new?error=draft_conflict&draft=draft-1",
    );

    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("rolls the whole creation back to an invalid reference when the video entered permanent deletion before the binding lock (A8-09)", async () => {
    allowCurrentVendorLiveReferences();
    mocks.liveStudioDraftUpdateMany.mockResolvedValue({ count: 1 });
    mocks.videoLock.unavailable = true;

    // Not draft_conflict: the draft is consumed inside the same transaction, which must roll back
    // (the thrown error is what rolls it back; a plain `return null` would commit the claimed draft).
    await expect(upsertLiveAction(liveFormData())).rejects.toThrow("redirect:/lives/new?error=invalid_reference&draft=draft-1");

    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("rolls an edit back to an invalid reference when the video entered permanent deletion before the binding lock (A8-09)", async () => {
    allowCurrentVendorLiveReferences();
    mocks.liveStudioDraftUpdateMany.mockResolvedValue({ count: 1 });
    mocks.videoLock.unavailable = true;
    const formData = liveFormData();
    formData.set("id", "live-1");

    await expect(upsertLiveAction(formData)).rejects.toThrow("error=invalid_reference");

    expect(mocks.liveUpdate).not.toHaveBeenCalled();
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("returns a field-level slug_taken error before touching the draft when the address is already used", async () => {
    allowCurrentVendorLiveReferences();
    mocks.liveFindFirst.mockImplementation(async ({ where }: { where: { slug?: string } }) => (where.slug !== undefined ? { id: "someone-elses-live" } : null));

    await expect(upsertLiveAction(liveFormData())).rejects.toThrow("redirect:/lives/new?error=slug_taken&draft=draft-1");

    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("reports a draft conflict instead of slug_taken when the draft was already consumed", async () => {
    allowCurrentVendorLiveReferences();
    mocks.liveFindFirst.mockImplementation(async ({ where }: { where: { slug?: string } }) => (where.slug !== undefined ? { id: "existing-live" } : null));
    mocks.liveStudioDraftFindFirst.mockResolvedValue(null);

    await expect(upsertLiveAction(liveFormData())).rejects.toThrow("redirect:/lives/new?error=draft_conflict&draft=draft-1");
  });

  it("excludes the live being edited when checking the address", async () => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData(); formData.set("id", "live-1");
    await expect(upsertLiveAction(formData)).rejects.toThrow();
    const slugLookup = mocks.liveFindFirst.mock.calls.map(([args]) => args as { where: { slug?: string; id?: unknown } }).find((args) => args.where.slug !== undefined);
    expect(slugLookup?.where).toEqual({ slug: expect.any(String), id: { not: "live-1" } });
  });

  it("never uses an unverified live id to exclude a slug: a foreign id is rejected as an invalid reference", async () => {
    allowCurrentVendorLiveReferences();
    mocks.liveFindFirst.mockImplementation(async ({ where }: { where: { slug?: string } }) => (where.slug !== undefined ? null : null));
    const formData = liveFormData(); formData.set("id", "foreign-live");

    await expect(upsertLiveAction(formData)).rejects.toThrow("error=invalid_reference");

    const slugLookups = mocks.liveFindFirst.mock.calls.map(([args]) => args as { where: { slug?: string; id?: unknown } }).filter((args) => args.where.slug !== undefined);
    expect(slugLookups.every((args) => args.where.id === undefined)).toBe(true);
  });

  it("turns a concurrent unique-constraint race on the address into slug_taken instead of a 500", async () => {
    allowCurrentVendorLiveReferences();
    let slugLookups = 0;
    mocks.liveFindFirst.mockImplementation(async ({ where }: { where: { slug?: string } }) => {
      if (where.slug === undefined) return null;
      slugLookups += 1;
      return slugLookups === 1 ? null : { id: "winner" };
    });
    mocks.liveCreate.mockRejectedValue(Object.assign(new Error("Unique constraint failed"), { code: "P2002", meta: { target: ["slug"] } }));

    await expect(upsertLiveAction(liveFormData())).rejects.toThrow("redirect:/lives/new?error=slug_taken&draft=draft-1");
  });

  it("does not mask other unique-constraint failures as a taken address", async () => {
    allowCurrentVendorLiveReferences();
    mocks.liveCreate.mockRejectedValue(Object.assign(new Error("Unique constraint failed"), { code: "P2002", meta: { target: ["other"] } }));

    await expect(upsertLiveAction(liveFormData())).rejects.toThrow("Unique constraint failed");
  });

  it("allows a new live to schedule only through the explicit scheduled submitter", async () => {
    allowCurrentVendorLiveReferences();
    mocks.messageTemplateFindMany.mockResolvedValue([{
      id: "reminder-template-1",
      vendorId: "vendor-1",
      channel: "email",
      trigger: "live_reminder",
      subject: "{{live_title}} 即將開始",
      body: "{{name}} {{unsubscribe_url}}",
      isActive: true,
      updatedAt: new Date("2026-08-09T00:00:00.000Z"),
    }]);
    const formData = liveFormData();
    formData.set("status", "scheduled");
    formData.set("notificationRules", JSON.stringify([
      { id: "", trigger: "before_live", messageTemplateId: "reminder-template-1", offsetMinutes: 10, sortOrder: 0, isActive: true },
    ]));

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/preview");

    expect(mocks.liveCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        status: "scheduled",
        formId: "form-1",
        messageTemplateId: "template-1",
        liveReminderTemplateId: "reminder-template-1",
        liveReminderOffsetMinutes: 10,
      }),
    });
  });

  it("binds a new live to the first active before-live rule in normalized order", async () => {
    allowCurrentVendorLiveReferences();
    mocks.messageTemplateFindMany.mockResolvedValue([
      {
        id: "first-rule-template",
        vendorId: "vendor-1",
        channel: "email",
        trigger: "live_reminder",
        subject: "第一則",
        body: "{{name}} {{unsubscribe_url}}",
        isActive: true,
        updatedAt: new Date("2026-08-09T00:00:00.000Z"),
      },
      {
        id: "second-rule-template",
        vendorId: "vendor-1",
        channel: "email",
        trigger: "live_reminder",
        subject: "第二則",
        body: "{{name}} {{unsubscribe_url}}",
        isActive: true,
        updatedAt: new Date("2026-08-09T00:00:00.000Z"),
      },
    ]);
    const formData = liveFormData();
    formData.set("notificationRules", JSON.stringify([
      { id: "", trigger: "before_live", messageTemplateId: "first-rule-template", offsetMinutes: 1440, sortOrder: 7, isActive: true },
      { id: "", trigger: "before_live", messageTemplateId: "second-rule-template", offsetMinutes: 10, sortOrder: 1, isActive: true },
    ]));

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/preview");

    expect(mocks.liveCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        liveReminderTemplateId: "first-rule-template",
        liveReminderOffsetMinutes: 1440,
      }),
    });
  });

  it("skips an inactive lower-order before-live rule when binding a new live", async () => {
    allowCurrentVendorLiveReferences();
    mocks.messageTemplateFindMany.mockResolvedValue([
      {
        id: "inactive-rule-template",
        vendorId: "vendor-1",
        channel: "email",
        trigger: "live_reminder",
        subject: "已停用規則",
        body: "{{name}} {{unsubscribe_url}}",
        isActive: true,
        updatedAt: new Date("2026-08-09T00:00:00.000Z"),
      },
      {
        id: "active-rule-template",
        vendorId: "vendor-1",
        channel: "email",
        trigger: "live_reminder",
        subject: "有效規則",
        body: "{{name}} {{unsubscribe_url}}",
        isActive: true,
        updatedAt: new Date("2026-08-09T00:00:00.000Z"),
      },
    ]);
    const formData = liveFormData();
    formData.set("notificationRules", JSON.stringify([
      { id: "", trigger: "before_live", messageTemplateId: "inactive-rule-template", offsetMinutes: 10, sortOrder: 0, isActive: false },
      { id: "", trigger: "before_live", messageTemplateId: "active-rule-template", offsetMinutes: 60, sortOrder: 1, isActive: true },
    ]));

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/preview");

    expect(mocks.liveCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        liveReminderTemplateId: "active-rule-template",
        liveReminderOffsetMinutes: 60,
      }),
    });
  });

  it("keeps an incomplete content setup as a private draft", async () => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    for (const field of ["productIds", "videoId", "formId", "messageTemplateId", "interactionScriptId"]) {
      formData.delete(field);
    }

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/preview");

    expect(mocks.liveCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        status: "draft",
        videoId: null,
        formId: null,
        messageTemplateId: null,
        interactionScriptId: null,
        products: { create: [] },
      }),
    });
  });

  it("blocks a sales live from publishing when its conversion path is incomplete", async () => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("id", "live-1");
    formData.set("status", "scheduled");
    formData.delete("formId");

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/live-1/edit?error=publish_not_ready",
    );

    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
    expect(mocks.liveUpdate).not.toHaveBeenCalled();
  });

  it("blocks a sales live from publishing with malformed registration fields", async () => {
    allowCurrentVendorLiveReferences();
    mocks.registrationFormFindFirst.mockResolvedValue({ id: "form-1", fields: [] });
    const formData = liveFormData();
    formData.set("id", "live-1");
    formData.set("status", "scheduled");

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/live-1/edit?error=publish_not_ready",
    );

    expect(mocks.liveUpdate).not.toHaveBeenCalled();
  });

  it("allows a content live to publish with ready media and no sales conversion resources", async () => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("id", "live-1");
    formData.set("status", "scheduled");
    for (const field of ["productIds", "interactionScriptId"]) {
      formData.delete(field);
    }

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/edit");

    expect(mocks.liveUpdate).toHaveBeenCalledWith({
      where: { id: "live-1", vendorId: "vendor-1" },
      data: expect.objectContaining({
        status: "scheduled",
        videoId: "video-1",
        formId: "form-1",
        messageTemplateId: "template-1",
        liveReminderTemplateId: null,
        interactionScriptId: null,
      }),
    });
  });

  it("schedules a complete content setup and consumes its draft atomically", async () => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("studioPreset", "CONTENT");
    formData.set("status", "scheduled");
    formData.delete("productIds");
    formData.delete("interactionScriptId");

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/preview");

    expect(mocks.liveCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        status: "scheduled",
        formId: "form-1",
        messageTemplateId: "template-1",
        liveReminderTemplateId: null,
        products: { create: [] },
      }),
    });
    expect(mocks.liveStudioDraftUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ liveId: null, consumedAt: null }),
      data: { consumedAt: expect.any(Date) },
    }));
  });

  it("allows a content schedule with no optional notification rules", async () => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("studioPreset", "CONTENT");
    formData.set("status", "scheduled");
    formData.delete("productIds");
    formData.delete("interactionScriptId");
    formData.delete("liveReminderTemplateId");

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/preview");
    expect(mocks.liveCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ status: "scheduled", liveReminderTemplateId: null }),
    });
    expect(mocks.liveNotificationRuleCreate).not.toHaveBeenCalled();
  });

  it("reparses notification rules atomically without clearing or cancelling the legacy reminder", async () => {
    allowCurrentVendorLiveReferences();
    mocks.liveFindFirst.mockResolvedValue({
      id: "live-1",
      slug: "tenant-live",
      title: "租戶限定直播",
      status: "scheduled",
      scheduledAt: new Date("2026-08-08T12:00:00.000Z"),
      liveReminderTemplateId: "reminder-template-1",
      liveReminderOffsetMinutes: 60,
    });
    mocks.messageTemplateFindMany.mockResolvedValue([
      { id: "reminder-rule-template", vendorId: "vendor-1", channel: "email", trigger: "live_reminder", isActive: true },
      { id: "followup-rule-template", vendorId: "vendor-1", channel: "email", trigger: "post_live_followup", isActive: true },
    ]);
    const formData = liveFormData();
    formData.set("id", "live-1");
    formData.set("status", "scheduled");
    formData.set("notificationRules", JSON.stringify([
      { id: "", trigger: "before_live", messageTemplateId: "reminder-rule-template", offsetMinutes: 60, sortOrder: 7, isActive: true },
      { id: "", trigger: "post_live_followup", messageTemplateId: "followup-rule-template", offsetMinutes: 15, sortOrder: 7, isActive: true },
    ]));

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/edit");

    expect(mocks.liveUpdate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ liveReminderTemplateId: "reminder-template-1" }),
    }));
    expect(mocks.liveNotificationRuleCreate).toHaveBeenCalledTimes(2);
    expect(mocks.liveNotificationRuleCreate).toHaveBeenNthCalledWith(1, { data: expect.objectContaining({ trigger: "before_live", sortOrder: 0 }), select: { id: true } });
    expect(mocks.liveNotificationRuleCreate).toHaveBeenNthCalledWith(2, { data: expect.objectContaining({ trigger: "post_live_followup", sortOrder: 0 }), select: { id: true } });
    expect(mocks.queueLiveReminderReconciliation).not.toHaveBeenCalled();
    expect(mocks.materializeLiveNotificationRules).toHaveBeenCalledWith({
      vendorId: "vendor-1",
      liveId: "live-1",
      ruleIds: ["notification-rule-1"],
    });
  });

  it.each([
    ["duplicate offsets", [
      { id: "", trigger: "before_live", messageTemplateId: "reminder-rule-template", offsetMinutes: 60, sortOrder: 0, isActive: true },
      { id: "", trigger: "before_live", messageTemplateId: "reminder-rule-template", offsetMinutes: 60, sortOrder: 1, isActive: true },
    ]],
    ["more than three before-live rules", [10, 20, 30, 40].map((offsetMinutes) => ({
      id: "", trigger: "before_live", messageTemplateId: "reminder-rule-template", offsetMinutes, sortOrder: 0, isActive: true,
    }))],
  ])("rejects %s before database reconciliation", async (_label, rules) => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("notificationRules", JSON.stringify(rules));

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/new?error=invalid_draft&draft=draft-1");
    expect(mocks.messageTemplateFindMany).not.toHaveBeenCalled();
    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["another tenant", { id: "foreign-rule-template", vendorId: "vendor-2", channel: "email", trigger: "live_reminder", isActive: true }, { trigger: "before_live", offsetMinutes: 60 }],
    ["wrong trigger", { id: "wrong-trigger-template", vendorId: "vendor-1", channel: "email", trigger: "post_live_followup", isActive: true }, { trigger: "before_live", offsetMinutes: 60 }],
    ["non-email template", { id: "non-email-template", vendorId: "vendor-1", channel: "sms", trigger: "live_reminder", isActive: true }, { trigger: "before_live", offsetMinutes: 60 }],
    ["inactive template", { id: "inactive-template", vendorId: "vendor-1", channel: "email", trigger: "live_reminder", isActive: false }, { trigger: "before_live", offsetMinutes: 60 }],
  ])("fails closed for a notification template from %s", async (_reason, template, rule) => {
    allowCurrentVendorLiveReferences();
    mocks.messageTemplateFindMany.mockResolvedValue([template]);
    const formData = liveFormData();
    formData.set("notificationRules", JSON.stringify([
      { id: "", ...rule, messageTemplateId: template.id, sortOrder: 0, isActive: true },
    ]));

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/new?error=invalid_reference&draft=draft-1");
    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
    expect(mocks.liveNotificationRuleCreate).not.toHaveBeenCalled();
  });

  it("keeps an explicit commerce setup blocked when its product is absent", async () => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("studioPreset", "COMMERCE");
    formData.set("status", "scheduled");
    formData.delete("productIds");
    formData.delete("interactionScriptId");

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/new?error=publish_not_ready&draft=draft-1",
    );
    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("publishes a sales live with products even when no interaction script is bound", async () => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("studioPreset", "CONTENT");
    formData.set("status", "scheduled");
    formData.delete("interactionScriptId");

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/preview");
    expect(mocks.liveCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ status: "scheduled", interactionScriptId: null }) });
  });

  it("blocks a content live from publishing without playable media", async () => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("id", "live-1");
    formData.set("status", "scheduled");
    for (const field of ["productIds", "videoId", "interactionScriptId"]) {
      formData.delete(field);
    }

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/live-1/edit?error=publish_not_ready",
    );

    expect(mocks.liveUpdate).not.toHaveBeenCalled();
  });

  it.each(["live", "ended"])("rejects a new live status %s before creating a live", async (status) => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("status", status);

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      `redirect:/lives/new?error=invalid_status&draft=draft-1`,
    );
    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("allows a scheduled live to be taken down as a draft even when readiness is incomplete", async () => {
    allowCurrentVendorLiveReferences();
    mocks.liveFindFirst.mockResolvedValue({
      id: "live-1",
      title: "租戶限定直播",
      status: "scheduled",
      scheduledAt: new Date("2026-08-08T12:00:00.000Z"),
      liveReminderTemplateId: null,
      liveReminderOffsetMinutes: 60,
    });
    const formData = liveFormData();
    formData.set("id", "live-1");
    formData.set("status", "draft");
    for (const field of ["productIds", "videoId", "formId", "messageTemplateId", "interactionScriptId"]) {
      formData.delete(field);
    }

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/edit");

    expect(mocks.liveUpdate).toHaveBeenCalledWith({
      where: { id: "live-1", vendorId: "vendor-1" },
      data: expect.objectContaining({ status: "draft" }),
    });
  });

  it("updates an existing live only after atomically advancing its edit-draft revision", async () => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("id", "live-1");
    formData.set("status", "scheduled");

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/edit");

    expect(mocks.liveStudioDraftUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "draft-1",
        vendorId: "vendor-1",
        liveId: "live-1",
        revision: 3,
        payload: { equals: expect.objectContaining({
          title: "租戶限定直播",
          // The publish claim compares the v3 payload saved from the final (發布) step.
          flowVersion: 3,
          activeStep: 3,
        }) },
        consumedAt: null,
        expiresAt: { gt: expect.any(Date) },
      },
      data: { revision: { increment: 1 } },
    });
    expect(mocks.liveUpdate).toHaveBeenCalledWith({
      where: { id: "live-1", vendorId: "vendor-1" },
      data: expect.objectContaining({ status: "scheduled", replayEnabled: true }),
    });
    expect(mocks.liveProductDeleteMany).toHaveBeenCalledWith({ where: { vendorId: "vendor-1", liveId: "live-1" } });
    expect(mocks.liveProductCreate).toHaveBeenCalledWith({
      data: { vendorId: "vendor-1", liveId: "live-1", productId: "product-1", sortOrder: 1, isPinned: true },
    });
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("ignores forged legacy binding and offset edits and preserves the authoritative DB values", async () => {
    allowCurrentVendorLiveReferences();
    mocks.liveFindFirst.mockResolvedValue({
      id: "live-1",
      slug: "tenant-live",
      title: "租戶限定直播",
      status: "scheduled",
      scheduledAt: new Date("2026-08-08T12:00:00.000Z"),
      liveReminderTemplateId: "reminder-template-1",
      liveReminderOffsetMinutes: 60,
    });
    const formData = liveFormData();
    formData.set("id", "live-1");
    formData.set("status", "scheduled");
    formData.set("liveReminderTemplateId", "attacker-template");
    formData.set("liveReminderOffsetMinutes", "30");

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/edit");
    expect(mocks.liveUpdate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ liveReminderTemplateId: "reminder-template-1", liveReminderOffsetMinutes: 60 }),
    }));
    expect(mocks.createLiveReminderReconciliationSnapshot).not.toHaveBeenCalled();
    expect(mocks.queueLiveReminderReconciliation).not.toHaveBeenCalled();
  });

  it("rolls the edit back to draft conflict when cutover clears the expected binding before commit", async () => {
    allowCurrentVendorLiveReferences();
    mocks.liveFindFirst.mockResolvedValue({
      id: "live-1",
      title: "租戶限定直播",
      status: "scheduled",
      scheduledAt: new Date("2026-08-08T12:00:00.000Z"),
      liveReminderTemplateId: "reminder-template-1",
      liveReminderOffsetMinutes: 60,
    });
    mocks.liveUpdateMany.mockResolvedValueOnce({ count: 0 });
    const formData = liveFormData();
    formData.set("id", "live-1");
    formData.set("status", "scheduled");

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/edit?error=draft_conflict");
    expect(mocks.liveUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        liveReminderTemplateId: "reminder-template-1",
        liveReminderOffsetMinutes: 60,
      }),
    }));
    expect(mocks.liveUpdate).not.toHaveBeenCalled();
    expect(mocks.liveNotificationRuleCreate).not.toHaveBeenCalled();
  });

  it("queues reminder reconciliation when the live title changes", async () => {
    allowCurrentVendorLiveReferences();
    mocks.liveFindFirst.mockResolvedValue({
      id: "live-1",
      title: "舊直播標題",
      status: "scheduled",
      scheduledAt: new Date("2026-08-08T12:00:00.000Z"),
      liveReminderTemplateId: "reminder-template-1",
      liveReminderOffsetMinutes: 60,
    });
    const formData = liveFormData();
    formData.set("id", "live-1");
    formData.set("status", "scheduled");
    formData.set("liveReminderTemplateId", "reminder-template-1");

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/live-1/edit?notice=reminders_reconciling",
    );
    expect(mocks.createLiveReminderReconciliationSnapshot).toHaveBeenCalledWith(expect.objectContaining({
      liveId: "live-1",
      liveTitle: "租戶限定直播",
    }));
  });

  it.each([
    ["an active evergreen live", { isEvergreen: true, evergreenScheduleMode: "just_in_time" }, true],
    ["an evergreen live whose schedule is unusable", { isEvergreen: true, evergreenScheduleMode: "recurring_daily", evergreenDailyTimes: [] }, false],
  ])("re-queues reminder reconciliation with the post-write evergreen state for %s", async (_label, evergreen, active) => {
    allowCurrentVendorLiveReferences();
    // Nothing reminder-related changes except the evergreen state.
    mocks.liveFindFirst.mockResolvedValue({
      id: "live-1",
      slug: "tenant-live",
      title: "租戶限定直播",
      status: "scheduled",
      streamMode: "vod",
      scheduledAt: new Date("2026-08-08T12:00:00.000Z"),
      liveReminderTemplateId: "reminder-template-1",
      liveReminderOffsetMinutes: 60,
      evergreenIntervalMinutes: 15,
      evergreenDailyTimes: [],
      evergreenSessionStartAt: null,
      ...evergreen,
    });
    const formData = liveFormData();
    formData.set("id", "live-1");
    formData.set("status", "scheduled");

    await expect(upsertLiveAction(formData)).rejects.toThrow(/redirect:\/lives\/live-1\/edit/u);
    expect(mocks.createLiveReminderReconciliationSnapshot).toHaveBeenCalledWith(expect.objectContaining({
      liveId: "live-1",
      evergreenActive: active,
    }));
    expect(mocks.liveFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ isEvergreen: true, evergreenScheduleMode: true, streamMode: true }),
    }));
  });

  it("cancels old reminder work when a live ends", async () => {
    allowCurrentVendorLiveReferences();
    mocks.liveFindFirst.mockResolvedValue({
      id: "live-1",
      title: "租戶限定直播",
      status: "live",
      scheduledAt: new Date("2026-08-08T12:00:00.000Z"),
      liveReminderTemplateId: "reminder-template-1",
      liveReminderOffsetMinutes: 60,
    });
    const formData = liveFormData();
    formData.set("id", "live-1");
    formData.set("status", "ended");
    formData.set("liveReminderTemplateId", "reminder-template-1");

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/live-1/edit?notice=reminders_cancelled",
    );
    expect(mocks.queueLiveReminderReconciliation).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ isDeliverable: false, liveStatus: "ended" }),
      expect.any(Date),
    );
    expect(mocks.liveUpdate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "ended", endedAt: expect.any(Date) }),
    }));
    expect(mocks.emailDeliveryUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ trigger: { in: ["before_live", "during_live"] } }),
      data: expect.objectContaining({ status: "superseded", lastErrorCode: "lifecycle_superseded" }),
    }));
  });

  it("eagerly dispatches the tenant-scoped LINE live-start event after the lifecycle commit", async () => {
    allowCurrentVendorLiveReferences();
    mocks.liveFindFirst.mockResolvedValue({
      id: "live-1",
      slug: "tenant-live",
      title: "租戶限定直播",
      status: "scheduled",
      scheduledAt: new Date("2026-08-08T12:00:00.000Z"),
      startedAt: null,
      endedAt: null,
      liveReminderTemplateId: "reminder-template-1",
      liveReminderOffsetMinutes: 60,
    });
    const formData = liveFormData();
    formData.set("id", "live-1");
    formData.set("status", "live");
    formData.set("liveReminderTemplateId", "reminder-template-1");

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/edit");

    const lifecycleUpdate = mocks.liveUpdate.mock.calls.at(-1)?.[0];
    expect(lifecycleUpdate.data).toEqual(expect.objectContaining({ status: "live", startedAt: expect.any(Date) }));
    expect(mocks.recordLearnerLiveStartedSources).toHaveBeenCalledWith(expect.anything(), { vendorId: "vendor-1", liveId: "live-1", startedAt: lifecycleUpdate.data.startedAt });
    expect(mocks.dispatchLiveStartedLineNotificationsSafely).toHaveBeenCalledWith(
      expect.anything(),
      "vendor-1",
      expect.objectContaining({ id: "live-1", liveStartedAt: lifecycleUpdate.data.startedAt }),
    );
  });

  it.each(["ended", "draft"])("starts a new notification session when %s returns to scheduled", async (status) => {
    allowCurrentVendorLiveReferences();
    mocks.liveFindFirst.mockResolvedValue({
      id: "live-1",
      title: "租戶限定直播",
      status,
      scheduledAt: new Date("2026-08-08T12:00:00.000Z"),
      startedAt: new Date("2026-08-08T12:01:00.000Z"),
      endedAt: new Date("2026-08-08T13:00:00.000Z"),
      liveReminderTemplateId: null,
      liveReminderOffsetMinutes: 60,
    });
    const formData = liveFormData();
    formData.set("id", "live-1");
    formData.set("status", "scheduled");

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/edit");
    expect(mocks.liveUpdate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "scheduled", startedAt: null, endedAt: null }),
    }));
    expect(mocks.emailDeliveryUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ trigger: { in: ["before_live", "during_live"] } }),
    }));
  });

  it("rejects a direct status jump that is not allowed from the current live state", async () => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("id", "live-1");
    formData.set("status", "ended");

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/live-1/edit?error=invalid_status",
    );
    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
    expect(mocks.liveUpdate).not.toHaveBeenCalled();
  });

  it("requires a live notification template that can actually send registration email", async () => {
    allowCurrentVendorLiveReferences();
    mocks.messageTemplateFindFirst.mockResolvedValue(null);

    await expect(upsertLiveAction(liveFormData())).rejects.toThrow(
      "redirect:/lives/new?error=invalid_reference&draft=draft-1",
    );
    expect(mocks.messageTemplateFindFirst).toHaveBeenCalledWith({
      where: {
        id: "template-1",
        vendorId: "vendor-1",
        channel: "email",
        trigger: "registration_confirmed",
        isActive: true,
      },
      select: { id: true, subject: true, body: true },
    });
    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
  });

  it("rejects incomplete final form data before claiming the saved draft", async () => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("title", "");

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/new?error=invalid_draft&draft=draft-1",
    );
    expect(mocks.productFindMany).not.toHaveBeenCalled();
    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
  });

  it("rejects a product from another vendor before creating a live", async () => {
    allowCurrentVendorLiveReferences();
    mocks.productFindMany.mockResolvedValue([]);

    await expect(upsertLiveAction(liveFormData())).rejects.toThrow(
      "redirect:/lives/new?error=invalid_reference&draft=draft-1",
    );

    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("requires verified membership payment references before enabling member quotas", async () => {
    allowCurrentVendorLiveReferences();
    mocks.teamMembershipFindMany.mockResolvedValue([{ id: "member-1", teamId: "team-1" }]);
    mocks.paymentMethodReferenceFindMany.mockResolvedValue([]);
    const formData = liveFormData();
    formData.set("quotaPayerScope", "MEMBER");
    formData.set("memberQuotas", JSON.stringify([
      { teamId: "team-1", membershipId: "member-1", includedMinutes: 60 },
    ]));

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/new?error=payment_method_required&draft=draft-1",
    );
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("rejects a member quota whose team does not own the selected membership", async () => {
    allowCurrentVendorLiveReferences();
    mocks.teamMembershipFindMany.mockResolvedValue([{ id: "member-1", teamId: "team-1" }]);
    const formData = liveFormData();
    formData.set("quotaPayerScope", "MEMBER");
    formData.set("memberQuotas", JSON.stringify([
      { teamId: "wrong-team", membershipId: "member-1", includedMinutes: 60 },
    ]));

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/new?error=invalid_reference&draft=draft-1",
    );
    expect(mocks.paymentMethodReferenceFindMany).not.toHaveBeenCalled();
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("rejects a forged, inactive, or foreign default affiliate code before saving the live policy", async () => {
    allowCurrentVendorLiveReferences();
    mocks.affiliateFindFirst.mockResolvedValue(null);
    const formData = liveFormData();
    formData.set("defaultAffiliateCode", "foreign_code");

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/new?error=invalid_reference&draft=draft-1",
    );

    expect(mocks.affiliateFindFirst).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", code: "FOREIGN_CODE", isActive: true },
      select: { id: true },
    });
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("rejects an inactive or departed membership from Stream allocation settings", async () => {
    allowCurrentVendorLiveReferences();
    mocks.teamMembershipFindMany.mockResolvedValue([]);
    const formData = liveFormData();
    formData.set("quotaPayerScope", "MEMBER");
    formData.set("memberQuotas", JSON.stringify([
      { teamId: "team-1", membershipId: "member-inactive", includedMinutes: 60 },
    ]));

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/new?error=invalid_reference&draft=draft-1",
    );

    expect(mocks.teamMembershipFindMany).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-1",
        id: { in: ["member-inactive"] },
        status: "ACTIVE",
        leftAt: null,
      },
      select: { id: true, teamId: true },
    });
    expect(mocks.paymentMethodReferenceFindMany).not.toHaveBeenCalled();
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("requires verified membership payment references for custom member allocations", async () => {
    allowCurrentVendorLiveReferences();
    mocks.teamMembershipFindMany.mockResolvedValue([{ id: "member-1", teamId: "team-1" }]);
    mocks.paymentMethodReferenceFindMany.mockResolvedValue([]);
    const formData = liveFormData();
    formData.set("quotaPayerScope", "MEMBER");
    formData.set("usageAttributionMode", "CUSTOM");
    formData.set("customAllocations", JSON.stringify([
      { teamId: "team-1", membershipId: "member-1", bps: 10_000 },
    ]));

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/new?error=payment_method_required&draft=draft-1",
    );
    expect(mocks.paymentMethodReferenceFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ membershipId: { in: ["member-1"] } }),
    }));
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("rejects a to-one relation from another vendor before creating a live", async () => {
    allowCurrentVendorLiveReferences();
    mocks.videoFindFirst.mockResolvedValue(null);

    await expect(upsertLiveAction(liveFormData())).rejects.toThrow(
      "redirect:/lives/new?error=invalid_reference&draft=draft-1",
    );

    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("binds a 開播前等候影片 only when it is a ready VOD of the current vendor", async () => {
    allowCurrentVendorLiveReferences();
    const lookups: Array<{ where: Record<string, unknown>; select: Record<string, unknown> }> = [];
    mocks.videoFindFirst.mockImplementation(async (query: { where: { id?: string }; select: Record<string, unknown> }) => {
      lookups.push(query);
      return query.where.id === "loop-1"
        ? { id: "loop-1", sourceType: "url", videoUrl: "https://video.example.test/loop.mp4" }
        : query.where.id === "video-1" ? { id: "video-1", durationSec: 600 } : null;
    });
    const formData = liveFormData();
    formData.set("waitingVideoId", "loop-1");

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/");

    // The lookup binds the submitted id to the session vendor and to pre-recorded sources only.
    expect(lookups).toContainEqual({
      where: {
        vendorId: "vendor-1",
        id: "loop-1",
        durationSec: { gt: 0, lte: 300 },
        OR: [
          { sourceType: "url", status: "ready" },
          { sourceType: "cloudflare_stream", status: "ready", cloudflareReadyToStream: true },
        ],
      },
      select: { id: true, sourceType: true, videoUrl: true },
    });
    expect(mocks.liveCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ vendorId: "vendor-1", waitingVideoId: "loop-1" }) });
  });

  it("refuses a merchant-entered URL pointing at Cloudflare Stream as the 開播前等候影片 (review m-A)", async () => {
    const uid = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
    for (const videoUrl of [
      `https://videodelivery.net/${uid}/manifest/video.m3u8`,
      `https://customer-abc123.cloudflarestream.com/${uid}/manifest/video.m3u8?clientBandwidthHint=10`,
      `https://videodelivery.net/${uid}/downloads/default.mp4`,
      // #736 m-1: only a direct .mp4/.webm/.mov file; a manifest or page elsewhere could redirect to Stream.
      "https://video.example.test/loop.m3u8",
      "https://video.example.test/redirect?to=loop",
    ]) {
      mocks.liveCreate.mockClear();
      allowCurrentVendorLiveReferences();
      // The self-reported length (60 s) passes the lookup; the address still points at a Stream video of any length.
      mocks.videoFindFirst.mockImplementation(async (query: { where: { id?: string } }) => (
        query.where.id === "loop-stream" ? { id: "loop-stream", sourceType: "url", videoUrl }
          : query.where.id === "video-1" ? { id: "video-1", durationSec: 600 } : null
      ));
      const formData = liveFormData();
      formData.set("waitingVideoId", "loop-stream");

      await expect(upsertLiveAction(formData)).rejects.toThrow(
        "redirect:/lives/new?error=invalid_reference&draft=draft-1",
      );
      expect(mocks.liveCreate).not.toHaveBeenCalled();
    }
  });

  it("still binds an uploaded Cloudflare Stream video as the 開播前等候影片", async () => {
    allowCurrentVendorLiveReferences();
    mocks.videoFindFirst.mockImplementation(async (query: { where: { id?: string } }) => (
      query.where.id === "loop-cf"
        ? { id: "loop-cf", sourceType: "cloudflare_stream", videoUrl: "https://videodelivery.net/a1b2c3d4e5f60718293a4b5c6d7e8f90/manifest/video.m3u8" }
        : query.where.id === "video-1" ? { id: "video-1", durationSec: 600 } : null
    ));
    const formData = liveFormData();
    formData.set("waitingVideoId", "loop-cf");

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/");
    expect(mocks.liveCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ waitingVideoId: "loop-cf" }) });
  });

  it("rejects another vendor's (or a live input) 開播前等候影片 before creating a live", async () => {
    allowCurrentVendorLiveReferences();
    mocks.videoFindFirst.mockImplementation(async (query: { where: { id?: string } }) => (
      query.where.id === "video-1" ? { id: "video-1", durationSec: 600 } : null
    ));
    const formData = liveFormData();
    formData.set("waitingVideoId", "foreign-video");

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/new?error=invalid_reference&draft=draft-1",
    );
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("refuses the Live's own main video as its 開播前等候影片", async () => {
    allowCurrentVendorLiveReferences();
    // Even a main video short enough to pass the lookup must not become the unmetered loop.
    mocks.videoFindFirst.mockResolvedValue({ id: "video-1", durationSec: 120, sourceType: "url", videoUrl: "https://video.example.test/main.mp4" });
    const formData = liveFormData();
    formData.set("waitingVideoId", "video-1");

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/new?error=invalid_reference&draft=draft-1",
    );
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("stores no 開播前等候影片 when none is chosen", async () => {
    allowCurrentVendorLiveReferences();

    await expect(upsertLiveAction(liveFormData())).rejects.toThrow("redirect:/lives/");

    expect(mocks.liveCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ waitingVideoId: null }) });
    expect(mocks.videoFindFirst).toHaveBeenCalledTimes(1);
  });

  it("does not bind a provisioned but unready Stream upload to a live", async () => {
    allowCurrentVendorLiveReferences();
    mocks.videoFindFirst.mockResolvedValue(null);

    await expect(upsertLiveAction(liveFormData())).rejects.toThrow(
      "redirect:/lives/new?error=invalid_reference&draft=draft-1",
    );

    expect(mocks.videoFindFirst).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-1",
        id: "video-1",
        OR: [
          { sourceType: "url", status: "ready" },
          { sourceType: "cloudflare_stream", status: "ready", cloudflareReadyToStream: true },
          {
            sourceType: "cloudflare_live",
            status: { notIn: ["archived", "deleting", "deleted"] },
            cloudflareLiveInputUid: { not: null },
            liveInputStatus: "created",
          },
          { sourceType: "browser_live", status: "ready" },
        ],
      },
      select: { id: true, durationSec: true },
    });
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("rejects a draft interaction script before a live can expose it", async () => {
    allowCurrentVendorLiveReferences();
    mocks.interactionScriptFindFirst.mockResolvedValue(null);

    await expect(upsertLiveAction(liveFormData())).rejects.toThrow(
      "redirect:/lives/new?error=invalid_reference&draft=draft-1",
    );

    expect(mocks.interactionScriptFindFirst).toHaveBeenCalledWith({
      where: { id: "script-1", vendorId: "vendor-1", status: "published" },
      select: { id: true },
    });
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("binds only a ready hero image owned by the current vendor", async () => {
    allowCurrentVendorLiveReferences();
    mocks.imageAssetFindFirst.mockResolvedValue({ id: "asset-1", publicUrl: "https://media.example.test/vendors/hero.webp" });
    const formData = liveFormData();
    formData.set("heroImageAssetId", "asset-1");
    formData.set("heroImageUrl", "https://attacker.example.test/forged.webp");

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/live-1/preview");

    expect(mocks.imageAssetFindFirst).toHaveBeenCalledWith({
      where: { id: "asset-1", vendorId: "vendor-1", status: "ready" },
      select: { id: true, publicUrl: true },
    });
    expect(mocks.liveCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        heroImageAssetId: "asset-1",
        heroImageUrl: "https://media.example.test/vendors/hero.webp",
      }),
    });
  });

  it("rejects a hero image from another vendor before creating a live", async () => {
    allowCurrentVendorLiveReferences();
    mocks.imageAssetFindFirst.mockResolvedValue(null);
    const formData = liveFormData();
    formData.set("heroImageAssetId", "cross-tenant-asset");

    await expect(upsertLiveAction(formData)).rejects.toThrow("redirect:/lives/new?error=invalid_reference&draft=draft-1");
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("returns to the same recoverable draft when a legacy hero URL is unsafe", async () => {
    allowCurrentVendorLiveReferences();
    const formData = liveFormData();
    formData.set("heroImageUrl", "javascript:alert(1)");

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/new?error=invalid_draft&draft=draft-1",
    );
    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });

  it("rejects a final draft whose canonical slug would be empty", async () => {
    const formData = liveFormData();
    formData.set("slug", "!!!");

    await expect(upsertLiveAction(formData)).rejects.toThrow(
      "redirect:/lives/new?error=invalid_draft&draft=draft-1",
    );
    expect(mocks.productFindMany).not.toHaveBeenCalled();
    expect(mocks.liveStudioDraftUpdateMany).not.toHaveBeenCalled();
    expect(mocks.liveCreate).not.toHaveBeenCalled();
  });
});

describe("upsertVideoAction", () => {
  beforeEach(() => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.videoCreate.mockResolvedValue({ id: "video-1" });
    mocks.videoUpdate.mockResolvedValue({ id: "video-1" });
    mocks.videoUpdateMany.mockResolvedValue({ count: 1 });
  });

  it("creates only an external URL video and ignores forged provider-owned fields", async () => {
    await expect(upsertVideoAction(videoFormData())).rejects.toThrow("redirect:/videos");

    const data = mocks.videoCreate.mock.calls[0]?.[0]?.data;
    expect(data).toEqual(expect.objectContaining({
      vendorId: "vendor-1",
      sourceType: "url",
      status: "ready",
      videoUrl: "https://media.example.test/video.mp4",
    }));
    for (const providerOwnedField of [
      "cloudflareStreamUid",
      "cloudflareLiveInputUid",
      "cloudflarePlaybackId",
      "cloudflareReadyToStream",
      "liveInputStatus",
    ]) {
      expect(data).not.toHaveProperty(providerOwnedField);
    }
  });

  it("preserves provider-owned playback URL, mapping, and state when editing a Cloudflare video", async () => {
    mocks.videoFindFirst.mockResolvedValue({
      id: "video-1",
      sourceType: "cloudflare_stream",
      status: "ready",
      cloudflareReadyToStream: true,
      cloudflareLiveInputUid: null,
      liveInputStatus: null,
    });

    await expect(upsertVideoAction(videoFormData("video-1"))).rejects.toThrow("redirect:/videos");

    expect(mocks.videoFindFirst).toHaveBeenCalledWith({
      where: { id: "video-1", vendorId: "vendor-1" },
      select: {
        id: true,
        sourceType: true,
        status: true,
        cloudflareReadyToStream: true,
        cloudflareLiveInputUid: true,
        liveInputStatus: true,
      },
    });
    const data = mocks.videoUpdateMany.mock.calls[0]?.[0]?.data;
    for (const providerOwnedField of [
      "sourceType",
      "videoUrl",
      "status",
      "cloudflareStreamUid",
      "cloudflareLiveInputUid",
      "cloudflarePlaybackId",
      "cloudflareReadyToStream",
      "liveInputStatus",
    ]) {
      expect(data).not.toHaveProperty(providerOwnedField);
    }
  });

  it("allows an external URL video to change its URL and archive state", async () => {
    mocks.videoFindFirst.mockResolvedValue({ id: "video-1", sourceType: "url" });
    const formData = videoFormData("video-1");
    formData.set("status", "archived");

    await expect(upsertVideoAction(formData)).rejects.toThrow("redirect:/videos");

    expect(mocks.videoUpdateMany).toHaveBeenCalledWith({
      where: { id: "video-1", vendorId: "vendor-1", status: { notIn: ["deleting", "deleted"] } },
      data: expect.objectContaining({
        videoUrl: "https://media.example.test/video.mp4",
        status: "archived",
      }),
    });
  });

  it("uses the current vendor ready image asset instead of a client supplied thumbnail URL", async () => {
    mocks.videoFindFirst.mockResolvedValue({
      id: "video-1",
      sourceType: "cloudflare_stream",
      status: "ready",
      cloudflareReadyToStream: true,
      cloudflareLiveInputUid: null,
      liveInputStatus: null,
    });
    mocks.imageAssetFindFirst.mockResolvedValue({ id: "asset-1", publicUrl: "https://media.example.test/thumbnail.webp" });
    const formData = videoFormData("video-1");
    formData.set("thumbnailAssetId", "asset-1");
    formData.set("thumbnailUrl", "https://attacker.example.test/forged.webp");

    await expect(upsertVideoAction(formData)).rejects.toThrow("redirect:/videos");

    expect(mocks.videoUpdateMany).toHaveBeenCalledWith({
      where: { id: "video-1", vendorId: "vendor-1", status: { notIn: ["deleting", "deleted"] } },
      data: expect.objectContaining({
        thumbnailAssetId: "asset-1",
        thumbnailUrl: "https://media.example.test/thumbnail.webp",
      }),
    });
  });

  it("rejects an image asset outside the current vendor", async () => {
    mocks.videoFindFirst.mockResolvedValue({
      id: "video-1",
      sourceType: "cloudflare_stream",
      status: "ready",
      cloudflareReadyToStream: true,
      cloudflareLiveInputUid: null,
      liveInputStatus: null,
    });
    mocks.imageAssetFindFirst.mockResolvedValue(null);
    const formData = videoFormData("video-1");
    formData.set("thumbnailAssetId", "cross-tenant-asset");

    await expect(upsertVideoAction(formData)).rejects.toThrow("redirect:/videos/video-1/edit?error=invalid_image_asset");
    expect(mocks.videoUpdate).not.toHaveBeenCalled();
  });

  it("does not treat a provisioned but unready Stream upload as a completed video", async () => {
    mocks.videoFindFirst.mockResolvedValue({
      id: "video-1",
      sourceType: "cloudflare_stream",
      status: "processing",
      cloudflareReadyToStream: false,
      cloudflareLiveInputUid: null,
      liveInputStatus: null,
    });

    await expect(upsertVideoAction(videoFormData("video-1"))).rejects.toThrow(
      "redirect:/videos/video-1/edit?error=video_processing",
    );
    expect(mocks.videoUpdate).not.toHaveBeenCalled();
  });
});

describe("requestPasswordResetAction", () => {
  it("allows a request after CSRF validation without exposing the reset token", async () => {
    const formData = passwordResetFormData();

    await expect(requestPasswordResetAction(formData)).rejects.toThrow(
      "redirect:/password-reset/request?updated=sent",
    );

    expect(mocks.assertServerActionSecurity).toHaveBeenCalledWith(formData);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(
      expect.any(Request),
      "password-reset-request",
      5,
      60_000,
    );
    const [rateLimitRequest] = mocks.checkRateLimit.mock.calls[0] as [Request];
    expect(rateLimitRequest.headers.get("x-forwarded-for")).toBe("203.0.113.10, 198.51.100.1");
    expect(mocks.schedulePasswordResetLink).toHaveBeenCalledWith({
      email: "member@example.com",
      appUrl: process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:31023",
      ipAddress: "203.0.113.10",
      userAgent: "CelebrateDeal test",
    });
  });

  it("does not create a token or send email when the IP is rate limited", async () => {
    mocks.checkRateLimit.mockResolvedValue(new Response(null, { status: 429 }));

    await expect(requestPasswordResetAction(passwordResetFormData())).rejects.toThrow(
      "redirect:/password-reset/request?error=rate_limited",
    );

    expect(mocks.schedulePasswordResetLink).not.toHaveBeenCalled();
  });

  it("fails closed without sending email when the rate-limit service is unavailable", async () => {
    mocks.checkRateLimit.mockResolvedValue(new Response(null, { status: 503 }));

    await expect(requestPasswordResetAction(passwordResetFormData())).rejects.toThrow(
      "redirect:/password-reset/request?error=temporarily_unavailable",
    );

    expect(mocks.schedulePasswordResetLink).not.toHaveBeenCalled();
  });
});

describe("confirmPasswordResetAction", () => {
  // The issued format: randomBytes(32).toString("base64url"), 43 characters.
  const token = "synthetic-reset-reference-0123456789abcdefg";

  function confirmFormData(password: string, confirmPassword = password) {
    const formData = new FormData();
    formData.set("token", token);
    formData.set("password", password);
    formData.set("confirmPassword", confirmPassword);
    return formData;
  }

  beforeEach(() => {
    mocks.findPasswordResetTokenAccount.mockResolvedValue({ email: "reset.member@example.com", platformRole: "none" });
    mocks.consumePasswordResetToken.mockResolvedValue({ ok: true, userId: "user-1" });
  });

  it.each([
    ["a 7-character password", "bluewha", "short"],
    ["a listed common password", "  Password123  ", "common"],
    ["a repeated unit", "abababab", "common"],
    ["a password over 128 characters", "x".repeat(129), "long"],
    ["a common word with digits around it", "2026password", "common"],
    ["a password containing the account e-mail name", "Reset.Member-2026", "personal"],
  ])("rejects %s without consuming the reset token", async (_description, password, reason) => {
    await expect(confirmPasswordResetAction(confirmFormData(password))).rejects.toThrow(
      `redirect:/password-reset/confirm?token=${token}&error=${reason}`,
    );
    expect(mocks.consumePasswordResetToken).not.toHaveBeenCalled();
  });

  it("checks the e-mail name only for the account the token belongs to", async () => {
    mocks.findPasswordResetTokenAccount.mockResolvedValue(null);

    await expect(confirmPasswordResetAction(confirmFormData("Reset.Member-2026"))).rejects.toThrow("redirect:/login?reset=1");
    expect(mocks.findPasswordResetTokenAccount).toHaveBeenCalledWith(token);
    expect(mocks.consumePasswordResetToken).toHaveBeenCalledWith(token, "Reset.Member-2026");
  });

  it("accepts an 8-character password that is not common", async () => {
    await expect(confirmPasswordResetAction(confirmFormData("bluewhal"))).rejects.toThrow("redirect:/login?reset=1");
    expect(mocks.consumePasswordResetToken).toHaveBeenCalledWith(token, "bluewhal");
  });

  it("keeps a platform administrator at 12 characters: 11 is refused, 12 is accepted", async () => {
    mocks.findPasswordResetTokenAccount.mockResolvedValue({ email: "reset.admin@example.com", platformRole: "platform_admin" });

    await expect(confirmPasswordResetAction(confirmFormData("bluewhale12"))).rejects.toThrow(
      `redirect:/password-reset/confirm?token=${token}&error=admin_short`,
    );
    expect(mocks.consumePasswordResetToken).not.toHaveBeenCalled();

    await expect(confirmPasswordResetAction(confirmFormData("bluewhale123"))).rejects.toThrow("redirect:/login?reset=1");
    expect(mocks.consumePasswordResetToken).toHaveBeenCalledWith(token, "bluewhale123");
  });

  it("still rejects a mismatched confirmation", async () => {
    await expect(confirmPasswordResetAction(confirmFormData("bluewhal", "bluewhale"))).rejects.toThrow(
      `redirect:/password-reset/confirm?token=${token}&error=mismatch`,
    );
    expect(mocks.consumePasswordResetToken).not.toHaveBeenCalled();
  });

  it.each([
    [429, "rate_limited"],
    [503, "temporarily_unavailable"],
  ] as const)("applies the password-reset-confirm source limit before any token lookup (%s, A8-02 MINOR-4)", async (status, error) => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status }));

    await expect(confirmPasswordResetAction(confirmFormData("bluewhal"))).rejects.toThrow(
      `redirect:/password-reset/confirm?token=${token}&error=${error}`,
    );
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(expect.any(Request), "password-reset-confirm", 10, 60_000);
    expect(mocks.findPasswordResetTokenAccount).not.toHaveBeenCalled();
    expect(mocks.consumePasswordResetToken).not.toHaveBeenCalled();
  });

  it("never puts a token outside the issued format back into a redirect URL (A8-02 recheck NIT-3)", async () => {
    const formData = confirmFormData("bluewhal");
    formData.set("token", "x".repeat(5_000));

    await expect(confirmPasswordResetAction(formData)).rejects.toThrow(/^redirect:\/password-reset\/confirm\?error=expired$/);
    expect(mocks.findPasswordResetTokenAccount).not.toHaveBeenCalled();
    expect(mocks.consumePasswordResetToken).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    await expect(confirmPasswordResetAction(formData)).rejects.toThrow(/^redirect:\/password-reset\/confirm\?error=rate_limited$/);
  });

  it.each([
    ["a mismatched confirmation", "bluewhal", "bluewhale", "mismatch"],
    ["a too-short password", "bluewha", "bluewha", "short"],
  ])("reports %s before an out-of-format token is called expired, without echoing it", async (_description, password, confirmation, error) => {
    const formData = confirmFormData(password, confirmation);
    formData.set("token", "e2e-invalid-reset-reference");

    await expect(confirmPasswordResetAction(formData)).rejects.toThrow(
      new RegExp(`^redirect:/password-reset/confirm\\?error=${error}$`),
    );
    expect(mocks.findPasswordResetTokenAccount).not.toHaveBeenCalled();
    expect(mocks.consumePasswordResetToken).not.toHaveBeenCalled();
  });
});

describe("sendPasswordResetSmokeAction", () => {
  it.each([false, true])("rejects deployed production before mail work (admin: %s)", async (isPlatformAdmin) => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test");
    vi.stubEnv("E2E_TEST_MODE", "true");
    vi.stubEnv("E2E_BASE_URL", "https://app.example.test");
    mocks.requireAuth.mockResolvedValue({
      user: { id: "user-1", email: "smoke@example.test", platformRole: isPlatformAdmin ? "admin" : "user" },
      vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-1" },
      member: { role: "owner" },
      isPlatformAdmin,
    });
    const destination = isPlatformAdmin ? "/mfa/setup" : "/settings/security";
    await expect(sendPasswordResetSmokeAction(new FormData())).rejects.toThrow(
      `redirect:${destination}?error=password_reset_smoke_unavailable`,
    );
    expect(mocks.assertServerActionSecurity).toHaveBeenCalledOnce();
    expect(mocks.requireAuth).toHaveBeenCalledOnce();
    expect(mocks.isAllowedSmokeTestRecipient).not.toHaveBeenCalled();
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.sendPasswordResetLink).not.toHaveBeenCalled();
  });

  function authenticatedSmokeRecipient() {
    mocks.requireAuth.mockResolvedValue({
      user: { id: "user-1", email: "smoke@example.test", platformRole: "user" },
      vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-1" },
      member: { role: "owner" },
      isPlatformAdmin: false,
    });
  }

  it("returns a partner-only account to the standalone setup page it can open", async () => {
    mocks.requireAuth.mockResolvedValue({
      user: { id: "user-p", email: "smoke@example.test", platformRole: "none" },
      vendor: null,
      member: null,
      isPlatformAdmin: false,
      partnerPortalOnly: true,
    });
    mocks.isAllowedSmokeTestRecipient.mockReturnValue(false);

    await expect(sendPasswordResetSmokeAction(new FormData())).rejects.toThrow(/^redirect:\/mfa\/setup\?error=password_reset_smoke_(recipient|unavailable)$/u);
    expect(mocks.sendPasswordResetLink).not.toHaveBeenCalled();
  });

  it("does not create a reset token when the current account is not the configured test recipient", async () => {
    authenticatedSmokeRecipient();
    mocks.isAllowedSmokeTestRecipient.mockReturnValue(false);

    await expect(sendPasswordResetSmokeAction(new FormData())).rejects.toThrow(
      "redirect:/settings/security?error=password_reset_smoke_recipient",
    );

    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.sendPasswordResetLink).not.toHaveBeenCalled();
  });

  it("does not create a reset token after the per-account smoke limit is reached", async () => {
    authenticatedSmokeRecipient();
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));

    await expect(sendPasswordResetSmokeAction(new FormData())).rejects.toThrow(
      "redirect:/settings/security?error=password_reset_smoke_rate_limited",
    );

    expect(mocks.checkRateLimit).toHaveBeenCalledWith(
      expect.any(Request),
      "password-reset-smoke:user-1",
      3,
      15 * 60 * 1000,
    );
    expect(mocks.sendPasswordResetLink).not.toHaveBeenCalled();
  });

  it("sends only after allowlist and rate-limit checks and records a safe audit event", async () => {
    authenticatedSmokeRecipient();

    await expect(sendPasswordResetSmokeAction(new FormData())).rejects.toThrow(
      "redirect:/settings/security?updated=password_reset_smoke",
    );

    expect(mocks.isAllowedSmokeTestRecipient).toHaveBeenCalledWith("smoke@example.test");
    expect(mocks.sendPasswordResetLink).toHaveBeenCalledWith(expect.objectContaining({
      email: "smoke@example.test",
    }));
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "password_reset_smoke_email_sent",
      targetId: "user-1",
    }));
    expect(JSON.stringify(mocks.writeAuditLog.mock.calls)).not.toContain("one-time-reset-token");
  });
});

describe("verifyMfaAction", () => {
  it("preserves the requested destination when an unenrolled user needs setup first", async () => {
    mocks.requireAuth.mockResolvedValue({ user: { id: "owner-1", mfaFactor: null }, isPlatformAdmin: false });
    const formData = mfaVerifyFormData("123456", "/orders?status=paid");
    await expect(verifyMfaAction(formData)).rejects.toThrow("redirect:/mfa/setup?next=%2Forders%3Fstatus%3Dpaid");
    expect(mocks.assertServerActionSecurity).toHaveBeenCalledWith(formData);
    expect(mocks.markCurrentSessionMfaVerified).not.toHaveBeenCalled();
    expect(mocks.verifyTotpCode).not.toHaveBeenCalled();
  });

  it.each([[429, "rate_limited"], [503, "temporarily_unavailable"]])(
    "applies the database account limit even when the IP layer passes (cloudflare_waf) — %s (F-028)",
    async (status, error) => {
      mocks.checkRateLimit.mockResolvedValueOnce(null);
      mocks.checkAccountRateLimit.mockResolvedValueOnce(new Response(null, { status }));

      await expect(verifyMfaAction(mfaVerifyFormData())).rejects.toThrow(`redirect:/mfa/verify?error=${error}&next=`);

      expect(mocks.checkAccountRateLimit).toHaveBeenCalledWith("mfa_verification", "admin-1");
      expect(mocks.verifyTotpCode).not.toHaveBeenCalled();
      expect(mocks.markCurrentSessionMfaVerified).not.toHaveBeenCalled();
    },
  );

  it.each(["/\t/evil.example", "//evil.example", "/\\evil.example", "javascript:alert(1)", "/\n/evil.example"])(
    "never redirects a verified user off-site through next=%j",
    async (next) => {
      await expect(verifyMfaAction(mfaVerifyFormData("123456", next))).rejects.toThrow(/^redirect:\/admin\/billing\/dashboard$/u);
      expect(mocks.markCurrentSessionMfaVerified).toHaveBeenCalledOnce();
    },
  );

  it("limits a verified user's MFA attempts by both user ID and forwarded source IP before validating the code", async () => {
    const formData = mfaVerifyFormData();

    await expect(verifyMfaAction(formData)).rejects.toThrow("redirect:/admin/billing/dashboard");

    expect(mocks.assertServerActionSecurity).toHaveBeenCalledWith(formData);
    expect(mocks.requireAuth).toHaveBeenCalledOnce();
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(
      expect.any(Request),
      "mfa-verification:admin-1",
      5,
      60_000,
    );
    const [rateLimitRequest] = mocks.checkRateLimit.mock.calls[0] as [Request];
    expect(rateLimitRequest.headers.get("x-forwarded-for")).toBe("203.0.113.10, 198.51.100.1");
    expect(mocks.verifyTotpCode).toHaveBeenCalledWith("totp-secret", "123456");
    expect(mocks.userMfaFactorUpdate).toHaveBeenCalledWith({
      where: { userId: "admin-1" },
      data: { lastUsedAt: expect.any(Date) },
    });
    expect(mocks.markCurrentSessionMfaVerified).toHaveBeenCalledOnce();
  });

  it("re-stores a verified TOTP secret under the current key (B04-03 lazy rotation)", async () => {
    mocks.reencryptLegacyMfaSecret.mockResolvedValueOnce("reencrypted");

    await expect(verifyMfaAction(mfaVerifyFormData())).rejects.toThrow("redirect:/admin/billing/dashboard");

    expect(mocks.reencryptLegacyMfaSecret).toHaveBeenCalledWith(expect.anything(), {
      userId: "admin-1",
      secretEncrypted: "encrypted-totp-secret",
    });
    expect(mocks.markCurrentSessionMfaVerified).toHaveBeenCalledOnce();
  });

  it("never blocks MFA sign-in when the lazy re-encryption fails", async () => {
    mocks.reencryptLegacyMfaSecret.mockRejectedValueOnce(new Error("database unavailable"));

    await expect(verifyMfaAction(mfaVerifyFormData())).rejects.toThrow("redirect:/admin/billing/dashboard");

    expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), { source: "mfa", operation: "lazy-reencrypt" });
    expect(mocks.markCurrentSessionMfaVerified).toHaveBeenCalledOnce();
  });

  it("does not re-encrypt when the TOTP code is wrong", async () => {
    mocks.verifyTotpCode.mockReturnValueOnce(false);

    await expect(verifyMfaAction(mfaVerifyFormData("000000"))).rejects.toThrow(/redirect:\/mfa\/verify\?error=/u);

    expect(mocks.reencryptLegacyMfaSecret).not.toHaveBeenCalled();
  });

  it("falls back when MFA next uses a backslash-prefixed external path", async () => {
    const formData = mfaVerifyFormData("123456", "/\\evil.example.test");

    await expect(verifyMfaAction(formData)).rejects.toThrow("redirect:/admin/billing/dashboard");

    expect(mocks.markCurrentSessionMfaVerified).toHaveBeenCalledOnce();
  });

  it("claims a recovery code with a conditional update before marking the session verified", async () => {
    const formData = mfaVerifyFormData("recovery-code-1");
    mocks.verifyTotpCode.mockReturnValueOnce(false);
    mocks.verifyRecoveryCode.mockReturnValueOnce(true);
    mocks.userRecoveryCodeFindMany.mockResolvedValueOnce([
      { id: "recovery-1", userId: "admin-1", codeHash: "test-hash:recovery-code-1", usedAt: null },
    ]);

    await expect(verifyMfaAction(formData)).rejects.toThrow("redirect:/admin/billing/dashboard");

    expect(mocks.userRecoveryCodeUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "recovery-1",
        userId: "admin-1",
        usedAt: null,
      },
      data: { usedAt: expect.any(Date) },
    });
    expect(mocks.markCurrentSessionMfaVerified).toHaveBeenCalledOnce();
  });

  it("rejects a recovery code if the conditional claim has already been consumed", async () => {
    const formData = mfaVerifyFormData("recovery-code-1");
    mocks.verifyTotpCode.mockReturnValueOnce(false);
    mocks.verifyRecoveryCode.mockReturnValueOnce(true);
    mocks.userRecoveryCodeFindMany.mockResolvedValueOnce([
      { id: "recovery-1", userId: "admin-1", codeHash: "test-hash:recovery-code-1", usedAt: null },
    ]);
    mocks.userRecoveryCodeUpdateMany.mockResolvedValueOnce({ count: 0 });

    await expect(verifyMfaAction(formData)).rejects.toThrow(
      "redirect:/mfa/verify?error=invalid&next=%2Fadmin%2Fbilling%2Fdashboard",
    );

    expect(mocks.markCurrentSessionMfaVerified).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "mfa_verify_failed",
    }));
  });

  it("does not validate or update MFA state when the attempt limit is exceeded", async () => {
    mocks.checkRateLimit.mockResolvedValue(new Response(null, { status: 429 }));

    await expect(verifyMfaAction(mfaVerifyFormData())).rejects.toThrow(
      "redirect:/mfa/verify?error=rate_limited&next=%2Fadmin%2Fbilling%2Fdashboard",
    );

    expect(mocks.decryptMfaSecret).not.toHaveBeenCalled();
    expect(mocks.userRecoveryCodeFindMany).not.toHaveBeenCalled();
    expect(mocks.verifyTotpCode).not.toHaveBeenCalled();
    expect(mocks.verifyRecoveryCode).not.toHaveBeenCalled();
    expect(mocks.userMfaFactorUpdate).not.toHaveBeenCalled();
    expect(mocks.userRecoveryCodeUpdate).not.toHaveBeenCalled();
    expect(mocks.markCurrentSessionMfaVerified).not.toHaveBeenCalled();
  });

  it("fails closed without validating or updating MFA state when rate limiting is unavailable", async () => {
    mocks.checkRateLimit.mockResolvedValue(new Response(null, { status: 503 }));

    await expect(verifyMfaAction(mfaVerifyFormData())).rejects.toThrow(
      "redirect:/mfa/verify?error=temporarily_unavailable&next=%2Fadmin%2Fbilling%2Fdashboard",
    );

    expect(mocks.decryptMfaSecret).not.toHaveBeenCalled();
    expect(mocks.userRecoveryCodeFindMany).not.toHaveBeenCalled();
    expect(mocks.verifyTotpCode).not.toHaveBeenCalled();
    expect(mocks.verifyRecoveryCode).not.toHaveBeenCalled();
    expect(mocks.userMfaFactorUpdate).not.toHaveBeenCalled();
    expect(mocks.userRecoveryCodeUpdate).not.toHaveBeenCalled();
    expect(mocks.markCurrentSessionMfaVerified).not.toHaveBeenCalled();
  });
});

describe("regenerateRecoveryCodesAction", () => {
  function authenticatedMfaUser() {
    mocks.requireAuth.mockResolvedValue({
      user: {
        id: "user-1",
        email: "member@example.test",
        platformRole: "user",
        mfaFactor: { id: "factor-1", secretEncrypted: "encrypted-totp-secret" },
      },
      session: { id: "session-1" },
      vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-1" },
      member: { role: "owner" },
      isPlatformAdmin: false,
    });
  }

  it("fails closed before TOTP verification when regeneration is rate limited", async () => {
    authenticatedMfaUser();
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));

    await expect(regenerateRecoveryCodesAction(recoveryRegenerationFormData())).rejects.toThrow(
      "redirect:/settings/security?error=recovery_rate_limited",
    );

    expect(mocks.checkRateLimit).toHaveBeenCalledWith(
      expect.any(Request),
      "mfa-recovery-regeneration:user-1",
      3,
      15 * 60 * 1000,
    );
    expect(mocks.decryptMfaSecret).not.toHaveBeenCalled();
    expect(mocks.userRecoveryCodeDeleteMany).not.toHaveBeenCalled();
  });

  it("applies the per-account database limit to recovery-code regeneration (F-028)", async () => {
    authenticatedMfaUser();
    mocks.checkAccountRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));

    await expect(regenerateRecoveryCodesAction(recoveryRegenerationFormData())).rejects.toThrow(
      "redirect:/settings/security?error=recovery_rate_limited",
    );

    expect(mocks.checkAccountRateLimit).toHaveBeenCalledWith("mfa_recovery_regeneration", "user-1");
    expect(mocks.decryptMfaSecret).not.toHaveBeenCalled();
    expect(mocks.userRecoveryCodeDeleteMany).not.toHaveBeenCalled();
  });

  it("rejects an incorrect current TOTP without replacing any recovery code", async () => {
    authenticatedMfaUser();
    mocks.verifyTotpCode.mockReturnValueOnce(false);

    await expect(regenerateRecoveryCodesAction(recoveryRegenerationFormData("000000"))).rejects.toThrow(
      "redirect:/settings/security?error=mfa_code",
    );

    expect(mocks.verifyTotpCode).toHaveBeenCalledWith("totp-secret", "000000");
    expect(mocks.userRecoveryCodeDeleteMany).not.toHaveBeenCalled();
    expect(mocks.userRecoveryCodeCreateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "mfa_recovery_codes_regeneration_failed",
    }));
    expect(JSON.stringify(mocks.writeAuditLog.mock.calls)).not.toContain("000000");
  });

  it("atomically replaces recovery codes only after a valid current TOTP", async () => {
    authenticatedMfaUser();
    const setCookie = vi.fn();
    mocks.cookies.mockResolvedValueOnce({ delete: vi.fn(), set: setCookie });
    const userMfaFactorUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const queryRaw = vi.fn().mockResolvedValue([{ id: "user-1" }]);
    const sessionFindFirst = vi.fn().mockResolvedValue({ id: "session-1" });
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      $queryRaw: queryRaw,
      userSession: { findFirst: sessionFindFirst },
      userMfaFactor: { updateMany: userMfaFactorUpdateMany },
      userRecoveryCode: { deleteMany: mocks.userRecoveryCodeDeleteMany, createMany: mocks.userRecoveryCodeCreateMany },
    }));

    await expect(regenerateRecoveryCodesAction(recoveryRegenerationFormData())).rejects.toThrow(
      "redirect:/settings/security?updated=recovery_regenerated",
    );

    expect(mocks.userRecoveryCodeDeleteMany).toHaveBeenCalledWith({ where: { userId: "user-1" } });
    expect(mocks.userRecoveryCodeCreateMany).toHaveBeenCalledWith({
      data: [
        { userId: "user-1", codeHash: "test-hash:recovery-code-1" },
        { userId: "user-1", codeHash: "test-hash:recovery-code-2" },
      ],
    });
    expect(userMfaFactorUpdateMany).toHaveBeenCalledWith({
      where: { id: "factor-1", userId: "user-1" },
      data: { lastUsedAt: expect.any(Date) },
    });
    // Under the User row lock, re-checking this session first.
    expect(queryRaw).toHaveBeenCalledOnce();
    expect(sessionFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "session-1", userId: "user-1", revokedAt: null }) }));
    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(setCookie).toHaveBeenCalledWith(
      "mfa_recovery_codes",
      JSON.stringify(["recovery-code-1", "recovery-code-2"]),
      expect.objectContaining({ httpOnly: true, maxAge: 600 }),
    );
    expect(JSON.stringify(mocks.writeAuditLog.mock.calls)).not.toContain("recovery-code-1");
  });
});

describe("vendor member management step-up (F-027)", () => {
  it.each([
    ["without a factor", null, null, "redirect:/mfa/setup?reason=step_up&next=%2Fsettings%2Fsecurity"],
    ["verified more than 15 minutes ago", { id: "factor-owner-1" }, new Date(Date.now() - 16 * 60_000), "redirect:/mfa/verify?reason=step_up&next=%2Fsettings%2Fsecurity"],
  ])("blocks every member mutation for an owner %s before any lookup", async (_label, mfaFactor, mfaVerifiedAt, destination) => {
    mocks.requireVendorOwner.mockResolvedValue({
      user: { id: "owner-1", mfaFactor }, session: { mfaVerifiedAt }, member: { role: "owner" }, vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-1" },
    });

    await expect(createVendorMemberAction(vendorMemberFormData({ role: "owner" }))).rejects.toThrow(destination);
    await expect(resendVendorMemberInvitationAction(resendVendorMemberInvitationFormData())).rejects.toThrow(destination);
    await expect(deactivateVendorMemberAction(deactivateVendorMemberFormData())).rejects.toThrow(destination);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
    expect(mocks.vendorMemberFindFirst).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });
});

describe("createVendorMemberAction (F-029 invitation flow)", () => {
  const created = (deliver: boolean) => ({
    invitationId: "invitation-1",
    token: "synthetic-invitation-token",
    expiresAt: new Date("2026-10-24T00:00:00.000Z"),
    deliver,
  });

  beforeEach(() => {
    mocks.requireVendorOwner.mockResolvedValue({
      user: { id: "owner-1", email: "owner@example.com", mfaFactor: { id: "factor-owner-1" } },
      session: { mfaVerifiedAt: new Date() },
      member: { role: "owner" },
      vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-1", name: "測試商家" },
    });
    mocks.createVendorMemberInvitation.mockResolvedValue(created(true));
    mocks.sendVendorMemberInvitationEmail.mockResolvedValue({ id: "email-1" });
    mocks.after.mockImplementation(() => undefined);
  });

  function deferredDelivery() {
    return mocks.after.mock.calls[0]?.[0] as () => Promise<void>;
  }

  it.each([
    ["an unknown address or another tenant's user", true],
    ["a platform administrator or suspended account", false],
  ])("answers %s with the same message and never touches memberships", async (_label, deliver) => {
    mocks.createVendorMemberInvitation.mockResolvedValue(created(deliver));

    await expect(createVendorMemberAction(vendorMemberFormData({ email: " Member@Example.com ", role: "owner" }))).rejects.toThrow(
      "redirect:/settings/security?updated=member_invited",
    );

    expect(mocks.createVendorMemberInvitation).toHaveBeenCalledWith(expect.anything(), {
      vendorId: "vendor-1", invitedByUserId: "owner-1", email: "member@example.com", name: "王小明", role: "owner",
    });
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.vendorMemberUpsert).not.toHaveBeenCalled();
    expect(mocks.userCreate).not.toHaveBeenCalled();
    // Delivery is deferred so response timing is the same for every branch.
    expect(mocks.sendVendorMemberInvitationEmail).not.toHaveBeenCalled();
    expect(mocks.after).toHaveBeenCalledOnce();
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      vendorId: "vendor-1", action: "invite_vendor_member", targetType: "VendorMemberInvitation", targetId: "invitation-1",
    }));
    expect(JSON.stringify(mocks.writeAuditLog.mock.calls)).not.toContain("synthetic-invitation-token");
  });

  it("e-mails an eligible invitee a single-use accept link after the response", async () => {
    await expect(createVendorMemberAction(vendorMemberFormData({ role: "support" }))).rejects.toThrow("updated=member_invited");
    await deferredDelivery()();

    expect(mocks.checkAccountRateLimit).toHaveBeenCalledWith("vendor_member_invitation_recipient", "member@example.com");
    expect(mocks.sendVendorMemberInvitationEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: "member@example.com",
      vendorName: "測試商家",
      role: "support",
      acceptUrl: expect.stringMatching(/\/invitations\/accept\?token=synthetic-invitation-token$/u),
    }));
  });

  it("never e-mails a platform administrator or suspended account and keeps the note platform-scoped", async () => {
    mocks.createVendorMemberInvitation.mockResolvedValue(created(false));
    await expect(createVendorMemberAction(vendorMemberFormData())).rejects.toThrow("updated=member_invited");
    mocks.writeAuditLog.mockClear();
    await deferredDelivery()();

    expect(mocks.sendVendorMemberInvitationEmail).not.toHaveBeenCalled();
    const [suppressed] = mocks.writeAuditLog.mock.calls[0] as [{ vendorId?: string | null; action: string }];
    expect(suppressed.action).toBe("vendor_member_invitation_suppressed");
    expect(suppressed.vendorId ?? null).toBeNull();
  });

  it("suppresses delivery when the recipient's cross-tenant limit is reached", async () => {
    await expect(createVendorMemberAction(vendorMemberFormData())).rejects.toThrow("updated=member_invited");
    mocks.checkAccountRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    await deferredDelivery()();

    expect(mocks.sendVendorMemberInvitationEmail).not.toHaveBeenCalled();
  });

  it("records a delivery failure without exposing it to the request", async () => {
    mocks.sendVendorMemberInvitationEmail.mockRejectedValueOnce(new Error("provider down"));
    await expect(createVendorMemberAction(vendorMemberFormData())).rejects.toThrow("updated=member_invited");
    await deferredDelivery()();

    expect(mocks.writeAuditLog).toHaveBeenLastCalledWith(expect.objectContaining({ action: "vendor_member_invitation_email_failed", targetId: "invitation-1" }));
  });

  it.each([
    [{ role: "platform_admin" }],
    [{ email: "not-an-email" }],
    [{ name: "" }],
  ])("rejects invalid input %j without creating an invitation", async (input) => {
    await expect(createVendorMemberAction(vendorMemberFormData(input))).rejects.toThrow("redirect:/settings/security?error=member_invalid");
    expect(mocks.createVendorMemberInvitation).not.toHaveBeenCalled();
  });

  it("does not invite the owner's own address", async () => {
    await expect(createVendorMemberAction(vendorMemberFormData({ email: "OWNER@example.com" }))).rejects.toThrow("error=self_invite");
    expect(mocks.createVendorMemberInvitation).not.toHaveBeenCalled();
  });

  it.each([[429, "member_invitation_rate_limited"], [503, "member_invitation_unavailable"]])(
    "stops before creating an invitation when the vendor limit answers %s",
    async (status, error) => {
      mocks.checkAccountRateLimit.mockResolvedValueOnce(new Response(null, { status }));
      await expect(createVendorMemberAction(vendorMemberFormData())).rejects.toThrow(`redirect:/settings/security?error=${error}`);
      expect(mocks.checkAccountRateLimit).toHaveBeenCalledWith("vendor_member_invitation_vendor", "vendor-1");
      expect(mocks.createVendorMemberInvitation).not.toHaveBeenCalled();
    },
  );
});

describe("revokeVendorMemberInvitationAction", () => {
  it("revokes only through the session vendor", async () => {
    mocks.revokeVendorMemberInvitation.mockResolvedValue(true);
    const formData = new FormData();
    formData.set("invitationId", "invitation-1");
    formData.set("vendorId", "foreign-vendor");

    await expect(revokeVendorMemberInvitationAction(formData)).rejects.toThrow("updated=member_invitation_revoked");
    expect(mocks.revokeVendorMemberInvitation).toHaveBeenCalledWith(expect.anything(), { vendorId: "vendor-1", invitationId: "invitation-1" });
  });

  it("reports another vendor's or a used invitation as not found", async () => {
    mocks.revokeVendorMemberInvitation.mockResolvedValue(false);
    const formData = new FormData();
    formData.set("invitationId", "invitation-foreign");

    await expect(revokeVendorMemberInvitationAction(formData)).rejects.toThrow("error=member_invitation_not_found");
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });
});

describe("resendVendorMemberInvitationAction", () => {
  const activeMember = {
    id: "member-2",
    vendorId: "vendor-1",
    userId: "user-2",
    role: "accountant",
    status: "active",
    user: { id: "user-2", email: "member@example.com", platformRole: "none" },
  };

  it("requires an owner after validating CSRF before looking up or emailing a member", async () => {
    mocks.requireVendorOwner.mockRejectedValueOnce(new Error("owner_required"));
    const formData = resendVendorMemberInvitationFormData();

    await expect(resendVendorMemberInvitationAction(formData)).rejects.toThrow("owner_required");

    expect(mocks.assertServerActionSecurity).toHaveBeenCalledWith(formData);
    expect(mocks.vendorMemberFindFirst).not.toHaveBeenCalled();
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.sendPasswordResetLink).not.toHaveBeenCalled();
  });

  it.each([
    ["a member belonging to another vendor", null],
    ["an inactive member", { ...activeMember, status: "inactive" }],
  ])("rejects %s without sending email", async (_description, member) => {
    mocks.vendorMemberFindFirst.mockResolvedValueOnce(member);

    await expect(resendVendorMemberInvitationAction(resendVendorMemberInvitationFormData())).rejects.toThrow(
      "redirect:/settings/security?error=member_invitation_resend_invalid",
    );

    expect(mocks.vendorMemberFindFirst).toHaveBeenCalledWith({
      where: { id: "member-2", vendorId: "vendor-1", status: "active" },
      include: { user: true },
    });
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.sendPasswordResetLink).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it("resends a one-time password setup email without changing the member or sessions", async () => {
    mocks.vendorMemberFindFirst.mockResolvedValueOnce(activeMember);

    await expect(resendVendorMemberInvitationAction(resendVendorMemberInvitationFormData())).rejects.toThrow(
      "redirect:/settings/security?updated=member_invitation_resent",
    );

    expect(mocks.checkRateLimit).toHaveBeenCalledWith(
      expect.any(Request),
      "vendor-member-invitation",
      5,
      60_000,
    );
    expect(mocks.sendPasswordResetLink).toHaveBeenCalledWith({
      email: activeMember.user.email,
      appUrl: process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:31023",
      ipAddress: "203.0.113.10",
      userAgent: "CelebrateDeal test",
    });
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "vendor_member_invitation_resent",
      targetId: activeMember.id,
      after: { email: activeMember.user.email, role: activeMember.role, status: activeMember.status },
    }));
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/settings/security");
    expect(mocks.redirect).toHaveBeenCalledWith("/settings/security?updated=member_invitation_resent");
    expect(mocks.revalidatePath.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.redirect.mock.invocationCallOrder[0],
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it("does not email or modify data when the invitation limit is exceeded", async () => {
    mocks.vendorMemberFindFirst.mockResolvedValueOnce(activeMember);
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));

    await expect(resendVendorMemberInvitationAction(resendVendorMemberInvitationFormData())).rejects.toThrow(
      "redirect:/settings/security?error=member_invitation_rate_limited",
    );

    expect(mocks.sendPasswordResetLink).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it("audits a failed resend without changing the member or sessions", async () => {
    mocks.vendorMemberFindFirst.mockResolvedValueOnce(activeMember);
    mocks.sendPasswordResetLink.mockRejectedValueOnce(new Error("email delivery failed"));

    await expect(resendVendorMemberInvitationAction(resendVendorMemberInvitationFormData())).rejects.toThrow(
      "redirect:/settings/security?error=member_invitation_resend_failed",
    );

    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "vendor_member_invitation_resend_email_failed",
      targetId: activeMember.id,
    }));
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });
});

describe("deactivateVendorMemberAction", () => {
  const activeMember = {
    id: "member-2",
    vendorId: "vendor-1",
    userId: "user-2",
    role: "accountant",
    status: "active",
    user: { id: "user-2", email: "member@example.com", platformRole: "none" },
  };

  it("deactivates another active member, revokes the vendor sessions, audits, revalidates, and redirects", async () => {
    const deactivatedMember = { ...activeMember, status: "inactive", deactivatedAt: new Date("2026-07-20T00:00:00.000Z") };
    mocks.vendorMemberFindFirst.mockResolvedValueOnce(activeMember);
    mocks.vendorMemberUpdate.mockResolvedValueOnce(deactivatedMember);
    mocks.userSessionUpdateMany.mockResolvedValueOnce({ count: 2 });
    // The account keeps another active membership elsewhere.
    mocks.vendorMemberCount.mockResolvedValueOnce(1);
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      vendorMember: { update: mocks.vendorMemberUpdate, count: mocks.vendorMemberCount },
      userSession: { updateMany: mocks.userSessionUpdateMany },
    }));
    const formData = deactivateVendorMemberFormData();

    await expect(deactivateVendorMemberAction(formData)).rejects.toThrow(
      "redirect:/settings/security?updated=member_deactivated",
    );

    expect(mocks.assertServerActionSecurity).toHaveBeenCalledWith(formData);
    expect(mocks.requireVendorOwner).toHaveBeenCalledOnce();
    expect(mocks.vendorMemberFindFirst).toHaveBeenCalledWith({
      where: { id: activeMember.id, vendorId: "vendor-1" },
      include: { user: true },
    });
    expect(mocks.vendorMemberUpdate).toHaveBeenCalledWith({
      where: {
        id: activeMember.id,
        vendorId: "vendor-1",
        status: "active",
        role: activeMember.role,
      },
      data: { status: "inactive", deactivatedAt: expect.any(Date) },
    });
    expect(mocks.userSessionUpdateMany).toHaveBeenCalledWith({
      where: { userId: activeMember.userId, vendorId: "vendor-1", revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(mocks.writeAuditLog).toHaveBeenCalledWith({
      vendorId: "vendor-1",
      actorId: "owner-1",
      actorLabel: "owner",
      action: "deactivate_vendor_member",
      targetType: "VendorMember",
      targetId: activeMember.id,
      before: activeMember,
      after: deactivatedMember,
    });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/settings/security");
    expect(mocks.redirect).toHaveBeenCalledWith("/settings/security?updated=member_deactivated");
    expect(mocks.revalidatePath.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.redirect.mock.invocationCallOrder[0],
    );
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "Serializable",
    });
  });

  it("revokes every session of an account left without any active membership", async () => {
    mocks.vendorMemberFindFirst.mockResolvedValueOnce({ ...activeMember, role: "partner" });
    mocks.vendorMemberUpdate.mockResolvedValueOnce({ ...activeMember, role: "partner", status: "inactive" });
    mocks.vendorMemberCount.mockResolvedValueOnce(0);
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      vendorMember: { update: mocks.vendorMemberUpdate, count: mocks.vendorMemberCount },
      userSession: { updateMany: mocks.userSessionUpdateMany },
    }));

    await expect(deactivateVendorMemberAction(deactivateVendorMemberFormData())).rejects.toThrow("redirect:/settings/security?updated=member_deactivated");
    expect(mocks.vendorMemberCount).toHaveBeenCalledWith({ where: { userId: activeMember.userId, status: "active", id: { not: activeMember.id } } });
    expect(mocks.userSessionUpdateMany).toHaveBeenCalledWith({
      where: { userId: activeMember.userId, revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
  });

  it("does not write data when the member is not found", async () => {
    mocks.vendorMemberFindFirst.mockResolvedValueOnce(null);

    await expect(deactivateVendorMemberAction(deactivateVendorMemberFormData())).rejects.toThrow(
      "redirect:/settings/security?error=member_not_found",
    );

    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.vendorMemberUpdate).not.toHaveBeenCalled();
    expect(mocks.userSessionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("rejects an unconfirmed deactivation without changing the member, sessions, or audit log", async () => {
    mocks.vendorMemberFindFirst.mockResolvedValueOnce(activeMember);

    await expect(deactivateVendorMemberAction(deactivateVendorMemberFormData(activeMember.id, ""))).rejects.toThrow(
      "redirect:/settings/security?error=member_confirmation",
    );

    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.vendorMemberUpdate).not.toHaveBeenCalled();
    expect(mocks.userSessionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("does not write data when the owner attempts to deactivate themself", async () => {
    mocks.vendorMemberFindFirst.mockResolvedValueOnce({
      ...activeMember,
      id: "member-owner",
      userId: "owner-1",
      user: { id: "owner-1", email: "owner@example.com", platformRole: "none" },
    });

    await expect(deactivateVendorMemberAction(deactivateVendorMemberFormData("member-owner"))).rejects.toThrow(
      "redirect:/settings/security?error=self_deactivate",
    );

    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.vendorMemberUpdate).not.toHaveBeenCalled();
    expect(mocks.userSessionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("does not write data when deactivating the last active owner", async () => {
    mocks.vendorMemberFindFirst.mockResolvedValueOnce({ ...activeMember, role: "owner" });
    mocks.vendorMemberCount.mockResolvedValueOnce(0);
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      vendorMember: {
        count: mocks.vendorMemberCount,
        update: mocks.vendorMemberUpdate,
      },
      userSession: { updateMany: mocks.userSessionUpdateMany },
    }));

    await expect(deactivateVendorMemberAction(deactivateVendorMemberFormData())).rejects.toThrow(
      "redirect:/settings/security?error=last_owner",
    );

    expect(mocks.vendorMemberCount).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-1",
        role: "owner",
        status: "active",
        id: { not: activeMember.id },
      },
    });
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "Serializable",
    });
    expect(mocks.vendorMemberUpdate).not.toHaveBeenCalled();
    expect(mocks.userSessionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("fails closed when concurrent owner changes cause a serializable transaction conflict", async () => {
    mocks.vendorMemberFindFirst.mockResolvedValueOnce({ ...activeMember, role: "owner" });
    mocks.transaction.mockRejectedValueOnce(Object.assign(new Error("serialization conflict"), { code: "P2034" }));

    await expect(deactivateVendorMemberAction(deactivateVendorMemberFormData())).rejects.toThrow(
      "redirect:/settings/security?error=last_owner",
    );

    expect(mocks.vendorMemberUpdate).not.toHaveBeenCalled();
    expect(mocks.userSessionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });
});

describe("/settings/security member invitation controls", () => {
  it("renders resend controls only for an owner's active, non-self members", async () => {
    const activeMember = {
      id: "member-2",
      vendorId: "vendor-1",
      userId: "user-2",
      role: "accountant",
      status: "active",
      user: { id: "user-2", email: "member@example.com", platformRole: "none" },
    };
    mocks.requireAuth.mockResolvedValueOnce({
      user: { id: "owner-1", email: "owner@example.com", mfaFactor: { lastUsedAt: null }, recoveryCodes: [] },
      vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-1" },
      member: { role: "owner" },
      session: { id: "session-1" },
      isMfaVerified: false,
    });
    mocks.cookies.mockResolvedValueOnce({ get: vi.fn() });
    mocks.vendorMemberFindMany.mockResolvedValueOnce([
      { ...activeMember, user: { ...activeMember.user, name: "可重寄成員" } },
      { ...activeMember, id: "member-self", userId: "owner-1", user: { id: "owner-1", email: "owner@example.com", name: "Owner", platformRole: "none" } },
      { ...activeMember, id: "member-inactive", status: "inactive", user: { ...activeMember.user, name: "停用成員" } },
    ]);

    const page = await SecuritySettingsPage({ searchParams: Promise.resolve({ updated: "member", error: "member_invitation_resend_failed" }) });
    const resendActions = formActions(page).filter((action) => action === resendVendorMemberInvitationAction);
    const actionButtons = elementsOfType(page, FormSubmitButton);
    const pendingLabels = actionButtons.map((button) => button.props.pendingChildren);
    const recoveryButton = actionButtons.find((button) => button.props.pendingChildren === "重新產生中…");
    const paragraphs = elementsOfType(page, "p");

    expect(resendActions).toHaveLength(1);
    expect(pendingLabels).toEqual(expect.arrayContaining(["重新產生中…", "重寄中…", "寄送中…"]));
    expect(recoveryButton?.props.confirmMessage).toBe("重新產生後，舊 recovery codes 會立即失效。確定繼續？");
    expect(elementsOfType(page, "button")).toHaveLength(0);
    expect(paragraphs.some((paragraph) => paragraph.props.role === "status" && paragraph.props["aria-live"] === "polite")).toBe(true);
    expect(paragraphs.some((paragraph) => paragraph.props.role === "alert")).toBe(true);
    const passwordFields = elementsOfType(page, Field).filter((field) => field.props.name === "password" || field.props.name === "confirmPassword");
    expect(passwordFields.map((field) => [field.props.name, field.props.minLength, field.props.maxLength])).toEqual([
      ["password", 8, 128],
      ["confirmPassword", 8, 128],
    ]);
    expect(passwordFields[0]?.props.hint).toBe("至少 8 個字元，可以用一句好記的話。");
  });
});

describe("message template actions", () => {
  function templateFormData() {
    const formData = new FormData();
    formData.set("name", " 開播提醒 ");
    formData.set("channel", "email");
    formData.set("trigger", "live_reminder");
    formData.set("subject", " {{live_title}} 即將開始 ");
    formData.set("body", "嗨 {{name}}，直播即將開始。\n{{unsubscribe_url}}");
    formData.set("isActive", "on");
    return formData;
  }

  it("creates a normalized current-vendor email template and audits only safe metadata", async () => {
    const formData = templateFormData();

    await expect(upsertTemplateAction(initialMessageTemplateActionState, formData)).rejects.toThrow("redirect:/messages/templates");

    expect(mocks.messageTemplateCreate).toHaveBeenCalledWith({
      data: {
        vendorId: "vendor-1",
        name: "開播提醒",
        channel: "email",
        trigger: "live_reminder",
        subject: "{{live_title}} 即將開始",
        body: "嗨 {{name}}，直播即將開始。\n{{unsubscribe_url}}",
        isActive: true,
      },
    });
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      vendorId: "vendor-1",
      actorId: "manager-user-1",
      actorLabel: "admin",
      action: "message_template_created",
      targetId: "template-new",
      after: {
        name: "開播提醒",
        channel: "email",
        trigger: "live_reminder",
        isActive: true,
        hasSubject: true,
        bodyLength: 38,
      },
    }));
    expect(JSON.stringify(mocks.writeAuditLog.mock.calls)).not.toContain("直播即將開始");
  });

  it.each([
    ["an unavailable SMS channel", "channel", "sms"],
    ["an unknown trigger", "trigger", "provider_magic"],
    ["an unknown variable", "body", "{{provider_secret}}"],
    ["a missing email subject", "subject", ""],
  ])("rejects %s before persistence", async (_label, field, value) => {
    const formData = templateFormData();
    formData.set(field, value);

    const result = await upsertTemplateAction(initialMessageTemplateActionState, formData);

    expect(result).toEqual({
      status: "error",
      error: "invalid_template",
      draft: expect.objectContaining({ [field]: value }),
      expectedUpdatedAt: null,
      version: 1,
    });

    expect(mocks.messageTemplateCreate).not.toHaveBeenCalled();
    expect(mocks.messageTemplateUpdate).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("tenant-scopes template updates and recovers from a stale identifier", async () => {
    mocks.messageTemplateUpdate.mockRejectedValueOnce(Object.assign(new Error("missing template"), { code: "P2025" }));
    mocks.messageTemplateFindFirst.mockResolvedValueOnce(null);
    const formData = templateFormData();
    formData.set("id", "stale-template");
    formData.set("expectedUpdatedAt", "2026-08-09T03:00:00.000Z");

    const result = await upsertTemplateAction(initialMessageTemplateActionState, formData);

    expect(result).toEqual({
      status: "error",
      error: "missing_template",
      draft: expect.objectContaining({
        name: " 開播提醒 ",
        body: "嗨 {{name}}，直播即將開始。\n{{unsubscribe_url}}",
      }),
      expectedUpdatedAt: null,
      version: 1,
    });

    expect(mocks.messageTemplateUpdate).toHaveBeenCalledWith({
      where: { id: "stale-template", vendorId: "vendor-1", updatedAt: new Date("2026-08-09T03:00:00.000Z") },
      data: expect.objectContaining({ channel: "email" }),
    });
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("preserves a stale-tab draft and advances the explicit version claim before overwrite", async () => {
    const currentUpdatedAt = new Date("2026-08-09T04:00:00.000Z");
    mocks.messageTemplateUpdate.mockRejectedValueOnce(Object.assign(new Error("stale template"), { code: "P2025" }));
    mocks.messageTemplateFindFirst.mockResolvedValueOnce({ updatedAt: currentUpdatedAt });
    const formData = templateFormData();
    formData.set("id", "template-1");
    formData.set("expectedUpdatedAt", "2026-08-09T03:00:00.000Z");
    formData.set("body", "舊分頁但不可消失的內容 {{unsubscribe_url}}");

    const result = await upsertTemplateAction(initialMessageTemplateActionState, formData);

    expect(result).toEqual({
      status: "error",
      error: "conflict",
      draft: expect.objectContaining({ body: "舊分頁但不可消失的內容 {{unsubscribe_url}}" }),
      expectedUpdatedAt: currentUpdatedAt.toISOString(),
      version: 1,
    });
    expect(mocks.messageTemplateFindFirst).toHaveBeenCalledWith({
      where: { id: "template-1", vendorId: "vendor-1" },
      select: { updatedAt: true },
    });
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("updates a reminder template and queues every linked live in the same transaction", async () => {
    const updatedAt = new Date("2026-08-09T03:00:00.000Z");
    mocks.messageTemplateUpdate.mockResolvedValue({
      id: "template-1",
      vendorId: "vendor-1",
      name: "開播提醒",
      channel: "email",
      trigger: "live_reminder",
      subject: "{{live_title}} 即將開始",
      body: "嗨 {{name}}，直播即將開始。\n{{unsubscribe_url}}",
      isActive: true,
      updatedAt,
    });
    mocks.liveFindMany.mockResolvedValue([{
      id: "live-1",
      title: "租戶限定直播",
      status: "scheduled",
      scheduledAt: new Date("2026-08-10T04:00:00.000Z"),
      liveReminderOffsetMinutes: 60,
    }]);
    const formData = templateFormData();
    formData.set("id", "template-1");
    formData.set("expectedUpdatedAt", "2026-08-09T02:00:00.000Z");

    await expect(upsertTemplateAction(initialMessageTemplateActionState, formData)).rejects.toThrow(
      "redirect:/messages/templates?notice=reminders_reconciling",
    );

    expect(mocks.liveFindMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", liveReminderTemplateId: "template-1" },
      select: expect.objectContaining({
        id: true, slug: true, title: true, status: true, scheduledAt: true, liveReminderOffsetMinutes: true,
        isEvergreen: true, evergreenScheduleMode: true, video: { select: { durationSec: true } },
      }),
    });
    expect(mocks.queueLiveReminderReconciliation).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ liveId: "live-1", liveTitle: "租戶限定直播", template: expect.objectContaining({ updatedAt }) }),
    );
  });

  it("creates a post-live follow-up template with safe audit metadata", async () => {
    const formData = templateFormData();
    formData.set("trigger", "post_live_followup");
    formData.set("name", " 課後通知 ");
    formData.set("subject", " {{live_title}} 課後資源 ");

    await expect(upsertTemplateAction(initialMessageTemplateActionState, formData)).rejects.toThrow("redirect:/messages/templates");

    expect(mocks.messageTemplateCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        vendorId: "vendor-1",
        name: "課後通知",
        trigger: "post_live_followup",
      }),
    });
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "message_template_created",
      after: expect.objectContaining({
        name: "課後通知",
        trigger: "post_live_followup",
        hasSubject: true,
        bodyLength: expect.any(Number),
      }),
    }));
    const auditAfter = mocks.writeAuditLog.mock.calls[0]?.[0]?.after as Record<string, unknown>;
    expect(auditAfter).not.toHaveProperty("subject");
    expect(auditAfter).not.toHaveProperty("body");
  });

  it("updates a post-live follow-up template without queuing live reminder reconciliation", async () => {
    const updatedAt = new Date("2026-08-09T05:00:00.000Z");
    mocks.messageTemplateUpdate.mockResolvedValue({
      id: "template-1",
      vendorId: "vendor-1",
      name: "課後通知",
      channel: "email",
      trigger: "post_live_followup",
      subject: "{{live_title}} 課後資源",
      body: "嗨 {{name}}，課後資源在這裡。{{unsubscribe_url}}",
      isActive: true,
      updatedAt,
    });
    mocks.liveFindMany.mockResolvedValue([]);
    const formData = templateFormData();
    formData.set("id", "template-1");
    formData.set("expectedUpdatedAt", "2026-08-09T04:00:00.000Z");
    formData.set("trigger", "post_live_followup");
    formData.set("name", "課後通知");

    await expect(upsertTemplateAction(initialMessageTemplateActionState, formData)).rejects.toThrow("redirect:/messages/templates");

    expect(mocks.messageTemplateUpdate).toHaveBeenCalledWith({
      where: { id: "template-1", vendorId: "vendor-1", updatedAt: new Date("2026-08-09T04:00:00.000Z") },
      data: expect.objectContaining({ trigger: "post_live_followup" }),
    });
    // A non-sequence trigger is checked against active sequence steps of this vendor only.
    expect(mocks.emailSequenceStepFindFirst).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", messageTemplateId: "template-1", isActive: true, sequence: { is: { vendorId: "vendor-1", status: "active" } } },
      select: { id: true },
    });
    expect(mocks.queueLiveReminderReconciliation).not.toHaveBeenCalled();
    expect(mocks.createLiveReminderReconciliationSnapshot).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "message_template_updated",
      after: expect.objectContaining({ trigger: "post_live_followup" }),
    }));
    const auditAfter = mocks.writeAuditLog.mock.calls[0]?.[0]?.after as Record<string, unknown>;
    expect(auditAfter).not.toHaveProperty("subject");
    expect(auditAfter).not.toHaveProperty("body");
  });
});

describe("interaction role actions", () => {
  function interactionRoleFormData() {
    const formData = new FormData();
    formData.set("name", "  直播小編  ");
    formData.set("avatarUrl", "https://api.dicebear.com/9.x/bottts-neutral/svg?seed=editor-purple");
    formData.set("label", "官方角色");
    formData.set("roleType", "official");
    formData.set("tone", "  親切、清楚  ");
    formData.set("isActive", "on");
    return formData;
  }

  it("normalizes, tenant-scopes, and audits a new interaction role", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    const formData = interactionRoleFormData();

    await expect(upsertInteractionRoleAction(formData)).rejects.toThrow("redirect:/interaction-roles");

    expect(mocks.interactionRoleCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        vendorId: "vendor-1",
        name: "直播小編",
        label: "官方角色",
        roleType: "official",
        tone: "親切、清楚",
        isActive: true,
        isScheduled: false,
      }),
    });
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      vendorId: "vendor-1",
      actorId: "manager-user-1",
      actorLabel: "admin",
      action: "interaction_role_created",
      targetId: "role-new",
      after: { roleType: "official", isActive: true, isScheduled: false, hasAvatar: true },
    }));
    const auditAfter = (mocks.writeAuditLog.mock.calls[0]?.[0] as { after?: Record<string, unknown> }).after;
    expect(auditAfter).not.toHaveProperty("name");
    expect(auditAfter).not.toHaveProperty("label");
    expect(auditAfter).not.toHaveProperty("tone");
    expect(auditAfter).not.toHaveProperty("avatarUrl");
    expect(auditAfter).not.toHaveProperty("avatarAssetId");
  });

  it("rejects a non-canonical preset without redirecting the state action", async () => {
    const formData = interactionRoleFormData();
    formData.set("avatarMode", "preset");
    formData.set("avatarUrl", "https://cdn.example.test/not-a-preset.svg");

    const result = await upsertInteractionRoleActionState({} as InteractionRoleActionState, formData);

    expect(result).toEqual(expect.objectContaining({
      status: "error",
      values: expect.objectContaining({ avatarUrl: "https://cdn.example.test/not-a-preset.svg", avatarMode: "preset" }),
    }));
    expect(mocks.interactionRoleCreate).not.toHaveBeenCalled();
    expect(mocks.redirect).not.toHaveBeenCalled();
  });

  it("rejects a legacy explicit preset with a non-canonical URL", async () => {
    const formData = interactionRoleFormData();
    formData.set("avatarMode", "preset");
    formData.set("avatarUrl", "https://cdn.example.test/not-a-preset.svg");

    await expect(upsertInteractionRoleAction(formData)).rejects.toThrow(
      "redirect:/interaction-roles/new?error=invalid_role",
    );

    expect(mocks.imageAssetFindFirst).not.toHaveBeenCalled();
    expect(mocks.interactionRoleCreate).not.toHaveBeenCalled();
    expect(mocks.interactionRoleUpdate).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("rejects an unsupported custom upload phase before resolving an asset", async () => {
    const formData = interactionRoleFormData();
    formData.set("avatarMode", "custom");
    formData.set("avatarAssetId", "asset-1");
    formData.set("avatarUploadPhase", "uploading");

    const result = await upsertInteractionRoleActionState({} as InteractionRoleActionState, formData);

    expect(result.status).toBe("error");
    expect(mocks.imageAssetFindFirst).not.toHaveBeenCalled();
    expect(mocks.interactionRoleCreate).not.toHaveBeenCalled();
  });

  it("returns a state error for an uploading custom avatar without an asset", async () => {
    const formData = interactionRoleFormData();
    formData.set("avatarMode", "custom");
    formData.set("avatarUploadPhase", "uploading");
    formData.delete("avatarAssetId");
    formData.delete("avatarUrl");

    const result = await upsertInteractionRoleActionState({} as InteractionRoleActionState, formData);

    expect(result.status).toBe("error");
    expect(mocks.imageAssetFindFirst).not.toHaveBeenCalled();
    expect(mocks.interactionRoleCreate).not.toHaveBeenCalled();
    expect(mocks.interactionRoleUpdate).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("returns a state error for a successful custom upload without an asset or safe fallback", async () => {
    const formData = interactionRoleFormData();
    formData.set("avatarMode", "custom");
    formData.set("avatarUploadPhase", "success");
    formData.delete("avatarAssetId");
    formData.delete("avatarUrl");

    const result = await upsertInteractionRoleActionState({} as InteractionRoleActionState, formData);

    expect(result.status).toBe("error");
    expect(mocks.imageAssetFindFirst).not.toHaveBeenCalled();
    expect(mocks.interactionRoleCreate).not.toHaveBeenCalled();
    expect(mocks.interactionRoleUpdate).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("uses the tenant-ready asset publicUrl before the submitted URL", async () => {
    mocks.imageAssetFindFirst.mockResolvedValueOnce({ id: "asset-1", publicUrl: "https://cdn.example.test/ready-avatar.svg" });
    const formData = interactionRoleFormData();
    formData.set("avatarMode", "custom");
    formData.set("avatarAssetId", "asset-1");
    formData.set("avatarUploadPhase", "success");
    formData.set("avatarUrl", "javascript:alert(1)");

    await expect(upsertInteractionRoleActionState({} as InteractionRoleActionState, formData)).rejects.toThrow(
      "redirect:/interaction-roles",
    );

    expect(mocks.imageAssetFindFirst).toHaveBeenCalledWith({
      where: { id: "asset-1", vendorId: "vendor-1", status: "ready" },
      select: { id: true, publicUrl: true },
    });
    expect(mocks.interactionRoleCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ avatarUrl: "https://cdn.example.test/ready-avatar.svg" }),
    });
  });

  it("returns a safe state error for a missing tenant asset and preserves no unsafe URL", async () => {
    mocks.imageAssetFindFirst.mockResolvedValueOnce(null);
    const formData = interactionRoleFormData();
    formData.set("avatarMode", "custom");
    formData.set("avatarAssetId", "asset-foreign");
    formData.set("avatarUploadPhase", "success");
    formData.set("avatarUrl", "javascript:alert(1)");

    const result = await upsertInteractionRoleActionState({} as InteractionRoleActionState, formData);

    expect(result).toEqual(expect.objectContaining({
      status: "error",
      values: expect.objectContaining({ avatarUrl: "", avatarAssetId: "asset-foreign" }),
    }));
    expect(mocks.interactionRoleCreate).not.toHaveBeenCalled();
    expect(mocks.redirect).not.toHaveBeenCalled();
  });

  it("rethrows infrastructure failures while resolving a custom asset", async () => {
    mocks.imageAssetFindFirst.mockRejectedValueOnce(new Error("image asset database unavailable"));
    const formData = interactionRoleFormData();
    formData.set("avatarMode", "custom");
    formData.set("avatarAssetId", "asset-1");
    formData.set("avatarUploadPhase", "success");

    await expect(upsertInteractionRoleActionState({} as InteractionRoleActionState, formData)).rejects.toThrow(
      "image asset database unavailable",
    );
    expect(mocks.redirect).not.toHaveBeenCalled();
  });

  it("allows a safe custom URL when no asset is submitted", async () => {
    const formData = interactionRoleFormData();
    formData.set("avatarMode", "custom");
    formData.set("avatarUrl", "https://cdn.example.test/custom-avatar.svg");

    await expect(upsertInteractionRoleActionState({} as InteractionRoleActionState, formData)).rejects.toThrow(
      "redirect:/interaction-roles",
    );

    expect(mocks.imageAssetFindFirst).not.toHaveBeenCalled();
    expect(mocks.interactionRoleCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ avatarUrl: "https://cdn.example.test/custom-avatar.svg" }),
    });
  });

  it.each([
    ["unsupported role type", "roleType", "fake_viewer"],
    ["unsafe avatar", "avatarUrl", "javascript:alert(1)"],
    ["empty name", "name", ""],
  ])("rejects %s before persistence", async (_label, field, value) => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    const formData = interactionRoleFormData();
    formData.set(field, value);

    await expect(upsertInteractionRoleAction(formData)).rejects.toThrow(
      "redirect:/interaction-roles/new?error=invalid_role",
    );

    expect(mocks.interactionRoleCreate).not.toHaveBeenCalled();
    expect(mocks.interactionRoleUpdate).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("updates only a current-vendor role and records the resulting state", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    const formData = interactionRoleFormData();
    formData.set("id", "role-1");
    formData.delete("isActive");

    await expect(upsertInteractionRoleAction(formData)).rejects.toThrow("redirect:/interaction-roles");

    expect(mocks.interactionRoleUpdate).toHaveBeenCalledWith({
      where: { id: "role-1", vendorId: "vendor-1" },
      data: expect.objectContaining({ isActive: false }),
    });
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "interaction_role_updated",
      targetId: "role-1",
    }));
  });

  it("round-trips an audience role with a scheduled marker on create", async () => {
    const formData = interactionRoleFormData();
    formData.set("roleType", "audience");
    formData.set("label", "一般觀眾");
    formData.set("isScheduled", "on");

    await expect(upsertInteractionRoleAction(formData)).rejects.toThrow("redirect:/interaction-roles");

    expect(mocks.interactionRoleCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ roleType: "audience", isScheduled: true }),
    });
  });

  it("round-trips an audience role with a scheduled marker on update", async () => {
    const formData = interactionRoleFormData();
    formData.set("id", "role-1");
    formData.set("roleType", "audience");
    formData.set("isScheduled", "on");

    await expect(upsertInteractionRoleAction(formData)).rejects.toThrow("redirect:/interaction-roles");

    expect(mocks.interactionRoleUpdate).toHaveBeenCalledWith({
      where: { id: "role-1", vendorId: "vendor-1" },
      data: expect.objectContaining({ roleType: "audience", isScheduled: true }),
    });
  });

  it.each(["ai_host", "system_assistant", "support"])("rejects legacy role type %s on a new write", async (roleType) => {
    const formData = interactionRoleFormData();
    formData.set("roleType", roleType);

    await expect(upsertInteractionRoleAction(formData)).rejects.toThrow(
      "redirect:/interaction-roles/new?error=invalid_role",
    );

    expect(mocks.interactionRoleCreate).not.toHaveBeenCalled();
    expect(mocks.interactionRoleUpdate).not.toHaveBeenCalled();
  });

  it("retains the scheduled checkbox value when the state action rejects a role", async () => {
    const formData = interactionRoleFormData();
    formData.set("roleType", "legacy_role");
    formData.set("isScheduled", "on");

    const result = await upsertInteractionRoleActionState({} as InteractionRoleActionState, formData);

    expect(result).toEqual(expect.objectContaining({
      status: "error",
      values: expect.objectContaining({ roleType: "legacy_role", isScheduled: true }),
    }));
    expect(mocks.interactionRoleCreate).not.toHaveBeenCalled();
  });

  it("recovers when an edited role disappeared or belongs to another vendor", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.interactionRoleUpdate.mockRejectedValueOnce(Object.assign(new Error("missing role"), { code: "P2025" }));
    const formData = interactionRoleFormData();
    formData.set("id", "stale-role");

    await expect(upsertInteractionRoleAction(formData)).rejects.toThrow(
      "redirect:/interaction-roles/new?error=missing_role",
    );

    expect(mocks.interactionRoleUpdate).toHaveBeenCalledWith({
      where: { id: "stale-role", vendorId: "vendor-1" },
      data: expect.anything(),
    });
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("tenant-scopes and audits deletion without exposing avatar data", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    const formData = new FormData();
    formData.set("id", "role-1");

    await expect(deleteInteractionRoleAction(formData)).rejects.toThrow("redirect:/interaction-roles/new");

    expect(mocks.interactionRoleDelete).toHaveBeenCalledWith({ where: { id: "role-1", vendorId: "vendor-1" } });
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "interaction_role_deleted",
      targetId: "role-1",
      before: expect.not.objectContaining({ avatarUrl: expect.anything() }),
    }));
  });

  it("recovers when a role delete target disappeared or belongs to another vendor", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.interactionRoleDelete.mockRejectedValueOnce(Object.assign(new Error("missing role"), { code: "P2025" }));
    const formData = new FormData();
    formData.set("id", "stale-role");

    await expect(deleteInteractionRoleAction(formData)).rejects.toThrow(
      "redirect:/interaction-roles/new?error=missing_role",
    );

    expect(mocks.interactionRoleDelete).toHaveBeenCalledWith({ where: { id: "stale-role", vendorId: "vendor-1" } });
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });
});

describe("importSystemRolesAction", () => {
  it("validates CSRF and the vendor, then imports only system roles that do not already exist", async () => {
    const formData = new FormData();
    const existingNames = ["開場 AI 主持人", "客服 Q&A 助手"];
    mocks.requireVendorManagerContext.mockResolvedValue({
      auth: { user: { id: "manager-9" }, member: { role: "admin" } },
      vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-9" },
    });
    mocks.interactionRoleFindMany.mockResolvedValue(existingNames.map((name) => ({ name })));
    mocks.interactionRoleCreateMany.mockResolvedValueOnce({ count: 8 });

    await expect(importSystemRolesAction(formData)).rejects.toThrow("redirect:/interaction-roles");

    expect(mocks.assertServerActionSecurity).toHaveBeenCalledWith(formData);
    expect(mocks.requireVendorManagerContext).toHaveBeenCalledOnce();
    expect(mocks.interactionRoleFindMany).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-9",
        name: { in: expect.arrayContaining(existingNames) },
      },
      select: { name: true },
    });
    expect(mocks.interactionRoleCreateMany).toHaveBeenCalledWith({
      data: expect.arrayContaining([
        expect.objectContaining({ name: "官方商品顧問", vendorId: "vendor-9", roleType: "official", isActive: true, isScheduled: true }),
        expect.objectContaining({ name: "優惠提醒助手", vendorId: "vendor-9", roleType: "official", isActive: true, isScheduled: true }),
        expect.objectContaining({ name: "保養知識顧問", vendorId: "vendor-9", roleType: "official", isActive: true, isScheduled: true }),
        expect.objectContaining({ name: "成交節奏助手", vendorId: "vendor-9", roleType: "official", isActive: true, isScheduled: true }),
        expect.objectContaining({ name: "直播小編", vendorId: "vendor-9", roleType: "official", isActive: true, isScheduled: true }),
        expect.objectContaining({ name: "提醒通知助手", vendorId: "vendor-9", roleType: "official", isActive: true, isScheduled: true }),
        expect.objectContaining({ name: "售後關懷助手", vendorId: "vendor-9", roleType: "official", isActive: true, isScheduled: true }),
        expect.objectContaining({ name: "限時活動主持", vendorId: "vendor-9", roleType: "official", isActive: true, isScheduled: true }),
      ]),
    });
    const [[{ data: createdRoles }]] = mocks.interactionRoleCreateMany.mock.calls;
    expect(createdRoles).toHaveLength(8);
    expect(createdRoles).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "開場 AI 主持人" }),
      expect.objectContaining({ name: "客服 Q&A 助手" }),
    ]));
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/interaction-roles");
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "interaction_role_library_imported",
      after: { requestedCount: 10, importedCount: 8 },
    }));
    const [[auditEntry]] = mocks.writeAuditLog.mock.calls;
    expect(auditEntry.after).toEqual({ requestedCount: 10, importedCount: 8 });
    expect(auditEntry.after).not.toHaveProperty("avatarUrl");
    expect(auditEntry.after).not.toHaveProperty("tone");
    expect(mocks.redirect).toHaveBeenCalledWith("/interaction-roles");
    expect(mocks.revalidatePath.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.redirect.mock.invocationCallOrder[0],
    );
  });

  it("treats the renamed opening host and its legacy name as the same role, scoped to the current vendor", async () => {
    mocks.requireVendorManagerContext.mockResolvedValue({
      auth: { user: { id: "manager-1" }, member: { role: "admin" } },
      vendor: { betaFeatureGrants: [], id: "vendor-A" },
    });
    mocks.interactionRoleFindMany.mockResolvedValue([{ name: "開場自動主持" }]);
    mocks.interactionRoleCreateMany.mockResolvedValueOnce({ count: 9 });

    await expect(importSystemRolesAction(new FormData())).rejects.toThrow("redirect:/interaction-roles");

    const [[query]] = mocks.interactionRoleFindMany.mock.calls.slice(-1);
    expect(query.where.vendorId).toBe("vendor-A");
    expect(query.where.name.in).toEqual(expect.arrayContaining(["開場自動主持", "開場 AI 主持人"]));
    const [[{ data }]] = mocks.interactionRoleCreateMany.mock.calls.slice(-1);
    expect(data).toHaveLength(9);
    expect(data).not.toEqual(expect.arrayContaining([expect.objectContaining({ name: "開場自動主持" })]));
    expect(data.every((role: Record<string, unknown>) => role.vendorId === "vendor-A" && !("legacyNames" in role))).toBe(true);
  });

  it("creates the renamed opening host for a vendor that has neither name", async () => {
    mocks.requireVendorManagerContext.mockResolvedValue({
      auth: { user: { id: "manager-2" }, member: { role: "admin" } },
      vendor: { betaFeatureGrants: [], id: "vendor-B" },
    });
    mocks.interactionRoleFindMany.mockResolvedValue([]);
    mocks.interactionRoleCreateMany.mockResolvedValueOnce({ count: 10 });

    await expect(importSystemRolesAction(new FormData())).rejects.toThrow("redirect:/interaction-roles");

    const [[{ data }]] = mocks.interactionRoleCreateMany.mock.calls.slice(-1);
    expect(data).toEqual(expect.arrayContaining([expect.objectContaining({ name: "開場自動主持", vendorId: "vendor-B" })]));
  });

  it("does not create duplicate roles when the entire system library already exists", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.interactionRoleFindMany.mockResolvedValue([
      "開場 AI 主持人",
      "官方商品顧問",
      "優惠提醒助手",
      "客服 Q&A 助手",
      "保養知識顧問",
      "成交節奏助手",
      "直播小編",
      "提醒通知助手",
      "售後關懷助手",
      "限時活動主持",
    ].map((name) => ({ name })));

    await expect(importSystemRolesAction(new FormData())).rejects.toThrow("redirect:/interaction-roles");

    expect(mocks.interactionRoleCreateMany).toHaveBeenCalledWith({ data: [] });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/interaction-roles");
    expect(mocks.redirect).toHaveBeenCalledWith("/interaction-roles");
  });
});

describe("upsertInteractionScriptAction", () => {
  it("stores role and product references only after current-vendor verification", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.interactionRoleFindMany.mockResolvedValue([scheduledInteractionRoleRecord()]);
    mocks.productFindMany.mockResolvedValue([{ id: "product-1" }]);
    const formData = interactionScriptFormData("10");
    formData.set("roleId", "role-1");
    formData.append("eventType", "product_spotlight");
    formData.append("triggerSec", "20");
    formData.append("eventTitle", "主打商品");
    formData.append("message", "");
    formData.append("roleId", "");
    formData.append("productId", "product-1");
    formData.append("ctaLabel", "");
    formData.append("ctaUrl", "");

    await expect(upsertInteractionScriptAction(formData)).rejects.toThrow("redirect:/interaction-scripts");

    expect(mocks.interactionRoleFindMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", id: { in: ["role-1"] }, isActive: true, isScheduled: true },
      select: {
        id: true,
        vendorId: true,
        name: true,
        avatarUrl: true,
        label: true,
        roleType: true,
        isActive: true,
        isScheduled: true,
      },
    });
    expect(mocks.productFindMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", id: { in: ["product-1"] }, isActive: true, fulfillmentTypeConfirmed: true },
      select: { id: true, checkoutUrl: true },
    });
    expect(mocks.interactionScriptCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        vendorId: "vendor-1",
        events: {
          create: [
            expect.objectContaining({ eventType: "chat_message", roleId: "role-1", productId: null }),
            expect.objectContaining({ eventType: "product_spotlight", roleId: null, productId: "product-1" }),
          ],
        },
      }),
    });
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      actorId: "manager-user-1",
      actorLabel: "admin",
      action: "interaction_script_created",
      targetId: "script-new",
      after: { name: "測試留言組", status: "draft", eventCount: 2 },
    }));
  });

  it("rejects a role from another vendor before script persistence", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.interactionRoleFindMany.mockResolvedValue([]);
    const formData = interactionScriptFormData("10");
    formData.set("roleId", "foreign-role");

    await expect(upsertInteractionScriptAction(formData)).rejects.toThrow(
      "redirect:/interaction-scripts/new?error=invalid_reference",
    );

    expect(mocks.interactionScriptCreate).not.toHaveBeenCalled();
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
  });

  it("rejects a message without a role before any reference lookup", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    const formData = interactionScriptFormData("10");
    formData.set("roleId", "");

    await expect(upsertInteractionScriptAction(formData)).rejects.toThrow(
      "redirect:/interaction-scripts/new?error=invalid_event",
    );
    expect(mocks.interactionRoleFindMany).not.toHaveBeenCalled();
    expect(mocks.interactionScriptCreate).not.toHaveBeenCalled();
  });

  it.each([
    ["non-scheduled", { isScheduled: false }],
    ["inactive", { isActive: false }],
    ["cross-tenant", { vendorId: "vendor-2" }],
    ["unknown legacy-invalid", { roleType: "legacy-invalid" }],
  ])("rejects a %s role before script persistence", async (_label, overrides) => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.interactionRoleFindMany.mockResolvedValue([scheduledInteractionRoleRecord("role-1", overrides)]);
    const formData = interactionScriptFormData("10");

    await expect(upsertInteractionScriptAction(formData)).rejects.toThrow(
      "redirect:/interaction-scripts/new?error=invalid_reference",
    );
    expect(mocks.interactionScriptCreate).not.toHaveBeenCalled();
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
  });

  it("rejects an unbounded event batch before database access", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    const formData = new FormData();
    for (let index = 0; index < 201; index += 1) {
      formData.append("eventType", "chat_message");
      formData.append("triggerSec", String(index));
    }

    await expect(upsertInteractionScriptAction(formData)).rejects.toThrow(
      "redirect:/interaction-scripts/new?error=invalid_event",
    );
    expect(mocks.interactionRoleFindMany).not.toHaveBeenCalled();
    expect(mocks.productFindMany).not.toHaveBeenCalled();
    expect(mocks.interactionScriptCreate).not.toHaveBeenCalled();
  });

  it.each(["javascript:alert(1)", "data:text/html,unsafe", "//attacker.example.test/path"])(
    "rejects the unsafe CTA URL %s before saving the script",
    async (ctaUrl) => {
      mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });

      await expect(upsertInteractionScriptAction(interactionScriptFormData("10", ctaUrl))).rejects.toThrow(
        "redirect:/interaction-scripts/new?error=invalid_event",
      );

      expect(mocks.interactionScriptCreate).not.toHaveBeenCalled();
      expect(mocks.transaction).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["unsupported type", { eventType: "fake_viewer" }],
    ["missing product", { eventType: "product_spotlight", message: "", productId: "" }],
    ["missing CTA label", { eventType: "cta_switch", message: "", ctaLabel: "", ctaUrl: "https://example.test/deal" }],
    ["invalid status", { status: "published_without_review" }],
  ])("rejects %s before persistence", async (_label, overrides) => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    const formData = interactionScriptFormData("10");
    for (const [key, value] of Object.entries(overrides)) formData.set(key, value);

    await expect(upsertInteractionScriptAction(formData)).rejects.toThrow(
      "redirect:/interaction-scripts/new?error=invalid_event",
    );
    expect(mocks.interactionScriptCreate).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each(["-1", "60:00", "00:60", "00:00:60", "not-a-time", "00:00:00:00"])(
    "rejects the invalid interaction timestamp %s before saving the script",
    async (triggerSec) => {
      mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });

      await expect(upsertInteractionScriptAction(interactionScriptFormData(triggerSec))).rejects.toThrow(
        "redirect:/interaction-scripts/new?error=invalid_event",
      );

      expect(mocks.interactionScriptCreate).not.toHaveBeenCalled();
      expect(mocks.interactionScriptUpdate).not.toHaveBeenCalled();
      expect(mocks.interactionEventCreate).not.toHaveBeenCalled();
      expect(mocks.interactionEventDeleteMany).not.toHaveBeenCalled();
      expect(mocks.transaction).not.toHaveBeenCalled();
    },
  );

  it("atomically replaces an existing script timeline and audits the published state", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    const formData = interactionScriptFormData("10");
    formData.set("id", "script-1");
    formData.set("status", "published");

    await expect(upsertInteractionScriptAction(formData)).rejects.toThrow("redirect:/interaction-scripts");

    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
    expect(mocks.interactionScriptUpdate).toHaveBeenCalledWith({
      where: { id: "script-1", vendorId: "vendor-1" },
      data: { name: "測試留言組", description: null, status: "published" },
    });
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "interaction_script_updated",
      targetId: "script-1",
      after: { name: "測試留言組", status: "published", eventCount: 1 },
    }));
  });

  it("recovers when an edited script disappeared or belongs to another vendor", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.transaction.mockRejectedValueOnce(Object.assign(new Error("missing script"), { code: "P2025" }));
    const formData = interactionScriptFormData("10");
    formData.set("id", "stale-script");

    await expect(upsertInteractionScriptAction(formData)).rejects.toThrow(
      "redirect:/interaction-scripts?error=missing_script",
    );

    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
    expect(mocks.interactionScriptUpdate).not.toHaveBeenCalled();
    expect(mocks.interactionEventDeleteMany).not.toHaveBeenCalled();
    expect(mocks.interactionEventCreate).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it.each(["P2002", "P2034"])("fails safely on a Prisma %s transaction conflict without auditing", async (code) => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.transaction.mockRejectedValueOnce(Object.assign(new Error("database conflict details"), { code }));

    await expect(upsertInteractionScriptAction(interactionScriptFormData("10"))).rejects.toThrow(
      "redirect:/interaction-scripts?error=conflict",
    );

    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
    expect(mocks.interactionScriptCreate).not.toHaveBeenCalled();
    expect(mocks.interactionScriptUpdate).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.redirect.mock.calls)).not.toContain("database conflict details");
  });
});

describe("interaction script lifecycle actions", () => {
  function scriptIdFormData(id = "script-1") {
    const formData = new FormData();
    formData.set("id", id);
    return formData;
  }

  const sourceScript = {
    id: "script-1",
    name: "測試留言組",
    description: "直播導購節奏",
    status: "published",
    events: [{
      id: "event-1",
      eventType: "chat_message",
      triggerSec: 10,
      title: "歡迎",
      message: "歡迎來到直播",
      productId: null,
      ctaLabel: null,
      ctaUrl: null,
      roleId: "role-1",
      metadata: null,
    }],
  };

  it("duplicates only a normalized current-vendor script as a draft and audits its lineage", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.interactionScriptFindFirst.mockResolvedValue(sourceScript);
    mocks.interactionScriptCreate.mockResolvedValueOnce({ id: "script-copy" });

    await expect(duplicateInteractionScriptAction(scriptIdFormData())).rejects.toThrow(/^redirect:\/interaction-scripts$/);

    expect(mocks.interactionScriptFindFirst).toHaveBeenCalledWith({
      where: { id: "script-1", vendorId: "vendor-1" },
      include: { events: { orderBy: { triggerSec: "asc" } } },
    });
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
    expect(mocks.interactionScriptCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        vendorId: "vendor-1",
        name: "測試留言組 複本",
        status: "draft",
        events: { create: [expect.objectContaining({ eventType: "chat_message", message: "歡迎來到直播" })] },
      }),
    });
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "interaction_script_duplicated",
      targetId: "script-copy",
      after: expect.objectContaining({ sourceScriptId: "script-1", status: "draft", eventCount: 1 }),
    }));
  });

  it.each([
    ["missing role", { roleId: null }, undefined, "invalid_event"],
    ["inactive role", { roleId: "role-1" }, { isActive: false }, "invalid_reference"],
    ["non-scheduled role", { roleId: "role-1" }, { isScheduled: false }, "invalid_reference"],
    ["unknown role type", { roleId: "role-1" }, { roleType: "unknown-role" }, "invalid_reference"],
    ["cross-tenant role", { roleId: "foreign-role" }, null, "invalid_reference"],
  ])("fails closed when a source script has a %s", async (_label, eventOverrides, roleOverrides, expectedError) => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.interactionScriptFindFirst.mockResolvedValue({
      ...sourceScript,
      events: [{ ...sourceScript.events[0], ...eventOverrides }],
    });
    if (roleOverrides === null) {
      mocks.interactionRoleFindMany.mockResolvedValue([]);
    } else if (roleOverrides) {
      mocks.interactionRoleFindMany.mockResolvedValue([scheduledInteractionRoleRecord("role-1", roleOverrides)]);
    }

    await expect(duplicateInteractionScriptAction(scriptIdFormData())).rejects.toThrow(
      `redirect:/interaction-scripts?error=${expectedError}`,
    );

    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
    expect(mocks.interactionScriptCreate).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("answers a missing or other vendor's source with an explicit missing_script error (A3-02)", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.interactionScriptFindFirst.mockResolvedValue(null);

    await expect(duplicateInteractionScriptAction(scriptIdFormData())).rejects.toThrow(
      /^redirect:\/interaction-scripts\?error=missing_script$/,
    );
    expect(mocks.interactionScriptCreate).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();

    const malformed = new FormData();
    malformed.set("id", "x".repeat(129));
    await expect(duplicateInteractionScriptAction(malformed)).rejects.toThrow(
      /^redirect:\/interaction-scripts\?error=missing_script$/,
    );
  });

  it("fails safely on a Prisma serialization conflict without auditing or exposing the raw error", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.transaction.mockRejectedValueOnce(Object.assign(new Error("serialization detail"), { code: "P2034" }));

    await expect(duplicateInteractionScriptAction(scriptIdFormData())).rejects.toThrow(
      "redirect:/interaction-scripts?error=conflict",
    );

    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
    expect(mocks.interactionScriptCreate).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.redirect.mock.calls)).not.toContain("serialization detail");
  });

  it("does not duplicate a legacy script containing an unsafe CTA", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.interactionScriptFindFirst.mockResolvedValue({
      ...sourceScript,
      events: [{
        ...sourceScript.events[0],
        eventType: "cta_switch",
        message: null,
        ctaLabel: "查看活動",
        ctaUrl: "javascript:alert(1)",
      }],
    });

    await expect(duplicateInteractionScriptAction(scriptIdFormData())).rejects.toThrow(
      "redirect:/interaction-scripts?error=invalid_event",
    );

    expect(mocks.interactionScriptCreate).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("fails closed when a legacy script references another vendor's role", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.interactionScriptFindFirst.mockResolvedValue({
      ...sourceScript,
      events: [{ ...sourceScript.events[0], roleId: "foreign-role" }],
    });
    mocks.interactionRoleFindMany.mockResolvedValue([]);

    await expect(duplicateInteractionScriptAction(scriptIdFormData())).rejects.toThrow(
      "redirect:/interaction-scripts?error=invalid_reference",
    );

    expect(mocks.interactionRoleFindMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", id: { in: ["foreign-role"] }, isActive: true, isScheduled: true },
      select: {
        id: true,
        vendorId: true,
        name: true,
        avatarUrl: true,
        label: true,
        roleType: true,
        isActive: true,
        isScheduled: true,
      },
    });
    expect(mocks.interactionScriptCreate).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("tenant-scopes script deletion and records a sanitized audit snapshot", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });

    await expect(deleteInteractionScriptAction(scriptIdFormData())).rejects.toThrow("redirect:/interaction-scripts");

    expect(mocks.interactionScriptDelete).toHaveBeenCalledWith({ where: { id: "script-1", vendorId: "vendor-1" } });
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "interaction_script_deleted",
      targetId: "script-1",
      before: { name: "測試留言組", status: "draft" },
    }));
  });

  it("recovers when a script delete target disappeared or belongs to another vendor", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.interactionScriptDelete.mockRejectedValueOnce(Object.assign(new Error("missing script"), { code: "P2025" }));

    await expect(deleteInteractionScriptAction(scriptIdFormData("stale-script"))).rejects.toThrow(
      "redirect:/interaction-scripts?error=missing_script",
    );

    expect(mocks.interactionScriptDelete).toHaveBeenCalledWith({ where: { id: "stale-script", vendorId: "vendor-1" } });
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });
});

describe("createPayoutBatchAction", () => {
  function payoutBatchFormData() {
    const formData = new FormData();
    formData.append("settlementIds", "settlement-1");
    return formData;
  }

  const eligibleSettlement = {
    id: "settlement-1",
    vendorId: "vendor-1",
    finalPayoutAmountCents: 8_000,
    vendor: {
      name: "Vendor One",
      paymentAccounts: [{
        mode: "platform",
        status: "active",
        bankAccountEncrypted: null,
        bankAccountLegacyName: "Vendor One",
        bankCodeLegacy: "001",
        bankAccountLegacyNumber: "test-fixture-account",
      }],
    },
  };

  it("atomically claims each eligible settlement before creating its payout item", async () => {
    mocks.settlementFindMany.mockResolvedValueOnce([eligibleSettlement]);
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      payoutBatch: { create: mocks.payoutBatchCreate },
      settlement: { updateMany: mocks.settlementUpdateMany },
      payoutItem: { create: mocks.payoutItemCreate },
    }));

    await expect(createPayoutBatchAction(payoutBatchFormData())).rejects.toThrow(
      "redirect:/admin/billing/payouts",
    );

    expect(mocks.settlementUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "settlement-1",
        lockedAt: { not: null },
        payoutBatchId: null,
        finalPayoutAmountCents: { gt: 0 },
      },
      data: {
        payoutBatchId: "payout-batch-1",
        batchNumber: "PB-20260725-00001",
        status: "ready_for_payout",
        payoutDate: expect.any(Date),
      },
    });
    expect(mocks.payoutItemCreate).toHaveBeenCalledOnce();
    expect(mocks.payoutItemCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        bankAccountDisplayName: "V＊＊＊＊",
        bankCodeDisplay: "001",
        bankAccountDisplayNumber: "****ount",
        // WP-12 introduced versioned keyring envelopes; the isolated runner
        // uses the synthetic active key id rather than the retired v1 shape.
        bankAccountEncrypted: expect.stringMatching(/^v2\.synthetic\./),
      }),
    });
    expect(JSON.stringify(mocks.payoutItemCreate.mock.calls)).not.toContain(
      "test-fixture-account",
    );
    expect(mocks.settlementUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.payoutItemCreate.mock.invocationCallOrder[0]!,
    );
  });

  it("rolls back and reports a conflict when another batch wins the settlement claim", async () => {
    mocks.settlementFindMany.mockResolvedValueOnce([eligibleSettlement]);
    mocks.settlementUpdateMany.mockResolvedValueOnce({ count: 0 });
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      payoutBatch: { create: mocks.payoutBatchCreate },
      settlement: { updateMany: mocks.settlementUpdateMany },
      payoutItem: { create: mocks.payoutItemCreate },
    }));

    await expect(createPayoutBatchAction(payoutBatchFormData())).rejects.toThrow(
      "redirect:/admin/billing/payouts?error=conflict",
    );

    expect(mocks.payoutItemCreate).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("reports a conflict when the one-item-per-settlement index rejects a duplicate payout item (F-066)", async () => {
    mocks.settlementFindMany.mockResolvedValueOnce([eligibleSettlement]);
    mocks.settlementUpdateMany.mockResolvedValueOnce({ count: 1 });
    mocks.payoutItemCreate.mockRejectedValueOnce(Object.assign(new Error("unique violation"), { code: "P2002" }));
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      payoutBatch: { create: mocks.payoutBatchCreate },
      settlement: { updateMany: mocks.settlementUpdateMany },
      payoutItem: { create: mocks.payoutItemCreate },
    }));

    await expect(createPayoutBatchAction(payoutBatchFormData())).rejects.toThrow(
      "redirect:/admin/billing/payouts?error=conflict",
    );

    expect(mocks.payoutItemCreate).toHaveBeenCalledTimes(1);
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });
});

describe("updatePayoutItemStatusAction", () => {
  const payoutItem = {
    id: "payout-item-1",
    vendorId: "vendor-1",
    payoutBatchId: "batch-1",
    settlementId: "settlement-1",
    payoutAmountCents: 240000,
    status: "failed",
    payoutBatch: { id: "batch-1", status: "failed", executedAt: null },
  };

  it("rejects an unknown status before reading or writing payout data", async () => {
    await expect(updatePayoutItemStatusAction(payoutStatusFormData("arbitrary"))).rejects.toThrow(
      "redirect:/admin/billing/payouts?error=invalid_status",
    );
    expect(mocks.payoutItemFindUnique).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects a paid outcome without a human payout reference before reading or writing payout data", async () => {
    await expect(updatePayoutItemStatusAction(payoutStatusFormData("paid"))).rejects.toThrow(
      "redirect:/admin/billing/payouts?error=invalid_status",
    );
    expect(mocks.payoutItemFindUnique).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("prevents a terminal paid item from moving backward", async () => {
    mocks.payoutItemFindUnique.mockResolvedValue({ ...payoutItem, status: "paid" });

    await expect(updatePayoutItemStatusAction(payoutStatusFormData("failed", "bank rejected"))).rejects.toThrow(
      "redirect:/admin/billing/payouts?error=invalid_transition",
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("moves a failed item to retrying and updates its aggregate batch state", async () => {
    mocks.payoutItemFindUnique.mockResolvedValue(payoutItem);
    mocks.payoutItemUpdate.mockResolvedValue({ ...payoutItem, status: "retrying" });
    mocks.payoutItemFindMany.mockResolvedValue([
      { id: "payout-item-1", status: "failed" },
      { id: "payout-item-2", status: "paid" },
    ]);
    mocks.payoutBatchUpdate.mockResolvedValue({ id: "batch-1", status: "retrying" });
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      payoutItem: { update: mocks.payoutItemUpdate, findMany: mocks.payoutItemFindMany },
      payoutBatch: { update: mocks.payoutBatchUpdate },
      settlement: { update: mocks.settlementUpsert },
    }));

    await expect(updatePayoutItemStatusAction(payoutStatusFormData("retrying"))).rejects.toThrow(
      "redirect:/admin/billing/payouts",
    );

    expect(mocks.payoutItemUpdate).toHaveBeenCalledWith({
      where: { id: "payout-item-1", status: "failed" },
      data: {
        status: "retrying",
        failReason: null,
        outcomeReference: null,
        retriedAt: expect.any(Date),
        retryCount: { increment: 1 },
      },
    });
    expect(mocks.payoutBatchUpdate).toHaveBeenCalledWith({
      where: { id: "batch-1" },
      data: { status: "retrying", executedAt: null },
    });
  });

  it("settles the vendor without completing merchant-owned affiliate payouts", async () => {
    const retryingItem = {
      ...payoutItem,
      status: "retrying",
      payoutBatch: { id: "batch-1", status: "retrying", executedAt: null },
    };
    mocks.payoutItemFindUnique.mockResolvedValue(retryingItem);
    mocks.payoutItemUpdate.mockResolvedValue({ ...retryingItem, status: "paid" });
    mocks.payoutItemFindMany.mockResolvedValue([{ id: "payout-item-1", status: "retrying" }]);
    mocks.payoutBatchUpdate.mockResolvedValue({ id: "batch-1", status: "completed" });
    mocks.settlementUpdateMany.mockResolvedValue({ count: 1 });
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      payoutItem: { update: mocks.payoutItemUpdate, findMany: mocks.payoutItemFindMany },
      payoutBatch: { update: mocks.payoutBatchUpdate },
      settlement: { updateMany: mocks.settlementUpdateMany },
    }));

    await expect(updatePayoutItemStatusAction(payoutStatusFormData("paid", undefined, "manual-bank-ref-2026-07"))).rejects.toThrow(
      "redirect:/admin/billing/payouts",
    );

    expect(mocks.payoutItemUpdate).toHaveBeenCalledWith({
      where: { id: "payout-item-1", status: "retrying" },
      data: {
        status: "paid",
        failReason: null,
        outcomeReference: "manual-bank-ref-2026-07",
        paidAt: expect.any(Date),
      },
    });

    expect(mocks.settlementUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "settlement-1",
        vendorId: "vendor-1",
        payoutBatchId: "batch-1",
        finalPayoutAmountCents: 240000,
        status: "ready_for_payout",
      },
      data: { status: "paid", paidAt: expect.any(Date) },
    });
    expect(mocks.affiliateCommissionUpdateMany).not.toHaveBeenCalled();
  });

  it("rolls back and fails closed when the payout item no longer matches an eligible settlement", async () => {
    const retryingItem = {
      ...payoutItem,
      status: "retrying",
      payoutBatch: { id: "batch-1", status: "retrying", executedAt: null },
    };
    mocks.payoutItemFindUnique.mockResolvedValue(retryingItem);
    mocks.payoutItemUpdate.mockResolvedValue({ ...retryingItem, status: "paid" });
    mocks.payoutItemFindMany.mockResolvedValue([{ id: "payout-item-1", status: "retrying" }]);
    mocks.payoutBatchUpdate.mockResolvedValue({ id: "batch-1", status: "completed" });
    mocks.settlementUpdateMany.mockResolvedValue({ count: 0 });
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      payoutItem: { update: mocks.payoutItemUpdate, findMany: mocks.payoutItemFindMany },
      payoutBatch: { update: mocks.payoutBatchUpdate },
      settlement: { updateMany: mocks.settlementUpdateMany },
    }));

    await expect(updatePayoutItemStatusAction(payoutStatusFormData("paid", undefined, "manual-bank-ref-2026-07"))).rejects.toThrow(
      "redirect:/admin/billing/payouts?error=invalid_transition",
    );
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("fails closed when another operator changes the item concurrently", async () => {
    mocks.payoutItemFindUnique.mockResolvedValue(payoutItem);
    mocks.transaction.mockRejectedValue({ code: "P2025" });

    await expect(updatePayoutItemStatusAction(payoutStatusFormData("retrying"))).rejects.toThrow(
      "redirect:/admin/billing/payouts?error=invalid_transition",
    );
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });
});

describe("markPayoutBatchExportedAction", () => {
  it("refuses to move a completed batch back to exported", async () => {
    mocks.payoutBatchFindUnique.mockResolvedValue({ id: "batch-1", status: "completed" });

    await expect(markPayoutBatchExportedAction(payoutBatchFormData())).rejects.toThrow(
      "redirect:/admin/billing/payouts?error=invalid_transition",
    );

    expect(mocks.payoutBatchUpdateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("uses a conditional write so concurrent state changes fail closed", async () => {
    mocks.payoutBatchFindUnique.mockResolvedValue({ id: "batch-1", status: "draft", exportedAt: null });
    mocks.payoutBatchUpdateMany.mockResolvedValue({ count: 0 });

    await expect(markPayoutBatchExportedAction(payoutBatchFormData())).rejects.toThrow(
      "redirect:/admin/billing/payouts?error=invalid_transition",
    );

    expect(mocks.payoutBatchUpdateMany).toHaveBeenCalledWith({
      where: { id: "batch-1", status: "draft" },
      data: { status: "exported", exportedAt: expect.any(Date) },
    });
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("marks a draft batch exported and records the transition", async () => {
    const before = { id: "batch-1", status: "draft", exportedAt: null };
    mocks.payoutBatchFindUnique.mockResolvedValue(before);
    mocks.payoutBatchUpdateMany.mockResolvedValue({ count: 1 });

    await expect(markPayoutBatchExportedAction(payoutBatchFormData())).rejects.toThrow(
      "redirect:/admin/billing/payouts",
    );

    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "export_payout_batch",
      before,
      after: expect.objectContaining({ status: "exported", exportedAt: expect.any(Date) }),
    }));
  });
});

describe("unbindInteractionScriptFromLiveAction", () => {
  it("unbinds a currently associated live owned by the current vendor and revalidates affected pages", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.liveUpdateMany.mockResolvedValue({ count: 1 });

    await unbindInteractionScriptFromLiveAction(unbindInteractionScriptFormData());

    expect(mocks.assertServerActionSecurity).toHaveBeenCalledWith(expect.any(FormData));
    expect(mocks.liveUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "live-1",
        vendorId: "vendor-1",
        interactionScriptId: "script-1",
        interactionScript: { is: { id: "script-1", vendorId: "vendor-1" } },
      },
      data: { interactionScriptId: null },
    });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/interaction-scripts");
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/interaction-scripts/script-1/edit");
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/lives");
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/lives/live-1/edit");
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "interaction_script_unbound_from_live",
      targetId: "live-1",
      before: { interactionScriptId: "script-1" },
      after: { interactionScriptId: null },
    }));
  });

  it("rejects a live that is not owned by the current vendor", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.liveUpdateMany.mockResolvedValue({ count: 0 });

    await expect(unbindInteractionScriptFromLiveAction(unbindInteractionScriptFormData("live-from-vendor-2"))).rejects.toThrow(
      "直播不存在或未綁定此互動腳本。",
    );

    expect(mocks.liveUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "live-from-vendor-2", vendorId: "vendor-1" }),
    }));
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("rejects a live that is not bound to the requested interaction script", async () => {
    mocks.requireVendor.mockResolvedValue({ id: "vendor-1" });
    mocks.liveUpdateMany.mockResolvedValue({ count: 0 });

    await expect(unbindInteractionScriptFromLiveAction(unbindInteractionScriptFormData("live-1", "different-script"))).rejects.toThrow(
      "直播不存在或未綁定此互動腳本。",
    );

    expect(mocks.liveUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ interactionScriptId: "different-script" }),
    }));
  });
});

describe("generateSettlementAction", () => {
  it("rejects an invalid settlement month before database access or side effects", async () => {
    await expect(generateSettlementAction(settlementFormData("2026-13"))).rejects.toThrow(
      "redirect:/admin/billing/settlements?error=missing",
    );

    expect(mocks.vendorFindUnique).not.toHaveBeenCalled();
    expect(mocks.settlementFindUnique).not.toHaveBeenCalled();
    expect(mocks.calculateSettlement).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.settlementUpsert).not.toHaveBeenCalled();
    expect(mocks.invoiceUpsert).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("generates a settlement and invoice for a valid settlement month", async () => {
    const settlement = { id: "settlement-1" };
    mocks.generateSettlementForVendor.mockResolvedValueOnce({
      settlement,
      existingSettlement: null,
      calculation: { payoutableAmountCents: 8_000 },
      invoice: { id: "invoice-1", monthKey: "2026-12" },
      invoiceOutcome: "created",
    });

    await expect(generateSettlementAction(settlementFormData("2026-12"))).rejects.toThrow(
      "redirect:/admin/billing/settlements",
    );

    expect(mocks.generateSettlementForVendor).toHaveBeenCalledWith("vendor-1", "2026-12");
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "generate_settlement",
      targetId: settlement.id,
    }));
  });

  it("says what did not change: a paid invoice, or no invoice without a plan (A20-11)", async () => {
    const generated = { settlement: { id: "settlement-1" }, existingSettlement: null, calculation: { payoutableAmountCents: 8_000 } };
    const difference = { totalCents: { invoice: 1, calculated: 2 } };
    // Exact addresses: an outcome that needs no explanation adds nothing (A21-01).
    const outcomes = [
      ["kept_paid", difference, "?status=invoice_kept"], ["kept_paid", null, ""], ["no_plan", null, "?status=generated_without_plan"],
      ["billing_closed", null, "?status=generated_without_billing"], ["nothing_to_bill", null, "?status=generated_without_amount"], ["month_not_ended", null, "?status=generated_month_not_ended"],
      ["kept_pending_payment", difference, "?status=invoice_payment_pending"], ["voided", null, "?status=invoice_voided"], ["kept_void", null, "?status=invoice_void_kept"],
      ["created", null, ""], ["updated", null, ""], ["unchanged", null, ""],
    ] as const;
    for (const [invoiceOutcome, invoiceDifference, query] of outcomes) {
      mocks.generateSettlementForVendor.mockResolvedValueOnce({ ...generated, invoice: null, invoiceOutcome, invoiceDifference });
      await expect(generateSettlementAction(settlementFormData("2026-12"))).rejects.toThrow(new Error(`redirect:/admin/billing/settlements${query}`));
    }
    expect(mocks.writeAuditLog).toHaveBeenCalledTimes(outcomes.length);
  });

  it("returns a month without a plan and without money to the page, not to an error screen (A20-11)", async () => {
    mocks.generateSettlementForVendor.mockRejectedValueOnce(new BillingCycleError("missing_subscription"));

    await expect(generateSettlementAction(settlementFormData("2026-12"))).rejects.toThrow(
      "redirect:/admin/billing/settlements?error=missing_subscription",
    );

    expect(mocks.generateSettlementForVendor).toHaveBeenCalledWith("vendor-1", "2026-12");
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });
});

describe("refundPaymentTransactionAction", () => {
  it("keeps the local reservation identity when PayUni repeats an event id already booked on the payment (F-062)", async () => {
    const payUniTransaction = { ...transaction, providerName: "payuni", providerTradeNo: "trade-123" };
    const providerRefund = vi.fn().mockResolvedValue({ providerEventId: "trade-123" });
    mocks.findUnique.mockResolvedValue(payUniTransaction);
    mocks.getPaymentProvider.mockReturnValue({ refundPayment: providerRefund });
    mocks.refundRecordCount.mockResolvedValueOnce(1);

    // The whole success path: a prefix would also accept "PayUni refunded, not booked".
    await expect(refundPaymentTransactionAction(refundFormData("40"))).rejects.toThrow(
      exactRedirect("/admin/billing/dashboard?result=refunded"),
    );
    expect(mocks.platformReferralCommissionFindUnique).toHaveBeenCalledWith({ where: { paymentTransactionId: transaction.id } });

    expect(mocks.refundRecordCount).toHaveBeenCalledWith({
      where: { vendorId: transaction.vendorId, paymentTransactionId: transaction.id, providerEventId: "trade-123", id: { not: "refund-1" } },
    });
    const completion = mocks.refundRecordUpdate.mock.calls
      .map(([args]) => args as { where: { providerEventId: string }; data: { status?: string; providerEventId?: string } })
      .find((args) => args.data.status === "processed");
    expect(completion).toEqual({
      where: { id: "refund-1", vendorId: transaction.vendorId, status: "pending", providerEventId: expect.stringMatching(/^request:[a-f0-9]{32}$/) },
      data: { status: "processed", providerEventId: completion?.where.providerEventId, monthKey: "2026-10", processedAt: expect.any(Date) },
    });
  });

  it("uses one recoverable PayUni path: reserve pending, refund provider, then mark processed", async () => {
    const payUniTransaction = { ...transaction, providerName: "payuni", providerTradeNo: "trade-123" };
    const providerRefund = vi.fn().mockResolvedValue({ providerEventId: "refund-456" });
    mocks.findUnique.mockResolvedValue(payUniTransaction);
    mocks.getPaymentProvider.mockReturnValue({ refundPayment: providerRefund });

    // The whole success path: a prefix would also accept "PayUni refunded, not booked".
    await expect(refundPaymentTransactionAction(refundFormData("40"))).rejects.toThrow(
      exactRedirect("/admin/billing/dashboard?result=refunded"),
    );
    expect(mocks.platformReferralCommissionFindUnique).toHaveBeenCalledWith({ where: { paymentTransactionId: transaction.id } });

    expect(mocks.refundRecordCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ status: "pending", paymentTransactionId: transaction.id }),
    });
    expect(providerRefund).toHaveBeenCalledWith(expect.objectContaining({
      transaction: payUniTransaction,
      refundAmountCents: 4_000,
      requestId: expect.stringMatching(/^[a-f0-9]{32}$/),
    }));
    expect(mocks.refundRecordUpdate).toHaveBeenCalledWith({
      where: {
        id: "refund-1",
        vendorId: transaction.vendorId,
        status: "pending",
        providerEventId: expect.stringMatching(/^request:[a-f0-9]{32}$/),
      },
      data: { status: "processed", providerEventId: "refund-456", monthKey: "2026-10", processedAt: expect.any(Date) },
    });
    // A8-03: the same rules before the provider call and at completion, bound to the payment's vendor.
    expect(mocks.assertPayUniRefundBookable).toHaveBeenCalledTimes(2);
    expect(mocks.assertPayUniRefundBookable).toHaveBeenNthCalledWith(1, expect.any(Object), {
      vendorId: transaction.vendorId, transactionId: transaction.id, refundAmountCents: 4_000, gatewayFeeRefundCents: 0, platformFeeRefundCents: 0,
    });
    expect(mocks.assertPayUniRefundBookable).toHaveBeenNthCalledWith(2, expect.any(Object), {
      vendorId: transaction.vendorId, transactionId: transaction.id, refundAmountCents: 4_000, gatewayFeeRefundCents: 0, platformFeeRefundCents: 0,
      ownReservationId: "refund-1",
    });
    // F-062: the provider event id is first checked against this payment's other refunds, vendor-bound.
    expect(mocks.refundRecordCount).toHaveBeenCalledWith({
      where: { vendorId: transaction.vendorId, paymentTransactionId: transaction.id, providerEventId: "refund-456", id: { not: "refund-1" } },
    });
    // F-039: the month is resolved from the completion time inside the completion transaction.
    expect(mocks.refundSettlementMonthKey).toHaveBeenCalledWith(expect.any(Object), transaction.vendorId, expect.any(Date));
    expect(mocks.paymentTransactionUpdate).toHaveBeenCalledWith({
      where: { id: transaction.id, vendorId: transaction.vendorId },
      data: expect.objectContaining({ status: "refunded", refundedAmountCents: 10_000 }),
    });
  });

  it("releases the reserved PayUni refund only for a pre-provider request contract failure", async () => {
    const payUniTransaction = { ...transaction, providerName: "payuni", providerTradeNo: "trade-123" };
    mocks.findUnique.mockResolvedValue(payUniTransaction);
    mocks.getPaymentProvider.mockReturnValue({ refundPayment: vi.fn().mockRejectedValue(new RefundProviderError("request_contract")) });

    await expect(refundPaymentTransactionAction(refundFormData("40"))).rejects.toThrow(
      exactRedirect("/admin/billing/dashboard?error=refund"),
    );

    expect(mocks.refundRecordUpdate).toHaveBeenCalledWith({
      where: {
        id: "refund-1",
        vendorId: transaction.vendorId,
        status: "pending",
        providerEventId: expect.stringMatching(/^request:[a-f0-9]{32}$/),
      },
      data: { status: "failed" },
    });
    expect(mocks.paymentTransactionUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ["network", new RefundProviderError("network")],
    ["unverified provider response", new RefundProviderError("provider_response")],
    ["unexpected adapter failure", new Error("synthetic provider failure")],
  ])("keeps an ambiguous PayUni %s outcome pending for query reconciliation", async (_label, providerError) => {
    const payUniTransaction = { ...transaction, providerName: "payuni", providerTradeNo: "trade-123" };
    mocks.findUnique.mockResolvedValue(payUniTransaction);
    mocks.getPaymentProvider.mockReturnValue({ refundPayment: vi.fn().mockRejectedValue(providerError) });

    await expect(refundPaymentTransactionAction(refundFormData("40"))).rejects.toThrow(
      exactRedirect("/admin/billing/dashboard?error=refund_reconciliation_required"),
    );

    expect(mocks.refundRecordCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ status: "pending", paymentTransactionId: transaction.id }),
    });
    expect(mocks.refundRecordUpdate).toHaveBeenCalledWith({
      where: {
        id: "refund-1",
        vendorId: transaction.vendorId,
        status: "pending",
        providerEventId: expect.stringMatching(/^request:[a-f0-9]{32}$/),
      },
      data: { providerEventId: expect.stringMatching(/^ambiguous:[a-f0-9]{32}$/) },
    });
    expect(mocks.paymentTransactionUpdate).not.toHaveBeenCalled();
  });

  it("fails closed when a late provider completion no longer owns the pending reservation", async () => {
    const payUniTransaction = { ...transaction, providerName: "payuni", providerTradeNo: "trade-123" };
    mocks.findUnique.mockResolvedValue(payUniTransaction);
    mocks.getPaymentProvider.mockReturnValue({ refundPayment: vi.fn().mockResolvedValue({ providerEventId: "refund-456" }) });
    mocks.refundRecordUpdate.mockRejectedValueOnce(new Error("reservation state changed"));

    // A8-03 review M-1: PayUni refunded; the page must not say "refund not created".
    await expect(refundPaymentTransactionAction(refundFormData("40"))).rejects.toThrow(
      exactRedirect("/admin/billing/dashboard?error=refund_completion_pending"),
    );

    expect(mocks.paymentTransactionUpdate).not.toHaveBeenCalled();
  });

  it("retries only local PayUni refund completion after a serialization conflict", async () => {
    const payUniTransaction = { ...transaction, providerName: "payuni", providerTradeNo: "trade-123" };
    const providerRefund = vi.fn().mockResolvedValue({ providerEventId: "refund-456" });
    let transactionAttempts = 0;
    mocks.findUnique.mockResolvedValue(payUniTransaction);
    mocks.getPaymentProvider.mockReturnValue({ refundPayment: providerRefund });
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
      transactionAttempts += 1;
      const result = await callback({
        paymentTransaction: {
          findUnique: mocks.findUnique,
          update: mocks.paymentTransactionUpdate,
        },
        refundRecord: {
          aggregate: mocks.refundRecordAggregate,
          count: mocks.refundRecordCount,
          create: mocks.refundRecordCreate,
          update: mocks.refundRecordUpdate,
        },
        affiliateCommission: {
          findFirst: mocks.affiliateCommissionFindFirst,
          findMany: mocks.affiliateCommissionFindMany,
          findUnique: mocks.affiliateCommissionFindUnique,
          updateMany: mocks.affiliateCommissionUpdateMany,
        },
        affiliateCommissionLedgerEntry: {
          aggregate: mocks.affiliateCommissionLedgerEntryAggregate,
        findMany: mocks.affiliateCommissionLedgerEntryFindMany,
          findUnique: mocks.affiliateCommissionLedgerEntryFindUnique,
          create: mocks.affiliateCommissionLedgerEntryCreate,
        },
        affiliatePayout: {
          findFirst: mocks.affiliatePayoutFindFirst,
          findUnique: mocks.affiliatePayoutFindUnique,
          create: mocks.affiliatePayoutCreate,
          updateMany: mocks.affiliatePayoutUpdateMany,
        },
        courseCommissionAllocation: {
          findMany: mocks.courseCommissionAllocationFindMany,
          findUnique: mocks.courseCommissionAllocationFindUnique,
        },
        courseCommissionLedgerEntry: {
          aggregate: mocks.courseCommissionLedgerEntryAggregate,
          findUnique: mocks.courseCommissionLedgerEntryFindUnique,
          create: mocks.courseCommissionLedgerEntryCreate,
        },
        coursePayout: {
          groupBy: async () => [],
          findUnique: mocks.coursePayoutFindUnique,
          findUniqueOrThrow: mocks.coursePayoutFindUniqueOrThrow,
          create: mocks.coursePayoutCreate,
          updateMany: mocks.coursePayoutUpdateMany,
        },
        // F-045: the shared post-refund hook reads the inventory reservation.
        inventoryReservation: { findUnique: vi.fn().mockResolvedValue(null) },
        // A21-03: a refund looks up the payment's platform referral commission; this payment has none.
        platformReferralCommission: { findUnique: mocks.platformReferralCommissionFindUnique },
      });
      if (transactionAttempts === 2) throw Object.assign(new Error("serialization failure"), { code: "P2034" });
      return result;
    });

    // The whole success path: a prefix would also accept "PayUni refunded, not booked".
    await expect(refundPaymentTransactionAction(refundFormData("40"))).rejects.toThrow(
      exactRedirect("/admin/billing/dashboard?result=refunded"),
    );
    expect(mocks.platformReferralCommissionFindUnique).toHaveBeenCalledWith({ where: { paymentTransactionId: transaction.id } });

    expect(transactionAttempts).toBe(3);
    expect(providerRefund).toHaveBeenCalledTimes(1);
    expect(mocks.refundRecordUpdate).toHaveBeenCalledTimes(2);
    expect(mocks.paymentTransactionUpdate).toHaveBeenCalledTimes(2);
  });

  it("rejects a non-refundable PayUni transaction before validating blank refund fields, creating a reservation, or calling the provider", async () => {
    const nonRefundable = { ...transaction, status: "refunded", providerName: "payuni", providerTradeNo: "trade-123" };
    const providerRefund = vi.fn();
    mocks.findUnique.mockResolvedValue(nonRefundable);
    mocks.getPaymentProvider.mockReturnValue({ refundPayment: providerRefund });

    await expect(refundPaymentTransactionAction(refundFormData(""))).rejects.toThrow(
      exactRedirect("/admin/billing/dashboard?error=refund_already_processed"),
    );

    expect(mocks.refundRecordCreate).not.toHaveBeenCalled();
    expect(providerRefund).not.toHaveBeenCalled();
    expect(mocks.paymentTransactionUpdate).not.toHaveBeenCalled();
  });

  it.each(["2026-13", "2026-07", "2026-12"])("ignores a posted settlement month %j and books the server completion month (F-039)", async (postedMonthKey) => {
    await expect(refundPaymentTransactionAction(refundFormData("1", "0", "0", postedMonthKey))).rejects.toThrow(
      "redirect:/admin/billing/dashboard",
    );

    expect(mocks.refundSettlementMonthKey).toHaveBeenCalledWith(expect.any(Object), transaction.vendorId, expect.any(Date));
    expect(mocks.refundRecordCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ monthKey: "2026-10", processedAt: expect.any(Date) }),
    });
  });

  it.each([undefined, "demo", "platform-ecpay"])("never books a local-only refund for provider %j on the production deployment (F-003)", async (providerName) => {
    vi.stubEnv("VERCEL_ENV", "production");
    mocks.findUnique.mockResolvedValue({ ...transaction, providerName });

    await expect(refundPaymentTransactionAction(refundFormData("40"))).rejects.toThrow(
      exactRedirect("/admin/billing/dashboard?error=refund_provider_unsupported"),
    );

    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.refundRecordCreate).not.toHaveBeenCalled();
    expect(mocks.paymentTransactionUpdate).not.toHaveBeenCalled();
  });

  it.each(["1e3", "12abc", "40.5", "-5", "0", ""])("rejects a malformed refund amount %j before reading or reserving anything (F-049)", async (amount) => {
    await expect(refundPaymentTransactionAction(refundFormData(amount))).rejects.toThrow(
      exactRedirect("/admin/billing/dashboard?error=refund"),
    );
    expect(mocks.refundRecordCreate).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each(["1e1", "4.001", "abc"])("rejects a malformed fee refund %j", async (fee) => {
    await expect(refundPaymentTransactionAction(refundFormData("1", fee))).rejects.toThrow(
      exactRedirect("/admin/billing/dashboard?error=refund"),
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects a refund that exceeds the remaining refundable amount without writing records or updating the transaction", async () => {
    await expect(refundPaymentTransactionAction(refundFormData("41"))).rejects.toThrow(
      exactRedirect("/admin/billing/dashboard?error=refund"),
    );

    expect(mocks.findUnique).toHaveBeenCalledWith({ where: { id: transaction.id } });
    expect(mocks.refundRecordCreate).not.toHaveBeenCalled();
    expect(mocks.paymentTransactionUpdate).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("records a refund equal to the remaining refundable amount and marks the transaction refunded", async () => {
    await expect(refundPaymentTransactionAction(refundFormData("40"))).rejects.toThrow(
      "redirect:/admin/billing/dashboard",
    );

    // A21-11: and the same referral commission reversal as a PayUni refund.
    expect(mocks.platformReferralCommissionFindUnique).toHaveBeenCalledWith({ where: { paymentTransactionId: transaction.id } });
    // A non-PayUni manual refund runs the same post-refund hook (inventory, then invoice after commit).
    expect(vi.mocked(applyPostRefundInTransaction)).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      eventType: "refunded",
      transaction: expect.objectContaining({ id: transaction.id }),
    }));
    expect(mocks.inventoryReservationFindUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { paymentTransactionId: transaction.id } }));
    expect(vi.mocked(applyPostRefundAfterCommit)).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      paymentTransactionId: transaction.id,
      eventType: "refunded",
      refundAmountCents: 4_000,
      previousRefundedAmountCents: transaction.refundedAmountCents,
    }));

    expect(mocks.refundRecordCreate).toHaveBeenCalledWith({
      data: {
        vendorId: transaction.vendorId,
        paymentTransactionId: transaction.id,
        monthKey: "2026-10",
        processedAt: expect.any(Date),
        refundAmountCents: 4_000,
        gatewayFeeRefundCents: 0,
        platformFeeRefundCents: 0,
        reason: null,
      },
    });
    expect(mocks.paymentTransactionUpdate).toHaveBeenCalledWith({
      where: { id: transaction.id },
      data: expect.objectContaining({
        status: "refunded",
        refundedAmountCents: transaction.grossAmountCents,
      }),
    });
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "Serializable",
    });
  });

  it.each([
    ["gateway", "-0.01", "0"],
    ["platform", "0", "-0.01"],
  ])("rejects a refund with a negative %s fee without writing records or updating the transaction", async (_feeType, gatewayFeeRefund, platformFeeRefund) => {
    await expect(refundPaymentTransactionAction(refundFormData("1", gatewayFeeRefund, platformFeeRefund))).rejects.toThrow(
      exactRedirect("/admin/billing/dashboard?error=refund"),
    );

    expect(mocks.refundRecordAggregate).not.toHaveBeenCalled();
    expect(mocks.refundRecordCreate).not.toHaveBeenCalled();
    expect(mocks.paymentTransactionUpdate).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("rejects a fee refund that exceeds the remaining fee balance without writing records or updating the transaction", async () => {
    mocks.refundRecordAggregate.mockResolvedValue({
      _sum: { gatewayFeeRefundCents: 600, platformFeeRefundCents: 100 },
    });

    await expect(refundPaymentTransactionAction(refundFormData("1", "4.01", "0"))).rejects.toThrow(
      exactRedirect("/admin/billing/dashboard?error=refund"),
    );

    expect(mocks.refundRecordAggregate).toHaveBeenCalledWith({
      where: { paymentTransactionId: transaction.id, status: "processed" },
      _sum: { gatewayFeeRefundCents: true, platformFeeRefundCents: true },
    });
    expect(mocks.refundRecordCreate).not.toHaveBeenCalled();
    expect(mocks.paymentTransactionUpdate).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("records fee refunds that exactly equal the remaining fee balances", async () => {
    mocks.refundRecordAggregate.mockResolvedValue({
      _sum: { gatewayFeeRefundCents: 600, platformFeeRefundCents: 100 },
    });

    await expect(refundPaymentTransactionAction(refundFormData("1", "4", "3"))).rejects.toThrow(
      "redirect:/admin/billing/dashboard",
    );

    expect(mocks.refundRecordCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        gatewayFeeRefundCents: 400,
        platformFeeRefundCents: 300,
      }),
    });
    expect(mocks.paymentTransactionUpdate).toHaveBeenCalled();
    expect(mocks.writeAuditLog).toHaveBeenCalled();
  });

  it("reverses affiliate and course payable ledgers inside the local refund transaction", async () => {
    const accountableTransaction = {
      ...transaction,
      providerName: "local",
      orderNumber: "ORDER-REFUND-1",
    };
    mocks.findUnique.mockResolvedValue(accountableTransaction);
    mocks.affiliateCommissionFindFirst.mockResolvedValue({
      id: "commission-1",
      vendorId: "vendor-1",
      affiliateId: null,
      monthKey: "2026-07",
      status: "pending",
      commissionRateBps: 1_000,
    });
    mocks.affiliateCommissionLedgerEntryAggregate
      .mockResolvedValueOnce({ _sum: { amountCents: 1_000 } })
      .mockResolvedValueOnce({ _sum: { amountCents: 1_000 } })
      .mockResolvedValueOnce({ _sum: { amountCents: 0 } });
    mocks.courseCommissionAllocationFindMany.mockResolvedValue([{
      id: "course-allocation-1",
      recipientRole: "content_owner",
      shareBps: 10_000,
    }]);
    mocks.courseCommissionAllocationFindUnique.mockResolvedValue({ recipientMembershipId: "membership-f" });
    mocks.courseCommissionLedgerEntryAggregate.mockResolvedValue({ _sum: { amountCents: 4_000 } });

    await expect(refundPaymentTransactionAction(refundFormData("40"))).rejects.toThrow(
      "redirect:/admin/billing/dashboard",
    );

    expect(mocks.affiliateCommissionLedgerEntryCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        affiliateCommissionId: "commission-1",
        entryType: "refund",
        amountCents: -1_000,
        eventIdentity: "refund:refund-1",
      }),
    });
    expect(mocks.courseCommissionLedgerEntryCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        courseCommissionAllocationId: "course-allocation-1",
        entryType: "refund",
        amountCents: -4_000,
        eventIdentity: "refund:refund-1",
      }),
    });
  });

  it("rolls back all writes and returns the refund error when PostgreSQL rejects a stale serializable transaction", async () => {
    const attemptedRefundRecords: unknown[] = [];
    const attemptedPaymentTransactions: unknown[] = [];
    const committedRefundRecords: unknown[] = [];
    const committedPaymentTransactions: unknown[] = [];

    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
      const stagedRefundRecords: unknown[] = [];
      const stagedPaymentTransactions: unknown[] = [];
      await callback({
        platformReferralCommission: { findUnique: mocks.platformReferralCommissionFindUnique },
        paymentTransaction: {
          findUnique: mocks.findUnique,
          update: async (args: unknown) => {
            attemptedPaymentTransactions.push(args);
            stagedPaymentTransactions.push(args);
            return { ...transaction, refundedAmountCents: 10_000, status: "refunded" };
          },
        },
        refundRecord: {
          aggregate: mocks.refundRecordAggregate,
          create: async (args: unknown) => {
            attemptedRefundRecords.push(args);
            stagedRefundRecords.push(args);
            return { id: "refund-staged" };
          },
        },
        affiliateCommission: {
          findFirst: mocks.affiliateCommissionFindFirst,
          findMany: mocks.affiliateCommissionFindMany,
          findUnique: mocks.affiliateCommissionFindUnique,
          updateMany: mocks.affiliateCommissionUpdateMany,
        },
        affiliateCommissionLedgerEntry: {
          aggregate: mocks.affiliateCommissionLedgerEntryAggregate,
        findMany: mocks.affiliateCommissionLedgerEntryFindMany,
          findUnique: mocks.affiliateCommissionLedgerEntryFindUnique,
          create: mocks.affiliateCommissionLedgerEntryCreate,
        },
        affiliatePayout: {
          findFirst: mocks.affiliatePayoutFindFirst,
          findUnique: mocks.affiliatePayoutFindUnique,
          create: mocks.affiliatePayoutCreate,
          updateMany: mocks.affiliatePayoutUpdateMany,
        },
        courseCommissionAllocation: {
          findMany: mocks.courseCommissionAllocationFindMany,
          findUnique: mocks.courseCommissionAllocationFindUnique,
        },
        courseCommissionLedgerEntry: {
          aggregate: mocks.courseCommissionLedgerEntryAggregate,
          findUnique: mocks.courseCommissionLedgerEntryFindUnique,
          create: mocks.courseCommissionLedgerEntryCreate,
        },
        coursePayout: {
          groupBy: async () => [],
          findUnique: mocks.coursePayoutFindUnique,
          findUniqueOrThrow: mocks.coursePayoutFindUniqueOrThrow,
          create: mocks.coursePayoutCreate,
          updateMany: mocks.coursePayoutUpdateMany,
        },
        inventoryReservation: { findUnique: mocks.inventoryReservationFindUnique },
      });

      // PostgreSQL detects that the transaction read stale data at commit time.
      const shouldAbortAtCommit = () => true;
      if (shouldAbortAtCommit()) {
        throw Object.assign(new Error("serialization failure"), { code: "P2034" });
      }

      // A successful transaction would commit staged writes here.
      committedRefundRecords.push(...stagedRefundRecords);
      committedPaymentTransactions.push(...stagedPaymentTransactions);
    });

    await expect(refundPaymentTransactionAction(refundFormData("40"))).rejects.toThrow(
      exactRedirect("/admin/billing/dashboard?error=refund"),
    );

    expect(attemptedRefundRecords).toHaveLength(3);
    expect(attemptedPaymentTransactions).toHaveLength(3);
    expect(committedRefundRecords).toEqual([]);
    expect(committedPaymentTransactions).toEqual([]);
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("retries a P2034 serialization conflict and writes an audit log only after the successful commit", async () => {
    const attemptedRefundRecords: unknown[] = [];
    const attemptedPaymentTransactions: unknown[] = [];
    const committedRefundRecords: unknown[] = [];
    const committedPaymentTransactions: unknown[] = [];
    const events: string[] = [];
    let transactionAttempts = 0;

    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
      transactionAttempts += 1;
      const stagedRefundRecords: unknown[] = [];
      const stagedPaymentTransactions: unknown[] = [];
      const result = await callback({
        platformReferralCommission: { findUnique: mocks.platformReferralCommissionFindUnique },
        paymentTransaction: {
          findUnique: mocks.findUnique,
          update: async (args: unknown) => {
            attemptedPaymentTransactions.push(args);
            stagedPaymentTransactions.push(args);
            return { ...transaction, refundedAmountCents: 10_000, status: "refunded" };
          },
        },
        refundRecord: {
          aggregate: mocks.refundRecordAggregate,
          create: async (args: unknown) => {
            attemptedRefundRecords.push(args);
            stagedRefundRecords.push(args);
            return { id: "refund-staged" };
          },
        },
        affiliateCommission: {
          findFirst: mocks.affiliateCommissionFindFirst,
          findMany: mocks.affiliateCommissionFindMany,
          findUnique: mocks.affiliateCommissionFindUnique,
          updateMany: mocks.affiliateCommissionUpdateMany,
        },
        affiliateCommissionLedgerEntry: {
          aggregate: mocks.affiliateCommissionLedgerEntryAggregate,
        findMany: mocks.affiliateCommissionLedgerEntryFindMany,
          findUnique: mocks.affiliateCommissionLedgerEntryFindUnique,
          create: mocks.affiliateCommissionLedgerEntryCreate,
        },
        affiliatePayout: {
          findFirst: mocks.affiliatePayoutFindFirst,
          findUnique: mocks.affiliatePayoutFindUnique,
          create: mocks.affiliatePayoutCreate,
          updateMany: mocks.affiliatePayoutUpdateMany,
        },
        courseCommissionAllocation: {
          findMany: mocks.courseCommissionAllocationFindMany,
          findUnique: mocks.courseCommissionAllocationFindUnique,
        },
        courseCommissionLedgerEntry: {
          aggregate: mocks.courseCommissionLedgerEntryAggregate,
          findUnique: mocks.courseCommissionLedgerEntryFindUnique,
          create: mocks.courseCommissionLedgerEntryCreate,
        },
        coursePayout: {
          groupBy: async () => [],
          findUnique: mocks.coursePayoutFindUnique,
          findUniqueOrThrow: mocks.coursePayoutFindUniqueOrThrow,
          create: mocks.coursePayoutCreate,
          updateMany: mocks.coursePayoutUpdateMany,
        },
        inventoryReservation: { findUnique: mocks.inventoryReservationFindUnique },
      });

      if (transactionAttempts === 1) {
        throw Object.assign(new Error("serialization failure"), { code: "P2034" });
      }

      committedRefundRecords.push(...stagedRefundRecords);
      committedPaymentTransactions.push(...stagedPaymentTransactions);
      events.push("committed");
      return result;
    });
    mocks.writeAuditLog.mockImplementation(async () => {
      events.push("audit");
    });

    await expect(refundPaymentTransactionAction(refundFormData("40"))).rejects.toThrow(
      "redirect:/admin/billing/dashboard",
    );

    expect(mocks.transaction).toHaveBeenCalledTimes(2);
    expect(attemptedRefundRecords).toHaveLength(2);
    expect(attemptedPaymentTransactions).toHaveLength(2);
    expect(committedRefundRecords).toHaveLength(1);
    expect(committedPaymentTransactions).toHaveLength(1);
    expect(mocks.writeAuditLog).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["committed", "audit"]);
  });
});

describe("login for a member of a suspended vendor (F-036)", () => {
  const suspendedMember = {
    user: { id: "user-3", email: "suspended@example.com", platformRole: "none", mfaFactor: null },
    vendor: null,
    member: null,
    suspendedVendor: { id: "vendor-suspended", name: "暫停商家", suspendedAt: new Date("2026-11-03T00:00:00.000Z") },
    isPlatformAdmin: false,
    partnerPortalOnly: false,
    partnerVendorId: null,
  };

  it("signs in, records the suspended vendor on the session and lands on the suspended page only", async () => {
    mocks.cookies.mockResolvedValue({ delete: vi.fn(), set: vi.fn() });
    mocks.authenticateUser.mockResolvedValue(suspendedMember);
    mocks.invitationFindFirst.mockResolvedValue(null);

    await expect(loginAction(loginFormData("suspended@example.com", "test-fixture-password"))).rejects.toThrow("redirect:/vendor-suspended");
    expect(mocks.createUserSession).toHaveBeenCalledWith(expect.objectContaining({ userId: "user-3", vendorId: "vendor-suspended" }));
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "login_success", vendorId: "vendor-suspended", actorLabel: "suspended_vendor_member" }));
  });
});

describe("login for accounts without an active membership (#462 M1)", () => {
  const memberWithoutVendor = {
    user: { id: "user-2", email: "member@example.com", platformRole: "none", mfaFactor: null },
    vendor: null,
    member: null,
    isPlatformAdmin: false,
  };

  function loginWithNext(next: string) {
    const formData = loginFormData("member@example.com", "test-fixture-password");
    formData.set("next", next);
    return formData;
  }

  it("still refuses a session when no invitation is pending", async () => {
    mocks.authenticateUser.mockResolvedValue(memberWithoutVendor);
    await expect(loginAction(loginWithNext("/invitations/accept?token=abc"))).rejects.toThrow("redirect:/login?error=no_vendor");
    expect(mocks.createUserSession).not.toHaveBeenCalled();
  });

  it("signs in to accept a pending invitation and returns to the invitation link", async () => {
    mocks.cookies.mockResolvedValue({ delete: vi.fn(), set: vi.fn() });
    mocks.authenticateUser.mockResolvedValue(memberWithoutVendor);
    mocks.invitationFindFirst.mockResolvedValue({ id: "invitation-1" });

    await expect(loginAction(loginWithNext("/invitations/accept?token=abc"))).rejects.toThrow("redirect:/invitations/accept?token=abc");
    expect(mocks.invitationFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ email: "member@example.com", acceptedAt: null, revokedAt: null }),
    }));
    expect(mocks.createUserSession).toHaveBeenCalledWith(expect.objectContaining({ userId: "user-2", vendorId: null }));
  });

  it.each(["/dashboard", "/\t/evil.example", "//evil.example"])("ignores a non-invitation next %j for such a session", async (next) => {
    mocks.cookies.mockResolvedValue({ delete: vi.fn(), set: vi.fn() });
    mocks.authenticateUser.mockResolvedValue(memberWithoutVendor);
    mocks.invitationFindFirst.mockResolvedValue({ id: "invitation-1" });

    await expect(loginAction(loginWithNext(next))).rejects.toThrow(/^redirect:\/invitations\/accept$/u);
  });

  it("sends an enrolled account through MFA before the invitation", async () => {
    mocks.cookies.mockResolvedValue({ delete: vi.fn(), set: vi.fn() });
    mocks.authenticateUser.mockResolvedValue({ ...memberWithoutVendor, user: { ...memberWithoutVendor.user, mfaFactor: { id: "factor" } } });
    mocks.invitationFindFirst.mockResolvedValue({ id: "invitation-1" });

    await expect(loginAction(loginWithNext("/invitations/accept?token=abc"))).rejects.toThrow(
      "redirect:/mfa/verify?next=%2Finvitations%2Faccept%3Ftoken%3Dabc",
    );
  });

  it.each([[429, "rate_limited"], [503, "temporarily_unavailable"]])(
    "applies the per-address account limit (%s) before checking the password (#462 m4)",
    async (status, error) => {
      mocks.checkAccountRateLimit.mockResolvedValueOnce(new Response(null, { status }));
      await expect(loginAction(loginFormData())).rejects.toThrow(`redirect:/login?error=${error}`);
      expect(mocks.checkAccountRateLimit).toHaveBeenCalledWith("login_account", "member@example.com");
      expect(mocks.authenticateUser).not.toHaveBeenCalled();
    },
  );
});

describe("login for a partner-only account", () => {
  const partnerOnly = {
    user: { id: "user-p", email: "partner@example.com", platformRole: "none", mfaFactor: null },
    vendor: null,
    member: null,
    isPlatformAdmin: false,
    partnerPortalOnly: true,
    partnerVendorId: "vendor-1",
  };

  function partnerLogin(next?: string) {
    const formData = loginFormData("partner@example.com", "test-fixture-password");
    if (next) formData.set("next", next);
    return formData;
  }

  it("signs in to the partner portal with a session bound to the partner vendor", async () => {
    mocks.cookies.mockResolvedValue({ delete: vi.fn(), set: vi.fn() });
    mocks.authenticateUser.mockResolvedValue(partnerOnly);

    await expect(loginAction(partnerLogin("/dashboard"))).rejects.toThrow(/^redirect:\/affiliate-portal$/u);
    expect(mocks.createUserSession).toHaveBeenCalledWith(expect.objectContaining({ userId: "user-p", vendorId: "vendor-1" }));
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "login_success", actorLabel: "partner", actorId: "user-p" }));
    expect(mocks.writeAuditLog).not.toHaveBeenCalledWith(expect.objectContaining({ action: "login_without_active_vendor" }));
  });

  it("verifies an enrolled partner's MFA before the portal", async () => {
    mocks.cookies.mockResolvedValue({ delete: vi.fn(), set: vi.fn() });
    mocks.authenticateUser.mockResolvedValue({ ...partnerOnly, user: { ...partnerOnly.user, mfaFactor: { id: "factor" } } });

    await expect(loginAction(partnerLogin())).rejects.toThrow("redirect:/mfa/verify?next=%2Faffiliate-portal");
  });

  it("returns a partner with a pending invitation to that invitation only when asked", async () => {
    mocks.cookies.mockResolvedValue({ delete: vi.fn(), set: vi.fn() });
    mocks.authenticateUser.mockResolvedValue(partnerOnly);
    mocks.invitationFindFirst.mockResolvedValue({ id: "invitation-1" });

    await expect(loginAction(partnerLogin("/invitations/accept?token=abc"))).rejects.toThrow("redirect:/invitations/accept?token=abc");
    await expect(loginAction(partnerLogin("/dashboard"))).rejects.toThrow(/^redirect:\/affiliate-portal$/u);
  });
});

describe("MFA verification lock (#462 m3)", () => {
  it("rejects every attempt while the account is locked, without checking the code", async () => {
    mocks.accountLockRemainingSeconds.mockResolvedValueOnce(1800);
    await expect(verifyMfaAction(mfaVerifyFormData())).rejects.toThrow("redirect:/mfa/verify?error=locked&next=");
    expect(mocks.verifyTotpCode).not.toHaveBeenCalled();
    expect(mocks.markCurrentSessionMfaVerified).not.toHaveBeenCalled();
  });

  it("fails closed when the lock cannot be read", async () => {
    mocks.accountLockRemainingSeconds.mockRejectedValueOnce(new Error("synthetic outage"));
    await expect(verifyMfaAction(mfaVerifyFormData())).rejects.toThrow("redirect:/mfa/verify?error=temporarily_unavailable");
    expect(mocks.verifyTotpCode).not.toHaveBeenCalled();
  });

  it("locks for an hour once the daily failure limit is exceeded", async () => {
    mocks.verifyTotpCode.mockReturnValueOnce(false);
    mocks.consumeAccountRateLimit.mockResolvedValueOnce({ allowed: false, count: 51, retryAfterSeconds: 3600 });

    await expect(verifyMfaAction(mfaVerifyFormData("000000"))).rejects.toThrow("redirect:/mfa/verify?error=locked");
    expect(mocks.consumeAccountRateLimit).toHaveBeenCalledWith("mfa_verification_failures", "admin-1");
    expect(mocks.lockAccount).toHaveBeenCalledWith("mfa_verification_lock", "admin-1");
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "mfa_verification_locked" }));
  });

  it("counts a failure without locking below the daily limit", async () => {
    mocks.verifyTotpCode.mockReturnValueOnce(false);
    await expect(verifyMfaAction(mfaVerifyFormData("000000"))).rejects.toThrow("redirect:/mfa/verify?error=invalid");
    expect(mocks.consumeAccountRateLimit).toHaveBeenCalledWith("mfa_verification_failures", "admin-1");
    expect(mocks.lockAccount).not.toHaveBeenCalled();
  });
});

describe("COV-04 login success attribution", () => {
  it("creates a vendor session, clears the legacy cookie, audits success, and redirects to the dashboard", async () => {
    const cookieStore = { delete: vi.fn(), set: vi.fn() };
    mocks.cookies.mockResolvedValue(cookieStore);
    mocks.authenticateUser.mockResolvedValue({
      user: { id: "user-1", email: "member@example.com", platformRole: "none", mfaFactor: null },
      vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-1" },
      member: { role: "owner" },
      isPlatformAdmin: false,
    });

    await expect(loginAction(loginFormData())).rejects.toThrow("redirect:/dashboard");

    expect(mocks.createUserSession).toHaveBeenCalledWith({
      userId: "user-1",
      vendorId: "vendor-1",
      ipAddress: "203.0.113.10",
      userAgent: "CelebrateDeal test",
      platformRole: "none",
    });
    expect(cookieStore.set.mock.calls[0]?.slice(0, 2)).toEqual([
      "__Host-celebrate_session",
      "test-fixture-session-token",
    ]);
    expect(cookieStore.set.mock.calls[0]?.[2]).toMatchObject({ httpOnly: true, secure: true, path: "/", sameSite: "lax" });
    expect(cookieStore.delete).toHaveBeenCalledWith(expect.objectContaining({ name: "celebrate_session", secure: true }));
    expect(cookieStore.delete).toHaveBeenCalledWith("celebrate_vendor_id");
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "login_success",
      actorId: "user-1",
      vendorId: "vendor-1",
    }));
  });

  it("routes a platform administrator without MFA to the admin dashboard and preserves the success audit", async () => {
    mocks.authenticateUser.mockResolvedValue({
      user: { id: "admin-1", email: "admin@example.com", platformRole: "platform_admin", mfaFactor: null },
      vendor: null,
      member: null,
      isPlatformAdmin: true,
    });

    await expect(loginAction(loginFormData("admin@example.com"))).rejects.toThrow("redirect:/admin/billing/dashboard");
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "login_success",
      actorLabel: "platform_admin",
      targetId: "admin-1",
    }));
  });

  it("routes a platform administrator with MFA to the verification challenge", async () => {
    mocks.authenticateUser.mockResolvedValue({
      user: {
        id: "admin-1",
        email: "admin@example.com",
        platformRole: "platform_admin",
        mfaFactor: { id: "factor-1" },
      },
      vendor: null,
      member: null,
      isPlatformAdmin: true,
    });

    await expect(loginAction(loginFormData("admin@example.com"))).rejects.toThrow(
      "redirect:/mfa/verify?next=%2Fadmin%2Fbilling%2Fdashboard",
    );
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "login_success",
      actorLabel: "platform_admin",
    }));
  });

  it("routes a vendor with enabled MFA to verification before the dashboard", async () => {
    mocks.authenticateUser.mockResolvedValue({
      user: { id: "owner-1", email: "owner@example.com", platformRole: "none", mfaFactor: { id: "factor-1" } },
      vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-1" },
      member: { role: "owner" },
      isPlatformAdmin: false,
    });

    await expect(loginAction(loginFormData("owner@example.com"))).rejects.toThrow("redirect:/mfa/verify?next=%2Fdashboard");
    expect(mocks.createUserSession).toHaveBeenCalledWith(expect.objectContaining({ vendorId: "vendor-1" }));
  });
});

describe("FIN-01 payout account selection boundary", () => {
  it("prefers a platform account over an earlier BYO account and persists only a masked display", async () => {
    mocks.settlementFindMany.mockResolvedValueOnce([{
      id: "settlement-fin-01",
      vendorId: "vendor-1",
      finalPayoutAmountCents: 12_000,
      vendor: {
        name: "Finance Vendor",
        paymentAccounts: [
          {
            mode: "byo",
            status: "active",
            bankAccountEncrypted: null,
            bankAccountLegacyName: "BYO Account",
            bankCodeLegacy: "999",
            bankAccountLegacyNumber: "byo-raw-account",
          },
          {
            mode: "platform",
            status: "active",
            bankAccountEncrypted: null,
            bankAccountLegacyName: "Platform Account",
            bankCodeLegacy: "700",
            bankAccountLegacyNumber: "platform-raw-account",
          },
        ],
      },
    }]);
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      payoutBatch: { create: mocks.payoutBatchCreate },
      settlement: { updateMany: mocks.settlementUpdateMany },
      payoutItem: { create: mocks.payoutItemCreate },
    }));

    const formData = new FormData();
    formData.append("settlementIds", "settlement-fin-01");

    await expect(createPayoutBatchAction(formData)).rejects.toThrow(
      "redirect:/admin/billing/payouts",
    );

    expect(mocks.payoutItemCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        bankCodeDisplay: "700",
        bankAccountDisplayNumber: "****ount",
      }),
    });
    expect(JSON.stringify(mocks.payoutItemCreate.mock.calls)).not.toContain("platform-raw-account");
    expect(JSON.stringify(mocks.payoutItemCreate.mock.calls)).not.toContain("byo-raw-account");
  });
});

describe("FIN-02 settlement mutation invariants", () => {
  const updatedAt = new Date("2026-08-05T08:00:00.000Z");
  const settlement = {
    id: "settlement-fin-02",
    vendorId: "vendor-1",
    monthKey: "2026-08",
    payoutableAmountCents: 10_000,
    adjustmentAmountCents: 0,
    adjustmentReason: null,
    finalPayoutAmountCents: 10_000,
    status: "draft",
    lockedAt: null,
    updatedAt,
  };

  function adjustmentFormData(adjustmentAmount: string) {
    const formData = new FormData();
    formData.set("id", settlement.id);
    formData.set("adjustmentAmount", adjustmentAmount);
    formData.set("adjustmentReason", "synthetic finance review");
    return formData;
  }

  function lockFormData() {
    const formData = new FormData();
    formData.set("id", settlement.id);
    return formData;
  }

  it("rejects a negative generated payout before settlement or invoice writes", async () => {
    mocks.generateSettlementForVendor.mockRejectedValueOnce(new BillingCycleError("negative_payout"));

    await expect(generateSettlementAction(settlementFormData("2026-08"))).rejects.toThrow(
      "redirect:/admin/billing/settlements?error=negative_payout",
    );

    expect(mocks.generateSettlementForVendor).toHaveBeenCalledWith("vendor-1", "2026-08");
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it.each(["unclassified_payment_purpose", "carry_forward_target_locked"] as const)("redirects %s to its own message instead of missing", async (code) => {
    mocks.generateSettlementForVendor.mockRejectedValueOnce(new BillingCycleError(code));

    await expect(generateSettlementAction(settlementFormData("2026-08"))).rejects.toThrow(
      `redirect:/admin/billing/settlements?error=${code}`,
    );
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("names the merchant and month that wait for a stream usage reconciliation (A21-01 MINOR-B)", async () => {
    mocks.generateSettlementForVendor.mockRejectedValueOnce(new BillingCycleError("stream_reconciliation_required"));

    await expect(generateSettlementAction(settlementFormData("2026-08"))).rejects.toThrow(
      "redirect:/admin/billing/settlements?error=stream_reconciliation_required&vendor=vendor-1&month=2026-08",
    );
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("fails a settlement regeneration when its optimistic conditional write loses", async () => {
    mocks.generateSettlementForVendor.mockRejectedValueOnce(new BillingCycleError("conflict"));

    await expect(generateSettlementAction(settlementFormData("2026-08"))).rejects.toThrow(
      "redirect:/admin/billing/settlements?error=conflict",
    );

    expect(mocks.generateSettlementForVendor).toHaveBeenCalledWith("vendor-1", "2026-08");
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("classifies a concurrent first-generation unique conflict without auditing success", async () => {
    mocks.generateSettlementForVendor.mockRejectedValueOnce({ code: "P2002" });

    await expect(generateSettlementAction(settlementFormData("2026-08"))).rejects.toThrow(
      "redirect:/admin/billing/settlements?error=conflict",
    );

    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it.each(["1e3", "12abc", "10.5", "1,00", "", "--5"])("rejects a malformed adjustment amount %j before any write (F-049)", async (amount) => {
    await expect(updateSettlementAdjustmentAction(adjustmentFormData(amount))).rejects.toThrow(
      "redirect:/admin/billing/settlements?error=invalid_adjustment",
    );
    expect(mocks.submitSettlementAdjustment).not.toHaveBeenCalled();
  });

  it("requires an adjustment reason", async () => {
    const formData = adjustmentFormData("100");
    formData.set("adjustmentReason", "   ");
    await expect(updateSettlementAdjustmentAction(formData)).rejects.toThrow(
      "redirect:/admin/billing/settlements?error=adjustment_reason_required",
    );
    expect(mocks.submitSettlementAdjustment).not.toHaveBeenCalled();
  });

  it("submits a strict whole-NT$ adjustment with the server actor and maps domain errors", async () => {
    mocks.submitSettlementAdjustment.mockResolvedValueOnce({ outcome: "applied", settlement });
    await expect(updateSettlementAdjustmentAction(adjustmentFormData("-1,000"))).rejects.toThrow(
      "redirect:/admin/billing/settlements",
    );
    expect(mocks.submitSettlementAdjustment).toHaveBeenCalledWith(expect.any(Object), {
      settlementId: settlement.id,
      amountCents: -100_000,
      reason: "synthetic finance review",
      actor: { id: "finance-1", label: expect.any(String) },
    });

    mocks.submitSettlementAdjustment.mockRejectedValueOnce(new SettlementAdjustmentError("negative_payout"));
    await expect(updateSettlementAdjustmentAction(adjustmentFormData("-101"))).rejects.toThrow(
      "redirect:/admin/billing/settlements?error=negative_payout",
    );
  });

  it("reports a large adjustment as waiting for a second approver", async () => {
    mocks.submitSettlementAdjustment.mockResolvedValueOnce({ outcome: "pending_approval", request: { id: "request-1" } });
    await expect(updateSettlementAdjustmentAction(adjustmentFormData("60000"))).rejects.toThrow(
      "redirect:/admin/billing/settlements?status=adjustment_pending",
    );
  });

  it("routes approval and rejection through the finance admin with the posted request id", async () => {
    const formData = new FormData();
    formData.set("requestId", "request-1");
    mocks.approveSettlementAdjustment.mockRejectedValueOnce(new SettlementAdjustmentError("same_approver"));
    await expect(approveSettlementAdjustmentAction(formData)).rejects.toThrow(
      "redirect:/admin/billing/settlements?error=same_approver",
    );
    mocks.approveSettlementAdjustment.mockResolvedValueOnce({});
    await expect(approveSettlementAdjustmentAction(formData)).rejects.toThrow(
      "redirect:/admin/billing/settlements?status=adjustment_approved",
    );
    expect(mocks.approveSettlementAdjustment).toHaveBeenLastCalledWith(expect.any(Object), {
      requestId: "request-1",
      actor: { id: "finance-1", label: expect.any(String) },
    });
    mocks.rejectSettlementAdjustment.mockResolvedValueOnce({});
    await expect(rejectSettlementAdjustmentAction(formData)).rejects.toThrow(
      "redirect:/admin/billing/settlements?status=adjustment_rejected",
    );
  });

  it("rejects locking a negative settlement before touching commissions", async () => {
    mocks.settlementFindUnique.mockResolvedValueOnce({ ...settlement, finalPayoutAmountCents: -1 });

    await expect(lockSettlementAction(lockFormData())).rejects.toThrow(
      "redirect:/admin/billing/settlements?error=negative_payout",
    );

    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.affiliateCommissionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("does not lock commissions when the settlement claim loses a race", async () => {
    mocks.settlementFindUnique.mockResolvedValueOnce(settlement);
    mocks.settlementUpdateMany.mockResolvedValueOnce({ count: 0 });
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      settlementAdjustmentRequest: { findMany: mocks.settlementAdjustmentRequestFindMany, updateMany: mocks.settlementAdjustmentRequestUpdateMany },
      auditLog: { create: mocks.auditLogCreate },
      affiliateCommission: {
        findMany: mocks.affiliateCommissionFindMany,
        updateMany: mocks.affiliateCommissionUpdateMany,
      },
      affiliateCommissionLedgerEntry: { groupBy: mocks.affiliateCommissionLedgerEntryGroupBy, findMany: mocks.affiliateCommissionLedgerEntryFindMany },
      affiliatePayout: {
        findMany: mocks.affiliatePayoutFindMany,
        createMany: mocks.affiliatePayoutCreateMany,
      },
      settlement: {
        findMany: mocks.settlementFindMany,
        findUnique: mocks.settlementFindUnique,
        updateMany: mocks.settlementUpdateMany,
      },
      courseCommissionAllocation: {
        findMany: mocks.courseCommissionAllocationFindMany,
        findUnique: mocks.courseCommissionAllocationFindUnique,
      },
      courseCommissionLedgerEntry: {
        aggregate: mocks.courseCommissionLedgerEntryAggregate,
        findUnique: mocks.courseCommissionLedgerEntryFindUnique,
        create: mocks.courseCommissionLedgerEntryCreate,
      },
      coursePayout: {
        groupBy: async () => [],
        findUnique: mocks.coursePayoutFindUnique,
        findUniqueOrThrow: mocks.coursePayoutFindUniqueOrThrow,
        create: mocks.coursePayoutCreate,
        updateMany: mocks.coursePayoutUpdateMany,
      },
    }));

    await expect(lockSettlementAction(lockFormData())).rejects.toThrow(
      "redirect:/admin/billing/settlements?error=conflict",
    );

    expect(mocks.affiliateCommissionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("allows a zero-value settlement to lock while preserving the conditional version predicate", async () => {
    const zeroSettlement = { ...settlement, finalPayoutAmountCents: 0 };
    const lockedSettlement = {
      ...zeroSettlement,
      status: "locked",
      lockedAt: new Date("2026-08-05T08:01:00.000Z"),
    };
    mocks.settlementFindUnique
      .mockResolvedValueOnce(zeroSettlement)
      .mockResolvedValueOnce(lockedSettlement);
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      settlementAdjustmentRequest: { findMany: mocks.settlementAdjustmentRequestFindMany, updateMany: mocks.settlementAdjustmentRequestUpdateMany },
      auditLog: { create: mocks.auditLogCreate },
      affiliateCommission: {
        findMany: mocks.affiliateCommissionFindMany,
        updateMany: mocks.affiliateCommissionUpdateMany,
      },
      affiliateCommissionLedgerEntry: { groupBy: mocks.affiliateCommissionLedgerEntryGroupBy, findMany: mocks.affiliateCommissionLedgerEntryFindMany },
      affiliatePayout: {
        findMany: mocks.affiliatePayoutFindMany,
        createMany: mocks.affiliatePayoutCreateMany,
      },
      settlement: {
        findMany: mocks.settlementFindMany,
        findUnique: mocks.settlementFindUnique,
        updateMany: mocks.settlementUpdateMany,
      },
      courseCommissionAllocation: {
        findMany: mocks.courseCommissionAllocationFindMany,
        findUnique: mocks.courseCommissionAllocationFindUnique,
      },
      courseCommissionLedgerEntry: {
        aggregate: mocks.courseCommissionLedgerEntryAggregate,
        findUnique: mocks.courseCommissionLedgerEntryFindUnique,
        create: mocks.courseCommissionLedgerEntryCreate,
      },
      coursePayout: {
        groupBy: async () => [],
        findUnique: mocks.coursePayoutFindUnique,
        findUniqueOrThrow: mocks.coursePayoutFindUniqueOrThrow,
        create: mocks.coursePayoutCreate,
        updateMany: mocks.coursePayoutUpdateMany,
      },
    }));

    await expect(lockSettlementAction(lockFormData())).rejects.toThrow(
      "redirect:/admin/billing/settlements",
    );

    expect(mocks.settlementUpdateMany).toHaveBeenCalledWith({
      where: { id: settlement.id, lockedAt: null, updatedAt },
      data: expect.objectContaining({ status: "locked", lockedBy: "finance-1" }),
    });
    expect(mocks.affiliateCommissionUpdateMany).toHaveBeenCalledOnce();
    // F-049 (review m-4): pending adjustments are looked up and closed inside the lock transaction.
    expect(mocks.settlementAdjustmentRequestFindMany).toHaveBeenCalledWith({
      where: { vendorId: settlement.vendorId, settlementId: settlement.id, status: "pending" },
    });
    // F-039 / A9-01: the lock re-checks refunds, carries and open oversold refunds in a Serializable transaction.
    expect(mocks.assertSettlementLockable).toHaveBeenCalledWith(expect.any(Object), lockedSettlement);
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable", timeout: 30_000 });
  });

  it.each([
    ["refunds or carries changed after it was calculated (F-039)", () => new mocks.SettlementInputsChangedError(), "stale_settlement"],
    // Review MINOR-1: the page lists this settlement's blocking work items.
    ["vendor still has an open oversold refund (A9-01)", () => new mocks.SettlementOversoldRefundPendingError(), `oversold_refund_pending&settlement=${settlement.id}`],
  ])("refuses to lock a settlement whose %s", async (_label, error, code) => {
    mocks.settlementFindUnique.mockResolvedValueOnce(settlement).mockResolvedValueOnce({ ...settlement, status: "locked" });
    mocks.assertSettlementLockable.mockRejectedValueOnce(error());
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      settlement: { findMany: mocks.settlementFindMany, findUnique: mocks.settlementFindUnique, updateMany: mocks.settlementUpdateMany },
      affiliateCommission: { findMany: mocks.affiliateCommissionFindMany, updateMany: mocks.affiliateCommissionUpdateMany },
    }));

    await expect(lockSettlementAction(lockFormData())).rejects.toThrow(
      `redirect:/admin/billing/settlements?error=${code}`,
    );

    expect(mocks.affiliateCommissionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it.each(["draft_before_month_end", "invoice_missing"])("does not start the lock when platform fees would be lost: %s (A21-01)", async (code) => {
    mocks.settlementFindUnique.mockResolvedValueOnce(settlement);
    mocks.settlementLockBillingError.mockResolvedValueOnce(code);
    await expect(lockSettlementAction(lockFormData())).rejects.toThrow(`redirect:/admin/billing/settlements?error=${code}&settlement=${settlement.id}`);
    expect(mocks.settlementLockBillingError).toHaveBeenCalledExactlyOnceWith(settlement);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("does not lock when an invoice or a plan was booked after the check (A21-01 NIT-B)", async () => {
    mocks.settlementFindUnique.mockResolvedValueOnce(settlement).mockResolvedValueOnce({ ...settlement, status: "locked" });
    mocks.settlementInvoiceBasis.mockResolvedValueOnce("no_plan").mockResolvedValueOnce("plan:subscription-1:true");
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      settlement: { findMany: mocks.settlementFindMany, findUnique: mocks.settlementFindUnique, updateMany: mocks.settlementUpdateMany },
      affiliateCommission: { findMany: mocks.affiliateCommissionFindMany, updateMany: mocks.affiliateCommissionUpdateMany },
    }));

    await expect(lockSettlementAction(lockFormData())).rejects.toThrow("redirect:/admin/billing/settlements?error=conflict");

    expect(mocks.assertSettlementLockable).not.toHaveBeenCalled();
    expect(mocks.affiliateCommissionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it.each([
    ["a deadlock Prisma reports without P2034 (E-3)", () => new Prisma.PrismaClientUnknownRequestError("ERROR: deadlock detected", { clientVersion: "test" }), "conflict"],
    ["a serialization failure", () => new Prisma.PrismaClientKnownRequestError("write conflict", { code: "P2034", clientVersion: "test" }), "conflict"],
    ["a transaction that ran out of time", () => new Prisma.PrismaClientKnownRequestError("expired transaction", { code: "P2028", clientVersion: "test" }), "lock_busy"],
  ])("tells finance to lock again after %s", async (_label, error, code) => {
    mocks.settlementFindUnique.mockResolvedValueOnce(settlement);
    mocks.transaction.mockRejectedValueOnce(error());
    await expect(lockSettlementAction(lockFormData())).rejects.toThrow(`redirect:/admin/billing/settlements?error=${code}`);
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("closes a pending large adjustment as rejected_by_lock with an audit row (review m-4)", async () => {
    mocks.settlementFindUnique.mockResolvedValueOnce(settlement).mockResolvedValueOnce({ ...settlement, status: "locked" });
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      settlementAdjustmentRequest: { findMany: mocks.settlementAdjustmentRequestFindMany, updateMany: mocks.settlementAdjustmentRequestUpdateMany },
      auditLog: { create: mocks.auditLogCreate },
      affiliateCommission: { findMany: mocks.affiliateCommissionFindMany, updateMany: mocks.affiliateCommissionUpdateMany },
      affiliateCommissionLedgerEntry: { groupBy: mocks.affiliateCommissionLedgerEntryGroupBy, findMany: mocks.affiliateCommissionLedgerEntryFindMany },
      affiliatePayout: { findMany: mocks.affiliatePayoutFindMany, createMany: mocks.affiliatePayoutCreateMany },
      settlement: { findMany: mocks.settlementFindMany, findUnique: mocks.settlementFindUnique, updateMany: mocks.settlementUpdateMany },
      courseCommissionAllocation: { findMany: mocks.courseCommissionAllocationFindMany, findUnique: mocks.courseCommissionAllocationFindUnique },
      courseCommissionLedgerEntry: {
        aggregate: mocks.courseCommissionLedgerEntryAggregate, findUnique: mocks.courseCommissionLedgerEntryFindUnique, create: mocks.courseCommissionLedgerEntryCreate,
      },
      coursePayout: {
        groupBy: async () => [],
        findUnique: mocks.coursePayoutFindUnique, findUniqueOrThrow: mocks.coursePayoutFindUniqueOrThrow,
        create: mocks.coursePayoutCreate, updateMany: mocks.coursePayoutUpdateMany,
      },
    }));
    mocks.settlementAdjustmentRequestFindMany.mockResolvedValueOnce([
      { id: "request-1", vendorId: settlement.vendorId, settlementId: settlement.id, requestedBy: "admin-a", status: "pending" },
    ]);
    await expect(lockSettlementAction(lockFormData())).rejects.toThrow("redirect:/admin/billing/settlements");
    expect(mocks.settlementAdjustmentRequestUpdateMany).toHaveBeenCalledWith({
      where: { id: "request-1", vendorId: settlement.vendorId, status: "pending" },
      data: { status: "rejected_by_lock", reviewedBy: "finance-1", reviewedAt: expect.any(Date) },
    });
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({ data: expect.objectContaining({
      action: "reject_settlement_adjustment_on_lock", targetId: settlement.id,
      after: expect.objectContaining({ requestId: "request-1", requestedBy: "admin-a", status: "rejected_by_lock" }),
    }) });
  });

  it("creates one merchant-owned AffiliatePayout per affiliate from immutable ledger balances", async () => {
    const lockedSettlement = {
      ...settlement,
      status: "locked",
      lockedAt: new Date("2026-08-05T08:01:00.000Z"),
    };
    mocks.settlementFindUnique
      .mockResolvedValueOnce(settlement)
      .mockResolvedValueOnce(lockedSettlement);
    mocks.affiliateCommissionFindMany.mockResolvedValueOnce([
      { id: "commission-a1", affiliateId: "affiliate-a", commissionBaseAmountCents: 10_000, netReferenceAmountCents: 8_600 },
      { id: "commission-a2", affiliateId: "affiliate-a", commissionBaseAmountCents: 5_000, netReferenceAmountCents: 4_300 },
      { id: "commission-b1", affiliateId: "affiliate-b", commissionBaseAmountCents: 2_000, netReferenceAmountCents: 1_720 },
    ]);
    mocks.affiliateCommissionLedgerEntryGroupBy.mockResolvedValueOnce([
      { affiliateCommissionId: "commission-a1", _sum: { amountCents: 300 } },
      { affiliateCommissionId: "commission-a2", _sum: { amountCents: 200 } },
      { affiliateCommissionId: "commission-b1", _sum: { amountCents: 0 } },
    ]);
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      settlementAdjustmentRequest: { findMany: mocks.settlementAdjustmentRequestFindMany, updateMany: mocks.settlementAdjustmentRequestUpdateMany },
      auditLog: { create: mocks.auditLogCreate },
      affiliateCommission: {
        findMany: mocks.affiliateCommissionFindMany,
        updateMany: mocks.affiliateCommissionUpdateMany,
      },
      affiliateCommissionLedgerEntry: { groupBy: mocks.affiliateCommissionLedgerEntryGroupBy, findMany: mocks.affiliateCommissionLedgerEntryFindMany },
      affiliatePayout: {
        findMany: mocks.affiliatePayoutFindMany,
        createMany: mocks.affiliatePayoutCreateMany,
      },
      settlement: {
        findMany: mocks.settlementFindMany,
        findUnique: mocks.settlementFindUnique,
        updateMany: mocks.settlementUpdateMany,
      },
      courseCommissionAllocation: {
        findMany: mocks.courseCommissionAllocationFindMany,
        findUnique: mocks.courseCommissionAllocationFindUnique,
      },
      courseCommissionLedgerEntry: {
        aggregate: mocks.courseCommissionLedgerEntryAggregate,
        findUnique: mocks.courseCommissionLedgerEntryFindUnique,
        create: mocks.courseCommissionLedgerEntryCreate,
      },
      coursePayout: {
        groupBy: async () => [],
        findUnique: mocks.coursePayoutFindUnique,
        findUniqueOrThrow: mocks.coursePayoutFindUniqueOrThrow,
        create: mocks.coursePayoutCreate,
        updateMany: mocks.coursePayoutUpdateMany,
      },
    }));

    await expect(lockSettlementAction(lockFormData())).rejects.toThrow(
      "redirect:/admin/billing/settlements",
    );

    expect(mocks.affiliateCommissionFindMany).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-1",
        monthKey: "2026-08",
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
    expect(mocks.affiliateCommissionLedgerEntryGroupBy).toHaveBeenCalledExactlyOnceWith({
      by: ["affiliateCommissionId"],
      where: { vendorId: "vendor-1", affiliateCommissionId: { in: ["commission-a1", "commission-a2", "commission-b1"] } },
      _sum: { amountCents: true },
    });
    expect(mocks.affiliatePayoutCreateMany).toHaveBeenCalledExactlyOnceWith({
      data: [{
        vendorId: "vendor-1",
        affiliateId: "affiliate-a",
        monthKey: "2026-08",
        commissionAmountCents: 500,
        heldAmountCents: 0,
        adjustmentAmountCents: 0,
        finalAmountCents: 500,
        grossSalesAmountCents: 15_000,
        netReferenceAmountCents: 12_900,
        status: "pending",
      }],
    });
    expect(mocks.affiliatePayoutFindMany).toHaveBeenCalledWith({ where: { vendorId: "vendor-1", monthKey: "2026-08" } });
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "lock_settlement" }));
  });

  it("keeps an existing matching AffiliatePayout idempotent without creating another row", async () => {
    const lockedSettlement = { ...settlement, status: "locked", lockedAt: new Date("2026-08-05T08:01:00.000Z") };
    mocks.settlementFindUnique
      .mockResolvedValueOnce(settlement)
      .mockResolvedValueOnce(lockedSettlement);
    mocks.affiliateCommissionFindMany.mockResolvedValueOnce([{ id: "commission-a1", affiliateId: "affiliate-a" }]);
    mocks.affiliateCommissionLedgerEntryGroupBy.mockResolvedValueOnce([{ affiliateCommissionId: "commission-a1", _sum: { amountCents: 500 } }]);
    mocks.affiliatePayoutFindMany.mockResolvedValueOnce([{
      id: "affiliate-payout-1",
      affiliateId: "affiliate-a",
      commissionAmountCents: 500,
      adjustmentAmountCents: 0,
      finalAmountCents: 500,
      status: "pending",
    }]);
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      settlementAdjustmentRequest: { findMany: mocks.settlementAdjustmentRequestFindMany, updateMany: mocks.settlementAdjustmentRequestUpdateMany },
      auditLog: { create: mocks.auditLogCreate },
      affiliateCommission: {
        findMany: mocks.affiliateCommissionFindMany,
        updateMany: mocks.affiliateCommissionUpdateMany,
      },
      affiliateCommissionLedgerEntry: { groupBy: mocks.affiliateCommissionLedgerEntryGroupBy, findMany: mocks.affiliateCommissionLedgerEntryFindMany },
      affiliatePayout: {
        findMany: mocks.affiliatePayoutFindMany,
        createMany: mocks.affiliatePayoutCreateMany,
      },
      settlement: {
        findMany: mocks.settlementFindMany,
        findUnique: mocks.settlementFindUnique,
        updateMany: mocks.settlementUpdateMany,
      },
      courseCommissionAllocation: {
        findMany: mocks.courseCommissionAllocationFindMany,
        findUnique: mocks.courseCommissionAllocationFindUnique,
      },
      courseCommissionLedgerEntry: {
        aggregate: mocks.courseCommissionLedgerEntryAggregate,
        findUnique: mocks.courseCommissionLedgerEntryFindUnique,
        create: mocks.courseCommissionLedgerEntryCreate,
      },
      coursePayout: {
        groupBy: async () => [],
        findUnique: mocks.coursePayoutFindUnique,
        findUniqueOrThrow: mocks.coursePayoutFindUniqueOrThrow,
        create: mocks.coursePayoutCreate,
        updateMany: mocks.coursePayoutUpdateMany,
      },
    }));

    await expect(lockSettlementAction(lockFormData())).rejects.toThrow(
      "redirect:/admin/billing/settlements",
    );

    expect(mocks.affiliatePayoutCreateMany).not.toHaveBeenCalled();
  });

  it("fails closed when an existing AffiliatePayout amount disagrees with the ledger", async () => {
    const lockedSettlement = { ...settlement, status: "locked", lockedAt: new Date("2026-08-05T08:01:00.000Z") };
    mocks.settlementFindUnique
      .mockResolvedValueOnce(settlement)
      .mockResolvedValueOnce(lockedSettlement);
    mocks.affiliateCommissionFindMany.mockResolvedValueOnce([{ id: "commission-a1", affiliateId: "affiliate-a" }]);
    mocks.affiliateCommissionLedgerEntryGroupBy.mockResolvedValueOnce([{ affiliateCommissionId: "commission-a1", _sum: { amountCents: 500 } }]);
    mocks.affiliatePayoutFindMany.mockResolvedValueOnce([{
      id: "affiliate-payout-1",
      affiliateId: "affiliate-a",
      commissionAmountCents: 400,
      adjustmentAmountCents: 0,
      finalAmountCents: 400,
      status: "pending",
    }]);
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      settlementAdjustmentRequest: { findMany: mocks.settlementAdjustmentRequestFindMany, updateMany: mocks.settlementAdjustmentRequestUpdateMany },
      auditLog: { create: mocks.auditLogCreate },
      affiliateCommission: {
        findMany: mocks.affiliateCommissionFindMany,
        updateMany: mocks.affiliateCommissionUpdateMany,
      },
      affiliateCommissionLedgerEntry: { groupBy: mocks.affiliateCommissionLedgerEntryGroupBy, findMany: mocks.affiliateCommissionLedgerEntryFindMany },
      affiliatePayout: {
        findMany: mocks.affiliatePayoutFindMany,
        createMany: mocks.affiliatePayoutCreateMany,
      },
      settlement: {
        findMany: mocks.settlementFindMany,
        findUnique: mocks.settlementFindUnique,
        updateMany: mocks.settlementUpdateMany,
      },
    }));

    await expect(lockSettlementAction(lockFormData())).rejects.toThrow(
      "redirect:/admin/billing/settlements?error=conflict",
    );

    expect(mocks.affiliatePayoutCreateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("fails closed when an existing AffiliatePayout gross or net snapshot disagrees with its locked commissions", async () => {
    const lockedSettlement = { ...settlement, status: "locked", lockedAt: new Date("2026-08-05T08:01:00.000Z") };
    mocks.settlementFindUnique
      .mockResolvedValueOnce(settlement)
      .mockResolvedValueOnce(lockedSettlement);
    mocks.affiliateCommissionFindMany.mockResolvedValueOnce([{
      id: "commission-a1",
      affiliateId: "affiliate-a",
      commissionBaseAmountCents: 10_000,
      netReferenceAmountCents: 8_600,
    }]);
    mocks.affiliateCommissionLedgerEntryGroupBy.mockResolvedValueOnce([{ affiliateCommissionId: "commission-a1", _sum: { amountCents: 500 } }]);
    mocks.affiliatePayoutFindMany.mockResolvedValueOnce([{
      id: "affiliate-payout-1",
      affiliateId: "affiliate-a",
      commissionAmountCents: 500,
      adjustmentAmountCents: 0,
      finalAmountCents: 500,
      grossSalesAmountCents: 9_999,
      netReferenceAmountCents: 8_600,
      status: "pending",
    }]);
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      settlementAdjustmentRequest: { findMany: mocks.settlementAdjustmentRequestFindMany, updateMany: mocks.settlementAdjustmentRequestUpdateMany },
      auditLog: { create: mocks.auditLogCreate },
      affiliateCommission: {
        findMany: mocks.affiliateCommissionFindMany,
        updateMany: mocks.affiliateCommissionUpdateMany,
      },
      affiliateCommissionLedgerEntry: { groupBy: mocks.affiliateCommissionLedgerEntryGroupBy, findMany: mocks.affiliateCommissionLedgerEntryFindMany },
      affiliatePayout: {
        findMany: mocks.affiliatePayoutFindMany,
        createMany: mocks.affiliatePayoutCreateMany,
      },
      settlement: {
        findMany: mocks.settlementFindMany,
        findUnique: mocks.settlementFindUnique,
        updateMany: mocks.settlementUpdateMany,
      },
    }));

    await expect(lockSettlementAction(lockFormData())).rejects.toThrow(
      "redirect:/admin/billing/settlements?error=conflict",
    );

    expect(mocks.affiliatePayoutCreateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("fails closed when an immutable ledger balance is negative", async () => {
    const lockedSettlement = { ...settlement, status: "locked", lockedAt: new Date("2026-08-05T08:01:00.000Z") };
    mocks.settlementFindUnique
      .mockResolvedValueOnce(settlement)
      .mockResolvedValueOnce(lockedSettlement);
    mocks.affiliateCommissionFindMany.mockResolvedValueOnce([{ id: "commission-a1", affiliateId: "affiliate-a" }]);
    mocks.affiliateCommissionLedgerEntryGroupBy.mockResolvedValueOnce([{ affiliateCommissionId: "commission-a1", _sum: { amountCents: -1 } }]);
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      settlementAdjustmentRequest: { findMany: mocks.settlementAdjustmentRequestFindMany, updateMany: mocks.settlementAdjustmentRequestUpdateMany },
      auditLog: { create: mocks.auditLogCreate },
      affiliateCommission: {
        findMany: mocks.affiliateCommissionFindMany,
        updateMany: mocks.affiliateCommissionUpdateMany,
      },
      affiliateCommissionLedgerEntry: { groupBy: mocks.affiliateCommissionLedgerEntryGroupBy, findMany: mocks.affiliateCommissionLedgerEntryFindMany },
      affiliatePayout: {
        findMany: mocks.affiliatePayoutFindMany,
        createMany: mocks.affiliatePayoutCreateMany,
      },
      settlement: {
        findMany: mocks.settlementFindMany,
        findUnique: mocks.settlementFindUnique,
        updateMany: mocks.settlementUpdateMany,
      },
    }));

    await expect(lockSettlementAction(lockFormData())).rejects.toThrow(
      "redirect:/admin/billing/settlements?error=conflict",
    );

    expect(mocks.affiliatePayoutCreateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });
});

describe("FIN-02 payout account fail-closed boundary", () => {
  const completeAccount = {
    mode: "platform",
    status: "active",
    bankAccountEncrypted: null,
    bankAccountLegacyName: "Synthetic Vendor",
    bankCodeLegacy: "700",
    bankAccountLegacyNumber: "synthetic-account-number",
  };

  function payoutFormData() {
    const formData = new FormData();
    formData.append("settlementIds", "settlement-fin-02-account");
    return formData;
  }

  it.each([
    ["no account", []],
    ["BYO-only", [{ ...completeAccount, mode: "byo" }]],
    ["inactive platform", [{ ...completeAccount, status: "inactive" }]],
    ["incomplete legacy", [{ ...completeAccount, bankCodeLegacy: null }]],
    ["ambiguous platform accounts", [completeAccount, { ...completeAccount }]],
    ["one complete plus one incomplete active platform account", [
      completeAccount,
      { ...completeAccount, bankAccountLegacyNumber: null },
    ]],
    ["unreadable encrypted account", [{
      ...completeAccount,
      bankAccountEncrypted: "invalid-envelope",
      bankAccountLegacyName: null,
      bankCodeLegacy: null,
      bankAccountLegacyNumber: null,
    }]],
  ])("rejects %s before creating a payout transaction", async (_label, paymentAccounts) => {
    mocks.settlementFindMany.mockResolvedValueOnce([{
      id: "settlement-fin-02-account",
      vendorId: "vendor-1",
      finalPayoutAmountCents: 5_000,
      vendor: { name: "Synthetic Vendor", paymentAccounts },
    }]);

    await expect(createPayoutBatchAction(payoutFormData())).rejects.toThrow(
      "redirect:/admin/billing/settlements?error=invalid_payout_account",
    );

    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.payoutBatchCreate).not.toHaveBeenCalled();
    expect(mocks.payoutItemCreate).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });
});

describe("FIN-05 merchant AffiliatePayout outcome workflow", () => {
  const payout = {
    id: "affiliate-payout-fin-05",
    vendorId: "vendor-1",
    affiliateId: "affiliate-1",
    monthKey: "2026-08",
    commissionAmountCents: 500,
    adjustmentAmountCents: 0,
    finalAmountCents: 500,
    status: "pending",
    payoutItemId: null,
    outcomeReference: null,
    outcomeReason: null,
    paidAt: null,
  };
  const commission = { id: "commission-fin-05", vendorId: "vendor-1", affiliateId: "affiliate-1", monthKey: "2026-08", status: "locked" };
  const transitionAt = new Date("2026-08-06T09:00:00.000Z");
  const remunerationProof = { snapshotId: "remuneration-snapshot-fin-05", netPayoutAmountCents: 450 };

  beforeEach(() => {
    // F-025: payout outcomes need a recent MFA step-up. The getter keeps the
    // stamp fresh under the fake clock some cases install.
    mocks.requireVendorFinance.mockResolvedValue({
      vendor: { id: "vendor-1" },
      member: { id: "merchant-finance-1", role: "owner" },
      user: { id: "merchant-finance-user", mfaFactor: { secretEncrypted: "synthetic" } },
      session: { get mfaVerifiedAt() { return new Date(); } },
    });
    mocks.affiliateRemunerationPaymentProof.mockResolvedValue(remunerationProof);
  });

  function outcomeFormData(status = "paid", reason = "merchant transfer confirmed", id = payout.id, outcomeReference = "affiliate-transfer-ref-2026-08") {
    const formData = new FormData();
    formData.set("id", id);
    formData.set("status", status);
    formData.set("reason", reason);
    if (outcomeReference !== undefined) formData.set("outcomeReference", outcomeReference);
    return formData;
  }

  function configureOutcomeTransaction(updatedPayout: Omit<typeof payout, "paidAt"> & { paidAt: Date | null }, commissions = [commission], payerActive = true) {
    mocks.affiliatePayoutFindFirst.mockResolvedValueOnce(payout);
    mocks.affiliatePayoutFindUnique.mockResolvedValueOnce(updatedPayout);
    mocks.affiliateCommissionFindMany.mockResolvedValueOnce(commissions);
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      vendorMember: { findFirst: vi.fn().mockResolvedValue(payerActive ? { id: "synthetic-active-finance" } : null) },
      settlement: { count: vi.fn().mockResolvedValue(0) },
      affiliateCommission: {
        findMany: mocks.affiliateCommissionFindMany,
        updateMany: mocks.affiliateCommissionUpdateMany,
      },
      affiliateCommissionLedgerEntry: {
        aggregate: mocks.affiliateCommissionLedgerEntryAggregate,
        findMany: mocks.affiliateCommissionLedgerEntryFindMany,
        findUnique: mocks.affiliateCommissionLedgerEntryFindUnique,
        create: mocks.affiliateCommissionLedgerEntryCreate,
      },
      affiliatePayout: {
        findFirst: mocks.affiliatePayoutFindFirst,
        findUnique: mocks.affiliatePayoutFindUnique,
        updateMany: mocks.affiliatePayoutUpdateMany,
      },
      auditLog: { create: mocks.auditLogCreate },
    }));
  }

  async function withFixedClock(run: () => Promise<void>) {
    vi.useFakeTimers();
    vi.setSystemTime(transitionAt);
    try {
      await run();
    } finally {
      vi.useRealTimers();
    }
  }

  it("rejects a finance actor revoked after session authorization before any payment write", async () => {
    configureOutcomeTransaction({ ...payout, status: "paid", paidAt: transitionAt }, [commission], false);
    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow("redirect:/affiliates/commissions?error=conflict");
    expect(mocks.affiliateCommissionFindMany).not.toHaveBeenCalled();
    expect(mocks.affiliatePayoutUpdateMany).not.toHaveBeenCalled();
    expect(mocks.affiliateCommissionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it.each([
    ["failed", "merchant transfer failed"],
    ["unknown", "merchant transfer confirmed"],
    ["paid", ""],
    ["void", "x".repeat(501)],
  ])("rejects invalid status/reason %s before transaction", async (status, reason) => {
    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData(status, reason))).rejects.toThrow(
      "redirect:/affiliates/commissions?error=invalid_payout",
    );
    expect(mocks.requireVendorFinance).toHaveBeenCalledWith("/affiliates/commissions");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects a paid outcome without a human payout reference before transaction", async () => {
    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData("paid", "merchant transfer confirmed", payout.id, ""))).rejects.toThrow(
      "redirect:/affiliates/commissions?error=invalid_payout",
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each([
    ["stale", { mfaFactor: { secretEncrypted: "synthetic" } }, { mfaVerifiedAt: new Date(Date.now() - 16 * 60_000) }, "redirect:/mfa/verify?reason=step_up&next=%2Faffiliates%2Fcommissions"],
    ["missing factor", { mfaFactor: null }, { mfaVerifiedAt: null }, "redirect:/mfa/setup?reason=step_up&next=%2Faffiliates%2Fcommissions"],
  ])("requires a recent MFA step-up (%s) before reading the payout (F-025)", async (_label, user, session, expected) => {
    mocks.requireVendorFinance.mockResolvedValueOnce({ vendor: { id: "vendor-1" }, member: { id: "merchant-finance-1", role: "accountant" }, user, session });
    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow(expected);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.affiliatePayoutFindFirst).not.toHaveBeenCalled();
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it("refuses every paid outcome while the platform payout switch is on, before any read (F-052)", async () => {
    vi.stubEnv("AFFILIATE_PAYOUTS_DISABLED", "true");
    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow("redirect:/affiliates/commissions?error=payouts_disabled");
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.affiliateRemunerationPaymentProof).not.toHaveBeenCalled();
    expect(mocks.affiliatePayoutUpdateMany).not.toHaveBeenCalled();
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it("keeps void available while the platform payout switch is on (F-052)", async () => {
    vi.stubEnv("AFFILIATE_PAYOUTS_DISABLED", "true");
    configureOutcomeTransaction({ ...payout, status: "void", paidAt: null });
    mocks.affiliateCommissionLedgerEntryAggregate.mockResolvedValue({ _sum: { amountCents: 500 } });
    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData("void", "merchant cancelled transfer"))).rejects.toThrow(/^redirect:\/affiliates\/commissions\?success=saved$/u);
    expect(mocks.affiliateRemunerationPaymentProof).not.toHaveBeenCalled();
    expect(mocks.affiliatePayoutUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "void" }) }));
  });

  it("maps a platform switch raised inside the proof to the disabled message without writes (F-052)", async () => {
    configureOutcomeTransaction({ ...payout, status: "paid", paidAt: transitionAt });
    mocks.affiliateCommissionLedgerEntryAggregate.mockResolvedValueOnce({ _sum: { amountCents: 500 } });
    mocks.affiliateRemunerationPaymentProof.mockRejectedValueOnce(new AffiliatePayoutsDisabledError());
    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow("redirect:/affiliates/commissions?error=payouts_disabled");
    expect(mocks.affiliatePayoutUpdateMany).not.toHaveBeenCalled();
    expect(mocks.affiliateCommissionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it("refuses a paid outcome without a current exported withholding snapshot (F-052)", async () => {
    configureOutcomeTransaction({ ...payout, status: "paid", paidAt: transitionAt });
    mocks.affiliateCommissionLedgerEntryAggregate.mockResolvedValueOnce({ _sum: { amountCents: 500 } });
    mocks.affiliateRemunerationPaymentProof.mockRejectedValueOnce(new AffiliatePayoutMutationConflict());
    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow("redirect:/affiliates/commissions?error=conflict");
    expect(mocks.affiliateRemunerationPaymentProof).toHaveBeenCalledWith(expect.anything(), { vendorId: "vendor-1", affiliateId: "affiliate-1" }, payout.id, expect.any(FormData));
    expect(mocks.affiliatePayoutUpdateMany).not.toHaveBeenCalled();
    expect(mocks.affiliateCommissionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it("uses the merchant finance MFA boundary before accepting a valid outcome", async () => {
    mocks.requireVendorFinance.mockRejectedValueOnce(new Error("redirect:/mfa/verify"));

    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow("redirect:/mfa/verify");
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", null],
    ["foreign tenant", { ...payout, vendorId: "vendor-2" }],
  ])("fails closed identically for %s payout", async (_label, row) => {
    mocks.affiliatePayoutFindFirst.mockResolvedValueOnce(row);

    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow(
      "redirect:/affiliates/commissions?error=conflict",
    );
    expect(mocks.affiliatePayoutUpdateMany).not.toHaveBeenCalled();
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it("rejects a payout already attached to a platform payout item without delegating", async () => {
    mocks.affiliatePayoutFindFirst.mockResolvedValueOnce({ ...payout, payoutItemId: "platform-payout-item" });

    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow(
      "redirect:/affiliates/commissions?error=conflict",
    );
    expect(mocks.payoutItemFindUnique).not.toHaveBeenCalled();
    expect(mocks.payoutItemUpdate).not.toHaveBeenCalled();
    expect(mocks.payoutBatchUpdate).not.toHaveBeenCalled();
    expect(mocks.settlementUpdateMany).not.toHaveBeenCalled();
  });

  it("rejects marking an unresolved disputed commission paid before any payout claim", async () => {
    configureOutcomeTransaction({ ...payout, status: "paid", paidAt: transitionAt });
    mocks.affiliateCommissionLedgerEntryAggregate.mockResolvedValueOnce({ _sum: { amountCents: 500 } });
    mocks.affiliateCommissionLedgerEntryFindMany.mockResolvedValueOnce([{ entryType: "dispute_opened", providerName: "demo", disputeCaseId: "synthetic-open-case" }]);
    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow("redirect:/affiliates/commissions?error=conflict");
    expect(mocks.affiliatePayoutUpdateMany).not.toHaveBeenCalled();
    expect(mocks.affiliateCommissionUpdateMany).not.toHaveBeenCalled();
  });

  it("marks pending payout paid atomically without creating a ledger entry", async () => {
    await withFixedClock(async () => {
      configureOutcomeTransaction({ ...payout, status: "paid", paidAt: transitionAt });
      mocks.affiliateCommissionLedgerEntryAggregate.mockResolvedValueOnce({ _sum: { amountCents: 500 } });

      await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow(
        /^redirect:\/affiliates\/commissions\?success=saved$/u
      );

      expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
      expect(mocks.affiliatePayoutUpdateMany).toHaveBeenCalledWith({
          where: { id: payout.id, vendorId: "vendor-1", status: "pending", payoutItemId: null },
        data: {
          status: "paid",
          outcomeReference: "affiliate-transfer-ref-2026-08",
          outcomeReason: "merchant transfer confirmed",
          paidAt: transitionAt,
          remunerationSnapshotId: remunerationProof.snapshotId,
          paidNetAmountCents: remunerationProof.netPayoutAmountCents,
        },
      });
      expect(mocks.affiliateCommissionUpdateMany).toHaveBeenCalledWith({
        where: { vendorId: "vendor-1", id: { in: [commission.id] }, status: "locked" },
        data: { status: "paid", settledAt: transitionAt },
      });
      expect(mocks.affiliateCommissionLedgerEntryCreate).not.toHaveBeenCalled();
      expect(mocks.auditLogCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          vendorId: "vendor-1",
          actorId: "merchant-finance-1",
          actorLabel: "owner",
          action: "mark_affiliate_payout_paid",
          targetType: "AffiliatePayout",
          targetId: payout.id,
          after: expect.objectContaining({ reference: "affiliate-transfer-ref-2026-08", reason: "merchant transfer confirmed", transitionedAt: transitionAt }),
          ipAddress: "203.0.113.10",
          userAgent: "CelebrateDeal test",
        }),
      });
      expect(mocks.revalidatePath).toHaveBeenCalledWith("/affiliates/commissions");
      expect(mocks.payoutItemCreate).not.toHaveBeenCalled();
      expect(mocks.payoutBatchCreate).not.toHaveBeenCalled();
      expect(mocks.settlementUpdateMany).not.toHaveBeenCalled();
    });
  });

  it("pays the remaining locked commission after a same-month full refund", async () => {
    configureOutcomeTransaction({ ...payout, status: "paid", paidAt: transitionAt }, [commission, { ...commission, id: "fully-refunded", status: "void" }]);
    mocks.affiliateCommissionLedgerEntryAggregate.mockResolvedValueOnce({ _sum: { amountCents: 500 } }).mockResolvedValueOnce({ _sum: { amountCents: 0 } });
    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow(/^redirect:\/affiliates\/commissions\?success=saved$/u);
    expect(mocks.affiliateCommissionUpdateMany).toHaveBeenCalledWith({ where: { vendorId: "vendor-1", id: { in: [commission.id] }, status: "locked" }, data: { status: "paid", settledAt: expect.any(Date) } });
    expect(mocks.affiliateCommissionLedgerEntryCreate).not.toHaveBeenCalled();
  });

  it.each([1, -1])("rejects an inconsistent void balance of %i before paying the month", async amount => {
    configureOutcomeTransaction({ ...payout, status: "paid", paidAt: transitionAt }, [commission, { ...commission, id: "inconsistent-void", status: "void" }]);
    mocks.affiliateCommissionLedgerEntryAggregate.mockResolvedValueOnce({ _sum: { amountCents: 500 } }).mockResolvedValueOnce({ _sum: { amountCents: amount } });
    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow("redirect:/affiliates/commissions?error=conflict");
    expect(mocks.affiliatePayoutUpdateMany).not.toHaveBeenCalled();
    expect(mocks.affiliateCommissionUpdateMany).not.toHaveBeenCalled();
  });

  it("marks pending payout void with one stable merchant reversal per positive commission", async () => {
    await withFixedClock(async () => {
      configureOutcomeTransaction({ ...payout, status: "void", paidAt: null });
      mocks.affiliateCommissionLedgerEntryAggregate
        .mockResolvedValueOnce({ _sum: { amountCents: 500 } })
        .mockResolvedValueOnce({ _sum: { amountCents: 500 } });

      await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData("void", "merchant cancelled transfer"))).rejects.toThrow(
        /^redirect:\/affiliates\/commissions\?success=saved$/u
      );

      expect(mocks.affiliateCommissionLedgerEntryCreate).toHaveBeenCalledWith({
        data: {
          vendorId: "vendor-1",
          affiliateCommissionId: commission.id,
          entryType: "reversal",
          deduplicationKey: "commission-ledger:v2|sha256:0419ad6e0c89e8116992c2515cb576918b79af6cf83b6dc3b317791c3476341d",
          providerName: "merchant",
          eventIdentity: `affiliate-payout:void:${payout.id}:${commission.id}`,
          disputeCaseId: null,
          amountCents: -500,
          occurredAt: transitionAt,
        },
      });
      expect(mocks.affiliatePayoutUpdateMany).toHaveBeenCalledWith({
        where: { id: payout.id, vendorId: "vendor-1", status: "pending", payoutItemId: null },
        data: {
          status: "void",
          outcomeReference: null,
          outcomeReason: "merchant cancelled transfer",
          paidAt: null,
        },
      });
      expect(mocks.affiliateCommissionUpdateMany).toHaveBeenCalledWith({
        where: { vendorId: "vendor-1", id: { in: [commission.id] }, status: "locked" },
        data: { status: "void", settledAt: transitionAt },
      });
      expect(mocks.auditLogCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: "mark_affiliate_payout_void",
          after: expect.objectContaining({ reason: "merchant cancelled transfer", transitionedAt: transitionAt }),
        }),
      });
    });
  });

  it("fails closed on a ledger amount mismatch without claims or audit", async () => {
    configureOutcomeTransaction({ ...payout, status: "paid", paidAt: transitionAt });
    mocks.affiliateCommissionLedgerEntryAggregate.mockResolvedValueOnce({ _sum: { amountCents: 400 } });

    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow(
      "redirect:/affiliates/commissions?error=conflict",
    );
    expect(mocks.affiliatePayoutUpdateMany).not.toHaveBeenCalled();
    expect(mocks.affiliateCommissionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it.each([
    ["no commissions", []],
    ["unlocked commission", [{ ...commission, status: "approved" }]],
  ])("fails closed for %s", async (_label, commissions) => {
    configureOutcomeTransaction({ ...payout, status: "paid", paidAt: transitionAt }, commissions);

    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow(
      "redirect:/affiliates/commissions?error=conflict",
    );
    expect(mocks.affiliatePayoutUpdateMany).not.toHaveBeenCalled();
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it("rolls back success audit when the payout claim loses a race", async () => {
    configureOutcomeTransaction({ ...payout, status: "paid", paidAt: transitionAt });
    mocks.affiliateCommissionLedgerEntryAggregate.mockResolvedValueOnce({ _sum: { amountCents: 500 } });
    mocks.affiliatePayoutUpdateMany.mockResolvedValueOnce({ count: 0 });

    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow(
      "redirect:/affiliates/commissions?error=conflict",
    );
    expect(mocks.affiliateCommissionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it("rolls back success audit when the commission claim loses a race", async () => {
    configureOutcomeTransaction({ ...payout, status: "paid", paidAt: transitionAt });
    mocks.affiliateCommissionLedgerEntryAggregate.mockResolvedValueOnce({ _sum: { amountCents: 500 } });
    mocks.affiliateCommissionUpdateMany.mockResolvedValueOnce({ count: 0 });

    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow(
      "redirect:/affiliates/commissions?error=conflict",
    );
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it("treats the same terminal outcome as idempotent without adding audit or ledger rows", async () => {
    mocks.affiliatePayoutFindFirst.mockResolvedValueOnce({ ...payout, status: "paid", paidAt: transitionAt, outcomeReference: "affiliate-transfer-ref-2026-08", outcomeReason: "merchant transfer confirmed" });
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      affiliatePayout: { findFirst: mocks.affiliatePayoutFindFirst },
    }));

    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow(
      /^redirect:\/affiliates\/commissions\?success=saved$/,
    );
    expect(mocks.affiliateCommissionFindMany).not.toHaveBeenCalled();
    expect(mocks.affiliateCommissionLedgerEntryCreate).not.toHaveBeenCalled();
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it("rejects a reverse terminal transition", async () => {
    mocks.affiliatePayoutFindFirst.mockResolvedValueOnce({ ...payout, status: "paid", paidAt: transitionAt });
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      affiliatePayout: { findFirst: mocks.affiliatePayoutFindFirst },
    }));

    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData("void", "merchant reversal request"))).rejects.toThrow(
      "redirect:/affiliates/commissions?error=conflict",
    );
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it.each([
    ["P2034", Object.assign(new Error("serialization failure"), { code: "P2034" })],
    ["a raw deadlock", new Prisma.PrismaClientUnknownRequestError("ERROR: deadlock detected", { clientVersion: "synthetic" })],
  ])("re-runs the whole transaction after %s and gives up as a conflict after 3 attempts (A20-04)", async (_label, error) => {
    mocks.transaction.mockRejectedValueOnce(error).mockRejectedValueOnce(error).mockRejectedValueOnce(error);
    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow("redirect:/affiliates/commissions?error=conflict");
    expect(mocks.transaction).toHaveBeenCalledTimes(3);
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it("reports a unique violation that survives every retry, without its content (A20-04 n-4)", async () => {
    const error = Object.assign(new Error("Unique constraint failed: synthetic buyer detail"), { code: "P2002" });
    mocks.transaction.mockRejectedValueOnce(error).mockRejectedValueOnce(error).mockRejectedValueOnce(error);
    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow("redirect:/affiliates/commissions?error=conflict");
    expect(mocks.transaction).toHaveBeenCalledTimes(3);
    expect(mocks.captureOperationalError).toHaveBeenCalledExactlyOnceWith(
      expect.not.objectContaining({ message: expect.stringContaining("synthetic buyer detail") }),
      { source: "affiliate_payout", operation: "record_outcome", status: "unique_conflict_after_retries" },
      { level: "error", fingerprint: ["affiliate-payout-outcome-unique-conflict"] },
    );
  });

  it("does not re-run a business conflict (A20-04)", async () => {
    configureOutcomeTransaction({ ...payout, status: "paid", paidAt: transitionAt }, [commission], false);
    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow("redirect:/affiliates/commissions?error=conflict");
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("does not redirect success when audit persistence fails", async () => {
    configureOutcomeTransaction({ ...payout, status: "paid", paidAt: transitionAt });
    mocks.affiliateCommissionLedgerEntryAggregate.mockResolvedValueOnce({ _sum: { amountCents: 500 } });
    mocks.auditLogCreate.mockRejectedValueOnce(new Error("audit persistence failed"));

    await expect(recordAffiliatePayoutOutcomeAction(outcomeFormData())).rejects.toThrow("audit persistence failed");
    expect(mocks.revalidatePath).not.toHaveBeenCalledWith("/affiliates/commissions");
  });
});

describe("FIN-07 refund reconciliation closure", () => {
  it("does not call PayUni again while a pending refund reservation exists", async () => {
    const payUniTransaction = { ...transaction, providerName: "payuni", providerTradeNo: "trade-123" };
    const providerRefund = vi.fn();
    mocks.findUnique.mockResolvedValue(payUniTransaction);
    mocks.getPaymentProvider.mockReturnValue({ refundPayment: providerRefund });
    // The pending-reservation rule itself is proven on PostgreSQL (payuni-refund-precheck.db.test.ts).
    mocks.assertPayUniRefundBookable.mockRejectedValueOnce(new PayUniRefundIneligibleError("refund_in_progress"));

    // A8-03 review n-3: the fixed reason reaches the page as its own code.
    await expect(refundPaymentTransactionAction(refundFormData("40"))).rejects.toThrow(
      exactRedirect("/admin/billing/dashboard?error=refund_in_progress"),
    );
    expect(providerRefund).not.toHaveBeenCalled();
    expect(mocks.refundRecordCreate).not.toHaveBeenCalled();
  });

  it("keeps the provider-confirmed reservation pending when in-transaction audit fails", async () => {
    mocks.refundRecordAggregate.mockReset();
    // The complete transaction double, so the completion really reaches the audit write.
    const runInFullTransaction = mocks.transaction.getMockImplementation()!;
    const auditLogCreate = vi.fn().mockRejectedValue(new Error("audit persistence failed"));
    mocks.transaction.mockReset();
    mocks.writeAuditLog.mockReset();
    const payUniTransaction = { ...transaction, providerName: "payuni", providerTradeNo: "trade-123" };
    const providerRefund = vi.fn().mockResolvedValue({ providerEventId: "refund-456" });
    let committedRefundStatus = "pending";
    let committedTransactionStatus = "paid";
    let transactionAttempts = 0;
    mocks.findUnique.mockResolvedValue(payUniTransaction);
    mocks.getPaymentProvider.mockReturnValue({ refundPayment: providerRefund });
    mocks.refundRecordAggregate
      .mockResolvedValueOnce({ _sum: { refundAmountCents: 0, gatewayFeeRefundCents: 0, platformFeeRefundCents: 0 } })
      .mockResolvedValueOnce({ _count: { _all: 0 } });
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
      transactionAttempts += 1;
      let stagedRefundStatus = committedRefundStatus;
      let stagedTransactionStatus = committedTransactionStatus;
      const result = await runInFullTransaction((tx: Record<string, object>) => callback({
        ...tx,
        paymentTransaction: {
          findUnique: mocks.findUnique,
          update: async () => {
            stagedTransactionStatus = "refunded";
            return { ...payUniTransaction, status: stagedTransactionStatus, refundedAmountCents: 10_000 };
          },
        },
        refundRecord: {
          ...tx.refundRecord,
          create: async () => ({ id: "refund-1" }),
          update: async () => { stagedRefundStatus = "processed"; return { id: "refund-1", status: stagedRefundStatus }; },
        },
        auditLog: { create: auditLogCreate },
      }));
      committedRefundStatus = stagedRefundStatus;
      committedTransactionStatus = stagedTransactionStatus;
      return result;
    });

    await expect(refundPaymentTransactionAction(refundFormData("40"))).rejects.toThrow(
      exactRedirect("/admin/billing/dashboard?error=refund_completion_pending"),
    );
    expect(transactionAttempts).toBe(2);
    expect(auditLogCreate).toHaveBeenCalledOnce();
    expect(providerRefund).toHaveBeenCalledOnce();
    expect(committedRefundStatus).toBe("pending");
    expect(committedTransactionStatus).toBe("paid");
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });
});

describe("pre-session forms left open past the CSRF token lifetime", () => {
  const resetToken = "synthetic-reset-reference-0123456789abcdefg";

  function withNext(formData: FormData, next: string) {
    formData.set("next", next);
    return formData;
  }

  function resetConfirmFormData(token = resetToken) {
    const formData = new FormData();
    formData.set("token", token);
    formData.set("password", "Reset.Member-2026");
    formData.set("confirmPassword", "Reset.Member-2026");
    return formData;
  }

  function expectNoLoginWork() {
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.checkAccountRateLimit).not.toHaveBeenCalled();
    expect(mocks.authenticateUser).not.toHaveBeenCalled();
    expect(mocks.createUserSession).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  }

  it("sends a stale sign-in form back to /login with a plain message code and no login work", async () => {
    mocks.assertServerActionSecurity.mockRejectedValueOnce(new InvalidCsrfTokenError());
    const formData = loginFormData();

    await expect(loginAction(formData)).rejects.toThrow(/^redirect:\/login\?error=expired$/u);

    expect(mocks.assertServerActionSecurity).toHaveBeenCalledWith(formData);
    expectNoLoginWork();
  });

  it("keeps a sanitized next on the stale sign-in redirect", async () => {
    mocks.assertServerActionSecurity.mockRejectedValueOnce(new InvalidCsrfTokenError());

    await expect(loginAction(withNext(loginFormData(), "/invitations/accept?token=abc"))).rejects.toThrow(
      /^redirect:\/login\?error=expired&next=%2Finvitations%2Faccept%3Ftoken%3Dabc$/u,
    );
    expectNoLoginWork();
  });

  it.each(["//evil.example", "https://evil.example/phish", "/\\evil.example", "javascript:alert(1)"])(
    "drops the unsafe next %j from the stale sign-in redirect",
    async (next) => {
      mocks.assertServerActionSecurity.mockRejectedValueOnce(new InvalidCsrfTokenError());

      await expect(loginAction(withNext(loginFormData(), next))).rejects.toThrow(/^redirect:\/login\?error=expired$/u);
      expectNoLoginWork();
    },
  );

  it("still rejects a cross-origin sign-in with the original error and no login work", async () => {
    mocks.assertServerActionSecurity.mockRejectedValueOnce(new Error("Invalid request origin."));

    await expect(loginAction(loginFormData())).rejects.toThrow(/^Invalid request origin\.$/u);
    expect(mocks.redirect).not.toHaveBeenCalled();
    expectNoLoginWork();
  });

  it("treats only the typed token error as stale, not any error with the same message", async () => {
    mocks.assertServerActionSecurity.mockRejectedValueOnce(new Error("Invalid CSRF token."));

    await expect(loginAction(loginFormData())).rejects.toThrow(/^Invalid CSRF token\.$/u);
    expect(mocks.redirect).not.toHaveBeenCalled();
    expectNoLoginWork();
  });

  it("runs a sign-in with a valid token exactly as before", async () => {
    await expect(loginAction(loginFormData())).rejects.toThrow(/^redirect:\/login\?error=1$/u);

    expect(mocks.checkRateLimit).toHaveBeenCalled();
    expect(mocks.authenticateUser).toHaveBeenCalledWith("member@example.com", "test-fixture-incorrect-password");
  });

  it("sends a stale password-reset request back to its form without scheduling mail", async () => {
    mocks.assertServerActionSecurity.mockRejectedValueOnce(new InvalidCsrfTokenError());

    await expect(requestPasswordResetAction(passwordResetFormData())).rejects.toThrow(
      /^redirect:\/password-reset\/request\?error=expired$/u,
    );
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.schedulePasswordResetLink).not.toHaveBeenCalled();
  });

  it("sends a stale reset confirmation back with its link and a code distinct from an expired link", async () => {
    mocks.assertServerActionSecurity.mockRejectedValueOnce(new InvalidCsrfTokenError());

    await expect(confirmPasswordResetAction(resetConfirmFormData())).rejects.toThrow(
      new RegExp(`^redirect:/password-reset/confirm\\?token=${resetToken}&error=form_expired$`, "u"),
    );
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.findPasswordResetTokenAccount).not.toHaveBeenCalled();
    expect(mocks.consumePasswordResetToken).not.toHaveBeenCalled();
  });

  it("never puts a reset token outside the issued format into the stale redirect", async () => {
    mocks.assertServerActionSecurity.mockRejectedValueOnce(new InvalidCsrfTokenError());

    await expect(confirmPasswordResetAction(resetConfirmFormData("https://evil.example/&x=1"))).rejects.toThrow(
      /^redirect:\/password-reset\/confirm\?error=form_expired$/u,
    );
  });

  it("still rejects a cross-origin reset confirmation", async () => {
    mocks.assertServerActionSecurity.mockRejectedValueOnce(new Error("Invalid request origin."));

    await expect(confirmPasswordResetAction(resetConfirmFormData())).rejects.toThrow(/^Invalid request origin\.$/u);
    expect(mocks.consumePasswordResetToken).not.toHaveBeenCalled();
  });

  it("sends a stale MFA step back to /mfa/verify with its sanitized destination and no code check", async () => {
    mocks.assertServerActionSecurity.mockRejectedValueOnce(new InvalidCsrfTokenError());

    await expect(verifyMfaAction(mfaVerifyFormData("123456", "/orders?status=paid"))).rejects.toThrow(
      /^redirect:\/mfa\/verify\?error=expired&next=%2Forders%3Fstatus%3Dpaid$/u,
    );
    expect(mocks.requireAuth).not.toHaveBeenCalled();
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.markCurrentSessionMfaVerified).not.toHaveBeenCalled();
  });

  it("keeps the step-up reason on the stale MFA redirect", async () => {
    mocks.assertServerActionSecurity.mockRejectedValueOnce(new InvalidCsrfTokenError());
    const formData = mfaVerifyFormData("123456", "/affiliates/commissions");
    formData.set("reason", "step_up");

    await expect(verifyMfaAction(formData)).rejects.toThrow(
      /^redirect:\/mfa\/verify\?reason=step_up&error=expired&next=%2Faffiliates%2Fcommissions$/u,
    );
    expect(mocks.requireAuth).not.toHaveBeenCalled();
    expect(mocks.markCurrentSessionMfaVerified).not.toHaveBeenCalled();
  });

  it.each(["other", "step_up&next=//evil.example", "STEP_UP", ""])(
    "drops the unlisted reason %j from the stale MFA redirect",
    async (reason) => {
      mocks.assertServerActionSecurity.mockRejectedValueOnce(new InvalidCsrfTokenError());
      const formData = mfaVerifyFormData("123456", "/orders");
      formData.set("reason", reason);

      await expect(verifyMfaAction(formData)).rejects.toThrow(/^redirect:\/mfa\/verify\?error=expired&next=%2Forders$/u);
    },
  );

  it("replaces an unsafe MFA destination on the stale redirect", async () => {
    mocks.assertServerActionSecurity.mockRejectedValueOnce(new InvalidCsrfTokenError());

    await expect(verifyMfaAction(mfaVerifyFormData("123456", "//evil.example"))).rejects.toThrow(
      /^redirect:\/mfa\/verify\?error=expired&next=%2Fadmin%2Fbilling%2Fdashboard$/u,
    );
  });

  it("still rejects a cross-origin MFA step", async () => {
    mocks.assertServerActionSecurity.mockRejectedValueOnce(new Error("Invalid request origin."));

    await expect(verifyMfaAction(mfaVerifyFormData())).rejects.toThrow(/^Invalid request origin\.$/u);
    expect(mocks.requireAuth).not.toHaveBeenCalled();
    expect(mocks.markCurrentSessionMfaVerified).not.toHaveBeenCalled();
  });

  function stepUpFormData(code = "123456") {
    const formData = mfaVerifyFormData(code, "/affiliates/commissions");
    formData.set("reason", "step_up");
    return formData;
  }

  it("keeps the step-up reason when a wrong code sends the visitor back", async () => {
    mocks.verifyTotpCode.mockReturnValueOnce(false);

    await expect(verifyMfaAction(stepUpFormData("000000"))).rejects.toThrow(
      /^redirect:\/mfa\/verify\?reason=step_up&error=invalid&next=%2Faffiliates%2Fcommissions$/u,
    );
    expect(mocks.markCurrentSessionMfaVerified).not.toHaveBeenCalled();
  });

  it.each([[429, "rate_limited"], [503, "temporarily_unavailable"]])("keeps the step-up reason on the rate-limit status %s", async (status, code) => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status }));

    await expect(verifyMfaAction(stepUpFormData())).rejects.toThrow(
      new RegExp(`^redirect:/mfa/verify\\?reason=step_up&error=${code}&next=%2Faffiliates%2Fcommissions$`, "u"),
    );
    expect(mocks.verifyTotpCode).not.toHaveBeenCalled();
  });

  it("keeps the step-up reason while the account is locked", async () => {
    mocks.accountLockRemainingSeconds.mockResolvedValueOnce(1800);

    await expect(verifyMfaAction(stepUpFormData())).rejects.toThrow(
      /^redirect:\/mfa\/verify\?reason=step_up&error=locked&next=%2Faffiliates%2Fcommissions$/u,
    );
    expect(mocks.verifyTotpCode).not.toHaveBeenCalled();
  });

  it("drops an unlisted reason from the wrong-code redirect too", async () => {
    mocks.verifyTotpCode.mockReturnValueOnce(false);
    const formData = mfaVerifyFormData("000000", "/orders");
    formData.set("reason", "step_up&next=//evil.example");

    await expect(verifyMfaAction(formData)).rejects.toThrow(/^redirect:\/mfa\/verify\?error=invalid&next=%2Forders$/u);
  });

  it("asks once more on a fresh page when the sign-out token is stale, without signing out", async () => {
    mocks.assertServerActionSecurity.mockRejectedValueOnce(new InvalidCsrfTokenError());
    const cookieStore = { delete: vi.fn(), set: vi.fn() };
    mocks.cookies.mockResolvedValueOnce(cookieStore);

    await expect(logoutAction(new FormData())).rejects.toThrow(/^redirect:\/logout$/u);
    expect(mocks.revokeCurrentSession).not.toHaveBeenCalled();
    expect(cookieStore.delete).not.toHaveBeenCalled();
  });

  it("still rejects a cross-origin sign-out without signing out", async () => {
    mocks.assertServerActionSecurity.mockRejectedValueOnce(new Error("Invalid request origin."));

    await expect(logoutAction(new FormData())).rejects.toThrow(/^Invalid request origin\.$/u);
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(mocks.revokeCurrentSession).not.toHaveBeenCalled();
  });

  it("signs out as before with a valid token", async () => {
    const cookieStore = { delete: vi.fn(), set: vi.fn() };
    mocks.cookies.mockResolvedValueOnce(cookieStore);

    await expect(logoutAction(new FormData())).rejects.toThrow(/^redirect:\/login$/u);
    expect(mocks.revokeCurrentSession).toHaveBeenCalledOnce();
    expect(cookieStore.delete).toHaveBeenCalled();
  });
});
