import { requireFinanceAdmin } from "@/lib/auth";
import { requireRecentMfa } from "@/lib/recent-mfa";

/**
 * Platform finance guard for every write and export (A9-a / SEC-01, D-29).
 *
 * `requireFinanceAdmin()` only proves a platform administrator with a
 * confirmed factor; this adds the shared 15-minute step-up window
 * (`STEP_UP_MFA_MAX_AGE_MINUTES`, same clock-skew rule as every other
 * step-up). A stale or missing verification redirects to
 * `/mfa/verify?reason=step_up&next=<nextPath>` before the caller reads any
 * record, writes anything or calls a payment provider. Read-only admin pages
 * keep using `requireFinanceAdmin()` so reading is not interrupted.
 *
 * `nextPath` is the page the operator returns to after verifying; it is
 * validated by `withMfaReturnPath`, so only internal paths survive.
 */
export async function requireFinanceAdminStepUp(nextPath: string) {
  const finance = await requireFinanceAdmin();
  requireRecentMfa({ user: finance.user, session: finance.session }, { nextPath });
  return finance;
}
