import { NextResponse } from "next/server";

/**
 * A14-01: the one shape every viewer-facing route uses when it is temporarily
 * too busy (a busy Serializable transaction or a busy database connection
 * pool, see `isTransientDbBusy`): the given status (usually 503), a JSON body
 * with `retryable: true`, and a `Retry-After` in whole seconds (at least 1).
 * Clients and the staging load test read `retryable: true` to tell "try again
 * shortly" from a real server error. The body never carries internal details.
 */
export function retryableBusyResponse(
  status: number,
  body: Record<string, unknown>,
  retryAfterSeconds: number,
  headers: Record<string, string> = {},
) {
  return NextResponse.json(
    { ...body, retryable: true },
    { status, headers: { ...headers, "Retry-After": String(Math.max(1, Math.ceil(retryAfterSeconds))) } },
  );
}
