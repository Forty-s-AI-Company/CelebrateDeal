import { createHash, randomBytes } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { parseLiveQuotaPolicy } from "@/lib/live-quota-policy";
import { getRuntimeLivePublishReadiness } from "@/lib/live-runtime-readiness";
import { EVERGREEN_LIVE_SELECT, resolveViewerLiveRuntime } from "@/lib/evergreen-viewer-session";
import { FIXED_SESSION_LIVE_SELECT, resolveViewerFixedSessionForLive } from "@/lib/live-fixed-sessions-store";
import { reconcileLiveRuntimeState } from "@/lib/live-runtime-state";
import { publicLiveAvailabilityWhere } from "@/lib/sellable-live";
import { assertPaymentMethodReferenceForQuota, PaymentMethodReferenceRequiredError } from "@/lib/payment-method-reference";
import { assertStreamQuotaAvailable } from "@/lib/stream-quota";
import { isCardBindingRequiredForVendor } from "@/lib/feature-gates";
import { readVendorStreamUsageSeconds } from "@/lib/stream-usage-counter";
import { isTransientTransactionConflict, withSerializableRetry } from "@/lib/serializable-retry";

/**
 * Prefix of the per-Live admission cookie, never a cookie name by itself.
 * Before A7-06 every Live shared one cookie of exactly this name, so two Lives
 * open in one browser overwrote each other's token. A10-03 stopped reading
 * that shared cookie: a browser that still holds one is simply admitted afresh.
 */
const LIVE_VIEWER_SESSION_COOKIE_PREFIX = "celebratedeal_live_viewer";
export const LIVE_VIEWER_SESSION_TTL_MS = 90_000;
/**
 * A12-05: attempts of one admission transaction on a Serializable conflict
 * (P2034) or deadlock, with exponential backoff and full jitter
 * (withSerializableRetry): at most 25, 50, 100 and 200 ms, so the whole
 * series stays under about half a second of waiting inside one request.
 */
export const LIVE_ADMISSION_MAX_ATTEMPTS = 5;
/**
 * A12-05 review m-1: a viewer session closer than this to its end no longer
 * counts as "already holding a seat". Extending it then needs a free seat,
 * checked in the Serializable first-entry transaction, like a new viewer.
 * The time is read again right before that decision, so a request that
 * started (or waited for a connection, or retried) while the row was still
 * alive cannot extend it after it expired and a new viewer took the seat.
 * The margin also absorbs clock differences between app instances up to
 * this size.
 */
export const LIVE_VIEWER_SEAT_SAFETY_MARGIN_MS = 5_000;
const LIVE_ADMISSION_RETRY_BASE_DELAY_MS = 25;
const LIVE_ADMISSION_RETRY_MAX_DELAY_MS = 200;
/** Bounds of liveAdmissionRetryDelayMs, which /api/live-interactions still uses. */
const LEGACY_RETRY_MAX_STEP = 2;
const LEGACY_RETRY_BASE_MS = 20;
const LEGACY_RETRY_JITTER_MS = 20;
const LIVE_VIEWER_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type LiveQuotaAdmissionErrorCode =
  | "live_not_found"
  | "viewer_limit_reached"
  | "credits_below_threshold"
  | "stream_minutes_exhausted"
  | "payment_method_required"
  | "admission_busy"
  | "subscription_refunded"
  /**
   * A12-05, internal: a renewal (`renewal` input) found no unexpired session
   * row of its own for this vendor/live. The route then retries the request
   * as a first entry under the per-IP first-entry limit; never sent as is.
   */
  | "renewal_session_missing";

export class LiveQuotaAdmissionError extends Error {
  constructor(public readonly code: LiveQuotaAdmissionErrorCode) {
    super(code);
    this.name = "LiveQuotaAdmissionError";
  }
}

