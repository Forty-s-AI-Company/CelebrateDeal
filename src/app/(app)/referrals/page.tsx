import { PlatformReferralProgramView } from "@/components/platform-referral-program-view";
import { getCanonicalAppUrl } from "@/lib/app-url";
import { requireVendorContext } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { PLATFORM_REFERRAL_PATH } from "@/lib/platform-referral-access";
import { loadPlatformReferralDashboard } from "@/lib/platform-referral-self-serve";

export const metadata = { title: "推薦朋友 | CelebrateDeal" };

type ReferralsSearchParams = { status?: string | string[] };

/**
 * Platform referral page inside the back office. Every back-office role may
 * open it: the code and the results belong to the signed-in user, not to the
 * current vendor, and every read is bound to the session's user id.
 */
export default async function PlatformReferralsPage({ searchParams }: { searchParams?: Promise<ReferralsSearchParams> }) {
  const { auth } = await requireVendorContext(PLATFORM_REFERRAL_PATH);
  const query = await (searchParams ?? Promise.resolve<ReferralsSearchParams>({}));
  const dashboard = await loadPlatformReferralDashboard(getDb(), auth.user.id);
  const status = typeof query.status === "string" ? query.status : undefined;
  return <PlatformReferralProgramView dashboard={dashboard} appUrl={getCanonicalAppUrl()} status={status} />;
}
