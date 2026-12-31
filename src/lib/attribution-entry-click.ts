import type { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import {
  ATTRIBUTION_COOKIE,
  REGISTRATION_ENTRY_COOKIE,
  VISITOR_COOKIE,
  attributionCookieOptions,
  encodeAttributionCookie,
  encodeRegistrationEntryCookie,
  hasNewerAttribution,
  recordClickAttribution,
  visitorIdFromRequest,
  type TeamFunnelAttribution,
} from "@/lib/team-funnel-attribution";

/** Records the server-resolved entry of a registrant as a click of its downline and that downline's affiliate. */
export async function recordEntryClick(request: Request, input: {
  vendorId: string;
  liveId: string;
  attribution: TeamFunnelAttribution;
  affiliateId: string | null;
  landingPath: string;
}) {
  const visitorId = visitorIdFromRequest(request);
  const click = await getDb().affiliateClick.create({
    data: {
      vendorId: input.vendorId,
      affiliateId: input.affiliateId,
      liveId: input.liveId,
      referralCode: input.attribution.referralCode,
      visitorId,
      landingPath: safeLandingPath(input.landingPath),
    },
  });
  await recordClickAttribution(click.id, input.attribution);
  return { clickId: click.id, visitorId };
}

export function stickAttribution(request: Request, response: NextResponse, clickId: string, visitorId: string) {
  // A late retry is still a visit, but no longer the newest entry.
  if (hasNewerAttribution(request)) return;
  try {
    response.cookies.set(ATTRIBUTION_COOKIE, encodeAttributionCookie({ clickId, visitorId, issuedAt: Date.now() }), attributionCookieOptions(request));
  } catch {
    // A missing/invalid signing key must not break public navigation. The
    // server click remains recorded, but no forgeable sticky cookie is sent.
  }
}

/** Both cookies of a recorded entry: the visitor it was made for and the signed click. */
export function stickEntryClick(request: Request, response: NextResponse, entry: { clickId: string; visitorId: string }) {
  response.cookies.set(VISITOR_COOKIE, entry.visitorId, attributionCookieOptions(request));
  stickAttribution(request, response, entry.clickId, entry.visitorId);
  return response;
}

/** Remembers that this browser's newest registration is the one this click stands for. */
export function stickRegistrationEntry(request: Request, response: NextResponse, entry: { clickId: string; visitorId: string }) {
  response.cookies.set(REGISTRATION_ENTRY_COOKIE, encodeRegistrationEntryCookie({ ...entry, issuedAt: Date.now() }), attributionCookieOptions(request));
  return stickEntryClick(request, response, entry);
}

export function safeLandingPath(value: string) {
  try {
    const url = new URL(value, "https://landing.invalid");
    url.searchParams.delete("share");
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return value.slice(0, 2_048);
  }
}
