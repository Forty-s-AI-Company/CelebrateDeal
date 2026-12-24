import { Prisma } from "@prisma/client";

import { BETA_PLAN_CODE } from "@/lib/beta-plan";
import { utcMonthKey } from "@/lib/settlement-month-scope";
import { isFeatureEnabled, normalizeBetaFeatureGrants } from "@/lib/vendor-feature-toggles";

/**
 * A21-01: which plan fees a month may charge.
 *
 * - The plan checkout collects the first month's fee, so the month it was paid
 *   in has no monthly fee on the invoice (`readPrepaidPlanMonths`).
 * - A month the free closed-beta plan covered for any time has no overage fee
 *   (`betaPlanCoveredMonth`): free usage never becomes billable because a paid
 *   plan replaced the beta plan later that month.
 * - A merchant without the billing module is not billed (`billingOpenForMonth`).
 */

type MonthRange = { start: Date; end: Date };

export type PrepaidPlanMonth = { vendorId: string; subscriptionId: string; monthKey: string };

/**
 * The months whose monthly fee was already paid at a plan checkout: one per
 * subscription that a plan payment activated. Only a payment the server
 * created for that very subscription counts (`platformSubscriptionId` in its
 * metadata, same merchant), collected and not refunded in full. A superseded,
 * failed or refunded plan is not `active` or `ended`.
 *
 * The month is the UTC month of the paid event: the payment webhook stores its
 * `occurredAt` as the subscription's `startedAt` in the transaction that
 * creates the platform referral's first-payment commission, whose
 * `serviceMonthKey` is the same instant through the same `utcMonthKey`. The
 * payment row's own `occurredAt` is not used: a later status can move it.
 */
export async function readPrepaidPlanMonths(db: Pick<Prisma.TransactionClient, "$queryRaw">, vendorId: string | "all-vendors"): Promise<PrepaidPlanMonth[]> {
  const rows = await db.$queryRaw<Array<{ vendorId: string; subscriptionId: string; startedAt: Date }>>`
    SELECT sub."vendorId", sub."id" AS "subscriptionId", sub."startedAt"
    FROM "VendorSubscription" sub
    WHERE sub."status" IN ('active', 'ended')
      ${vendorId === "all-vendors" ? Prisma.empty : Prisma.sql`AND sub."vendorId" = ${vendorId}`}
      AND (sub."vendorId", sub."id") IN (
        SELECT payment."vendorId", payment."metadata"->>'platformSubscriptionId'
        FROM "PaymentTransaction" payment
        WHERE payment."purpose" <> 'buyer_order'
          ${vendorId === "all-vendors" ? Prisma.empty : Prisma.sql`AND payment."vendorId" = ${vendorId}`}
          AND payment."paymentMode" = 'platform'
          AND payment."status" IN ('paid', 'partially_refunded')
          AND payment."metadata"->>'billingPurpose' = 'platform_subscription_checkout'
      )
    ORDER BY sub."startedAt", sub."id"
  `;
  return rows.map(({ startedAt, ...row }) => ({ ...row, monthKey: utcMonthKey(startedAt) }));
}

/** `subscription` is the month's plan (settlementMonthPlan), never the merchant's plan today. */
export async function planFeePrepaid(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
  vendorId: string,
  subscription: { id: string; startedAt: Date } | null,
  monthKey: string,
) {
  if (!subscription || utcMonthKey(subscription.startedAt) !== monthKey) return false;
  return (await readPrepaidPlanMonths(db, vendorId)).some((month) => month.subscriptionId === subscription.id);
}

export async function betaPlanCoveredMonth(db: Pick<Prisma.TransactionClient, "vendorSubscription">, vendorId: string, range: MonthRange) {
  const covered = await db.vendorSubscription.findFirst({
    where: {
      vendorId,
      plan: { code: BETA_PLAN_CODE },
      status: { in: ["active", "ended"] },
      startedAt: { lt: range.end },
      OR: [{ endedAt: null }, { endedAt: { gt: range.start } }],
    },
    select: { id: true },
  });
  return covered !== null;
}

/** The audit action of every change to a merchant's module grants (vendor-beta-feature-actions.ts). */
const GRANTS_CHANGED_ACTION = "update_vendor_beta_feature_grants";

/**
 * Whether the month may be billed: the merchant has the billing module now,
 * and already had it when the month ended, so opening the module never bills
 * an earlier month. The grants at the end of the month are the `before` of the
 * first change after it; without such a change, the ones of today.
 */
export async function billingOpenForMonth(db: Pick<Prisma.TransactionClient, "vendor" | "auditLog">, vendorId: string, monthEnd: Date) {
  const vendor = await db.vendor.findUnique({ where: { id: vendorId }, select: { enabledFeatureModules: true, betaFeatureGrants: true } });
  if (!isFeatureEnabled(vendor, "billing")) return false;
  const firstChangeAfterMonth = await db.auditLog.findFirst({
    where: { vendorId, action: GRANTS_CHANGED_ACTION, createdAt: { gte: monthEnd } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { before: true },
  });
  if (!firstChangeAfterMonth) return true;
  const before = firstChangeAfterMonth.before;
  const grants = before && typeof before === "object" && !Array.isArray(before) ? before.betaFeatureGrants : null;
  return normalizeBetaFeatureGrants(grants).includes("billing");
}

/** For the invoice and settlement pages: whether a row's monthly fee is 0 because the plan checkout already collected it. */
export async function planFeePrepaidReader(db: Pick<Prisma.TransactionClient, "$queryRaw">, vendorId: string | "all-vendors") {
  const prepaid = new Set((await readPrepaidPlanMonths(db, vendorId)).map((month) => `${month.vendorId}:${month.monthKey}`));
  return (row: { vendorId: string; monthKey: string; monthlyFeeCents: number | bigint }) =>
    Number(row.monthlyFeeCents) === 0 && prepaid.has(`${row.vendorId}:${row.monthKey}`);
}
