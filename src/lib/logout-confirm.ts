/**
 * Where a sign-out submitted with an expired CSRF token goes: a page that
 * issues a fresh token and asks once more. The session stays valid until the
 * visitor confirms there (follow-up review MINOR-1).
 */
export const LOGOUT_CONFIRM_PATH = "/logout";

/** The learner portal's own confirmation page, inside the vendor's portal. */
export function studentPortalLogoutConfirmPath(vendorSlug: string) {
  return `/portal/${encodeURIComponent(vendorSlug)}/logout`;
}
