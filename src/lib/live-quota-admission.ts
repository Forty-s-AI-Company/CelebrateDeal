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
import { isLockTimeout, isTransientTransactionConflict, withSerializableRetry } from "@/lib/serializable-retry";
import { captureThrottledOperationalError } from "@/lib/operational-error-throttle";

/**
 * Prefix of the per-Live admission cookie, never a cookie name by itself.
 * Before A7-06 every Live shared one cookie of exactly this name, so two Lives
 * open in one browser overwrote each other's token. A10-03 stopped reading
 * that shared cookie: a browser that still holds one is simply admitted afresh.
 */
const LIVE_VIEWER_SESSION_COOKIE_PREFIX = "celebratedeal_live_viewer";
export const LIVE_VIEWER_SESSION_TTL_MS = 90_000;
/**
 * A12-05: attempts of one admission transaction on a transaction conflict
 * (P2034, 40001) or deadlock, with exponential backoff and full jitter
 * (withSerializableRetry): at most 25, 50, 100 and 200 ms, so the whole
 * series stays under about half a second of waiting inside one request.
 * A14-08: no admission transaction runs Serializable any more, so this is
 * only a safety net; the seat transaction queues on its lock instead.
 */
export const LIVE_ADMISSION_MAX_ATTEMPTS = 5;
/**
 * A14-08: the longest a first entry waits in the database for its Live's
 * seat lock. A wait that runs out (55P03) answers `admission_busy` (503,
 * retryable), as a Serializable conflict did before; it is never retried
 * inside the request.
 */
export const LIVE_ADMISSION_SEAT_LOCK_TIMEOUT_MS = 2_000;
export const LIVE_ADMISSION_SEAT_LOCK_TIMEOUT = `${LIVE_ADMISSION_SEAT_LOCK_TIMEOUT_MS}ms`;
/**
 * A14-08: Prisma bounds of the seat transactions and of a renewal (wait for a
 * connection; whole transaction, lock wait included). Review NIT-1: a lock-free
 * extension is safe only while "time read → commit" stays below the seat
 * safety margin (minus the clock difference between instances), so the
 * transaction timeout must stay below LIVE_VIEWER_SEAT_SAFETY_MARGIN_MS.
 */
export const LIVE_ADMISSION_SEAT_MAX_WAIT_MS = 2_000;
export const LIVE_ADMISSION_SEAT_TIMEOUT_MS = 4_000;
/** Read Committed with the bounds above: the seat transactions and a renewal. */
const SEAT_TRANSACTION_OPTIONS = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  maxWait: LIVE_ADMISSION_SEAT_MAX_WAIT_MS,
  timeout: LIVE_ADMISSION_SEAT_TIMEOUT_MS,
};
/**
 * A14-08 review MAJOR-1: per instance, one first entry per Live waits for the
 * seat lock in the database (holding a pooled connection); the others queue
 * in memory, without a connection, for at most this long, and at most this
 * many at once. Either limit answers `admission_busy` (503, retryable).
 */
export const LIVE_ADMISSION_SEAT_QUEUE_WAIT_MS = 2_000;
export const LIVE_ADMISSION_SEAT_QUEUE_MAX_WAITERS = 100;
/**
 * A15-04 (A14-08 recheck MINOR-A): the turn of the first entry at the head of
 * a Live's in-memory queue is a lease. A healthy seat transaction ends within
 * its Prisma bounds: at most `maxWait` for a connection, then at most
 * `timeout` for the whole transaction (the lock wait included); the extra
 * second covers the closing round trip and a busy event loop. A turn still
 * running after that is stuck on a query Prisma does not interrupt (for
 * example a half-open socket): the next one in line starts anyway, so one
 * stuck request no longer holds every first entry of its Live on this
 * instance until the operating system's TCP timeout. Safe because the queue
 * only spares connections: the seat itself is still decided under the Live's
 * advisory lock in the database (takeSeat). Each expired lease lets one more
 * operation run, so one more connection may wait for that lock; while turn
 * after turn stalls (for example a half-open path to the pooler), how many
 * run at once is bounded by the instance's connection pool (later ones get
 * P2028 after `maxWait`), never by anything the viewer cap relies on.
 */
