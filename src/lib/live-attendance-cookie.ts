import { createHash } from "node:crypto";
import { DERIVED_KEY_ROTATIONS, signWithRotation, verifyWithRotation } from "@/lib/derived-key-rotation";

/**
 * Attendance-only cookie (Q-17), set by a personal watch link
 * (/api/live-watch-link) instead of the full registration cookie.
 *
 * It says only "this browser was sent here by registration S of Live L of
 * vendor V" and is read by exactly one place: the attendance recorder of
 * /api/live-admission (live-registration-attendance.ts). It grants nothing
 * else: no chat or private chat identity, no LINE binding, no checkout
 * association, no fixed-session schedule. Those keep reading only the
 * registration cookie (FORM_SUBMISSION_CHAT_SESSION_COOKIE), whose name, key
 * and format differ, so a forwarded or planted watch link can at most record
 * someone's viewing under that registration.
 *
 * One cookie per Live (the name is a hash of the Live id, like the evergreen
 * session cookie), so links of several Lives do not overwrite each other.
 * Path is /api/live-admission, the only route that reads it, so it travels
 * with no other request. It expires together with the link that set it.
 *
 * A2-10 (#634 option b): on a fixed-session Live (指定場次) the same link also
 * sets a companion session-hint cookie (`lsh1`, below) naming the same
 * registration. Its only reader is resolveViewerFixedSession
 * (live-fixed-sessions-store.ts): it picks which fixed session the watch page,
 * the playback source and the admission follow (the registration's own
 * session, read from the database at request time). It is not an attendance
 * proof and grants no identity either. Path is "/" because the watch page
 * (/live/{slug}) and both viewer APIs must all see it to agree on one session.
 * It lives only until that session's viewing window closes (review MINOR-3).
 * The two tokens have different formats and signed messages, so neither
 * verifies as the other.
 *
 * A21-09: when a downline brought the registrant in, the link also sets a
 * partner-hint cookie (`lph1`) naming the same registration, in the session
 * hint's format. Its only reader is live-partner-entry.ts: it credits the
 * viewing browser to that downline, read from the database at request time.
 * No registrant identity and no checkout association either.
 */

const VERSION = "lat1";
const HINT_VERSION = "lsh1";
const PARTNER_HINT_VERSION = "lph1";
const KEY = DERIVED_KEY_ROTATIONS.liveAttendance;
const COOKIE_PREFIX = "celebratedeal_la_";
const HINT_COOKIE_PREFIX = "celebratedeal_lsh_";
const PARTNER_HINT_COOKIE_PREFIX = "celebratedeal_lph_";
export const LIVE_ATTENDANCE_COOKIE_PATH = "/api/live-admission";
export const LIVE_SESSION_HINT_COOKIE_PATH = "/";
/** Same cap as the watch link: a cookie never outlives the link that set it. */
export const LIVE_ATTENDANCE_MAX_LIFETIME_SECONDS = 400 * 24 * 60 * 60;
const MAX_TOKEN_LENGTH = 600;
const PAYLOAD = /^[A-Za-z0-9_-]{1,520}$/u;
const SIGNATURE = /^[A-Za-z0-9_-]{43}$/u;
const ID = /^[A-Za-z0-9_-]{1,128}$/u;

export type LiveAttendanceClaim = {
  vendorId: string;
  liveId: string;
  submissionId: string;
  expiresAt: Date;
};

type Claims = { v: string; l: string; s: string; e: number };

export type LiveAttendanceCookieOptions = {
  httpOnly: true;
  sameSite: "lax";
  secure: boolean;
  path: typeof LIVE_ATTENDANCE_COOKIE_PATH;
  maxAge: number;
};

export type LiveSessionHintCookieOptions = Omit<LiveAttendanceCookieOptions, "path"> & {
  path: typeof LIVE_SESSION_HINT_COOKIE_PATH;
};

/**
 * A2-10 review MINOR-3: the hint rides on every request of the site (Path=/)
 * and next to the attendance cookie on each admission renewal, so it is kept
 * small: `lsh1.<registration id>.<expiry seconds>.<HMAC>`. The vendor and
 * Live are not in the token; the HMAC covers them (with the version), so a
 * hint verifies only for the Live and vendor the reader names, and the
 * resolver binds both again in its final query.
 */
const HINT_EXPIRY = /^[1-9][0-9]{0,11}$/u;
export const LIVE_SESSION_HINT_MAX_TOKEN_LENGTH = 200;

function seconds(value: Date) {
  const result = Math.floor(value.getTime() / 1_000);
  if (!Number.isSafeInteger(result) || result <= 0) throw new Error("Invalid attendance cookie clock.");
  return result;
}

