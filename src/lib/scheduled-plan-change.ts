import type { BillingPlan, Prisma, PrismaClient, VendorSubscription } from "@prisma/client";
import { auditSnapshot } from "@/lib/audit";
import { captureOperationalError } from "@/lib/monitoring";
import { isPaidPlan, nextPlanMonthStart } from "@/lib/plan-downgrade";
import { accruePlatformReferralPlanChangeCommission, appendPlatformReferralCommissionLedgerEntry } from "@/lib/platform-referral-commission";
import { utcMonthKey } from "@/lib/settlement-month-scope";
import {
  alertPlatformPaymentWorkItems,
  platformPaymentWorkItemMarker,
  recordUnusedPlatformPayment,
  type PlatformPaymentWorkItemRecording,
} from "@/lib/platform-payment-work-items";
import { isRetryableTransactionConflict, runSerializable } from "@/lib/serializable-retry";

/**
 * A22-03: the cheaper plan a merchant takes from next month.
 *
 * It is a VendorSubscription with the status `scheduled`, whose `startedAt` is
 * the first of the month it starts in. Everything else that reads a plan looks
 * for `active` (and `ended`), so until then it has no effect: not on limits,
 * the settlement month (settlement-plan.ts), payments, referrals or reports.
 *
 * When its month begins, the current plan ends and this one starts at exactly
 * that instant, whenever that is done: by the scheduler every few minutes, or
 * first by whatever needs the merchant's plan (a month's settlement, a plan
 * selection, a plan payment or refund). A late run therefore gives the same
 * months, invoices and limits as one on time. Usage is counted per month, so
 * the new limit covers the whole month.
 *
 * It belongs to the plan the merchant has now. Whatever ends that plan first
 * (a paid plan, a full refund, the closed-beta plan) cancels it in its own
 * transaction, and it never starts without a paid plan to replace. A plan that
 * went off sale does not start either: the merchant keeps the current one and
 * the platform gets an audit entry and an alert.
 *
 * A payment that an older checkout already made for it earns its referral
 * commission only when it starts, for the month it starts in: a change that is
 * taken back never holds a month (review M-3).
 *
 * Every writer runs Serializable and reads the same rows here, so two that
 * overlap cannot both commit; a repeat finds nothing left to do.
 */
export const SCHEDULED_PLAN_STATUS = "scheduled";
export const CANCELLED_PLAN_SCHEDULE_STATUS = "schedule_cancelled";

const APPLY_ATTEMPTS = 5;

type PlanSubscription = VendorSubscription & { plan: BillingPlan };
/** Newest first. A vendor has at most one scheduled plan. */
export type VendorPlanState = { active: PlanSubscription[]; scheduled: PlanSubscription[] };

export type PlanScheduleCancelReason =
  | "kept_current_plan" | "replaced" | "plan_paid" | "current_plan_refunded" | "beta_plan_applied"
  | "no_paid_plan" | "plan_unavailable";

type Actor = { id?: string | null; label: string; ipAddress?: string | null; userAgent?: string | null };
const SYSTEM_ACTOR: Actor = { label: "system:plan_schedule" };

export async function readVendorPlanState(tx: Pick<Prisma.TransactionClient, "vendorSubscription">, vendorId: string): Promise<VendorPlanState> {
  const subscriptions = await tx.vendorSubscription.findMany({
    where: { vendorId, status: { in: ["active", SCHEDULED_PLAN_STATUS] } },
    orderBy: { startedAt: "desc" },
    include: { plan: true },
  });
  return {
    active: subscriptions.filter((subscription) => subscription.status !== SCHEDULED_PLAN_STATUS),
    scheduled: subscriptions.filter((subscription) => subscription.status === SCHEDULED_PLAN_STATUS),
  };
}

const planSnapshot = ({ id, planId, startedAt, plan }: PlanSubscription) => ({
  subscriptionId: id, planId, planCode: plan.code, monthlyPriceCents: plan.monthlyPriceCents, startedAt,
});

export function auditPlanSchedule(
  tx: Pick<Prisma.TransactionClient, "auditLog">,
  input: { vendorId: string; targetId: string; action: string; actor: Actor; before: unknown; after: unknown },
) {
  return tx.auditLog.create({
    data: {
      vendorId: input.vendorId,
      actorId: input.actor.id ?? null,
      actorLabel: input.actor.label,
      action: input.action,
      targetType: "VendorSubscription",
      targetId: input.targetId,
      before: auditSnapshot(input.before),
      after: auditSnapshot(input.after),
      ipAddress: input.actor.ipAddress ?? null,
      userAgent: input.actor.userAgent ?? null,
    },
  });
}