export const LIVE_ADMISSION_SEAT_LEASE_MS = LIVE_ADMISSION_SEAT_MAX_WAIT_MS + LIVE_ADMISSION_SEAT_TIMEOUT_MS + 1_000;
const LIVE_ADMISSION_SEAT_LOCK_NAMESPACE = "live-admission-seat:";
/**
 * A12-05 review m-1: a viewer session closer than this to its end no longer
 * counts as "already holding a seat". Extending it then needs a free seat,
 * checked under the Live's seat lock (A14-08), like a new viewer.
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
  /**
   * A15-04 (A14-08 recheck NIT-B): the request's abort signal (the route
   * passes `request.signal`, which Next.js aborts when the client goes away).
   * A first entry whose client left while it waited in the seat queue leaves
   * the queue and never takes a seat. Nothing else reads it.
   */
  signal?: AbortSignal | null;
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

/** The admitted fixed session (指定場次), kept out of checkAdmissionEntitlements' branch count. */
function fixedSessionIdOf(session: { id: string } | null) {
  return session ? session.id : null;
}

/** The models the entitlement checks read: a transaction (renewal) or the plain client (first entry, A14-08). */
type AdmissionReader = Pick<
  Prisma.TransactionClient,
  "live" | "formSubmission" | "liveSession" | "vendor" | "paymentMethodReference" | "vendorUsageLimit" | "streamUsageMonthlyCounter" | "streamUsageLedgerEntry"
>;

/**
 * Every read-only check of an admission, first entry and renewal alike: the
 * Live exists for this vendor and is publicly available and publish-ready,
 * this viewer's own session is playing or in replay, a configured quota has
 * its payment method, the entitlement is not revoked, credits are above the
 * threshold and stream minutes are left. Writes nothing.
 *
 * A14-08: a first entry runs these before (outside) its short seat
 * transaction, so they are "checked right before the seat is taken" instead
 * of "in the seat's own snapshot". In between lie the in-memory queue, the
 * wait for a connection and the wait for the lock (several seconds at worst):
 * a revocation, an end, or a lowered `maxConcurrentViewers` that commits then
 * still lets every request of that burst already past these checks in on the
 * old values (review NIT-2), until each one's next renewal (every 30 s) runs
 * the same checks again; the heartbeat (/api/stream-usage) checks too.
 * Accepted like A13-07 NIT-1. The count itself always runs under the seat lock.
 *
 * A15-04 decided against running the independent reads in parallel (A14-08
 * review NIT-3): the only read that needs nothing of the Live is the vendor's
 * usage (then its stream minutes). Reading it alongside the Live would give up
 * "a refused Live (waiting room, ended, not publish-ready) or a missing payment
 * method does no quota read", and would make every first entry hold two pooled
 * connections at once during a burst, when the pool is the scarce resource
 * (review MAJOR-1). The saved round trips lie outside the seat lock, so they
 * would not raise how fast one Live admits.
 *
 * A16-04 looked again for a renewal, which runs these reads inside its one
 * interactive transaction. The independent chains are the Live (then its
 * fixed session, card-binding gate and payment method, which all need the
 * Live's policy) and the vendor's usage (then its stream minutes); every other
 * read needs the Live. But one transaction is one connection, and Prisma runs
 * its statements strictly one after another: measured on PostgreSQL 16, three
 * statements sent together with Promise.all ran back to back on the server,
 * and six 5 ms statements took 39 ms instead of 42 ms (medians of 40 rounds:
 * under half a millisecond per statement). So the reads stay in order: the
 * renewal keeps its error order and "a refused Live reads no quota", and does
 * not get faster in any way that matters.
 */
async function checkAdmissionEntitlements(tx: AdmissionReader, input: AdmissionInput, now: Date) {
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
    // ledger scan on every admission.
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
  return {
    maxConcurrentViewers: policy.maxConcurrentViewers,
    admitted: { runtimeState, fixedSessionId: fixedSessionIdOf(fixedSession) },
  };
}

