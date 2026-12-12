import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { BlacklistIdentifierType, matchesBlacklistKeyword, normalizeBlacklistIdentifier } from "@/lib/blacklist-identifiers";
import { FORM_SUBMISSION_CHAT_SESSION_COOKIE, verifyFormSubmissionChatSessionToken } from "@/lib/form-submission-chat-session";
import { LIVE_UPDATES_HIDDEN_SINCE_MAX, type ViewerRuntimeMessage as ContractViewerRuntimeMessage } from "@/lib/live-chat-contract";
import { hashLiveViewerToken, hasActiveLiveViewerSession } from "@/lib/live-quota-admission";
import { verifyLiveViewerPass } from "@/lib/live-viewer-pass";
import { findActiveLiveViewerProfile, liveViewerAvatarUrl, touchLiveViewerProfile, type LiveViewerProfileModeration } from "@/lib/live-viewer-profile";
import { normalizeClientIp } from "@/lib/request-client-ip";
import { DERIVED_KEY_ROTATIONS } from "@/lib/derived-key-rotation";
import { deriveSensitiveDataKey } from "@/lib/sensitive-data";
import { SERVER_CLOCK_SKEW_MS } from "@/lib/server-clock-skew";

export const LIVE_CHAT_PAGE_SIZE = 50;
export const LIVE_CHAT_CURSOR_MAX_LENGTH = 256;
// Rotated after #485 (tier 2): a cursor only lives for one polling session.
export const LIVE_CHAT_CURSOR_PURPOSE = DERIVED_KEY_ROTATIONS.liveChatCursor.current;

const MAX_DISPLAY_NAME_LENGTH = 160;
const CHAT_COOKIE_MAX_LENGTH = 320;
const LIVE_VIEWER_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
/** Read-poll blacklist cache (F-091): writes always read the database. */
export const LIVE_CHAT_BLACKLIST_CACHE_TTL_MS = 60_000;
const LIVE_CHAT_BLACKLIST_CACHE_MAX_VENDORS = 1_000;
const UUID_PATTERN = z.string().uuid();

export const ViewerChatQuerySchema = z.object({
  vendorId: z.string().trim().min(1).max(128),
  liveId: z.string().trim().min(1).max(128),
  cursor: z.string().trim().min(1).max(LIVE_CHAT_CURSOR_MAX_LENGTH).optional(),
}).strict();

export const ViewerChatPostSchema = z.object({
  vendorId: z.string().trim().min(1).max(128),
  liveId: z.string().trim().min(1).max(128),
  clientMessageId: UUID_PATTERN,
  body: z.string().trim().min(1).max(1_000),
}).strict();

export type ViewerChatQuery = z.infer<typeof ViewerChatQuerySchema>;
export type ViewerChatPost = z.infer<typeof ViewerChatPostSchema>;

export type ViewerRuntimeMessage = ContractViewerRuntimeMessage;

export type ViewerChatListResult = {
  messages: ViewerRuntimeMessage[];
  nextCursor: string | null;
  viewer: {
    canPost: boolean;
    displayName: string | null;
    reason: "verification_required" | "blocked" | null;
  };
};

export type ViewerChatCreateResult = {
  message: ViewerRuntimeMessage;
  created: boolean;
};

export class LiveChatError extends Error {
  constructor(
    public readonly code:
      | "access_denied"
      | "blocked"
      | "keyword_blocked"
      | "idempotency_conflict"
      | "transaction_conflict"
      | "invalid_cursor",
  ) {
    super(code);
    this.name = "LiveChatError";
  }
}

type StoredViewerMessage = {
  id: string;
  vendorId: string;
  liveId: string;
  formSubmissionId: string | null;
  roleId: string | null;
  authorName: string;
  body: string;
  source: string;
  status: string;
  isSimulated: boolean;
  createdAt: Date;
  viewerProfileId?: string | null;
  /** Set when the retention sweep deleted this message's profile. */
  viewerProfileRemovedAt?: Date | null;
  /** The viewer's current nickname profile in this live, when it posted with one. */
  viewerProfile?: { nickname: string; avatarSeed: string; normalizedNickname: string | null } | null;
  /** The author's contact, read only to apply the vendor blacklist to the nickname. */
  formSubmission?: { email: string; phone: string | null } | null;
};

type LiveChatModels = Pick<
  PrismaClient,
  "formSubmission" | "liveViewerSession" | "blacklist" | "liveChatMessage" | "liveViewerProfile"
>;

type LiveChatDatabase = LiveChatModels & Pick<PrismaClient, "$transaction" | "$queryRaw">;

type ViewerChatContext = {
  submission: {
    id: string;
    name: string;
    email: string;
    phone: string | null;
  };
  admissionToken: string;
};

export type ViewerChatAdmissionContext = {
  admissionToken: string;
};

type CursorValue = {
  createdAt: Date;
  id: string;
};

