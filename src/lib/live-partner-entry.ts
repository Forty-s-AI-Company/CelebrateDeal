import type { Prisma } from "@prisma/client";
import { getDb } from "@/lib/db";
import { verifyFormSubmissionChatSessionToken } from "@/lib/form-submission-chat-session";
import { livePartnerHintSubmissionId } from "@/lib/live-attendance-cookie";
import { registrationSessionTokenFromCookieHeader } from "@/lib/live-fixed-sessions-store";
import { allowsLegacyAffiliateAttribution } from "@/lib/live-quota-policy";
import {
  ATTRIBUTION_TTL_SECONDS,
  attributionCookieFromRequest,
  isDownlineAttribution,
  liveRoomUrlFromRequest,
  resolveReferral,
  resolveTeamFunnelAttribution,
  visitorIdFromRequest,
  type TeamFunnelAttribution,
} from "@/lib/team-funnel-attribution";
import { resolveTeamFunnelLiveShareOfPromoter } from "@/lib/team-funnel-live-sharing";

/**
 * Which downline a live-room viewer counts for (A21-09), so that the product
 * button and the commission always name the same person. It follows the order
 * a checkout credits the sale (docs/domain-workflows.md「名單優先於點擊」):
 *
 * 1. the signed registration cookie: the downline stored with that VERIFIED
 *    registration. The payment webhook credits it before any click;
 * 2. the clue in the page URL (promo page or share code), which the page also
 *    records as the viewer's newest click;
 * 3. the click in the signed attribution cookie: what is left of an earlier
 *    clue after a reload (the share code is removed from the URL on purpose);
 * 4. the partner-hint cookie of a personal watch link: the downline stored
 *    with the registration the link names. It is no registrant identity, so a
 *    checkout cannot see it; the room records a click for it (3) instead.
 *
 * The partner hint is not used once this browser holds a verified registration
 * for the Live: somebody else may have opened the link before.
 *
 * A record is only evidence of who brought the viewer in. Whether that
 * downline may still be served is decided now, by the same resolvers a new
 * clue goes through: a closed page, a revoked share, a member who left or a
 * Live of another team gives nobody, and the upline's link is used.
 */

export type LivePartnerClue = {
  sourcePageSlug: string | null;
  liveShareCode: string | null;
  referralCode: string | null;
};

type Scope = { vendorId: string; liveId: string; cookieHeader: string | null; now?: Date };
type CreditScope = Scope & { quotaPolicy: unknown };

const RECORD_SELECT = {
  vendorId: true,
  teamId: true,
  pageId: true,
  promoterMembershipId: true,
  contentOwnerMembershipId: true,
  source: true,
  referralCode: true,
  page: { select: { slug: true, promoterMembershipId: true } },
} as const satisfies Prisma.TeamLeadAttributionSelect & Prisma.TeamClickAttributionSelect;

const CLICK_SELECT = { ...RECORD_SELECT, affiliateClick: { select: { affiliateId: true } } } as const satisfies Prisma.TeamClickAttributionSelect;

type AttributionRecord = Prisma.TeamLeadAttributionGetPayload<{ select: typeof RECORD_SELECT }>;

export async function resolveLivePartnerCredit(input: CreditScope & LivePartnerClue): Promise<TeamFunnelAttribution | null> {
  const lead = await registrationLead(input);
  const registeredHere = lead?.liveId === input.liveId;
  if (registeredHere && lead?.record) return creditFromRecord(lead.record, input);
  const entry = await entryCredit(input, !registeredHere);
  // The sale would still go to the downline of the other Live's registration.
  return lead?.record && entry?.promoterMembershipId !== lead.record.promoterMembershipId ? null : entry;
}

async function entryCredit(input: CreditScope & LivePartnerClue, usesWatchLink: boolean) {
  // A clue in the URL is final: when it is no longer valid, nothing older takes its place.
  if (input.liveShareCode || input.sourcePageSlug || input.referralCode) return creditFromClue(input);
  const record = await clickRecord(input) ?? (usesWatchLink ? await watchLinkLead(input) : null);
  return record ? creditFromRecord(record, input) : null;
}