/** The payment that already paid for the scheduled plan's first month (a checkout from before this rule), if any. */
async function collectedPayment(tx: Prisma.TransactionClient, scheduled: PlanSubscription) {
  const payment = await tx.paymentTransaction.findFirst({
    where: {
      vendorId: scheduled.vendorId,
      paymentMode: "platform",
      status: { in: ["paid", "partially_refunded"] },
      AND: [
        { metadata: { path: ["billingPurpose"], equals: "platform_subscription_checkout" } },
        { metadata: { path: ["platformSubscriptionId"], equals: scheduled.id } },
      ],
    },
  });
  return payment && !platformPaymentWorkItemMarker(payment.metadata) ? payment : null;
}

/**
 * Cancels the scheduled plan of `state`. Money it already collected goes to
 * platform finance, which returns it: alert the result after the commit.
 */
export async function cancelScheduledPlan(tx: Prisma.TransactionClient, input: {
  state: VendorPlanState;
  reason: PlanScheduleCancelReason;
  at: Date;
  actor?: Actor;
}): Promise<PlatformPaymentWorkItemRecording[]> {
  const recordings: PlatformPaymentWorkItemRecording[] = [];
  const current = input.state.active[0];
  for (const scheduled of input.state.scheduled) {
    const cancelled = await tx.vendorSubscription.updateMany({
      where: { id: scheduled.id, vendorId: scheduled.vendorId, status: SCHEDULED_PLAN_STATUS },
      data: { status: CANCELLED_PLAN_SCHEDULE_STATUS, endedAt: input.at },
    });
    if (cancelled.count !== 1) continue;
    await auditPlanSchedule(tx, {
      vendorId: scheduled.vendorId,
      targetId: scheduled.id,
      action: input.reason === "plan_unavailable" ? "scheduled_plan_change_unavailable" : "cancel_scheduled_plan_change",
      actor: input.actor ?? SYSTEM_ACTOR,
      before: planSnapshot(scheduled),
      after: { reason: input.reason, currentPlan: current ? planSnapshot(current) : null },
    });
    const payment = await collectedPayment(tx, scheduled);
    const recording = payment && await recordUnusedPlatformPayment(tx, {
      provider: payment.providerName,
      transaction: payment,
      reason: "plan_superseded_payment",
      details: {
        subscriptionId: scheduled.id,
        billingPlanId: scheduled.planId,
        currentSubscriptionId: current?.id ?? null,
        currentSubscriptionStatus: current?.status ?? null,
        reportedAmountCents: payment.grossAmountCents,
      },
      occurredAt: input.at,
    });
    if (recording) recordings.push(recording);
  }
  return recordings;
}

/**
 * The referral commission of a payment an older checkout made for this plan,
 * earned as it starts: for its month, at the rate of that month, less the part
 * already refunded. Nothing without a referral (the usual rules decide).
 */
async function accrueStartedPlanPayment(tx: Prisma.TransactionClient, scheduled: PlanSubscription) {
  const payment = await collectedPayment(tx, scheduled);
  if (!payment) return;
  const commission = await accruePlatformReferralPlanChangeCommission(tx, {
    vendorId: scheduled.vendorId,
    subscriptionId: scheduled.id,
    paymentTransactionId: payment.id,
    providerName: payment.providerName,
    eventIdentity: `scheduled-start:${payment.id}`,
    grossAmountCents: payment.grossAmountCents,
    currency: payment.currency,
    occurredAt: scheduled.startedAt,
    hasRefundedOrder: false,
    serviceMonthKey: utcMonthKey(scheduled.startedAt),
  });
  if (!commission || payment.refundedAmountCents <= 0) return;
  const refundedCents = Math.round((commission.commissionAmountCents * payment.refundedAmountCents) / commission.paidAmountCents);
  if (refundedCents <= 0) return;
  await appendPlatformReferralCommissionLedgerEntry(tx, {
    commissionId: commission.id, entryType: "refund", amountCents: -Math.min(refundedCents, commission.commissionAmountCents),
    providerName: payment.providerName, eventIdentity: `refund:scheduled-start:${payment.id}`, occurredAt: scheduled.startedAt,
  });
}

/** Ends the current plan and starts the scheduled one, both at the instant its month began. */
async function startScheduledPlan(tx: Prisma.TransactionClient, scheduled: PlanSubscription, previous: PlanSubscription) {
  const { id, vendorId, planId, startedAt, plan } = scheduled;
  await tx.vendorSubscription.updateMany({ where: { vendorId, status: "active" }, data: { status: "ended", endedAt: startedAt } });
  const started = await tx.vendorSubscription.updateMany({ where: { id, vendorId, status: SCHEDULED_PLAN_STATUS }, data: { status: "active", endedAt: null } });
  if (started.count !== 1) throw new Error("Scheduled plan changed while it was started.");
  const limits = {
    billingPlanId: planId,
    streamMinutesLimit: plan.includedStreamMinutes,
    storageMinutesLimit: plan.includedStorageMinutes,
    creditsLimit: plan.includedCredits,
  };
  // A revoked entitlement stays revoked: nothing was paid here.
  await tx.vendorUsageLimit.upsert({ where: { vendorId }, create: { vendorId, ...limits, resetAt: nextPlanMonthStart(startedAt) }, update: limits });
  await accrueStartedPlanPayment(tx, scheduled);
  await auditPlanSchedule(tx, {
    vendorId, targetId: id, action: "apply_scheduled_plan_change", actor: SYSTEM_ACTOR, before: planSnapshot(previous), after: planSnapshot(scheduled),
  });
}

