import { createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { consumeAccountRateLimit } from "@/lib/account-rate-limit";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { CREDENTIAL_TRANSACTION_OPTIONS, lockUserForCredentialWrite } from "@/lib/credential-write-lock";
import { DERIVED_KEY_ROTATIONS } from "@/lib/derived-key-purposes";
import { getDb } from "@/lib/db";
import { sendMfaEnabledNoticeEmail, sendMfaEnrollmentEmailCodeEmail, TransactionalEmailError } from "@/lib/email";
import { maskEmailRecipient } from "@/lib/email-delivery-pii";
import { deriveSensitiveDataKey } from "@/lib/sensitive-data";

/**
 * A9-b ② (SEC-01 / F-169): an account without an MFA factor proves it can
 * read its login mailbox before it may enrol one.
 *
 * Without this, whoever holds only the password could sign in first and
 * register their own authenticator; with MFA_ENROLLMENT_ENFORCED the real
 * owner would then be asked for a code they do not have. Now the setup page
 * first e-mails a 6-digit code to the login address, and the enrolment
 * transaction consumes a verified code of the same session.
 *
 * The code (`UserMfaEnrollmentEmailChallenge`):
 * - is stored only as an HMAC under its own derived key
 *   (`DERIVED_KEY_ROTATIONS.mfaEnrollmentEmailCode`), bound to the row id,
 *   user, session, purpose and current login address, so a code is useless
 *   for another account, session, purpose or address;
 * - is accepted only in the session that asked for it, for 10 minutes and
 *   five attempts; the fifth wrong code closes it;
 * - once verified lets that session enrol one factor within 30 minutes; the
 *   enrolment transaction consumes it, so it is single use;
 * - is superseded by any newer code for the account.
 * Sending counts against per-account limits (3 per 15 minutes, 10 per day),
 * every send is a mail the real owner sees, and every write takes the same
 * `User` row lock as the login email change revert.
 *
 * Accounts that already have a factor are not affected: they never reach
 * enrolment (and step-up already asks for their factor).
 */
export const MFA_ENROLLMENT_EMAIL_PURPOSE = "mfa_enrollment";
export const MFA_ENROLLMENT_EMAIL_CODE_TTL_MINUTES = 10;
export const MFA_ENROLLMENT_EMAIL_VERIFIED_TTL_MINUTES = 30;
export const MFA_ENROLLMENT_EMAIL_MAX_ATTEMPTS = 5;

const CODE_TTL_MS = MFA_ENROLLMENT_EMAIL_CODE_TTL_MINUTES * 60_000;
const VERIFIED_TTL_MS = MFA_ENROLLMENT_EMAIL_VERIFIED_TTL_MINUTES * 60_000;
const KEY_PURPOSE = DERIVED_KEY_ROTATIONS.mfaEnrollmentEmailCode.current;
const HASH_VERSION = "v1";
const MAC_LABEL = "mfa-enrollment-email-code:v1";
const CODE = /^[0-9]{6}$/u;

/** The parts of `requireAuth()` this module reads. */
export type MfaEnrollmentEmailAuth = {
  user: { id: string; email: string; platformRole?: string; mfaFactor: unknown };
  session: { id: string };
  vendor?: { id: string } | null;
  member?: { role: string } | null;
  mfaEnrollmentPending?: { vendorId: string; role: string } | null;
};

type ChallengeStore = Pick<Prisma.TransactionClient, "userMfaEnrollmentEmailChallenge">;

/** Audit placement shared with `mfa_enabled`: a member held for enrolment logs into the held vendor. */
function auditContext(auth: MfaEnrollmentEmailAuth) {
  return {
    vendorId: auth.vendor?.id ?? auth.mfaEnrollmentPending?.vendorId ?? null,
    actorId: auth.user.id,
    actorLabel: auth.member?.role ?? auth.mfaEnrollmentPending?.role ?? auth.user.platformRole ?? null,
  };
}

/**
 * `v1:` + base64url HMAC-SHA256 of the code under the purpose's derived key,
 * bound to everything the code is valid for. Exported for tests only.
 */
export function mfaEnrollmentEmailCodeHash(input: {
  challengeId: string;
  userId: string;
  sessionId: string;
  purpose: string;
  email: string;
  code: string;
}) {
  const mac = createHmac("sha256", deriveSensitiveDataKey(KEY_PURPOSE));
  for (const part of [MAC_LABEL, input.purpose, input.challengeId, input.userId, input.sessionId, input.email, input.code]) {
    mac.update(part).update("\u0000");
  }
  return `${HASH_VERSION}:${mac.digest("base64url")}`;
}

function hashesEqual(stored: string, computed: string) {
  const left = Buffer.from(stored, "utf8");
  const right = Buffer.from(computed, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Six digits; spaces, hyphens and full-width digits are tolerated. Anything else is null. */
export function normalizeMfaEnrollmentEmailCode(value: unknown) {
  if (typeof value !== "string" || value.length > 32) return null;
  const code = value.normalize("NFKC").replace(/[\s-]/gu, "");
  return CODE.test(code) ? code : null;
}

function newCode() {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

/** Open, verified and not older than the enrolment window: what lets this session enrol. */
function verifiedChallengeWhere(input: { userId: string; sessionId: string }, now: Date) {
  return {
    userId: input.userId,
    sessionId: input.sessionId,
    purpose: MFA_ENROLLMENT_EMAIL_PURPOSE,
    verifiedAt: { gt: new Date(now.getTime() - VERIFIED_TTL_MS) },
    consumedAt: null,
    revokedAt: null,
  } satisfies Prisma.UserMfaEnrollmentEmailChallengeWhereInput;
}

/** Whether this session verified the login mailbox recently enough to start enrolment. */
export async function hasVerifiedMfaEnrollmentEmail(input: { userId: string; sessionId: string }, now = new Date()) {
  const row = await getDb().userMfaEnrollmentEmailChallenge.findFirst({ where: verifiedChallengeWhere(input, now), select: { id: true } });
  return Boolean(row);
}

/**
 * Consumes this session's verified code inside the enrolment transaction
 * (after `lockUserForCredentialWrite`). False means no factor may be written.
 */
export async function consumeVerifiedMfaEnrollmentEmail(tx: ChallengeStore, input: { userId: string; sessionId: string }, now = new Date()) {
  const consumed = await tx.userMfaEnrollmentEmailChallenge.updateMany({
    where: verifiedChallengeWhere(input, now),
    data: { consumedAt: now },
  });
  return consumed.count > 0;
}

export type MfaEnrollmentEmailState =
  | { status: "not_required" }
  | { status: "verified"; maskedEmail: string }
  | { status: "code_sent"; maskedEmail: string; expiresAt: Date; attemptsLeft: number }
  | { status: "required"; maskedEmail: string };

function maskedLoginEmail(email: string) {
  try {
    return maskEmailRecipient(email);
  } catch {
    return "你的登入 Email";
  }
}

/** What the setup pages show before the QR code step. */
export async function mfaEnrollmentEmailState(auth: MfaEnrollmentEmailAuth, now = new Date()): Promise<MfaEnrollmentEmailState> {
  if (auth.user.mfaFactor) return { status: "not_required" };
  const maskedEmail = maskedLoginEmail(auth.user.email);
  const ids = { userId: auth.user.id, sessionId: auth.session.id };
  if (await hasVerifiedMfaEnrollmentEmail(ids, now)) return { status: "verified", maskedEmail };
  const open = await getDb().userMfaEnrollmentEmailChallenge.findFirst({
    where: {
      ...ids,
      purpose: MFA_ENROLLMENT_EMAIL_PURPOSE,
      verifiedAt: null,
      consumedAt: null,
      revokedAt: null,
      expiresAt: { gt: now },
      attemptCount: { lt: MFA_ENROLLMENT_EMAIL_MAX_ATTEMPTS },
    },
    orderBy: { createdAt: "desc" },
    select: { expiresAt: true, attemptCount: true },
  });
  return open
    ? { status: "code_sent", maskedEmail, expiresAt: open.expiresAt, attemptsLeft: MFA_ENROLLMENT_EMAIL_MAX_ATTEMPTS - open.attemptCount }
    : { status: "required", maskedEmail };
}

export type MfaEnrollmentEmailSendResult =
  | { status: "sent"; expiresAt: Date }
  | { status: "has_factor" }
  | { status: "session_stale" }
  | { status: "rate_limited"; retryAfterSeconds: number }
  | { status: "failed" };

/**
 * E-mails a new code to the account's current login address for this
 * session, superseding every older open code of the account. The address
 * comes from the database under the user row lock, never from input.
 */
export async function sendMfaEnrollmentEmailCode(auth: MfaEnrollmentEmailAuth, now = new Date()): Promise<MfaEnrollmentEmailSendResult> {
  if (auth.user.mfaFactor) return { status: "has_factor" };
  const userId = auth.user.id;
  const sessionId = auth.session.id;
  const audit = auditContext(auth);
  try {
    const shortWindow = await consumeAccountRateLimit("mfa_enrollment_email_code", userId);
    const daily = await consumeAccountRateLimit("mfa_enrollment_email_code_daily", userId);
    if (!shortWindow.allowed || !daily.allowed) {
      await writeAuditLog({ ...audit, action: "mfa_enrollment_email_code_suppressed", targetType: "User", targetId: userId, after: auditSnapshot({ reason: "rate_limited" }) }).catch(() => undefined);
      return { status: "rate_limited", retryAfterSeconds: Math.max(shortWindow.allowed ? 0 : shortWindow.retryAfterSeconds, daily.allowed ? 0 : daily.retryAfterSeconds) };
    }
  } catch {
    return { status: "failed" };
  }

  const challengeId = randomUUID();
  const code = newCode();
  const expiresAt = new Date(now.getTime() + CODE_TTL_MS);
  const created = await getDb().$transaction(async (tx) => {
    if (!await lockUserForCredentialWrite(tx, userId, sessionId, now)) return { status: "session_stale" as const };
    const user = await tx.user.findUnique({ where: { id: userId }, select: { email: true, mfaFactor: { select: { id: true } } } });
    if (!user) return { status: "session_stale" as const };
    if (user.mfaFactor) return { status: "has_factor" as const };
    await tx.userMfaEnrollmentEmailChallenge.updateMany({
      where: { userId, purpose: MFA_ENROLLMENT_EMAIL_PURPOSE, consumedAt: null, revokedAt: null },
      data: { revokedAt: now },
    });
    await tx.userMfaEnrollmentEmailChallenge.create({
      data: {
        id: challengeId,
        userId,
        sessionId,
        purpose: MFA_ENROLLMENT_EMAIL_PURPOSE,
        codeHash: mfaEnrollmentEmailCodeHash({ challengeId, userId, sessionId, purpose: MFA_ENROLLMENT_EMAIL_PURPOSE, email: user.email, code }),
        expiresAt,
      },
    });
    return { status: "created" as const, email: user.email };
  }, CREDENTIAL_TRANSACTION_OPTIONS);
  if (created.status !== "created") return { status: created.status };

  let providerMessageId: string;
  try {
    ({ id: providerMessageId } = await sendMfaEnrollmentEmailCodeEmail({
      to: created.email,
      code,
      validMinutes: MFA_ENROLLMENT_EMAIL_CODE_TTL_MINUTES,
      idempotencyKey: `mfa-enrollment-email-code:${challengeId}`,
    }));
  } catch (error) {
    // A code nobody received must not stay usable.
    await getDb().userMfaEnrollmentEmailChallenge.updateMany({ where: { id: challengeId, userId, revokedAt: null }, data: { revokedAt: new Date() } }).catch(() => undefined);
    await writeAuditLog({
      ...audit,
      action: "mfa_enrollment_email_code_failed",
      targetType: "User",
      targetId: userId,
      after: auditSnapshot({ challengeId, errorCode: error instanceof TransactionalEmailError ? error.code : "unknown" }),
    }).catch(() => undefined);
    return { status: "failed" };
  }
  // Never the code or its hash: only the row id and the provider's message id.
  await writeAuditLog({
    ...audit,
    action: "mfa_enrollment_email_code_sent",
    targetType: "User",
    targetId: userId,
    after: auditSnapshot({ challengeId, expiresAt: expiresAt.toISOString(), providerMessageId }),
  }).catch(() => undefined);
  return { status: "sent", expiresAt };
}

export type MfaEnrollmentEmailVerifyResult =
  | { status: "verified" }
  | { status: "invalid"; attemptsLeft: number }
  /** No open code for this session: never sent, expired, superseded, used up or already verified. */
  | { status: "expired" }
  | { status: "has_factor" };

/**
 * Checks a typed code against this session's newest open code. Every try
 * counts, the fifth wrong one closes the code, and a correct one marks it
 * verified (consumed later by enrolment). Codes of other sessions, users or
 * purposes are never looked at.
 */
export async function verifyMfaEnrollmentEmailCode(auth: MfaEnrollmentEmailAuth, rawCode: unknown, now = new Date()): Promise<MfaEnrollmentEmailVerifyResult> {
  if (auth.user.mfaFactor) return { status: "has_factor" };
  const userId = auth.user.id;
  const sessionId = auth.session.id;
  const code = normalizeMfaEnrollmentEmailCode(rawCode);
  const outcome = await getDb().$transaction(async (tx) => {
    if (!await lockUserForCredentialWrite(tx, userId, sessionId, now)) return { status: "expired" as const };
    const user = await tx.user.findUnique({ where: { id: userId }, select: { email: true } });
    if (!user) return { status: "expired" as const };
    const challenge = await tx.userMfaEnrollmentEmailChallenge.findFirst({
      where: {
        userId,
        sessionId,
        purpose: MFA_ENROLLMENT_EMAIL_PURPOSE,
        verifiedAt: null,
        consumedAt: null,
        revokedAt: null,
        expiresAt: { gt: now },
        attemptCount: { lt: MFA_ENROLLMENT_EMAIL_MAX_ATTEMPTS },
      },
      orderBy: { createdAt: "desc" },
      select: { id: true, codeHash: true, attemptCount: true },
    });
    if (!challenge) return { status: "expired" as const };
    const matches = code !== null && hashesEqual(
      challenge.codeHash,
      mfaEnrollmentEmailCodeHash({ challengeId: challenge.id, userId, sessionId, purpose: MFA_ENROLLMENT_EMAIL_PURPOSE, email: user.email, code }),
    );
    const attempts = challenge.attemptCount + 1;
    const exhausted = !matches && attempts >= MFA_ENROLLMENT_EMAIL_MAX_ATTEMPTS;
    // The user row lock serializes tries of this account, so the count cannot race.
    await tx.userMfaEnrollmentEmailChallenge.update({
      where: { id: challenge.id },
      data: { attemptCount: attempts, ...(matches ? { verifiedAt: now } : {}), ...(exhausted ? { revokedAt: now } : {}) },
    });
    if (matches) return { status: "verified" as const, challengeId: challenge.id };
    if (exhausted) return { status: "exhausted" as const, challengeId: challenge.id };
    return { status: "invalid" as const, attemptsLeft: MFA_ENROLLMENT_EMAIL_MAX_ATTEMPTS - attempts };
  }, CREDENTIAL_TRANSACTION_OPTIONS);

  if (outcome.status === "verified" || outcome.status === "exhausted") {
    await writeAuditLog({
      ...auditContext(auth),
      action: outcome.status === "verified" ? "mfa_enrollment_email_verified" : "mfa_enrollment_email_code_exhausted",
      targetType: "User",
      targetId: userId,
      after: auditSnapshot({ challengeId: outcome.challengeId }),
    }).catch(() => undefined);
    return outcome.status === "verified" ? { status: "verified" } : { status: "expired" };
  }
  return outcome;
}

/**
 * After an enrolment commits: tell the login mailbox. The mail has no code,
 * secret or link. Never throws; a failed send is audited and does not undo
 * the enrolment.
 */
export async function sendMfaEnabledNotice(auth: MfaEnrollmentEmailAuth, factor: { id: string; enabledAt: Date }) {
  const audit = auditContext(auth);
  try {
    const user = await getDb().user.findUnique({ where: { id: auth.user.id }, select: { email: true } });
    if (!user) return;
    await sendMfaEnabledNoticeEmail({
      to: user.email,
      enabledAt: factor.enabledAt,
      idempotencyKey: `mfa-enabled-notice:${factor.id}:${factor.enabledAt.getTime()}`,
    });
  } catch (error) {
    await writeAuditLog({
      ...audit,
      action: "mfa_enabled_notice_failed",
      targetType: "UserMfaFactor",
      targetId: auth.user.id,
      after: auditSnapshot({ errorCode: error instanceof TransactionalEmailError ? error.code : "unknown" }),
    }).catch(() => undefined);
  }
}
