/**
 * LINE staging runtime-binding sentinel (A7-07, SEC-08).
 *
 * The secure staging runner (scripts/secure-staging-line-notifications.mjs)
 * creates a synthetic vendor named after a one-time challenge, and the
 * Preview-only route /api/cron/line-notifications/runtime-binding looks the
 * vendor up by id and this exact name. Both sides import this module so the
 * name cannot drift. The challenge used to live in Vendor.passwordHash, which
 * is retired.
 *
 * The challenge is not a secret: it shows up as a staging vendor name for
 * about a minute. The proof is an HMAC under CRON_SECRET bound to the sentinel
 * id and challenge, and only a runtime reading the same database finds the row.
 *
 * No imports: the .mjs runner loads this file through tsx.
 */
export const LINE_STAGING_SENTINEL_NAME_PREFIX = "LINE staging runtime binding ";

export function lineStagingSentinelName(challenge: string) {
  return `${LINE_STAGING_SENTINEL_NAME_PREFIX}${challenge}`;
}
