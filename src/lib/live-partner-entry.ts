import type { Prisma } from "@prisma/client";
import { getDb } from "@/lib/db";
import { verifyFormSubmissionChatSessionToken } from "@/lib/form-submission-chat-session";
import { livePartnerHintSubmissionId } from "@/lib/live-attendance-cookie";
import { registrationSessionTokenFromCookieHeader } from "@/lib/live-fixed-sessions-store";
import { allowsLegacyAffiliateAttribution } from "@/lib/live-quota-policy";
import {
  ATTRIBUTION_TTL_SECONDS,
  attributionCookieFromRequest,
  registrationEntryFromRequest,
  isDownlineAttribution,
  resolveReferral,
  resolveTeamFunnelAttribution,
  visitorIdFromRequest,
  type TeamFunnelAttribution,
} from "@/lib/team-funnel-attribution";
import { resolveTeamFunnelLiveShareOfPromoter } from "@/lib/team-funnel-live-sharing";
import { SERVER_CLOCK_SKEW_MS } from "@/lib/server-clock-skew";

/**
 * Which downline a live-room viewer counts for (A21-09), so that the product
 * button and the commission always name the same person. It follows the order
 * a checkout credits the sale (docs/domain-workflows.md「最後從誰的頁面報名就算誰的業績」):
 *
 * 1. the signed registration cookie: the downline stored with that VERIFIED
 *    registration, or of a newer registration in this browser
 *    (newerRegistrationEntry). The payment webhook credits it before any click;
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
type EntryClick = { kind: "keep"; clickId: string | null; affiliateId: string | null } | { kind: "record"; attribution: TeamFunnelAttribution; affiliateId: string | null };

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

const LEAD_SELECT = { ...RECORD_SELECT, attributedAt: true } as const satisfies Prisma.TeamLeadAttributionSelect;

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
 * Only the room qualifies (liveRoomUrlFromRequest): a direct visit there cleared any older click, which
 * other pages carrying the same form do not promise.
 */
export async function roomRegistrationCredit(room: URL, input: CreditScope) {
  const clue = { sourcePageSlug: room.searchParams.get("sourcePage")?.toLowerCase() || null, liveShareCode: null, referralCode: room.searchParams.get("ref") };
  return entryCredit({ ...input, ...clue }, false);
}

/**
 * What becomes of the attribution cookie when a registrant comes back without
 * a clue in the URL (cookies 1 and 4 only): a click for the registration's
 * downline and that downline's affiliate, the click it already names, or
 * nothing.
 *
 * Coming back is no new entry, so the newest entry with a clue keeps the
 * affiliate commission while it still counts, also when it was somebody
 * else's. The registration was an entry itself: only a click made after it is
 * newer, by the times the server stored. Opening a personal watch link is a new one (watchLinkStartsNewEntry).
 *
 * A registration on the promo page itself stores no referral code, while the
 * live link of that page carries the downline's. The downline's affiliate
 * bound now therefore takes the click, so both ways in earn the same.
 */
export async function registrationClick(input: CreditScope): Promise<EntryClick | { kind: "clear" }> {
  const record = await returningLead(input);
  const credit = record ? await creditFromRecord(record, input) : null;
  const click = await currentClick(input);
  const isNewer = click && !(record && click.createdAt <= record.attributedAt);
  if (isNewer && await stillCounts(click, credit, input)) return { kind: "keep", clickId: click.id, affiliateId: click.affiliateId };
  if (!credit) return { kind: "clear" };
  return clickFor(credit, click, input.quotaPolicy);
}

/** The click that stands for this credit and its downline's affiliate, unless the browser's current one already does. */
async function clickFor(credit: TeamFunnelAttribution, click: CurrentClick | null, quotaPolicy: unknown): Promise<EntryClick> {
  const affiliate = credit.referralCode || allowsLegacyAffiliateAttribution(quotaPolicy) ? await boundAffiliate(credit) : null;
  const attribution: TeamFunnelAttribution = affiliate ? { ...credit, referralCode: affiliate.code, source: "REFERRAL" } : credit;
  const affiliateId = affiliate?.id ?? null;
  return names(click, attribution, affiliateId) ? { kind: "keep", clickId: click?.id ?? null, affiliateId } : { kind: "record", attribution, affiliateId };
}