/** A14-08: the seat lock of one Live, scoped to its vendor; no other advisory lock uses this namespace. */
export function liveAdmissionSeatLockKey(vendorId: string, liveId: string) {
  return `${LIVE_ADMISSION_SEAT_LOCK_NAMESPACE}${vendorId}:${liveId}`;
}

/** This admission token's own session row of this exact vendor/live, or null. Read-only: a transaction or the plain client. */
async function readOwnSession(tx: Pick<Prisma.TransactionClient, "liveViewerSession">, input: AdmissionInput, tokenHash: string) {
  const existing = await tx.liveViewerSession.findUnique({
    where: { tokenHash },
    select: { id: true, vendorId: true, liveId: true, expiresAt: true },
  }) as LiveViewerSessionIdentity | null;
  return existing?.vendorId === input.vendorId && existing.liveId === input.liveId ? existing : null;
}

/**
 * Extends its own row only while it still holds its seat (more than the
 * safety margin from its end) at a time read right before the update, with
 * the renewal's conditional update. It is already counted by every first
 * entry, so this adds no seat and needs no seat lock. Null when the row no
 * longer holds its seat.
 */
async function extendHeldSeat(
  tx: Prisma.TransactionClient,
  input: AdmissionInput,
  own: LiveViewerSessionIdentity,
  token: string,
  now: Date,
) {
  const checkedAt = seatDecisionTime(input, now);
  if (!holdsSeat(own, checkedAt)) return null;
  const expiresAt = new Date(checkedAt.getTime() + LIVE_VIEWER_SESSION_TTL_MS);
  const extended = await tx.liveViewerSession.updateMany({
    where: {
      id: own.id,
      vendorId: input.vendorId,
      liveId: input.liveId,
      tokenHash: hashLiveViewerToken(token),
      expiresAt: { gt: new Date(checkedAt.getTime() + LIVE_VIEWER_SEAT_SAFETY_MARGIN_MS) },
    },
    data: { lastSeenAt: checkedAt, expiresAt },
  });
  return extended.count === 1 ? { token, expiresAt, reused: true, sessionId: own.id } : null;
}

/**
 * A browser without a verified pass. Its own session of this vendor/live that
 * still holds its seat is extended as before; anything else takes a seat
 * under the viewer cap. A12-05: its own session row that already expired, or
 * ends within the safety margin, is no longer extended for free; it needs a
 * free seat like a new viewer (not counted against itself), and then keeps
 * its token (and so its interaction identity).
 *
 * A14-08: one short Read Committed transaction instead of a Serializable one.
 * Taking a seat (a new row, or reviving its own row that no longer holds
 * one) happens only under this Live's transaction-scoped advisory lock, and
 * the count runs after the lock is granted: in Read Committed every
 * statement takes a new snapshot, and the previous holder released the lock
 * only by committing, so its seat is always counted. These are the only
 * writes that add a seat (PRISMA_INVARIANTS.md); extending a row that still
 * holds its seat (here and in renewals) and releasing one never raise the
 * count, so they take no lock (and do not queue for it).
 *
 * Review MAJOR-1: a request that needs the lock first queues in memory per
 * Live (withSeatQueue), so per instance only one of them at a time holds a
 * pooled connection while it waits in the database. A wait longer than the
 * lock timeout aborts the transaction (55P03) and answers `admission_busy`.
 *
 * A15-04 (A14-08 recheck NIT-A): its own row is looked up with the plain
 * client, so a token without a row of this Live (an expired or released
 * cookie) or a row that no longer holds its seat goes to the queue without
 * opening a transaction first. Only a row that still holds its seat opens the
 * short transaction that extends it. That extension stays inside an
 * interactive transaction on purpose: its decision time is read inside the
 * callback, after the connection was granted, so "time read → commit" is
 * bounded by the transaction timeout (review NIT-1). A plain `updateMany`
 * would read the time before waiting for a pooled connection (up to the
 * pool timeout), and could then revive a row whose seat went to someone else.
 */
