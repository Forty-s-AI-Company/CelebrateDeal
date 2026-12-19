/**
 * Platform referral program policy: the one place that decides what a
 * self-serve referral code earns. Nothing here comes from the client; the
 * server copies the result into the code row when it is created, and the
 * attribution snapshot copies it from there (src/lib/platform-referral.ts).
 *
 * Step 1 (2026-12, owner decision): one flat rate for every self-serve code.
 * Later steps add referrer tiers (by the referrer's current paying referrals),
 * a new-customer discount and renewal commissions; they replace the body of
 * `selfServeReferralCommissionRateBps` instead of adding rates elsewhere.
 * Codes an administrator created keep their own stored rate.
 */
export const PLATFORM_REFERRAL_DEFAULT_COMMISSION_RATE_BPS = 2000;

/** Rate (basis points, 2000 = 20%) stored on a newly created self-serve code. */
export function selfServeReferralCommissionRateBps(): number {
  return PLATFORM_REFERRAL_DEFAULT_COMMISSION_RATE_BPS;
}

/** "20%" / "12.5%" for display; the stored value stays in basis points. */
export function formatReferralCommissionRate(rateBps: number) {
  const percent = rateBps / 100;
  return `${Number.isInteger(percent) ? percent.toFixed(0) : percent.toFixed(2).replace(/0+$/u, "")}%`;
}
