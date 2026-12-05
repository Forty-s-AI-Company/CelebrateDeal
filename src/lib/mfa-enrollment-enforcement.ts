import { NextResponse } from "next/server";
import { safeInternalPath } from "@/lib/safe-internal-path";

/**
 * A9-b (SEC-02, decision 9): merchant `owner` and `accountant` members must
 * enrol a sign-in factor before they reach the back office.
 *
 * Switch: the deployment setting `MFA_ENROLLMENT_ENFORCED`. Unset, blank or
 * `false` keeps enrolment voluntary (the behaviour before A9-b); only `true`
 * enforces it. Any other value fails preflight and is treated as off at run
 * time, so a typo never locks every merchant out of the back office.
 *
 * Where: `getCurrentAuth` withholds the vendor context of such a member (the
 * same single checkpoint F-036 uses for a suspended vendor), so every page,
 * Server Action and API route that reads `vendor`/`member` denies by default.
 * `requireVendorContext` and `requireVendorOwner` turn that into a redirect
 * to the setup page; `requireMerchantApiActor` answers 403
 * `MFA_ENROLLMENT_REQUIRED`. Enrolment itself (`/mfa/setup` and its POST
 * routes) only needs `requireAuth`, so the gate never loops.
 *
 * Who: decided on the membership that would become the vendor context. The
 * same account is held while its session points at a vendor where it is
 * owner/accountant and is not held at a vendor where it is admin, support or
 * another role. A platform administrator who is also an owner/accountant is
 * held the same way at that vendor (review MINOR-1: the widest account is no
 * exception); `/admin` keeps its own rule (`requireFinanceAdmin`). Partners
 * never become a vendor context.
 *
 * First come, first enrolled is closed by A9-b ② (SEC-01,
 * src/lib/mfa-enrollment-email.ts): an account without a factor must type a
 * one-time code e-mailed to its login address before it may enrol one, so
 * whoever holds only the password cannot register their own authenticator.
 * Preflight therefore passes with the flag on.
 */
export const MFA_ENROLLMENT_ENFORCED_ENV = "MFA_ENROLLMENT_ENFORCED";
export const MFA_ENROLLMENT_ENFORCED_ROLES = ["owner", "accountant"] as const;
export const MFA_ENROLLMENT_REQUIRED_REASON = "enrollment_required";
export const MFA_ENROLLMENT_SETUP_PATH = "/mfa/setup";
export const MFA_ENROLLMENT_API_ERROR_CODE = "MFA_ENROLLMENT_REQUIRED";
/**
 * Set by `src/proxy.ts` on every request its matcher covers (documents, Server
 * Actions, RSC), always replacing a client value, so a guard can send the
 * member back to the page they asked for. `/api/*` is outside the matcher: a
 * value there is client-supplied, so API routes pass an explicit return path.
 */
export const REQUEST_PATH_HEADER = "x-celebratedeal-request-path";
/** Longer paths are not forwarded (431 Request Header Fields Too Large). */
export const REQUEST_PATH_HEADER_MAX_LENGTH = 2048;

export function parseMfaEnrollmentEnforced(value: string | undefined | null): { valid: boolean; enforced: boolean } {
  const normalized = value?.trim().toLowerCase() ?? "";
  if (normalized === "true") return { valid: true, enforced: true };
  if (normalized === "" || normalized === "false") return { valid: true, enforced: false };
  return { valid: false, enforced: false };
}

export function mfaEnrollmentEnforced(env: NodeJS.ProcessEnv = process.env) {
  return parseMfaEnrollmentEnforced(env[MFA_ENROLLMENT_ENFORCED_ENV]).enforced;
}

export function isMfaEnrollmentEnforcedRole(role: string | null | undefined) {
  return MFA_ENROLLMENT_ENFORCED_ROLES.includes(role as (typeof MFA_ENROLLMENT_ENFORCED_ROLES)[number]);
}

/** True when this account must enrol before the membership `role` becomes its vendor context. */
export function mfaEnrollmentRequiredFor(
  actor: { hasFactor: boolean; role: string | null | undefined },
  env: NodeJS.ProcessEnv = process.env,
) {
  if (actor.hasFactor) return false;
  return isMfaEnrollmentEnforcedRole(actor.role) && mfaEnrollmentEnforced(env);
}

/** A return target after enrolment: a safe internal path that is not the MFA flow or an API route. */
export function mfaEnrollmentReturnPath(value: unknown): string | undefined {
  const path = safeInternalPath(value);
  if (!path) return undefined;
  const pathname = path.split(/[?#]/u, 1)[0]!;
  if (pathname === "/mfa" || pathname.startsWith("/mfa/") || pathname === "/api" || pathname.startsWith("/api/")) return undefined;
  return path;
}

export function mfaEnrollmentGatePath(nextPath?: string) {
  const url = new URL(MFA_ENROLLMENT_SETUP_PATH, "https://mfa-enrollment.invalid");
  url.searchParams.set("reason", MFA_ENROLLMENT_REQUIRED_REASON);
  const next = mfaEnrollmentReturnPath(nextPath);
  if (next) url.searchParams.set("next", next);
  return `${url.pathname}${url.search}`;
}

/** The value `src/proxy.ts` forwards in REQUEST_PATH_HEADER, or null when it is too long to forward. */
export function requestPathHeaderValue(url: { pathname: string; search: string }) {
  const value = `${url.pathname}${url.search}`;
  if (value.length <= REQUEST_PATH_HEADER_MAX_LENGTH) return value;
  return url.pathname.length <= REQUEST_PATH_HEADER_MAX_LENGTH ? url.pathname : null;
}

/** Back-office API routes: the member is signed in but has not enrolled yet. */
export function mfaEnrollmentRequiredApiResponse(): NextResponse {
  return NextResponse.json(
    { error: { code: MFA_ENROLLMENT_API_ERROR_CODE } },
    { status: 403, headers: { "Cache-Control": "private, no-store" } },
  );
}
