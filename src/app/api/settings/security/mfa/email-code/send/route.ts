import { withMfaReturnPath } from "@/lib/mfa-return-path";
import { NextResponse } from "next/server";
import { requestMfaEnrollmentEmailCode } from "@/lib/mfa-enrollment";

/**
 * A9-b ② (SEC-01): e-mails the one-time code an account without an MFA
 * factor types before it may enrol one. Native POST redirect like the other
 * enrolment steps; CSRF, Origin and the session are checked by the shared
 * helper, and the recipient is always the account's own login address.
 */
export async function POST(request: Request) {
  const formData = await request.formData();
  const result = await requestMfaEnrollmentEmailCode(formData);
  const browserOrigin = request.headers.get("origin");
  const redirectBase = browserOrigin ? new URL(browserOrigin).origin : new URL(request.url).origin;
  return NextResponse.redirect(
    new URL(withMfaReturnPath(`${result.destination}?${result.query}`, formData.get("next")), redirectBase),
    303,
  );
}
