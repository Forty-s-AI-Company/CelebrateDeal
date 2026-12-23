/**
 * Platform referral program policy: the one place that decides what a
 * self-serve referral code earns. Nothing here comes from the client; the
 * server copies the result into the code row when it is created, and the
 * attribution snapshot copies it from there (src/lib/platform-referral.ts).
 *
 * Step 1 (2026-12, owner decision): one flat rate for every self-serve code.
 * Step 2 (2026-12): renewal commissions on every monthly fee, at the rate
 * `resolvePlatformReferralRateBps` returns. Later steps add referrer tiers
 * (by the referrer's current paying referrals) and a new-customer discount;
 * they replace the bodies of these functions instead of adding rates
 * elsewhere.
 * Codes an administrator created keep their own stored rate.
 */
export const PLATFORM_REFERRAL_DEFAULT_COMMISSION_RATE_BPS = 2000;

/** Rate (basis points, 2000 = 20%) stored on a newly created self-serve code. */
export function selfServeReferralCommissionRateBps(): number {
  return PLATFORM_REFERRAL_DEFAULT_COMMISSION_RATE_BPS;
}

/**
 * The rate (basis points) one platform referral commission is computed with;
 * every commission stores it as `commissionRateBpsSnapshot`.
 *
 * - first_payment: the rate the attribution captured when the vendor chose
 *   its plan (copied from the referral code).
 * - renewal (2026-12, step 2): the rate of the vendor's first-payment
 *   commission, so a referrer keeps the rate they were promised for every
 *   monthly fee the vendor pays.
 *
 * Referrer tiers replace the body of this function; callers stay unchanged.
 * The inputs are server records only.
 */
export function resolvePlatformReferralRateBps(
  input:
    | { kind: "first_payment"; attributionRateBpsSnapshot: number }
    | { kind: "renewal"; firstPaymentRateBpsSnapshot: number },
): number {
  return input.kind === "first_payment" ? input.attributionRateBpsSnapshot : input.firstPaymentRateBpsSnapshot;
}

/** "20%" / "12.5%" for display; the stored value stays in basis points. */
export function formatReferralCommissionRate(rateBps: number) {
  const percent = rateBps / 100;
  return `${Number.isInteger(percent) ? percent.toFixed(0) : percent.toFixed(2).replace(/0+$/u, "")}%`;
}