function isPrismaCode(error: unknown, code: string) {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function normalizeViewerBody(value: string) {
  const normalized = value.normalize("NFKC").trim();
  return normalized && Array.from(normalized).length <= 1_000 ? normalized : null;
}

function normalizeDisplayName(value: string) {
  const normalized = value.normalize("NFKC").trim();
  return normalized && Array.from(normalized).length <= MAX_DISPLAY_NAME_LENGTH ? normalized : "觀眾";
}

function readCookieValue(request: Request, name: string) {
  const header = request.headers.get("cookie");
  if (!header || header.length > 8_192) return null;
  let found: string | null = null;
  for (const segment of header.split(";")) {
    const separator = segment.indexOf("=");
    if (separator < 0 || segment.slice(0, separator).trim() !== name) continue;
    if (found !== null) return null;
    const rawValue = segment.slice(separator + 1).trim();
    try {
      found = decodeURIComponent(rawValue);
    } catch {
      return null;
    }
  }
  return found;
}

export function formSubmissionChatSessionTokenFromRequest(request: Request) {
  const token = readCookieValue(request, FORM_SUBMISSION_CHAT_SESSION_COOKIE);
  return token && token.length <= CHAT_COOKIE_MAX_LENGTH ? token : null;
}

// Short alias for route and consumer code that refers to the fss1 claim as a
// chat session token rather than repeating the cookie's storage name.
export const chatSessionTokenFromRequest = formSubmissionChatSessionTokenFromRequest;

function cursorSignature(payload: string) {
  return createHmac("sha256", deriveSensitiveDataKey(LIVE_CHAT_CURSOR_PURPOSE))
    .update(payload)
    .digest("base64url");
}

export function encodeLiveChatCursor(value: CursorValue) {
  const payload = Buffer.from(JSON.stringify({
    version: 1,
    createdAt: value.createdAt.toISOString(),
    id: value.id,
  }), "utf8").toString("base64url");
  return `${payload}.${cursorSignature(payload)}`;
}

export function decodeLiveChatCursor(value: string | undefined): CursorValue | null {
  if (!value || value.length > LIVE_CHAT_CURSOR_MAX_LENGTH || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(value)) {
    return null;
  }
  const [payload, suppliedSignature] = value.split(".");
  if (!payload || !suppliedSignature || suppliedSignature.length !== 43) return null;

  let expectedSignature: string;
  try {
    expectedSignature = cursorSignature(payload);
  } catch {
    return null;
  }
  const expected = Buffer.from(expectedSignature, "utf8");
  const supplied = Buffer.from(suppliedSignature, "utf8");
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return null;

  try {
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      version?: unknown;
      createdAt?: unknown;
      id?: unknown;
    };
    if (decoded.version !== 1 || typeof decoded.createdAt !== "string" || typeof decoded.id !== "string") return null;
    if (decoded.id.length < 1 || decoded.id.length > 128) return null;
    const createdAt = new Date(decoded.createdAt);
    if (!Number.isFinite(createdAt.getTime())) return null;
    return { createdAt, id: decoded.id };
  } catch {
    return null;
  }
}

const LIVE_UPDATES_CURSOR_VERSION = 2;
export const LIVE_UPDATES_CURSOR_MAX_LENGTH = 320;
/** A since poll re-reads this much history; clients dedupe by id. */
export const LIVE_UPDATES_LOOKBACK_MS = 5_000;
/**
 * Every poll reports viewer rows the merchant hid in this live, so open viewer
 * pages drop them whatever their age. The ids come from a short per-instance
 * cache (one read per live per TTL, not one per viewer poll) over the partial
 * index `LiveChatMessage_hidden_vendorId_liveId_updatedAt_idx`. At most
 * LIVE_UPDATES_HIDDEN_MAX ids are kept, the most recently hidden first; beyond
 * that the oldest hides stop being retracted on pages that already show them
 * (a reload still hides them, the list read only returns visible rows).
 *
 * A8-05 (A7-03 review MINOR-B): a poll without `hiddenSince` gets every cached
 * id. Each response carries `hiddenSince` (when its cached read started); a
 * poll that sends it back gets only the rows hidden since then, less
 * LIVE_UPDATES_HIDDEN_LOOKBACK_MS. The client drops the watermark on its
 * periodic resync and whenever it starts over, and so falls back to the full
 * list from time to time.
 */
export const LIVE_UPDATES_HIDDEN_CACHE_TTL_MS = 5_000;
export const LIVE_UPDATES_HIDDEN_MAX = 500;
/**
 * `updatedAt` is written by whichever instance ran the moderation action, on
 * its own clock, before its UPDATE commits. Re-sending what was hidden in the
 * minute before the watermark, plus the allowed clock skew, covers both, so a
 * hide that one cached read just missed still reaches the next poll.
 */
export const LIVE_UPDATES_HIDDEN_LOOKBACK_MS = SERVER_CLOCK_SKEW_MS + 60_000;
export { LIVE_UPDATES_HIDDEN_SINCE_MAX };
const LIVE_UPDATES_HIDDEN_CACHE_MAX_LIVES = 500;

/**
 * Forward ("since") cursor for the merged live poll (F-091 (2)). Unlike the
 * backward paging cursor above it is bound to one live, so a cursor taken
 * from another live is rejected instead of silently reused. It encodes the
 * (createdAt, id) keyset position of the newest chat row already delivered,
 * which orders rows that share the same millisecond by id.
 */
