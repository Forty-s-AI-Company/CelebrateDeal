import { paymentTransactionPurposeFor } from "@/lib/payment-transaction-purpose";
import { closeAffiliatePayoutWithNothingPayable, reconcileAffiliatePendingPayout } from "@/lib/affiliate-payout-accounting";
import { commissionSettlementMonthKey } from "@/lib/affiliate-commission-period";
import { accrueMerchantAffiliatePlan } from "@/lib/merchant-affiliate-policy-service";
import {
  billingPurposeFromMetadata,
  invoiceIdFromMetadata,
  platformSubscriptionIdFromMetadata,
  reconcileInvoicePayment,
  reconcilePlatformSubscription,
} from "@/lib/platform-payment-reconcile";
import { alertPlatformPaymentWorkItems, applySecondCaptureEvent, type PlatformPaymentWorkItemRecording } from "@/lib/platform-payment-work-items";
import { Prisma, type PaymentTransaction, type WebhookEvent } from "@prisma/client";
import { PaymentWebhookPayload, type PaymentWebhookPayloadInput } from "@/lib/payment-providers/contract";
import {
  AffiliateCommissionRateBps,
  assertAffiliateCommissionAmounts,
  buildCommissionDeduplicationKey,
  commissionAmountCents,
} from "@/lib/affiliate-commission";
import {
  appendCommissionLedgerEntry,
  appendDisputeLedgerEntry,
} from "@/lib/affiliate-commission-accounting";
import {
  appendCourseCommissionLedgerEntry,
  appendCourseDisputeLedgerEntry,
} from "@/lib/course-commission-accounting";
import { calculateCourseAllocationPlan } from "@/lib/course-commission";
import { excludeAffiliateCommission, isPromoterTheBuyer } from "@/lib/affiliate-commission-eligibility";
import { ACTIVE_COURSE_PROMOTER_MEMBERSHIP_WHERE } from "@/lib/course-active-promoter";
import { coursePolicySnapshotFromMetadata } from "@/lib/course-policy-snapshot";
import {
  applyPaymentRefundAccounting,
  calculateNetReferenceAmountCents,
} from "@/lib/payment-refund-accounting";
import {
  accruePlatformReferralCommission,
  accruePlatformReferralPlanChangeCommission,
  accruePlatformReferralRenewalCommission,
  applyPlatformReferralDispute,
  applyPlatformReferralRefund,
} from "@/lib/platform-referral-commission";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { withPaymentWebhookStage } from "./payment-webhook-errors";
import { reconcileCommerceOrderPaymentTransition, recordCommerceOrderOversoldPayment } from "@/lib/commerce-orders";
import { captureOperationalError } from "@/lib/monitoring";
import { ensureCommerceOrderPaidDelivery } from "@/lib/commerce-order-email";
import { deliveryIdForStatuses, scheduleImmediateEmailDispatch } from "@/lib/email-delivery-immediate";
import { enqueuePaidPurchaseTracking } from "@/lib/tracking-purchase-outbox";
import { runPaymentPaidAutomationAfterCommit } from "@/lib/payment-paid-automation";
import { getDb } from "@/lib/db";
import {
  applyCancelledOrderPaidInventory,
  applyPaymentInventoryTransition,
  isPaidInventoryUnavailable,
  type PaidInventoryUnavailable,
} from "@/lib/inventory-reservations";
import { releasePostPurchaseCreditForTerminalPayment } from "@/lib/post-purchase-credit-release";
import {
  closeUnnumberedCollection,
  MANUAL_RECONCILIATION_EVENT_TYPE,
  MANUAL_RECONCILIATION_STATUS,
  OVERSOLD_RECONCILIATION_REASON,
  oversoldReconciliationEventId,
  PAYMENT_OVERSOLD_METADATA_KEY,
  paymentOversoldCause,
  paymentOversoldMarker,
  type PaymentOversoldCause,
  type PaymentOversoldMarker,
  type PaymentOversoldReleaseReason,
  resolveManualReconciliationForPaidTrade,
  type UnnumberedCollectionClose,
  withoutManualReconciliationHold,
} from "@/lib/payment-webhook-manual-reconciliation";
import { reconcileElectronicInvoiceAfterPayment } from "@/lib/taiwan-electronic-invoice";
import { applyPostRefundAfterCommit, applyPostRefundInTransaction, type PostRefundCommerceOrderRefund } from "@/lib/payment-post-refund";
import { resolveWebhookPaymentAmounts } from "@/lib/payment-gateway-fee";
import { alertDuePlanResult, type PlanScheduleAlert } from "@/lib/scheduled-plan-change";
import { utcMonthKey } from "@/lib/settlement-month-scope";
import { refundSettlementMonthKey, settlementMonthOfBookedPayment } from "@/lib/settlement-period";
import { isTransientTransactionConflict, withSerializableRetry } from "@/lib/serializable-retry";
import { PaymentProviderNotAllowedError, paymentProviderAllowedInRuntime } from "@/lib/payment-providers/runtime-policy";
import {
  isRefundEvent,
  isDisputeEvent,
  isPaymentLifecycleEvent,
  resolvePaymentStatus,
  validatePaymentWebhookInvariants,
} from "@/lib/payment-webhook-invariants";

// F-008: the payload schema lives in the adapter contract; re-exported so
// existing callers keep importing it from here.
export { PaymentWebhookPayload, type PaymentWebhookPayloadInput };
/** Optional server-owned identity fence for recovery of one existing payment. */
export type PaymentWebhookExpectedScope = {
  vendorId: string;
  paymentTransactionId: string;
  providerName: string;
  orderNumber: string;
  /** A21-14: a provider query proved this paid trade is the order's only one, so this work item is about it. */
  unnumberedCollection?: UnnumberedCollectionClose;
};

