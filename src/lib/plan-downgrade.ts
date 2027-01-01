import type { BillingPlan } from "@prisma/client";
import { BETA_PLAN_CODE } from "@/lib/beta-plan";
import { PAYUNI_STAGING_PLAN_PRICES_CENTS } from "@/lib/payuni-staging-plan-test";
import { WP4_SANDBOX_FIXTURE } from "@/lib/wp4-sandbox-fixture";

/**
 * A22-03 (owner decision 2026-12-29): a cheaper plan starts on the first of
 * the next month; until then the merchant keeps, and pays for, the current
 * one. Pure module: the plan page, the confirmation and the payment callback
 * all decide with it. The database side is scheduled-plan-change.ts.
 */

/** Hidden fields of the confirmation: what the dialog said. The server only compares them. */
export const SHOWN_MONTHLY_PRICE_FIELD = "shownMonthlyPriceCents";
export const SHOWN_START_FIELD = "shownStartsAt";

type PlanPrice = Pick<BillingPlan, "id" | "code" | "monthlyPriceCents">;

/** The first instant of the next month, in UTC like the settlement month (monthRange in billing.ts). */
export function nextPlanMonthStart(at: Date) {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
}

/** "1 月 1 日": 00:00 UTC on the first is 08:00 of the same day in Taiwan. */
export function planStartLabel(startsAt: Date) {
  return `${startsAt.getUTCMonth() + 1} 月 ${startsAt.getUTCDate()} 日`;
}

/** The free closed-beta plan is given by the platform, so leaving it is never a downgrade. */
export function isPaidPlan(plan: Pick<BillingPlan, "code" | "monthlyPriceCents">) {
  return plan.monthlyPriceCents > 0 && plan.code !== BETA_PLAN_CODE;
}

/** The staging and Sandbox test plans cost a few dollars to prove a real checkout; they always start with their payment. */
function isFixedPriceTestPlan(plan: Pick<BillingPlan, "id" | "code">) {
  return plan.id === WP4_SANDBOX_FIXTURE.planId || Object.hasOwn(PAYUNI_STAGING_PLAN_PRICES_CENTS, plan.code);
}

/** Checkout metadata: the monthly price of the plan the merchant had when the checkout started (A22-03 review M-2). */
export const CURRENT_PLAN_PRICE_METADATA_KEY = "currentPlanMonthlyPriceCents";

/**
 * A plan checkout's payment that arrives for a cheaper plan. Decided with what
 * the checkout fixed, never with prices changed since: the amount it charged,
 * against the current plan's price stored on it. A checkout from before that
 * price was stored compares with the current plan's price now. Either way, a
 * payment below the current plan's fee would make this month cheaper if it
 * started now, so it starts next month.
 */
export function paidPlanStartsNextMonth(
  target: Pick<BillingPlan, "id" | "code">,
  payment: { grossAmountCents: number; metadata: unknown },
  current: { plan: Pick<BillingPlan, "code" | "monthlyPriceCents"> } | null | undefined,
) {
  if (!current || !isPaidPlan(current.plan) || isFixedPriceTestPlan(target)) return false;
  const metadata = payment.metadata && typeof payment.metadata === "object" && !Array.isArray(payment.metadata) ? payment.metadata as Record<string, unknown> : {};
  const stored = metadata[CURRENT_PLAN_PRICE_METADATA_KEY];
  const currentPrice = typeof stored === "number" && Number.isSafeInteger(stored) ? stored : current.plan.monthlyPriceCents;
  return payment.grossAmountCents < currentPrice;
}

/** `current` is the merchant's active subscription. The same price is not cheaper: such a change starts at once. */
export function isPlanDowngrade(target: PlanPrice, current: { plan: Pick<BillingPlan, "code" | "monthlyPriceCents"> } | null | undefined) {
  if (!current || !isPaidPlan(current.plan)) return false;
  return target.monthlyPriceCents < current.plan.monthlyPriceCents && !isFixedPriceTestPlan(target);
}