export function encodeLiveUpdatesCursor(value: { liveId: string; createdAt: Date; id: string }) {
  const payload = Buffer.from(JSON.stringify({
    v: LIVE_UPDATES_CURSOR_VERSION,
    l: value.liveId,
    t: value.createdAt.getTime(),
    i: value.id,
  }), "utf8").toString("base64url");
  return `${payload}.${cursorSignature(payload)}`;
}

export function decodeLiveUpdatesCursor(value: string | undefined, liveId: string): CursorValue | null {
  if (!value || value.length > LIVE_UPDATES_CURSOR_MAX_LENGTH || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(value)) return null;
  const [payload, suppliedSignature] = value.split(".");
  if (!payload || !suppliedSignature || suppliedSignature.length !== 43) return null;
  let expectedSignature: string;
  try {
    expectedSignature = cursorSignature(payload);
  } catch {
    return null;
  }
  const expected = Buffer.from(expectedSignature, "utf8");
  const supplied = Buffer.from(suppliedSignature, "utf8");
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return null;
  try {
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { v?: unknown; l?: unknown; t?: unknown; i?: unknown };
    if (decoded.v !== LIVE_UPDATES_CURSOR_VERSION || decoded.l !== liveId) return null;
    if (typeof decoded.t !== "number" || !Number.isSafeInteger(decoded.t)) return null;
    if (typeof decoded.i !== "string" || decoded.i.length < 1 || decoded.i.length > 128) return null;
    const createdAt = new Date(decoded.t);
    if (!Number.isFinite(createdAt.getTime())) return null;
    return { createdAt, id: decoded.i };
  } catch {
    return null;
  }
}

export function buildViewerChatMessageId(input: {
  vendorId: string;
  liveId: string;
  submissionId: string;
  clientMessageId: string;
}) {
  const canonical = JSON.stringify([input.vendorId, input.liveId, input.submissionId, input.clientMessageId]);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function messageSelect() {
  return {
    id: true,
    vendorId: true,
    liveId: true,
    formSubmissionId: true,
    roleId: true,
    authorName: true,
    body: true,
    source: true,
    status: true,
    isSimulated: true,
    createdAt: true,
    viewerProfileId: true,
    viewerProfileRemovedAt: true,
    viewerProfile: { select: { nickname: true, avatarSeed: true, normalizedNickname: true } },
    formSubmission: { select: { email: true, phone: true } },
  } as const;
}

function isContactBlocked(rows: BlacklistRows, contact: { email: string; phone: string | null } | null | undefined) {
  if (!contact) return false;
  const current = {
    email: normalizeBlacklistIdentifier("email", contact.email),
    phone: contact.phone ? normalizeBlacklistIdentifier("phone", contact.phone) : null,
  };
  return rows.some((row) => {
    if (row.identifierType !== "email" && row.identifierType !== "phone") return false;
    const stored = normalizeBlacklistIdentifier(row.identifierType, row.identifier);
    return stored !== null && stored === current[row.identifierType];
  });
}

/** The room's default name: never the author's registration name. */
const ANONYMOUS_VIEWER_NAME = "觀眾";

/**
 * Name and avatar shown for a viewer message.
 * - No nickname ever: the registration name (decision 2).
 * - Nickname profile released (idle, name taken over) or deleted by the
 *   retention sweep: "觀眾", so a nickname never turns back into the real name.
 * - Nickname hits the vendor's keyword rules, or the author's email/phone is
 *   blacklisted (a penalty): the registration name, or "觀眾" when that name
 *   is itself keyword-blocked.
 * - Otherwise the nickname with its preset avatar.
 * IP and visitor-id rules are not known for old messages, so they never
 * downgrade a nickname here; changes show on the next poll or reload.
 */
function viewerDisplayActor(message: StoredViewerMessage, rows: BlacklistRows) {
  if (message.viewerProfileRemovedAt) return { name: ANONYMOUS_VIEWER_NAME };
  const profile = message.viewerProfileId ? message.viewerProfile ?? null : null;
  if (!profile) return { name: normalizeDisplayName(message.authorName) };
  if (isKeywordBlocked(rows, profile.nickname) || isContactBlocked(rows, message.formSubmission)) {
    return { name: isKeywordBlocked(rows, message.authorName) ? ANONYMOUS_VIEWER_NAME : normalizeDisplayName(message.authorName) };
  }
  if (profile.normalizedNickname === null) return { name: ANONYMOUS_VIEWER_NAME };
  const avatarUrl = liveViewerAvatarUrl(profile.avatarSeed);
  return { name: normalizeDisplayName(profile.nickname), ...(avatarUrl ? { avatarUrl } : {}) };
}

function toViewerRuntimeMessage(message: StoredViewerMessage, rows: BlacklistRows): ViewerRuntimeMessage | null {
  if (
    !message.id
    || message.id.length > 128
    || typeof message.authorName !== "string"
    || typeof message.body !== "string"
    || message.source !== "viewer"
    || message.status !== "visible"
    || message.isSimulated !== false
    || message.roleId !== null
    || !message.formSubmissionId
  ) return null;

  const body = normalizeViewerBody(message.body);
  if (!body) return null;
  const createdAt = message.createdAt instanceof Date ? message.createdAt : new Date(message.createdAt);
  if (!Number.isFinite(createdAt.getTime())) return null;

  // The nickname profile replaces the registration name for display only;
  // authorName stays the registration snapshot for merchant views.
  return {
    id: message.id,
    source: "viewer",
    createdAt: createdAt.toISOString(),
    body,
    actor: viewerDisplayActor(message, rows),
  };
}

function sameIdempotentMessage(
  existing: StoredViewerMessage,
  input: { id: string; vendorId: string; liveId: string; submissionId: string; body: string; source: "viewer" },
) {
  return existing.id === input.id
    && existing.vendorId === input.vendorId
    && existing.liveId === input.liveId
    && existing.formSubmissionId === input.submissionId
    && existing.roleId === null
    && existing.source === input.source
    && existing.isSimulated === false
    && normalizeViewerBody(existing.body) === input.body;
}

export async function resolveViewerAdmissionContext(
  database: LiveChatModels,
  input: { vendorId: string; liveId: string; admissionToken: string | null; now?: Date },
  /** Only the read poll passes this; every write path leaves it null. */
  readPollPass: string | null = null,
): Promise<ViewerChatAdmissionContext> {
  if (!input.admissionToken || !LIVE_VIEWER_TOKEN_PATTERN.test(input.admissionToken)) {
    throw new LiveChatError("access_denied");
  }

  // Read polls only: a valid signed pass for this vendor/live and admission
  // cookie replaces the per-poll LiveViewerSession read. Without one (or for
  // any write) the database session stays authoritative.
  if (readPollPass !== null && verifyLiveViewerPass(readPollPass, {
    vendorId: input.vendorId,
    liveId: input.liveId,
    admissionToken: input.admissionToken,
    now: input.now,
  })) {
    return { admissionToken: input.admissionToken };
  }

  const activeAdmission = await hasActiveLiveViewerSession(database as unknown as PrismaClient, {
    vendorId: input.vendorId,
    liveId: input.liveId,
    token: input.admissionToken,
    now: input.now,
  });
  if (!activeAdmission) throw new LiveChatError("access_denied");

  return { admissionToken: input.admissionToken };
}

async function resolveVerifiedViewerContext(
  database: LiveChatModels,
  input: { vendorId: string; liveId: string; chatSessionToken: string | null; now?: Date },
  admission: ViewerChatAdmissionContext,
): Promise<ViewerChatContext | null> {
  if (!input.chatSessionToken) return null;

  let claim: ReturnType<typeof verifyFormSubmissionChatSessionToken>;
  try {
    claim = verifyFormSubmissionChatSessionToken(input.chatSessionToken, input.now ?? new Date());
  } catch {
    claim = null;
  }
  if (!claim) return null;

  const submission = await database.formSubmission.findFirst({
    where: {
      id: claim.submissionId,
      liveId: input.liveId,
      verificationStatus: "VERIFIED",
      form: { vendorId: input.vendorId },
      live: { id: input.liveId, vendorId: input.vendorId },
    },
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      formId: true,
      live: { select: { formId: true } },
    },
  });
  if (!submission || !submission.live || submission.live.formId !== submission.formId) return null;

  return {
    submission: {
      id: submission.id,
      name: submission.name,
      email: submission.email,
      phone: submission.phone,
    },
    admissionToken: admission.admissionToken,
  };
}

