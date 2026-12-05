import { parsePendingMfaSetup } from "@/lib/mfa";
import { mfaEnrollmentEmailState, type MfaEnrollmentEmailAuth } from "@/lib/mfa-enrollment-email";

/**
 * What the two enrolment pages (/mfa/setup, /settings/security) show for
 * the factor step. A9-b ② (SEC-01): the e-mail code step comes first, and a
 * pending setup cookie (QR code and secret) is shown only once this session
 * verified the e-mailed code, or when the account already has a factor.
 * `completeMfaEnrollment` re-checks this on the server; this only decides
 * what to render.
 */
export async function mfaEnrollmentPageState(auth: MfaEnrollmentEmailAuth, pendingCookie: string | undefined) {
  const emailStep = await mfaEnrollmentEmailState(auth);
  const emailReady = emailStep.status === "verified" || emailStep.status === "not_required";
  const parsed = emailReady ? parsePendingMfaSetup(pendingCookie) : null;
  return { emailStep, emailReady, pendingMfa: parsed && parsed.userId === auth.user.id ? parsed : null };
}
