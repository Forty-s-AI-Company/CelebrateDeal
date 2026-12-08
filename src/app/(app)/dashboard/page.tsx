import { Suspense } from "react";
import { redirect } from "next/navigation";
import { PageHeader } from "@/components/ui";
import { requireVendorContext } from "@/lib/auth";
import { applyE2eLoadingDelay } from "@/lib/e2e-loading-diagnostic";
import { isCardBindingRequired } from "@/lib/feature-gates";
import { trackingConfiguredFor } from "@/lib/merchant-onboarding-data";
import DashboardDetailsClient from "./dashboard-details-client";
import { parseDashboardDetailsDiagnosticDelay } from "./dashboard-details-diagnostic";
import DashboardKpis from "./dashboard-kpis";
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
        description="直播導購營運總覽：觀看、名單、商品點擊、聯盟來源與用量配額。"
        action={isManager ? (
          // Plain 建立直播 until the 上線任務 list streams in; unfinished onboarding turns it into 「繼續：下一步」.
          <Suspense fallback={<CreateLiveButton />}>
            <DashboardPrimaryAction {...onboarding} />
          </Suspense>
        ) : undefined}
      />

      {/* Unfinished onboarding sits on the first screen, above the key figures. */}
      <Suspense fallback={null}>
        <DashboardOnboardingCard when="incomplete" {...onboarding} />
      </Suspense>

      <section data-dashboard-region="kpis" aria-label="營運總覽關鍵指標區域">
        <Suspense fallback={<DashboardKpisLoading />}>
          <DashboardKpis vendorId={vendor.id} diagnosticFailureScope={diagnosticFailureScope} />
        </Suspense>
      </section>

      <section data-dashboard-region="details" aria-label="營運總覽明細區域">
        <DashboardDetailsClient diagnosticDelayMs={diagnosticDelayMs} />
      </section>

      {/* Once everything is done the card moves out of the way, below the details. */}
      <Suspense fallback={null}>
        <DashboardOnboardingCard when="complete" {...onboarding} />
      </Suspense>
    </>
  );
}
