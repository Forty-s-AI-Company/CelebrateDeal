import { requireVendorContext } from "@/lib/auth";
import { getSalesProjectScope } from "@/lib/sales-project-scope";
import { loadDashboardDetails } from "@/app/(app)/dashboard/dashboard-details";
import { parseDashboardDetailsDiagnosticDelay } from "@/app/(app)/dashboard/dashboard-details-diagnostic";

const headers = { "Cache-Control": "private, no-store" };

/** Read-only tenant-scoped details no longer hold the Dashboard HTML stream open. */
export async function GET(request: Request) {
  // `/api/*` is outside the proxy matcher, so the return path is explicit
  // (A9-b MFA enrolment gate) instead of read from a client-supplied header.
  const { auth, vendor } = await requireVendorContext("/dashboard");
  if (auth.member?.role === "support") {
    return Response.json({ error: "UNAVAILABLE" }, { status: 403, headers });
  }
  const memberRole = auth.member?.role ?? null;
  const diagnosticDelayMs = parseDashboardDetailsDiagnosticDelay(
    new URL(request.url).searchParams.get("e2eDashboardDetailsDelayMs") ?? undefined,
  );
  // Only decides which ranking rows may link to project-scoped pages; no figure is filtered by it.
  const scope = await getSalesProjectScope(auth.user.id, vendor.id);
  const result = await loadDashboardDetails({
    vendorId: vendor.id,
    memberRole,
    scopeProjectId: scope.projectId,
    diagnosticDelayMs,
  });
  return Response.json(result, { headers });
}
