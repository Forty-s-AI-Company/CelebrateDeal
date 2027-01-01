import { Prisma } from "@prisma/client";
import { requestAuditMeta } from "@/lib/audit";
import { requireVendorOwnerFinance } from "@/lib/auth";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { requireFeature } from "@/lib/feature-gates";
import { isPlanDowngrade, nextPlanMonthStart, SHOWN_MONTHLY_PRICE_FIELD, SHOWN_START_FIELD } from "@/lib/plan-downgrade";
import { WAITING_PLAN_SELECTION_STATUSES } from "@/lib/platform-late-plan-payment";
import type { PlatformPaymentWorkItemRecording } from "@/lib/platform-payment-work-items";
import { requireRecentMfa } from "@/lib/recent-mfa";
import {
  alertDuePlanResult,
  applyDuePlanChange,
  auditPlanSchedule,
  cancelScheduledPlan,
  SCHEDULED_PLAN_STATUS,
  type DuePlanOutcome,
} from "@/lib/scheduled-plan-change";
import { isRetryableTransactionConflict, runSerializable } from "@/lib/serializable-retry";
import { wp4PreviewStepUpActor } from "@/lib/wp4-runtime-boundary";

/**
 * A22-03: the merchant confirms a cheaper plan for next month, or takes that
 * back. The same guards as choosing any other plan (platform-plan-checkout.ts):
 * CSRF, the store's owner, the billing module and a recent MFA. No money moves
 * and no referral is read or stored: the current plan's month is billed as
 * before, and next month's invoice charges the new plan's price of that month.
 */
const PLANS_PATH = "/billing/plans";
const ATTEMPTS = 5;

type Outcome = { path: string; due: { outcome: DuePlanOutcome; workItems: PlatformPaymentWorkItemRecording[] } };

async function planOwner(formData: FormData) {
  await assertServerActionSecurity(formData);
  const finance = await requireVendorOwnerFinance(PLANS_PATH);
  requireFeature(finance.vendor, "billing");
  requireRecentMfa(wp4PreviewStepUpActor(finance, finance.vendor.id), { nextPath: PLANS_PATH });
  return { vendorId: finance.vendor.id, actor: { id: finance.member.id, label: finance.member.role, ...await requestAuditMeta() } };
}

/** Where the plan page goes next. Nothing in the transaction leaves the database, so it is safe to run again. */
async function runPlanSchedule(operation: (tx: Prisma.TransactionClient) => Promise<Outcome>) {
  try {
    const { path, due } = await runSerializable(getDb(), operation, { attempts: ATTEMPTS, retryOn: isRetryableTransactionConflict });
    alertDuePlanResult(due);
    return path;
  } catch (error) {
    if (isRetryableTransactionConflict(error)) return `${PLANS_PATH}?error=conflict`;
    throw error;
  }
}

function formText(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}

/** The dialog's price and start date are only compared; anything else than the server's own means "look at the page again". */
function unconfirmedPath(formData: FormData, target: { monthlyPriceCents: number }, startsAt: Date) {
  if (formText(formData, SHOWN_START_FIELD) !== startsAt.toISOString()) return `${PLANS_PATH}?error=confirm_price`;
  return formText(formData, SHOWN_MONTHLY_PRICE_FIELD) === String(target.monthlyPriceCents) ? null : `${PLANS_PATH}?error=price_changed`;
}

export async function schedulePlanDowngrade(formData: FormData): Promise<string> {
  const { vendorId, actor } = await planOwner(formData);
  const planId = formText(formData, "planId");
  if (!planId || planId.length > 64) return `${PLANS_PATH}?error=unavailable`;

  return runPlanSchedule(async (tx) => {
    const now = new Date();
    const due = await applyDuePlanChange(tx, { vendorId, asOf: now });
    const target = await tx.billingPlan.findFirst({ where: { id: planId, isActive: true } });
    if (!target) return { path: `${PLANS_PATH}?error=unavailable`, due };
    const { state } = due;
    const current = state.active[0];
    // The plan changed since the page was opened: this one is not cheaper any more.
    if (!current || !isPlanDowngrade(target, current)) return { path: `${PLANS_PATH}?error=confirm_price`, due };
    const startsAt = nextPlanMonthStart(now);
    const unconfirmed = unconfirmedPath(formData, target, startsAt);
    if (unconfirmed) return { path: unconfirmed, due };
    // Pressed twice: the plan is already scheduled.
    if (state.scheduled.length === 1 && state.scheduled[0]!.planId === target.id) return { path: PLANS_PATH, due };

    const workItems = await cancelScheduledPlan(tx, { state, reason: "replaced", at: now, actor });
    // Like every later choice: an older selection that was never paid is given
    // up, and money that still arrives for it goes to platform finance.
    await tx.vendorSubscription.updateMany({
      where: { vendorId, status: { in: [...WAITING_PLAN_SELECTION_STATUSES] } },
      data: { status: "payment_superseded", endedAt: now },
    });
    const scheduled = await tx.vendorSubscription.create({
      data: {
        vendorId,
        planId: target.id,
        status: SCHEDULED_PLAN_STATUS,
        startedAt: startsAt,
        paymentMode: current.paymentMode,
        billingCycleDay: current.billingCycleDay,
      },
    });
    await auditPlanSchedule(tx, {
      vendorId, targetId: scheduled.id, action: "schedule_plan_change", actor,
      before: { currentPlan: { subscriptionId: current.id, planId: current.planId, planCode: current.plan.code, monthlyPriceCents: current.plan.monthlyPriceCents } },
      after: { planId: target.id, planCode: target.code, monthlyPriceCents: target.monthlyPriceCents, startsAt },
    });
    return { path: PLANS_PATH, due: { outcome: due.outcome, workItems: [...due.workItems, ...workItems] } };
  });
}

/** Takes the scheduled plan back. One whose month has begun has already started and stays. */
export async function cancelPlanDowngrade(formData: FormData): Promise<string> {
  const { vendorId, actor } = await planOwner(formData);
  return runPlanSchedule(async (tx) => {
    const now = new Date();
    const due = await applyDuePlanChange(tx, { vendorId, asOf: now });
    const workItems = await cancelScheduledPlan(tx, { state: due.state, reason: "kept_current_plan", at: now, actor });
    // The page still offered it, but the month had begun and the plan started just now.
    const path = due.outcome === "applied" && due.state.scheduled.length === 0 ? `${PLANS_PATH}?status=plan_started` : PLANS_PATH;
    return { path, due: { outcome: due.outcome, workItems: [...due.workItems, ...workItems] } };
  });
}