/**
 * The downline of a registration made with the form inside the live room.
 * The room's URL (the Referer) no longer has the share code, so the entry is
 * the promo page still in it or else the signed click this visit recorded.
 * Only the room qualifies: a direct visit there cleared any older click, which
 * other pages carrying the same form do not promise.
 */
export async function roomRegistrationCredit(request: Request, input: Omit<CreditScope, "cookieHeader"> & { liveSlug: string }) {
  const room = liveRoomUrlFromRequest(request, input.liveSlug);
  if (!room) return null;
  const clue = { sourcePageSlug: room.searchParams.get("sourcePage")?.toLowerCase() || null, liveShareCode: null, referralCode: room.searchParams.get("ref") };
  return entryCredit({ ...input, ...clue, cookieHeader: request.headers.get("cookie") }, false);
}

/**
 * The downline the room records a click for when a registrant comes back
 * without a clue in the URL (cookies 1 and 4 only), the affiliate the click
 * belongs to, and whether the current attribution cookie already counts for
 * the same entry.
 *
 * A registration on the promo page itself stores no referral code, while the
 * live link of that page carries the downline's. The downline's affiliate
 * bound now therefore takes the click, so both ways in earn the same.
 */
export async function registrationClickCredit(input: CreditScope) {
  const record = await returningLead(input);
  const credit = record ? await creditFromRecord(record, input) : null;
  if (!credit) return { attribution: null, affiliateId: null, alreadyRecorded: false };
  const affiliate = credit.referralCode || allowsLegacyAffiliateAttribution(input.quotaPolicy) ? await boundAffiliate(credit) : null;
  const attribution: TeamFunnelAttribution = affiliate ? { ...credit, referralCode: affiliate.code, source: "REFERRAL" } : credit;
  const affiliateId = affiliate?.id ?? null;
  return { attribution, affiliateId, alreadyRecorded: await isCurrentClick(input, attribution, affiliateId) };
}

/** The attribution cookie already names a click of this entry, so another one would count the same viewer twice. */
export async function isCurrentClick(input: Scope, attribution: TeamFunnelAttribution, affiliateId: string | null) {
  const current = await clickRecord(input);
  return current?.promoterMembershipId === attribution.promoterMembershipId
    && current.pageId === attribution.sourcePageId
    && current.affiliateClick.affiliateId === affiliateId;
}

/** Active, of the same vendor, and bound to this very membership now: the source of the promo page's own `ref`. */
async function boundAffiliate({ vendorId, teamId, promoterMembershipId }: TeamFunnelAttribution) {
  const membership = await getDb().teamMembership.findFirst({
    where: { id: promoterMembershipId, vendorId, teamId, affiliate: { is: { vendorId, isActive: true } } },
    select: { affiliate: { select: { id: true, code: true } } },
  });
  return membership?.affiliate ?? null;
}

/**
 * What the room needs to know about the viewer's own cookies: whether asking
 * for a downline destination can lead anywhere without a clue in the URL.
 * Yes/no only, and nothing is read for a viewer without those cookies.
 */
export async function readLivePartnerRecords(input: Scope) {
  const [registered, click] = await Promise.all([returningLead(input), clickRecord(input)]);
  return {
    ...(registered && isDownlineAttribution(registered) ? { registration: true as const } : {}),
    ...(click && isDownlineAttribution(click) ? { click: true as const } : {}),
  };
}

/** The attribution of the registration this browser came back with: its own for this Live, else the watch link's. */
async function returningLead(input: Scope) {
  const lead = await registrationLead(input);
  return lead?.liveId === input.liveId ? lead.record : watchLinkLead(input);
}

/**
 * The checkout's own rule for the registration it carries
 * (verifiedLiveRegistrationFromRequest). `record` is null when no downline or
 * upline page brought that registration in.
 */