/**
 * The vendor's chat moderation applied to a nickname change: the same
 * identity rules a post uses (verified registration email/phone when present,
 * the request IP, the admission visitor id) and the same keyword rules as a
 * message body. Reads the database, never the read-poll cache.
 */
export async function resolveViewerProfileModeration(
  database: LiveChatModels,
  input: { vendorId: string; liveId: string; admissionToken: string; chatSessionToken: string | null; ipAddress: string | null; now?: Date },
): Promise<LiveViewerProfileModeration> {
  const context = await resolveVerifiedViewerContext(database, input, { admissionToken: input.admissionToken });
  const rows = await activeBlacklists(database, input.vendorId);
  const identityBlocked = isIdentityBlocked(rows, {
    email: context?.submission.email ?? "",
    phone: context?.submission.phone ?? null,
    ip: normalizeClientIp(input.ipAddress),
    visitorId: hashLiveViewerToken(input.admissionToken),
  });
  return {
    identityBlocked,
    isNicknameBlocked: (nickname) => isKeywordBlocked(rows, nickname),
    ownSubmissionId: context?.submission.id ?? null,
    ownRegistrationName: context?.submission.name ?? null,
  };
}

type BlacklistRows = Array<{ identifier: string; identifierType: string }>;

const blacklistCache = new Map<string, { expiresAt: number; rows: Promise<BlacklistRows> }>();

/** JSON keeps ids that contain a separator character from colliding. */
function hiddenCacheKey(vendorId: string, liveId: string) {
  return JSON.stringify([vendorId, liveId]);
}

export type HiddenSnapshot = {
  /** Instance time when the read started: every hide committed before it is in `rows` (up to the cap). */
  readAt: number;
  /** Newest hide first. */
  rows: Array<{ id: string; hiddenAt: number }>;
};

const hiddenCache = new Map<string, { expiresAt: number; snapshot: Promise<HiddenSnapshot> }>();

