import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { readFormDataBody, readJsonBody, requireSameOriginRequest } from "@/lib/api-security";
import { getDb } from "@/lib/db";
import { automationCustomerKeyHash, dispatchAutomationEvent } from "@/lib/automation-workflow";
import { checkRateLimit } from "@/lib/rate-limit";
import { checkRegistrationHuman } from "@/lib/registration-human-check";
import { LIVE_SELECTION_REQUIRED_ERROR, REGISTRATION_VERIFICATION_REQUIRED_ERROR } from "@/lib/registration-submission-client";
import { TURNSTILE_RESPONSE_FIELD } from "@/lib/turnstile-constants";
import {
  attributionCookieFromRequest,
  liveShareCodeFromRequest,
  recordLeadAttribution,
  referralCodeFromRequest,
  resolveReferral,
  resolveTeamFunnelAttribution,
  liveRoomUrlFromRequest,
  sourcePageSlugFromRequest,
  visitorIdFromRequest,
} from "@/lib/team-funnel-attribution";
import {
  HOSTED_FORM_ENTRY,
  parseRegistrationFormFields,
  REGISTRATION_ENTRY_FIELD,
  REGISTRATION_FORM_FIELD_KEY,
  REGISTRATION_FORM_RESERVED_FIELDS,
  REGISTRATION_HONEYPOT_FIELD,
  type RegistrationFormFieldSpec,
} from "@/lib/registration-form-fields";
import { normalizeBlacklistIdentifier } from "@/lib/blacklist-identifiers";
import { normalizeRegistrationUtm, REGISTRATION_UTM_NATIVE_FIELDS, type RegistrationUtm } from "@/lib/registration-utm";
import { allowsLegacyAffiliateAttribution, defaultAffiliateCode } from "@/lib/live-quota-policy";
import { validateRegistrationFormAnswers } from "@/lib/registration-form-answers";
import { ensureFixedSessionAlreadyRegisteredDelivery, ensureFormSubmissionVerificationDelivery } from "@/lib/email-delivery";
import { deliveryIdForStatuses, scheduleImmediateEmailDispatch } from "@/lib/email-delivery-immediate";
import { registeredEntryClick, roomRegistrationCredit } from "@/lib/live-partner-entry";
import { recordEntryClick, stickRegistrationEntry } from "@/lib/attribution-entry-click";
import { captureOperationalError } from "@/lib/monitoring";
import { FORM_SUBMISSION_VERIFICATION_TTL_MS } from "@/lib/form-submission-verification";
import { funnelVisitorIdFromRequest, publishedSinglePageCollectsWithoutLive, resolveTrustedFunnelSubmission } from "@/lib/funnel-runtime";
import {
  createFormSubmissionLineBindingToken,
  FORM_SUBMISSION_LINE_BINDING_COOKIE,
  formSubmissionLineBindingCookieOptions,
} from "@/lib/form-submission-line-binding-session";
import {
  hasPublicRegistrationSession,
  publicRegistrationSessionWhere,
} from "@/lib/public-registration-form";
import { clearRegistrationRetry, registrationRetryResponse, trustedNativeRetryRequest } from "@/lib/registration-form-retry-response";
import type { RegistrationRetryReason } from "@/lib/registration-form-retry";
import { attachRegistrationResult } from "@/lib/registration-submission-receipt";
import { isFixedSessionLive } from "@/lib/live-fixed-sessions";
import {
  claimFixedSessionSeat,
  FIXED_SESSION_LIVE_SELECT,
  lockFixedSessionLive,
  type FixedSessionClaimFailure,
} from "@/lib/live-fixed-sessions-store";
import { holdsRegistrationCookie, resolveRepeatedFixedSessionRegistration } from "@/lib/live-fixed-session-registration";
import { createLiveSessionResultToken, liveSessionResultCookieOptions } from "@/lib/live-session-result";
import { confirmedFixedSession, type ConfirmedFixedSession } from "@/lib/live-fixed-sessions-store";
import { fixedSessionLabel, LIVE_SESSION_RESULT_COOKIE } from "@/lib/live-fixed-sessions";
import { isTransientTransactionConflict, withSerializableRetry } from "@/lib/serializable-retry";
import { isVendorSuspended, type VendorSuspensionState } from "@/lib/vendor-suspension-state";

const FIXED_SESSION_REGISTRATIONS_PER_IP = 5;
const FIXED_SESSION_RATE_WINDOW_MS = 10 * 60_000;

const FORM_SUBMISSION_COOKIE = "celebratedeal_form_submission";
const FORM_SUBMISSION_COOKIE_TTL_SECONDS = 60 * 30;
const SubmissionAnswers = z.record(
  z.string().regex(REGISTRATION_FORM_FIELD_KEY),
  z.string().max(2_000),
).refine((answers) => Object.keys(answers).length <= 32);

const SubmissionPayload = z.object({
  formId: z.string().min(1).max(128),
  landingPageId: z.string().regex(/^[A-Za-z0-9_-]+$/u).max(128).optional(),
  funnelStepId: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,95}$/u).optional(),
  liveId: z.string().min(1).max(128).nullable().optional(),
  /** The chosen 指定場次; required for, and only accepted by, a fixed-session Live. */
  liveSessionId: z.string().regex(/^[A-Za-z0-9_-]+$/u).max(128).nullable().optional(),
  payload: SubmissionAnswers,
  referralCode: z.string().min(1).max(80).nullable().optional(),
  shareCode: z.string().regex(/^tls1\.[A-Za-z0-9_-]{32,155}$/u).max(160).nullable().optional(),
  redirectTo: z.string().max(2_048).optional(),
  /** 訪客自報、不可信；只經 normalizeRegistrationUtm 白名單清理後保存，格式不符時丟棄而不拒絕報名。 */
  utm: z.unknown().optional(),
  /** A7-02: the off-screen honeypot (RegistrationHoneypotField); people leave it empty. */
  [REGISTRATION_HONEYPOT_FIELD]: z.string().max(2_000).optional(),
  /** A20-01: the Turnstile token; a malformed one counts as missing instead of refusing the registration. */
  turnstileToken: z.unknown().optional(),
  /** A21-08: see REGISTRATION_ENTRY_FIELD; any other value counts as no mark. */
  [REGISTRATION_ENTRY_FIELD]: z.unknown().optional(),
});

function stableSubmissionId(formId: string, liveId: string | null, email: string) {
  const digest = createHash("sha256")
    .update(JSON.stringify([formId, liveId, email]))
    .digest("hex")
    .slice(0, 32);
  return `formsub_${digest}`;
}

function isUniqueConflict(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2002";
}

function submissionContactError({
  name,
  email,
  submittedPhone,
  phone,
}: {
  name: string;
  email: string;
  submittedPhone: string | null;
  phone: string | null;
}) {
  if (!z.string().min(1).max(160).safeParse(name).success || !z.string().email().max(320).safeParse(email).success) {
    return "Name and email are required";
  }
  if (submittedPhone && !phone) return "Invalid phone";
  return null;
}