/**
 * A22-04: registering is an entry of its own. The click cookie of this browser
 * must name whoever the registration counts for, not the link opened before it.
 */
export async function registeredEntryClick(credit: TeamFunnelAttribution, input: CreditScope): Promise<EntryClick> {
  return clickFor(credit, await currentClick(input), input.quotaPolicy);
}

/**
 * A22-04: the affiliate a checkout freezes for the downline of the buyer's
 * registration: the account bound to that member now, both active, where the
 * Live allows affiliate codes. Null means nobody earns the commission.
 */
export async function registrationAffiliate(lead: { vendorId: string; teamId: string; promoterMembershipId: string }, quotaPolicy: unknown) {
  if (!allowsLegacyAffiliateAttribution(quotaPolicy)) return null;
  const { vendorId, teamId, promoterMembershipId } = lead;
  const membership = await getDb().teamMembership.findFirst({
    where: { id: promoterMembershipId, vendorId, teamId, status: "ACTIVE", leftAt: null, affiliate: { is: { vendorId, isActive: true } } },
    select: { affiliate: { select: { id: true, code: true } } },
  });
  return membership?.affiliate ?? null;
}

/** The click still earns its affiliate the commission, or still credits a member other than the registration's. */
async function stillCounts({ affiliate, teamAttribution }: CurrentClick, registered: TeamFunnelAttribution | null, input: CreditScope) {
  if (teamAttribution && !await creditFromRecord(teamAttribution, input)) return false;
  if (affiliate?.isActive && (teamAttribution?.referralCode || allowsLegacyAffiliateAttribution(input.quotaPolicy))) return true;
  return Boolean(teamAttribution && teamAttribution.promoterMembershipId !== registered?.promoterMembershipId);
}

/**
 * A personal watch link brings the viewer in through the registration's
 * downline, so it ends an earlier entry through anybody else. The same
 * downline's own click stays and is not counted twice.
 */
export async function watchLinkStartsNewEntry(input: Scope, lead: { teamId: string; promoterMembershipId: string }) {
  const click = await currentClick(input);
  if (!click) return false;
  if (click.teamAttribution?.promoterMembershipId !== lead.promoterMembershipId) return true;
  return click.affiliateId !== null && (await boundAffiliate({ vendorId: input.vendorId, ...lead }))?.id !== click.affiliateId;
}

/** The attribution cookie already names a click of this entry, so another one would count the same viewer twice. */
export async function isCurrentClick(input: Scope, attribution: TeamFunnelAttribution, affiliateId: string | null) {
  return names(await currentClick(input), attribution, affiliateId);
}

function names(click: CurrentClick | null, attribution: TeamFunnelAttribution, affiliateId: string | null) {
  return click?.teamAttribution?.promoterMembershipId === attribution.promoterMembershipId
    && click.teamAttribution.pageId === attribution.sourcePageId
    && click.affiliateId === affiliateId;
}

/** Active, of the same vendor, and bound to this very membership now: the source of the promo page's own `ref`. */
async function boundAffiliate({ vendorId, teamId, promoterMembershipId }: Pick<TeamFunnelAttribution, "vendorId" | "teamId" | "promoterMembershipId">) {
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
    select: { liveId: true, teamAttribution: { select: LEAD_SELECT } },
  });
  if (!submission) return null;
  const record = submission.teamAttribution?.vendorId === vendorId ? submission.teamAttribution : null;
  const newer = record ? await newerRegistrationEntry({ vendorId, cookieHeader, now }, record) : null;
  return newer ? { liveId: newer.liveId, record: newer.record } : { liveId: submission.liveId, record };
}

/**
 * A22-04: whoever a viewer registered with last gets the sale. The lead of a
 * verified registration is written once, so a later registration through
 * somebody else (the same e-mail again, or another Live not verified yet) is
 * told by the click it left in this browser. Null while the lead is still the
 * newest, or names the same downline.
 *
 * Its 30 days count from the registration (the cookie's signed `issuedAt`),
 * not from the click it kept, which may be older. A funnel checkout passes its
 * sales project: a registration for another project's Live does not count there.
 */
