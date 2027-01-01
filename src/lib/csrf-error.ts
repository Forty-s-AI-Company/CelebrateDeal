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
  }
}
