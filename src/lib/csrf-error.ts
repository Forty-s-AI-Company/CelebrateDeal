/**
 * Thrown by assertServerActionSecurity when the form's CSRF token is missing,
 * malformed, expired or bound to another session. An origin failure is a
 * plain Error ("Invalid request origin.") and never this class.
 *
 * The message stays "Invalid CSRF token." because callers and tests match it.
 * This lives outside "@/lib/csrf" so code that tells the two failures apart
 * keeps working where tests replace "@/lib/csrf" with a mock.
 */
export class InvalidCsrfTokenError extends Error {
  constructor() {
    super("Invalid CSRF token.");
    // Logs and Sentry show the real class; isInvalidCsrfTokenError also falls
    // back to it if this module is ever bundled twice (review NIT-1).
    this.name = "InvalidCsrfTokenError";
  }
}

/**
 * True only for the token failure. A plain Error that merely carries the same
 * message (or any origin failure) is not one.
 */
export function isInvalidCsrfTokenError(error: unknown): error is InvalidCsrfTokenError {
  return error instanceof InvalidCsrfTokenError || (error instanceof Error && error.name === "InvalidCsrfTokenError");
}
