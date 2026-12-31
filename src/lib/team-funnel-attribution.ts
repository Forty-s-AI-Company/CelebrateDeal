import { randomUUID } from "node:crypto";
import { getDb } from "@/lib/db";
import { DERIVED_KEY_ROTATIONS, issuedBeforeRotation, signWithRotation, verifyWithRotation } from "@/lib/derived-key-rotation";
import { LIVE_ENTRY_AGE_HEADER } from "@/lib/live-partner-destination-client";
import { resolveTeamFunnelLiveShare } from "@/lib/team-funnel-live-sharing";
import { SERVER_CLOCK_SKEW_MS } from "@/lib/server-clock-skew";

export const ATTRIBUTION_COOKIE = "celebratedeal_attribution";
export const VISITOR_COOKIE = "celebratedeal_visitor";
export const ATTRIBUTION_TTL_SECONDS = 60 * 60 * 24 * 30;
const ATTRIBUTION_COOKIE_VERSION = "ta1";
/**
 * A22-04: the click that stands for the newest registration made in this
 * browser. Same signed content as the attribution cookie, under its own
 * version, so neither can be used as the other. It names no registrant: it
 * only moves sales of this very browser, whatever e-mail was typed in.
 */
export const REGISTRATION_ENTRY_COOKIE = "celebratedeal_registration_entry";
const REGISTRATION_ENTRY_VERSION = "tr1";
// Rotated after #485 (tier 3): the cookie lives 30 days, so the legacy key
// still verifies until its hard stop in derived-key-purposes.ts.
const ATTRIBUTION_COOKIE_KEY = DERIVED_KEY_ROTATIONS.teamFunnelAttributionCookie;
const MAX_ATTRIBUTION_COOKIE_LENGTH = 700;
const ATTRIBUTION_PAYLOAD_PATTERN = /^[A-Za-z0-9_-]{1,512}$/u;
const ATTRIBUTION_SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const ATTRIBUTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const ATTRIBUTION_VISITOR_PATTERN = /^[A-Za-z0-9_-]{20,100}$/u;

type AttributionCookie = {
  clickId: string;
  visitorId: string;
  issuedAt: number;
};

export type TeamFunnelAttribution = {
  vendorId: string;
  teamId: string;
  sourcePageId: string;
  templateVersionId: string;
  promoterMembershipId: string;
  leadOwnerMembershipId: string;
  leaderMembershipId: string;
  contentOwnerMembershipId: string;
  webinarOwnerMembershipId: string | null;
  referralCode: string | null;
  source: "REFERRAL" | "EXISTING_OWNER";
};

/** The credited member promotes someone else's content: a downline brought the viewer in, not the upline. */
export function isDownlineAttribution(record: { promoterMembershipId: string; contentOwnerMembershipId: string }) {
  return record.promoterMembershipId !== record.contentOwnerMembershipId;
}

export type ReferralResolution = {
  code: string;
  affiliateId: string;
  visitorId: string | null;
  clickId?: string | null;
  source: "query" | "cookie" | "legacy";
};

export function normalizeReferralCode(value: string | null | undefined) {
  const code = value?.trim().toUpperCase() ?? "";
  return code && code.length <= 80 ? code : null;
}

export function referralCodeFromRequest(request: Request) {
  for (const value of [request.url, request.headers.get("referer")]) {
    if (!value) continue;
    try {
      const code = normalizeReferralCode(new URL(value).searchParams.get("ref"));
      if (code) return code;
    } catch {
      // A malformed Referer must not affect attribution.
    }
  }
  return null;
}

/**
 * The page can be carried in the shared playback URL, or is the promo page
 * (/p/<slug>) the request was sent from. No other address may name one: a
 * downline chooses the page's name, also the same as a live room's.
 * It is only a lookup clue: resolveTeamFunnelAttribution still binds it to the vendor and live,
 * then re-validates public sharing and active membership server-side.
 */