async function resolveSubmissionAttribution({
  request,
  vendorId,
  liveId,
  referralCode,
  liveShareCode,
  liveQuotaPolicy,
  liveSlug,
}: {
  request: Request;
  vendorId: string;
  liveId: string | null;
  liveSlug: string | null;
  referralCode: string | null | undefined;
  liveShareCode: string | null | undefined;
  liveQuotaPolicy: unknown;
}) {
  const parsedAttributionCookie = attributionCookieFromRequest(request);
  const attributionCookie = parsedAttributionCookie && parsedAttributionCookie.visitorId === visitorIdFromRequest(request)
    ? parsedAttributionCookie
    : null;
  const sourcePageSlug = sourcePageSlugFromRequest(request);
  const resolvedLiveShareCode = liveShareCode ?? liveShareCodeFromRequest(request);
  const legacyAffiliateEnabled = !liveId || allowsLegacyAffiliateAttribution(liveQuotaPolicy);
  const defaultReferralCode = legacyAffiliateEnabled && !sourcePageSlug && !resolvedLiveShareCode
    ? defaultAffiliateCode(liveQuotaPolicy)
    : null;
  const referral = await resolveReferral({
    vendorId,
    queryCode: legacyAffiliateEnabled && !resolvedLiveShareCode ? referralCodeFromRequest(request) : null,
    legacyCode: legacyAffiliateEnabled && !resolvedLiveShareCode ? referralCode ?? defaultReferralCode : null,
    cookie: legacyAffiliateEnabled ? attributionCookie : null,
  });
  // A21-09: the live room removes the share code from its URL, so its form relies on the signed click.
  const room = liveId && liveSlug && !resolvedLiveShareCode ? liveRoomUrlFromRequest(request, liveSlug) : null;
  const attribution = room && liveId
    ? await roomRegistrationCredit(room, { vendorId, liveId, quotaPolicy: liveQuotaPolicy, cookieHeader: request.headers.get("cookie") })
    : await resolveTeamFunnelAttribution({
        vendorId,
        liveId,
        sourcePageSlug: resolvedLiveShareCode ? null : sourcePageSlug,
        referral,
        liveShareCode: resolvedLiveShareCode,
      });
  return { referral, attribution, liveShareCode: resolvedLiveShareCode };
}

type RegistrationEntry = {
  request: Request;
  vendorId: string;
  liveId: string | null;
  quotaPolicy: unknown;
  attribution: Awaited<ReturnType<typeof resolveSubmissionAttribution>>["attribution"];
  /** This request creates the registration; false once the e-mail is known. */
  isNew: boolean;
};

/** The browser's own click when it already names the registration's downline, else the click to record. */
function registrationEntryClick({ request, vendorId, liveId, quotaPolicy, attribution }: RegistrationEntry) {
  if (!attribution || !liveId) return null;
  return registeredEntryClick(attribution, { vendorId, liveId, quotaPolicy, cookieHeader: request.headers.get("cookie") });
}

/** The page only: its query can carry a retry token or a share code. */
function registrationPath(request: Request) {
  try {
    return new URL(request.headers.get("referer") ?? "/", request.url).pathname;
  } catch {
    return "/";
  }
}

/**
 * A22-04: the page a viewer registers on is the newest entry, also when the
 * e-mail was registered before. This browser's click then names the page's
 * downline, so click, sale and commission name one person. It happens for
 * every accepted registration alike, so the answer does not tell who brought
 * an e-mail in, and it touches the sender's own browser only: a stored
 * registration changes its source only for its verified registrant.
 *
 * The registration is already stored and answered here, so a failure is
 * reported and never shown to the viewer.
 */
async function withRegistrationEntry(response: NextResponse, submissionId: string, entry: RegistrationEntry) {
  if (response.status >= 400) return response;
  try {
    const outcome = await registrationEntryClick(entry);
    if (!outcome) return response;
    const { request, vendorId } = entry;
    const recorded = outcome.kind === "keep" && outcome.clickId
      ? { clickId: outcome.clickId, visitorId: visitorIdFromRequest(request) }
      : outcome.kind === "record" ? await recordEntryClick(request, {
          vendorId, liveId: entry.liveId!, attribution: outcome.attribution, affiliateId: outcome.affiliateId, landingPath: registrationPath(request),
        }) : null;
    if (!recorded) return response;
    await storeRegistrationSource(submissionId, entry, outcome.affiliateId ? recorded.clickId : null);
    return stickRegistrationEntry(request, response, recorded);
  } catch (error) {
    captureOperationalError(error, { source: "form_submission", operation: "registration_entry_click", status: "registered_without_entry" },
      { level: "error", fingerprint: ["form-submission-registration-entry-click"] });
    return response;
  }
}

/** Reports read this click as a promoter's, so one without a promoter account is not stored (m-1). */
async function storeRegistrationSource(submissionId: string, { request, vendorId, isNew }: RegistrationEntry, clickId: string | null) {
  const isRegistrant = !isNew && holdsRegistrationCookie(request, submissionId, new Date());
  if (!isRegistrant && (!isNew || !clickId)) return;
  await getDb().formSubmission.updateMany({
    where: { id: submissionId, form: { vendorId }, ...(isNew ? { affiliateClickId: null } : {}) },
    data: { affiliateClickId: clickId },
  });
}

/** The browser's click the referral came from, unless it belongs to an earlier link (withRegistrationEntry stores its own). */
async function submissionClickId(referral: Awaited<ReturnType<typeof resolveSubmissionAttribution>>["referral"], entry: RegistrationEntry) {
  if (referral?.source !== "cookie" || (await registrationEntryClick(entry))?.kind === "record") return null;
  return referral.clickId ?? null;
}

async function loadFormLiveQuotaPolicy({
  formId,
  vendorId,
  liveId,
}: {
  formId: string;
  vendorId: string;
  liveId: string | null;
}) {
  if (!liveId) return { found: true, slug: null, quotaPolicy: null as unknown, notification: null, fixedSessions: null };

  const live = await getDb().live.findFirst({
    where: {
      id: liveId,
      ...publicRegistrationSessionWhere(formId, vendorId),
    },
    select: {
      id: true,
      slug: true,
      title: true,
      quotaPolicy: true,
      ...FIXED_SESSION_LIVE_SELECT,
      vendor: { select: { name: true } },
      messageTemplate: {
        select: {
          id: true,
          vendorId: true,
          channel: true,
          trigger: true,
          subject: true,
          body: true,
          isActive: true,
        },
      },
    },
  });
  return live ? {
    found: true,
    slug: live.slug,
    quotaPolicy: live.quotaPolicy,
    notification: {
      liveId: live.id,
      liveTitle: live.title,
      vendorName: live.vendor.name,
      template: live.messageTemplate,
    },
    fixedSessions: isFixedSessionLive(live)
      ? { sessionRegistrationCutoffMinutes: live.sessionRegistrationCutoffMinutes }
      : null,
  } : { found: false, slug: null, quotaPolicy: null as unknown, notification: null, fixedSessions: null };
}

async function hasVisiblePublicRegistrationSession({
  formId,
  vendorId,
  hideExpiredSessions,
}: {
  formId: string;
  vendorId: string;
  hideExpiredSessions: boolean;
}) {
  const sessions = await getDb().live.findMany({
    where: publicRegistrationSessionWhere(formId, vendorId),
    select: { scheduledAt: true, status: true },
  });
  return hasPublicRegistrationSession(sessions, {
    now: new Date(),
    hideExpiredSessions,
  });
}