type AdmissionInput = {
  vendorId: string;
  liveId: string;
  token?: string | null;
  /** Signed evergreen session cookie; only read when the Live is evergreen. */
  evergreenToken?: string | null;
  /** Signed registration cookie; only read when the Live has fixed sessions. */
  registrationToken?: string | null;
  /** This Live's session-hint cookie (A2-10); only read when the Live has fixed sessions. */
  sessionHintToken?: string | null;
  /**
   * A12-05: renew only. Set by the route when the request holds a verified
   * viewer pass; the id is the pass's own viewer session. The admission then
   * never creates a session and never counts capacity: after every
   * entitlement check it extends exactly that unexpired row of this
   * vendor/live and admission token, or throws `renewal_session_missing`.
   */
  renewal?: { viewerSessionId: string } | null;
  /** When the request started; entitlement checks and the capacity count use it. */
  now?: Date;
  /**
   * Read again right before a seat decision (review m-1). Defaults to the
   * system clock, or to `now` when a test fixes `now`; never earlier than `now`.
   */
  clock?: () => Date;
};

type LiveViewerSessionIdentity = {
  id: string;
  vendorId: string;
  liveId: string;
  expiresAt: Date;
};

/** The time of a seat decision: read again, never before the request's own `now`. */
function seatDecisionTime(input: AdmissionInput, now: Date) {
  const fresh = input.clock ? input.clock() : now;
  return fresh > now ? fresh : now;
}

/** Whether a session row still holds its seat at `checkedAt`, with the safety margin (review m-1). */
function holdsSeat(row: { expiresAt: Date }, checkedAt: Date) {
  return row.expiresAt.getTime() > checkedAt.getTime() + LIVE_VIEWER_SEAT_SAFETY_MARGIN_MS;
}

function isValidViewerToken(value: string | null | undefined): value is string {
  return Boolean(value && LIVE_VIEWER_TOKEN_PATTERN.test(value));
}

export function hashLiveViewerToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function createLiveViewerToken() {
  return randomBytes(32).toString("base64url");
}

function readCookieValue(header: string | null, name: string) {
  if (!header) return null;
  for (const segment of header.split(";")) {
    const separator = segment.indexOf("=");
    if (separator < 0 || segment.slice(0, separator).trim() !== name) continue;
    const value = segment.slice(separator + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return null;
    }
  }
  return null;
}

/** Per-Live admission cookie name; the Live id is hashed so any id shape is a legal cookie name. */
export function liveViewerSessionCookieName(liveId: string) {
  return `${LIVE_VIEWER_SESSION_COOKIE_PREFIX}_${createHash("sha256").update(`live-viewer-cookie:${liveId}`).digest("hex").slice(0, 24)}`;
}

/**
 * The admission token this browser holds for `liveId`: only this Live's own
 * cookie. Every consumer still checks the token's session row against the
 * exact vendor/live.
 */
export function liveViewerTokenFromRequest(request: Request, liveId: string) {
  const scoped = readCookieValue(request.headers.get("cookie"), liveViewerSessionCookieName(liveId));
  return isValidViewerToken(scoped) ? scoped : null;
}

/** Returns true only when an opaque viewer session is active for this exact vendor/live pair. */
export async function hasActiveLiveViewerSession(
  db: PrismaClient,
  input: { vendorId: string; liveId: string; token: string; now?: Date },
) {
  const session = await db.liveViewerSession.findUnique({
    where: { tokenHash: hashLiveViewerToken(input.token) },
    select: { vendorId: true, liveId: true, expiresAt: true },
  });
  const now = input.now ?? new Date();
  return Boolean(
    session
    && session.vendorId === input.vendorId
    && session.liveId === input.liveId
    && session.expiresAt > now,
  );
}

export function liveViewerCookieOptions(request: Request) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: new URL(request.url).protocol === "https:",
    path: "/",
    maxAge: Math.ceil(LIVE_VIEWER_SESSION_TTL_MS / 1000),
  };
}

function activeSessionWhere(vendorId: string, liveId: string, now: Date, tokenHash?: string) {
  return {
    vendorId,
    liveId,
    expiresAt: { gt: now },
    ...(tokenHash ? { tokenHash: { not: tokenHash } } : {}),
  };
}

