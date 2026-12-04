import { safeInternalPath } from "@/lib/safe-internal-path";

/**
 * A6 (R-09): where `refundPaymentTransactionAction` returns after a refund.
 *
 * The refund form posts the page it was opened from as `returnTo`. That value
 * comes from the browser, so it must be a safe internal path (no scheme, host,
 * "//", backslash or control character: `safeInternalPath`) **and** its
 * pathname must be one of the refund entry pages below. Anything else falls
 * back to the finance dashboard, so the action never redirects to another site
 * or to an arbitrary page of this one. The query string is kept (the operator
 * lands on the same search page), minus any previous `error` result.
 */
export const DEFAULT_REFUND_RETURN_PATH = "/admin/billing/dashboard";
export const REFUND_RETURN_PATHNAMES: readonly string[] = [DEFAULT_REFUND_RETURN_PATH, "/admin/billing/refunds"];

const PARSE_ORIGIN = "https://refund-return.invalid";

export function refundReturnPath(value: unknown): string {
  const safe = safeInternalPath(value);
  if (!safe) return DEFAULT_REFUND_RETURN_PATH;
  const url = new URL(safe, PARSE_ORIGIN);
  if (url.origin !== PARSE_ORIGIN || !REFUND_RETURN_PATHNAMES.includes(url.pathname)) return DEFAULT_REFUND_RETURN_PATH;
  url.searchParams.delete("error");
  return `${url.pathname}${url.search}`;
}

/** The validated return path with the refund result code (`?error=…`) set. */
export function refundReturnPathWithError(returnPath: string, error: string): string {
  const url = new URL(refundReturnPath(returnPath), PARSE_ORIGIN);
  url.searchParams.set("error", error);
  return `${url.pathname}${url.search}`;
}