async function missingLiveSelectionResponse(input: {
  submittedLiveId: string | null;
  formId: string;
  vendorId: string;
  hideExpiredSessions: boolean;
}) {
  if (input.submittedLiveId) return null;
  const hasVisibleSession = await hasVisiblePublicRegistrationSession({
    formId: input.formId,
    vendorId: input.vendorId,
    hideExpiredSessions: input.hideExpiredSessions,
  });
  return hasVisibleSession ? NextResponse.json({ error: LIVE_SELECTION_REQUIRED_ERROR }, { status: 400 }) : null;
}

/**
 * A page published without a live only collects leads (A21-08): it offers no
 * session to choose, even when its form is also used by a live. The server
 * confirms that page itself — by its step for a multi-step site, else by the
 * published single page. Every other entry keeps the session requirement,
 * including `/form/[slug]`, which marks itself even when its URL names such a
 * page. The funnel resolution is returned for reuse.
 */
async function liveSelectionRequirement(input: {
  submittedLiveId: string | null;
  form: { id: string; vendorId: string; projectId: string | null; hideExpiredSessions: boolean };
  landingPageId: string | undefined;
  funnelStepId: string | undefined;
  funnelResolution: TrustedFunnelSourceResolution | null;
  hostedForm: boolean;
  request: Request;
}): Promise<{ response: NextResponse } | { funnelResolution: TrustedFunnelSourceResolution | null }> {
  const { form } = input;
  const response = await missingLiveSelectionResponse({ submittedLiveId: input.submittedLiveId, formId: form.id, vendorId: form.vendorId, hideExpiredSessions: form.hideExpiredSessions });
  if (!response) return { funnelResolution: input.funnelResolution };
  if (input.hostedForm) return { response };
  if (input.funnelStepId) {
    const funnelResolution = input.funnelResolution ?? await resolveTrustedFunnelSource({ landingPageId: input.landingPageId, funnelStepId: input.funnelStepId, formId: form.id, liveId: null, request: input.request });
    return funnelResolution.ok && funnelResolution.source?.vendorId === form.vendorId ? { funnelResolution } : { response };
  }
  const leadOnly = await publishedSinglePageCollectsWithoutLive({ pageId: input.landingPageId, formId: form.id, vendorId: form.vendorId, projectId: form.projectId });
  return leadOnly ? { funnelResolution: input.funnelResolution } : { response };
}

type VerifiableSubmission = {
  id: string;
  name: string;
  email: string;
  liveId: string | null;
  verificationStatus: "UNVERIFIED" | "VERIFIED";
  verificationVersion: number;
  verificationExpiresAt: Date | null;
};

type TrustedFunnelSource = NonNullable<Awaited<ReturnType<typeof resolveTrustedFunnelSubmission>>>;
type TrustedFunnelSourceResolution =
  | { ok: true; source: TrustedFunnelSource | null }
  | { ok: false; response: NextResponse };

async function resolveTrustedFunnelSource(input: {
  landingPageId: string | undefined;
  funnelStepId: string | undefined;
  formId: string;
  liveId: string | null;
  request: Request;
}): Promise<TrustedFunnelSourceResolution> {
  if (!input.funnelStepId) return { ok: true, source: null };
  if (!input.landingPageId) return { ok: false, response: NextResponse.json({ error: "Funnel submission unavailable" }, { status: 404 }) };
  const visitorId = funnelVisitorIdFromRequest(input.request);
  if (!visitorId) return { ok: false, response: NextResponse.json({ error: "Funnel submission unavailable" }, { status: 404 }) };
  const source = await resolveTrustedFunnelSubmission({
    pageId: input.landingPageId,
    stepId: input.funnelStepId,
    formId: input.formId,
    liveId: input.liveId,
    visitorId,
  });
  return source
    ? { ok: true, source }
    : { ok: false, response: NextResponse.json({ error: "Funnel submission unavailable" }, { status: 404 }) };
}

/**
 * The trusted source is re-read from the published page, never taken from
 * the request: its runtime already required the published version to be
 * bound to this form and to no live, and to pass the project gate, which for
 * an unpublished project only an audience Funnel does. It must also sit in
 * the form's own tenant and project.
 */
function independentFunnelOwnsForm(
  resolution: TrustedFunnelSourceResolution | null,
  form: { vendorId: string; projectId: string | null },
) {
  const source = resolution?.ok ? resolution.source : null;
  return Boolean(source
    && form.projectId
    && source.vendorId === form.vendorId
    && source.projectId === form.projectId);
}

/**
 * A form of an unpublished project only accepts leads through an
 * independently published audience Funnel that the server re-resolves as
 * bound to this exact form, tenant and project (owner decision 2026-10-24).
 * Every other entry point keeps the project publication gate. The resolved
 * source is returned so the caller does not resolve it twice.
 */
async function formProjectGate(input: {
  form: { id: string; vendorId: string; projectId: string | null };
  landingPageId: string | undefined;
  funnelStepId: string | undefined;
  liveId: string | null;
  request: Request;
}): Promise<{ open: true; funnelResolution: TrustedFunnelSourceResolution | null } | { open: false }> {
  const { form } = input;
  if (!form.projectId) return { open: true, funnelResolution: null };
  const project = await getDb().salesProject.findFirst({
    where: { id: form.projectId, vendorId: form.vendorId, status: "published", publishedAt: { not: null } },
    select: { id: true },
  });
  if (project) return { open: true, funnelResolution: null };
  if (!input.funnelStepId) return { open: false };
  const funnelResolution = await resolveTrustedFunnelSource({ landingPageId: input.landingPageId, funnelStepId: input.funnelStepId, formId: form.id, liveId: input.liveId, request: input.request });
  return independentFunnelOwnsForm(funnelResolution, form) ? { open: true, funnelResolution } : { open: false };
}

/** Marketing hints never authorize access, commissions or automation targeting. */
async function resolveMarketingPageHint(pageId: string | undefined, vendorId: string, source: TrustedFunnelSource | null, utm?: RegistrationUtm) {
  let landingPageId: string | undefined;
  if (!source && pageId) {
    const page = await getDb().landingPage.findFirst({
      where: { id: pageId, vendorId, status: "published", publishedAt: { not: null }, publishedVersionId: { not: null }, archivedAt: null },
      select: { id: true },
    });
    landingPageId = page?.id;
  }
  // UTM 是訪客自報的來源標記（client_reported）；只寫入白名單清理後的五個鍵，不收其他客戶端 attribution 鍵。
  if (!landingPageId && !utm) return {};
  return { attribution: { ...(landingPageId ? { landingPageId } : {}), ...(utm ? { utm } : {}), evidence: "client_reported" } };
}

const verifiableSubmissionSelect = {
  id: true,
  name: true,
  email: true,
  liveId: true,
  verificationStatus: true,
  verificationVersion: true,
  verificationExpiresAt: true,
} satisfies Prisma.FormSubmissionSelect;

type FixedSessionSeat = Parameters<typeof claimFixedSessionSeat>[1];

class FixedSessionUnavailableError extends Error {
  constructor(public readonly reason: FixedSessionClaimFailure) {
    super(reason);
    this.name = "FixedSessionUnavailableError";
  }
}

/**
 * A fixed-session Live needs the chosen session; any other Live rejects one,
 * so a Live without sessions keeps exactly its previous contract. The seat is
 * only described here; createPublicSubmission takes it atomically.
 */