function monthKey(date: Date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function assertCreditsAvailable(
  usageLimit: { creditsLimit: number; creditsUsed: number } | null,
  stopWhenCreditsBelow: number,
) {
  if (!usageLimit || usageLimit.creditsLimit <= 0) return;
  const remainingCredits = Math.max(0, usageLimit.creditsLimit - usageLimit.creditsUsed);
  if (remainingCredits < stopWhenCreditsBelow) {
    throw new LiveQuotaAdmissionError("credits_below_threshold");
  }
}

/** The admitted fixed session (指定場次), kept out of admitWithinTransaction's branch count. */
function fixedSessionIdOf(session: { id: string } | null) {
  return session ? session.id : null;
}

async function admitWithinTransaction(tx: Prisma.TransactionClient, input: AdmissionInput) {
  const now = input.now ?? new Date();
  const live = await tx.live.findFirst({
    where: {
      id: input.liveId,
      vendorId: input.vendorId,
      ...publicLiveAvailabilityWhere(),
    },
    select: {
      ...EVERGREEN_LIVE_SELECT,
      ...FIXED_SESSION_LIVE_SELECT,
      id: true,
      vendorId: true,
      streamMode: true,
      scheduledAt: true,
      status: true,
      startedAt: true,
      endedAt: true,
      replayAvailableUntil: true,
      replayEnabled: true,
      quotaPolicy: true,
      vendor: { select: { timezone: true } },
      video: { select: { vendorId: true, durationSec: true, sourceType: true, status: true, cloudflareReadyToStream: true, cloudflareLiveInputUid: true, liveInputStatus: true } },
      form: { select: { vendorId: true, isActive: true, fields: true } },
      messageTemplate: { select: { vendorId: true, channel: true, trigger: true, isActive: true, subject: true, body: true } },
      interactionScript: { select: { vendorId: true, status: true } },
      products: {
        select: {
          vendorId: true,
          product: { select: { vendorId: true, isActive: true, fulfillmentTypeConfirmed: true } },
        },
      },
    },
  });
  if (!live || !getRuntimeLivePublishReadiness(live).ready) {
    throw new LiveQuotaAdmissionError("live_not_found");
  }
  // Evergreen Lives admit only a visitor whose own signed session is playing
  // or in replay; the waiting room never consumes viewer capacity. A
  // fixed-session Live does the same with the session the viewer follows.
  const fixedSession = await resolveViewerFixedSessionForLive(tx, live, {
    registrationToken: input.registrationToken,
    sessionHintToken: input.sessionHintToken,
    now,
  });
  const { state: runtimeState } = resolveViewerLiveRuntime(live, {
    vendorTimezone: live.vendor?.timezone,
    evergreenToken: input.evergreenToken,
    now,
    fixedSession,
  });
  if (runtimeState !== "playing" && runtimeState !== "replay") {
    throw new LiveQuotaAdmissionError("live_not_found");
  }

  const policy = parseLiveQuotaPolicy(live.quotaPolicy);
  const quotaMemberIds = [
    ...policy.customAllocations.map((allocation) => allocation.membershipId),
    ...policy.memberQuotas.map((quota) => quota.membershipId),
  ];
  // While funnel_binding is closed no card can be bound, so quota admission
  // does not demand one; every other quota limit below still applies (F-002).
  if ((quotaMemberIds.length > 0 || policy.pageQuotas.length > 0) && await isCardBindingRequiredForVendor(tx, input.vendorId)) {
    try {
      await assertPaymentMethodReferenceForQuota(tx, {
        vendorId: input.vendorId,
        payerScope: policy.quotaPayerScope,
        memberIds: quotaMemberIds,
        now,
      });
    } catch (error) {
      if (error instanceof PaymentMethodReferenceRequiredError) {
        throw new LiveQuotaAdmissionError("payment_method_required");
      }
      throw error;
    }
  }

  const usageLimit = await tx.vendorUsageLimit.findUnique({
    where: { vendorId: input.vendorId },
    select: { entitlementStatus: true, creditsLimit: true, creditsUsed: true, streamMinutesLimit: true, streamMinutesUsed: true, resetAt: true },
  });
  if (usageLimit?.entitlementStatus === "revoked") throw new LiveQuotaAdmissionError("subscription_refunded");
  assertCreditsAvailable(usageLimit, policy.stopWhenCreditsBelow);
  const streamMinutesLimit = usageLimit?.streamMinutesLimit ?? 0;
  if (streamMinutesLimit > 0) {
    // One-row read of the vendor-month total (F-092) instead of a month-long
    // ledger scan inside this Serializable admission transaction.
    const ledgerSeconds = await readVendorStreamUsageSeconds(tx, { vendorId: input.vendorId, monthKey: monthKey(now) });
    const legacySeconds = usageLimit?.resetAt && usageLimit.resetAt > now
      ? (usageLimit.streamMinutesUsed ?? 0) * 60
      : 0;
    assertStreamQuotaAvailable({
      includedMinutes: streamMinutesLimit,
      usedSeconds: Math.max(ledgerSeconds, legacySeconds),
      requestedSeconds: 1,
    });
  }

  // `runtimeState`: whether this viewer's own session is playing or in its
  // replay (Q-11 viewer_watch_progress only credits time while it plays);
  // `fixedSessionId`: the fixed session (指定場次) this viewer was admitted to.
  const admitted = { runtimeState, fixedSessionId: fixedSessionIdOf(fixedSession) };
  if (input.renewal) return { ...await renewOwnSession(tx, input, input.renewal, now), ...admitted };
  return { ...await admitFirstEntry(tx, input, policy.maxConcurrentViewers, now), ...admitted };
}

/**
 * A browser without a verified pass. Its own session of this vendor/live that
 * still holds its seat is extended as before; anything else takes a seat
 * under the viewer cap. A12-05: its own session row that already expired, or
 * ends within the safety margin, is no longer extended for free; it needs a
 * free seat like a new viewer (not counted against itself), and then keeps
 * its token (and so its interaction identity).
 */
async function admitFirstEntry(tx: Prisma.TransactionClient, input: AdmissionInput, maxConcurrentViewers: number, now: Date) {
  const requestedToken = isValidViewerToken(input.token) ? input.token : null;
  const existing = requestedToken
    ? await tx.liveViewerSession.findUnique({
        where: { tokenHash: hashLiveViewerToken(requestedToken) },
        select: { id: true, vendorId: true, liveId: true, expiresAt: true },
      }) as LiveViewerSessionIdentity | null
    : null;
  const ownRow = requestedToken && existing?.vendorId === input.vendorId && existing.liveId === input.liveId ? existing : null;
  const checkedAt = seatDecisionTime(input, now);
  const expiresAt = new Date(checkedAt.getTime() + LIVE_VIEWER_SESSION_TTL_MS);

  if (!ownRow || !holdsSeat(ownRow, checkedAt)) {
    // Counted at the request's own (earlier) time, so a session that ended
    // meanwhile still counts. An own row taking a seat afresh is left out.
    const activeSessions = await tx.liveViewerSession.count({
      where: activeSessionWhere(input.vendorId, input.liveId, now, ownRow && requestedToken ? hashLiveViewerToken(requestedToken) : undefined),
    });
    if (activeSessions >= maxConcurrentViewers) {
      throw new LiveQuotaAdmissionError("viewer_limit_reached");
    }
  }

  if (requestedToken && ownRow) {
    await tx.liveViewerSession.update({
      where: { id: ownRow.id },
      data: { lastSeenAt: checkedAt, expiresAt },
    });
    return { token: requestedToken, expiresAt, reused: true, sessionId: ownRow.id };
  }

  const token = createLiveViewerToken();
  const created = await tx.liveViewerSession.create({
    data: {
      vendorId: input.vendorId,
      liveId: input.liveId,
      tokenHash: hashLiveViewerToken(token),
      lastSeenAt: checkedAt,
      expiresAt,
    },
    select: { id: true },
  });
  return { token, expiresAt, reused: false, sessionId: created.id };
}

/**
 * A12-05: the renewal of a viewer that holds a verified pass. One conditional
 * update of its own row: the pass's session id, this vendor/live, this
 * admission token, and still holding its seat (more than the safety margin
 * from its end) at a time read right before the update (review m-1). It
 * never counts capacity or creates a row; a row that is gone (released),
 * expired or about to expire is `renewal_session_missing`, and the route
 * admits the request afresh as a first entry with the usual capacity check.
 */
async function renewOwnSession(
  tx: Prisma.TransactionClient,
  input: AdmissionInput,
  renewal: { viewerSessionId: string },
  now: Date,
) {
  const token = isValidViewerToken(input.token) ? input.token : null;
  if (!token) throw new LiveQuotaAdmissionError("renewal_session_missing");
  const checkedAt = seatDecisionTime(input, now);
  const expiresAt = new Date(checkedAt.getTime() + LIVE_VIEWER_SESSION_TTL_MS);
  const renewed = await tx.liveViewerSession.updateMany({
    where: {
      id: renewal.viewerSessionId,
      vendorId: input.vendorId,
      liveId: input.liveId,
      tokenHash: hashLiveViewerToken(token),
      expiresAt: { gt: new Date(checkedAt.getTime() + LIVE_VIEWER_SEAT_SAFETY_MARGIN_MS) },
    },
    data: { lastSeenAt: checkedAt, expiresAt },
  });
  if (renewed.count !== 1) throw new LiveQuotaAdmissionError("renewal_session_missing");
  return { token, expiresAt, reused: true, sessionId: renewal.viewerSessionId };
}

function isPrismaCode(error: unknown, code: string) {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === code;
}

/** Retry delay of /api/live-interactions (20-60 ms); admission itself uses withSerializableRetry. */
export function liveAdmissionRetryDelayMs(attempt: number, jitter: number) {
  const normalizedAttempt = Number.isFinite(attempt) ? Math.trunc(attempt) : 1;
  const normalizedJitter = Number.isFinite(jitter) ? Math.trunc(jitter) : 0;
  const boundedAttempt = Math.max(1, Math.min(LEGACY_RETRY_MAX_STEP, normalizedAttempt));
  const boundedJitter = Math.max(0, Math.min(LEGACY_RETRY_JITTER_MS, normalizedJitter));
  return (LEGACY_RETRY_BASE_MS * boundedAttempt) + boundedJitter;
}

/** A transaction abort that is safe to re-run: P2034 (also as a bare `{ code }`), 40001 or a deadlock. */
function isAdmissionConflict(error: unknown) {
  return isPrismaCode(error, "P2034") || isTransientTransactionConflict(error);
}

export async function admitLiveViewer(db: PrismaClient, input: AdmissionInput) {
  const now = input.now ?? new Date();
  // Review m-1: the seat decision reads the clock again (each retry too).
  const clock = input.clock ?? (input.now ? undefined : () => new Date());
  const transactionInput = { ...input, now, clock };

  // This write must commit independently. If quota or payment admission later
  // fails, the natural VOD completion marker must remain durable.
  await reconcileLiveRuntimeState(db, {
    vendorId: input.vendorId,
    liveId: input.liveId,
    now,
  });

  // A first entry counts the active sessions and inserts one, so it needs
  // Serializable to keep the viewer cap. A renewal (A12-05) only reads
  // entitlements and conditionally updates its own row while it still holds
  // its seat (so every first entry counts it); Read Committed takes it out of
  // the Serializable conflicts with concurrent first entries (review A12-02 M-2).
  const isolationLevel = input.renewal
    ? Prisma.TransactionIsolationLevel.ReadCommitted
    : Prisma.TransactionIsolationLevel.Serializable;
  try {
    // Every retry starts a fresh transaction and re-reads the live plus all
    // quota state through the transaction callback.
    return await withSerializableRetry(
      () => db.$transaction((tx) => admitWithinTransaction(tx, transactionInput), { isolationLevel }),
      {
        attempts: LIVE_ADMISSION_MAX_ATTEMPTS,
        baseDelayMs: LIVE_ADMISSION_RETRY_BASE_DELAY_MS,
        maxDelayMs: LIVE_ADMISSION_RETRY_MAX_DELAY_MS,
        retryOn: isAdmissionConflict,
      },
    );
  } catch (error) {
    if (isAdmissionConflict(error)) throw new LiveQuotaAdmissionError("admission_busy");
    throw error;
  }
}

export async function releaseLiveViewer(db: PrismaClient, input: Omit<AdmissionInput, "now">) {
  const token = isValidViewerToken(input.token) ? input.token : null;
  if (!token) return 0;
  const result = await db.liveViewerSession.deleteMany({
    where: {
      vendorId: input.vendorId,
      liveId: input.liveId,
      tokenHash: hashLiveViewerToken(token),
    },
  });
  return result.count;
}
