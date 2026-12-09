import { createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { Prisma } from "@prisma/client";
import {
  ACCOUNT_EMAIL_CODE_DAILY_FAILURE_LIMIT,
  clearAccountEmailCodeFailures,
  recordAccountEmailCodeFailure,
} from "@/lib/account-email-code-failures";
import { retiredAccountEmailCodeWhere } from "@/lib/account-email-code-retention";
import {
  ACCOUNT_LOCKS,
  ACCOUNT_RATE_LIMITS,
  accountLockRemainingSeconds,
  clearAccountLimits,
  consumeAccountRateLimit,
  lockAccount,
} from "@/lib/account-rate-limit";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { CREDENTIAL_TRANSACTION_OPTIONS, lockUserForCredentialWrite } from "@/lib/credential-write-lock";
import { DERIVED_KEY_ROTATIONS } from "@/lib/derived-key-purposes";
import { getDb } from "@/lib/db";
import { sendMfaEnabledNoticeEmail, sendMfaEnrollmentEmailCodeEmail, TransactionalEmailError } from "@/lib/email";
import { maskEmailRecipient } from "@/lib/email-delivery-pii";
import { deriveSensitiveDataKey } from "@/lib/sensitive-data";

/**
 * A9-b ② (SEC-01 / F-169): an account without an MFA factor proves it can
 * read its login mailbox before it may
 * - enrol a factor (`mfa_enrollment`), or
 * - request a login email change (`email_change`, review M-1: otherwise the
 *   password holder could move the account to their own mailbox first and
 *   then pass the enrolment code there).
 *
 * Without this, whoever holds only the password could sign in first and
 * register their own authenticator; with MFA_ENROLLMENT_ENFORCED the real
 * owner would then be asked for a code they do not have. Now the page first
 * e-mails a 6-digit code to the current login address, and the protected
 * transaction consumes a verified code of the same session and purpose.
 *
 * The code (`UserMfaEnrollmentEmailChallenge`):
 * - is stored only as an HMAC under its own derived key
 *   (`DERIVED_KEY_ROTATIONS.mfaEnrollmentEmailCode`), bound to the row id,
 *   user, session, purpose and current login address, so a code is useless
 *   for another account, session, purpose or address;
 * - is accepted only in the session that asked for it, for 10 minutes and
 *   five attempts; the fifth wrong code closes it;
 * - once verified lets that session do the protected step once within 30
 *   minutes; that step's transaction consumes it, so it is single use;
 * - is superseded by a newer code of the same session and purpose (review
 *   m-1: another session cannot cancel this one's code).
 * Sending counts against limits per sign-in (3 per 15 minutes per user and
 * session, `AccountRateLimitBucket`) and per account (10 rows created in the
 * last 24 hours, counted under the `User` row lock), every send is a mail the
 * real owner sees, and every write takes the same `User` row lock as the
 * login email change revert. A completed password reset deletes every row of
 * the account (review m-A), so an owner who locked an intruder out can ask
 * for codes again at once.
 *
 * A8-06: wrong codes also count per account, across sessions and purposes:
 * 10 within 15 minutes (a fixed window in `AccountRateLimitBucket`) lock the
 * account's code entry and sending for an hour, and 20 within any 24 hours
 * (review MINOR-1: a guesser pacing below the short limit) lock them for 24
 * hours. The 24 hours are a sliding window (A10-02): one
 * `AccountEmailCodeFailure` row per wrong code, counted back 24 hours from
 * each try (`src/lib/account-email-code-failures.ts`). Every lock closes the
 * account's open codes; while locked no code is compared, so the answer is
 * the same whether the code was right. Malformed input counts as a wrong
 * code; a try with no open code does not (nothing can be guessed). A correct
 * code clears both counts; a password reset clears counts and locks along
 * with the rows. Rows whose day has passed are deleted when the
 * account asks for a new code and by the data retention sweep
 * (`src/lib/account-email-code-retention.ts`).
 *
 * Accounts that already have a factor are not affected: they never reach
 * enrolment, and step-up already asks for their factor.
 */
export const ACCOUNT_EMAIL_CODE_PURPOSES = ["mfa_enrollment", "email_change"] as const;
export type AccountEmailCodePurpose = (typeof ACCOUNT_EMAIL_CODE_PURPOSES)[number];
export const MFA_ENROLLMENT_EMAIL_PURPOSE = "mfa_enrollment" satisfies AccountEmailCodePurpose;
export const EMAIL_CHANGE_EMAIL_PURPOSE = "email_change" satisfies AccountEmailCodePurpose;
export const MFA_ENROLLMENT_EMAIL_CODE_TTL_MINUTES = 10;
export const MFA_ENROLLMENT_EMAIL_VERIFIED_TTL_MINUTES = 30;
export const MFA_ENROLLMENT_EMAIL_MAX_ATTEMPTS = 5;
/** Codes per account per rolling 24 hours, all purposes and sign-ins together. */
export const MFA_ENROLLMENT_EMAIL_DAILY_LIMIT = 10;
const DAY_MS = 24 * 60 * 60_000;
/** A8-06: the account locks, the hour one first (15-minute count), then the 24-hour one (sliding count). */
const ACCOUNT_EMAIL_CODE_LOCKS = ["account_email_code_lock", "account_email_code_daily_lock"] as const;

type RawTx = Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw">;

/** Seconds left on the longer of the account's e-mail code locks, or 0. */
async function accountEmailCodeLockedFor(userId: string, db?: RawTx) {
  let longest = 0;
  for (const lock of ACCOUNT_EMAIL_CODE_LOCKS) longest = Math.max(longest, await accountLockRemainingSeconds(lock, userId, db));
  return longest;
}

const CODE_TTL_MS = MFA_ENROLLMENT_EMAIL_CODE_TTL_MINUTES * 60_000;
const VERIFIED_TTL_MS = MFA_ENROLLMENT_EMAIL_VERIFIED_TTL_MINUTES * 60_000;
const KEY_PURPOSE = DERIVED_KEY_ROTATIONS.mfaEnrollmentEmailCode.current;
const HASH_VERSION = "v1";
const MAC_LABEL = "mfa-enrollment-email-code:v1";
const CODE = /^[0-9]{6}$/u;

/** The purpose a form names; anything unknown is enrolment, the original use. */
export function parseAccountEmailCodePurpose(value: unknown): AccountEmailCodePurpose {
  return value === EMAIL_CHANGE_EMAIL_PURPOSE ? EMAIL_CHANGE_EMAIL_PURPOSE : MFA_ENROLLMENT_EMAIL_PURPOSE;
}

/** The parts of `requireAuth()` this module reads. */
export type MfaEnrollmentEmailAuth = {
  user: { id: string; email: string; platformRole?: string; mfaFactor: unknown };
  session: { id: string };
  vendor?: { id: string } | null;
  member?: { role: string } | null;
  mfaEnrollmentPending?: { vendorId: string; role: string } | null;
};

type ChallengeStore = Pick<Prisma.TransactionClient, "userMfaEnrollmentEmailChallenge">;
type CodeScope = { userId: string; sessionId: string; purpose: AccountEmailCodePurpose };

/** Audit placement shared with `mfa_enabled`: a member held for enrolment logs into the held vendor. */
function auditContext(auth: MfaEnrollmentEmailAuth) {
  return {
    vendorId: auth.vendor?.id ?? auth.mfaEnrollmentPending?.vendorId ?? null,
    actorId: auth.user.id,
    actorLabel: auth.member?.role ?? auth.mfaEnrollmentPending?.role ?? auth.user.platformRole ?? null,
  };
}

/** Audit action names: enrolment keeps its original names; other purposes are prefixed. */
function auditAction(purpose: AccountEmailCodePurpose, suffix: string) {
  return purpose === MFA_ENROLLMENT_EMAIL_PURPOSE ? `mfa_enrollment_email_${suffix}` : `${purpose}_email_${suffix}`;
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

/** Open, verified and not older than the window: what lets this session do the protected step. */
function verifiedChallengeWhere(scope: CodeScope, now: Date) {
  return {
    userId: scope.userId,
    sessionId: scope.sessionId,
    purpose: scope.purpose,
    verifiedAt: { gt: new Date(now.getTime() - VERIFIED_TTL_MS) },
    consumedAt: null,
    revokedAt: null,
  } satisfies Prisma.UserMfaEnrollmentEmailChallengeWhereInput;
}

/** Whether this session verified the login mailbox for `purpose` recently enough. */
export async function hasVerifiedAccountEmailCode(scope: CodeScope, now = new Date()) {
  const row = await getDb().userMfaEnrollmentEmailChallenge.findFirst({ where: verifiedChallengeWhere(scope, now), select: { id: true } });
  return Boolean(row);
}

/**
 * Consumes this session's verified code for `purpose` inside the protected
 * transaction (after the `User` row lock). False means nothing may be written.
 */
export async function consumeVerifiedAccountEmailCode(tx: ChallengeStore, scope: CodeScope, now = new Date()) {
  const consumed = await tx.userMfaEnrollmentEmailChallenge.updateMany({
    where: verifiedChallengeWhere(scope, now),
    data: { consumedAt: now },
  });
  return consumed.count > 0;
}

export function hasVerifiedMfaEnrollmentEmail(input: { userId: string; sessionId: string }, now = new Date()) {
  return hasVerifiedAccountEmailCode({ ...input, purpose: MFA_ENROLLMENT_EMAIL_PURPOSE }, now);
}

export function consumeVerifiedMfaEnrollmentEmail(tx: ChallengeStore, input: { userId: string; sessionId: string }, now = new Date()) {
  return consumeVerifiedAccountEmailCode(tx, { ...input, purpose: MFA_ENROLLMENT_EMAIL_PURPOSE }, now);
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

/** What a page shows before the protected step. Accounts with a factor never need a code. */
export async function accountEmailCodeState(auth: MfaEnrollmentEmailAuth, purpose: AccountEmailCodePurpose, now = new Date()): Promise<MfaEnrollmentEmailState> {
  if (auth.user.mfaFactor) return { status: "not_required" };
  const maskedEmail = maskedLoginEmail(auth.user.email);
  const scope = { userId: auth.user.id, sessionId: auth.session.id, purpose };
  if (await hasVerifiedAccountEmailCode(scope, now)) return { status: "verified", maskedEmail };
  const open = await getDb().userMfaEnrollmentEmailChallenge.findFirst({
    where: {
      ...scope,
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

export function mfaEnrollmentEmailState(auth: MfaEnrollmentEmailAuth, now = new Date()) {
  return accountEmailCodeState(auth, MFA_ENROLLMENT_EMAIL_PURPOSE, now);
}

export type MfaEnrollmentEmailSendResult =
  | { status: "sent"; expiresAt: Date }
  | { status: "has_factor" }
  | { status: "session_stale" }
  | { status: "rate_limited"; retryAfterSeconds: number }
  /** A8-06: too many wrong codes on this account; no code is sent until the lock ends. */
  | { status: "locked"; retryAfterSeconds: number }
  | { status: "failed" };

/**
 * E-mails a new code for `purpose` to the account's current login address,
 * superseding older open codes of the same session and purpose. The address
 * comes from the database under the user row lock, never from input.
 */
export async function sendAccountEmailCode(auth: MfaEnrollmentEmailAuth, purpose: AccountEmailCodePurpose, now = new Date()): Promise<MfaEnrollmentEmailSendResult> {
  if (auth.user.mfaFactor) return { status: "has_factor" };
  const userId = auth.user.id;
  const sessionId = auth.session.id;
  const audit = auditContext(auth);
  const suppressed = (retryAfterSeconds: number) => writeAuditLog({
    ...audit, action: auditAction(purpose, "code_suppressed"), targetType: "User", targetId: userId, after: auditSnapshot({ reason: "rate_limited" }),
  }).catch(() => undefined).then(() => ({ status: "rate_limited" as const, retryAfterSeconds }));
  try {
    // A8-06: a locked account does not use up its sending allowance. The check
    // under the row lock below decides; a lock set between the two costs this
    // sign-in one of its sends for 15 minutes, which is acceptable (review NIT-6).
    const lockedFor = await accountEmailCodeLockedFor(userId);
    if (lockedFor > 0) return { status: "locked", retryAfterSeconds: lockedFor };
    // m-1: the short window is per sign-in, so one session cannot use up another's.
    const shortWindow = await consumeAccountRateLimit("mfa_enrollment_email_code", `${userId}\u0000${sessionId}`);
    if (!shortWindow.allowed) return await suppressed(shortWindow.retryAfterSeconds);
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
    const lockedFor = await accountEmailCodeLockedFor(userId, tx);
    if (lockedFor > 0) return { status: "locked" as const, retryAfterSeconds: lockedFor };
    // A8-06: rows whose day has passed no longer count towards anything.
    await tx.userMfaEnrollmentEmailChallenge.deleteMany({ where: { userId, ...retiredAccountEmailCodeWhere(now) } });
    // The daily cap counts this account's rows (all purposes and sign-ins)
    // under the row lock; a password reset deletes them (review m-A).
    const recent = await tx.userMfaEnrollmentEmailChallenge.findMany({
      where: { userId, createdAt: { gt: new Date(now.getTime() - DAY_MS) } },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true },
    });
    if (recent.length >= MFA_ENROLLMENT_EMAIL_DAILY_LIMIT) {
      const oldest = recent[0]!.createdAt.getTime();
      return { status: "daily_limited" as const, retryAfterSeconds: Math.max(1, Math.ceil((oldest + DAY_MS - now.getTime()) / 1_000)) };
    }
    await tx.userMfaEnrollmentEmailChallenge.updateMany({
      where: { userId, sessionId, purpose, consumedAt: null, revokedAt: null },
      data: { revokedAt: now },
    });
    await tx.userMfaEnrollmentEmailChallenge.create({
      data: {
        id: challengeId,
        userId,
        sessionId,
        purpose,
        codeHash: mfaEnrollmentEmailCodeHash({ challengeId, userId, sessionId, purpose, email: user.email, code }),
        expiresAt,
        createdAt: now,
      },
    });
    return { status: "created" as const, email: user.email };
  }, CREDENTIAL_TRANSACTION_OPTIONS);
  if (created.status === "daily_limited") return suppressed(created.retryAfterSeconds);
  if (created.status === "locked") return { status: "locked", retryAfterSeconds: created.retryAfterSeconds };
  if (created.status !== "created") return { status: created.status };

  let providerMessageId: string;
  try {
    ({ id: providerMessageId } = await sendMfaEnrollmentEmailCodeEmail({
      to: created.email,
      code,
      purpose,
      validMinutes: MFA_ENROLLMENT_EMAIL_CODE_TTL_MINUTES,
      idempotencyKey: `mfa-enrollment-email-code:${challengeId}`,
    }));
  } catch (error) {
    // A code nobody received must not stay usable.
    await getDb().userMfaEnrollmentEmailChallenge.updateMany({ where: { id: challengeId, userId, revokedAt: null }, data: { revokedAt: new Date() } }).catch(() => undefined);
    await writeAuditLog({
      ...audit,
      action: auditAction(purpose, "code_failed"),
      targetType: "User",
      targetId: userId,
      after: auditSnapshot({ challengeId, errorCode: error instanceof TransactionalEmailError ? error.code : "unknown" }),
    }).catch(() => undefined);
    return { status: "failed" };
  }
  // Never the code or its hash: only the row id and the provider's message id.
  await writeAuditLog({
    ...audit,
    action: auditAction(purpose, "code_sent"),
    targetType: "User",
    targetId: userId,
    after: auditSnapshot({ challengeId, expiresAt: expiresAt.toISOString(), providerMessageId }),
  }).catch(() => undefined);
  return { status: "sent", expiresAt };
}

export function sendMfaEnrollmentEmailCode(auth: MfaEnrollmentEmailAuth, now = new Date()) {
  return sendAccountEmailCode(auth, MFA_ENROLLMENT_EMAIL_PURPOSE, now);
}

export type MfaEnrollmentEmailVerifyResult =
  | { status: "verified" }
  /**
   * `attemptsLeft` is for this code; `accountAttemptsLeft` is how many more
   * wrong codes the account can take before a lock (A8-06), and
   * `nextLockSeconds` how long the lock reached first would last (1 h or
   * 24 h; recheck NIT-B).
   */
  | { status: "invalid"; attemptsLeft: number; accountAttemptsLeft: number; nextLockSeconds: number }
  /** No open code for this session and purpose: never sent, expired, superseded, used up or already verified. */
  | { status: "expired" }
  /** The sign-in ended (logout, password change, revert) or the account is no longer active. */
  | { status: "session_stale" }
  | { status: "has_factor" }
  /** A8-06: too many wrong codes on this account; nothing was compared. */
  | { status: "locked"; retryAfterSeconds: number };

type VerifyTx = Pick<Prisma.TransactionClient, "userMfaEnrollmentEmailChallenge" | "$queryRaw" | "$executeRaw">;

type WrongCodeOutcome =
  | { locked: false; accountAttemptsLeft: number; nextLockSeconds: number }
  | { locked: true; retryAfterSeconds: number; failures: number; dailyFailures: number; locks: string[] };

/**
 * A8-06: counts a wrong code against the account (the 15-minute count and,
 * A10-02, the sliding 24-hour count), inside the verification transaction
 * after the `User` row lock, so tries of one account are counted one after
 * another and cannot race past a limit. Reaching a limit sets its lock and
 * closes every open, unexpired code of the account, so no code sent before
 * the lock can be tried after it either. (Expired codes are left to the
 * retention sweep, review NIT-2.)
 */
async function recordWrongAccountEmailCode(tx: VerifyTx, userId: string, now: Date): Promise<WrongCodeOutcome> {
  const failures = (await consumeAccountRateLimit("account_email_code_failures", userId, tx, { sweepStale: false })).count;
  const dailyFailures = await recordAccountEmailCodeFailure(tx, userId);
  const layers = [
    { lock: "account_email_code_lock", left: ACCOUNT_RATE_LIMITS.account_email_code_failures.limit - failures },
    { lock: "account_email_code_daily_lock", left: ACCOUNT_EMAIL_CODE_DAILY_FAILURE_LIMIT - dailyFailures },
  ] as const;
  const lockSeconds = (lock: (typeof layers)[number]["lock"]) => ACCOUNT_LOCKS[lock].durationMs / 1_000;
  const reached = layers.filter(({ left }) => left <= 0);
  if (reached.length === 0) {
    // The layer with the fewest tries left locks first, and the warning names
    // its lock (recheck NIT-B); when both run out on the same try, both locks
    // are set and the longer one is what counts.
    const accountAttemptsLeft = Math.min(...layers.map(({ left }) => left));
    const nextLockSeconds = Math.max(...layers.filter(({ left }) => left === accountAttemptsLeft).map(({ lock }) => lockSeconds(lock)));
    return { locked: false, accountAttemptsLeft, nextLockSeconds };
  }

  for (const { lock } of reached) await lockAccount(lock, userId, tx);
  // A reached count starts again from zero once its lock ends. The 24-hour
  // lock outlasts both windows, so it clears both; the hour lock leaves the
  // 24-hour count running, which is the point of it.
  await clearAccountLimits(["account_email_code_failures"], userId, tx);
  if (reached.some(({ lock }) => lock === "account_email_code_daily_lock")) await clearAccountEmailCodeFailures(tx, userId);
  await tx.userMfaEnrollmentEmailChallenge.updateMany({
    where: { userId, verifiedAt: null, consumedAt: null, revokedAt: null, expiresAt: { gt: now } },
    data: { revokedAt: now },
  });
  return {
    locked: true,
    retryAfterSeconds: Math.max(...reached.map(({ lock }) => lockSeconds(lock))),
    failures,
    dailyFailures,
    locks: reached.map(({ lock }) => lock),
  };
}

/**
 * Checks a typed code against this session's newest open code for
 * `purpose`. Every try counts, the fifth wrong one closes the code, and a
 * correct one marks it verified (consumed later by the protected step).
 * Codes of other sessions, users or purposes are never looked at. While the
 * account is locked (A8-06) no code is looked at at all.
 */
export async function verifyAccountEmailCode(auth: MfaEnrollmentEmailAuth, purpose: AccountEmailCodePurpose, rawCode: unknown, now = new Date()): Promise<MfaEnrollmentEmailVerifyResult> {
  if (auth.user.mfaFactor) return { status: "has_factor" };
  const userId = auth.user.id;
  const sessionId = auth.session.id;
  const code = normalizeMfaEnrollmentEmailCode(rawCode);
  const outcome = await getDb().$transaction(async (tx) => {
    if (!await lockUserForCredentialWrite(tx, userId, sessionId, now)) return { status: "session_stale" as const };
    const user = await tx.user.findUnique({ where: { id: userId }, select: { email: true } });
    if (!user) return { status: "session_stale" as const };
    // Checked before any code is read, so the answer cannot tell a right code from a wrong one.
    const lockedFor = await accountEmailCodeLockedFor(userId, tx);
    if (lockedFor > 0) return { status: "locked" as const, retryAfterSeconds: lockedFor };
    const challenge = await tx.userMfaEnrollmentEmailChallenge.findFirst({
      where: {
        userId,
        sessionId,
        purpose,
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
      mfaEnrollmentEmailCodeHash({ challengeId: challenge.id, userId, sessionId, purpose, email: user.email, code }),
    );
    const attempts = challenge.attemptCount + 1;
    const exhausted = !matches && attempts >= MFA_ENROLLMENT_EMAIL_MAX_ATTEMPTS;
    // The user row lock serializes tries of this account, so the count cannot race.
    await tx.userMfaEnrollmentEmailChallenge.update({
      where: { id: challenge.id },
      data: { attemptCount: attempts, ...(matches ? { verifiedAt: now } : {}), ...(exhausted ? { revokedAt: now } : {}) },
    });
    if (matches) {
      await clearAccountLimits(["account_email_code_failures"], userId, tx);
      await clearAccountEmailCodeFailures(tx, userId);
      return { status: "verified" as const, challengeId: challenge.id };
    }
    // Malformed input (`code === null`) is a wrong code like any other.
    const wrong = await recordWrongAccountEmailCode(tx, userId, now);
    if (wrong.locked) return { status: "locked_now" as const, challengeId: challenge.id, exhausted, ...wrong };
    if (exhausted) return { status: "exhausted" as const, challengeId: challenge.id };
    return { status: "invalid" as const, attemptsLeft: MFA_ENROLLMENT_EMAIL_MAX_ATTEMPTS - attempts, accountAttemptsLeft: wrong.accountAttemptsLeft, nextLockSeconds: wrong.nextLockSeconds };
  }, CREDENTIAL_TRANSACTION_OPTIONS);

  if (outcome.status === "locked_now") {
    const context = auditContext(auth);
    // The lock does not replace the code's own "used up" entry (review NIT-1).
    if (outcome.exhausted) {
      await writeAuditLog({
        ...context, action: auditAction(purpose, "code_exhausted"), targetType: "User", targetId: userId, after: auditSnapshot({ challengeId: outcome.challengeId }),
      }).catch(() => undefined);
    }
    await writeAuditLog({
      ...context,
      action: auditAction(purpose, "locked"),
      targetType: "User",
      targetId: userId,
      after: auditSnapshot({ challengeId: outcome.challengeId, failures: outcome.failures, dailyFailures: outcome.dailyFailures, locks: outcome.locks }),
    }).catch(() => undefined);
    return { status: "locked", retryAfterSeconds: outcome.retryAfterSeconds };
  }
  if (outcome.status === "verified" || outcome.status === "exhausted") {
    await writeAuditLog({
      ...auditContext(auth),
      action: auditAction(purpose, outcome.status === "verified" ? "verified" : "code_exhausted"),
      targetType: "User",
      targetId: userId,
      after: auditSnapshot({ challengeId: outcome.challengeId }),
    }).catch(() => undefined);
    return outcome.status === "verified" ? { status: "verified" } : { status: "expired" };
  }
  return outcome;
}

export function verifyMfaEnrollmentEmailCode(auth: MfaEnrollmentEmailAuth, rawCode: unknown, now = new Date()) {
  return verifyAccountEmailCode(auth, MFA_ENROLLMENT_EMAIL_PURPOSE, rawCode, now);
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
