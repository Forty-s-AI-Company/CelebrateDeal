import { Prisma, type BillingPlan, type PrismaClient } from "@prisma/client";
import { auditSnapshot } from "@/lib/audit";
import { BETA_PLAN, BETA_PLAN_CODE, BETA_PLAN_END_REASON_MAX_LENGTH } from "@/lib/beta-plan";
import { alertPlatformPaymentWorkItems, type PlatformPaymentWorkItemRecording } from "@/lib/platform-payment-work-items";
import { cancelScheduledPlan, readVendorPlanState } from "@/lib/scheduled-plan-change";
import { isTransientTransactionConflict, runSerializable } from "@/lib/serializable-retry";

/**
 * O-22 / A21-05: a platform administrator applies or ends the closed-beta
 * plan of one vendor. Callers have already checked CSRF, the platform finance
 * role and a recent MFA (`src/app/actions/beta-plan-actions.ts`).
 *
 * Every writer of a vendor's active plan (this file, the plan checkout and
 * the payment webhook) runs Serializable, so of two that overlap one is
 * aborted and re-run on the other's result: a vendor never ends up with two
 * active plans, and a payment that activates a paid plan at the same moment
 * either replaces the beta plan or makes this refuse.
 */

const VENDOR_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const MAX_ATTEMPTS = 5;

/** The same collection mode and billing day a vendor's first plan selection gets (platform-plan-checkout.ts). */
const FIRST_SUBSCRIPTION_DEFAULTS = { paymentMode: "platform", billingCycleDay: 5 } as const;

type BetaPlanDatabase = Pick<PrismaClient, "$transaction">;

/** Who did it, from the verified admin session and request; never from the form. */
type AdminActor = { actorUserId: string; ipAddress?: string | null; userAgent?: string | null };

export type ApplyBetaPlanResult =
  | { status: "applied" | "already_applied" | "other_plan_active" | "plan_invalid"; vendorId: string }
  | { status: "invalid" | "not_found" | "busy" };

export type EndBetaPlanResult =
  | { status: "ended" | "not_applied"; vendorId: string }
  | { status: "invalid" | "reason_required" | "not_found" | "busy" };

export function normalizeBetaPlanEndReason(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const reason = value.trim();
  return reason.length >= 1 && reason.length <= BETA_PLAN_END_REASON_MAX_LENGTH ? reason : null;
}

function nextMonthlyReset(now: Date) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

/** Two first-ever applications can both insert the plan row; the loser re-runs and finds it. */
function isRetryable(error: unknown) {
  return isTransientTransactionConflict(error)
    || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002");
}

async function runBetaPlanTransaction<T>(db: BetaPlanDatabase, operation: (tx: Prisma.TransactionClient) => Promise<T>) {
  try {
    return await runSerializable(db, operation, { attempts: MAX_ATTEMPTS, retryOn: isRetryable });
  } catch (error) {
    if (isRetryable(error)) return { status: "busy" as const };
    throw error;
  }
}

/** An existing row is used as it is and never rewritten. */
async function findOrCreateBetaPlan(tx: Prisma.TransactionClient) {
  return await tx.billingPlan.findUnique({ where: { code: BETA_PLAN_CODE } })
    ?? await tx.billingPlan.create({ data: { ...BETA_PLAN } });
}

/**
 * The stored row must still be what the administrator confirmed: free, not on
 * sale, and with a real monthly minute limit (0 would mean unlimited).
 */
function isUsableBetaPlan(plan: BillingPlan) {
  const charges = [
    plan.monthlyPriceCents, plan.overageCreditCostCents, plan.overflowWatchHourPriceCents, plan.overflowEventUnitPriceCents,
    plan.overflowAffiliateUnitPriceCents, plan.overflowStorageMinutePriceCents, plan.paymentServiceFeeCents,
    plan.transactionFeeRateBps, plan.affiliateManagementFeeCents,
  ];
  return !plan.isActive && plan.includedStreamMinutes > 0 && charges.every((value) => value === 0);
}

function findActiveSubscriptions(tx: Prisma.TransactionClient, vendorId: string) {
  return tx.vendorSubscription.findMany({
    where: { vendorId, status: "active" },
    orderBy: { startedAt: "desc" },
    include: { plan: { select: { code: true } } },
  });
}

/**
 * Gives a vendor without an active plan the beta plan and its limits. A
 * pending plan checkout is left alone: its payment later replaces this plan
 * exactly as it would replace any other.
 */
