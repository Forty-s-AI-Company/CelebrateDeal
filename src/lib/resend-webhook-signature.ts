import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * WO-D4: Resend signs webhooks the Svix way. The signed content is
 * `${svix-id}.${svix-timestamp}.${raw body}`, HMAC-SHA256 with the endpoint
 * secret (`whsec_` + base64 key), and `svix-signature` carries one or more
 * space-separated `v1,<base64 signature>` entries (more than one while the
 * secret is being rotated). Implemented with node:crypto; no SDK.
 *
 * The secret value is never logged or returned.
 */
export const RESEND_WEBHOOK_SECRET_ENV = "RESEND_WEBHOOK_SECRET";
/** Accepted clock difference between Resend's timestamp and ours. */
export const RESEND_WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

const SECRET_PREFIX = "whsec_";
const MIN_SECRET_BYTES = 16;
const MAX_SECRET_BYTES = 128;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/u;
const MESSAGE_ID = /^[A-Za-z0-9_.:-]{1,256}$/u;
const TIMESTAMP = /^[0-9]{1,12}$/u;
const MAX_SIGNATURE_HEADER_LENGTH = 4_096;
const MAX_SIGNATURE_ENTRIES = 8;

export type ResendWebhookSecretStatus =
  | { status: "configured"; key: Buffer }
  | { status: "missing" }
  | { status: "invalid" };

/**
 * Parses `RESEND_WEBHOOK_SECRET`. Unset or blank is `missing`; anything that
 * is not `whsec_` followed by a strict base64 key of 16–128 bytes is
 * `invalid`. Both make the webhook refuse every request.
 */
export function parseResendWebhookSecret(value: string | undefined | null): ResendWebhookSecretStatus {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return { status: "missing" };
  if (!trimmed.startsWith(SECRET_PREFIX)) return { status: "invalid" };
  const encoded = trimmed.slice(SECRET_PREFIX.length);
  if (!BASE64.test(encoded) || encoded.length % 4 !== 0) return { status: "invalid" };
  const key = Buffer.from(encoded, "base64");
  if (key.toString("base64") !== encoded || key.length < MIN_SECRET_BYTES || key.length > MAX_SECRET_BYTES) {
    return { status: "invalid" };
  }
  return { status: "configured", key };
}

export function resendWebhookSecretFromEnv(env: Readonly<Record<string, string | undefined>> = process.env) {
  return parseResendWebhookSecret(env[RESEND_WEBHOOK_SECRET_ENV]);
}

/** The base64 `v1` signature of a payload (exported for tests that sign synthetic events). */
export function signResendWebhookPayload(key: Buffer, messageId: string, timestamp: string, body: string) {
  return createHmac("sha256", key).update(`${messageId}.${timestamp}.${body}`, "utf8").digest("base64");
}

export type ResendWebhookVerification =
  | { verified: true; messageId: string; timestamp: number }
  | { verified: false; reason: "missing_headers" | "malformed_headers" | "stale_timestamp" | "signature_mismatch" };

/**
 * Verifies the raw body against the Svix headers. Rejects a missing or
 * malformed header, a timestamp more than five minutes from `now` in either
 * direction, and any body whose signature matches none of the `v1` entries.
 * Every comparison runs in constant time over equal-length buffers.
 */
export function verifyResendWebhookSignature(input: {
  key: Buffer;
  headers: Headers;
  body: string;
  now?: Date;
}): ResendWebhookVerification {
  const messageId = input.headers.get("svix-id");
  const timestampHeader = input.headers.get("svix-timestamp");
  const signatureHeader = input.headers.get("svix-signature");
  if (!messageId || !timestampHeader || !signatureHeader) return { verified: false, reason: "missing_headers" };
  if (!MESSAGE_ID.test(messageId) || !TIMESTAMP.test(timestampHeader) || signatureHeader.length > MAX_SIGNATURE_HEADER_LENGTH) {
    return { verified: false, reason: "malformed_headers" };
  }

  const timestamp = Number.parseInt(timestampHeader, 10);
  const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1000);
  if (Math.abs(nowSeconds - timestamp) > RESEND_WEBHOOK_TOLERANCE_SECONDS) {
    return { verified: false, reason: "stale_timestamp" };
  }

  const expected = Buffer.from(signResendWebhookPayload(input.key, messageId, timestampHeader, input.body), "base64");
  const entries = signatureHeader.trim().split(/\s+/u).slice(0, MAX_SIGNATURE_ENTRIES);
  let matched = false;
  for (const entry of entries) {
    const comma = entry.indexOf(",");
    if (comma <= 0 || entry.slice(0, comma) !== "v1") continue;
    const encoded = entry.slice(comma + 1);
    if (!BASE64.test(encoded)) continue;
    const candidate = Buffer.from(encoded, "base64");
    // Keep looping after a match so the time taken does not reveal which entry matched.
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) matched = true;
  }
  return matched
    ? { verified: true, messageId, timestamp }
    : { verified: false, reason: "signature_mismatch" };
}
