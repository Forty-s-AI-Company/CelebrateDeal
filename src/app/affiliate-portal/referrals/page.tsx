import Link from "next/link";
import { redirect } from "next/navigation";
import { PlatformReferralProgramView } from "@/components/platform-referral-program-view";
import { getCanonicalAppUrl } from "@/lib/app-url";
import { getDb } from "@/lib/db";
import {
  PLATFORM_REFERRAL_PATH,
  PLATFORM_REFERRAL_STANDALONE_PATH,
  requirePlatformReferralUser,
} from "@/lib/platform-referral-access";
import { loadPlatformReferralDashboard } from "@/lib/platform-referral-self-serve";
import { PARTNER_PORTAL_PATH } from "@/lib/vendor-roles";

export const metadata = { title: "推薦朋友 | CelebrateDeal" };

type ReferralsSearchParams = { status?: string | string[] };

/**
 * The same referral page for signed-in users without a merchant back office
 * (partners of a merchant, or accounts without a membership). A user who has
 * a back-office vendor uses /referrals inside the shell instead.
 */
export default async function StandalonePlatformReferralsPage({ searchParams }: { searchParams?: Promise<ReferralsSearchParams> }) {
  const auth = await requirePlatformReferralUser(PLATFORM_REFERRAL_STANDALONE_PATH);
  if (auth.vendor && auth.member) redirect(PLATFORM_REFERRAL_PATH);
  const query = await (searchParams ?? Promise.resolve<ReferralsSearchParams>({}));
  const dashboard = await loadPlatformReferralDashboard(getDb(), auth.user.id);
  const status = typeof query.status === "string" ? query.status : undefined;
  return (
    <main className="min-h-screen bg-background px-4 py-6 sm:px-6">
      <div className="mx-auto mb-4 max-w-5xl">
        <Link href={PARTNER_PORTAL_PATH} className="inline-flex min-h-11 items-center text-sm font-semibold text-primary hover:underline">← 回到夥伴入口</Link>
      </div>
      <PlatformReferralProgramView dashboard={dashboard} appUrl={getCanonicalAppUrl()} status={status} />
    </main>
  );
}