function metadataObject(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function formSubmissionIdFromMetadata(metadata: unknown) {
  const formSubmissionId = metadataObject(metadata).formSubmissionId;
  return typeof formSubmissionId === "string" && formSubmissionId.length > 0 ? formSubmissionId : null;
}

function referralCodeFromMetadata(metadata: unknown) {
  const referralCode = metadataObject(metadata).referralCode;
  return typeof referralCode === "string" && referralCode.trim().length > 0 ? referralCode.trim() : null;
}

function affiliateClickIdFromMetadata(metadata: unknown) {
  const affiliateClickId = metadataObject(metadata).affiliateClickId;
  return typeof affiliateClickId === "string" && affiliateClickId.length > 0 ? affiliateClickId : null;
}

/** A22-04: frozen by the checkout when a registration newer than the verified one brought the buyer in. */
function teamConversionClickIdFromMetadata(metadata: unknown) {
  const clickId = metadataObject(metadata).teamConversionClickId;
  return typeof clickId === "string" && clickId.length > 0 ? clickId : null;
}

type TeamConversionAttributionDb = Pick<
  Prisma.TransactionClient,
  "teamLeadAttribution" | "teamClickAttribution" | "teamConversionAttribution" | "teamMembership" | "courseCommissionAllocation"
>;

/**
 * The promoter G a course allocation may pay: still an ACTIVE member of the
 * attribution's team in the same vendor, whose promoter account, when one is
 * bound, is not switched off (A22-04). Shared by the attribution choice and
 * the allocation guard so both read the same rule in one transaction; the
 * course earnings card reads the same rule too (ACTIVE_COURSE_PROMOTER_MEMBERSHIP_WHERE).
 */
function activeCoursePromoterWhere(input: { vendorId: string; teamId: string; promoterMembershipId: string }) {
  return {
    vendorId: input.vendorId,
    id: input.promoterMembershipId,
    teamId: input.teamId,
    ...ACTIVE_COURSE_PROMOTER_MEMBERSHIP_WHERE,
  } satisfies Prisma.TeamMembershipWhereInput;
}

type TeamConversionSnapshot = {
  teamId: string;
  leadAttributionId: string | null;
  pageId: string | null;
  leaderMembershipId: string;
  promoterMembershipId: string;
  contentOwnerMembershipId: string;
  seminarOwnerMembershipId: string | null;
  source: Prisma.TeamConversionAttributionCreateInput["source"];
  referralCode: string | null;
};

function firstConversionIdentityMismatch(existing: TeamConversionSnapshot, candidate: TeamConversionSnapshot) {
  return (Object.keys(candidate) as Array<keyof TeamConversionSnapshot>)
    .find((field) => existing[field] !== candidate[field]) ?? null;
}

/**
 * Owner rule 2026-12-19: a course payment adopts a team attribution only when
 * its content owner is the instructor frozen in the checkout's course policy
 * snapshot and its promoter is the instructor or still an ACTIVE member of
 * that team. A candidate that fails is skipped, never an error.
 */
async function isEligibleCourseConversion(
  db: Pick<Prisma.TransactionClient, "teamMembership">,
  vendorId: string,
  courseContentOwnerMembershipId: string,
  candidate: TeamConversionSnapshot,
) {
  if (candidate.contentOwnerMembershipId !== courseContentOwnerMembershipId) return false;
  if (candidate.promoterMembershipId === courseContentOwnerMembershipId) return true;
  const promoter = await db.teamMembership.findFirst({
    where: activeCoursePromoterWhere({ vendorId, teamId: candidate.teamId, promoterMembershipId: candidate.promoterMembershipId }),
    select: { id: true },
  });
  return promoter !== null;
}

export async function reconcileTeamConversionAttribution(
  db: TeamConversionAttributionDb,
  input: {
    vendorId: string;
    paymentTransactionId: string;
    formSubmissionId: string | null;
    affiliateClickId: string | null;
    /** A22-04: the click of a newer registration, frozen at checkout. It takes the place of the lead. */
    registrationClickId?: string | null;
    /**
     * Instructor F from the trusted checkout's course policy snapshot (never
     * the product's current settings). Null or absent whenever the transaction
     * metadata has no valid course policy snapshot (non-course products, a
     * course without an instructor, older transactions): the original
     * behaviour applies and no course allocation is created either.
     */
    courseContentOwnerMembershipId?: string | null;
    /** A22-04: whether this member is the buyer; asked for a course payment only. */
    isBuyer?: (membershipId: string) => Promise<boolean>;
  },
) {
  const select = {
    id: true,
    teamId: true,
    pageId: true,
    leaderMembershipId: true,
    promoterMembershipId: true,
    contentOwnerMembershipId: true,
    seminarOwnerMembershipId: true,
    source: true,
    referralCode: true,
  } as const;
  const courseContentOwnerMembershipId = input.courseContentOwnerMembershipId ?? null;
  const readClick = (affiliateClickId: string) => db.teamClickAttribution.findFirst({ where: { vendorId: input.vendorId, affiliateClickId }, select });
  const registrationAttribution = input.registrationClickId ? await readClick(input.registrationClickId) : null;
  const leadAttribution = input.formSubmissionId && !registrationAttribution
    ? await db.teamLeadAttribution.findFirst({
        where: { vendorId: input.vendorId, formSubmissionId: input.formSubmissionId },
        select,
      })
    : null;
  // Without a valid course policy snapshot the click is read only when no
  // lead exists (unchanged). With one it is also read behind a lead, as the
  // lead may fail the course rule and the click is the next candidate.
  const clickAttribution = input.affiliateClickId && ((!leadAttribution && !registrationAttribution) || courseContentOwnerMembershipId !== null)
    ? await readClick(input.affiliateClickId)
    : null;
  const sources = [
    ...(registrationAttribution ? [{ kind: "registration", attribution: registrationAttribution, leadAttributionId: null }] : []),
    ...(leadAttribution ? [{ kind: "lead", attribution: leadAttribution, leadAttributionId: leadAttribution.id }] : []),
    ...(clickAttribution ? [{ kind: "click", attribution: clickAttribution, leadAttributionId: null }] : []),
  ];
  const candidates: TeamConversionSnapshot[] = sources.map(({ attribution, leadAttributionId }) => ({
    teamId: attribution.teamId,
    leadAttributionId,
    pageId: attribution.pageId,
    leaderMembershipId: attribution.leaderMembershipId,
    promoterMembershipId: attribution.promoterMembershipId,
    contentOwnerMembershipId: attribution.contentOwnerMembershipId,
    seminarOwnerMembershipId: attribution.seminarOwnerMembershipId,
    source: attribution.source,
    referralCode: attribution.referralCode,
  }));
  const preferred = candidates[0];
  if (!preferred) return null;

  const existingAttribution = await db.teamConversionAttribution.findUnique({
    where: {
      vendorId_paymentTransactionId: {
        vendorId: input.vendorId,
        paymentTransactionId: input.paymentTransactionId,
      },
    },
  });
  if (existingAttribution) {
    // A committed conversion is final. Its identity is checked against the
    // server-owned candidates themselves, not their current eligibility, so a
    // promoter who leaves after the payment cannot fail or rewrite a replay.
    const mismatches = candidates.map((candidate) => firstConversionIdentityMismatch(existingAttribution, candidate));
    if (!mismatches.includes(null)) {
      const detail = mismatches.map((field, index) => `${sources[index]!.kind}=${field}`).join("、");
      throw new Error(`相同付款交易的 team conversion attribution 不可變身分不一致（與所有候選都不符）：${detail}`);
    }
    return existingAttribution;
  }

  let selected: TeamConversionSnapshot | null = preferred;
  if (courseContentOwnerMembershipId !== null) {
    // Course allocations committed by an earlier paid event without a
    // conversion are the final split (e.g. the promoter had left). A later
    // paid event, even after the promoter rejoins, must not add a conversion
    // the instructor-only split does not reflect.
    const committedAllocation = await db.courseCommissionAllocation.findFirst({
      where: { vendorId: input.vendorId, paymentTransactionId: input.paymentTransactionId },
      select: { id: true },
    });
    if (committedAllocation) return null;
    selected = null;
    for (const candidate of candidates) {
      if (await isEligibleCourseConversion(db, input.vendorId, courseContentOwnerMembershipId, candidate)) {
        selected = candidate;
        break;
      }
    }
    // No eligible candidate: no team conversion; the instructor keeps the
    // whole course revenue and the payment completes normally.
    if (!selected) return null;
    // A22-04: the same for a promoter who buys the course. The sale is not
    // passed on to an older candidate either.
    if (selected.promoterMembershipId !== courseContentOwnerMembershipId && await input.isBuyer?.(selected.promoterMembershipId)) return null;
  }

  return db.teamConversionAttribution.create({
    data: {
      vendorId: input.vendorId,
      paymentTransactionId: input.paymentTransactionId,
      ...selected,
    },
  });
}

async function findVendor(payload: PaymentWebhookPayloadInput) {
  const db = getDb();

  if (payload.vendorId && payload.vendorSlug) {
    const [vendorById, vendorBySlug] = await Promise.all([
      db.vendor.findUnique({ where: { id: payload.vendorId } }),
      db.vendor.findUnique({ where: { slug: payload.vendorSlug } }),
    ]);

    if (!vendorById || !vendorBySlug) {
      throw new Error("付款 webhook 商家識別無效：vendorId 或 vendorSlug 找不到對應商家。");
    }

    if (vendorById.id !== vendorBySlug.id) {
      throw new Error("付款 webhook 商家識別不一致：vendorId 與 vendorSlug 必須對應同一商家。");
    }

    return vendorById;
  }

  if (payload.vendorId) {
    return db.vendor.findUnique({ where: { id: payload.vendorId } });
  }
  if (payload.vendorSlug) {
    return db.vendor.findUnique({ where: { slug: payload.vendorSlug } });
  }
  throw new Error("付款 webhook 缺少商家識別（vendorId 或 vendorSlug）。");
}

/**
 * Only the unsigned local `demo` harness (refused by the webhook route in
 * production) may materialize a transaction for an unknown order. Every real
 * provider must settle a server-created checkout transaction; an unknown order
 * never becomes an authoritative payment or commission (F-048).
 */
export function providerRequiresExistingCheckout(provider: string) {
  return provider !== "demo";
}

export class UnknownCheckoutTransactionError extends Error {
  constructor() {
    super("付款 webhook 找不到對應的既存結帳交易，拒絕建立權威付款。");
    this.name = "UnknownCheckoutTransactionError";
  }
}

/** Revalidated inside the serializable transaction when no checkout row exists. */
function assertUnknownOrderMayCreateTransaction(payload: PaymentWebhookPayloadInput) {
  if (providerRequiresExistingCheckout(payload.provider)) throw new UnknownCheckoutTransactionError();
  if (payload.eventType === "paid" && payload.grossAmountCents <= 0) {
    throw new Error("付款 webhook 缺少有效訂單金額。");
  }
}

async function resolveWebhookScope(payload: PaymentWebhookPayloadInput) {
  const db = getDb();

  // PayUni 的真實 UPP 回呼不保證帶回自訂 VendorId，因此只在已驗簽且
  // 缺少商家識別時，使用結帳時建立的 provider + orderNumber 交易反查。
  if (!payload.vendorId && !payload.vendorSlug) {
    const matchingTransactions = await db.paymentTransaction.findMany({
      where: {
        providerName: payload.provider,
        orderNumber: payload.orderNumber,
      },
      include: { vendor: true, refunds: true },
      take: 2,
    });

    if (matchingTransactions.length === 0) {
      throw new Error("付款 webhook 缺少商家識別，且找不到對應的既存結帳交易。");
    }
    if (matchingTransactions.length > 1) {
      throw new Error("付款 webhook 訂單識別不唯一，拒絕自動歸屬商家。");
    }

    // The zero/multiple guards above prove the singleton exists.
    const transaction = matchingTransactions[0]!;
    return { vendor: transaction.vendor, existingTransaction: transaction };
  }

  const vendor = await findVendor(payload);
  if (!vendor) {
    throw new Error("找不到 webhook 對應商家。");
  }

  const existingTransaction = await db.paymentTransaction.findFirst({
    where: {
      vendorId: vendor.id,
      providerName: payload.provider,
      orderNumber: payload.orderNumber,
    },
    include: { refunds: true },
  });
  if (!existingTransaction && providerRequiresExistingCheckout(payload.provider)) {
    throw new UnknownCheckoutTransactionError();
  }
  return { vendor, existingTransaction };
}

/**
 * Orders without a frozen merchant plan: the rate at payment time. Course
 * orders never reach this (excludeAffiliateCommission).
 */
async function upsertAffiliateCommission(
  db: Pick<Prisma.TransactionClient, "affiliate" | "affiliateCommission" | "affiliateCommissionLedgerEntry" | "settlement">,
  payload: PaymentWebhookPayloadInput,
  vendorId: string,
  transactionId: string,
  grossAmountCents: number,
  netReferenceAmountCents: number,
  occurredAt: Date,
  hasRefundedOrder: boolean,
  referralCode: string | null | undefined,
) {
  if (payload.eventType !== "paid") return null;
  const prior = await db.affiliateCommission.findFirst({ where: { vendorId, sourceType: "webhook", sourceId: transactionId } });
  if (prior) {
    if (prior.orderAmountCents !== grossAmountCents || prior.orderNumber !== payload.orderNumber) throw new Error("付款重試不符合原始佣金快照。");
    return prior; // Rate/activation edits never rewrite an already-paid legacy commission.
  }
  if (!referralCode) return null;

  const normalizedReferralCode = referralCode.toUpperCase();
  const affiliate = await db.affiliate.findFirst({
    where: {
      vendorId,
      code: normalizedReferralCode,
      isActive: true,
    },
  });

  if (!affiliate) return null;

  const commissionRateBps = AffiliateCommissionRateBps.parse(affiliate.commissionRateBps);
  const calculatedCommissionCents = commissionAmountCents(grossAmountCents, commissionRateBps);
  // C4-1: a 0% (track-only) promoter, or a rate that rounds to 0 on a small
  // order, earns nothing. Like the merchant affiliate plan, no commission row
  // and no ledger entry are written: an accrual must be positive, and throwing
  // here would roll back the whole paid callback (money taken, order pending).
  // A retry reads back the same null; a refund finds no commission to reverse.
  if (calculatedCommissionCents <= 0) return null;
  const sourceType = "webhook";
  const deduplicationKey = buildCommissionDeduplicationKey({
    affiliateId: affiliate.id,
    sourceType,
    sourceId: transactionId,
  });
  assertAffiliateCommissionAmounts({
    sourceType,
    orderAmountCents: grossAmountCents,
    commissionAmountCents: calculatedCommissionCents,
  });
  // The commission is computed from the gross amount only. The provider-net
  // reference is display-only (payment-net-reference.ts) and may change after
  // creation (a later paid event re-deriving the net, a refund lowering it),
  // so it is written once and never part of the identity check (A23 MINOR-1).
  const commissionIdentity = {
    affiliateId: affiliate.id,
    sourceType,
    sourceId: transactionId,
    referralCode: normalizedReferralCode,
    orderNumber: payload.orderNumber,
    orderAmountCents: grossAmountCents,
    commissionBaseAmountCents: grossAmountCents,
    commissionRateBps,
    commissionAmountCents: calculatedCommissionCents,
  };
  const immutableData = { ...commissionIdentity, netReferenceAmountCents };
  const uniqueCommission = {
    vendorId,
    deduplicationKey,
  };
  const existing = await db.affiliateCommission.findUnique({
    where: { vendorId_deduplicationKey: uniqueCommission },
  });

  if (existing) {
    for (const [field, value] of Object.entries(commissionIdentity)) {
      if (existing[field as keyof typeof commissionIdentity] !== value) {
        throw new Error(`相同佣金去重鍵的不可變身分不一致：${field}`);
      }
    }
    if (hasRefundedOrder || existing.status === "void") {
      return existing;
    }
    return existing;
  }

  if (hasRefundedOrder) return null;

  const saved = await db.affiliateCommission.upsert({
    where: { vendorId_deduplicationKey: uniqueCommission },
    create: {
      vendorId,
      monthKey: await commissionSettlementMonthKey(db, vendorId, occurredAt), // A20-04: past locked months
      deduplicationKey,
      ...immutableData,
      status: "pending",
    },
    // A concurrent winner must never have its immutable business identity
    // rewritten by a duplicate webhook.
    update: {},
  });
  for (const [field, value] of Object.entries(commissionIdentity)) {
    if (saved[field as keyof typeof commissionIdentity] !== value) {
      throw new Error(`相同佣金去重鍵的不可變身分不一致：${field}`);
    }
  }
  await appendCommissionLedgerEntry(db, {
    vendorId,
    affiliateCommissionId: saved.id,
    entryType: "accrual",
    providerName: payload.provider,
    eventIdentity: payload.eventId,
    amountCents: saved.commissionAmountCents,
    occurredAt,
  });
  return saved;
}

type CourseCommissionDb = Pick<Prisma.TransactionClient, "courseCommissionAllocation" | "courseCommissionLedgerEntry" | "product" | "settlement" | "teamMembership" | "teamConversionAttribution">;

async function upsertCourseCommissionAllocations(
  db: CourseCommissionDb,
  vendorId: string,
  transactionId: string,
  grossAmountCents: number,
  currency: string,
  providerName: string,
  occurredAt: Date,
  trustedCheckoutMetadata: unknown,
  hasExistingCheckoutTransaction: boolean,
) {
  // A course allocation is only eligible when the product identity came from
  // the server-created checkout row. Provider metadata alone cannot select a
  // tenant or a recipient.
  if (!hasExistingCheckoutTransaction) return [];
  const policySnapshot = coursePolicySnapshotFromMetadata(trustedCheckoutMetadata);
  if (!policySnapshot) return [];

  const product = await db.product.findFirst({
    where: { vendorId, id: policySnapshot.productId },
    select: { id: true },
  });
  if (!product) throw new Error("課程付款 snapshot 對應的商品不存在於同一商家。 ");

  // A retry after a product policy edit must return the original snapshot,
  // never re-evaluate the current product split.
  const existing = await db.courseCommissionAllocation.findMany({
    where: { vendorId, paymentTransactionId: transactionId },
    orderBy: { recipientRole: "asc" },
  });
  if (existing.length > 0) {
    if (existing.some((allocation) => allocation.productId !== product.id
      || allocation.grossAmountCents !== grossAmountCents
      || allocation.currency !== currency)) {
      throw new Error("課程付款分潤 snapshot 的付款／商品身分不一致。 ");
    }
    return existing;
  }
  const contentOwner = await db.teamMembership.findFirst({
    where: {
      vendorId,
      id: policySnapshot.contentOwnerMembershipId,
    },
    select: { id: true },
  });
  if (!contentOwner) throw new Error("課程內容所有人 F 不在付款 snapshot 的同一商家。 ");

  const attribution = await db.teamConversionAttribution.findUnique({
    where: { vendorId_paymentTransactionId: { vendorId, paymentTransactionId: transactionId } },
    select: {
      id: true,
      teamId: true,
      promoterMembershipId: true,
      contentOwnerMembershipId: true,
    },
  });
  // reconcileTeamConversionAttribution only creates a conversion for a course
  // payment when both checks below hold (owner rule 2026-12-19). Another F is
  // inconsistent stored data; a G who has left meanwhile is paid nothing and
  // never fails the payment (A22-04).
  if (attribution && attribution.contentOwnerMembershipId !== contentOwner.id) {
    throw new Error("課程付款的 F 歸因與商品 policy 不一致，拒絕建立分潤 snapshot。 ");
  }

  let promoterMembershipId: string | null = null;
  if (attribution && attribution.promoterMembershipId !== contentOwner.id) {
    const promoter = await db.teamMembership.findFirst({
      where: activeCoursePromoterWhere({ vendorId, teamId: attribution.teamId, promoterMembershipId: attribution.promoterMembershipId }),
      select: { id: true },
    });
    promoterMembershipId = promoter?.id ?? null;
  }

  const plan = calculateCourseAllocationPlan({
    grossAmountCents,
    policyVersion: policySnapshot.policyVersion,
    contentOwnerMembershipId: contentOwner.id,
    promoterMembershipId,
    promoterShareBps: policySnapshot.promoterShareBps,
  });
  const allocationIdentity = {
    productId: product.id,
    teamConversionAttributionId: attribution?.id ?? null,
    grossAmountCents,
    currency,
    policyVersion: plan.policyVersion,
  };
  const created = [];
  for (const item of plan.allocations) {
    const allocation = await db.courseCommissionAllocation.create({
      data: {
        vendorId,
        paymentTransactionId: transactionId,
        productId: allocationIdentity.productId,
        teamConversionAttributionId: allocationIdentity.teamConversionAttributionId,
        recipientMembershipId: item.recipientMembershipId,
        recipientRole: item.recipientRole,
        policyVersion: allocationIdentity.policyVersion,
        grossAmountCents: allocationIdentity.grossAmountCents,
        shareBps: item.shareBps,
        amountCents: item.amountCents,
        currency: allocationIdentity.currency,
        deduplicationKey: `course-allocation:v1:${transactionId}:${item.recipientRole}`,
      },
    });
    await appendCourseCommissionLedgerEntry(db, {
      vendorId,
      courseCommissionAllocationId: allocation.id,
      entryType: "accrual",
      providerName,
      eventIdentity: `paid:${transactionId}`,
      amountCents: allocation.amountCents,
      occurredAt,
    });
    created.push(allocation);
  }
  return created;
}

async function applyDisputeToCommission(
  db: Pick<Prisma.TransactionClient, "affiliateCommission" | "affiliateCommissionLedgerEntry" | "affiliatePayout" | "auditLog" | "affiliateRemunerationSnapshot" | "settlement">,
  payload: PaymentWebhookPayloadInput,
  vendorId: string,
  transactionId: string,
) {
  if (!isDisputeEvent(payload.eventType)) return null;
  if (!payload.disputeCaseId) throw new Error("synthetic dispute webhook 缺少 disputeCaseId。");
  const commissions = await db.affiliateCommission.findMany({
    // A vendor may legitimately receive the same order number from multiple
    // providers. The server-owned transaction identity is the only safe
    // boundary for applying a dispute to the matching commission.
    where: { vendorId, sourceType: "webhook", sourceId: transactionId },
  });
  const entries = [];
  for (const commission of commissions) {
    entries.push(await appendDisputeLedgerEntry(db, {
    vendorId,
    affiliateCommissionId: commission.id,
    entryType: payload.eventType,
    providerName: payload.provider,
    eventIdentity: payload.eventId,
    disputeCaseId: payload.disputeCaseId,
    occurredAt: new Date(payload.occurredAt ?? new Date().toISOString()),
    }));
    if (!commission.affiliateId) continue;
    const month = { vendorId, affiliateId: commission.affiliateId, monthKey: commission.monthKey };
    if (commission.status === "locked") await reconcileAffiliatePendingPayout(db, month);
    // A19-03: an unsettled commission may be what kept a payout of 0 open.
    else if (payload.eventType === "dispute_lost" && (commission.status === "pending" || commission.status === "approved")) await closeAffiliatePayoutWithNothingPayable(db, month);
  }
  return entries[0] ?? null;
}

async function applyDisputeToCourseAllocations(
  db: CourseCommissionDb,
  payload: PaymentWebhookPayloadInput,
  vendorId: string,
  transactionId: string,
) {
  if (!isDisputeEvent(payload.eventType)) return [];
  if (!payload.disputeCaseId) throw new Error("synthetic dispute webhook 缺少 disputeCaseId。 ");
  const allocations = await db.courseCommissionAllocation.findMany({
    where: { vendorId, paymentTransactionId: transactionId },
    orderBy: { recipientRole: "asc" },
  });
  const entries = [];
  for (const allocation of allocations) {
    entries.push(await appendCourseDisputeLedgerEntry(db, {
      vendorId,
      courseCommissionAllocationId: allocation.id,
      entryType: payload.eventType,
      providerName: payload.provider,
      eventIdentity: payload.eventId,
      disputeCaseId: payload.disputeCaseId,
      occurredAt: new Date(payload.occurredAt ?? new Date().toISOString()),
    }));
  }
  return entries;
}

async function accruePlatformReferralFromTrustedTransaction(
  db: Parameters<typeof accruePlatformReferralCommission>[0],
  input: {
    vendorId: string;
    subscriptionId: string | null;
    paymentTransactionId: string;
    providerName: string;
    eventIdentity: string;
    grossAmountCents: number;
    currency: string;
    occurredAt: Date;
    hasRefundedOrder: boolean;
    currentTransactionExists: boolean;
    subscriptionStatus: string | null;
  },
) {
  // Legacy server-created platform referral fixtures may predate the explicit
  // billing-purpose metadata. Keep those trusted subscription snapshots
  // compatible; an explicitly reconciled non-active subscription is never
  // eligible for a new platform referral commission.
  if (!input.currentTransactionExists || !input.subscriptionId || (input.subscriptionStatus !== null && input.subscriptionStatus !== "active")) return null;
  return accruePlatformReferralCommission(db, {
    vendorId: input.vendorId,
    subscriptionId: input.subscriptionId,
    paymentTransactionId: input.paymentTransactionId,
    providerName: input.providerName,
    eventIdentity: input.eventIdentity,
    grossAmountCents: input.grossAmountCents,
    currency: input.currency,
    occurredAt: input.occurredAt,
    hasRefundedOrder: input.hasRefundedOrder,
  });
}

/**
 * Renewal commission for a paid monthly invoice of a referred vendor. Only a
 * server-created `invoice_payment` transaction whose invoice the INVOICE stage
 * just reconciled for this vendor qualifies; the invoice id comes from the
 * stored checkout metadata, never from the provider payload.
 */
async function accruePlatformReferralRenewalFromTrustedTransaction(
  db: Parameters<typeof accruePlatformReferralRenewalCommission>[0],
  input: {
    vendorId: string;
    transaction: PaymentTransaction;
    trustedMetadata: unknown;
    reconciledInvoice: { id: string; vendorId: string } | null;
    providerName: string;
    eventIdentity: string;
    occurredAt: Date;
    hasRefundedOrder: boolean;
    currentTransactionExists: boolean;
  },
) {
  if (!input.currentTransactionExists || input.transaction.paymentMode !== "platform") return null;
  if (billingPurposeFromMetadata(input.trustedMetadata) !== "invoice_payment") return null;
  const invoiceId = invoiceIdFromMetadata(input.trustedMetadata);
  if (!invoiceId || input.reconciledInvoice?.id !== invoiceId || input.reconciledInvoice.vendorId !== input.vendorId) return null;
  return accruePlatformReferralRenewalCommission(db, {
    vendorId: input.vendorId,
    invoiceId,
    paymentTransactionId: input.transaction.id,
    providerName: input.providerName,
    eventIdentity: input.eventIdentity,
    paidAmountCents: input.transaction.grossAmountCents,
    currency: input.transaction.currency,
    occurredAt: input.occurredAt,
    hasRefundedOrder: input.hasRefundedOrder,
  });
}

/**
 * A21-10: commission for a referred vendor's later plan purchase. Only a
 * server-created plan checkout whose subscription this payment has just
 * activated for this vendor qualifies; the plan's start is the month that was
 * paid for. A payment that only scheduled its plan for next month earns when
 * the plan starts (A22-03, scheduled-plan-change.ts).
 */
async function accruePlatformReferralPlanChangeFromTrustedTransaction(
  db: Parameters<typeof accruePlatformReferralPlanChangeCommission>[0],
  input: {
    vendorId: string;
    transaction: PaymentTransaction;
    trustedMetadata: unknown;
    activatedSubscription: { id: string; vendorId: string; status: string; startedAt: Date } | null;
    providerName: string;
    eventIdentity: string;
    occurredAt: Date;
    hasRefundedOrder: boolean;
    currentTransactionExists: boolean;
  },
) {
  const { activatedSubscription: subscription, transaction } = input;
  if (!input.currentTransactionExists || transaction.paymentMode !== "platform") return null;
  if (billingPurposeFromMetadata(input.trustedMetadata) !== "platform_subscription_checkout") return null;
  if (!subscription || subscription.vendorId !== input.vendorId || subscription.status !== "active") return null;
  return accruePlatformReferralPlanChangeCommission(db, {
    serviceMonthKey: utcMonthKey(subscription.startedAt),
    vendorId: input.vendorId,
    subscriptionId: subscription.id,
    paymentTransactionId: transaction.id,
    providerName: input.providerName,
    eventIdentity: input.eventIdentity,
    grossAmountCents: transaction.grossAmountCents,
    currency: transaction.currency,
    occurredAt: input.occurredAt,
    hasRefundedOrder: input.hasRefundedOrder,
  });
}

async function reconcilePlatformReferralRefund(
  db: Parameters<typeof applyPlatformReferralRefund>[0],
  input: {
    eventType: PaymentWebhookPayloadInput["eventType"];
    paymentTransactionId: string;
    providerName: string;
    eventIdentity: string;
    refundAmountCents: number;
    occurredAt: Date;
  },
) {
  if (!isRefundEvent(input.eventType) || input.refundAmountCents <= 0) return null;
  return applyPlatformReferralRefund(db, {
    paymentTransactionId: input.paymentTransactionId,
    providerName: input.providerName,
    eventIdentity: input.eventIdentity,
    refundAmountCents: input.refundAmountCents,
    isFullRefund: input.eventType === "refunded",
    occurredAt: input.occurredAt,
  });
}

async function reconcilePlatformReferralDispute(
  db: Parameters<typeof applyPlatformReferralDispute>[0],
  input: {
    eventType: PaymentWebhookPayloadInput["eventType"];
    paymentTransactionId: string;
    providerName: string;
    eventIdentity: string;
    disputeCaseId?: string;
    occurredAt: Date;
  },
) {
  if (!isDisputeEvent(input.eventType)) return null;
  if (!input.disputeCaseId) throw new Error("平台推薦 dispute webhook 缺少 disputeCaseId。 ");
  return applyPlatformReferralDispute(db, {
    paymentTransactionId: input.paymentTransactionId,
    entryType: input.eventType,
    providerName: input.providerName,
    eventIdentity: input.eventIdentity,
    disputeCaseId: input.disputeCaseId,
    occurredAt: input.occurredAt,
  });
}

/**
 * The fee refunds a provider refund webhook books. Normally the provider's
 * reported values. A9-01 review MINOR-3: a full refund of an oversold payment
 * (`paymentOversold`, A7 / A8-04) returns both remaining fees instead, under
 * the 2026-12-05 policy (an oversold payment was never a sale, so the merchant
 * bears no fee): the same amounts the platform PayUni refund pre-fills and the
 * provider-side close books. Read from server records only, never negative.
 * A partial refund keeps the reported fees; the full refund of the rest then
 * returns whatever is left.
 */
async function webhookRefundFeeRefunds(
  db: Prisma.TransactionClient,
  input: { payload: PaymentWebhookPayloadInput; vendorId: string; transaction: PaymentTransaction },
) {
  if (input.payload.eventType !== "refunded" || !paymentOversoldMarker(input.transaction.metadata)) {
    return { gatewayFeeRefundCents: input.payload.gatewayFeeRefundCents, platformFeeRefundCents: input.payload.platformFeeRefundCents };
  }
  const processed = await db.refundRecord.aggregate({
    where: { vendorId: input.vendorId, paymentTransactionId: input.transaction.id, status: "processed" },
    _sum: { gatewayFeeRefundCents: true, platformFeeRefundCents: true },
  });
  return {
    gatewayFeeRefundCents: Math.max(0, input.transaction.gatewayFeeCents - (processed._sum.gatewayFeeRefundCents ?? 0)),
    platformFeeRefundCents: Math.max(0, input.transaction.platformFeeCents - (processed._sum.platformFeeRefundCents ?? 0)),
  };
}

async function applyPaymentRefundsInWebhook(
  db: Prisma.TransactionClient,
  input: {
    payload: PaymentWebhookPayloadInput;
    vendorId: string;
    transaction: PaymentTransaction;
    duplicateRefundEvent: boolean;
    occurredAt: Date;
  },
) {
  if (!isRefundEvent(input.payload.eventType) || input.payload.refundAmountCents <= 0 || input.duplicateRefundEvent) {
    return { refundCommission: null, platformReferralRefund: null, courseRefundAllocations: [], commerceOrderRefund: null };
  }

  // F-039: the server's processing month (past any locked month), never
  // the provider-reported event time.
  const settlementMonthKey = await refundSettlementMonthKey(db, input.vendorId, new Date());
  const feeRefunds = await webhookRefundFeeRefunds(db, input);
  const refundRecord = await db.refundRecord.create({
    data: {
      vendorId: input.vendorId,
      paymentTransactionId: input.transaction.id,
      providerEventId: input.payload.eventId,
      monthKey: settlementMonthKey,
      refundAmountCents: input.payload.refundAmountCents,
      ...feeRefunds,
      reason: input.payload.refundReason,
    },
  });
  await db.paymentTransaction.update({
    where: { id: input.transaction.id },
    data: {
      refundedAmountCents: input.transaction.refundedAmountCents + input.payload.refundAmountCents,
      refundReason: input.payload.refundReason,
      refundedAt: input.occurredAt,
    },
  });
  const refundedFeeTotals = await db.refundRecord.aggregate({
    where: { paymentTransactionId: input.transaction.id, status: "processed" },
    _sum: { gatewayFeeRefundCents: true, platformFeeRefundCents: true },
  });
  const refundAccounting = await applyPaymentRefundAccounting(db, {
    vendorId: input.vendorId,
    transactionId: input.transaction.id,
    orderNumber: input.payload.orderNumber,
    providerName: input.payload.provider,
    eventIdentity: input.payload.eventId,
    refundRecordId: refundRecord.id,
    refundAmountCents: input.payload.refundAmountCents,
    netReferenceAmountCents: calculateNetReferenceAmountCents({
      netAmountCents: input.transaction.netAmountCents,
      refundedAmountCents: input.transaction.refundedAmountCents + input.payload.refundAmountCents,
      gatewayFeeRefundCents: refundedFeeTotals._sum.gatewayFeeRefundCents ?? 0,
      platformFeeRefundCents: refundedFeeTotals._sum.platformFeeRefundCents ?? 0,
    }),
    isFullRefund: input.payload.eventType === "refunded",
    transactionOccurredAt: input.transaction.occurredAt,
    occurredAt: new Date(input.payload.occurredAt ?? new Date().toISOString()),
    settlementMonthKey,
  });

  return {
    refundCommission: refundAccounting.affiliateCommission,
    courseRefundAllocations: refundAccounting.courseRefundAllocations,
    commerceOrderRefund: refundAccounting.commerceOrderRefund,
    platformReferralRefund: await reconcilePlatformReferralRefund(db, {
      eventType: input.payload.eventType,
      paymentTransactionId: input.transaction.id,
      providerName: input.payload.provider,
      eventIdentity: input.payload.eventId,
      refundAmountCents: input.payload.refundAmountCents,
      occurredAt: input.occurredAt,
    }),
  };
}

async function reconcileCommercePaymentLifecycle(
  db: Prisma.TransactionClient,
  input: {
    vendorId: string;
    transactionId: string;
    eventType: PaymentWebhookPayloadInput["eventType"];
    eventIdentity: string;
    occurredAt: Date;
  },
) {
  if (input.eventType !== "paid" && input.eventType !== "failed") return null;
  const transition = await reconcileCommerceOrderPaymentTransition(db, {
    vendorId: input.vendorId,
    paymentTransactionId: input.transactionId,
    eventIdentity: input.eventIdentity,
    transition: input.eventType,
    occurredAt: input.occurredAt,
  });
  // A provider-reported failure with no money returns an upgrade credit.
  if (input.eventType === "failed") {
    await releasePostPurchaseCreditForTerminalPayment(db, {
      vendorId: input.vendorId, paymentTransactionId: input.transactionId, now: input.occurredAt,
    });
  }
  return transition;
}

/**
 * F-4 PR 3: the order a paid callback moved to `paid` for the first time, or
 * null. A repeated or later paid callback reports `changed: false`; failed,
 * refund and dispute events never qualify.
 */
function firstPaidOrderIdOf(
  eventType: PaymentWebhookPayloadInput["eventType"],
  transition: Awaited<ReturnType<typeof reconcileCommercePaymentLifecycle>>,
) {
  return eventType === "paid" && transition?.changed === true && transition.status === "paid" ? transition.orderId : null;
}

/** Refunds share the post-refund hook with the admin PayUni path (F-045). */
function applyLifecycleInventory(
  tx: Prisma.TransactionClient,
  transaction: PaymentTransaction,
  eventType: "paid" | "failed" | "refunded" | "partially_refunded",
  trustedCheckoutMetadata: unknown,
  occurredAt: Date,
) {
  if (eventType === "refunded" || eventType === "partially_refunded") {
    return applyPostRefundInTransaction(tx, { transaction, eventType, trustedCheckoutMetadata, occurredAt });
  }
  return applyPaymentInventoryTransition(tx, { transaction, eventType, trustedCheckoutMetadata, now: occurredAt });
}

async function reconcileInvoiceAfterWebhookCommit(
  db: ReturnType<typeof getDb>,
  payload: PaymentWebhookPayloadInput,
  vendorId: string,
  transaction: PaymentTransaction,
  occurredAt: Date,
  commerceOrderRefund: PostRefundCommerceOrderRefund,
) {
  if (payload.eventType === "refunded" || payload.eventType === "partially_refunded") {
    return applyPostRefundAfterCommit(db, {
      vendorId,
      paymentTransactionId: transaction.id,
      eventType: payload.eventType,
      occurredAt,
      refundAmountCents: payload.refundAmountCents,
      previousRefundedAmountCents: transaction.refundedAmountCents,
      commerceOrderRefund,
    });
  }
  return reconcileElectronicInvoiceAfterPayment(db, {
    vendorId, paymentTransactionId: transaction.id, eventType: payload.eventType, occurredAt, refund: null,
  });
}

/** Only generic billing sessions release their reusable transient checkout key. */
function shouldClearTransientCheckoutKey(eventType: PaymentWebhookPayloadInput["eventType"], hasCanonicalOrder: boolean) {
  return isPaymentLifecycleEvent(eventType) && !hasCanonicalOrder;
}

/**
 * A7 (R-08) payment rules for a verified paid event that arrives after the
 * checkout's stock reservation was released and finds the stock gone:
 * - the money is recorded first: the transaction becomes `paid` with the
 *   server-recorded amount, exactly like any other late paid event;
 * - stock is never written (all-or-nothing check in
 *   applyPaymentInventoryTransition) and the order stays expired/payment_failed;
 * - in the same Serializable transaction: the `paymentOversold` transaction
 *   marker, the `payment.oversold` order event and one open
 *   `manual:oversold:<transaction id>` reconciliation event (the refund work);
 * - nothing that fulfils a paid order runs: order transition, tracking,
 *   receipt, team attribution, course allocation, merchant affiliate plan
 *   (including the sales counter), legacy commission, platform referral, click
 *   conversion, invoice and `payment_paid` automation (`fulfilsPaidOrder`);
 * - after commit, one alert for the first recording only.
 * Any later paid event for a marked payment repeats none of this (step E).
 * A8-04: a verified paid event for an order that was already cancelled takes
 * exactly this path with cause `order_cancelled` (the order stays cancelled;
 * stock it still held is released instead of being kept), so the provider is
 * answered with success instead of a rollback that it would retry forever.
 */
type OversoldRecording = {
  reconciliationEventId: string;
  releaseReason: PaymentOversoldReleaseReason | null;
  cause: PaymentOversoldCause;
};

type OversoldEventInput = {
  provider: string;
  vendorId: string;
  /** The transaction as this attempt saved it (`paid`, server amount and trade number). */
  transaction: PaymentTransaction;
  releaseReason: PaymentOversoldReleaseReason | null;
  cause: PaymentOversoldCause;
};

/**
 * The stock step of a lifecycle event. Step E: a paid replay of a payment
 * already recorded as oversold keeps that outcome and only makes sure the
 * refund work item exists (an existing one, open or closed, is left alone).
 * Step F: a paid event that finds the stock gone records the oversold payment.
 * `recording` is the first recording only; `oversold` is true for every paid
 * event of an oversold payment, applied or not (a refunded one included).
 */
async function applyLifecycleStock(tx: Prisma.TransactionClient, input: {
  /** A lifecycle event that changes this payment (not ignored, not a duplicate refund). */
  applies: boolean;
  payload: PaymentWebhookPayloadInput;
  vendorId: string;
  transaction: PaymentTransaction;
  /** The stored transaction before this event (null for a new transaction). */
  previous: Pick<PaymentTransaction, "status"> | null;
  existingMetadata: Record<string, unknown>;
  transactionMetadata: Prisma.InputJsonObject;
  occurredAt: Date;
}) {
  const marker = input.payload.eventType === "paid" ? paymentOversoldMarker(input.existingMetadata) : null;
  const recording = input.applies ? await applyLifecycleStockChange(tx, { ...input, marker }) : null;
  const oversold = marker !== null || recording !== null;
  return {
    recording,
    oversold,
    fulfilsPaidOrder: input.payload.eventType === "paid" && !oversold,
    transitionsOrder: input.applies && !oversold,
  };
}

async function applyLifecycleStockChange(tx: Prisma.TransactionClient, input: {
  payload: PaymentWebhookPayloadInput;
  vendorId: string;
  transaction: PaymentTransaction;
  previous: Pick<PaymentTransaction, "status"> | null;
  existingMetadata: Record<string, unknown>;
  transactionMetadata: Prisma.InputJsonObject;
  occurredAt: Date;
  marker: Partial<PaymentOversoldMarker> | null;
}): Promise<OversoldRecording | null> {
  const { payload, marker } = input;
  const eventType = payload.eventType;
  if (!isPaymentLifecycleEvent(eventType)) return null;
  if (marker) {
    await withPaymentWebhookStage("INVENTORY", () => ensureOversoldReconciliationEvent(tx, {
      provider: payload.provider, vendorId: input.vendorId, transaction: input.transaction,
      releaseReason: marker.releaseReason ?? null, cause: paymentOversoldCause(marker.cause),
    }));
    return null;
  }
  // A8-04: a paid event for an order that was already cancelled is recorded
  // exactly like an oversold one (cause `order_cancelled`): the money is kept,
  // the order stays cancelled, any stock it still held goes back on sale, and
  // the refund work item opens. Without this the cancelled order made the
  // whole payment roll back and the provider retry forever. Only the event
  // that moves the payment from unpaid to paid takes this branch: a replay of
  // an already-paid payment keeps the normal idempotent path, which never
  // touches delivered stock (the same event id is a no-op; a new event id is
  // refused by the cancelled order and rolls back, as before A8-04).
  const cancelled = eventType === "paid" && input.previous?.status !== "paid"
    ? await withPaymentWebhookStage("INVENTORY", () => applyCancelledOrderPaidInventory(tx, { transaction: input.transaction, now: input.occurredAt }))
    : null;
  const inventory = cancelled
    ?? await withPaymentWebhookStage("INVENTORY", () => applyLifecycleInventory(tx, input.transaction, eventType, input.existingMetadata, input.occurredAt));
  if (eventType !== "paid" || !isPaidInventoryUnavailable(inventory)) return null;
  // Steps F-1..F-4: the money stays recorded (`paid`, amount from the server
  // transaction); the order is not paid, and the refund work, marker, order
  // event and audit commit with it.
  return withPaymentWebhookStage("INVENTORY", () => recordOversoldPayment(tx, {
    provider: payload.provider, vendorId: input.vendorId, transaction: input.transaction,
    transactionMetadata: input.transactionMetadata, paidEventId: payload.eventId, unavailable: inventory, occurredAt: input.occurredAt,
  }));
}

/**
 * Creates the refund work item once per payment (ON CONFLICT DO NOTHING, so a
 * duplicate never aborts the PostgreSQL transaction) and returns it. An
 * existing event is never changed or reopened.
 */
async function ensureOversoldReconciliationEvent(tx: Prisma.TransactionClient, input: OversoldEventInput) {
  const eventId = oversoldReconciliationEventId(input.transaction.id);
  await tx.webhookEvent.createMany({
    data: [{
      provider: input.provider,
      eventId,
      eventType: MANUAL_RECONCILIATION_EVENT_TYPE,
      vendorId: input.vendorId,
      status: MANUAL_RECONCILIATION_STATUS,
      maxRetries: 0,
      errorMessage: `Manual reconciliation required: ${OVERSOLD_RECONCILIATION_REASON}`,
      payload: {
        reconciliation: {
          reason: OVERSOLD_RECONCILIATION_REASON,
          orderNumber: input.transaction.orderNumber,
          providerTradeNo: input.transaction.providerTradeNo,
          tradeStatus: "1",
          paymentType: null,
          matchedTransaction: input.transaction.id,
          releaseReason: input.releaseReason,
          cause: input.cause,
        },
      },
    }],
    skipDuplicates: true,
  });
  const event = await tx.webhookEvent.findUniqueOrThrow({
    where: { provider_eventId: { provider: input.provider, eventId } },
    select: { id: true, vendorId: true },
  });
  if (event.vendorId !== input.vendorId) throw new Error("Oversold reconciliation event belongs to another vendor.");
  return event;
}

async function recordOversoldPayment(
  tx: Prisma.TransactionClient,
  input: Omit<OversoldEventInput, "releaseReason" | "cause"> & {
    transactionMetadata: Prisma.InputJsonObject;
    paidEventId: string;
    unavailable: PaidInventoryUnavailable;
    occurredAt: Date;
  },
): Promise<OversoldRecording> {
  const { releaseReason, cause } = input.unavailable;
  // F-1: the refund work item.
  const event = await ensureOversoldReconciliationEvent(tx, { ...input, releaseReason, cause });
  // F-2: the marker that makes every replay skip stock and fulfilment.
  const marker: PaymentOversoldMarker = {
    reason: OVERSOLD_RECONCILIATION_REASON,
    webhookEventId: event.id,
    releaseReason,
    cause,
    paidEventId: input.paidEventId.slice(0, 191),
    recordedAt: input.occurredAt.toISOString(),
  };
  const marked = await tx.paymentTransaction.updateMany({
    where: { id: input.transaction.id, vendorId: input.vendorId, status: "paid" },
    data: { metadata: { ...input.transactionMetadata, [PAYMENT_OVERSOLD_METADATA_KEY]: marker } },
  });
  if (marked.count !== 1) throw new Error("Oversold payment changed while recording.");
  // F-3: the order timeline; the order itself is unchanged.
  await recordCommerceOrderOversoldPayment(tx, {
    vendorId: input.vendorId,
    paymentTransactionId: input.transaction.id,
    paidAmountCents: input.transaction.grossAmountCents,
    releaseReason,
    cause,
    occurredAt: input.occurredAt,
  });
  // F-4: audit in the same transaction.
  await tx.auditLog.create({
    data: {
      vendorId: input.vendorId,
      actorLabel: `webhook:${input.provider}`,
      action: "payment_oversold_recorded",
      targetType: "PaymentTransaction",
      targetId: input.transaction.id,
      after: auditSnapshot({ reconciliationEventId: event.id, releaseReason, cause, paidEventId: marker.paidEventId }),
    },
  });
  return { reconciliationEventId: event.id, releaseReason, cause };
}

/** Monitoring `operation` of the A8-04 alert; the A7 sold-out alert keeps `oversold_after_expiry`. */
const PAID_AFTER_ORDER_CANCELLED_OPERATION = "paid_after_order_cancelled";

/** Allowlisted, PII-free context only; finance opens the A8 event for the rest. */
function alertOversoldPayment(provider: string, recording: OversoldRecording) {
  const cancelledOrder = recording.cause === "order_cancelled";
  try {
    captureOperationalError(new Error(cancelledOrder ? "Paid checkout for a cancelled order" : "Paid checkout oversold after reservation release"), {
      source: "payment_webhook",
      operation: cancelledOrder ? PAID_AFTER_ORDER_CANCELLED_OPERATION : OVERSOLD_RECONCILIATION_REASON,
      provider,
      status: cancelledOrder ? "order_cancelled" : recording.releaseReason ?? "none",
      webhookEventId: recording.reconciliationEventId,
    }, { level: "error", fingerprint: [cancelledOrder ? "payment-paid-order-cancelled" : "payment-oversold-after-expiry", provider] });
  } catch {
    // The alert never changes the committed payment or the response.
  }
}

/** A chargeback notice of an order with no commission or course split to correct; finance checks it with the provider. */
const BOOKED_PAYMENT_STATUSES = new Set(["paid", "partially_refunded", "refunded"]);

/**
 * A chargeback notice that finds no commission or course split. A paid order
 * may have paid nobody (no promoter, 0 commission, A22-04), and a dispute never
 * changes the payment, so the notice is closed and finance is alerted. Before
 * the payment was booked its commission may still come: the notice fails as
 * before and is retried onto it.
 */
function closesDisputeWithoutCommission(transaction: Pick<PaymentTransaction, "status"> | null) {
  if (!transaction || !BOOKED_PAYMENT_STATUSES.has(transaction.status)) {
    throw new Error("dispute webhook 找不到對應的佣金或課程分潤 snapshot。");
  }
  return true;
}

function alertDisputeWithoutCommission(payload: PaymentWebhookPayloadInput, paymentTransactionId: string, webhookEventId: string | undefined) {
  try {
    captureOperationalError(new Error("Dispute notice has no commission or course split"), {
      source: "payment_webhook",
      operation: "dispute_without_commission",
      provider: payload.provider,
      status: payload.eventType,
      webhookEventId,
      paymentTransactionId,
    }, { level: "error", fingerprint: ["payment-dispute-without-commission", payload.provider] });
  } catch {
    // The alert never changes the recorded event or the response.
  }
}

/** Finalizes the claimed event inside the payment transaction, only while the claim still holds. */
async function finalizeWebhookEvent(tx: Prisma.TransactionClient, event: WebhookEvent | undefined, vendorId: string) {
  if (!event) return;
  const processedEvent = await withPaymentWebhookStage("EVENT_FINALIZE", () => tx.webhookEvent.updateMany({
    where: { id: event.id, status: event.status, retryCount: event.retryCount },
    data: { vendorId, status: "processed", processedAt: new Date(), errorMessage: null },
  }));
  if (processedEvent.count !== 1) throw new Error("付款 webhook 事件處理權已變更。");
}

/** A21-02 F-4: the pipeline result of an event that belongs to a second trade; nothing downstream ran. */
function secondCaptureResult(transaction: PaymentTransaction) {
  return {
    transaction,
    commission: null, refundCommission: null, platformReferralCommission: null, platformReferralRefund: null, platformReferralDispute: null,
    platformSubscription: null, disputeEntry: null, courseAllocations: [], courseRefundAllocations: [], courseDisputeEntries: [],
    invoicePayment: null, commerceOrderRefund: null,
  };
}

/** Manual reconciliation events the booked trade settles; `payment` is the row as this attempt saved it. */
async function closePaidTradeWorkItems(
  tx: Prisma.TransactionClient,
  payload: PaymentWebhookPayloadInput,
  payment: Pick<PaymentTransaction, "id" | "vendorId" | "providerTradeNo">,
  expectedScope: PaymentWebhookExpectedScope | undefined,
) {
  const providerTradeNo = payload.providerTradeNo ?? payment.providerTradeNo ?? undefined;
  await resolveManualReconciliationForPaidTrade(tx, { provider: payload.provider, orderNumber: payload.orderNumber, providerTradeNo, resolvedByEventId: payload.eventId });
  if (expectedScope?.unnumberedCollection) {
    await closeUnnumberedCollection(tx, expectedScope.unnumberedCollection, { id: payment.id, vendorId: payment.vendorId, provider: payload.provider, providerTradeNo });
  }
}

async function processPaymentWebhookOnce(payload: PaymentWebhookPayloadInput, event?: WebhookEvent, expectedScope?: PaymentWebhookExpectedScope) {
  const db = getDb();
  const { vendor, existingTransaction } = await resolveWebhookScope(payload);

  const occurredAt = new Date(payload.occurredAt ?? new Date().toISOString());
  if (isDisputeEvent(payload.eventType) && !payload.disputeCaseId) {
    throw new Error("synthetic dispute webhook 缺少 disputeCaseId。");
  }
  // Receipt row created inside the payment transaction; dispatched only after
  // commit. Each serializable retry calls this function afresh, so an id from
  // a rolled-back attempt is never scheduled.
  let paidReceiptDeliveryId: string | null = null;
  // F-4 PR 3: the canonical order this attempt moved to `paid` for the first
  // time. Set inside the transaction like the receipt id above, read only
  // after it committed; a rolled-back attempt never reaches that point.
  let firstPaidOrderId: string | null = null;
  // A7 (R-08): whether this paid event was (or already had been) recorded as
  // oversold, and the refund work item this attempt recorded for the first
  // time. Set inside the transaction, read only after it committed, like the
  // two values above; only a first recording raises the alert.
  let oversoldPayment = false;
  let oversoldNewlyRecorded: OversoldRecording | null = null;
  // A21-02: the platform finance work items this attempt recorded for the first time.
  let workItems: (PlatformPaymentWorkItemRecording | null)[] = [];
  // A22-03: a cheaper plan this event started, cancelled or found off sale.
  let planSchedule: PlanScheduleAlert | null = null;
  // F-4: this event belongs to a second trade, so nothing about the payment changed.
  let secondTrade = false;
  // Set inside the transaction and read only after it committed, like the values above.
  let disputeWithoutCommission = false;
  const {
    transaction,
    commission,
    refundCommission,
    platformReferralCommission,
    platformReferralRefund,
    platformReferralDispute,
    disputeEntry,
    courseAllocations,
    courseRefundAllocations,
    courseDisputeEntries,
    platformSubscription,
    invoicePayment,
    commerceOrderRefund,
  // The ordered re-read and writes must remain in one serializable closure.
  } = await db.$transaction(async (tx) => withPaymentWebhookStage("PAYMENT_UPDATE", async () => {
    // Re-read the logical order inside the serializable transaction. This keeps
    // amount, refund and state checks bound to the row version being updated.
    const currentTransaction = await tx.paymentTransaction.findFirst({
      where: {
        vendorId: vendor.id,
        providerName: payload.provider,
        orderNumber: payload.orderNumber,
      },
      include: { refunds: true, primaryCommerceOrder: { select: { id: true } } },
    });
    // Revalidate the pinned payment inside the serializable write transaction.
    if (expectedScope && (vendor.id !== expectedScope.vendorId || payload.provider !== expectedScope.providerName
      || payload.orderNumber !== expectedScope.orderNumber || currentTransaction?.id !== expectedScope.paymentTransactionId)) {
      throw new Error("Recovery payment identity changed before processing.");
    }
    // A21-02 F-4: another trade of an already paid order never changes this
    // payment. Decided before the invariants, so its amount may differ.
    const secondCapture = await applySecondCaptureEvent(tx, {
      provider: payload.provider, eventType: payload.eventType, providerTradeNo: payload.providerTradeNo,
      reportedAmountCents: payload.grossAmountCents, transaction: currentTransaction,
    });
    if (secondCapture) {
      secondTrade = true;
      workItems = [secondCapture.recording];
      await finalizeWebhookEvent(tx, event, vendor.id);
      return secondCaptureResult(currentTransaction!);
    }
    const invariant = validatePaymentWebhookInvariants({
      eventId: payload.eventId,
      eventType: payload.eventType,
      grossAmountCents: payload.grossAmountCents > 0 ? payload.grossAmountCents : undefined,
      refundAmountCents: payload.refundAmountCents,
      currency: payload.currency,
    }, currentTransaction);
    if (!currentTransaction) assertUnknownOrderMayCreateTransaction(payload);

    const hasRefundedOrder = Boolean(currentTransaction && (
      currentTransaction.refundedAmountCents > 0
      || currentTransaction.refunds.length > 0
      || ["refunded", "partially_refunded"].includes(currentTransaction.status)
    ));
    const grossAmountCents = currentTransaction?.grossAmountCents || payload.grossAmountCents;
    const currency = currentTransaction?.currency ?? payload.currency ?? "TWD";
    // F-040: a paid PayUni callback without provider fees uses the contract rate once.
    const { gatewayFeeCents, platformFeeCents, netAmountCents, feeMetadata } = resolveWebhookPaymentAmounts({
      provider: payload.provider, eventType: payload.eventType, grossAmountCents, currency, reported: payload, stored: currentTransaction,
    });
    const existingMetadata = metadataObject(currentTransaction?.metadata);
    const checkoutReferralCode = referralCodeFromMetadata(existingMetadata);
    const checkoutAffiliateClickId = affiliateClickIdFromMetadata(existingMetadata);
    // Platform referral commission can only use metadata from a server-created
    // pending transaction. A provider payload cannot choose a subscription.
    const platformSubscriptionId = platformSubscriptionIdFromMetadata(existingMetadata);
    // Provider callback metadata is untrusted and may contain buyer PII. The
    // durable transaction snapshot is owned exclusively by the server-created
    // checkout; callbacks may advance state, but may not extend or replace it.
    const formSubmissionId = formSubmissionIdFromMetadata(existingMetadata);
    const transactionMetadata = {
      // A verified paid event supersedes a manual-reconciliation hold (RR-01).
      ...(payload.eventType === "paid" ? withoutManualReconciliationHold(existingMetadata) : existingMetadata),
      ...(checkoutReferralCode ? { referralCode: checkoutReferralCode } : {}),
      ...(formSubmissionId ? { formSubmissionId } : {}),
      ...(feeMetadata ?? {}),
    } as Prisma.InputJsonObject;
    const nextStatus = resolvePaymentStatus(currentTransaction?.status ?? null, payload.eventType);
    const ignoredIncomingState = nextStatus !== payload.eventType;
    const noOpTransactionEvent = ignoredIncomingState || invariant.duplicateRefundEvent;
    const clearsTransientCheckoutKey = shouldClearTransientCheckoutKey(payload.eventType, Boolean(currentTransaction?.primaryCommerceOrder));
    const updatesOccurredAt = !currentTransaction
      || (currentTransaction.status !== nextStatus && !isRefundEvent(payload.eventType));

    const savedTransaction = currentTransaction
      ? await tx.paymentTransaction.update({
          where: { id: currentTransaction.id },
          data: noOpTransactionEvent ? {
            status: nextStatus,
            ...(clearsTransientCheckoutKey ? { checkoutIdempotencyKey: null } : {}),
          } : {
            providerName: payload.provider,
            providerTradeNo: payload.providerTradeNo ?? currentTransaction.providerTradeNo,
            paymentMode: payload.paymentMode,
            grossAmountCents,
            gatewayFeeCents,
            platformFeeCents,
            netAmountCents,
            currency,
            status: nextStatus,
            ...(clearsTransientCheckoutKey ? { checkoutIdempotencyKey: null } : {}),
            ...(updatesOccurredAt ? { occurredAt } : {}),
            ...await settlementMonthOfBookedPayment(tx, currentTransaction, nextStatus, occurredAt),
            metadata: transactionMetadata,
          },
        })
      : await tx.paymentTransaction.create({
          data: {
            vendorId: vendor.id,
            // Only the demo provider may create a transaction from a callback
            // (providerRequiresExistingCheckout); it never moves money.
            purpose: paymentTransactionPurposeFor(payload.provider, "buyer_order"),
            providerName: payload.provider,
            providerTradeNo: payload.providerTradeNo,
            orderNumber: payload.orderNumber,
            paymentMode: payload.paymentMode,
            grossAmountCents,
            gatewayFeeCents,
            platformFeeCents,
            netAmountCents,
            currency,
            status: nextStatus,
            occurredAt,
            metadata: transactionMetadata,
          },
        });

    // Product identity is trusted only from the server-created checkout
    // transaction. Provider metadata must never choose another tenant's stock.
    if (payload.eventType === "paid" && nextStatus === "paid") await closePaidTradeWorkItems(tx, payload, savedTransaction, expectedScope);
    // A7 (R-08): a payment once recorded as oversold is never fulfilled or
    // re-stocked by any later paid event (steps E and F in applyLifecycleStock).
    const stock = await applyLifecycleStock(tx, {
      applies: isPaymentLifecycleEvent(payload.eventType) && !ignoredIncomingState && !invariant.duplicateRefundEvent,
      payload, vendorId: vendor.id, transaction: savedTransaction, previous: currentTransaction,
      existingMetadata, transactionMetadata, occurredAt,
    });
    oversoldNewlyRecorded = stock.recording;
    oversoldPayment = stock.oversold;
    // Every paid-only downstream below (fulfilment, attribution, commission,
    // conversion) runs only for a paid event that fulfils its order.
    const { fulfilsPaidOrder } = stock;
    // Step G: an oversold payment never reaches the order transition.
    if (stock.transitionsOrder) {
      const orderTransition = await withPaymentWebhookStage("ORDER_TRANSITION", () => reconcileCommercePaymentLifecycle(tx, {
        vendorId: vendor.id, transactionId: savedTransaction.id,
        eventType: payload.eventType, eventIdentity: payload.eventId, occurredAt,
      }));
      firstPaidOrderId = firstPaidOrderIdOf(payload.eventType, orderTransition);
      if (fulfilsPaidOrder) {
        await enqueuePaidPurchaseTracking(tx, { vendorId: vendor.id, paymentTransactionId: savedTransaction.id });
        const paidDelivery = await withPaymentWebhookStage("PAID_DELIVERY_DECRYPT", () => ensureCommerceOrderPaidDelivery(tx, {
          vendorId: vendor.id,
          paymentTransactionId: savedTransaction.id,
          occurredAt,
        }));
        // Only a receipt created by this attempt is handed to the hook. Reading
        // the result never throws, so it cannot change the payment outcome.
        paidReceiptDeliveryId = deliveryIdForStatuses(paidDelivery, ["queued"]);
      }
    }

    const { refundCommission, platformReferralRefund, courseRefundAllocations, commerceOrderRefund } = await withPaymentWebhookStage("REFUND", () => applyPaymentRefundsInWebhook(tx, {
      payload,
      vendorId: vendor.id,
      transaction: savedTransaction,
      duplicateRefundEvent: invariant.duplicateRefundEvent,
      occurredAt,
    }));

    const platformPaymentEvent = {
      vendorId: vendor.id,
      provider: payload.provider,
      eventType: payload.eventType,
      transaction: savedTransaction,
      trustedMetadata: existingMetadata,
      currentTransactionExists: Boolean(currentTransaction),
      occurredAt,
    };
    // A21-02: a collection that its plan or invoice cannot use becomes a
    // platform finance work item instead of rolling the payment back.
    const { subscription: platformSubscription, workItem: planWorkItem, planSchedule: planScheduleOutcome } = await withPaymentWebhookStage("SUBSCRIPTION", () => reconcilePlatformSubscription(tx, platformPaymentEvent));
    planSchedule = planScheduleOutcome ?? null;
    const { invoice: invoicePayment, workItem: invoiceWorkItem } = await withPaymentWebhookStage("INVOICE", () => reconcileInvoicePayment(tx, platformPaymentEvent));
    workItems = [planWorkItem, invoiceWorkItem];

    const disputeEntry = await withPaymentWebhookStage("DISPUTE", () => applyDisputeToCommission(tx, payload, vendor.id, savedTransaction.id));
    const courseDisputeEntries = await withPaymentWebhookStage("DISPUTE", () => applyDisputeToCourseAllocations(tx, payload, vendor.id, savedTransaction.id));
    const platformReferralDispute = await withPaymentWebhookStage("DISPUTE", () => reconcilePlatformReferralDispute(tx, {
      eventType: payload.eventType,
      paymentTransactionId: savedTransaction.id,
      providerName: payload.provider,
      eventIdentity: payload.eventId,
      disputeCaseId: payload.disputeCaseId,
      occurredAt,
    }));
    disputeWithoutCommission = isDisputeEvent(payload.eventType) && !disputeEntry && courseDisputeEntries.length === 0 && !platformReferralDispute
      && closesDisputeWithoutCommission(currentTransaction);

    if (fulfilsPaidOrder) {

      await withPaymentWebhookStage("TEAM_ATTRIBUTION", () => reconcileTeamConversionAttribution(tx, {
        vendorId: vendor.id,
        paymentTransactionId: savedTransaction.id,
        formSubmissionId,
        affiliateClickId: checkoutAffiliateClickId,
        registrationClickId: teamConversionClickIdFromMetadata(existingMetadata),
        // Same trusted source and gate as the course allocation below.
        courseContentOwnerMembershipId: currentTransaction
          ? coursePolicySnapshotFromMetadata(existingMetadata)?.contentOwnerMembershipId ?? null
          : null,
        isBuyer: (membershipId) => isPromoterTheBuyer(tx, { vendorId: vendor.id, transactionId: savedTransaction.id, membershipIds: [membershipId] }),
      }));
    }

    const courseAllocations = fulfilsPaidOrder
      ? await withPaymentWebhookStage("COURSE", () => upsertCourseCommissionAllocations(
          tx,
          vendor.id,
          savedTransaction.id,
          savedTransaction.grossAmountCents,
          savedTransaction.currency,
          payload.provider,
          occurredAt,
          existingMetadata,
          Boolean(currentTransaction),
        ))
      : [];

    // Keep commission creation in the same serializable transaction as the
    // logical payment row so concurrent callbacks cannot both commit it.

    // A22-04: a course order, a promoter switched off before this payment, or a
    // promoter who is the buyer earns no commission, on either path below.
    const earnsCommission = fulfilsPaidOrder && await withPaymentWebhookStage("MERCHANT_AFFILIATE", () => excludeAffiliateCommission(tx, {
      vendorId: vendor.id, transactionId: savedTransaction.id, referralCode: checkoutReferralCode, metadata: savedTransaction.metadata,
    })) === null;

    const merchantPlan = earnsCommission
      ? await withPaymentWebhookStage("MERCHANT_AFFILIATE", () => accrueMerchantAffiliatePlan(tx, { vendorId: vendor.id, transactionId: savedTransaction.id, providerName: payload.provider, occurredAt }))
      : null;

    const commission = merchantPlan ? (merchantPlan.commissions[0] ?? null) : !earnsCommission ? null : await withPaymentWebhookStage("LEGACY_COMMISSION", () => upsertAffiliateCommission(
      tx,
      payload,
      vendor.id,
      savedTransaction.id,
      savedTransaction.grossAmountCents,
      savedTransaction.netAmountCents,
      occurredAt,
      hasRefundedOrder,
      checkoutReferralCode, // trusted only from the server-created checkout (F-048)
    ));

    // First plan checkout → first-payment commission; paid monthly invoice → renewal; later plan checkout → plan change (A21-10).
    const referralEvent = { vendorId: vendor.id, providerName: payload.provider, eventIdentity: payload.eventId, occurredAt, hasRefundedOrder, currentTransactionExists: Boolean(currentTransaction) };
    const platformReferralCommission = fulfilsPaidOrder
      ? await withPaymentWebhookStage("PLATFORM_REFERRAL", async () => (await accruePlatformReferralFromTrustedTransaction(tx, {
          ...referralEvent,
          subscriptionId: platformSubscriptionId,
          paymentTransactionId: savedTransaction.id,
          grossAmountCents: savedTransaction.grossAmountCents,
          currency: savedTransaction.currency,
          subscriptionStatus: platformSubscription?.status ?? null,
        })) ?? (await accruePlatformReferralRenewalFromTrustedTransaction(tx, {
          ...referralEvent, transaction: savedTransaction, trustedMetadata: existingMetadata, reconciledInvoice: invoicePayment,
        })) ?? accruePlatformReferralPlanChangeFromTrustedTransaction(tx, {
          ...referralEvent, transaction: savedTransaction, trustedMetadata: existingMetadata, activatedSubscription: platformSubscription,
        }))
      : null;

    // Conversion attribution can only be established by checkout metadata. The
    // provider payload is intentionally not a source of click IDs or referral codes.
    if (
      fulfilsPaidOrder
      && currentTransaction
      && !hasRefundedOrder
      && checkoutAffiliateClickId
      && checkoutReferralCode
    ) {

      await withPaymentWebhookStage("CLICK_CONVERSION", () => tx.affiliateClick.updateMany({
        where: {
          id: checkoutAffiliateClickId,
          vendorId: vendor.id,
          referralCode: checkoutReferralCode,
          convertedAt: null,
        },
        data: { convertedAt: occurredAt },
      }));
    }

    await finalizeWebhookEvent(tx, event, vendor.id);

    return {
      // On a first oversold recording this is the row as written in step C,
      // before step F-2 added the `paymentOversold` marker: status and amounts
      // are final, only that metadata key is missing here. The committed row,
      // the order event and the reconciliation event carry the marker.
      transaction: savedTransaction,
      commission,
      refundCommission,
      platformReferralCommission,
      platformReferralRefund,
      platformReferralDispute,
      platformSubscription,
      disputeEntry,
      courseAllocations,
      courseRefundAllocations,
      courseDisputeEntries,
      invoicePayment,
      commerceOrderRefund,
    };
  }), {
    isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    // The remote path keeps payment, inventory, delivery, invoice, and
    // commission invariants in one serializable boundary. Prisma's 5s default
    // is too short for that deliberate scope over a regional connection.
    timeout: 15_000,
  });

  // The transaction has committed. The receipt is sent after this response;
  // the email job remains the retry path if the hook cannot run or fails.
  scheduleImmediateEmailDispatch([paidReceiptDeliveryId]);

  // Step T: one alert per payment, only for the attempt that first recorded it.
  if (oversoldNewlyRecorded) alertOversoldPayment(payload.provider, oversoldNewlyRecorded);
  alertPlatformPaymentWorkItems(workItems);
  if (disputeWithoutCommission) alertDisputeWithoutCommission(payload, transaction.id, event?.id);
  if (planSchedule) alertDuePlanResult(planSchedule);

  try {
    // Fiscal issuance is deliberately outside the payment transaction. An
    // adapter or queue outage must never roll back an already-successful payment.
    // Step R: an oversold payment's order is never paid, so it gets no invoice.
    if (!oversoldPayment && !secondTrade) await reconcileInvoiceAfterWebhookCommit(db, payload, vendor.id, transaction, occurredAt, commerceOrderRefund);

    await writeAuditLog({
      vendorId: vendor.id,
      actorLabel: `webhook:${payload.provider}`,
      action: `payment_webhook_${payload.eventType}`,
      targetType: "WebhookEvent",
      targetId: event?.id ?? payload.eventId,
      before: auditSnapshot(existingTransaction),
      // `transaction` is the pre-marker snapshot described at the return above;
      // `oversold: true` and the in-transaction `payment_oversold_recorded`
      // audit row record the oversold outcome.
      after: auditSnapshot({ transaction, commission, refundCommission, platformReferralCommission, platformReferralRefund, platformReferralDispute, platformSubscription, invoicePayment, disputeEntry, courseAllocations, courseRefundAllocations, courseDisputeEntries, commerceOrderRefund, eventId: payload.eventId, ...(oversoldPayment ? { oversold: true } : {}), ...(secondTrade ? { secondTrade: true } : {}) }),
    });
  } finally {
    // F-4 PR 3: `payment_paid` automations, once per order, after commit and
    // after the steps above (also when one of them throws: the payment is
    // committed and a replay would see `changed: false`). Never throws; in a
    // request it only registers an after() hook (src/lib/payment-paid-automation.ts).
    if (firstPaidOrderId) await runPaymentPaidAutomationAfterCommit({ vendorId: vendor.id, orderId: firstPaidOrderId });
  }

  return { vendor, transaction, commission, refundCommission, platformReferralCommission, platformReferralRefund, platformReferralDispute, platformSubscription, invoicePayment, disputeEntry, courseAllocations, courseRefundAllocations, courseDisputeEntries, commerceOrderRefund };
}

const PAYMENT_WEBHOOK_MAX_ATTEMPTS = 3;

function isRetryableCommissionWriteConflict(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError
    && (error.code === "P2034" || error.code === "P2002");
}

/**
 * A serializable abort is expected when two callbacks race for the same
 * business identity. Retry a bounded number of times; the second read/upsert
 * then returns the existing commission instead of creating another row.
 * F-055: retries use the shared backoff with full jitter.
 */
export async function processPaymentWebhook(payload: PaymentWebhookPayloadInput, event?: WebhookEvent, expectedScope?: PaymentWebhookExpectedScope) {
  // F-003: stored events replayed by the retry worker or reconciliation never
  // pass the route's provider check, so production refuses them here too.
  if (!paymentProviderAllowedInRuntime(payload.provider)) throw new PaymentProviderNotAllowedError();
  return withSerializableRetry(() => processPaymentWebhookOnce(payload, event, expectedScope), {
    attempts: PAYMENT_WEBHOOK_MAX_ATTEMPTS,
    baseDelayMs: 50,
    maxDelayMs: 500,
    // F-036: the vendor `FOR SHARE` read in the order transition surfaces a
    // concurrent suspend/resume as a raw 40001 (P2010), not P2034.
    retryOn: (error) => isRetryableCommissionWriteConflict(error) || isTransientTransactionConflict(error),
  });
}
