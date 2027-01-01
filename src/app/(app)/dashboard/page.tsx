import { Suspense } from "react";
import { redirect } from "next/navigation";
import { PageHeader } from "@/components/ui";
import { requireVendorContext } from "@/lib/auth";
import { applyE2eLoadingDelay } from "@/lib/e2e-loading-diagnostic";
import { isCardBindingRequired, isFeatureEnabled } from "@/lib/feature-gates";
import { trackingConfiguredFor } from "@/lib/merchant-onboarding-data";
import { isVendorFinanceRole } from "@/lib/vendor-roles";
import DashboardCommissionVoidNotice from "./dashboard-commission-void-notice";
import { DashboardCourseEarnings } from "./dashboard-course-earnings";
import DashboardDetailsClient from "./dashboard-details-client";
import { parseDashboardDetailsDiagnosticDelay } from "./dashboard-details-diagnostic";
import DashboardKpis, { DashboardSecondaryMetrics } from "./dashboard-kpis";
import DashboardKpisLoading from "./dashboard-kpis-loading";
import { CreateLiveButton, DashboardOnboardingCard, DashboardPrimaryAction } from "./dashboard-onboarding";

function parseDashboardDiagnosticFailureScope(value: string | undefined) {
  if (process.env.NODE_ENV === "production" && process.env.E2E_TEST_MODE !== "true") return null;
  return value === "analytics" ? value : null;
}

export default async function DashboardPage({ searchParams }: {
  searchParams?: Promise<{
    e2eDashboardDetailsDelayMs?: string | string[];
    e2eDashboardFailScope?: string | string[];
  }>;
}) {
  await applyE2eLoadingDelay();
  const { auth, vendor } = await requireVendorContext();
  if (auth.member?.role === "support") {
    redirect("/support-cases");
  }

  const memberRole = auth.member?.role ?? null;
  const query = await searchParams;
  const diagnosticDelayMs = parseDashboardDetailsDiagnosticDelay(
    Array.isArray(query?.e2eDashboardDetailsDelayMs) ? query.e2eDashboardDetailsDelayMs[0] : query?.e2eDashboardDetailsDelayMs,
  );
  const diagnosticFailureScope = parseDashboardDiagnosticFailureScope(
    Array.isArray(query?.e2eDashboardFailScope) ? query.e2eDashboardFailScope[0] : query?.e2eDashboardFailScope,
  );
  const isManager = memberRole === "owner" || memberRole === "admin" || memberRole === "manager";
  // 佣金磚與 /affiliates/commissions（requireVendorFinance）用同一份財務角色清單；其他角色不查也不顯示（審查 m-4）。
  const showCommission = auth.member?.status === "active" && isVendorFinanceRole(memberRole);
  // Same inputs as the app layout's sidebar panel, so both share one cached load per request.
  const onboarding = {
    vendorId: vendor.id,
    userId: auth.user.id,
    memberRole,
    supportEmailConfigured: Boolean(vendor.supportEmail?.trim()),
    trackingConfigured: trackingConfiguredFor(vendor.tracking),
    cardBindingRequired: isCardBindingRequired(vendor),
    onboardingCompletionRecorded: vendor.onboardingCompletedAt instanceof Date,
  };
  return (
    <>
      <PageHeader
        title="營運總覽"
        description="近 7 天重點數字與各場直播成效。"
        action={isManager ? (
          // Plain 建立直播 until the 上線任務 list streams in; unfinished onboarding turns it into 「繼續：下一步」.
          // Either way the header has exactly one solid (primary) button.
          <Suspense fallback={<CreateLiveButton />}>
            <DashboardPrimaryAction {...onboarding} />
          </Suspense>
        ) : undefined}
      />

      {showCommission ? (
        <Suspense fallback={null}>
          <DashboardCommissionVoidNotice vendorId={vendor.id} />
        </Suspense>
      ) : null}

      {/* A22-07: the member's own course shares; nothing at all for members who have none. */}
      {auth.member && isFeatureEnabled(vendor, "courses") ? (
        <Suspense fallback={null}>
          <DashboardCourseEarnings vendorId={vendor.id} vendorMemberId={auth.member.id} role={auth.member.role} />
        </Suspense>
      ) : null}

      <div className="flex flex-col">
        {/* Unfinished onboarding sits above the key figures on desktop; on phones the card orders itself
            below them so the five figures stay on the first screen. */}
        <Suspense fallback={null}>
          <DashboardOnboardingCard when="incomplete" {...onboarding} />
        </Suspense>

        <section data-dashboard-region="kpis" aria-label="營運總覽關鍵指標區域">
          <Suspense fallback={<DashboardKpisLoading tiles={showCommission ? 5 : 4} />}>
            <DashboardKpis vendorId={vendor.id} diagnosticFailureScope={diagnosticFailureScope} showCommission={showCommission} />
          </Suspense>
        </section>
      </div>

      {/* Charts, ranking, upcoming lives, affiliate sources and usage load after the shell (client fetch). */}
      <section data-dashboard-region="details" aria-label="營運總覽明細區域" className="mt-6">
        <DashboardDetailsClient diagnosticDelayMs={diagnosticDelayMs} />
      </section>

      {/* Secondary figures reuse the KPI read (React cache), so this adds no database reads. */}
      <Suspense fallback={null}>
        <DashboardSecondaryMetrics vendorId={vendor.id} diagnosticFailureScope={diagnosticFailureScope} showCommission={showCommission} />
      </Suspense>

      {/* Once everything is done the card moves out of the way, below the details. */}
      <Suspense fallback={null}>
        <DashboardOnboardingCard when="complete" {...onboarding} />
      </Suspense>
    </>
  );
}