export function sourcePageSlugFromRequest(request: Request) {
  try {
    const requestedSourcePage = new URL(request.url).searchParams.get("sourcePage");
    if (requestedSourcePage && /^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(requestedSourcePage)) {
      return requestedSourcePage.toLowerCase();
    }
  } catch {
    // A malformed request URL must not affect attribution.
  }

  const referer = request.headers.get("referer");
  if (!referer) return null;
  try {
    const sourceUrl = new URL(referer);
    if (!trustedRequestOrigins(request).has(sourceUrl.origin)) return null;
    return /^\/p\/([a-z0-9]+(?:-[a-z0-9]+)*)\/?$/iu.exec(sourceUrl.pathname)?.[1]?.toLowerCase() ?? null;
  } catch {
    return null;
  }
}

/** Reads the opaque Live share clue without trusting it; the resolver rebinds it to vendor/live/team. */
export function liveShareCodeFromRequest(request: Request) {
  try {
    const direct = new URL(request.url).searchParams.get("share");
    if (direct && /^tls1\.[A-Za-z0-9_-]{32,155}$/u.test(direct)) return direct;
  } catch {
    // A malformed request URL must not affect attribution.
  }

  const referer = request.headers.get("referer");
  if (!referer) return null;
  try {
    const refererUrl = new URL(referer);
    if (!trustedRequestOrigins(request).has(refererUrl.origin)) return null;
    const code = refererUrl.searchParams.get("share");
    return code && /^tls1\.[A-Za-z0-9_-]{32,155}$/u.test(code) ? code : null;
  } catch {
    return null;
  }
}

/** The live room a request was sent from, by its same-site Referer; null anywhere else. It names no owner. */
export function liveRoomUrlFromRequest(request: Request, liveSlug: string) {
  try {
    const url = new URL(request.headers.get("referer") ?? "");
    return trustedRequestOrigins(request).has(url.origin) && decodeURIComponent(url.pathname) === `/live/${liveSlug}` ? url : null;
  } catch {
    return null;
  }
}

function trustedRequestOrigins(request: Request) {
  const origins = new Set([new URL(request.url).origin]);
  const configuredUrl = process.env.NEXT_PUBLIC_APP_URL;
  if (configuredUrl) {
    try {
      origins.add(new URL(configuredUrl).origin);
    } catch {
      // A malformed deployment setting must not make a foreign Referer trusted.
    }
  }
  const forwardedHost = request.headers.get("x-forwarded-host");
  if (forwardedHost) origins.add(`${request.headers.get("x-forwarded-proto") ?? "https"}://${forwardedHost}`);
  return origins;
}

export function visitorIdFromRequest(request: Request) {
  const existing = readCookie(request.headers.get("cookie"), VISITOR_COOKIE);
  return existing && /^[a-z0-9-]{20,100}$/i.test(existing) ? existing : randomUUID();
}

export function attributionCookieFromRequest(request: Request, now = Date.now()) {
  return signedClickFromRequest(request, ATTRIBUTION_COOKIE, ATTRIBUTION_COOKIE_VERSION, now);
}

/** `issuedAt` is the server's time of the registration. */
export function registrationEntryFromRequest(request: Request, now = Date.now()) {
  return signedClickFromRequest(request, REGISTRATION_ENTRY_COOKIE, REGISTRATION_ENTRY_VERSION, now);
}

