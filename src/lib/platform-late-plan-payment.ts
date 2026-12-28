import type { Prisma } from "@prisma/client";
import { BETA_PLAN_CODE } from "@/lib/beta-plan";

/**
 * A21-02 F-1 / F-3, A21-11: whether a payment that still arrives for a plan
 * selection can activate it. The one place for this rule: the payment callback
 * decides with it (applyPaidPlan in platform-payment-reconcile.ts), and a
 * discounted selection keeps its referral click for exactly as long
 * (otherVendorHoldsClick in platform-referral.ts).
 */

/** Selections whose payment is still awaited, or failed and may be tried again. */
export const WAITING_PLAN_SELECTION_STATUSES = ["pending_payment", "payment_failed"] as const;
const SUPERSEDED_STATUS = "payment_superseded";

export type LaterPlanSelection = { id: string; planId: string; status: string };

const isWaiting = (status: string) => (WAITING_PLAN_SELECTION_STATUSES as readonly string[]).includes(status);

/** What the vendor chose after a selection, oldest first. The free closed-beta plan is given by the platform, not chosen (A21-05). */
export function laterPlanSelections(
  db: Pick<Prisma.TransactionClient, "vendorSubscription">,
  selection: { vendorId: string; createdAt: Date },
): Promise<LaterPlanSelection[]> {
  return db.vendorSubscription.findMany({
    where: { vendorId: selection.vendorId, createdAt: { gt: selection.createdAt }, plan: { code: { not: BETA_PLAN_CODE } } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, planId: true, status: true },
  });
}

/**
 * A selection that is waiting, with nothing chosen since, can. So can one that
 * was only followed by the same plan again, while none of those attempts was
 * used and the vendor still wants the plan: whichever attempt is paid first
 * activates it. The newest attempt is not waiting any more when the vendor
 * went back to its current plan, or when another payment was used already.
 */
export function latePaymentCanActivate(selection: { planId: string; status: string }, later: readonly LaterPlanSelection[]) {
  const newest = later.at(-1);
  if (!newest) return isWaiting(selection.status);
  return (isWaiting(selection.status) || selection.status === SUPERSEDED_STATUS)
    && isWaiting(newest.status)
    && later.every((attempt) => attempt.planId === selection.planId && (isWaiting(attempt.status) || attempt.status === SUPERSEDED_STATUS));
}