export async function applyBetaPlan(
  db: BetaPlanDatabase,
  input: { vendorId: string; now?: Date } & AdminActor,
): Promise<ApplyBetaPlanResult> {
  if (!VENDOR_ID.test(input.vendorId)) return { status: "invalid" };
  const now = input.now ?? new Date();
  // Money of a cancelled scheduled plan, alerted after the commit (A22-03); each attempt starts again.
  let workItems: PlatformPaymentWorkItemRecording[] = [];
  const result = await runBetaPlanTransaction(db, async (tx): Promise<ApplyBetaPlanResult> => {
    workItems = [];
    const vendor = await tx.vendor.findUnique({ where: { id: input.vendorId }, select: { id: true } });
    if (!vendor) return { status: "not_found" };
    const vendorId = vendor.id;
    const active = await findActiveSubscriptions(tx, vendorId);
    if (active.some((subscription) => subscription.plan.code !== BETA_PLAN_CODE)) return { status: "other_plan_active", vendorId };
    if (active.length > 0) return { status: "already_applied", vendorId };

    const plan = await findOrCreateBetaPlan(tx);
    if (!isUsableBetaPlan(plan)) return { status: "plan_invalid", vendorId };
    // A plan scheduled for next month needs a paid plan to replace (A22-03); it never ends this one.
    workItems = await cancelScheduledPlan(tx, { state: await readVendorPlanState(tx, vendorId), reason: "beta_plan_applied", at: now, actor: { id: input.actorUserId, label: "platform_admin", ipAddress: input.ipAddress, userAgent: input.userAgent } });

    const subscription = await tx.vendorSubscription.create({
      data: { vendorId, planId: plan.id, status: "active", startedAt: now, ...FIRST_SUBSCRIPTION_DEFAULTS },
    });
    const previousLimit = await tx.vendorUsageLimit.findUnique({ where: { vendorId } });
    const limits = {
      billingPlanId: plan.id,
      entitlementStatus: "active",
      streamMinutesLimit: plan.includedStreamMinutes,
      storageMinutesLimit: plan.includedStorageMinutes,
      creditsLimit: plan.includedCredits,
      resetAt: nextMonthlyReset(now),
    };
    // `streamMinutesUsed` counts only until `resetAt` (stream-usage.ts). Usage
    // still in force this month is kept; a value whose period already ended
    // must not come back to life because `resetAt` moves forward. The month's
    // real usage is the ledger, which this never touches.
    const expiredUsage = previousLimit !== null && previousLimit.resetAt <= now ? { streamMinutesUsed: 0 } : {};
    const usageLimit = await tx.vendorUsageLimit.upsert({
      where: { vendorId },
      create: { vendorId, ...limits },
      update: { ...limits, ...expiredUsage },
    });
    await tx.auditLog.create({
      data: {
        vendorId,
        actorId: input.actorUserId,
        actorLabel: "platform_admin",
        action: "apply_beta_plan",
        targetType: "VendorSubscription",
        targetId: subscription.id,
        before: auditSnapshot({ subscription: null, usageLimit: previousLimit }),
        after: auditSnapshot({ subscription, usageLimit, plan: { id: plan.id, code: plan.code } }),
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
      },
    });
    return { status: "applied", vendorId };
  });
  if (result.status === "applied") alertPlatformPaymentWorkItems(workItems);
  return result;
}

/**
 * Ends the beta plan and returns the vendor to "no plan": limits of 0, which
 * mean unlimited. Used minutes stay. Any other plan is never touched.
 */
export async function endBetaPlan(
  db: BetaPlanDatabase,
  input: { vendorId: string; reason: string; now?: Date } & AdminActor,
): Promise<EndBetaPlanResult> {
  if (!VENDOR_ID.test(input.vendorId)) return { status: "invalid" };
  const reason = normalizeBetaPlanEndReason(input.reason);
  if (!reason) return { status: "reason_required" };
  const now = input.now ?? new Date();
  return runBetaPlanTransaction(db, async (tx): Promise<EndBetaPlanResult> => {
    const vendor = await tx.vendor.findUnique({ where: { id: input.vendorId }, select: { id: true } });
    if (!vendor) return { status: "not_found" };
    const vendorId = vendor.id;
    const active = await findActiveSubscriptions(tx, vendorId);
    const beta = active.filter((subscription) => subscription.plan.code === BETA_PLAN_CODE);
    if (beta.length === 0) return { status: "not_applied", vendorId };

    await tx.vendorSubscription.updateMany({
      where: { vendorId, status: "active", id: { in: beta.map((subscription) => subscription.id) } },
      data: { status: "ended", endedAt: now },
    });
    const previousLimit = await tx.vendorUsageLimit.findUnique({ where: { vendorId } });
    // Not expected, but the limits of another active plan are never cleared.
    if (beta.length === active.length) {
      await tx.vendorUsageLimit.updateMany({
        where: { vendorId },
        data: { billingPlanId: null, entitlementStatus: "active", streamMinutesLimit: 0, storageMinutesLimit: 0, creditsLimit: 0 },
      });
    }
    const usageLimit = await tx.vendorUsageLimit.findUnique({ where: { vendorId } });
    await tx.auditLog.create({
      data: {
        vendorId,
        actorId: input.actorUserId,
        actorLabel: "platform_admin",
        action: "end_beta_plan",
        targetType: "VendorSubscription",
        targetId: beta[0]!.id,
        before: auditSnapshot({ subscriptions: beta, usageLimit: previousLimit }),
        after: auditSnapshot({ status: "ended", endedAt: now, reason, usageLimit }),
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
      },
    });
    return { status: "ended", vendorId };
  });
}