function fixedSessionSeatRequest(input: {
  vendorId: string;
  liveId: string | null;
  sessionId: string | null | undefined;
  rules: { sessionRegistrationCutoffMinutes: number } | null;
}): { ok: true; seat: FixedSessionSeat | null } | { ok: false; response: NextResponse } {
  if (!input.rules || !input.liveId) {
    return input.sessionId
      ? { ok: false, response: NextResponse.json({ error: "Invalid payload" }, { status: 400 }) }
      : { ok: true, seat: null };
  }
  if (!input.sessionId) {
    // Distinct from the form-level "Live session selection required" (pick a Live first).
    return { ok: false, response: NextResponse.json({ error: "Fixed session selection required" }, { status: 400 }) };
  }
  return {
    ok: true,
    seat: {
      vendorId: input.vendorId,
      liveId: input.liveId,
      sessionId: input.sessionId,
      sessionRegistrationCutoffMinutes: input.rules.sessionRegistrationCutoffMinutes,
      now: new Date(),
    },
  };
}

/** Per IP and session, on top of the form-wide limit: one browser cannot fill a session. */
async function fixedSessionRateLimit(request: Request, seat: FixedSessionSeat | null) {
  if (!seat) return null;
  return checkRateLimit(request, `form-submissions-session:${seat.sessionId}`, FIXED_SESSION_REGISTRATIONS_PER_IP, FIXED_SESSION_RATE_WINDOW_MS);
}

/** A repeated registration may take its released seat back or move session (see resolveRepeatedFixedSessionRegistration). */
/**
 * A repeated registration of a fixed-session Live: null to carry on as a
 * converged duplicate, a response to send instead, or `concealed` when the
 * registration could not move and the request is not from its own browser
 * (carry on, answer like any registration, and email the real registrant).
 */
async function repeatedFixedSessionResponse(request: Request, seat: FixedSessionSeat | null, submissionId: string, timeZone: string | null): Promise<{ response: NextResponse } | { concealed: { sessionId: string; startAt: Date } } | null> {
  if (!seat) return null;
  const outcome = await resolveRepeatedFixedSessionRegistration({ request, ...seat, submissionId });
  if (outcome.ok) return "concealed" in outcome ? { concealed: outcome.concealed } : null;
  if (outcome.reason === "already_registered") {
    // Only this registration's own browser (signed cookie) learns which session it holds.
    return { response: NextResponse.json({
      error: "Already registered for another session",
      startAt: outcome.session.startAt.toISOString(),
      sessionLabel: fixedSessionLabel(outcome.session.startAt, timeZone || undefined),
    }, { status: 409 }) };
  }
  // A concurrent change won: never report a success (or a move) that did not happen.
  if (outcome.reason === "busy") return { response: NextResponse.json({ error: "Live session busy" }, { status: 503 }) };
  return { response: fixedSessionUnavailableResponse(outcome.reason) };
}

/** Best effort: the response stays the same whether or not the notice could be queued. */
async function notifyAlreadyRegistered(input: {
  form: { vendorId: string; vendor: { name: string; senderName: string | null; supportEmail: string | null; contactUrl: string | null; timezone: string | null } };
  duplicate: VerifiableSubmission;
  seat: FixedSessionSeat;
  held: { sessionId: string; startAt: Date };
}) {
  try {
    const live = await getDb().live.findFirst({ where: { id: input.seat.liveId, vendorId: input.form.vendorId }, select: { id: true, slug: true, title: true } });
    if (!live) return;
    const notice = await ensureFixedSessionAlreadyRegisteredDelivery({
      vendorId: input.form.vendorId,
      vendorName: input.form.vendor.name,
      liveId: live.id,
      liveSlug: live.slug,
      liveTitle: live.title,
      sessionId: input.held.sessionId,
      sessionLabel: fixedSessionLabel(input.held.startAt, input.form.vendor.timezone || undefined),
      targetSessionId: input.seat.sessionId,
      formSubmissionId: input.duplicate.id,
      recipientName: input.duplicate.name,
      recipientVerified: input.duplicate.verificationStatus === "VERIFIED",
      recipientEmail: input.duplicate.email,
      emailBrand: { senderName: input.form.vendor.senderName, supportEmail: input.form.vendor.supportEmail, contactUrl: input.form.vendor.contactUrl },
    });
    if (notice.status === "queued") scheduleImmediateEmailDispatch([notice.deliveryId]);
  } catch (error) {
    captureOperationalError(error, { area: "fixed_session_already_registered_notice", vendorId: input.form.vendorId });
  }
}

/** The session this registration holds after the request (server truth), or null for a Live without sessions. */
async function confirmedSessionFor(seat: FixedSessionSeat | null, submissionId: string, timeZone: string | null) {
  if (!seat) return null;
  const session = await confirmedFixedSession(getDb(), { vendorId: seat.vendorId, liveId: seat.liveId, submissionId, timeZone });
  return session ? { ...session, liveId: seat.liveId } : null;
}

/** The same form, Live and email again: converge on the existing registration. */
async function respondToRepeatedSubmission(input: {
  request: Request;
  form: { vendorId: string; vendor: { name: string; senderName: string | null; supportEmail: string | null; contactUrl: string | null; timezone: string | null } };
  duplicate: VerifiableSubmission;
  email: string;
  seat: FixedSessionSeat | null;
  redirectTo: string | undefined;
  isNativeFormPost: boolean;
}) {
  const { form, duplicate } = input;
  const repeatedSeat = await repeatedFixedSessionResponse(input.request, input.seat, duplicate.id, form.vendor.timezone);
  if (repeatedSeat && "response" in repeatedSeat) return repeatedSeat.response;
  const concealed = repeatedSeat?.concealed ?? null;
  const missedAutomation = await automationMissedBySubmission(form.vendorId, duplicate.id);
  const refreshed = await refreshExpiredVerification(duplicate);
  const verificationQueued = await enqueueSubmissionVerificationSafely({
    vendorId: form.vendorId,
    vendorName: form.vendor.name,
    emailBrand: {
      senderName: form.vendor.senderName,
      supportEmail: form.vendor.supportEmail,
      contactUrl: form.vendor.contactUrl,
    },
    submission: refreshed,
  });
  if (!verificationQueued) {
    return NextResponse.json({ error: "Verification email unavailable" }, { status: 503 });
  }
  // A retry after a 503 lands here: the first attempt created the row but
  // never reached the automation step. The execution log's durable key on
  // `form-registered:<submissionId>` keeps this exactly-once. The LINE
  // binding capability is deliberately not issued: proving knowledge of an
  // email address must not let a browser bind LINE to an existing record.
  await dispatchMissedFormRegistered(form.vendorId, duplicate.id, input.email, missedAutomation);
  if (concealed && input.seat) {
    // Indistinguishable from a fresh registration: no session in the body, no result cookie.
    await notifyAlreadyRegistered({ form, duplicate, seat: input.seat, held: concealed });
    return submissionResponse(input.request, input.redirectTo, input.isNativeFormPost, duplicate.id);
  }
  return submissionResponse(input.request, input.redirectTo, input.isNativeFormPost, duplicate.id, false, await confirmedSessionFor(input.seat, duplicate.id, form.vendor.timezone));
}