async function admitFirstEntry(db: PrismaClient, input: AdmissionInput, maxConcurrentViewers: number, now: Date) {
  const requestedToken = isValidViewerToken(input.token) ? input.token : null;
  const tokenHash = requestedToken ? hashLiveViewerToken(requestedToken) : null;
  let hadOwnRow = false;
  if (requestedToken && tokenHash) {
    const own = await readOwnSession(db, input, tokenHash);
    hadOwnRow = own !== null;
    // Its own row still holding its seat: extended without queueing or the
    // lock. The update's own condition on the current row decides; a row
    // this earlier read skips is read again under the seat lock (takeSeat),
    // so a stale read only changes which path serves it.
    if (own && holdsSeat(own, seatDecisionTime(input, now))) {
      const kept = await db.$transaction((tx) => extendHeldSeat(tx, input, own, requestedToken, now), SEAT_TRANSACTION_OPTIONS);
      if (kept) return kept;
    }
  }
  return withSeatQueue(liveAdmissionSeatLockKey(input.vendorId, input.liveId), input.signal ?? null, () => takeSeat(db, input, maxConcurrentViewers, now, {
    requestedToken,
    tokenHash,
    hadOwnRow,
  }));
}

/** Why a first entry answered `admission_busy` at the seat; reported throttled (review MINOR-2), never with ids. */
type SeatBusyReason = "LOCK_TIMEOUT" | "QUEUE_TIMEOUT" | "QUEUE_FULL";

class LiveAdmissionSeatBusyError extends Error {
  constructor(public readonly code: SeatBusyReason) {
    super(`live admission seat busy: ${code}`);
    this.name = "LiveAdmissionSeatBusyError";
  }
}

function seatBusy(reason: SeatBusyReason) {
  captureThrottledOperationalError("live_admission_seat_lock_busy", new LiveAdmissionSeatBusyError(reason), {
    source: "live_admission",
    operation: "seat_lock",
    status: "busy",
    reason,
  });
  return new LiveQuotaAdmissionError("admission_busy");
}

type SeatQueue = { running: boolean; waiters: Array<{ start: () => void }> };
/** Per instance: the first entries of each Live waiting for their turn at the seat lock. Empty queues are removed. */
const seatQueues = new Map<string, SeatQueue>();

/** Test helper: how many Lives have a first entry at or waiting for the seat lock. */
export function liveAdmissionSeatQueueCountForTests() {
  return seatQueues.size;
}

/** Test helper (A15-04): how many first entries wait in memory, over every Live. */
export function liveAdmissionSeatQueueWaitersForTests() {
  let waiting = 0;
  for (const queue of seatQueues.values()) waiting += queue.waiters.length;
  return waiting;
}

/**
 * A15-04 review NIT-2: its own error class and message, so a stalled turn
 * never reads as a busy seat in monitoring (no request was refused).
 */
class LiveAdmissionSeatTurnStalledError extends Error {
  public readonly code = "LEASE_EXPIRED";

  constructor() {
    super("live admission seat queue turn stalled past its lease: LEASE_EXPIRED");
    this.name = "LiveAdmissionSeatTurnStalledError";
  }
}

/**
 * A15-04: the turn at the head of a Live's queue outlived its lease (MINOR-A)
 * and the next one in line was started anyway. Reported throttled under its
 * own key, with a fixed reason only.
 */
function reportSeatTurnStalled() {
  captureThrottledOperationalError("live_admission_seat_queue_stalled", new LiveAdmissionSeatTurnStalledError(), {
    source: "live_admission",
    operation: "seat_queue",
    status: "stalled",
    reason: "LEASE_EXPIRED",
  });
}

/**
 * A15-04 (NIT-B): the client of this first entry went away before it took a
 * seat. Answered like a busy seat (the client no longer reads the answer) and
 * not reported: a closed tab is not load.
 */
function clientGone() {
  return new LiveQuotaAdmissionError("admission_busy");
}

