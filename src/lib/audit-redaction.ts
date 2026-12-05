/**
 * Display-side redaction for the platform audit log search (WO-D5).
 *
 * Audit rows were written over several years by many call sites; some
 * snapshots hold whole records, a few hold an email address or a free-text
 * reason. The search page therefore never prints a stored value unless its
 * key is on an allowlist, and even then scrubs e-mail addresses, phone
 * numbers and card-like digit runs from strings. Keys that look sensitive are
 * hidden even when they would otherwise match the allowlist (deny wins).
 *
 * Pure functions only: no database, no request context.
 */

export const REDACTED_VALUE = "[已遮蔽]";
export const REDACTED_DEPTH = "[已遮蔽：層數過深]";
export const REDACTED_EMAIL = "[已遮蔽 Email]";
export const REDACTED_NUMBER = "[已遮蔽號碼]";

const MAX_DEPTH = 6;
const MAX_STRING_LENGTH = 200;
const MAX_ARRAY_ITEMS = 50;

/** Deny wins over every allow rule below. Mirrors `redaction.ts` plus personal-data keys. */
const SENSITIVE_KEY = /(authorization|password|passphrase|secret|token|jti|hash|salt|hashkey|hashiv|hashinfo|encryptinfo|encrypted|streamkey|apikey|api_key|private|signature|otp|totp|recovery|card|cvv|iban|bank|account(number|no)|email|e-mail|phone|mobile|address|recipient|buyer|customer|payer|nickname|realname|fullname|birthday|idnumber|nationalid|taxid|^name$|^ip$|ipaddress|useragent|cookie|session(token|key)?$|body|payload|^raw|headers?$|message$|note$|notes$|comment$)/iu;

/** Exact keys whose values are safe to show (status words, enums, short reasons). */
const ALLOWED_KEYS = new Set([
  "id",
  "status",
  "role",
  "platformRole",
  "membershipStatus",
  "eventStatus",
  "eventType",
  "errorCode",
  "errorStage",
  "errorClass",
  "reason",
  "releaseReason",
  "resolution",
  "cause",
  "source",
  "kind",
  "method",
  "operation",
  "result",
  "trigger",
  "factorType",
  "identifierType",
  "provider",
  "providerName",
  "currency",
  "slug",
  "version",
  "revision",
  "termsVersion",
  "privacyVersion",
  "agreementVersion",
  "profileRevision",
  "expectedRevision",
  "delayMinutes",
  "attempts",
  "batchNumber",
  "monthKey",
  "updated",
  "saved",
  "deleted",
  "revoked",
  "synthetic",
  "tokenRevoked",
  "claimVerified",
  "claimCodeStored",
  "factorsRemoved",
  "supersededPendingRequests",
  "betaFeatureGrants",
  "enabledFeatureModules",
  "features",
  "actions",
  "fields",
  "runIdPrefix",
  "sourceSha",
  // Written by the audit log search itself (WO-D5).
  "scope",
  "dateFrom",
  "dateTo",
  "actionFilter",
  "actorFilter",
  "auditAction",
]);

/** Suffix/prefix rules for ids, timestamps, flags, counts and money (cents). */
const ALLOWED_KEY_PATTERNS = [
  /Ids?$/u,
  /At$/u,
  /^(is|has|can|should)[A-Z]/u,
  /Count$/u,
  /Cents$/u,
  /Amount$/u,
  /Status$/u,
  /Version$/u,
  /Minutes$/u,
  /Days$/u,
  /Hours$/u,
];