function signedClickFromRequest(request: Request, cookieName: string, cookieVersion: string, now: number): AttributionCookie | null {
  const raw = readCookie(request.headers.get("cookie"), cookieName);
  if (!raw || raw.length > MAX_ATTRIBUTION_COOKIE_LENGTH) return null;
  try {
    const [version, payload, suppliedSignature, extra] = raw.split(".");
    if (
      version !== cookieVersion ||
      !payload ||
      !ATTRIBUTION_PAYLOAD_PATTERN.test(payload) ||
      !suppliedSignature ||
      !ATTRIBUTION_SIGNATURE_PATTERN.test(suppliedSignature) ||
      extra !== undefined
    ) return null;

    // A legacy-key cookie is accepted only if its signed issuedAt predates the rotation.
    if (!verifyWithRotation(ATTRIBUTION_COOKIE_KEY, `${cookieVersion}.${payload}`, suppliedSignature, new Date(now),
      () => legacyAttributionIssuedBeforeRotation(payload))) return null;

    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
    if (!isAttributionCookie(parsed)) return null;
    // issuedAt is inside the HMAC, stamped by the click endpoint; checkout or the
    // form may run on an instance whose clock is slightly behind. Only that
    // "future" side gets SERVER_CLOCK_SKEW_MS; the 30-day TTL is unchanged, and
    // the server-side AffiliateClick.createdAt window is checked separately.
    if (parsed.issuedAt > now + SERVER_CLOCK_SKEW_MS || now - parsed.issuedAt > ATTRIBUTION_TTL_SECONDS * 1000) return null;
    return { clickId: parsed.clickId, visitorId: parsed.visitorId, issuedAt: parsed.issuedAt };
  } catch {
    // Missing signing configuration, malformed encoding and invalid JSON all
    // fail closed. Checkout and lead capture can continue without attribution.
    return null;
  }
}

/**
 * A retry, or the reset after a failed click, says how long ago its entry was
 * made. An attribution issued since then belongs to a newer entry (another tab
 * or room) and must survive. The age only ever protects the sender's own cookie.
 */
export function hasNewerAttribution(request: Request, now = Date.now()) {
  const age = request.headers.get(LIVE_ENTRY_AGE_HEADER);
  if (!age || !/^\d{1,7}$/u.test(age)) return false;
  const cookie = attributionCookieFromRequest(request, now);
  return Boolean(cookie && cookie.issuedAt > now - Number(age));
}

export function encodeAttributionCookie(value: AttributionCookie) {
  return encodeSignedClick(value, ATTRIBUTION_COOKIE_VERSION);
}

export function encodeRegistrationEntryCookie(value: AttributionCookie) {
  return encodeSignedClick(value, REGISTRATION_ENTRY_VERSION);
}

