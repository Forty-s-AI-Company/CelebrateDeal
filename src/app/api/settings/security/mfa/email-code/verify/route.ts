import { withMfaReturnPath } from "@/lib/mfa-return-path";
import { NextResponse } from "next/server";
import { confirmMfaEnrollmentEmailCode } from "@/lib/mfa-enrollment";

/**
 * A9-b ② (SEC-01): checks the e-mailed one-time code for this session.
 * Native POST redirect like the other enrolment steps; the shared helper
 * checks CSRF, Origin and the session, and only this session's own newest
 * code is compared.
 */
export async function POST(request: Request) {
  const formData = await request.formData();
  const result = await confirmMfaEnrollmentEmailCode(formData);
  const browserOrigin = request.headers.get("origin");
  const redirectBase = browserOrigin ? new URL(browserOrigin).origin : new URL(request.url).origin;
  return NextResponse.redirect(
    new URL(withMfaReturnPath(`${result.destination}?${result.query}`, formData.get("next")), redirectBase),
    303,
  );
}
