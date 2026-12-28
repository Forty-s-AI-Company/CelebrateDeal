import { paymentTransactionPurposeFor } from "@/lib/payment-transaction-purpose";
import { wp4PlanSelectionAllowed, wp4FinanceUserId, wp4PlanScopeAllowed, wp4PreviewStepUpActor } from "./wp4-runtime-boundary";
import { Prisma, type BillingPlan, type PaymentTransaction } from "@prisma/client";
import { cookies } from "next/headers";
import { auditSnapshot, requestAuditMeta } from "@/lib/audit";
import { requireVendorOwnerFinance } from "@/lib/auth";
import { requireRecentMfa } from "@/lib/recent-mfa";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { getCanonicalAppUrl, isExplicitLocalE2eRuntime } from "@/lib/app-url";
import { getPaymentProvider } from "@/lib/payment-providers";
import {
  checkoutReadinessAllowsNewTransaction,
  checkoutSessionHasUsableDestination,
  type CheckoutSessionResult,
} from "@/lib/payment-providers/types";
import {
  capturePlatformReferralAttribution,
  FAILED_PLATFORM_SUBSCRIPTION_STATUS,
  PLATFORM_REFERRAL_COOKIE,
  unpaidPlatformReferralClickId,
} from "@/lib/platform-referral";
import { wp4SourceBoundTransactionMetadata } from "@/lib/wp4-source-bound-transaction";
import { withPaymentOrderNumberRetry } from "@/lib/payment-order-number";
import {
  payUniStagingAcknowledgedPendingAllowed,
  payUniStagingPlanRetryPermit,
  payUniStagingPlanSessionAllowed,
  payUniStagingPlanTestAllowed,
  PAYUNI_PRODUCTION_UPP_URL,
  type PayUniStagingRetryPermit,
} from "@/lib/payuni-staging-plan-test";
import { requireFeature } from "@/lib/feature-gates";
import {
  platformCheckoutReusable,
  platformPaymentRetryAdapter,
  resolveStalePlatformPayment,
  type StalePlatformPaymentOutcome,
} from "@/lib/platform-payment-retry";

const PLAN_CHANGE_MAX_ATTEMPTS = 3;
const DEFAULT_BILLING_PAYMENT_MODE = "platform";
const PLATFORM_BILLING_PURPOSE = "platform_subscription_checkout";
const PLATFORM_SUBSCRIPTION_SUPERSEDED_STATUS = "payment_superseded";

export type PlatformPlanCheckoutResult =
  | { kind: "redirect"; path: string }
  | { kind: "checkout"; transactionId: string; referral: boolean; checkoutSession?: Prisma.InputJsonValue };

export function platformPlanCheckoutPath(result: PlatformPlanCheckoutResult) {
  if (result.kind === "redirect") return result.path;

  const params = new URLSearchParams({
    status: "checkout",
    transactionId: result.transactionId,
  });
  if (result.referral) params.set("referral", "1");
  return `/billing/plans?${params.toString()}`;
}

function platformPlanCheckoutIdempotencyKey(vendorId: string, planId: string, retry?: PayUniStagingRetryPermit | null) {
  // All three test plans share one attempt key; switching plan cannot spend it twice.
  if (retry) return `platform-plan:staging-retry:v1:${vendorId}:${retry.retryAttemptId}`;
  return `platform-plan:v1:${vendorId}:${planId}`;
}