function encodeSignedClick(value: AttributionCookie, version: string) {
  if (!isAttributionCookie(value)) throw new Error("Invalid attribution cookie payload.");
  const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${version}.${payload}.${signWithRotation(ATTRIBUTION_COOKIE_KEY, `${version}.${payload}`)}`;
}

function legacyAttributionIssuedBeforeRotation(payload: string) {
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
    return isAttributionCookie(parsed) && issuedBeforeRotation(parsed.issuedAt);
  } catch {
    return false;
  }
}

function isAttributionCookie(value: unknown): value is AttributionCookie {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Partial<AttributionCookie>;
  return (
    Object.keys(value).length === 3 &&
    typeof candidate.clickId === "string" &&
    ATTRIBUTION_ID_PATTERN.test(candidate.clickId) &&
    typeof candidate.visitorId === "string" &&
    ATTRIBUTION_VISITOR_PATTERN.test(candidate.visitorId) &&
    typeof candidate.issuedAt === "number" &&
    Number.isSafeInteger(candidate.issuedAt) &&
    candidate.issuedAt >= 0
  );
}

export function attributionCookieOptions(request: Request) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: new URL(request.url).protocol === "https:",
    path: "/",
    maxAge: ATTRIBUTION_TTL_SECONDS,
  };
}

/**
 * Resolves referral evidence in a deliberate order. An explicitly supplied,
 * unknown query code is terminal: it cannot silently revive an older cookie.
 */
export async function resolveReferral(input: {
  vendorId: string;
  queryCode?: string | null;
  legacyCode?: string | null;
  cookie: AttributionCookie | null;
  now?: Date;
}): Promise<ReferralResolution | null> {
  const queryCode = normalizeReferralCode(input.queryCode);
  if (queryCode) return findActiveAffiliate(input.vendorId, queryCode, "query", null);

  if (input.cookie) {
    const minCreatedAt = new Date((input.now ?? new Date()).getTime() - ATTRIBUTION_TTL_SECONDS * 1000);
    const click = await getDb().affiliateClick.findFirst({
      where: {
        id: input.cookie.clickId,
        vendorId: input.vendorId,
        visitorId: input.cookie.visitorId,
        createdAt: { gte: minCreatedAt },
      },
      select: { referralCode: true, affiliateId: true },
    });
    if (click?.referralCode && click.affiliateId) {
      return {
        code: click.referralCode,
        affiliateId: click.affiliateId,
        visitorId: input.cookie.visitorId,
        clickId: input.cookie.clickId,
        source: "cookie",
      };
    }
  }

  const legacyCode = normalizeReferralCode(input.legacyCode);
  return legacyCode ? findActiveAffiliate(input.vendorId, legacyCode, "legacy", null) : null;
}

/**
 * All ownership is loaded from the resolved page, team hierarchy, and webinar.
 * Client input may choose a public page slug and a referral clue, never an owner.
 *
 * Owner rule 2026-12-29 (A22-04): the page counts for its own promoter. Only
 * a `?ref=` in the address of this very request may name another member; an
 * older click cookie or a code in the request body does not.
 */
export async function resolveTeamFunnelAttribution(input: {
  vendorId: string;
  liveId: string | null;
  sourcePageSlug: string | null;
  referral: ReferralResolution | null;
  liveShareCode?: string | null;
  now?: Date;
}): Promise<TeamFunnelAttribution | null> {
  if (!input.liveId) return null;
  if (input.liveShareCode !== undefined && input.liveShareCode !== null) {
    return resolveTeamFunnelLiveShare({
      vendorId: input.vendorId,
      liveId: input.liveId,
      shareCode: input.liveShareCode,
      now: input.now,
    });
  }
  if (!input.sourcePageSlug) return null;

  const db = getDb();
  const page = await db.partnerFunnelPage.findFirst({
    where: { vendorId: input.vendorId, liveId: input.liveId, slug: input.sourcePageSlug },
    select: {
      id: true,
      teamId: true,
      templateVersionId: true,
      promoterMembershipId: true,
      contentOwnerMembershipId: true,
      sharing: { select: { accessMode: true, isEnabled: true, expiresAt: true } },
    },
  });
  if (!page) return null;
  if (!isOpenlyShared(page.sharing, input.now)) return null;

  const [live, memberships, relationships] = await Promise.all([
    db.live.findFirst({
      where: { id: input.liveId, vendorId: input.vendorId, teamId: page.teamId },
      select: { seminarOwnerMembershipId: true },
    }),
    db.teamMembership.findMany({
      where: {
        vendorId: input.vendorId,
        teamId: page.teamId,
        status: "ACTIVE",
        leftAt: null,
        vendorMember: {
          status: "active",
          deactivatedAt: null,
          user: { status: "active" },
        },
      },
      select: { id: true, affiliateId: true },
    }),
    db.teamMembershipRelationship.findMany({
      where: { teamId: page.teamId, endedAt: null },
      select: { uplineMembershipId: true, downlineMembershipId: true },
    }),
  ]);
  if (!live) return null;

  const activeMembershipIds = new Set(memberships.map((membership) => membership.id));
  if (!activeMembershipIds.has(page.promoterMembershipId) || !activeMembershipIds.has(page.contentOwnerMembershipId)) return null;

  const referredMember = input.referral
    ? memberships.find((membership) => membership.affiliateId === input.referral?.affiliateId)?.id ?? null
    : null;
  const referralPromoter = input.referral?.source === "query" || referredMember === page.promoterMembershipId ? referredMember : null;
  const promoterMembershipId = referralPromoter ?? page.promoterMembershipId;
  const leaderMembershipId = resolveLeader(promoterMembershipId, relationships);
  const webinarOwnerMembershipId = live.seminarOwnerMembershipId && activeMembershipIds.has(live.seminarOwnerMembershipId)
    ? live.seminarOwnerMembershipId
    : null;

  return {
    vendorId: input.vendorId,
    teamId: page.teamId,
    sourcePageId: page.id,
    templateVersionId: page.templateVersionId,
    promoterMembershipId,
    leadOwnerMembershipId: promoterMembershipId,
    leaderMembershipId,
    contentOwnerMembershipId: page.contentOwnerMembershipId,
    webinarOwnerMembershipId,
    referralCode: referralPromoter ? input.referral?.code ?? null : null,
    source: referralPromoter ? "REFERRAL" : "EXISTING_OWNER",
  };
}

/** The promo page can be opened by anyone right now. */
export function isOpenlyShared(sharing: { accessMode: string; isEnabled: boolean; expiresAt: Date | null } | null, now = new Date()) {
  return Boolean(sharing && sharing.accessMode === "PUBLIC" && sharing.isEnabled && (!sharing.expiresAt || sharing.expiresAt > now));
}

export async function recordClickAttribution(affiliateClickId: string, attribution: TeamFunnelAttribution | null) {
  if (!attribution) return;
  await getDb().teamClickAttribution.upsert({
    where: { vendorId_affiliateClickId: { vendorId: attributionVendorId(attribution), affiliateClickId } },
    create: clickAttributionData(affiliateClickId, attribution),
    update: {},
  });
}

export async function recordLeadAttribution(formSubmissionId: string, attribution: TeamFunnelAttribution | null) {
  if (!attribution) return;
  await getDb().teamLeadAttribution.upsert({
    where: { formSubmissionId },
    create: leadAttributionData(formSubmissionId, attribution),
    update: {},
  });
}

function attributionVendorId(attribution: TeamFunnelAttribution) {
  return attribution.vendorId;
}

function clickAttributionData(affiliateClickId: string, attribution: TeamFunnelAttribution) {
  return {
    vendorId: attributionVendorId(attribution),
    teamId: attribution.teamId,
    affiliateClickId,
    pageId: attribution.sourcePageId,
    leaderMembershipId: attribution.leaderMembershipId,
    promoterMembershipId: attribution.promoterMembershipId,
    contentOwnerMembershipId: attribution.contentOwnerMembershipId,
    seminarOwnerMembershipId: attribution.webinarOwnerMembershipId,
    source: attribution.source,
    referralCode: attribution.referralCode,
  };
}

function leadAttributionData(formSubmissionId: string, attribution: TeamFunnelAttribution) {
  return {
    vendorId: attributionVendorId(attribution),
    teamId: attribution.teamId,
    formSubmissionId,
    pageId: attribution.sourcePageId,
    leaderMembershipId: attribution.leaderMembershipId,
    promoterMembershipId: attribution.promoterMembershipId,
    contentOwnerMembershipId: attribution.contentOwnerMembershipId,
    seminarOwnerMembershipId: attribution.webinarOwnerMembershipId,
    source: attribution.source,
    referralCode: attribution.referralCode,
  };
}

async function findActiveAffiliate(vendorId: string, code: string, source: ReferralResolution["source"], visitorId: string | null) {
  const affiliate = await getDb().affiliate.findFirst({
    where: { vendorId, code, isActive: true },
    select: { id: true },
  });
  return affiliate ? { code, affiliateId: affiliate.id, source, visitorId, clickId: null } : null;
}

function resolveLeader(promoterId: string, relationships: readonly { uplineMembershipId: string; downlineMembershipId: string }[]) {
  const uplines = new Map(relationships.map((relationship) => [relationship.downlineMembershipId, relationship.uplineMembershipId]));
  const seen = new Set<string>();
  let leader = promoterId;
  while (uplines.has(leader) && !seen.has(leader)) {
    seen.add(leader);
    leader = uplines.get(leader)!;
  }
  return leader;
}

function readCookie(cookieHeader: string | null, name: string) {
  if (!cookieHeader) return null;
  const prefix = `${name}=`;
  const part = cookieHeader.split(";").map((item) => item.trim()).find((item) => item.startsWith(prefix));
  if (!part) return null;
  try {
    return decodeURIComponent(part.slice(prefix.length));
  } catch {
    return null;
  }
}