function rethrowOrFixedSessionResponse(error: unknown): NextResponse {
  if (error instanceof FixedSessionUnavailableError) return fixedSessionUnavailableResponse(error.reason);
  throw error;
}

function fixedSessionUnavailableResponse(reason: FixedSessionClaimFailure) {
  if (reason === "not_found") return NextResponse.json({ error: "Live session not found" }, { status: 404 });
  if (reason === "full") return NextResponse.json({ error: "Live session full" }, { status: 409 });
  return NextResponse.json({ error: "Live session closed" }, { status: 409 });
}

/**
 * The new registration, its seat in the chosen fixed session and its
 * immutable Funnel provenance commit together. The seat is taken first by
 * one conditional UPDATE (status, cutoff and capacity re-checked on the
 * locked row), so a full session rejects the registration and a failed
 * insert (for example a concurrent duplicate) gives the seat back.
 */
async function createPublicSubmission(
  data: Prisma.FormSubmissionUncheckedCreateInput,
  source: TrustedFunnelSource | null,
  seat: FixedSessionSeat | null,
): Promise<VerifiableSubmission> {
  const database = getDb();
  if (!source && !seat) return database.formSubmission.create({ data, select: verifiableSubmissionSelect });
  // The seat transaction is idempotent until it commits, so a deadlock or
  // serialization conflict with a concurrent switch is re-run, never a 500.
  return withSerializableRetry(() => database.$transaction(async (transaction) => {
    if (seat) {
      // A concurrent studio switch back to one shared start waits for this
      // seat and then refuses, instead of racing it (lockFixedSessionLive).
      if (!await lockFixedSessionLive(transaction, { vendorId: seat.vendorId, liveId: seat.liveId })) {
        throw new FixedSessionUnavailableError("closed");
      }
      const failure = await claimFixedSessionSeat(transaction, seat);
      if (failure) throw new FixedSessionUnavailableError(failure);
    }
    const submission = await transaction.formSubmission.create({
      data: seat ? { ...data, liveSessionId: seat.sessionId } : data,
      select: verifiableSubmissionSelect,
    });
    if (source) {
      await transaction.funnelSubmission.upsert({
        where: { submissionId: submission.id },
        create: { vendorId: source.vendorId, pageId: source.pageId, stepId: source.stepId, submissionId: submission.id, visitId: source.visitId },
        update: {},
        select: { id: true },
      });
    }
    return submission;
  }), { attempts: 3, retryOn: isTransientTransactionConflict });
}

function formRegisteredAutomationEvent(input: { vendorId: string; submissionId: string; email: string; funnelPageId: string | null }) {
  return {
    vendorId: input.vendorId,
    eventId: `form-registered:${input.submissionId}`,
    trigger: "form_registered" as const,
    subjectType: "buyer_registration" as const,
    subjectId: input.submissionId,
    subjectKeyHash: automationCustomerKeyHash(input.vendorId, input.email),
    recipientEmail: input.email,
    ...(input.funnelPageId ? { funnelPageId: input.funnelPageId } : {}),
  };
}

/**
 * Registration succeeds independently from marketing delivery. The durable
 * automation execution key makes a retried request converge without a resend.
 */
async function dispatchFormRegistered(vendorId: string, submissionId: string, email: string, funnelPageId: string | null) {
  try {
    await dispatchAutomationEvent(getDb(), formRegisteredAutomationEvent({ vendorId, submissionId, email, funnelPageId }));
  } catch (error) {
    captureOperationalError(error, { area: "form_registration_automation", vendorId });
  }
}

/**
 * A request that lands on an existing submission (duplicate or concurrent
 * conflict) is not that registration's source. It may only close one gap:
 * the earlier attempt answered 503 because its verification email could not
 * be queued, and so it never reached the automation step. In the original
 * flow automation runs only after the verification delivery is queued, so
 * "no verification delivery existed before this request" identifies exactly
 * that gap; any other duplicate dispatches nothing, as on master. Read before
 * this request queues its own delivery. A failed lookup never fails the
 * registration and dispatches nothing.
 */
async function automationMissedBySubmission(vendorId: string, submissionId: string) {
  try {
    const prior = await getDb().emailDelivery.findFirst({
      where: { vendorId, sourceFormSubmissionId: submissionId, trigger: "form_submission_verification" },
      select: { id: true },
    });
    return !prior;
  } catch (error) {
    captureOperationalError(error, { area: "form_registration_automation", vendorId });
    return false;
  }
}

/** The funnel scope stored with the registration, never the current request's. */
async function dispatchMissedFormRegistered(vendorId: string, submissionId: string, email: string, missed: boolean) {
  if (!missed) return;
  let funnelPageId: string | null = null;
  try {
    funnelPageId = (await getDb().funnelSubmission.findFirst({ where: { vendorId, submissionId }, select: { pageId: true } }))?.pageId ?? null;
  } catch (error) {
    captureOperationalError(error, { area: "form_registration_automation", vendorId });
    return;
  }
  await dispatchFormRegistered(vendorId, submissionId, email, funnelPageId);
}

async function refreshExpiredVerification(submission: VerifiableSubmission, now = new Date()) {
  if (
    submission.verificationStatus === "VERIFIED"
    || (submission.verificationExpiresAt && submission.verificationExpiresAt > now)
  ) return submission;

  const verificationExpiresAt = new Date(now.getTime() + FORM_SUBMISSION_VERIFICATION_TTL_MS);
  await getDb().formSubmission.updateMany({
    where: {
      id: submission.id,
      verificationStatus: "UNVERIFIED",
      verificationVersion: submission.verificationVersion,
      OR: [
        { verificationExpiresAt: null },
        { verificationExpiresAt: { lte: now } },
      ],
    },
    data: {
      verificationVersion: { increment: 1 },
      verificationExpiresAt,
    },
  });
  return getDb().formSubmission.findUniqueOrThrow({
    where: { id: submission.id },
    select: {
      id: true,
      name: true,
      email: true,
      liveId: true,
      verificationStatus: true,
      verificationVersion: true,
      verificationExpiresAt: true,
    },
  });
}

async function enqueueSubmissionVerificationSafely({
  vendorId,
  vendorName,
  emailBrand,
  submission,
}: {
  vendorId: string;
  vendorName: string;
  emailBrand: { senderName: string | null; supportEmail: string | null; contactUrl: string | null };
  submission: VerifiableSubmission;
}) {
  if (submission.verificationStatus === "VERIFIED") return true;
  if (!submission.verificationExpiresAt) return false;
  try {
    const delivery = await ensureFormSubmissionVerificationDelivery({
      vendorId,
      vendorName,
      liveId: submission.liveId,
      formSubmissionId: submission.id,
      recipientName: submission.name,
      recipientEmail: submission.email,
      verificationVersion: submission.verificationVersion,
      verificationExpiresAt: submission.verificationExpiresAt,
      emailBrand,
    });
    // The verification link is what the registrant is waiting for, so send it
    // after this response instead of waiting for the email job. A duplicate
    // still-queued row is dispatched at most once by the shared claim.
    scheduleImmediateEmailDispatch([deliveryIdForStatuses(delivery, ["queued", "duplicate"])]);
    // A7-02 (SEC-09): an e-mail the per-mailbox cap held back
    // (`recipient_limited`, recorded on its delivery row) counts as handled:
    // the registration succeeds and the response is the same, so it never
    // tells a stranger how many e-mails an address has been sent. A result
    // this route does not know keeps the 503 retry contract.
    return HANDLED_VERIFICATION_RESULTS.has(delivery.status);
  } catch (error) {
    try {
      captureOperationalError(error, {
        source: "form_submission",
        operation: "verification_email_enqueue",
        status: "failed",
      });
    } catch {
      // Monitoring must not expose contact data or change the durable state.
    }
    return false;
  }
}