export async function newerRegistrationEntry(
  { vendorId, cookieHeader, now = new Date() }: Omit<Scope, "liveId">,
  lead: { teamId: string; promoterMembershipId: string; attributedAt: Date },
  { projectId }: { projectId?: string | null } = {},
) {
  const request = new Request("https://viewer.invalid/", { headers: { cookie: cookieHeader ?? "" } });
  const entry = registrationEntryFromRequest(request, now.getTime());
  if (!entry || entry.visitorId !== visitorIdFromRequest(request) || entry.issuedAt <= lead.attributedAt.getTime()) return null;
  const click = await getDb().affiliateClick.findFirst({
    where: {
      id: entry.clickId, vendorId, visitorId: entry.visitorId,
      createdAt: { lte: new Date(entry.issuedAt + SERVER_CLOCK_SKEW_MS) },
      ...(projectId !== undefined ? { live: { is: { projectId } } } : {}),
    },
    select: { id: true, liveId: true, affiliateId: true, live: { select: { quotaPolicy: true } }, teamAttribution: { select: RECORD_SELECT } },
  });
  const record = click?.teamAttribution;
  if (!record || record.vendorId !== vendorId || (record.teamId === lead.teamId && record.promoterMembershipId === lead.promoterMembershipId)) return null;
  return { clickId: click.id, liveId: click.liveId, affiliateId: click.affiliateId, quotaPolicy: click.live?.quotaPolicy, record: { ...record, attributedAt: new Date(entry.issuedAt) } };
}

async function watchLinkLead({ vendorId, liveId, cookieHeader, now = new Date() }: Scope) {
  const submissionId = livePartnerHintSubmissionId(cookieHeader, { vendorId, liveId, now });
  if (!submissionId) return null;
  const submission = await getDb().formSubmission.findFirst({
    where: { id: submissionId, liveId, verificationStatus: "VERIFIED", form: { vendorId }, live: { is: { vendorId } } },
    select: { teamAttribution: { select: LEAD_SELECT } },
  });
  return submission?.teamAttribution?.vendorId === vendorId ? submission.teamAttribution : null;
}

type CurrentClick = NonNullable<Awaited<ReturnType<typeof currentClick>>>;

/** The team a click of this Live counts for. */
async function clickRecord(input: Scope) {
  return (await currentClick(input))?.teamAttribution ?? null;
}

/** The click the attribution cookie names, when it was made for this Live; with or without a team. */
async function currentClick({ vendorId, liveId, cookieHeader, now = new Date() }: Scope) {
  if (!cookieHeader) return null;
  const request = new Request("https://viewer.invalid/", { headers: { cookie: cookieHeader } });
  const cookie = attributionCookieFromRequest(request, now.getTime());
  if (!cookie || cookie.visitorId !== visitorIdFromRequest(request)) return null;
  return getDb().affiliateClick.findFirst({
    where: { id: cookie.clickId, vendorId, liveId, visitorId: cookie.visitorId, createdAt: { gte: new Date(now.getTime() - ATTRIBUTION_TTL_SECONDS * 1_000) } },
    select: { id: true, createdAt: true, affiliateId: true, affiliate: { select: { isActive: true } }, teamAttribution: { select: RECORD_SELECT } },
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
  let share: TeamFunnelAttribution | null = null;
  if (record.page.promoterMembershipId !== record.promoterMembershipId && await hasShareLink(record, input)) {
    share = await resolveTeamFunnelLiveShareOfPromoter({ ...scope, promoterMembershipId: record.promoterMembershipId });
    if (!share) return null;
  }
  const attribution = share?.sourcePageId === record.pageId
    ? share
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
 * downline was ever given a share link for this Live, that link must be valid
 * now: otherwise a stopped share would live on as a page visit. While it is
 * valid, a record of a page the link does not name came from the code.
 */
async function hasShareLink({ promoterMembershipId }: AttributionRecord, { vendorId, liveId }: Scope) {
  return await getDb().partnerLiveShare.count({ where: { vendorId, liveId, promoterMembershipId } }) > 0;
}

async function referralFor({ vendorId, quotaPolicy }: CreditScope, code: string | null) {
  return code && allowsLegacyAffiliateAttribution(quotaPolicy)
    ? resolveReferral({ vendorId, queryCode: code, cookie: null })
    : null;
}