/**
 * Runs `operation` once no other first entry of this Live (on this instance)
 * is at the seat lock, in arrival order. A request waits at most
 * LIVE_ADMISSION_SEAT_QUEUE_WAIT_MS and is refused at once when
 * LIVE_ADMISSION_SEAT_QUEUE_MAX_WAITERS are already waiting; either answers
 * `admission_busy` (503, retryable). Waiting holds no database connection.
 *
 * A15-04:
 * - Lease (MINOR-A): a turn is handed to the next one in line when its
 *   operation ends, or after LIVE_ADMISSION_SEAT_LEASE_MS if it has not ended
 *   by then, whichever comes first; `handedOver` makes it exactly once, so a
 *   stuck operation that ends late hands over nothing (the queue may belong
 *   to its successors by then). The lease timer is cleared at the handover
 *   and is unref'd, so it never keeps an instance alive. Only an expired lease
 *   lets operations of one Live overlap on this instance: each expiry adds
 *   one, and while turns keep stalling the overlap is bounded by the
 *   connection pool (review NIT-1). Every one of them still takes the seat
 *   only under the Live's advisory lock (takeSeat), so the viewer cap stays
 *   exact, as it does across instances.
 * - Abort (NIT-B): a waiter whose `signal` aborts leaves the queue at once and
 *   never runs; one that is aborted by the time its turn comes passes the
 *   turn on without running.
 */