/** Drop one live's cached hidden ids (the moderation action) or all of them (tests). */
export function invalidateLiveHiddenMessageCache(vendorId?: string, liveId?: string) {
  if (vendorId === undefined || liveId === undefined) hiddenCache.clear();
  else hiddenCache.delete(hiddenCacheKey(vendorId, liveId));
}

/**
 * The hidden-id read (A8-05 review MINOR-1). Raw SQL so that `"status" =
 * 'hidden'` reaches PostgreSQL as a literal: only a literal lets the planner
 * prove the partial index predicate in a generic plan (a Prisma `findMany`
 * binds it as a parameter, which only a custom plan can match; same reason as
 * the payment reconciler's scan). The other filters are literals too; only the
 * vendor and live are bound. Exported for the query-plan test.
 */
export function hiddenMessagesSql(vendorId: string, liveId: string) {
  return Prisma.sql`
    SELECT "id", "updatedAt" FROM "LiveChatMessage"
    WHERE "vendorId" = ${vendorId} AND "liveId" = ${liveId}
      AND "status" = 'hidden' AND "source" = 'viewer' AND "isSimulated" = false
    ORDER BY "updatedAt" DESC, "id" DESC
    LIMIT ${Prisma.raw(String(LIVE_UPDATES_HIDDEN_MAX))}`;
}

/**
 * The viewer rows hidden in one live, newest hide first, cached per instance
 * for a few seconds and shared by every viewer poll. The read walks the
 * partial index ("vendorId", "liveId", "updatedAt") WHERE "status" = 'hidden'
 * backwards and stops after LIVE_UPDATES_HIDDEN_MAX rows, so it never reads
 * the live's visible rows. `updatedAt` stands for when the row was hidden: the
 * moderation action is what changes a viewer row's status (another write to a
 * hidden row only makes it count as newly hidden, which sends its id again).
 */
async function cachedHiddenMessages(database: LiveChatDatabase, vendorId: string, liveId: string, now: number) {
  const key = hiddenCacheKey(vendorId, liveId);
  const cached = hiddenCache.get(key);
  if (cached && cached.expiresAt > now) return cached.snapshot;
  hiddenCache.delete(key);
  const snapshot = database.$queryRaw<Array<{ id: string; updatedAt: Date }>>(hiddenMessagesSql(vendorId, liveId)).then((rows): HiddenSnapshot => ({
    readAt: now,
    rows: rows.map((row) => ({ id: row.id, hiddenAt: row.updatedAt.getTime() })),
  }));
  hiddenCache.set(key, { expiresAt: now + LIVE_UPDATES_HIDDEN_CACHE_TTL_MS, snapshot });
  // A failed read must not be cached.
  snapshot.catch(() => {
    if (hiddenCache.get(key)?.snapshot === snapshot) hiddenCache.delete(key);
  });
  while (hiddenCache.size > LIVE_UPDATES_HIDDEN_CACHE_MAX_LIVES) {
    const oldest = hiddenCache.keys().next().value;
    if (oldest === undefined) break;
    hiddenCache.delete(oldest);
  }
  return snapshot;
}

/**
 * The ids one poll sends: every cached id without a watermark, otherwise the
 * rows hidden at or after `hiddenSince - LIVE_UPDATES_HIDDEN_LOOKBACK_MS`.
 */
export function selectHiddenIdsSince(snapshot: HiddenSnapshot, hiddenSince: number | undefined) {
  if (hiddenSince === undefined) return snapshot.rows.map((row) => row.id);
  const floor = hiddenSince - LIVE_UPDATES_HIDDEN_LOOKBACK_MS;
  return snapshot.rows.filter((row) => row.hiddenAt >= floor).map((row) => row.id);
}

/** Test hook: drop every cached vendor blacklist. */
export function clearLiveChatBlacklistCache() {
  blacklistCache.clear();
}

/**
 * Per-instance, per-vendor cache for the chat read poll only. A new
 * blacklist entry can take up to 60 seconds to change `canPost` in the list
 * response; posting always re-reads the database and is blocked at once.
 */
async function cachedActiveBlacklists(database: LiveChatModels, vendorId: string, now: number) {
  const cached = blacklistCache.get(vendorId);
  if (cached && cached.expiresAt > now) return cached.rows;
  blacklistCache.delete(vendorId);
  const rows = activeBlacklists(database, vendorId);
  blacklistCache.set(vendorId, { expiresAt: now + LIVE_CHAT_BLACKLIST_CACHE_TTL_MS, rows });
  // A failed read must not be cached.
  rows.catch(() => {
    if (blacklistCache.get(vendorId)?.rows === rows) blacklistCache.delete(vendorId);
  });
  while (blacklistCache.size > LIVE_CHAT_BLACKLIST_CACHE_MAX_VENDORS) {
    const oldest = blacklistCache.keys().next().value;
    if (oldest === undefined) break;
    blacklistCache.delete(oldest);
  }
  return rows;
}

async function activeBlacklists(database: LiveChatModels, vendorId: string): Promise<BlacklistRows> {
  return database.blacklist.findMany({
    where: {
      vendorId,
      isActive: true,
      identifierType: { in: ["email", "phone", "ip", "visitor_id", "keyword"] },
    },
    select: { identifier: true, identifierType: true },
  });
}

