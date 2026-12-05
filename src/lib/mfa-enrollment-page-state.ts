import { parsePendingMfaSetup } from "@/lib/mfa";
import { accountEmailCodeState, EMAIL_CHANGE_EMAIL_PURPOSE, mfaEnrollmentEmailState, type MfaEnrollmentEmailAuth, type MfaEnrollmentEmailState } from "@/lib/mfa-enrollment-email";

/**
 * What the two enrolment pages (/mfa/setup, /settings/security) show for
 * the factor step. A9-b ② (SEC-01): the e-mail code step comes first, and a
 * pending setup cookie (QR code and secret) is shown only once this session
 * verified the e-mailed code, or when the account already has a factor.
 * `completeMfaEnrollment` re-checks this on the server; this only decides
 * what to render. With `emailChange`, also the e-mail code step of the login
 * email change form (review M-1), which the action and the change
 * transaction re-check.
 */
export async function mfaEnrollmentPageState(auth: MfaEnrollmentEmailAuth, pendingCookie: string | undefined, options: { emailChange?: boolean } = {}) {
  const emailStep = await mfaEnrollmentEmailState(auth);
  const emailReady = emailStep.status === "verified" || emailStep.status === "not_required";
  const parsed = emailReady ? parsePendingMfaSetup(pendingCookie) : null;
  const emailChangeStep: MfaEnrollmentEmailState = options.emailChange ? await accountEmailCodeState(auth, EMAIL_CHANGE_EMAIL_PURPOSE) : { status: "not_required" };
  return { emailStep, emailReady, pendingMfa: parsed && parsed.userId === auth.user.id ? parsed : null, emailChangeStep };
}