function cookieName(prefix: string, label: string, liveId: string) {
  if (!ID.test(liveId)) return null;
  return `${prefix}${createHash("sha256").update(`${label}:${liveId}`).digest("hex").slice(0, 24)}`;
}

/** The cookie name for one Live (null for an id that is not a plain id). */
export function liveAttendanceCookieName(liveId: string) {
  return cookieName(COOKIE_PREFIX, "live-attendance-cookie", liveId);
}

/** The session-hint cookie name for one Live (null for an id that is not a plain id). */
export function liveSessionHintCookieName(liveId: string) {
  return cookieName(HINT_COOKIE_PREFIX, "live-session-hint-cookie", liveId);
}

/** The partner-hint cookie name for one Live (null for an id that is not a plain id). */
export function livePartnerHintCookieName(liveId: string) {
  return cookieName(PARTNER_HINT_COOKIE_PREFIX, "live-partner-hint-cookie", liveId);
}

function assertBinding(claim: LiveAttendanceClaim) {
  if (!ID.test(claim.vendorId) || !ID.test(claim.liveId) || !ID.test(claim.submissionId)) {
    throw new Error("Invalid attendance cookie binding.");
  }
}

export function createLiveAttendanceToken(claim: LiveAttendanceClaim) {
  assertBinding(claim);
  const claims: Claims = { v: claim.vendorId, l: claim.liveId, s: claim.submissionId, e: seconds(claim.expiresAt) };
  const value = `${VERSION}.${Buffer.from(JSON.stringify(claims), "utf8").toString("base64url")}`;
  return `${value}.${signWithRotation(KEY, value)}`;
}

/** What a hint's HMAC covers: version, vendor, Live, registration and expiry ("." never occurs in an id). */
function hintMessage(version: string, binding: { vendorId: string; liveId: string }, submissionId: string, expirySeconds: number) {
  return `${version}.${binding.vendorId}.${binding.liveId}.${submissionId}.${expirySeconds}`;
}

/** The session-hint token (A2-10); only a fixed-session Live's watch link sets it. */
export function createLiveSessionHintToken(claim: LiveAttendanceClaim) {
  return createHintToken(HINT_VERSION, claim);
}

/** The partner-hint token (A21-09); only a watch link of a registration a downline brought in sets it. */
export function createLivePartnerHintToken(claim: LiveAttendanceClaim) {
  return createHintToken(PARTNER_HINT_VERSION, claim);
}

function createHintToken(version: string, claim: LiveAttendanceClaim) {
  assertBinding(claim);
  const expiry = seconds(claim.expiresAt);
  return `${version}.${claim.submissionId}.${expiry}.${signWithRotation(KEY, hintMessage(version, claim, claim.submissionId, expiry))}`;
}

/**
 * The registration and expiry of a genuine, unexpired session hint for
 * exactly this vendor and Live, or null. The binding is not in the token: a
 * hint issued for another Live or vendor fails the HMAC here.
 */
export function verifyLiveSessionHintToken(
  token: string | null | undefined,
  binding: { vendorId: string; liveId: string; now?: Date },
): { submissionId: string; expiresAt: Date } | null {
  return verifyHintToken(HINT_VERSION, token, binding);
}

function verifyHintToken(
  expectedVersion: string,
  token: string | null | undefined,
  binding: { vendorId: string; liveId: string; now?: Date },
): { submissionId: string; expiresAt: Date } | null {
  if (typeof token !== "string" || token.length === 0 || token.length > LIVE_SESSION_HINT_MAX_TOKEN_LENGTH) return null;
  if (!ID.test(binding.vendorId) || !ID.test(binding.liveId)) return null;
  const [version, submissionId, expiry, signature, extra] = token.split(".");
  if (
    version !== expectedVersion || !submissionId || !ID.test(submissionId) || !expiry || !HINT_EXPIRY.test(expiry)
    || !signature || !SIGNATURE.test(signature) || extra !== undefined
  ) return null;
  const now = binding.now ?? new Date();
  const expirySeconds = Number(expiry);
  const nowSeconds = seconds(now);
  if (expirySeconds <= nowSeconds || expirySeconds > nowSeconds + LIVE_ATTENDANCE_MAX_LIFETIME_SECONDS) return null;
  if (!verifyWithRotation(KEY, hintMessage(expectedVersion, binding, submissionId, expirySeconds), signature, now)) return null;
  return { submissionId, expiresAt: new Date(expirySeconds * 1_000) };
}

