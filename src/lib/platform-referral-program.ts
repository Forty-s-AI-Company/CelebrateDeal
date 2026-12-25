/**
 * Platform referral program policy: the one place that holds the levels, the
 * rates, the discounts and their limits (A21-10, owner decision 2026-12).
 * Pure module: nothing here reads the database or comes from the client.
 *
 * - A self-serve referrer's level follows how many of their referred
 *   merchants are paying customers at the start of a month
 *   (src/lib/platform-referral-tier.ts) and may go up or down every month.
 * - The level decides the commission rate of every payment in that month and
 *   the discount a friend gets on their first plan payment.
 * - A platform finance administrator may agree other rates with one referrer
 *   (src/lib/platform-referral-terms.ts), within the limits below. The same
 *   limits are CHECK constraints (migration 20261226100000).
 * - Codes an administrator created keep their own stored rate and never give
 *   a discount.
 */
export const PLATFORM_REFERRAL_TIERS = [
  { id: "novice", label: "新手", minPayingVendors: 0, discountBps: 500, commissionRateBps: 2_000 },
  { id: "advanced", label: "進階", minPayingVendors: 10, discountBps: 800, commissionRateBps: 2_200 },
  { id: "expert", label: "高手", minPayingVendors: 30, discountBps: 1_000, commissionRateBps: 2_500 },
  { id: "master", label: "大師", minPayingVendors: 100, discountBps: 1_000, commissionRateBps: 3_000 },
] as const;

export type PlatformReferralTier = (typeof PLATFORM_REFERRAL_TIERS)[number];
export type PlatformReferralTierId = PlatformReferralTier["id"];

/** A merchant counts once its first payment is more than this many days old. */
export const PLATFORM_REFERRAL_COUNT_AFTER_DAYS = 7;
/** A merchant with an invoice more than this many days past its due date does not count. */
export const PLATFORM_REFERRAL_OVERDUE_LIMIT_DAYS = 30;

/** Limits of individually agreed rates, in basis points. */
export const PLATFORM_REFERRAL_MAX_DISCOUNT_BPS = 1_500;
export const PLATFORM_REFERRAL_MAX_COMMISSION_RATE_BPS = 3_500;
/** 0% would leave the first payment without a commission record, and the referral could never earn again. */
export const PLATFORM_REFERRAL_MIN_NEGOTIATED_COMMISSION_RATE_BPS = 100;

export function platformReferralTierForCount(payingVendorCount: number): PlatformReferralTier {
  let current: PlatformReferralTier = PLATFORM_REFERRAL_TIERS[0];
  for (const tier of PLATFORM_REFERRAL_TIERS) {
    if (payingVendorCount >= tier.minPayingVendors) current = tier;
  }
  return current;
}

export function platformReferralTierById(id: string): PlatformReferralTier {
  const tier = PLATFORM_REFERRAL_TIERS.find((candidate) => candidate.id === id);
  if (!tier) throw new Error(`Unknown platform referral tier: ${id}`);
  return tier;
}

/** The level after this one, or null at the top. */
export function nextPlatformReferralTier(id: PlatformReferralTierId): PlatformReferralTier | null {
  const index = PLATFORM_REFERRAL_TIERS.findIndex((tier) => tier.id === id);
  return PLATFORM_REFERRAL_TIERS[index + 1] ?? null;
}

/**
 * Rate stored on a newly created self-serve code: the first level's. It is
 * only a record of the starting rate; commissions of a self-serve code use
 * the month's level (resolvePlatformReferralRateBps).
 */
export function selfServeReferralCommissionRateBps(): number {
  return PLATFORM_REFERRAL_TIERS[0].commissionRateBps;
}

/**
 * The rate (basis points) one platform referral commission is computed with;
 * every commission stores it as `commissionRateBpsSnapshot`.
 *
 * - self_serve: the referrer's rate for the month the payment was made in,
 *   for a first payment, a monthly fee and a later plan purchase alike.
 * - admin_code: the code's own rate, as captured when the merchant chose its
 *   plan and copied to its first-payment commission.
 */
export function resolvePlatformReferralRateBps(
  input:
    | { kind: "self_serve"; monthlyCommissionRateBps: number }
    | { kind: "admin_code"; codeRateBpsSnapshot: number },
): number {
  return input.kind === "self_serve" ? input.monthlyCommissionRateBps : input.codeRateBpsSnapshot;
}

/** Prices are collected in whole New Taiwan dollars. */
const CENTS_PER_DOLLAR = 100;

/** What the friend pays for the first month: the discounted price rounded up to a whole dollar, never above the list price. */
export function referralDiscountedPriceCents(listPriceCents: number, discountBps: number): number {
  if (!Number.isSafeInteger(listPriceCents) || listPriceCents <= 0) throw new Error("方案月費必須是正整數。");
  if (!Number.isSafeInteger(discountBps) || discountBps < 0 || discountBps > PLATFORM_REFERRAL_MAX_DISCOUNT_BPS) {
    throw new Error("推薦折扣超出上限。");
  }
  if (discountBps === 0) return listPriceCents;
  const dollars = Math.ceil((listPriceCents * (10_000 - discountBps)) / (10_000 * CENTS_PER_DOLLAR));
  return Math.min(listPriceCents, dollars * CENTS_PER_DOLLAR);
}

/** "20%" / "12.5%" for display; the stored value stays in basis points. */
export function formatReferralCommissionRate(rateBps: number) {
  const percent = rateBps / 100;
  return `${Number.isInteger(percent) ? percent.toFixed(0) : percent.toFixed(2).replace(/0+$/u, "")}%`;
}

/** 500 -> "95 折", 1000 -> "9 折": what is paid, the way prices are quoted in Taiwan. "沒有折扣" for 0. */
export function formatReferralDiscount(discountBps: number) {
  if (discountBps <= 0) return "沒有折扣";
  const paidPercent = (10_000 - discountBps) / 100;
  return `${paidPercent % 10 === 0 ? paidPercent / 10 : paidPercent} 折`;
}