function isIdentityBlocked(
  rows: Array<{ identifier: string; identifierType: string }>,
  input: { email: string; phone: string | null; ip: string | null; visitorId: string },
) {
  const current = {
    email: normalizeBlacklistIdentifier("email", input.email),
    phone: input.phone ? normalizeBlacklistIdentifier("phone", input.phone) : null,
    ip: input.ip ? normalizeBlacklistIdentifier("ip", input.ip) : null,
    visitor_id: normalizeBlacklistIdentifier("visitor_id", input.visitorId),
  };

  return rows.some((row) => {
    if (row.identifierType === "keyword") return false;
    const parsedType = BlacklistIdentifierType.safeParse(row.identifierType);
    if (!parsedType.success || !(parsedType.data in current)) return false;
    const stored = normalizeBlacklistIdentifier(parsedType.data, row.identifier);
    return stored !== null && stored === current[parsedType.data as keyof typeof current];
  });
}

function isKeywordBlocked(rows: Array<{ identifier: string; identifierType: string }>, body: string) {
  return rows.some((row) => row.identifierType === "keyword" && matchesBlacklistKeyword(body, row.identifier));
}

async function assertViewerIdentityAllowed(
  database: LiveChatModels,
  context: ViewerChatContext,
  vendorId: string,
  ip: string | null,
) {
  const rows = await activeBlacklists(database, vendorId);
  if (isIdentityBlocked(rows, {
    email: context.submission.email,
    phone: context.submission.phone,
    ip,
    visitorId: hashLiveViewerToken(context.admissionToken),
  })) throw new LiveChatError("blocked");
  return rows;
}

/** Private consumers must call this within their read/write transaction.
 * Reuse the canonical admission, fss1 verification and blacklist checks;
 * never accept a client-selected conversation/submission as viewer identity. */
export async function resolveVerifiedPrivateChatViewer(
  database: LiveChatModels,
  input: {
    vendorId: string;
    liveId: string;
    admissionToken: string | null;
    chatSessionToken: string | null;
    ipAddress: string | null;
    body?: string;
    now?: Date;
  },
) {
  const admission = await resolveViewerAdmissionContext(database, input);
  const context = await resolveVerifiedViewerContext(database, input, admission);
  if (!context) throw new LiveChatError("access_denied");
  // IP provenance is established by the route; this helper only normalizes it.
  const ip = normalizeClientIp(input.ipAddress);
  const rules = await assertViewerIdentityAllowed(database, context, input.vendorId, ip);
  if (input.body !== undefined && isKeywordBlocked(rules, input.body)) throw new LiveChatError("keyword_blocked");
  return {
    vendorId: input.vendorId,
    liveId: input.liveId,
    submissionId: context.submission.id,
    displayName: normalizeDisplayName(context.submission.name),
  };
}

async function findExistingMessage(database: LiveChatModels, id: string) {
  return database.liveChatMessage.findUnique({
    where: { id },
    select: messageSelect(),
  }) as Promise<StoredViewerMessage | null>;
}

export async function listViewerChatMessages(
  database: LiveChatDatabase,
  input: ViewerChatQuery & {
    chatSessionToken: string | null;
    admissionToken: string | null;
    /** Signed viewer pass cookie; null/absent falls back to the session row. */
    viewerPass?: string | null;
    ipAddress?: string | null;
    now?: Date;
  },
): Promise<ViewerChatListResult> {
  const admission = await resolveViewerAdmissionContext(database, input, input.viewerPass ?? null);
  const context = await resolveVerifiedViewerContext(database, input, admission);
  // Always read (cached): keyword rules also decide which nicknames show.
  const blacklistRows = await cachedActiveBlacklists(database, input.vendorId, (input.now ?? new Date()).getTime());
  const blocked = context
    ? isIdentityBlocked(blacklistRows, {
        email: context.submission.email,
        phone: context.submission.phone,
        ip: normalizeClientIp(input.ipAddress ?? null),
        visitorId: hashLiveViewerToken(context.admissionToken),
      })
    : false;

  const cursor = input.cursor ? decodeLiveChatCursor(input.cursor) : null;
  if (input.cursor && !cursor) throw new LiveChatError("invalid_cursor");

  const rows = await database.liveChatMessage.findMany({
    where: {
      vendorId: input.vendorId,
      liveId: input.liveId,
      source: "viewer",
      status: "visible",
      ...(cursor ? {
        OR: [
          { createdAt: { lt: cursor.createdAt } },
          { createdAt: cursor.createdAt, id: { lt: cursor.id } },
        ],
      } : {}),
    },
    select: messageSelect(),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: LIVE_CHAT_PAGE_SIZE + 1,
  }) as unknown as StoredViewerMessage[];

  const hasMore = rows.length > LIVE_CHAT_PAGE_SIZE;
  const pageRows = rows.slice(0, LIVE_CHAT_PAGE_SIZE);
  const messages = pageRows.map((row) => toViewerRuntimeMessage(row, blacklistRows)).filter((message): message is ViewerRuntimeMessage => message !== null).reverse();
  const oldest = pageRows[pageRows.length - 1];

  return {
    messages,
    nextCursor: hasMore && oldest ? encodeLiveChatCursor({ createdAt: oldest.createdAt, id: oldest.id }) : null,
    viewer: {
      canPost: Boolean(context && !blocked),
      displayName: context ? normalizeDisplayName(context.submission.name) : null,
      reason: !context ? "verification_required" : blocked ? "blocked" : null,
    },
  };
}