/** The claim of a genuine, unexpired attendance cookie, or null. */
export function verifyLiveAttendanceToken(token: string | null | undefined, now = new Date()): LiveAttendanceClaim | null {
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;
  const [version, payload, signature, extra] = token.split(".");
  if (version !== VERSION || !payload || !PAYLOAD.test(payload) || !signature || !SIGNATURE.test(signature) || extra !== undefined) return null;
  if (!verifyWithRotation(KEY, `${VERSION}.${payload}`, signature, now)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const claims = parsed as Partial<Claims>;
  if (
    typeof claims.v !== "string" || !ID.test(claims.v)
    || typeof claims.l !== "string" || !ID.test(claims.l)
    || typeof claims.s !== "string" || !ID.test(claims.s)
    || typeof claims.e !== "number" || !Number.isSafeInteger(claims.e)
  ) return null;
  const nowSeconds = seconds(now);
  if (claims.e <= nowSeconds || claims.e > nowSeconds + LIVE_ATTENDANCE_MAX_LIFETIME_SECONDS) return null;
  return { vendorId: claims.v, liveId: claims.l, submissionId: claims.s, expiresAt: new Date(claims.e * 1_000) };
}

/** Cookie attributes; maxAge runs to the claim's expiry (at least one second). */
export function liveAttendanceCookieOptions(secure: boolean, expiresAt: Date, now = new Date()): LiveAttendanceCookieOptions {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: LIVE_ATTENDANCE_COOKIE_PATH,
    maxAge: Math.max(1, Math.floor((expiresAt.getTime() - now.getTime()) / 1_000)),
  };
}

/** Session-hint cookie attributes: the attendance cookie's, but on every path of the site. */
export function liveSessionHintCookieOptions(secure: boolean, expiresAt: Date, now = new Date()): LiveSessionHintCookieOptions {
  return { ...liveAttendanceCookieOptions(secure, expiresAt, now), path: LIVE_SESSION_HINT_COOKIE_PATH };
}

/**
 * Review n-1: the registration cookie reader has no header cap, so a browser
 * with many cookies must not lose attendance here only. 16 KiB is Node's
 * default limit for all request headers together, so any header that reaches
 * this code fits.
 */
export const LIVE_ATTENDANCE_COOKIE_HEADER_MAX_LENGTH = 16 * 1_024;

function readCookie(header: string | null, name: string) {
  if (!header || header.length > LIVE_ATTENDANCE_COOKIE_HEADER_MAX_LENGTH) return null;
  let found: string | null = null;
  for (const segment of header.split(";")) {
    const separator = segment.indexOf("=");
    if (separator < 0 || segment.slice(0, separator).trim() !== name) continue;
    // Two cookies of the same name (e.g. a planted one): trust neither.
    if (found !== null) return null;
    try {
      found = decodeURIComponent(segment.slice(separator + 1).trim());
    } catch {
      return null;
    }
  }
  return found;
}

/**
 * The registration this browser's attendance cookie names for exactly this
 * Live and vendor, or null. Only the attendance recorder may call this.
 */
export function liveAttendanceSubmissionIdFromRequest(
  request: Request,
  input: { vendorId: string; liveId: string; now: Date },
) {
  const name = liveAttendanceCookieName(input.liveId);
  if (!name) return null;
  const claim = verifyLiveAttendanceToken(readCookie(request.headers.get("cookie"), name), input.now);
  if (!claim || claim.vendorId !== input.vendorId || claim.liveId !== input.liveId) return null;
  return claim.submissionId;
}

/**
 * The raw session-hint cookie of one Live from a Cookie header (unverified;
 * null when absent, duplicated or malformed). Only the fixed-session resolver
 * may call this; it verifies the value with liveSessionHintSubmissionId.
 */
export function liveSessionHintTokenFromCookieHeader(header: string | null | undefined, liveId: string) {
  const name = liveSessionHintCookieName(liveId);
  if (!name) return null;
  const value = readCookie(header ?? null, name);
  return value && value.length <= LIVE_SESSION_HINT_MAX_TOKEN_LENGTH ? value : null;
}

/**
 * The registration a session-hint token names for exactly this Live and
 * vendor, or null. Only the fixed-session resolver may call this.
 */
export function liveSessionHintSubmissionId(
  token: string | null | undefined,
  input: { vendorId: string; liveId: string; now: Date },
) {
  return verifyLiveSessionHintToken(token, input)?.submissionId ?? null;
}

/**
 * The registration this browser's partner-hint cookie names for exactly this
 * Live and vendor, or null. Only live-partner-entry.ts may call this.
 */
export function livePartnerHintSubmissionId(
  header: string | null | undefined,
  input: { vendorId: string; liveId: string; now: Date },
) {
  const name = livePartnerHintCookieName(input.liveId);
  if (!name) return null;
  return verifyHintToken(PARTNER_HINT_VERSION, readCookie(header ?? null, name), input)?.submissionId ?? null;
}
