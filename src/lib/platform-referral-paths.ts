/** Inside the merchant back office (any back-office role). */
export const PLATFORM_REFERRAL_PATH = "/referrals";
/** For signed-in users without a back-office vendor (partners, or no membership). */
export const PLATFORM_REFERRAL_STANDALONE_PATH = "/affiliate-portal/referrals";

/** Where this user's referral page lives: in the back-office shell when they have a vendor context. */
export function platformReferralPagePath(auth: { vendor: unknown; member: unknown }) {
  return auth.vendor && auth.member ? PLATFORM_REFERRAL_PATH : PLATFORM_REFERRAL_STANDALONE_PATH;
}