export const ViewerChatUpdatesQuerySchema = z.object({
  vendorId: z.string().trim().min(1).max(128),
  liveId: z.string().trim().min(1).max(128),
  since: z.string().trim().min(1).max(LIVE_UPDATES_CURSOR_MAX_LENGTH).optional(),
  /** The previous response's `hiddenSince` (epoch ms); omit it for every hidden id. */
  hiddenSince: z.number().int().min(0).max(LIVE_UPDATES_HIDDEN_SINCE_MAX).optional(),
}).strict();

export type ViewerChatUpdatesResult = {
  messages: ViewerRuntimeMessage[];
  /** Position of the newest delivered row; echoes `since` when nothing is new. */
  cursor: string | null;
  /** True when more than one page arrived after `since`: replace, do not merge. */
  reset: boolean;
  /** Ids the merchant hid (since `hiddenSince` when one was sent); clients remove them from the open list. */
  hiddenIds: string[];
  /** Watermark for the next poll's `hiddenSince` (epoch ms, server time). */
  hiddenSince: number;
  viewer: ViewerChatListResult["viewer"];
};

/**
 * Chat half of the merged live poll. Returns only rows after `since` (a full
 * latest page without it). Admission is resolved by the caller, once, for
 * both halves. Only visible, real-viewer rows are ever selected, so scripted
 * roles and simulated rows neither appear nor use up the page (D-10).
 */
export async function listViewerChatUpdates(
  database: LiveChatDatabase,
  input: z.infer<typeof ViewerChatUpdatesQuerySchema> & {
    admission: ViewerChatAdmissionContext;
    chatSessionToken: string | null;
    ipAddress?: string | null;
    now?: Date;
  },
): Promise<ViewerChatUpdatesResult> {
  const since = input.since ? decodeLiveUpdatesCursor(input.since, input.liveId) : null;
  if (input.since && !since) throw new LiveChatError("invalid_cursor");

  const nowMs = (input.now ?? new Date()).getTime();
  // Newest first so a long gap keeps the latest page. A since poll also
  // re-reads LIVE_UPDATES_LOOKBACK_MS of history so a row whose transaction
  // committed after a newer one is still delivered (clients dedupe by id);
  // the createdAt lower bound keeps the scan a range on the
  // (vendorId, liveId, createdAt) index. The take leaves room for both a full
  // page of new rows and the overlap.
  const lowerBound = since ? new Date(since.createdAt.getTime() - LIVE_UPDATES_LOOKBACK_MS) : null;
  // A13-07: these four reads do not depend on each other, so a poll waits for
  // the slowest one instead of their sum (the two cached ones usually cost nothing).
  const [context, blacklistRows, rows, hidden] = await Promise.all([
    resolveVerifiedViewerContext(database, input, input.admission),
    // Always read (cached): keyword rules also decide which nicknames show.
    cachedActiveBlacklists(database, input.vendorId, nowMs),
    database.liveChatMessage.findMany({
      where: {
        vendorId: input.vendorId,
        liveId: input.liveId,
        source: "viewer",
        status: "visible",
        isSimulated: false,
        ...(lowerBound ? { createdAt: { gte: lowerBound } } : {}),
      },
      select: messageSelect(),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: since ? LIVE_CHAT_PAGE_SIZE * 2 : LIVE_CHAT_PAGE_SIZE,
    }) as unknown as Promise<StoredViewerMessage[]>,
    cachedHiddenMessages(database, input.vendorId, input.liveId, nowMs),
  ]);
  const blocked = context
    ? isIdentityBlocked(blacklistRows, {
        email: context.submission.email,
        phone: context.submission.phone,
        ip: normalizeClientIp(input.ipAddress ?? null),
        visitorId: hashLiveViewerToken(context.admissionToken),
      })
    : false;

  const hiddenIds = selectHiddenIdsSince(hidden, input.hiddenSince);

  const isAfterCursor = (row: StoredViewerMessage) => since === null
    || row.createdAt.getTime() > since.createdAt.getTime()
    || (row.createdAt.getTime() === since.createdAt.getTime() && row.id > since.id);
  // Rows are newest first, so every row after the cursor precedes the overlap.
  const newRows = rows.filter(isAfterCursor);
  // Only rows after the cursor decide a gap; the overlap never does.
  const reset = since !== null && newRows.length > LIVE_CHAT_PAGE_SIZE;
  const pageRows = reset ? rows.slice(0, LIVE_CHAT_PAGE_SIZE) : rows;
  const newest = newRows[0];
  const messages = pageRows
    .map((row) => toViewerRuntimeMessage(row, blacklistRows))
    .filter((message): message is ViewerRuntimeMessage => message !== null)
    .reverse();

  return {
    messages,
    cursor: newest
      ? encodeLiveUpdatesCursor({ liveId: input.liveId, createdAt: newest.createdAt, id: newest.id })
      : input.since ?? null,
    reset,
    hiddenIds,
    hiddenSince: hidden.readAt,
    viewer: {
      canPost: Boolean(context && !blocked),
      displayName: context ? normalizeDisplayName(context.submission.name) : null,
      reason: !context ? "verification_required" : blocked ? "blocked" : null,
    },
  };
}

