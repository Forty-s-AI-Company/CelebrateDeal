import { Prisma } from "@prisma/client";

/**
 * A20-11 round 2 (review MAJOR-1/2, money audit M-4): which plan a settlement
 * month belongs to. The month decides, never the subscription's state today:
 * the newest subscription (`startedAt`) that started before the month ended,
 * still ran at the end of it and was really activated. An `ended` plan that
 * stopped during the month is not its plan: its successor is, and when that
 * one was refunded the month has no plan, so nobody is billed a whole month
 * for the few days before the change (round 2 recheck, MAJOR-1). Only `active`
 * and `ended` were: every write of `ended` ends an `active` row. Three of the
 * four (platform-payment-reconcile.ts, platform-plan-checkout.ts,
 * scheduled-plan-change.ts) do it in the transaction that activates its
 * successor. The fourth, `endBetaPlan`
 * (beta-plan-admin.ts), has no successor and needs no exception: the free beta
 * plan stays the plan of the months it covered to their end, and a month it
 * ended in has no plan, so that month's buyer payments are still settled and
 * paid out, without plan fees or an invoice. `pending_payment`,
 * `payment_failed` and `payment_superseded` never started, `scheduled` starts
 * next month (A22-03; it is started before its month is settled), and a
 * `payment_refunded` plan was paid back in full.
 *
 * Generation, the billing job, the lock check, the settlement pages and
 * scripts/settlement-missed-payments.ts all use this file; never write the
 * condition a second time.
 */
const SETTLEMENT_PLAN_STATUSES = ["active", "ended"];

/** The issue day of a month without a plan; VendorSubscription.billingCycleDay has the same default. */
export const DEFAULT_BILLING_CYCLE_DAY = 5;

type MonthRange = { start: Date; end: Date };

/** `range` is `monthRange(monthKey)`. Always read with SETTLEMENT_PLAN_ORDER; the first row per vendor is the plan. */
export function settlementMonthPlanWhere(range: MonthRange) {
  return {
    status: { in: SETTLEMENT_PLAN_STATUSES },
    startedAt: { lt: range.end },
    OR: [{ endedAt: null }, { endedAt: { gte: range.end } }],
  } satisfies Prisma.VendorSubscriptionWhereInput;
}

export const SETTLEMENT_PLAN_ORDER = [{ startedAt: "desc" }, { createdAt: "desc" }] satisfies Prisma.VendorSubscriptionOrderByWithRelationInput[];

export function settlementMonthPlan(db: Pick<Prisma.TransactionClient, "vendorSubscription">, vendorId: string, range: MonthRange) {
  return db.vendorSubscription.findFirst({
    where: { vendorId, ...settlementMonthPlanWhere(range) },
    include: { plan: true },
    orderBy: SETTLEMENT_PLAN_ORDER,
  });
}

/**
 * Whether the platform collected the month's buyer payments and pays them
 * out. Buyer checkout always collects through the platform, so a month
 * without a plan is platform-collected.
 */
export function platformCollects(plan: { paymentMode: string } | null) {
  return plan === null || plan.paymentMode === "platform";
}

/** A22-06: who pays the students' course shares accrued in the month: whoever collected the money. */
export function courseSharePayerOf(plan: { paymentMode: string } | null) {
  return platformCollects(plan) ? "platform" as const : "merchant" as const;
}

/**
 * `settlementMonthPlan(...)?.paymentMode` as SQL, for reads over many
 * settlements: null when no plan covered the month. `monthKey` is a `YYYY-MM`
 * text expression.
 */
export function settlementMonthPlanModeSql(vendorId: Prisma.Sql, monthKey: Prisma.Sql) {
  const end = Prisma.sql`(to_date(${monthKey} || '-01', 'YYYY-MM-DD') + interval '1 month')`;
  return Prisma.sql`(
    SELECT sub."paymentMode" FROM "VendorSubscription" sub
    WHERE sub."vendorId" = ${vendorId} AND sub."status" IN (${Prisma.join(SETTLEMENT_PLAN_STATUSES)})
      AND sub."startedAt" < ${end} AND (sub."endedAt" IS NULL OR sub."endedAt" >= ${end})
    ORDER BY sub."startedAt" DESC, sub."createdAt" DESC LIMIT 1
  )`;
}

/** `platformCollects(settlementMonthPlan(...))` as SQL. */
export function platformCollectsSql(vendorId: Prisma.Sql, monthKey: Prisma.Sql) {
  return Prisma.sql`COALESCE(${settlementMonthPlanModeSql(vendorId, monthKey)} = 'platform', true)`;
}

/** No plan covered the month and there is no money to settle either. */
export class MissingSubscriptionError extends Error {
  readonly code = "missing_subscription" as const;

  constructor() {
    super("找不到有效訂閱方案，無法產生月結。");
    this.name = "MissingSubscriptionError";
  }
}