const HANDLED_VERIFICATION_RESULTS: ReadonlySet<string> = new Set(["queued", "duplicate", "recipient_limited"]);

/**
 * A7-02 review m-3: one line per honeypot hit, so a merchant whose real
 * registrants are caught (an autofill that fills hidden fields) shows up in
 * the logs. Only ids and the time: never the name, address or the field's text.
 */
function logHoneypotHit(vendorId: string, formId: string) {
  try {
    console.info(JSON.stringify({ event: "registration_honeypot_hit_v1", vendorId, formId, at: new Date().toISOString() }));
  } catch {
    // Observability must not change the response.
  }
}

/** An inactive form, or any form of a suspended vendor (F-036), is not found. */
function availablePublicForm<T extends { isActive: boolean; vendor: VendorSuspensionState }>(form: T | null): T | null {
  if (!form || !form.isActive || isVendorSuspended(form.vendor)) return null;
  return form;
}

/**
 * The normalized answers, or the response to send instead: a 400 for answers
 * the form does not accept, or the honeypot's answer (A7-02, SEC-09). Only a
 * script fills the off-screen honeypot; it gets the ordinary success answer
 * (same status, body and redirect) so it cannot tell it was caught, but
 * nothing is stored, e-mailed or dispatched. Runs after the checks every
 * submission gets and before the first write.
 */
function validatedAnswersOrResponse(input: {
  request: Request;
  vendorId: string;
  specs: RegistrationFormFieldSpec[];
  submission: z.infer<typeof SubmissionPayload>;
  liveId: string | null;
  email: string;
  isNativeFormPost: boolean;
}): { data: Record<string, string> } | { response: NextResponse } {
  const answers = validateRegistrationFormAnswers(input.specs, input.submission.payload);
  if (!answers.success) return { response: NextResponse.json({ error: "Invalid form answers" }, { status: 400 }) };
  if (input.submission[REGISTRATION_HONEYPOT_FIELD]?.trim()) {
    logHoneypotHit(input.vendorId, input.submission.formId);
    // The decoy id is the id a real registration of this form, Live and
    // address has (or would have). Status, body and redirect match a real
    // success; the cookies and the order of checks differ on purpose
    // (review m-4). In particular no LINE binding capability is issued for
    // the decoy: it may be a real person's registration, and the capability
    // would let whoever filled the honeypot bind their LINE to it. The raw
    // submission cookie it gets is no credential (as on a repeated
    // registration). A real registrant never fills the hidden field.
    const decoyId = stableSubmissionId(input.submission.formId, input.liveId, input.email);
    return { response: submissionResponse(input.request, input.submission.redirectTo, input.isNativeFormPost, decoyId) };
  }
  return { data: answers.data };
}

/**
 * The vendor's blacklist, then the human check (A20-01): after every check
 * that needs no token (a corrected form can still use it) and before the
 * first look at whether this address is registered.
 */
async function refusedRegistrantResponse({ phone, ...registration }: Parameters<typeof checkRegistrationHuman>[0] & { phone: string | null }) {
  const blocked = await getDb().blacklist.findFirst({
    where: {
      vendorId: registration.vendorId,
      isActive: true,
      OR: [
        { identifierType: "email", identifier: registration.email },
        ...(phone ? [{ identifierType: "phone", identifier: phone }] : []),
      ],
    },
  });
  if (blocked) return NextResponse.json({ error: "Submission blocked" }, { status: 403 });
  return checkRegistrationHuman(registration);
}

const NATIVE_FORM_CONTENT_TYPE = /application\/x-www-form-urlencoded|multipart\/form-data/i;
function isNativeFormContentType(request: Request) {
  return NATIVE_FORM_CONTENT_TYPE.test(request.headers.get("content-type") ?? "");
}

/**
 * `native` is supplied by the native POST wrapper, which has already applied
 * the Origin, same-origin and rate-limit gates before reading the body.
 */