export async function createViewerChatMessage(
  database: LiveChatDatabase,
  input: ViewerChatPost & {
    chatSessionToken: string | null;
    admissionToken: string | null;
    /** The viewer's nickname profile cookie; without one the registration name shows. */
    profileToken?: string | null;
    ipAddress?: string | null;
    now?: Date;
  },
): Promise<ViewerChatCreateResult> {
  const body = normalizeViewerBody(input.body);
  if (!body) throw new LiveChatError("access_denied");

  // A POST must have an ingress-resolved address. A missing or malformed
  // address is intentionally indistinguishable from other access failures so
  // callers cannot probe deployment trust configuration.
  const ipAddress = normalizeClientIp(input.ipAddress ?? null);
  if (!ipAddress) throw new LiveChatError("access_denied");

  type IdempotencyInput = {
    id: string;
    vendorId: string;
    liveId: string;
    submissionId: string;
    body: string;
    source: "viewer";
  };

  let attemptedIdempotency: IdempotencyInput | null = null;

  const reconcileP2002OutsideTransaction = async () => {
    const attempted = attemptedIdempotency;
    if (!attempted) throw new LiveChatError("transaction_conflict");

    // P2002 aborts the interactive transaction in PostgreSQL. This read must
    // use the base client after the failed transaction has fully rolled back.
    const raced = await findExistingMessage(database, attempted.id);
    if (!raced) throw new LiveChatError("transaction_conflict");
    if (!sameIdempotentMessage(raced, attempted)) {
      throw new LiveChatError("idempotency_conflict");
    }
    // A replay answers only its own author and reads no moderation rules
    // (see below); the next poll shows everyone the moderated name.
    const message = toViewerRuntimeMessage(raced, []);
    if (!message) throw new LiveChatError("idempotency_conflict");
    return { message, created: false };
  };

  const runSerializableTransaction = async () => database.$transaction(async (tx) => {
    // Every attempt opens a fresh serializable transaction and re-reads the
    // authoritative admission, identity, blacklist and idempotency state.
    const admission = await resolveViewerAdmissionContext(tx, input);
    const context = await resolveVerifiedViewerContext(tx, input, admission);
    if (!context) throw new LiveChatError("access_denied");

    const id = buildViewerChatMessageId({
      vendorId: input.vendorId,
      liveId: input.liveId,
      submissionId: context.submission.id,
      clientMessageId: input.clientMessageId,
    });
    const idempotency: IdempotencyInput = {
      id,
      vendorId: input.vendorId,
      liveId: input.liveId,
      submissionId: context.submission.id,
      body,
      source: "viewer",
    };
    attemptedIdempotency = idempotency;

    // Idempotency is checked before moderation so a retry of an already-created
    // message cannot fail merely because a new blacklist rule was added later.
    const existing = await findExistingMessage(tx, id);
    if (existing) {
      if (!sameIdempotentMessage(existing, idempotency)) throw new LiveChatError("idempotency_conflict");
      // A replay answers only its own author; it reads no moderation rules so
      // it succeeds whatever was added since, and the next poll shows
      // everyone the moderated name.
      const message = toViewerRuntimeMessage(existing, []);
      if (!message) throw new LiveChatError("idempotency_conflict");
      return { message, created: false };
    }

    const rows = await assertViewerIdentityAllowed(tx, context, input.vendorId, ipAddress);
    if (isKeywordBlocked(rows, body)) throw new LiveChatError("keyword_blocked");
    // Same vendor/live as the admission just verified; the composite foreign
    // key also refuses a profile of another live.
    // A released profile (idle 7 days, name taken over) is not used.
    const profile = await findActiveLiveViewerProfile(
      tx,
      { vendorId: input.vendorId, liveId: input.liveId },
      input.profileToken ?? null,
    );
    if (profile) await touchLiveViewerProfile(tx, profile, input.now ?? new Date());

    const created = await tx.liveChatMessage.create({
      data: {
        id,
        vendorId: input.vendorId,
        liveId: input.liveId,
        formSubmissionId: context.submission.id,
        roleId: null,
        viewerProfileId: profile?.id ?? null,
        authorName: normalizeDisplayName(context.submission.name),
        body,
        source: "viewer",
        status: "visible",
        isSimulated: false,
      },
      select: messageSelect(),
    }) as unknown as StoredViewerMessage;
    const message = toViewerRuntimeMessage(created, rows);
    if (!message) throw new Error("Created viewer chat message was not safe to project.");
    return { message, created: true };
  }, { isolationLevel: "Serializable" });

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    attemptedIdempotency = null;
    try {
      return await runSerializableTransaction();
    } catch (error) {
      if (isPrismaCode(error, "P2002")) {
        return reconcileP2002OutsideTransaction();
      }
      if (!isPrismaCode(error, "P2034")) throw error;
      if (attempt === 3) throw new LiveChatError("transaction_conflict");
      // The next iteration starts a new transaction, so no identity,
      // admission, blacklist or idempotency result is reused.
    }
  }

  throw new LiveChatError("transaction_conflict");
}
