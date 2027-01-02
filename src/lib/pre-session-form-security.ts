import { redirect } from "next/navigation";
import { assertServerActionSecurity } from "@/lib/csrf";
import { isInvalidCsrfTokenError } from "@/lib/csrf-error";

/**
 * For forms whose CSRF token can outlive its 2 hours: forms a visitor submits
 * before (or without) a signed-in session (sign-in, password reset, MFA,
 * registration, invitation acceptance, the learner portal sign-in link and the
 * checkout result's learner-centre entry), and the sign-out buttons that sit
 * in layouts client-side navigation keeps.
 *
 * A form that fails only the token check (missing, malformed or expired) sends
 * the visitor to `staleFormPath` with an error code or a confirmation step
 * instead of the generic error page; nothing else in the action runs (a stale
 * sign-out never signs anyone out). Every other failure, the cross-origin
 * check included, still throws unchanged.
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
  form = staleFormPath.split("?")[0] ?? staleFormPath,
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