async function registrationLead({ vendorId, cookieHeader, now = new Date() }: Scope) {
  const token = registrationSessionTokenFromCookieHeader(cookieHeader);
  const claim = token ? verifyFormSubmissionChatSessionToken(token, now) : null;
  if (!claim) return null;
  const submission = await getDb().formSubmission.findFirst({
    where: { id: claim.submissionId, verificationStatus: "VERIFIED", form: { vendorId }, live: { is: { vendorId } } },
    select: { liveId: true, teamAttribution: { select: RECORD_SELECT } },
  });
  if (!submission) return null;
  return { liveId: submission.liveId, record: submission.teamAttribution?.vendorId === vendorId ? submission.teamAttribution : null };
}

async function watchLinkLead({ vendorId, liveId, cookieHeader, now = new Date() }: Scope) {
  const submissionId = livePartnerHintSubmissionId(cookieHeader, { vendorId, liveId, now });
  if (!submissionId) return null;
  const submission = await getDb().formSubmission.findFirst({
    where: { id: submissionId, liveId, verificationStatus: "VERIFIED", form: { vendorId }, live: { is: { vendorId } } },
    select: { teamAttribution: { select: RECORD_SELECT } },
  });
  return submission?.teamAttribution?.vendorId === vendorId ? submission.teamAttribution : null;
}

/** The team click the attribution cookie names, when it was made for this Live. */
async function clickRecord({ vendorId, liveId, cookieHeader, now = new Date() }: Scope) {
  if (!cookieHeader) return null;
  const request = new Request("https://viewer.invalid/", { headers: { cookie: cookieHeader } });
  const cookie = attributionCookieFromRequest(request, now.getTime());
  if (!cookie || cookie.visitorId !== visitorIdFromRequest(request)) return null;
  return getDb().teamClickAttribution.findFirst({
    where: {
      vendorId,
      affiliateClickId: cookie.clickId,
      affiliateClick: { liveId, visitorId: cookie.visitorId, createdAt: { gte: new Date(now.getTime() - ATTRIBUTION_TTL_SECONDS * 1_000) } },
    },
    select: CLICK_SELECT,
  });
}

async function creditFromClue(input: CreditScope & LivePartnerClue) {
  return resolveTeamFunnelAttribution({
    vendorId: input.vendorId,
    liveId: input.liveId,
    sourcePageSlug: input.sourcePageSlug,
    liveShareCode: input.liveShareCode,
    referral: input.liveShareCode ? null : await referralFor(input, input.referralCode),
    now: input.now,
  });
}

/** Resolves the recorded entry again as if it were made now; the same downline must come out. */
async function creditFromRecord(record: AttributionRecord, input: CreditScope): Promise<TeamFunnelAttribution | null> {
  if (!record.pageId || !record.page) return null;
  const scope = { vendorId: input.vendorId, liveId: input.liveId, now: input.now };
  const attribution = record.page.promoterMembershipId !== record.promoterMembershipId && await hasShareLink(record, input)
    ? await resolveTeamFunnelLiveShareOfPromoter({ ...scope, sourcePageId: record.pageId, promoterMembershipId: record.promoterMembershipId })
    : await resolveTeamFunnelAttribution({
        ...scope,
        sourcePageSlug: record.page.slug,
        referral: record.source === "REFERRAL" ? await referralFor(input, record.referralCode) : null,
      });
  return attribution?.teamId === record.teamId && attribution.promoterMembershipId === record.promoterMembershipId ? attribution : null;
}

/**
 * On another member's page a record comes from a share link or from the
 * downline's code in that page's URL, and does not say which. Once the
 * downline was ever given a share link for this Live, its rules decide:
 * otherwise a stopped share would live on as a page visit.
 */
async function hasShareLink({ promoterMembershipId }: AttributionRecord, { vendorId, liveId }: Scope) {
  return await getDb().partnerLiveShare.count({ where: { vendorId, liveId, promoterMembershipId } }) > 0;
}

async function referralFor({ vendorId, quotaPolicy }: CreditScope, code: string | null) {
  return code && allowsLegacyAffiliateAttribution(quotaPolicy)
    ? resolveReferral({ vendorId, queryCode: code, cookie: null })
    : null;
}
