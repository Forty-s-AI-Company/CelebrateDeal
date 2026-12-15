/**
 * Vendor membership roles and the boundary between the merchant back office
 * and the partner portal. Pure module: safe for server guards, libraries and
 * client components alike.
 *
 * Only the `partner` role is kept out of the merchant back office. A partner
 * membership never becomes the current vendor context, so every merchant
 * guard, page, Server Action and API route that relies on the session's
 * vendor or member denies it by default. Partners use only the partner
 * portal, which authorizes by user and AffiliatePortalAccess.
 *
 * Every other role, including legacy or unknown ones, keeps the existing
 * behaviour: it becomes the vendor context and each role-specific guard
 * (manager, support, finance, owner) decides on its own. Roles stored in
 * production have not been inventoried, so they are not locked out here.
 */
import { VENDOR_SUSPENDED_PATH } from "@/lib/vendor-suspension-state";

export const VENDOR_PARTNER_ROLE = "partner" as const;
export const PARTNER_PORTAL_PATH = "/affiliate-portal";

/** Any membership role except `partner` may become the vendor context. */
export function isVendorBackofficeRole(role: string | null | undefined): role is string {
  return typeof role === "string" && !isVendorPartnerRole(role);
}

export function isVendorPartnerRole(role: string | null | undefined) {
  return role === VENDOR_PARTNER_ROLE;
}

/**
 * Roles that may see the vendor's money figures beyond revenue (commissions,
 * billing, settlements). requireVendorFinance and the dashboard commission tile
 * both read this list, so the two can never disagree.
 */
export const VENDOR_FINANCE_ROLES = ["owner", "admin", "accountant"] as const;

export function isVendorFinanceRole(role: string | null | undefined) {
  return typeof role === "string" && (VENDOR_FINANCE_ROLES as readonly string[]).includes(role);
}

/**
 * Where an account manages its own sign-in security (MFA setup, recovery
 * codes, password-reset smoke test). Platform administrators and partner-only
 * accounts have no merchant `/settings/security` (partners never open the back
 * office), so they use the standalone `/mfa/setup` page, which shows the QR
 * code and one-time recovery codes too. So does a merchant owner/accountant
 * held for enrolment (A9-b): the back office, `/settings/security` included,
 * is closed to them until a factor exists.
 */
export function accountSecurityPath(auth: { isPlatformAdmin: boolean; partnerPortalOnly?: boolean; mfaEnrollmentRequired?: boolean }) {
  return auth.isPlatformAdmin || auth.partnerPortalOnly || auth.mfaEnrollmentRequired ? "/mfa/setup" : "/settings/security";
}

/** Where a signed-in account lands by default: platform back office, merchant back office or partner portal. */
export function signedInHomePath(auth: { isPlatformAdmin: boolean; partnerPortalOnly?: boolean; suspendedVendor?: unknown }) {
  if (auth.isPlatformAdmin) return "/admin/billing/dashboard";
  // F-036: a member of a suspended vendor only ever sees the suspended page.
  if (auth.suspendedVendor) return VENDOR_SUSPENDED_PATH;
  return auth.partnerPortalOnly ? PARTNER_PORTAL_PATH : "/dashboard";
}

/** Display labels for vendor membership roles (invitation form, e-mail, accept page, member list). */
export const VENDOR_MEMBER_ROLE_LABELS: Readonly<Record<string, string>> = {
  owner: "Owner",
  admin: "Admin",
  accountant: "Accountant（財務）",
  support: "Support（客服）",
  partner: "夥伴",
};

export function vendorMemberRoleLabel(role: string) {
  return VENDOR_MEMBER_ROLE_LABELS[role] ?? role;
}