function keyAllowed(key: string) {
  if (SENSITIVE_KEY.test(key)) return false;
  return ALLOWED_KEYS.has(key) || ALLOWED_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

/** Containers are walked unless their own key is sensitive; leaves still need an allowed key. */
function containerAllowed(key: string) {
  return !SENSITIVE_KEY.test(key);
}

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;
// Taiwan mobile (09xxxxxxxx, +8869xxxxxxxx), other international numbers, and
// 13–19 digit runs that could be card or bank numbers.
const PHONE_PATTERN = /(?:\+886[-\s]?9|\b09)\d{2}[-\s]?\d{3}[-\s]?\d{3}\b|\+\d{8,15}\b/gu;
const LONG_DIGITS_PATTERN = /\b\d(?:[ -]?\d){12,18}\b/gu;

/** Removes e-mail addresses, phone numbers and card-like digit runs from free text. */
export function scrubSensitiveText(value: string): string {
  return value
    .replace(EMAIL_PATTERN, REDACTED_EMAIL)
    .replace(PHONE_PATTERN, REDACTED_NUMBER)
    .replace(LONG_DIGITS_PATTERN, REDACTED_NUMBER);
}

function displayString(value: string) {
  const scrubbed = scrubSensitiveText(value);
  return scrubbed.length > MAX_STRING_LENGTH ? `${scrubbed.slice(0, MAX_STRING_LENGTH)}…（已截斷）` : scrubbed;
}

function redactLeaf(value: unknown, allowed: boolean): unknown {
  if (!allowed) return value === null || value === undefined ? value ?? null : REDACTED_VALUE;
  if (typeof value === "string") return displayString(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (typeof value === "bigint") return value.toString();
  return REDACTED_VALUE;
}

function redactNode(value: unknown, key: string, depth: number, leafAllowed: boolean): unknown {
  if (value === null || value === undefined) return null;
  if (depth > MAX_DEPTH) return REDACTED_DEPTH;
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY_ITEMS).map((item) => redactNode(item, key, depth + 1, leafAllowed));
    return value.length > MAX_ARRAY_ITEMS ? [...items, `…另有 ${value.length - MAX_ARRAY_ITEMS} 筆`] : items;
  }
  if (typeof value === "object") {
    if (key && !containerAllowed(key)) return REDACTED_VALUE;
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([childKey, child]) => [
        childKey,
        redactNode(child, childKey, depth + 1, keyAllowed(childKey)),
      ]),
    );
  }
  return redactLeaf(value, leafAllowed);
}

/**
 * Returns a copy of an audit `before`/`after` snapshot that shows only
 * allowlisted keys. Every other leaf becomes "[已遮蔽]"; key names stay so an
 * operator can see what changed without seeing the value. A top-level scalar
 * (no key to judge) is hidden.
 */
export function redactAuditSnapshotForDisplay(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object") return REDACTED_VALUE;
  return redactNode(value, "", 0, false);
}

function expandIpv6(address: string): string[] | null {
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;
  const groups = [...head, ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => "0"), ...tail];
  if (groups.length !== 8 || !groups.every((group) => /^[0-9a-f]{1,4}$/iu.test(group))) return null;
  return groups.map((group) => group.toLowerCase());
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u;

function maskIpv4(address: string) {
  const match = IPV4.exec(address);
  if (!match || match.slice(1).some((part) => Number(part) > 255)) return null;
  return `${match[1]}.${match[2]}.${match[3]}.*`;
}

/**
 * Masks the last part of a stored client IP for the list view: IPv4 keeps
 * the first three octets, IPv6 keeps the first three groups (the /48), and an
 * IPv4-mapped IPv6 address is shown as its IPv4 form. Anything unparsable is
 * shown as "無法辨識" rather than echoed back.
 */
export function maskIpAddress(value: string | null | undefined): string {
  if (!value) return "—";
  const address = value.trim();
  const v4 = maskIpv4(address);
  if (v4) return v4;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/iu.exec(address);
  if (mapped?.[1]) return maskIpv4(mapped[1]) ?? "無法辨識";
  const groups = expandIpv6(address.replace(/%.*$/u, ""));
  if (!groups) return "無法辨識";
  return `${groups.slice(0, 3).join(":")}:*`;
}

/** Masks e-mail addresses inside short identifiers such as an actor label or target id. */
export function maskIdentifier(value: string | null | undefined): string {
  if (!value) return "—";
  const masked = value.replace(EMAIL_PATTERN, (email) => {
    const [local = "", domain = ""] = email.split("@");
    return `${local.slice(0, 1)}***@${domain}`;
  });
  return masked.length > 120 ? `${masked.slice(0, 120)}…` : masked;
}
