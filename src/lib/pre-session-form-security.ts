import { redirect } from "next/navigation";
import { assertServerActionSecurity } from "@/lib/csrf";
import { isInvalidCsrfTokenError } from "@/lib/csrf-error";

/**
 * For forms a visitor submits before (or without) a signed-in session: sign-in,
 * password reset, MFA, registration, invitation acceptance and the learner
 * portal sign-in link.
 *
 * A form left open longer than the CSRF token lives (2 hours) fails only the
 * token check. The visitor goes back to `staleFormPath` with an error code
 * instead of the generic error page; nothing else in the action runs. Every
 * other failure, the cross-origin check included, still throws unchanged.
 *
 * `staleFormPath` must be an in-app path built only from values the caller has
 * validated; never put a submitted email address or password in it. `form`
 * names the page in the log line (no query string, no identifiers).
 *
 * redirect() stays outside the try block (it throws NEXT_REDIRECT).
 */
export async function assertPreSessionFormSecurity(
  formData: FormData,
  staleFormPath: string,
  form = staleFormPath.split("?")[0],
) {
  let staleToken = false;
  try {
    await assertServerActionSecurity(formData);
  } catch (error) {
    if (!isInvalidCsrfTokenError(error)) throw error;
    staleToken = true;
  }
  if (!staleToken) return;
  // No personal data: a spike here for every visitor points at a CSRF_SECRET
  // mismatch or clock skew rather than forms left open (review MINOR-1).
  console.warn("pre_session_form_token_rejected", { form });
  redirect(staleFormPath);
}
