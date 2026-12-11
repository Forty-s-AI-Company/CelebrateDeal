import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { DERIVED_KEY_ROTATIONS } from "@/lib/derived-key-rotation";
import { deriveSensitiveDataKey } from "@/lib/sensitive-data";
import { SERVER_CLOCK_SKEW_SECONDS } from "@/lib/server-clock-skew";

/**
 * Short-lived signed viewer pass (F-091 / B06-05).
 *
 * `/api/live-admission` issues it next to the opaque admission cookie after
 * the database admission succeeded, and renews it on every admission renewal
 * (every 30 s). The pass expires together with the `LiveViewerSession` row it
 * was issued for (90 s, R461-05), so a viewer whose admission lapses or is
 * refused loses read access as soon as the session would.
 * High-frequency read polls (chat list, interaction state) verify only this
 * HMAC instead of reading `LiveViewerSession` every 2-3 seconds per viewer.
 *
 * The pass binds vendorId + liveId + viewer session id + a digest of the
 * admission cookie, so it cannot be replayed for another live, another tenant
 * or with another browser's admission token. Writes (posting, responding,
 * usage heartbeats, purchases) keep the authoritative database check.
 */

/** Prefix of the per-Live pass cookie; the pre-A7-06 shared cookie of exactly this name is no longer read (A10-03). */
const LIVE_VIEWER_PASS_COOKIE_PREFIX = "celebratedeal_live_pass";
/** Upper bound on any pass lifetime; the issued expiry is the session's. */
export const LIVE_VIEWER_PASS_TTL_SECONDS = 2 * 60;

const PASS_VERSION = "lvp1";
/** Domain tag of the admission binding digest; not a key purpose. */
const PASS_PURPOSE = "live-viewer-pass";
// Rotated after #485 (tier 2): passes live at most two minutes.
const PASS_KEY_PURPOSE = DERIVED_KEY_ROTATIONS.liveViewerPass.current;
const MAX_PASS_LENGTH = 1_024;
const MAX_IDENTIFIER_LENGTH = 128;
const PAYLOAD_PATTERN = /^[A-Za-z0-9_-]{1,900}$/u;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const ADMISSION_BINDING_PATTERN = /^[0-9a-f]{32}$/u;

type PassClaims = {
  v: string;
  l: string;
  s: string;
  a: string;
  e: number;
};

export type LiveViewerPassClaim = {
  vendorId: string;
  liveId: string;
  viewerSessionId: string;
  expiresAt: Date;
};

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_IDENTIFIER_LENGTH;
}

function nowSeconds(now: Date) {
  const value = Math.floor(now.getTime() / 1_000);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid viewer pass clock.");
  return value;
}

/** Binds the pass to the httpOnly admission cookie without storing the cookie itself. */
export function liveViewerAdmissionBinding(admissionToken: string) {
  return createHash("sha256").update(`${PASS_PURPOSE}:${admissionToken}`).digest("hex").slice(0, 32);
}

function signature(signedValue: string) {
  return createHmac("sha256", deriveSensitiveDataKey(PASS_KEY_PURPOSE)).update(signedValue).digest("base64url");
}

export function createLiveViewerPass(input: {
  vendorId: string;
  liveId: string;
  viewerSessionId: string;
  admissionToken: string;
  /** The viewer session's `expiresAt`; the pass never outlives it. */
  sessionExpiresAt: Date;
  now?: Date;
}) {
  if (!isIdentifier(input.vendorId) || !isIdentifier(input.liveId) || !isIdentifier(input.viewerSessionId) || !input.admissionToken) {
    throw new Error("Invalid viewer pass binding.");
  }
  const currentSeconds = nowSeconds(input.now ?? new Date());
  const expiresAtSeconds = Math.floor(input.sessionExpiresAt.getTime() / 1_000);
  if (!Number.isSafeInteger(expiresAtSeconds) || expiresAtSeconds <= currentSeconds) {
    throw new Error("Invalid viewer pass expiry.");
  }
  const claims: PassClaims = {
    v: input.vendorId,
    l: input.liveId,
    s: input.viewerSessionId,
    a: liveViewerAdmissionBinding(input.admissionToken),
    e: Math.min(expiresAtSeconds, currentSeconds + LIVE_VIEWER_PASS_TTL_SECONDS),
  };
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const signedValue = `${PASS_VERSION}.${payload}`;
  return `${signedValue}.${signature(signedValue)}`;
}

function parseClaims(payload: string): PassClaims | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const claims = parsed as Record<string, unknown>;
  if (Object.keys(claims).sort().join(",") !== "a,e,l,s,v") return null;
  if (!isIdentifier(claims.v) || !isIdentifier(claims.l) || !isIdentifier(claims.s)) return null;
  if (typeof claims.a !== "string" || !ADMISSION_BINDING_PATTERN.test(claims.a)) return null;
  if (typeof claims.e !== "number" || !Number.isSafeInteger(claims.e)) return null;
  return claims as PassClaims;
}

/**
 * Returns the claim only for a correctly signed, unexpired pass issued for
 * exactly this vendor/live and the admission cookie presented with it.
 */
