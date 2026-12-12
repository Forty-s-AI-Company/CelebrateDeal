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
const MAX_OBJECT_KEYS = 100;
/** Ordinary field names; anything else (e-mail, phone, spaces, non-ASCII) is data used as a key. */
const SAFE_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u;

/** Deny wins over every allow rule below. Mirrors `redaction.ts` plus personal-data keys. */
const SENSITIVE_KEY = /(authorization|password|passphrase|secret|token|jti|hash|salt|hashkey|hashiv|hashinfo|encryptinfo|encrypted|streamkey|apikey|api_key|private|signature|otp|totp|recovery|card|cvv|iban|bank|account(number|no)|email|e-mail|phone|mobile|address|recipient|buyer|customer|payer|nickname|realname|fullname|birthday|idnumber|nationalid|taxid|^name$|^ip|ipaddress|line.*user.*id|lineuid|useragent|cookie|session(token|key)?$|body|payload|^raw|headers?$|message$|note$|notes$|comment$)/iu;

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
  "actorFilterKind",
  "actorFilterMasked",
  "actorFilterLength",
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

// Unicode-aware (中文網域), plus the "name [at] domain" / "name (at) domain" spelling.
const EMAIL_PATTERN = /[\p{L}\p{N}._%+-]+(?:@|\s*[[(]\s*at\s*[\])]\s*)[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/giu;
// Digit lookarounds instead of word boundaries so "tel0912345678" is still caught.
// Taiwan mobile: 09xx, +886 9xx, 886 9xx, 00886 9xx, +886 (0)9xx. The nine digits
// after the 0 or 886 may be split by any mix of "-", ".", "_" and spaces
// ("0912.345.678", "0912 345 678", "+886-912-345-678"). Full-width digits are
// folded to half-width first (see `foldWidth`).
const TW_MOBILE_PATTERN = /(?<!\d)(?:(?:\+|00)?886[-._\s]?\(?0?\)?[-._\s]?|0)9(?:[-._\s]?\d){8}(?!\d)/gu;
// Taiwan landline: 02-2345-6789, (02)2345-6789, 037-123456, 02.2345.6789, +886 2 2345 6789.
const TW_LANDLINE_PATTERN = /(?<!\d)(?:(?:\+|00)?886[-.\s]?\(?|\(?0)[2-8]\d{0,2}\)?[-.\s]?\d{3,4}[-.\s]?\d{3,4}(?!\d)/gu;
// Other international numbers written with a leading +.
const INTL_PHONE_PATTERN = /\+\d{8,15}(?!\d)/gu;
// 13–19 digit runs that could be card or bank numbers.
const LONG_DIGITS_PATTERN = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/gu;
// Taiwan national / resident ID (A123456789, A812345678).
const TW_NATIONAL_ID_PATTERN = /(?<![A-Za-z0-9])[A-Za-z][12890]\d{8}(?![A-Za-z0-9])/gu;
// Long random-looking tokens (password or key pasted by mistake): 12+ chars
// without whitespace, mixing lower and upper case plus a digit or symbol.
// ISO timestamps, uuids, cuids and order numbers are single-case, so they stay.
const TOKEN_CANDIDATE_PATTERN = /[^\s]{12,}/gu;

// System identifiers that must not be mistaken for personal data: a uuid or
// cuid can hold a run of 13+ digits (or hyphen-split digits) that looks like a
// card number. Matched only as a whole token, never inside an e-mail address
// or a longer word, and only when the id is not built around a phone-length
// digit run. E-mail addresses are removed before this runs.
// Alternatives: uuid v1-v8 (8-4-4-4-12, RFC 4122 variant); cuid (Prisma
// `cuid()`: "c" + 24 lowercase base36); ULID (26 Crockford base32, first <= 7).
const SYSTEM_ID_PATTERN =
  /(?<![\p{L}\p{N}_@.+%-])(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|c[a-z0-9]{24}|[0-7][0-9A-HJKMNP-TV-Z]{25})(?![\p{L}\p{N}_@%+-])(?!\.[\p{L}\p{N}])(?!\s*[[(]\s*at\s*[\])])/gu;
// Hash-like ids (sha, uuid without hyphens, ObjectId): 16+ hex characters with
// at least two letters, so a plain digit run is never mistaken for one.
const HEX_ID_PATTERN = /(?<![\p{L}\p{N}_@.+%-])(?=[0-9a-fA-F]*[a-fA-F][0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]{16,128}(?![\p{L}\p{N}_@%+-])(?!\.[\p{L}\p{N}])(?!\s*[[(]\s*at\s*[\])])/gu;
const ANY_SYSTEM_ID_PATTERN = new RegExp(`${SYSTEM_ID_PATTERN.source}|${HEX_ID_PATTERN.source}`, "gu");

function isSystemId(candidate: string) {
  // A uuid is fixed-format and may hold hyphen-split digits that look like a
  // card number. Any other id is trusted only when the number scrubber finds
  // nothing in it, so an id built around a phone or card number still goes
  // through the normal scrubbing.
  return candidate.includes("-") || scrubNumbers(candidate) === candidate;
}

/** Applies `scrub` to the text between system ids and leaves the ids untouched. */
function scrubAroundSystemIds(value: string, scrub: (segment: string) => string): string {
  let result = "";
  let last = 0;
  for (const match of value.matchAll(ANY_SYSTEM_ID_PATTERN)) {
    if (!isSystemId(match[0])) continue;
    result += scrub(value.slice(last, match.index)) + match[0];
    last = match.index + match[0].length;
  }
  return result + scrub(value.slice(last));
}

function looksLikeSecretToken(token: string) {
  return /[a-z]/u.test(token) && /[A-Z]/u.test(token) && /[\d\W_]/u.test(token);
}

/** A whole value that looks like a password or key, not an identifier. */
export function looksLikeSecret(value: string) {
  return value.length >= 12 && !/\s/u.test(value) && looksLikeSecretToken(value);
}

/**
 * Removes e-mail addresses, phone numbers (mobile, landline, +/886 prefixed),
 * national ID numbers, card-like digit runs and password-like tokens from
 * free text.
 */
export function scrubSensitiveText(value: string): string {
  return scrubAroundSystemIds(foldWidth(value).replace(EMAIL_PATTERN, REDACTED_EMAIL), (segment) =>
    scrubNumbers(segment).replace(TOKEN_CANDIDATE_PATTERN, (token) => (looksLikeSecretToken(token) ? REDACTED_VALUE : token)),
  );
}

/** The personal-data part of `scrubSensitiveText`, without the password-like token rule (used for key names). */
function scrubPersonalData(value: string): string {
  return scrubAroundSystemIds(foldWidth(value).replace(EMAIL_PATTERN, REDACTED_EMAIL), scrubNumbers);
}

const FULL_WIDTH_DIGITS = "\uFF10-\uFF19";
const FW_AFTER_DIGIT = new RegExp(String.raw`(?<=[\d${FULL_WIDTH_DIGITS}\uFF09])[\uFF0D\uFF0E\u3000\u2010-\u2015\u2212\uFF09]`, "gu");
const FW_BEFORE_DIGIT = new RegExp(String.raw`[\uFF0B\uFF0D\uFF08\u2212](?=[\d${FULL_WIDTH_DIGITS}])|[\uFF21-\uFF3A\uFF41-\uFF5A](?=[\d${FULL_WIDTH_DIGITS}])`, "gu");
const FW_DIGIT = new RegExp(`[${FULL_WIDTH_DIGITS}]`, "gu");
const FW_AT = /\uFF20/gu;
const FW_DOT_IN_WORD = /(?<=[\p{L}\p{N}])\uFF0E(?=[\p{L}\p{N}])/gu;
const FW_CANDIDATE = /[\uFF00-\uFFEF\u3000\u2010-\u2015\u2212]/u;

/**
 * Folds the full-width forms people type on a Chinese keyboard to half-width so
 * the patterns below see them: digits, "+", "(", ")", "-", ".", the ideographic
 * space and "@". Every replacement is one character for one character.
 * Separators and letters are folded only next to a digit (and "@" or "." only
 * inside a word), so ordinary Chinese punctuation is left alone.
 */
function foldWidth(value: string): string {
  if (!FW_CANDIDATE.test(value)) return value;
  const toHalf = (char: string) => {
    const code = char.charCodeAt(0);
    if (code === 0x3000) return " ";
    if ((code >= 0x2010 && code <= 0x2015) || code === 0x2212) return "-";
    return String.fromCharCode(code - 0xfee0);
  };
  return value.replace(FW_DIGIT, toHalf).replace(FW_AFTER_DIGIT, toHalf).replace(FW_BEFORE_DIGIT, toHalf).replace(FW_AT, "@").replace(FW_DOT_IN_WORD, ".");
}

// Digit runs that are machine timestamps, not card numbers: yyyymmddhhmmss with
// optional milliseconds (14-17 digits) and epoch milliseconds (2017-2033).
const COMPACT_TIMESTAMP = /^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?:[01]\d|2[0-3])[0-5]\d[0-5]\d\d{0,3}$/u;
const EPOCH_MILLIS = /^1[5-9]\d{11}$/u;

function isTimestampDigits(run: string) {
  return COMPACT_TIMESTAMP.test(run) || EPOCH_MILLIS.test(run);
}

function scrubNumbers(value: string): string {
  return value
    .replace(TW_NATIONAL_ID_PATTERN, REDACTED_NUMBER)
    .replace(TW_MOBILE_PATTERN, REDACTED_NUMBER)
    .replace(TW_LANDLINE_PATTERN, REDACTED_NUMBER)
    .replace(INTL_PHONE_PATTERN, REDACTED_NUMBER)
    .replace(LONG_DIGITS_PATTERN, (run) => (isTimestampDigits(run) ? run : REDACTED_NUMBER));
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
    const entries = Object.entries(value as Record<string, unknown>);
    let hiddenKeys = 0;
    const shown: Array<[string, unknown]> = entries.slice(0, MAX_OBJECT_KEYS).map(([childKey, child]) => {
      // A key that is itself data (an e-mail, a phone number, free text) is
      // renamed and its whole subtree hidden: no allow rule can apply to it.
      if (!SAFE_KEY.test(childKey) || scrubPersonalData(childKey) !== childKey) {
        hiddenKeys += 1;
        return [`[鍵名已遮蔽 #${hiddenKeys}]`, REDACTED_VALUE];
      }
      return [childKey, redactNode(child, childKey, depth + 1, keyAllowed(childKey))];
    });
    if (entries.length > MAX_OBJECT_KEYS) shown.push(["…", `另有 ${entries.length - MAX_OBJECT_KEYS} 個欄位`]);
    return Object.fromEntries(shown);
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

const SAFE_IDENTIFIER = /^[A-Za-z0-9_.:-]{1,100}$/u;

/**
 * True for a value that reads as a system identifier (cuid, role label,
 * "payment-method-webhook:<id>"), with nothing the free-text scrubber would
 * remove: no e-mail, phone, national ID, card-like run or password-like token.
 */
export function isPlainIdentifier(value: string): boolean {
  return SAFE_IDENTIFIER.test(value) && scrubSensitiveText(value) === value;
}

/**
 * Display form of a short stored identifier such as an actor label or target
 * id. Plain identifiers are shown as-is; anything else is treated as free text
 * (some call sites store what a user typed) and scrubbed, then capped.
 */
export function maskIdentifier(value: string | null | undefined): string {
  if (!value) return "—";
  if (isPlainIdentifier(value)) return value;
  const scrubbed = scrubSensitiveText(value);
  return scrubbed.length > 120 ? `${scrubbed.slice(0, 120)}…` : scrubbed;
}
