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

export type LivePartnerCredit = {
  attribution: TeamFunnelAttribution;
  /** Brought in by a Live share link, which names the sharer's page instead of the downline's own. */
  viaShare: boolean;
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

type AttributionRecord = Prisma.TeamLeadAttributionGetPayload<{ select: typeof RECORD_SELECT }>;

export async function resolveLivePartnerCredit(input: CreditScope & LivePartnerClue): Promise<LivePartnerCredit | null> {
  const lead = await registrationLead(input);
  if (lead?.liveId === input.liveId) return creditFromRecord(lead.record, input);
  const entry = await entryCredit(input);
  // The sale would still go to the downline of the other Live's registration.
  return lead && entry?.attribution.promoterMembershipId !== lead.record.promoterMembershipId ? null : entry;
}

async function entryCredit(input: CreditScope & LivePartnerClue) {
  // A clue in the URL is final: when it is no longer valid, nothing older takes its place.
  if (input.liveShareCode || input.sourcePageSlug || input.referralCode) return creditFromClue(input);
  const record = await clickRecord(input) ?? await watchLinkLead(input);
  return record ? creditFromRecord(record, input) : null;
}

/**
 * The downline the room records a click for when a registrant comes back
 * without a clue in the URL (cookies 1 and 4 only), and whether the current
 * attribution cookie already counts for the same entry.
 */
export async function registrationClickCredit(input: CreditScope) {
  const lead = await registrationLead(input);
  const record = lead?.liveId === input.liveId ? lead.record : await watchLinkLead(input);
  const attribution = record ? (await creditFromRecord(record, input))?.attribution ?? null : null;
  const current = attribution ? await clickRecord(input) : null;
  return {
    attribution,
    alreadyRecorded: Boolean(attribution && current?.promoterMembershipId === attribution.promoterMembershipId && current.pageId === attribution.sourcePageId),
  };
}

/**
 * What the room needs to know about the viewer's own cookies: whether asking
 * for a downline destination can lead anywhere without a clue in the URL.
 * Yes/no only, and nothing is read for a viewer without those cookies.
 */
export async function readLivePartnerRecords(input: Scope) {
  const [lead, click] = await Promise.all([registrationLead(input), clickRecord(input)]);
  const registered = lead?.liveId === input.liveId ? lead.record : await watchLinkLead(input);
  return {
    ...(registered && isDownlineAttribution(registered) ? { registration: true as const } : {}),
    ...(click && isDownlineAttribution(click) ? { click: true as const } : {}),
  };
}

/** The checkout's own rule for the registration it carries (verifiedLiveRegistrationFromRequest). */
async function registrationLead({ vendorId, cookieHeader, now = new Date() }: Scope) {
  const token = registrationSessionTokenFromCookieHeader(cookieHeader);
  const claim = token ? verifyFormSubmissionChatSessionToken(token, now) : null;
  if (!claim) return null;
  const submission = await getDb().formSubmission.findFirst({
    where: { id: claim.submissionId, verificationStatus: "VERIFIED", form: { vendorId }, live: { is: { vendorId } } },
    select: { liveId: true, teamAttribution: { select: RECORD_SELECT } },
  });
  const record = submission?.teamAttribution;
  return record?.vendorId === vendorId ? { liveId: submission!.liveId, record } : null;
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
    select: RECORD_SELECT,
  });
}

async function creditFromClue(input: CreditScope & LivePartnerClue): Promise<LivePartnerCredit | null> {
  const attribution = await resolveTeamFunnelAttribution({
    vendorId: input.vendorId,
    liveId: input.liveId,
    sourcePageSlug: input.sourcePageSlug,
    liveShareCode: input.liveShareCode,
    referral: input.liveShareCode ? null : await referralFor(input, input.referralCode),
    now: input.now,
  });
  return attribution && { attribution, viaShare: Boolean(input.liveShareCode) };
}

/** Resolves the recorded entry again as if it were made now; the same downline must come out. */
async function creditFromRecord(record: AttributionRecord, input: CreditScope): Promise<LivePartnerCredit | null> {
  if (!record.pageId || !record.page) return null;
  const scope = { vendorId: input.vendorId, liveId: input.liveId, now: input.now };
  // A share link names the sharer's page; every other entry names the downline's own page.
  const viaShare = record.page.promoterMembershipId !== record.promoterMembershipId;
  const attribution = viaShare
    ? await resolveTeamFunnelLiveShareOfPromoter({ ...scope, sourcePageId: record.pageId, promoterMembershipId: record.promoterMembershipId })
    : await resolveTeamFunnelAttribution({
        ...scope,
        sourcePageSlug: record.page.slug,
        referral: record.source === "REFERRAL" ? await referralFor(input, record.referralCode) : null,
      });
  return attribution?.teamId === record.teamId && attribution.promoterMembershipId === record.promoterMembershipId
    ? { attribution, viaShare }
    : null;
}

async function referralFor({ vendorId, quotaPolicy }: CreditScope, code: string | null) {
  return code && allowsLegacyAffiliateAttribution(quotaPolicy)
    ? resolveReferral({ vendorId, queryCode: code, cookie: null })
    : null;
}
