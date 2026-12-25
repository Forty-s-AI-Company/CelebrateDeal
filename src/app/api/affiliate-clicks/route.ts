import { NextResponse } from "next/server";
import { z } from "zod";
import { readJsonBody, requireSameOriginRequest } from "@/lib/api-security";
import { getDb } from "@/lib/db";
import { isCurrentClick, registrationClick } from "@/lib/live-partner-entry";
import { checkRateLimit } from "@/lib/rate-limit";
import { allowsLegacyAffiliateAttribution, defaultAffiliateCode } from "@/lib/live-quota-policy";
import {
  ATTRIBUTION_COOKIE,
  VISITOR_COOKIE,
  attributionCookieOptions,
  encodeAttributionCookie,
  liveShareCodeFromRequest,
  recordClickAttribution,
  referralCodeFromRequest,
  resolveReferral,
  resolveTeamFunnelAttribution,
  hasNewerAttribution,
  sourcePageSlugFromRequest,
  visitorIdFromRequest,
  type TeamFunnelAttribution,
} from "@/lib/team-funnel-attribution";

const AffiliateClickPayload = z.object({
  vendorId: z.string().min(1),
  liveId: z.string().nullable().optional(),
  referralCode: z.string().min(1).max(80).optional(),
  shareCode: z.string().regex(/^tls1\.[A-Za-z0-9_-]{32,155}$/u).max(160).optional(),
  /** A21-09: no clue in the URL, but this browser's signed registration or watch-link cookie names a downline. */
  registration: z.literal(true).optional(),
  /** The room was opened again with the same entry inside one document, so this click may exist already. */
  resumed: z.literal(true).optional(),
  visitorId: z.string().min(1),
  landingPath: z.string().min(1),
});

async function loadLiveQuotaPolicy(vendorId: string, liveId: string | null) {
  if (!liveId) return { found: true, quotaPolicy: null as unknown };

  const live = await getDb().live.findFirst({
    where: {
      id: liveId,
      vendorId,
      OR: [
        { status: { in: ["scheduled", "live"] } },
        { status: "ended", replayEnabled: true },
      ],
    },
    select: { id: true, quotaPolicy: true },
  });
  return live ? { found: true, quotaPolicy: live.quotaPolicy } : { found: false, quotaPolicy: null as unknown };
}

async function resolveClickContext({
  request,
  vendorId,
  liveId,
  referralCode,
  liveShareCode,
  sourcePageSlug,
  liveQuotaPolicy,
}: {
  request: Request;
  vendorId: string;
  liveId: string | null;
  referralCode: string | undefined;
  liveShareCode: string | null;
  sourcePageSlug: string | null;
  liveQuotaPolicy: unknown;
}) {
  const legacyAffiliateEnabled = !liveId || allowsLegacyAffiliateAttribution(liveQuotaPolicy);
  const requestedReferralCode = legacyAffiliateEnabled && !liveShareCode
    ? referralCodeFromRequest(request)
    : null;
  const defaultReferralCode = legacyAffiliateEnabled && !sourcePageSlug && !liveShareCode
    ? defaultAffiliateCode(liveQuotaPolicy)
    : null;
  if (!requestedReferralCode && !referralCode && !defaultReferralCode && !sourcePageSlug && !liveShareCode) {
    return { invalid: true as const };
  }

  const referral = await resolveReferral({
    vendorId,
    queryCode: requestedReferralCode,
    legacyCode: legacyAffiliateEnabled && !liveShareCode ? referralCode ?? defaultReferralCode : null,
    cookie: null,
  });
  const shareAttribution = liveShareCode
    ? await resolveTeamFunnelAttribution({
        vendorId,
        liveId,
        sourcePageSlug: null,
        liveShareCode,
        referral: null,
      })
    : null;
  if (liveShareCode && !shareAttribution) {
    return { invalid: true as const };
  }

  const shareAffiliateId = await activeAffiliateId(vendorId, shareAttribution);
  const unverifiedCode = legacyAffiliateEnabled ? normalizedCode(referralCode) : null;
  return {
    invalid: false as const,
    // Keep the legacy click record even when a supplied code is unknown, but never
    // turn that unverified value into team ownership or a sticky attribution cookie.
    referralCode: referral?.code ?? shareAttribution?.referralCode ?? unverifiedCode,
    affiliateId: referral?.affiliateId ?? shareAffiliateId,
    // A verified Live share can carry the promoter's active affiliate identity
    // even when there is no legacy referral query. Keep that server-owned click
    // sticky for the later checkout, otherwise the lead is attributed but the
    // purchase loses the same promoter lineage.
    hasVerifiedAffiliate: Boolean(referral?.code || (shareAttribution?.referralCode && shareAffiliateId)),
    attribution: shareAttribution ?? await resolveTeamFunnelAttribution({ vendorId, liveId, sourcePageSlug, referral }),
  };
}

