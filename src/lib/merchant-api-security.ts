import { NextResponse } from "next/server";
import { requireSameOriginRequest } from "@/lib/api-security";
import { getCurrentAuth } from "@/lib/auth";
import { betaAgreementPending } from "@/lib/beta-agreement";
import { verifyCsrfToken } from "@/lib/csrf";
import { mfaEnrollmentRequiredApiResponse } from "@/lib/mfa-enrollment-enforcement";
import { vendorSuspendedApiResponse } from "@/lib/vendor-suspension";

export const MERCHANT_API_CSRF_HEADER = "x-csrf-token";

export type MerchantApiActor = {
  vendorId: string;
  memberId: string;
};

type MerchantApiAuthorization =
  | { actor: MerchantApiActor; response?: never }
  | { actor?: never; response: NextResponse };

/**
 * Verifies browser request provenance before consulting the session, then
 * derives the tenant exclusively from the active owner/admin membership.
 */
export async function requireMerchantApiActor(request: Request): Promise<MerchantApiAuthorization> {
  const boundary = requireSameOriginRequest(request, { requireClientHeader: true });
  if (boundary) return { response: boundary };

  const auth = await getCurrentAuth();
  if (!auth) {
    return { response: NextResponse.json({ error: { code: "UNAUTHORIZED" } }, { status: 401 }) };
  }
  // F-036: getCurrentAuth already withholds the vendor; say why instead of a bare FORBIDDEN.
  if (auth.suspendedVendor) return { response: vendorSuspendedApiResponse() };
  // A9-b: getCurrentAuth also withholds the vendor until an enforced owner/accountant enrols.
  if (auth.mfaEnrollmentRequired) return { response: mfaEnrollmentRequiredApiResponse() };

  if (
    !auth.vendor
    || !auth.member
    || auth.member.status !== "active"
    || !["owner", "admin"].includes(auth.member.role)
  ) {
    return { response: NextResponse.json({ error: { code: "FORBIDDEN" } }, { status: 403 }) };
  }
  // O-11: merchant APIs wait for the 封測合作協議 like the back-office pages.
  if (await betaAgreementPending(auth, auth.vendor.id)) {
    return { response: NextResponse.json({ error: { code: "BETA_AGREEMENT_REQUIRED" } }, { status: 403 }) };
  }

  const csrfValid = await verifyCsrfToken(request.headers.get(MERCHANT_API_CSRF_HEADER));
  if (!csrfValid) {
    return { response: NextResponse.json({ error: { code: "FORBIDDEN" } }, { status: 403 }) };
  }

  return {
    actor: {
      vendorId: auth.vendor.id,
      memberId: auth.member.id,
    },
  };
}