function metadataObject(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function platformSubscriptionIdFromMetadata(value: unknown) {
  const subscriptionId = metadataObject(value).platformSubscriptionId;
  return typeof subscriptionId === "string" && subscriptionId.trim() ? subscriptionId : null;
}

function billingPlanIdFromMetadata(value: unknown) {
  const planId = metadataObject(value).billingPlanId;
  return typeof planId === "string" && planId.trim() ? planId : null;
}

function hasStoredCheckoutSession(value: unknown) {
  const checkoutSession = metadataObject(metadataObject(value).checkoutSession);
  return typeof checkoutSession.provider === "string"
    && typeof checkoutSession.mode === "string"
    && typeof checkoutSession.nextAction === "string";
}

function hasScopedLiveCheckoutSession(value: unknown) {
  const session = metadataObject(metadataObject(value).checkoutSession);
  return session.provider === "payuni"
    && session.mode === "form_post"
    && session.formAction === PAYUNI_PRODUCTION_UPP_URL
    && session.formMethod === "POST";
}

function canReusePlanCheckout(input: {
  plan: BillingPlan;
  transaction: PaymentTransaction;
  subscription: { vendorId: string; planId: string; status: string } | null;
  vendorId: string;
  stagingLivePlan: boolean;
}) {
  const metadata = metadataObject(input.transaction.metadata);
  const retry = input.stagingLivePlan ? payUniStagingPlanRetryPermit(input.vendorId, input.plan) : null;
  const previewLivePayUni = process.env.VERCEL_ENV === "preview" && process.env.PAYUNI_ENV === "production";
  return (!previewLivePayUni || input.stagingLivePlan)
    && input.subscription?.vendorId === input.vendorId
    && input.subscription.planId === input.plan.id
    && input.subscription.status === "pending_payment"
    && billingPlanIdFromMetadata(metadata) === input.plan.id
    && input.transaction.grossAmountCents === input.plan.monthlyPriceCents
    && hasStoredCheckoutSession(metadata)
    && (!retry || (input.transaction.id !== retry.acknowledgedPendingTransactionId
      && metadata.stagingPayUniRetryAttemptId === retry.retryAttemptId
      && metadata.stagingPayUniAcknowledgedPendingTransactionId === retry.acknowledgedPendingTransactionId
      && payUniStagingPlanSessionAllowed(input.vendorId, input.plan, input.transaction)))
    && (!input.stagingLivePlan || (hasScopedLiveCheckoutSession(metadata)
      && metadata.stagingPayUniPlanPermit === input.plan.description));
}

async function stagingRetryContext(tx: Prisma.TransactionClient, vendorId: string, retry: PayUniStagingRetryPermit) {
  // Callback/failure cleanup can clear the transient key. The immutable marker
  // consumes this acknowledgment across every status and future permit nonce.
  const existingCheckout = await tx.paymentTransaction.findFirst({
    where: {
      vendorId,
      metadata: { path: ["stagingPayUniAcknowledgedPendingTransactionId"], equals: retry.acknowledgedPendingTransactionId },
    },
  });
  if (existingCheckout && (existingCheckout.status !== "pending"
    || metadataObject(existingCheckout.metadata).stagingPayUniRetryAttemptId !== retry.retryAttemptId)) return null;

  const acknowledged = await tx.paymentTransaction.findUnique({ where: { id: retry.acknowledgedPendingTransactionId } });
  if (!acknowledged || acknowledged.vendorId !== vendorId) return null;
  const acknowledgedSubscriptionId = platformSubscriptionIdFromMetadata(acknowledged.metadata);
  const acknowledgedSubscription = acknowledgedSubscriptionId
    ? await tx.vendorSubscription.findUnique({ where: { id: acknowledgedSubscriptionId }, include: { plan: true } })
    : null;
  if (!acknowledgedSubscription || acknowledgedSubscription.vendorId !== vendorId) return null;
  if (!existingCheckout) {
    if (!payUniStagingAcknowledgedPendingAllowed(retry, acknowledged, acknowledgedSubscription)) return null;
    // No callback receipt is proof of failure; a receipt instead closes the
    // narrow unresolved exception until its result is reviewed.
    if (await tx.webhookEvent.count({ where: { vendorId, provider: "payuni" } }) > 0) return null;
  }

  const excludedTransactions = [retry.acknowledgedPendingTransactionId, ...(existingCheckout ? [existingCheckout.id] : [])];
  if (await tx.paymentTransaction.findFirst({
    where: { vendorId, providerName: "payuni", paymentMode: "platform", status: "pending", id: { notIn: excludedTransactions } },
    select: { id: true },
  })) return null;
  const existingSubscriptionId = existingCheckout ? platformSubscriptionIdFromMetadata(existingCheckout.metadata) : null;
  const excludedSubscriptions = [acknowledgedSubscription.id, ...(existingSubscriptionId ? [existingSubscriptionId] : [])];
  if (await tx.vendorSubscription.findFirst({
    where: { vendorId, status: "pending_payment", id: { notIn: excludedSubscriptions } },
    select: { id: true },
  })) return null;
  return { existingCheckout };
}

async function existingPlanCheckout(tx: Prisma.TransactionClient, input: {
  vendorId: string;
  plan: BillingPlan;
  stagingLivePlan: boolean;
  stagingRetry: PayUniStagingRetryPermit | null;
  retryContext: Awaited<ReturnType<typeof stagingRetryContext>>;
}) {
  const checkoutIdempotencyKey = platformPlanCheckoutIdempotencyKey(input.vendorId, input.plan.id, input.stagingRetry);
  const existingCheckout = input.retryContext?.existingCheckout ?? await tx.paymentTransaction.findUnique({
    where: { vendorId_checkoutIdempotencyKey: { vendorId: input.vendorId, checkoutIdempotencyKey } },
  });
  if (existingCheckout?.status === "pending") {
    const subscriptionId = platformSubscriptionIdFromMetadata(existingCheckout.metadata);
    const subscription = subscriptionId
      ? await tx.vendorSubscription.findUnique({ where: { id: subscriptionId }, include: { plan: true } })
      : null;
    const reusable = canReusePlanCheckout({ ...input, transaction: existingCheckout, subscription });
    // A21-02 F-2: PayUni is asked about a checkout that is older than 15
    // minutes, or that this selection can no longer use (another plan was
    // chosen since, or the price changed). One that another request is still
    // setting up is left alone. The staging live plan test keeps its permits.
    const beingSetUp = subscription?.status === "pending_payment" && !hasStoredCheckoutSession(existingCheckout.metadata);
    if (!input.stagingLivePlan && !input.stagingRetry && platformPaymentRetryAdapter(existingCheckout)
      && (!platformCheckoutReusable(existingCheckout) || (!reusable && !beingSetUp))) {
      return { outcome: "stale" as const, transaction: existingCheckout };
    }
    if (reusable) {
      return { outcome: "reuse" as const, plan: input.plan, subscription, transaction: existingCheckout };
    }
    // Mismatched pending snapshots never release their key or regenerate forms.
    return { outcome: "conflict" as const };
  }
  if (existingCheckout) {
    if (input.stagingRetry) return { outcome: "conflict" as const };
    // Generic terminal checkouts retain their provider order and callback
    // history while releasing the normal plan key for a later attempt.
    await tx.paymentTransaction.update({ where: { id: existingCheckout.id }, data: { checkoutIdempotencyKey: null } });
  }
  return null;
}

function isStagingLivePlan(providerId: string, vendorId: string, plan: BillingPlan) {
  return providerId === "payuni" && payUniStagingPlanTestAllowed(vendorId, plan);
}

function planCheckoutReady(provider: ReturnType<typeof getPaymentProvider>, vendorId: string, plan: BillingPlan) {
  return isStagingLivePlan(provider.id, vendorId, plan)
    || checkoutReadinessAllowsNewTransaction(provider.checkoutReadiness(), process.env.NODE_ENV, isExplicitLocalE2eRuntime());
}

async function hasConflictingPendingLivePayUniPayment(tx: Prisma.TransactionClient, vendorId: string, planId: string) {
  const key = platformPlanCheckoutIdempotencyKey(vendorId, planId);
  const pendingOtherPlan = await tx.paymentTransaction.findFirst({
    where: {
      vendorId, providerName: "payuni", paymentMode: "platform", status: "pending",
      checkoutIdempotencyKey: { not: key },
    },
    select: { id: true },
  });
  const pendingWithoutKey = await tx.paymentTransaction.findFirst({
    where: { vendorId, providerName: "payuni", paymentMode: "platform", status: "pending", checkoutIdempotencyKey: null },
    select: { id: true },
  });
  const pendingOtherSubscription = await tx.vendorSubscription.findFirst({
    where: { vendorId, status: "pending_payment", planId: { not: planId } },
    select: { id: true },
  });
  return Boolean(pendingOtherPlan || pendingWithoutKey || pendingOtherSubscription);
}

function formText(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}

function nextMonthlyReset(now: Date) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

function isSerializationConflict(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2034";
}

function checkoutSessionMetadata(session: CheckoutSessionResult) {
  return {
    provider: session.provider,
    mode: session.mode,
    ...(session.checkoutUrl ? { checkoutUrl: session.checkoutUrl } : {}),
    ...(session.formAction ? { formAction: session.formAction } : {}),
    ...(session.formMethod ? { formMethod: session.formMethod } : {}),
    ...(session.formPayload ? { formPayload: session.formPayload } : {}),
    nextAction: session.nextAction,
    externalRequired: session.externalRequired ?? false,
  } as Prisma.InputJsonObject;
}

/**
 * Only a paid plan can earn a referral commission, so only a paid plan
 * captures the referral. A free plan does not use up the vendor's one
 * referral (first purchase only, see src/lib/platform-referral.ts).
 *
 * The click is this browser's referral cookie (verified against the form
 * field by the caller). Without one, the click of the vendor's newest unpaid
 * plan selection is carried over (review R-1 (a): the friend chose a plan
 * through the link, did not pay, and now chooses again on another device).
 * The cookie wins when both exist: the last click counts. A cookie click that
 * is no longer valid (another store used it after this page was shown) falls
 * back to the carried one, as the plan page does by not offering it. Either
 * way the click is evaluated again with every rule before it is stored, and
 * the older unpaid selections' attributions are released in the same
 * transaction (capturePlatformReferralAttribution).
 */
async function capturePaidPlanReferral(
  tx: Prisma.TransactionClient,
  input: {
    referralClickId: string | null;
    requiresPayment: boolean;
    subscriptionId: string;
    buyer: { userId: string; vendorId: string };
    capturedAt: Date;
  },
) {
  if (!input.requiresPayment) return null;
  const { subscriptionId, buyer, capturedAt } = input;
  if (input.referralClickId) {
    const captured = await capturePlatformReferralAttribution(tx, { clickId: input.referralClickId, subscriptionId, buyer, capturedAt });
    if (captured) return captured;
  }
  const clickId = await unpaidPlatformReferralClickId(tx, { vendorId: buyer.vendorId, excludeSubscriptionId: subscriptionId });
  if (!clickId) return null;
  return capturePlatformReferralAttribution(tx, { clickId, subscriptionId, buyer, capturedAt });
}

/**
 * Review R-1 (b): a reused checkout keeps its plan selection. When that
 * selection has no attribution yet (the friend chose the plan before clicking
 * the link, then chose it again and was shown "recorded"), capture it now
 * with the same rules as a new selection. An attribution it already has is
 * never replaced.
 */
async function captureReusedPlanReferral(
  tx: Prisma.TransactionClient,
  existingCheckout: Awaited<ReturnType<typeof existingPlanCheckout>>,
  input: {
    referralClickId: string | null;
    buyer: { userId: string; vendorId: string };
    capturedAt: Date;
  },
) {
  if (existingCheckout?.outcome !== "reuse" || !existingCheckout.subscription) return null;
  const subscriptionId = existingCheckout.subscription.id;
  const existing = await tx.platformReferralAttribution.findUnique({
    where: { subscriptionId },
    select: { id: true },
  });
  if (existing) return null;
  return capturePaidPlanReferral(tx, { ...input, subscriptionId, requiresPayment: true });
}

const STALE_CHECKOUT_PATHS: Record<Exclude<StalePlatformPaymentOutcome, "retry">, string> = {
  paid: "/billing/plans?status=paid",
  confirming: "/billing/plans?error=confirming",
  manual_review: "/billing/plans?error=manual_review",
  query_failed: "/billing/plans?error=query_failed",
};

/** Asks PayUni about the old checkout, outside any transaction; null means it is closed and a new one may start. */
async function staleCheckoutPath(transaction: PaymentTransaction, actor: { id: string; label: string }) {
  const adapter = platformPaymentRetryAdapter(transaction);
  if (!adapter) return "/billing/plans?error=conflict";
  const outcome = await resolveStalePlatformPayment({ vendorId: transaction.vendorId, transactionId: transaction.id, adapter, actor });
  return outcome === "retry" ? null : STALE_CHECKOUT_PATHS[outcome];
}

async function failPlatformPlanCheckout(input: { transactionId: string; subscriptionId: string }) {
  await getDb().$transaction(async (tx) => {
    await tx.paymentTransaction.updateMany({
      where: { id: input.transactionId, status: "pending" },
      data: { status: "failed", checkoutIdempotencyKey: null },
    });
    // The referral attribution stays on the failed selection, so a retry on
    // any device carries it over (FAILED_PLATFORM_SUBSCRIPTION_STATUS). A paid
    // callback that arrived first keeps its attribution too: both updates
    // here only match a checkout that is still pending.
    await tx.vendorSubscription.updateMany({
      where: { id: input.subscriptionId, status: "pending_payment" },
      data: { status: "payment_failed" },
    });
  });
}

/**
 * Runs the tenant-scoped plan checkout mutation without choosing a transport.
 * Server Actions and the native same-origin route both use this function so
 * redirect handling cannot change the payment, idempotency, or authorization
 * semantics.
 */
export async function createPlatformPlanCheckout(formData: FormData): Promise<PlatformPlanCheckoutResult> {
  await assertServerActionSecurity(formData);
  const finance = await requireVendorOwnerFinance("/billing/plans");
  const { vendor, member } = finance;
  requireFeature(vendor, "billing");
  // Selecting a paid plan starts a charge (F-027 step-up).
  requireRecentMfa(wp4PreviewStepUpActor(finance, vendor.id), { nextPath: "/billing/plans" });
  const userId = wp4FinanceUserId(finance);
  const planId = formText(formData, "planId");

  if (!planId || planId.length > 64) {
    return { kind: "redirect", path: "/billing/plans?error=unavailable" };
  }

  const auditMeta = await requestAuditMeta();
  const referralCookieClickId = (await cookies()).get(PLATFORM_REFERRAL_COOKIE)?.value ?? null;
  const requestedReferralClickId = formText(formData, "platformReferralClickId") || null;
  // The plan page renders the field only when it showed the buyer a recorded
  // referral (from the HttpOnly cookie that /r/<code> set, within the click's
  // 30 days). A forged field must match the current cookie before the server
  // validates the click against the database again.
  const referralClickId = requestedReferralClickId && requestedReferralClickId === referralCookieClickId
    ? requestedReferralClickId
    : null;
  let provider: ReturnType<typeof getPaymentProvider>;
  try {
    provider = getPaymentProvider(process.env.PAYMENT_PROVIDER ?? "demo");
  } catch {
    return { kind: "redirect", path: "/billing/plans?error=provider_not_configured" };
  }

  for (let attempt = 1; attempt <= PLAN_CHANGE_MAX_ATTEMPTS; attempt += 1) {
    try {
      const selectedAt = new Date();
      // F-050: an order-number collision re-runs the transaction once.
      const result = await withPaymentOrderNumberRetry((order) => getDb().$transaction(async (tx) => {
        // Prices, quotas and the vendor owner are always read server-side.
        // Client fields other than planId never influence the transaction.
        const plan = await tx.billingPlan.findFirst({ where: { id: planId } });
        if (!plan) return { outcome: "unavailable" as const };
        const syntheticPermit = wp4PlanSelectionAllowed(plan, vendor.id, userId);
        if (!wp4PlanScopeAllowed(plan.id, syntheticPermit)) return { outcome: "unavailable" as const };
        const stagingLivePlan = isStagingLivePlan(provider.id, vendor.id, plan);
        const stagingRetry = stagingLivePlan ? payUniStagingPlanRetryPermit(vendor.id, plan) : null;
        // Test plans stay inactive so older Preview deployments cannot sell them.
        if (![plan.isActive, stagingLivePlan, syntheticPermit].some(Boolean)) return { outcome: "unavailable" as const };

        let retryContext: Awaited<ReturnType<typeof stagingRetryContext>> = null;
        if (process.env.VERCEL_ENV === "preview" && process.env.PAYUNI_ENV === "production") {
          // Only the DB-held owner acknowledgment can exempt the fixed old
          // transaction. Every additional unresolved payment remains blocking.
          if (stagingRetry) {
            retryContext = await stagingRetryContext(tx, vendor.id, stagingRetry);
            if (!retryContext) return { outcome: "conflict" as const };
          } else if (await hasConflictingPendingLivePayUniPayment(tx, vendor.id, plan.id)) return { outcome: "conflict" as const };
        }

        const activeSubscriptions = await tx.vendorSubscription.findMany({
          where: { vendorId: vendor.id, status: "active" },
          orderBy: { startedAt: "desc" },
        });

        const currentSubscription = activeSubscriptions[0];
        if (activeSubscriptions.length === 1 && currentSubscription?.planId === plan.id) {
          // A21-02: the merchant stays on this plan. A later selection whose
          // payment failed or was closed as abandoned is given up as well, so
          // money that still arrives for it goes to platform finance instead
          // of switching the plan. An earlier one never switches it back.
          await tx.vendorSubscription.updateMany({
            where: {
              vendorId: vendor.id,
              OR: [
                { status: "pending_payment" },
                { status: FAILED_PLATFORM_SUBSCRIPTION_STATUS, createdAt: { gt: currentSubscription.createdAt } },
              ],
            },
            data: { status: PLATFORM_SUBSCRIPTION_SUPERSEDED_STATUS, endedAt: selectedAt },
          });
          return {
            outcome: "current" as const,
            plan,
            subscription: currentSubscription,
            transaction: null,
          };
        }

        const previousSubscription = activeSubscriptions[0];
        const requiresPayment = plan.monthlyPriceCents > 0;

        if (requiresPayment) {
          const existing = await existingPlanCheckout(tx, { plan, vendorId: vendor.id, stagingLivePlan, stagingRetry, retryContext });
          await captureReusedPlanReferral(tx, existing, {
            referralClickId,
            buyer: { userId: finance.user.id, vendorId: vendor.id },
            capturedAt: selectedAt,
          });
          if (existing) return existing;
        }

        if (requiresPayment) {
          try {
            if (!planCheckoutReady(provider, vendor.id, plan)) {
              return { outcome: "provider_unavailable" as const };
            }
          } catch {
            return { outcome: "provider_unavailable" as const };
          }
        }

        // Selecting a new plan supersedes every older selection that was never
        // paid, also one whose payment failed or was closed as abandoned. This
        // is the server-side ordering rule that prevents a late paid callback
        // from activating an older checkout of another plan, whatever becomes
        // of this one. The same plan chosen again is told apart when the money
        // arrives (applyPaidPlan).
        await tx.vendorSubscription.updateMany({
          where: { vendorId: vendor.id, status: { in: ["pending_payment", FAILED_PLATFORM_SUBSCRIPTION_STATUS] } },
          data: { status: PLATFORM_SUBSCRIPTION_SUPERSEDED_STATUS, endedAt: selectedAt },
        });

        const subscription = await tx.vendorSubscription.create({
          data: {
            vendorId: vendor.id,
            planId: plan.id,
            // Paid plan changes stay pending until a trusted paid webhook.
            // This preserves the previous active entitlement during checkout.
            paymentMode: previousSubscription?.paymentMode ?? DEFAULT_BILLING_PAYMENT_MODE,
            billingCycleDay: previousSubscription?.billingCycleDay ?? 5,
            status: requiresPayment ? "pending_payment" : "active",
            startedAt: selectedAt,
          },
        });

        await capturePaidPlanReferral(tx, {
          referralClickId,
          requiresPayment,
          subscriptionId: subscription.id,
          buyer: { userId: finance.user.id, vendorId: vendor.id },
          capturedAt: selectedAt,
        });

        if (!requiresPayment) {
          await tx.vendorSubscription.updateMany({
            where: { vendorId: vendor.id, status: "active", id: { not: subscription.id } },
            data: { status: "ended", endedAt: selectedAt },
          });
          await tx.vendorUsageLimit.upsert({
            where: { vendorId: vendor.id },
            create: {
              vendorId: vendor.id,
              billingPlanId: plan.id,
              entitlementStatus: "active",
              streamMinutesLimit: plan.includedStreamMinutes,
              storageMinutesLimit: plan.includedStorageMinutes,
              creditsLimit: plan.includedCredits,
              resetAt: nextMonthlyReset(selectedAt),
            },
            update: {
              billingPlanId: plan.id,
              entitlementStatus: "active",
              streamMinutesLimit: plan.includedStreamMinutes,
              storageMinutesLimit: plan.includedStorageMinutes,
              creditsLimit: plan.includedCredits,
            },
          });
        }

        const transaction = requiresPayment
          ? await tx.paymentTransaction.create({
              data: {
                vendorId: vendor.id,
                // F-038: the merchant pays the platform; never merchant revenue.
                purpose: paymentTransactionPurposeFor(provider.id, "platform_subscription"),
                providerName: provider.id,
                orderNumber: order,
                paymentMode: DEFAULT_BILLING_PAYMENT_MODE,
                grossAmountCents: plan.monthlyPriceCents,
                netAmountCents: plan.monthlyPriceCents,
                currency: "TWD",
                status: "pending",
                checkoutIdempotencyKey: platformPlanCheckoutIdempotencyKey(vendor.id, plan.id, stagingRetry),
                metadata: {
                  billingPurpose: PLATFORM_BILLING_PURPOSE,
                  platformSubscriptionId: subscription.id,
                  billingPlanId: plan.id,
                  billingPlanCode: plan.code,
                  ...(stagingLivePlan ? { stagingPayUniPlanPermit: plan.description } : {}),
                  ...(stagingRetry ? {
                    stagingPayUniRetryAttemptId: stagingRetry.retryAttemptId,
                    stagingPayUniAcknowledgedPendingTransactionId: stagingRetry.acknowledgedPendingTransactionId,
                  } : {}),
                  ...(wp4SourceBoundTransactionMetadata("platform_subscription", { planId: plan.id }) ?? {}),
                } as Prisma.InputJsonObject,
              },
            })
          : null;

        await tx.auditLog.create({
          data: {
            vendorId: vendor.id,
            actorId: member.id,
            actorLabel: member.role,
            action: requiresPayment ? "start_platform_subscription_checkout" : "select_billing_plan_free",
            targetType: "VendorSubscription",
            targetId: subscription.id,
            before: auditSnapshot({ subscriptions: activeSubscriptions }),
            after: auditSnapshot({
              subscription,
              transaction,
              plan: { id: plan.id, code: plan.code, monthlyPriceCents: plan.monthlyPriceCents },
            }),
            ipAddress: auditMeta.ipAddress,
            userAgent: auditMeta.userAgent,
          },
        });

        return {
          outcome: "changed" as const,
          plan,
          subscription,
          transaction,
        };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));

      if (result.outcome === "stale") {
        const path = await staleCheckoutPath(result.transaction, { id: member.id, label: member.role });
        if (path) return { kind: "redirect", path };
        continue;
      }
      if (result.outcome === "unavailable") {
        return { kind: "redirect", path: "/billing/plans?error=unavailable" };
      }
      if (result.outcome === "current") {
        return { kind: "redirect", path: "/billing/plans?status=current" };
      }
      if (result.outcome === "conflict") {
        return { kind: "redirect", path: "/billing/plans?error=conflict" };
      }
      if (result.outcome === "provider_unavailable") {
        return { kind: "redirect", path: "/billing/plans?error=checkout" };
      }

      if (result.outcome === "reuse") {
        return {
          kind: "checkout",
          transactionId: result.transaction.id,
          referral: Boolean(referralClickId),
          checkoutSession: metadataObject(result.transaction.metadata).checkoutSession as Prisma.InputJsonValue,
        };
      }

      if (!result.transaction) {
        return { kind: "redirect", path: "/billing/plans?status=changed" };
      }

      let checkoutSession: CheckoutSessionResult;
      try {
        checkoutSession = provider.createCheckoutSession
          ? await provider.createCheckoutSession({
              transaction: result.transaction,
              billingPlan: result.plan,
              vendor,
              appUrl: getCanonicalAppUrl(),
            })
          : {
              provider: provider.id,
              mode: "manual" as const,
              checkoutUrl: null,
              nextAction: "provider_checkout_adapter_pending",
              externalRequired: true,
            };
        const stagingLivePlan = isStagingLivePlan(provider.id, vendor.id, result.plan);
        if (!checkoutSessionHasUsableDestination(checkoutSession, stagingLivePlan ? "ready" : provider.checkoutReadiness())) {
          throw new Error("Payment provider returned no usable checkout destination.");
        }
      } catch {
        await failPlatformPlanCheckout({
          transactionId: result.transaction.id,
          subscriptionId: result.subscription.id,
        });
        return { kind: "redirect", path: "/billing/plans?error=checkout" };
      }

      try {
        await getDb().paymentTransaction.update({
          where: { id: result.transaction.id },
          data: {
            metadata: {
              // Preserve the server-owned attempt marker even if a later
              // provider callback clears its checkout idempotency key.
              ...metadataObject(result.transaction.metadata),
              billingPurpose: PLATFORM_BILLING_PURPOSE,
              platformSubscriptionId: result.subscription.id,
              billingPlanId: result.plan.id,
              billingPlanCode: result.plan.code,
              ...(metadataObject(result.transaction.metadata).stagingPayUniPlanPermit === result.plan.description
                ? { stagingPayUniPlanPermit: result.plan.description }
                : {}),
              ...(wp4SourceBoundTransactionMetadata("platform_subscription", { planId: result.plan.id }) ?? {}),
              checkoutSession: checkoutSessionMetadata(checkoutSession),
            } as Prisma.InputJsonObject,
          },
        });
      } catch {
        await failPlatformPlanCheckout({
          transactionId: result.transaction.id,
          subscriptionId: result.subscription.id,
        });
        return { kind: "redirect", path: "/billing/plans?error=checkout" };
      }

      return {
        kind: "checkout",
        transactionId: result.transaction.id,
        referral: Boolean(referralClickId),
        checkoutSession: checkoutSessionMetadata(checkoutSession),
      };
    } catch (error) {
      if (!isSerializationConflict(error)) {
        throw error;
      }
      if (attempt === PLAN_CHANGE_MAX_ATTEMPTS) {
        return { kind: "redirect", path: "/billing/plans?error=conflict" };
      }
    }
  }

  return { kind: "redirect", path: "/billing/plans?error=conflict" };
}