export type DuePlanOutcome = "none" | "applied" | "plan_unavailable" | "no_paid_plan";
export type DuePlanResult = { outcome: DuePlanOutcome; state: VendorPlanState; workItems: PlatformPaymentWorkItemRecording[] };
/** What to alert after the commit (alertDuePlanResult). */
export type PlanScheduleAlert = Pick<DuePlanResult, "outcome" | "workItems">;

/**
 * Starts the vendor's scheduled plan when its month had begun at `asOf`. Call
 * it first in every Serializable transaction that decides something from the
 * vendor's current plan; the result is the plan state to decide with.
 */
export async function applyDuePlanChange(tx: Prisma.TransactionClient, input: { vendorId: string; asOf: Date }): Promise<DuePlanResult> {
  const state = await readVendorPlanState(tx, input.vendorId);
  const due = state.scheduled.filter((scheduled) => scheduled.startedAt <= input.asOf).at(-1);
  if (!due) return { outcome: "none", state, workItems: [] };

  const current = state.active[0];
  const canReplace = current !== undefined && isPaidPlan(current.plan) && current.startedAt < due.startedAt;
  if (canReplace && due.plan.isActive) {
    await startScheduledPlan(tx, due, current);
    return { outcome: "applied", state: await readVendorPlanState(tx, input.vendorId), workItems: [] };
  }
  const outcome = canReplace ? "plan_unavailable" as const : "no_paid_plan" as const;
  const workItems = await cancelScheduledPlan(tx, { state: { active: state.active, scheduled: [due] }, reason: outcome, at: input.asOf });
  return { outcome, state: await readVendorPlanState(tx, input.vendorId), workItems };
}

/** After the commit. A plan that went off sale leaves the merchant on the more expensive one, so the platform has to look. */
export function alertDuePlanResult({ outcome, workItems }: PlanScheduleAlert) {
  alertPlatformPaymentWorkItems(workItems);
  if (outcome !== "plan_unavailable") return;
  try {
    captureOperationalError(new Error("Scheduled plan went off sale"), { source: "scheduled_plan_change", operation: "plan_unavailable", status: "cancelled" }, { level: "warning" });
  } catch {
    // The audit entry is written; the alert never changes the result.
  }
}

/** One vendor in its own transaction. Reads only when nothing is due. */
export async function applyDuePlanChangeForVendor(db: PrismaClient, vendorId: string, now: Date): Promise<DuePlanOutcome> {
  const due = await db.vendorSubscription.findFirst({ where: { vendorId, status: SCHEDULED_PLAN_STATUS, startedAt: { lte: now } }, select: { id: true } });
  if (!due) return "none";
  const result = await runSerializable(db, (tx) => applyDuePlanChange(tx, { vendorId, asOf: now }), { attempts: APPLY_ATTEMPTS, retryOn: isRetryableTransactionConflict });
  alertDuePlanResult(result);
  return result.outcome;
}

export type DuePlanChangesSummary = { applied: number; notApplied: number; failed: number; left: number };

const RUN_LIMIT = 500;
const RUN_DEADLINE_MS = 20_000;

/**
 * The scheduler's pass over every vendor whose month has begun. One vendor's
 * failure is reported and never stops the others; what is left waits for the
 * next run, which starts it at the same instant. `vendorIds` is only for tests.
 */
export async function applyDuePlanChanges(db: PrismaClient, now = new Date(), options: { vendorIds?: readonly string[] } = {}): Promise<DuePlanChangesSummary> {
  const startedAt = performance.now();
  const due = await db.vendorSubscription.findMany({
    where: { status: SCHEDULED_PLAN_STATUS, startedAt: { lte: now }, ...(options.vendorIds ? { vendorId: { in: [...options.vendorIds] } } : {}) },
    orderBy: [{ startedAt: "asc" }, { id: "asc" }],
    select: { vendorId: true },
    take: RUN_LIMIT,
  });
  const vendorIds = [...new Set(due.map(({ vendorId }) => vendorId))];
  const summary: DuePlanChangesSummary = { applied: 0, notApplied: 0, failed: 0, left: 0 };
  for (const [index, vendorId] of vendorIds.entries()) {
    if (performance.now() - startedAt > RUN_DEADLINE_MS) {
      summary.left = vendorIds.length - index;
      break;
    }
    try {
      const outcome = await applyDuePlanChangeForVendor(db, vendorId, now);
      if (outcome === "applied") summary.applied += 1;
      else if (outcome !== "none") summary.notApplied += 1;
    } catch (error) {
      summary.failed += 1;
      captureOperationalError(error, { source: "scheduled_plan_change", operation: "apply", status: "failed" });
    }
  }
  return summary;
}