function normalizedCode(referralCode: string | undefined) {
  return referralCode?.trim().toUpperCase() ?? null;
}

/** The active affiliate behind a verified share; its code comes from the server's own rows. */
async function activeAffiliateId(vendorId: string, attribution: TeamFunnelAttribution | null) {
  if (!attribution?.referralCode) return null;
  const affiliate = await getDb().affiliate.findFirst({
    where: { vendorId, code: attribution.referralCode, isActive: true },
    select: { id: true },
  });
  return affiliate?.id ?? null;
}

function clearAttribution(request: Request, response: NextResponse) {
  if (hasNewerAttribution(request)) return response;
  response.cookies.set(ATTRIBUTION_COOKIE, "", { ...attributionCookieOptions(request), maxAge: 0 });
  return response;
}

function refuseClick(request: Request, liveShareCode: string | null, error = "Referral or source page is required") {
  const refused = NextResponse.json({ error }, { status: 400 });
  // An invalid share code is still a new entry: an older attribution must not outlive it.
  return liveShareCode ? clearAttribution(request, refused) : refused;
}

function suppliedShareCode(body: unknown) {
  const code = (body as { shareCode?: unknown } | null)?.shareCode;
  return typeof code === "string" ? code : null;
}

/** The entry names a promo page, unlike a page slug guessed from the Referer. */
function namesSourcePage(request: Request) {
  return new URL(request.url).searchParams.has("sourcePage");
}

function stickAttribution(request: Request, response: NextResponse, clickId: string, visitorId: string) {
  // A late retry is still a visit, but no longer the newest entry.
  if (hasNewerAttribution(request)) return;
  try {
    response.cookies.set(ATTRIBUTION_COOKIE, encodeAttributionCookie({ clickId, visitorId, issuedAt: Date.now() }), attributionCookieOptions(request));
  } catch {
    // A missing/invalid signing key must not break public navigation. The
    // server click remains recorded, but no forgeable sticky cookie is sent.
  }
}

/**
 * A21-09: a registrant came back to the Live without a clue in the URL (a
 * reminder's personal watch link, or the browser that verified the e-mail).
 * The downline stored with that registration gets the click, so the checkout
 * credits the same downline the product buttons lead to. A newer entry with a
 * clue keeps its click. When nobody qualifies this is a direct entry, and the
 * old attribution is cleared like the direct-entry route does.
 */
async function recordRegistrationClick(request: Request, input: z.infer<typeof AffiliateClickPayload>, quotaPolicy: unknown) {
  if (!input.liveId) return refuseClick(request, null);
  const outcome = await registrationClick({
    vendorId: input.vendorId,
    liveId: input.liveId,
    cookieHeader: request.headers.get("cookie"),
    quotaPolicy,
  });
  const response = NextResponse.json({ ok: true });
  if (outcome.kind === "clear") return clearAttribution(request, response);
  if (outcome.kind === "keep") return response;
  const { attribution, affiliateId } = outcome;
  const visitorId = visitorIdFromRequest(request);
  const click = await getDb().affiliateClick.create({
    data: {
      vendorId: input.vendorId,
      affiliateId,
      liveId: input.liveId,
      referralCode: attribution.referralCode,
      visitorId,
      landingPath: safeLandingPath(input.landingPath),
    },
  });
  await recordClickAttribution(click.id, attribution);
  response.cookies.set(VISITOR_COOKIE, visitorId, attributionCookieOptions(request));
  stickAttribution(request, response, click.id, visitorId);
  return response;
}