async function processSubmission(request: Request, native?: { formData: FormData | null }) {
  const isNativeFormPost = isNativeFormContentType(request);
  if (isNativeFormPost && !request.headers.get("origin")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const sameOrigin = requireSameOriginRequest(request, { requireClientHeader: !isNativeFormPost });
  if (sameOrigin) return sameOrigin;

  if (!native) {
    const limited = await checkRateLimit(request, "form-submissions", 10, 60_000);
    if (limited) return limited;
  }

  const nativeFormData = isNativeFormPost
    ? native ? native.formData : await readFormDataBody(request)
    : null;
  const parsed = SubmissionPayload.safeParse(
    isNativeFormPost ? nativeFormPayload(nativeFormData) : await readJsonBody(request),
  );
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid payload" }, { status: 400 });
  }

  const name = parsed.data.payload.name?.trim() ?? "";
  const email = normalizeBlacklistIdentifier("email", parsed.data.payload.email ?? "") ?? "";
  const submittedPhone = parsed.data.payload.phone?.trim() || null;
  const phone = submittedPhone ? normalizeBlacklistIdentifier("phone", submittedPhone) : null;

  const contactError = submissionContactError({ name, email, submittedPhone, phone });
  if (contactError) {
    return NextResponse.json({ error: contactError }, { status: 400 });
  }

  const form = availablePublicForm(await getDb().registrationForm.findUnique({
    where: { id: parsed.data.formId },
    include: {
      vendor: { select: { name: true, senderName: true, supportEmail: true, contactUrl: true, timezone: true, suspendedAt: true } },
    },
  }));
  if (!form) {
    return NextResponse.json({ error: "Form not found" }, { status: 404 });
  }
  const submittedLiveId = parsed.data.liveId ?? null;
  const projectGate = await formProjectGate({ form, landingPageId: parsed.data.landingPageId, funnelStepId: parsed.data.funnelStepId, liveId: submittedLiveId, request });
  if (!projectGate.open) return NextResponse.json({ error: "Form not found" }, { status: 404 });
  const earlyFunnelResolution = projectGate.funnelResolution;

  const fieldSpecs = parseRegistrationFormFields(form.fields);
  if (!fieldSpecs.success) {
    return NextResponse.json({ error: "Form configuration unavailable" }, { status: 503 });
  }
  const normalizedFieldAnswers = validatedAnswersOrResponse({ request, vendorId: form.vendorId, specs: fieldSpecs.data, submission: parsed.data, liveId: submittedLiveId, email, isNativeFormPost });
  if ("response" in normalizedFieldAnswers) return normalizedFieldAnswers.response;

  const liveRequirement = await liveSelectionRequirement({ submittedLiveId, form, landingPageId: parsed.data.landingPageId, funnelStepId: parsed.data.funnelStepId, funnelResolution: earlyFunnelResolution, hostedForm: parsed.data[REGISTRATION_ENTRY_FIELD] === HOSTED_FORM_ENTRY, request });
  if ("response" in liveRequirement) return liveRequirement.response;

  const liveContext = await loadFormLiveQuotaPolicy({
    formId: form.id,
    vendorId: form.vendorId,
    liveId: submittedLiveId,
  });
  if (!liveContext.found) {
    return NextResponse.json({ error: "Live not found" }, { status: 404 });
  }
  const seatRequest = fixedSessionSeatRequest({
    vendorId: form.vendorId,
    liveId: submittedLiveId,
    sessionId: parsed.data.liveSessionId,
    rules: liveContext.fixedSessions,
  });
  if (!seatRequest.ok) return seatRequest.response;
  const seat = seatRequest.seat;
  const sessionLimited = await fixedSessionRateLimit(request, seat);
  if (sessionLimited) return sessionLimited;

  // A public Funnel source is only accepted when the current published page,
  // its bound form/live pair, deadline and observed visit all re-resolve.
  // Legacy form posts omit funnelStepId and retain their existing behavior.
  const funnelResolution = liveRequirement.funnelResolution ?? await resolveTrustedFunnelSource({ landingPageId: parsed.data.landingPageId, funnelStepId: parsed.data.funnelStepId, formId: form.id, liveId: submittedLiveId, request });
  if (!funnelResolution.ok) return funnelResolution.response;
  const funnelSource = funnelResolution.source;

  const refused = await refusedRegistrantResponse({ request, vendorId: form.vendorId, formId: form.id, liveId: submittedLiveId, email, phone, token: parsed.data.turnstileToken });
  if (refused) return refused;

  const duplicate = await getDb().formSubmission.findFirst({
    where: { formId: form.id, liveId: submittedLiveId, email },
    select: {
      id: true,
      name: true,
      email: true,
      liveId: true,
      verificationStatus: true,
      verificationVersion: true,
      verificationExpiresAt: true,
    },
  });

  const { referral, attribution, liveShareCode } = await resolveSubmissionAttribution({
    request,
    vendorId: form.vendorId,
    liveId: submittedLiveId,
    referralCode: parsed.data.referralCode,
    liveShareCode: parsed.data.shareCode,
    liveQuotaPolicy: liveContext.quotaPolicy,
    liveSlug: liveContext.slug,
  });
  if (liveShareCode && !attribution) {
    return NextResponse.json({ error: "Live share unavailable" }, { status: 400 });
  }
  const entry: RegistrationEntry = { request, vendorId: form.vendorId, liveId: submittedLiveId, quotaPolicy: liveContext.quotaPolicy, attribution, isNew: !duplicate };
  if (duplicate) {
    const response = await respondToRepeatedSubmission({ request, form, duplicate, email, seat, redirectTo: parsed.data.redirectTo, isNativeFormPost });
    return withRegistrationEntry(response, duplicate.id, entry);
  }

  const submissionId = stableSubmissionId(parsed.data.formId, submittedLiveId, email);
  const normalizedAnswers = {
    ...normalizedFieldAnswers.data,
    name,
    email,
    ...(fieldSpecs.data.some((field) => field.key === "phone") ? { phone: phone ?? "" } : {}),
  };
  const marketingAttribution = await resolveMarketingPageHint(parsed.data.landingPageId, form.vendorId, funnelSource, normalizeRegistrationUtm(parsed.data.utm));
  const verificationExpiresAt = new Date(Date.now() + FORM_SUBMISSION_VERIFICATION_TTL_MS);
  let submission: VerifiableSubmission;
  try {
    submission = await createPublicSubmission({
        id: submissionId,
        formId: parsed.data.formId,
        liveId: submittedLiveId,
        name,
        email,
        phone,
        source: submittedLiveId ? "live" : "form",
        answers: normalizedAnswers as Prisma.InputJsonValue,
        ...marketingAttribution,
        verificationStatus: "UNVERIFIED",
        verificationVersion: 1,
        verificationExpiresAt,
        affiliateClickId: await submissionClickId(referral, entry),
      }, funnelSource, seat);
  } catch (error) {
    if (!isUniqueConflict(error)) return rethrowOrFixedSessionResponse(error);
    const concurrentSubmission = await getDb().formSubmission.findUnique({
      where: { id: submissionId },
      select: {
        id: true,
        name: true,
        email: true,
        liveId: true,
        verificationStatus: true,
        verificationVersion: true,
        verificationExpiresAt: true,
      },
    });
    if (!concurrentSubmission) throw error;
    const missedAutomation = await automationMissedBySubmission(form.vendorId, concurrentSubmission.id);
    const verificationQueued = await enqueueSubmissionVerificationSafely({
      vendorId: form.vendorId,
      vendorName: form.vendor.name,
      emailBrand: {
        senderName: form.vendor.senderName,
        supportEmail: form.vendor.supportEmail,
        contactUrl: form.vendor.contactUrl,
      },
      submission: concurrentSubmission,
    });
    if (!verificationQueued) {
      return NextResponse.json({ error: "Verification email unavailable" }, { status: 503 });
    }
    await dispatchMissedFormRegistered(form.vendorId, concurrentSubmission.id, email, missedAutomation);
    const response = submissionResponse(request, parsed.data.redirectTo, isNativeFormPost, concurrentSubmission.id, false, await confirmedSessionFor(seat, concurrentSubmission.id, form.vendor.timezone));
    return withRegistrationEntry(response, concurrentSubmission.id, { ...entry, isNew: false });
  }
  await recordLeadAttribution(submission.id, attribution);
  const verificationQueued = await enqueueSubmissionVerificationSafely({
    vendorId: form.vendorId,
    vendorName: form.vendor.name,
    emailBrand: {
      senderName: form.vendor.senderName,
      supportEmail: form.vendor.supportEmail,
      contactUrl: form.vendor.contactUrl,
    },
    submission,
  });
  if (!verificationQueued) {
    return NextResponse.json({ error: "Verification email unavailable" }, { status: 503 });
  }

  await dispatchFormRegistered(form.vendorId, submission.id, email, funnelSource?.pageId ?? null);

  const response = submissionResponse(request, parsed.data.redirectTo, isNativeFormPost, submission.id, true, await confirmedSessionFor(seat, submission.id, form.vendor.timezone));
  return withRegistrationEntry(response, submission.id, entry);
}

function submissionResponse(
  request: Request,
  redirectTo: string | undefined,
  isNativeFormPost: boolean,
  formSubmissionId: string,
  issueLineBindingCapability = false,
  liveSession: (ConfirmedFixedSession & { liveId: string }) | null = null,
) {
  // The body names the session only for the registration's own browser
  // (its signed cookie), so a response never tells a stranger whether, or
  // how, an email is registered.
  const confirmed = liveSession && holdsRegistrationCookie(request, formSubmissionId, new Date())
    ? { id: liveSession.id, startAt: liveSession.startAt, label: liveSession.label }
    : null;
  const response = isNativeFormPost && redirectTo && isSameOriginRedirect(redirectTo, request.url)
    ? NextResponse.redirect(withSubmittedSearchParam(redirectTo, request.url), { status: 303 })
    : NextResponse.json({ ok: true, verificationRequired: true, ...(confirmed ? { liveSession: confirmed } : {}) });
  // The funnel thank-you page shows only this server-confirmed session: an
  // HttpOnly, signed, Live-bound cookie read by the page's Server Component.
  if (liveSession) {
    response.cookies.set(LIVE_SESSION_RESULT_COOKIE, createLiveSessionResultToken(liveSession), liveSessionResultCookieOptions(new URL(request.url).protocol === "https:"));
  }

  response.cookies.set(FORM_SUBMISSION_COOKIE, formSubmissionId, {
    httpOnly: true,
    sameSite: "lax",
    secure: new URL(request.url).protocol === "https:",
    path: "/",
    maxAge: FORM_SUBMISSION_COOKIE_TTL_SECONDS,
  });
  if (issueLineBindingCapability) {
    response.cookies.set(
      FORM_SUBMISSION_LINE_BINDING_COOKIE,
      createFormSubmissionLineBindingToken(formSubmissionId),
      formSubmissionLineBindingCookieOptions(new URL(request.url).protocol === "https:"),
    );
  }
  return response;
}

