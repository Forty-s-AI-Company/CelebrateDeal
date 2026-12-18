import { redirect } from "next/navigation";
import { requireAuth } from "@/lib/auth";
import { PLATFORM_REFERRAL_PATH } from "@/lib/platform-referral-paths";
import { VENDOR_SUSPENDED_PATH } from "@/lib/vendor-suspension-state";

export { PLATFORM_REFERRAL_PATH, PLATFORM_REFERRAL_STANDALONE_PATH, platformReferralPagePath } from "@/lib/platform-referral-paths";

/**
 * Any signed-in user may hold a platform referral code: it belongs to the
 * user, not to a vendor, so no vendor role or feature is required. The
 * account-level gates still apply: requireAuth signs out held accounts and
 * asks for the MFA code when a factor exists; a member of a suspended vendor
 * only sees the suspended page; a member who must enrol MFA first goes
 * through the back-office page, whose guard sends them to enrolment.
 */
export async function requirePlatformReferralUser(nextPath: string) {
  const auth = await requireAuth({ nextPath });
  if (auth.suspendedVendor) redirect(VENDOR_SUSPENDED_PATH);
  if (auth.mfaEnrollmentRequired) redirect(PLATFORM_REFERRAL_PATH);
  return auth;
}
