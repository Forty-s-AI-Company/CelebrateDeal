import { redirect } from "next/navigation";
import { assertServerActionSecurity } from "@/lib/csrf";
import { isInvalidCsrfTokenError } from "@/lib/csrf-error";

/**
 * Runs the Server Action security check and reports whether it failed only
 * because the form's CSRF token is missing, malformed or expired (a page left
 * open past the token's 2 hours). Every other failure, the cross-origin check
 * included, still throws unchanged. A true result never counts as a passed
 * check: the caller must not perform the action.
 *
 * `form` names the page in the log line (no query string, no identifiers).
 */
export async function hasStaleFormToken(formData: FormData, form: string) {
  try {
    await assertServerActionSecurity(formData);
    return false;
  } catch (error) {
    if (!isInvalidCsrfTokenError(error)) throw error;
  }
  // No personal data: a spike here for every visitor points at a CSRF_SECRET
  // mismatch or clock skew rather than forms left open (review MINOR-1).
  console.warn("pre_session_form_token_rejected", { form });
  return true;
}

/**
 * For forms a visitor submits before (or without) a signed-in session: sign-in,
 * password reset, MFA, registration, invitation acceptance, the learner portal
 * sign-in link and the checkout result's learner-centre entry.
 *
 * A stale token sends the visitor back to `staleFormPath` with an error code
 * instead of the generic error page; nothing else in the action runs.
 *
 * `staleFormPath` must be an in-app path built only from values the caller has
 * validated; never put a submitted email address or password in it.
 *
 * redirect() stays outside any try block (it throws NEXT_REDIRECT).
 */
export async function assertPreSessionFormSecurity(
  formData: FormData,
  staleFormPath: string,
  form = staleFormPath.split("?")[0] ?? staleFormPath,
) {
  if (await hasStaleFormToken(formData, form)) redirect(staleFormPath);
}