function withSubmittedSearchParam(redirectTo: string, requestUrl: string) {
  const redirectUrl = new URL(redirectTo, requestUrl);
  redirectUrl.searchParams.set("submitted", "verification_required");
  return redirectUrl;
}

function isSameOriginRedirect(redirectTo: string, requestUrl: string) {
  try {
    return redirectTo.startsWith("/")
      && new URL(redirectTo, requestUrl).origin === new URL(requestUrl).origin;
  } catch {
    return false;
  }
}

function nativeOptionalText(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === "string" && value ? value : null;
}

function nativeFormPayload(formData: FormData | null) {
  if (!formData) return {};
  const payload: Record<string, unknown> = {};

  for (const [key, value] of formData.entries()) {
    if (!REGISTRATION_FORM_RESERVED_FIELDS.has(key)) {
      if (typeof value !== "string") return {};
      payload[key] = value;
    }
  }

  const liveId = formData.get("liveId");
  const nativeUtm = Object.fromEntries(REGISTRATION_UTM_NATIVE_FIELDS.map(([key, field]) => [key, formData.get(field)]));
  const landingPageId = formData.get("landingPageId");
  const funnelStepId = formData.get("funnelStepId");
  const referralCode = formData.get("referralCode");
  const shareCode = formData.get("shareCode");
  const redirectTo = formData.get("redirectTo");
  return {
    formId: String(formData.get("formId") ?? ""),
    landingPageId: typeof landingPageId === "string" && landingPageId ? landingPageId : undefined,
    funnelStepId: typeof funnelStepId === "string" && funnelStepId ? funnelStepId : undefined,
    liveId: typeof liveId === "string" && liveId ? liveId : null,
    liveSessionId: nativeOptionalText(formData, "liveSessionId"),
    payload,
    utm: nativeUtm,
    [REGISTRATION_HONEYPOT_FIELD]: nativeOptionalText(formData, REGISTRATION_HONEYPOT_FIELD) ?? undefined,
    turnstileToken: nativeOptionalText(formData, TURNSTILE_RESPONSE_FIELD) ?? undefined,
    [REGISTRATION_ENTRY_FIELD]: nativeOptionalText(formData, REGISTRATION_ENTRY_FIELD) ?? undefined,
    referralCode: typeof referralCode === "string" && referralCode ? referralCode : null,
    shareCode: typeof shareCode === "string" && shareCode ? shareCode : null,
    redirectTo: typeof redirectTo === "string" && redirectTo.startsWith("/") ? redirectTo : undefined,
  };
}

// URL-encoded 32 x 2000 CJK characters (9 bytes each) plus hidden fields.
const MAX_NATIVE_FORM_BODY_BYTES = 1_000_000;
// A throttled client only gets a small body read: enough for a normal form's
// return path and fields, never the full native allowance.
const RATE_LIMITED_NATIVE_BODY_BYTES = 16 * 1024;

function withRetryAfter(response: NextResponse, source: Response) {
  // Keep the server rate-limit wait; no other error header is forwarded.
  const retryAfter = source.headers.get("Retry-After");
  if (retryAfter && /^\d{1,8}$/.test(retryAfter)) response.headers.set("Retry-After", retryAfter);
  return response;
}

/** A fixed-session 409, a 429 that asks for the human check, or a 400 for no chosen live tells the native retry which problem to name (never shown in the URL). */
async function nativeRetryReason(response: NextResponse): Promise<RegistrationRetryReason | undefined> {
  if (response.status !== 400 && response.status !== 409 && response.status !== 429) return undefined;
  try {
    const body = await response.clone().json() as { error?: unknown };
    if (response.status === 429) return body.error === REGISTRATION_VERIFICATION_REQUIRED_ERROR ? "verification_required" : undefined;
    if (response.status === 400) return body.error === LIVE_SELECTION_REQUIRED_ERROR ? "session_required" : undefined;
    if (body.error === "Already registered for another session") return "already_registered";
    if (body.error === "Live session full" || body.error === "Live session closed") return "session_unavailable";
  } catch { /* not JSON */ }
  return undefined;
}

// Verification and automation emails are sent by `after()` within this limit
// (see IMMEDIATE_EMAIL_DISPATCH_MAX_DURATION_SECONDS).
export const maxDuration = 60;

/**
 * JSON clients keep their exact status/body contract. A native (no-JavaScript)
 * POST never ends on a raw JSON error: every 4xx/5xx becomes a 303 back to a
 * verified same-origin source page, retaining fields only in an encrypted,
 * short-lived, form/path-bound draft.
 *
 * Gates that need no body (trusted Origin, declared length, rate limit) run
 * before the body is read; the parsed form data is then handed to
 * processSubmission so it is read exactly once.
 */
export async function POST(request: Request) {
  if (!isNativeFormContentType(request)) {
    const response = await processSubmission(request);
    if (response.ok) await clearRegistrationRetry(request, response);
    return response;
  }
  if (!trustedNativeRetryRequest(request)) {
    await request.body?.cancel().catch(() => undefined);
    return registrationRetryResponse(request, null, 403);
  }
  const declaredLength = Number.parseInt(request.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_NATIVE_FORM_BODY_BYTES) {
    await request.body?.cancel().catch(() => undefined);
    return registrationRetryResponse(request, null, 400);
  }
  const limited = await checkRateLimit(request, "form-submissions", 10, 60_000);
  if (limited) {
    const smallFormData = await readFormDataBody(request, RATE_LIMITED_NATIVE_BODY_BYTES);
    return withRetryAfter(await registrationRetryResponse(request, smallFormData, 429), limited);
  }
  const formData = await readFormDataBody(request, MAX_NATIVE_FORM_BODY_BYTES);
  let response: NextResponse;
  try {
    response = await processSubmission(request, { formData });
  } catch (error) {
    // Never include the request, answers or identifiers in the report.
    captureOperationalError(error, { area: "form_submission_native" });
    response = NextResponse.json({ error: "Submission unavailable" }, { status: 503 });
  }
  if (response.status >= 400) {
    const retryResponse = await registrationRetryResponse(request, formData, response.status, await nativeRetryReason(response));
    return response.status === 429 ? withRetryAfter(retryResponse, response) : retryResponse;
  }
  await clearRegistrationRetry(request, response);
  attachRegistrationResult(request, response, formData);
  return response;
}