/** A room opened again in the same document, whose click the attribution cookie still names. */
async function isRecorded(request: Request, { vendorId, liveId }: z.infer<typeof AffiliateClickPayload>, attribution: TeamFunnelAttribution | null, affiliateId: string | null) {
  return Boolean(liveId && attribution) && isCurrentClick({ vendorId, liveId: liveId!, cookieHeader: request.headers.get("cookie") }, attribution!, affiliateId);
}

export async function POST(request: Request) {
  const sameOrigin = requireSameOriginRequest(request, { requireClientHeader: true });
  if (sameOrigin) return sameOrigin;

  // Per address: 300 covers a shared network whose viewers all enter as the broadcast starts.
  const limited = await checkRateLimit(request, "affiliate-clicks", 300, 60_000);
  if (limited) return limited;

  const body: unknown = await readJsonBody(request);
  const parsed = AffiliateClickPayload.safeParse(body);
  // A share code a messenger cut off fails here; it is an invalid new entry as well.
  if (!parsed.success) return refuseClick(request, suppliedShareCode(body), "Invalid payload");

  const sourcePageSlug = sourcePageSlugFromRequest(request);
  const liveShareCode = parsed.data.shareCode ?? liveShareCodeFromRequest(request);

  const vendor = await getDb().vendor.findUnique({ where: { id: parsed.data.vendorId }, select: { id: true } });
  if (!vendor) {
    return NextResponse.json({ error: "Vendor not found" }, { status: 404 });
  }

  const liveContext = await loadLiveQuotaPolicy(parsed.data.vendorId, parsed.data.liveId ?? null);
  if (!liveContext.found) {
    return NextResponse.json({ error: "Live not found" }, { status: 404 });
  }

  if (parsed.data.registration) return recordRegistrationClick(request, parsed.data, liveContext.quotaPolicy);

  const clickContext = await resolveClickContext({
    request,
    vendorId: parsed.data.vendorId,
    liveId: parsed.data.liveId ?? null,
    referralCode: parsed.data.referralCode,
    liveShareCode,
    sourcePageSlug,
    liveQuotaPolicy: liveContext.quotaPolicy,
  });
  if (clickContext.invalid) return refuseClick(request, liveShareCode);
  const visitorId = visitorIdFromRequest(request);
  const { affiliateId, attribution, hasVerifiedAffiliate } = clickContext;
  if (parsed.data.resumed && await isRecorded(request, parsed.data, attribution, affiliateId)) return NextResponse.json({ ok: true });

  const click = await getDb().affiliateClick.create({
    data: {
      vendorId: parsed.data.vendorId,
      affiliateId,
      liveId: parsed.data.liveId ?? null,
      referralCode: clickContext.referralCode,
      visitorId,
      landingPath: safeLandingPath(parsed.data.landingPath),
    },
  });

  await recordClickAttribution(click.id, attribution);

  const response = NextResponse.json({ ok: true });
  response.cookies.set(VISITOR_COOKIE, visitorId, attributionCookieOptions(request));
  if (hasVerifiedAffiliate || attribution) stickAttribution(request, response, click.id, visitorId);
  // The buttons lead to the upline now, so the sale must not stay with an earlier downline either.
  else if (namesSourcePage(request)) clearAttribution(request, response);
  return response;
}

function safeLandingPath(value: string) {
  try {
    const url = new URL(value, "https://landing.invalid");
    url.searchParams.delete("share");
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return value.slice(0, 2_048);
  }
}
