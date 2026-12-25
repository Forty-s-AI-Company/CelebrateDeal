import { NextResponse } from "next/server";
import { requireSameOriginRequest } from "@/lib/api-security";
import { checkRateLimit } from "@/lib/rate-limit";
import {
  ATTRIBUTION_COOKIE,
  attributionCookieOptions,
  hasNewerAttribution,
} from "@/lib/team-funnel-attribution";

/**
 * A direct public entry starts a new attribution context. Clearing only the
 * server-issued attribution cookie prevents an old referral from leaking into
 * a later checkout without touching the visitor identity used for analytics.
 *
 * The platform referral cookie (celebratedeal_platform_referral) is a
 * separate program and is left alone: a merchant who clicked a friend's
 * /r/<code> link must keep it while signing up, setting up the store and
 * watching public pages before choosing a plan. Its 30-day window lives in
 * the database click, and only another /r/<code> click replaces it (M-1).
 */
export async function POST(request: Request) {
  const sameOrigin = requireSameOriginRequest(request, { requireClientHeader: true });
  if (sameOrigin) return sameOrigin;

  const limited = await checkRateLimit(request, "affiliate-attribution-direct-entry", 300, 60_000);
  if (limited) return limited;

  const response = NextResponse.json(
    { ok: true },
    { headers: { "Cache-Control": "no-store" } },
  );
  if (hasNewerAttribution(request)) return response;
  response.cookies.set(ATTRIBUTION_COOKIE, "", {
    ...attributionCookieOptions(request),
    maxAge: 0,
  });
  return response;
}