async function withSeatQueue<T>(key: string, signal: AbortSignal | null, operation: () => Promise<T>): Promise<T> {
  if (signal?.aborted) throw clientGone();
  let queue = seatQueues.get(key);
  if (!queue) {
    queue = { running: false, waiters: [] };
    seatQueues.set(key, queue);
  }
  const current = queue;
  if (current.running) {
    if (current.waiters.length >= LIVE_ADMISSION_SEAT_QUEUE_MAX_WAITERS) throw seatBusy("QUEUE_FULL");
    await new Promise<void>((resolve, reject) => {
      const stopWaiting = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const leave = (error: Error) => {
        stopWaiting();
        const index = current.waiters.indexOf(waiter);
        if (index >= 0) current.waiters.splice(index, 1);
        reject(error);
      };
      const waiter = {
        start: () => {
          stopWaiting();
          resolve();
        },
      };
      const onAbort = () => leave(clientGone());
      const timer = setTimeout(() => leave(seatBusy("QUEUE_TIMEOUT")), LIVE_ADMISSION_SEAT_QUEUE_WAIT_MS);
      current.waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    // Handed over by the previous request: `running` stayed true.
  } else {
    current.running = true;
  }

  let handedOver = false;
  const handOver = () => {
    if (handedOver) return;
    handedOver = true;
    clearTimeout(lease);
    const next = current.waiters.shift();
    if (next) {
      next.start();
    } else {
      current.running = false;
      if (seatQueues.get(key) === current) seatQueues.delete(key);
    }
  };
  const lease = setTimeout(() => {
    reportSeatTurnStalled();
    handOver();
  }, LIVE_ADMISSION_SEAT_LEASE_MS);
  lease.unref?.();
  try {
    if (signal?.aborted) throw clientGone();
    return await operation();
  } finally {
    handOver();
  }
}

/** Takes a seat under the Live's advisory lock (see admitFirstEntry). */
async function takeSeat(
  db: PrismaClient,
  input: AdmissionInput,
  maxConcurrentViewers: number,
  now: Date,
  { requestedToken, tokenHash, hadOwnRow }: { requestedToken: string | null; tokenHash: string | null; hadOwnRow: boolean },
) {
  return db.$transaction(async (tx) => {
    // Separate statements, so lock_timeout is set before the lock is requested.
    await tx.$executeRaw`SELECT pg_catalog.set_config('lock_timeout', ${LIVE_ADMISSION_SEAT_LOCK_TIMEOUT}, true)`;
    try {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${liveAdmissionSeatLockKey(input.vendorId, input.liveId)}, 0))`;
    } catch (error) {
      // Review MINOR-1: only this statement's lock_timeout (55P03) is "busy";
      // any other error, a cancel (57014) included, stays unexpected.
      if (isLockTimeout(error)) throw seatBusy("LOCK_TIMEOUT");
      throw error;
    }

    // Read again under the lock: a request of the same browser may have
    // extended or released its row meanwhile. A token without a row of this
    // Live never gains one (tokens are server-generated), so it is not re-read.
    const ownLocked = hadOwnRow && tokenHash ? await readOwnSession(tx, input, tokenHash) : null;
    if (ownLocked && requestedToken) {
      const kept = await extendHeldSeat(tx, input, ownLocked, requestedToken, now);
      if (kept) return kept;
    }

    // Counted at the request's own (earlier) time, so a session that ended
    // meanwhile still counts. An own row taking a seat afresh is left out.
    const activeSessions = await tx.liveViewerSession.count({
      where: activeSessionWhere(input.vendorId, input.liveId, now, ownLocked && tokenHash ? tokenHash : undefined),
    });
    if (activeSessions >= maxConcurrentViewers) {
      throw new LiveQuotaAdmissionError("viewer_limit_reached");
    }

    const checkedAt = seatDecisionTime(input, now);
    const expiresAt = new Date(checkedAt.getTime() + LIVE_VIEWER_SESSION_TTL_MS);
    if (ownLocked && requestedToken && tokenHash) {
      // Its own row takes the free seat again and keeps its token. A row
      // released meanwhile updates nothing: a new session takes the seat.
      const revived = await tx.liveViewerSession.updateMany({
        where: { id: ownLocked.id, vendorId: input.vendorId, liveId: input.liveId, tokenHash },
        data: { lastSeenAt: checkedAt, expiresAt },
      });
      if (revived.count === 1) return { token: requestedToken, expiresAt, reused: true, sessionId: ownLocked.id };
    }
    return createViewerSession(tx, input, checkedAt, expiresAt);
  }, SEAT_TRANSACTION_OPTIONS);
}

async function createViewerSession(tx: Prisma.TransactionClient, input: AdmissionInput, checkedAt: Date, expiresAt: Date) {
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

  const retryOnConflict = <T>(operation: () => Promise<T>) => withSerializableRetry(operation, {
    attempts: LIVE_ADMISSION_MAX_ATTEMPTS,
    baseDelayMs: LIVE_ADMISSION_RETRY_BASE_DELAY_MS,
    maxDelayMs: LIVE_ADMISSION_RETRY_MAX_DELAY_MS,
    retryOn: isAdmissionConflict,
  });
  try {
    if (input.renewal) {
      // A renewal (A12-05) only reads entitlements and conditionally updates
      // its own row while it still holds its seat (so every first entry
      // counts it): one Read Committed transaction, re-run whole on a conflict.
      // Review NIT-1: its timeout stays below the seat safety margin, like the
      // seat transactions, because it extends a row without the seat lock.
      const renewal = input.renewal;
      return await retryOnConflict(() => db.$transaction(async (tx) => {
        const { admitted } = await checkAdmissionEntitlements(tx, transactionInput, now);
        return { ...await renewOwnSession(tx, transactionInput, renewal, now), ...admitted };
      }, SEAT_TRANSACTION_OPTIONS));
    }
    // A14-08: a first entry reads its entitlements first, outside any
    // transaction, then takes or keeps its seat in a short Read Committed
    // transaction under the Live's seat lock (admitFirstEntry). Before A14-08
    // all of it ran Serializable: two overlapping first entries of one Live
    // always conflicted, and a large Live's predicate locks could escalate to
    // the whole LiveViewerSession table, aborting other vendors' admissions.
    const { maxConcurrentViewers, admitted } = await checkAdmissionEntitlements(db, transactionInput, now);
    return { ...await retryOnConflict(() => admitFirstEntry(db, transactionInput, maxConcurrentViewers, now)), ...admitted };
  } catch (error) {
    // A seat lock wait that ran out already answers admission_busy (takeSeat).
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
