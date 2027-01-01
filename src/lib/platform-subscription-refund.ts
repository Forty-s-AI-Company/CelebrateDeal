import type { PaymentTransaction, Prisma } from "@prisma/client";
import { platformPaymentWorkItemMarker } from "@/lib/platform-payment-work-items";
import { applyDuePlanChange, cancelScheduledPlan, type PlanScheduleAlert } from "@/lib/scheduled-plan-change";

type ProjectionCheckDb = Pick<Prisma.TransactionClient, "vendorSubscription" | "refundRecord">;
type RefundedPayment = Pick<PaymentTransaction, "id" | "vendorId" | "paymentMode" | "status" | "grossAmountCents" | "refundedAmountCents" | "metadata">;
export class PlatformSubscriptionRefundProjectionError extends Error {
  constructor() { super("平台訂閱退款投影與可信付款紀錄不一致。"); this.name = "PlatformSubscriptionRefundProjectionError"; }
}

/** The persisted native checkout metadata of a platform subscription payment, or null for any other payment. */
function platformSubscriptionRefundTarget(payment: Pick<PaymentTransaction, "paymentMode" | "metadata">) {
  const metadata = payment.metadata;
  if (payment.paymentMode !== "platform" || metadata === null || typeof metadata !== "object" || Array.isArray(metadata)
    || metadata.billingPurpose !== "platform_subscription_checkout") return null;
  return { subscriptionId: metadata.platformSubscriptionId, planId: metadata.billingPlanId };
}

/**
 * The checks of a full refund's projection, shared by the projection itself
 * and the PayUni pre-provider check (A8-03). `refundedAmountCents` and
 * `processedRefundCents` are the totals once this refund is booked.
 */
async function loadProjectableSubscription(
  db: ProjectionCheckDb,
  payment: Pick<PaymentTransaction, "id" | "vendorId" | "grossAmountCents">,
  target: NonNullable<ReturnType<typeof platformSubscriptionRefundTarget>>,
  totals: { refundedAmountCents: number; extraProcessedRefundCents: number },
) {
  const { subscriptionId, planId } = target;
  if (typeof subscriptionId !== "string" || typeof planId !== "string" || payment.grossAmountCents <= 0
    || totals.refundedAmountCents !== payment.grossAmountCents) throw new PlatformSubscriptionRefundProjectionError();
  const [subscription, processed] = await Promise.all([
    db.vendorSubscription.findFirst({ where: { id: subscriptionId, vendorId: payment.vendorId, planId } }),
    db.refundRecord.aggregate({ where: { vendorId: payment.vendorId, paymentTransactionId: payment.id, status: "processed" }, _sum: { refundAmountCents: true } }),
  ]);
  // grossAmountCents > 0 above, so "no processed refund" never matches it.
  const processedCents = (processed._sum.refundAmountCents ?? 0) + totals.extraProcessedRefundCents;
  if (!subscription || processedCents !== payment.grossAmountCents) throw new PlatformSubscriptionRefundProjectionError();
  return { subscription, planId };
}

/** All callers own the enclosing Serializable payment/refund transaction.
 * Provider metadata never selects a subscription: this is the persisted native
 * checkout metadata on the already validated payment row.
 * `alerts` (A22-03) receives what the caller alerts after its commit
 * (alertDuePlanResult): money of a cancelled scheduled plan, a plan off sale. */
export async function applyPlatformSubscriptionRefundProjection(db: Prisma.TransactionClient, payment: RefundedPayment, occurredAt: Date, alerts?: PlanScheduleAlert[]) {
  const target = platformSubscriptionRefundTarget(payment);
  if (!target) return null;
  if (payment.status !== "refunded") return null;
  // A22-03: a cheaper plan whose month has begun is no longer this payment's.
  const due = await applyDuePlanChange(db, { vendorId: payment.vendorId, asOf: occurredAt });
  const { state } = due;
  if (due.outcome !== "none") alerts?.push(due);
  const { subscription, planId } = await loadProjectableSubscription(db, payment, target, {
    refundedAmountCents: payment.refundedAmountCents,
    extraProcessedRefundCents: 0,
  });
  const updated = subscription.status === "payment_refunded" ? subscription : await db.vendorSubscription.update({
    where: { id: subscription.id, vendorId: payment.vendorId, status: subscription.status }, data: { status: "payment_refunded", endedAt: occurredAt },
  });
  // A21-02: this payment activated nothing (its plan had been replaced), so
  // giving it back takes nothing away either. A store without a subscription
  // may have no limit row, or one that platform staff set for it.
  if (platformPaymentWorkItemMarker(payment.metadata)) return updated;
  // Refund A can never rewrite the limits/counters of an independently active B.
  const remaining = await db.vendorSubscription.findFirst({ where: { vendorId: payment.vendorId, status: "active" }, select: { id: true } });
  if (remaining) return updated;
  // The change was from this plan; it must not bring the merchant a plan later (A22-03).
  const workItems = await cancelScheduledPlan(db, { state: { active: [], scheduled: state.scheduled.filter((scheduled) => scheduled.id !== subscription.id) }, reason: "current_plan_refunded", at: occurredAt });
  if (workItems.length > 0) alerts?.push({ outcome: "none", workItems });
  await db.vendorUsageLimit.upsert({
    where: { vendorId: payment.vendorId },
    create: { vendorId: payment.vendorId, billingPlanId: planId, entitlementStatus: "revoked", resetAt: new Date(Date.UTC(occurredAt.getUTCFullYear(), occurredAt.getUTCMonth() + 1, 1)) },
    update: { entitlementStatus: "revoked" },
  });
  return updated;
}

/**
 * A8-03: whether booking a refund of `refundAmountCents` on this not yet
 * refunded payment would pass applyPlatformSubscriptionRefundProjection.
 * Throws the same error, before any provider is asked to move money.
 */
export async function assertPlatformSubscriptionRefundProjectable(
  db: ProjectionCheckDb,
  payment: Pick<PaymentTransaction, "id" | "vendorId" | "paymentMode" | "grossAmountCents" | "refundedAmountCents" | "metadata">,
  refundAmountCents: number,
) {
  const target = platformSubscriptionRefundTarget(payment);
  if (!target) return;
  const refundedAmountCents = payment.refundedAmountCents + refundAmountCents;
  // Only a full refund marks the payment refunded and runs the projection.
  if (refundedAmountCents < payment.grossAmountCents) return;
  await loadProjectableSubscription(db, payment, target, { refundedAmountCents, extraProcessedRefundCents: refundAmountCents });
}
