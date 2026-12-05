import { safeInternalPath } from "@/lib/safe-internal-path";

/**
 * A6 (R-09): where `refundPaymentTransactionAction` returns after a refund.
 *
 * The refund form posts the page it was opened from as `returnTo`. That value
 * comes from the browser, so it must be a safe internal path (no scheme, host,
 * "//", backslash or control character: `safeInternalPath`) **and** its
 * pathname must be one of the refund entry pages below. Anything else falls
 * back to the finance dashboard, so the action never redirects to another site
 * or to an arbitrary page of this one.
 *
 * Only the refund search page's own parameters survive (the operator lands on
 * the same search and page); everything else, including an earlier `error` or
 * `result`, is dropped. The action then adds the outcome of this refund.
 *
 * A7: an oversold refund work item's A8 event page (`/admin/billing/webhooks/<id>`)
 * is also allowed, so finance lands back on the work item, which a full refund
 * closes. Its id segment must match `REFUND_RETURN_WEBHOOK_EVENT_PATH` exactly
 * (no further segment, no encoded character) and none of its parameters are kept.
 */
export const DEFAULT_REFUND_RETURN_PATH = "/admin/billing/dashboard";
export const REFUND_RETURN_PATHNAMES: readonly string[] = [DEFAULT_REFUND_RETURN_PATH, "/admin/billing/refunds"];
export const REFUND_RETURN_KEPT_PARAMS: readonly string[] = ["q", "status", "vendor", "from", "to", "page", "pendingPage"];
export const REFUND_RETURN_WEBHOOK_EVENT_PATH = /^\/admin\/billing\/webhooks\/[A-Za-z0-9_-]{1,64}$/u;

/** Set by the action after a completed refund; the refund pages show a success notice. */
export const REFUND_RESULT_REFUNDED = "refunded";

const PARSE_ORIGIN = "https://refund-return.invalid";

export function refundReturnPath(value: unknown): string {
  const safe = safeInternalPath(value);
  if (!safe) return DEFAULT_REFUND_RETURN_PATH;
  const url = new URL(safe, PARSE_ORIGIN);
  if (url.origin !== PARSE_ORIGIN) return DEFAULT_REFUND_RETURN_PATH;
  if (REFUND_RETURN_WEBHOOK_EVENT_PATH.test(url.pathname)) return url.pathname;
  if (!REFUND_RETURN_PATHNAMES.includes(url.pathname)) return DEFAULT_REFUND_RETURN_PATH;
  const kept = new URLSearchParams();
  for (const key of REFUND_RETURN_KEPT_PARAMS) {
    const first = url.searchParams.get(key);
    if (first !== null) kept.set(key, first);
  }
  const search = kept.toString();
  return search ? `${url.pathname}?${search}` : url.pathname;
}

function withOutcome(returnPath: string, key: "error" | "result", value: string) {
  const url = new URL(refundReturnPath(returnPath), PARSE_ORIGIN);
  url.searchParams.set(key, value);
  return `${url.pathname}${url.search}`;
}

/** The validated return path with the refund failure code (`?error=…`) set. */
export function refundReturnPathWithError(returnPath: string, error: string): string {
  return withOutcome(returnPath, "error", error);
}

/** The validated return path with `result=refunded` set. */
export function refundReturnPathWithSuccess(returnPath: string): string {
  return withOutcome(returnPath, "result", REFUND_RESULT_REFUNDED);
}