export function verifyLiveViewerPass(
  pass: string | null | undefined,
  input: { vendorId: string; liveId: string; admissionToken: string | null | undefined; now?: Date },
): LiveViewerPassClaim | null {
  if (typeof pass !== "string" || pass.length === 0 || pass.length > MAX_PASS_LENGTH || !input.admissionToken) return null;
  const [version, payload, suppliedSignature, extra] = pass.split(".");
  if (
    version !== PASS_VERSION
    || !payload
    || !PAYLOAD_PATTERN.test(payload)
    || !suppliedSignature
    || !SIGNATURE_PATTERN.test(suppliedSignature)
    || extra !== undefined
  ) return null;

  const expected = Buffer.from(signature(`${PASS_VERSION}.${payload}`), "utf8");
  const supplied = Buffer.from(suppliedSignature, "utf8");
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return null;

  const claims = parseClaims(payload);
  if (!claims) return null;
  const currentSeconds = nowSeconds(input.now ?? new Date());
  // e - TTL is the issue time: tolerate SERVER_CLOCK_SKEW_SECONDS of "issued in
  // the future" between instances, never a later expiry.
  if (claims.e <= currentSeconds || claims.e > currentSeconds + LIVE_VIEWER_PASS_TTL_SECONDS + SERVER_CLOCK_SKEW_SECONDS) return null;
  if (claims.v !== input.vendorId || claims.l !== input.liveId) return null;
  const binding = Buffer.from(liveViewerAdmissionBinding(input.admissionToken), "utf8");
  const claimedBinding = Buffer.from(claims.a, "utf8");
  if (binding.length !== claimedBinding.length || !timingSafeEqual(binding, claimedBinding)) return null;

  return {
    vendorId: claims.v,
    liveId: claims.l,
    viewerSessionId: claims.s,
    expiresAt: new Date(claims.e * 1_000),
  };
}

function readCookieValue(header: string | null, name: string) {
  if (!header) return null;
  for (const segment of header.split(";").slice(0, 100)) {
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

/** Per-Live pass cookie name (A7-06): two Lives in one browser no longer overwrite each other's pass. */
export function liveViewerPassCookieName(liveId: string) {
  return `${LIVE_VIEWER_PASS_COOKIE_PREFIX}_${createHash("sha256").update(`live-viewer-pass-cookie:${liveId}`).digest("hex").slice(0, 24)}`;
}

/** This Live's own pass cookie only; the pass itself binds vendor, live and admission cookie. */
export function liveViewerPassFromRequest(request: Request, liveId: string) {
  const value = readCookieValue(request.headers.get("cookie"), liveViewerPassCookieName(liveId));
  return value && value.length <= MAX_PASS_LENGTH ? value : null;
}

/**
 * A4-03: per-viewer limiter identity for viewer polls and chat reads. Viewers
 * behind one NAT or carrier-grade NAT share a public IP, so a per-IP bucket
 * alone would throttle a whole classroom. A correctly signed, unexpired pass
 * for the requested vendor/live and bound to the presented admission cookie
 * identifies one viewer session without a database read; a client cannot
 * mint one.
 *
 * It is NOT a cap on one source: every new admission (a fresh admission
 * cookie) earns its own pass and so its own bucket. Callers must also apply a
 * looser per-IP limit so one address cannot multiply its allowance by opening
 * many admissions. Returns null (caller falls back to the trusted IP) for a
 * missing, forged, expired, foreign-scope or foreign-cookie pass.
 */
export function liveViewerPassRateLimitIdentity(
  request: Request,
  input: { vendorId: string | null; liveId: string | null; admissionToken: string | null | undefined; now?: Date },
) {
  if (!input.vendorId || !input.liveId) return null;
  const claim = verifyLiveViewerPass(liveViewerPassFromRequest(request, input.liveId), {
    vendorId: input.vendorId,
    liveId: input.liveId,
    admissionToken: input.admissionToken,
    now: input.now,
  });
  return claim ? viewerSessionRateLimitIdentity(claim.viewerSessionId) : null;
}

function viewerSessionRateLimitIdentity(viewerSessionId: string) {
  return `viewer-session:${createHash("sha256").update(`${PASS_PURPOSE}:limit:${viewerSessionId}`).digest("hex").slice(0, 32)}`;
}

/**
 * A12-05: an admission renewal is a request that still holds a correctly
 * signed, unexpired pass for exactly this vendor/live, bound to the
 * admission cookie it presents. Such a request is counted per viewer session
 * (plus a loose per-IP cap) instead of in the per-IP first-entry bucket, so a
 * classroom behind one address keeps renewing. The pass only selects the
 * limiter bucket and the session the renewal may extend: the renewal itself
 * re-checks the session row and every entitlement in the database, and a
 * renewal whose row is gone or expired falls back to a counted first entry.
 * Null for a missing, forged, expired, foreign-scope or foreign-cookie pass.
 */
export function liveViewerPassRenewal(
  request: Request,
  input: { vendorId: string; liveId: string; admissionToken: string | null | undefined; now?: Date },
) {
  const claim = verifyLiveViewerPass(liveViewerPassFromRequest(request, input.liveId), input);
  if (!claim) return null;
  return {
    viewerSessionId: claim.viewerSessionId,
    rateLimitIdentity: viewerSessionRateLimitIdentity(claim.viewerSessionId),
  };
}

export function liveViewerPassCookieOptions(request: Request, maxAge = LIVE_VIEWER_PASS_TTL_SECONDS) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: new URL(request.url).protocol === "https:",
    path: "/",
    maxAge,
  };
}
