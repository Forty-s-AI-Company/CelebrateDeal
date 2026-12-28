import { NextResponse } from "next/server";
import { z } from "zod";
import { readJsonBody, requireSameOriginRequest } from "@/lib/api-security";
import { recordEntryClick, safeLandingPath, stickAttribution, stickEntryClick } from "@/lib/attribution-entry-click";
import { getDb } from "@/lib/db";
import { isCurrentClick, registrationClick } from "@/lib/live-partner-entry";
import { checkRateLimit } from "@/lib/rate-limit";
import { allowsLegacyAffiliateAttribution, defaultAffiliateCode } from "@/lib/live-quota-policy";
import {
  ATTRIBUTION_COOKIE,
  VISITOR_COOKIE,
  attributionCookieOptions,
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

/** The codes this entry may use: the one in its address, or the Live's default where no page or share names a downline. */
function entryCodes({ request, liveId, liveQuotaPolicy, sourcePageSlug, liveShareCode }: {
  request: Request;
  liveId: string | null;
  liveQuotaPolicy: unknown;
  sourcePageSlug: string | null;
  liveShareCode: string | null;
}) {
  const legacyAffiliateEnabled = !liveId || allowsLegacyAffiliateAttribution(liveQuotaPolicy);
  return {
    legacyAffiliateEnabled,
    requestedReferralCode: legacyAffiliateEnabled && !liveShareCode ? referralCodeFromRequest(request) : null,
    defaultReferralCode: legacyAffiliateEnabled && !sourcePageSlug && !liveShareCode ? defaultAffiliateCode(liveQuotaPolicy) : null,
  };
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
  const { legacyAffiliateEnabled, requestedReferralCode, defaultReferralCode } = entryCodes({ request, liveId, liveQuotaPolicy, sourcePageSlug, liveShareCode });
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
  const pageAttribution = shareAttribution ? null : await resolveTeamFunnelAttribution({ vendorId, liveId, sourcePageSlug, referral });
  // A code that is not in the address cannot name another member (A22-04), so
  // it does not take the commission of the page's own promoter either.
  if (pageAttribution && !pageAttribution.referralCode && referral?.source === "legacy") {
    return { invalid: false as const, referralCode: null, affiliateId: null, hasVerifiedAffiliate: false, attribution: pageAttribution };
  }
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
    attribution: shareAttribution ?? pageAttribution,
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
  if (outcome.kind !== "record") return outcome.kind === "clear" ? clearAttribution(request, response) : response;
  const { attribution, affiliateId } = outcome;
  const entry = await recordEntryClick(request, { vendorId: input.vendorId, liveId: input.liveId, attribution, affiliateId, landingPath: input.landingPath });
  return stickEntryClick(request, response, entry);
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
