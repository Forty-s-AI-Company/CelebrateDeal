/**
 * O-22 / A21-05: the closed-beta plan. A platform administrator applies it to
 * one vendor at a time (`src/lib/beta-plan-admin.ts`); it is never sold.
 *
 * Constants only: `prisma/seed.ts` imports this file too, so it must not
 * import anything that needs Next.js, a session or a database.
 */

/** What Growth includes each month. The beta plan always includes the same (O-22). */
export const GROWTH_PLAN_QUOTA = {
  includedStreamMinutes: 60_000,
  includedStorageMinutes: 3_000,
  includedCredits: 20_000,
  includedEvents: 80,
  includedAffiliates: 30,
  includedEmails: 30_000,
} as const;

export const BETA_PLAN_CODE = "beta-growth";

/**
 * The `BillingPlan` row. `isActive: false` keeps it off the merchant plan page
 * and out of the plan checkout; every price and rate is 0, so a month on this
 * plan settles without fees and never counts as a purchase for the platform
 * referral (`NOT_PURCHASED_SUBSCRIPTION_WHERE` in platform-referral.ts).
 */
export const BETA_PLAN = {
  name: "封測方案（Growth 額度）",
  code: BETA_PLAN_CODE,
  isActive: false,
  ...GROWTH_PLAN_QUOTA,
  monthlyPriceCents: 0,
  overageCreditCostCents: 0,
  overflowWatchHourPriceCents: 0,
  overflowEventUnitPriceCents: 0,
  overflowAffiliateUnitPriceCents: 0,
  overflowStorageMinutePriceCents: 0,
  paymentServiceFeeCents: 0,
  transactionFeeRateBps: 0,
  affiliateManagementFeeCents: 0,
  description: "封測期間免費，額度與 Growth 相同；由平台管理員套用，不對外販售。",
} as const;

/** The platform's reason for ending a beta plan; kept in the audit log only. */
export const BETA_PLAN_END_REASON_MAX_LENGTH = 500;
