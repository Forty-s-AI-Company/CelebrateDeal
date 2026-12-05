import { safeMfaReturnPath, withMfaReturnPath } from "@/lib/mfa-return-path";
import { accountSecurityPath } from "@/lib/vendor-roles";
import { cookies } from "next/headers";
import { requireAuth, markCurrentSessionMfaVerified } from "@/lib/auth";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { CREDENTIAL_TRANSACTION_OPTIONS, lockUserForCredentialWrite } from "@/lib/credential-write-lock";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import {
  encryptMfaSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCodeAsync,
  MFA_RECOVERY_COOKIE,
  MFA_SETUP_COOKIE,
  parsePendingMfaSetup,
  serializePendingMfaSetup,
  serializeRecoveryCodes,
  verifyTotpCode,
} from "@/lib/mfa";
import {
  consumeVerifiedMfaEnrollmentEmail,
  hasVerifiedMfaEnrollmentEmail,
  sendMfaEnabledNotice,
  sendMfaEnrollmentEmailCode,
  verifyMfaEnrollmentEmailCode,
} from "@/lib/mfa-enrollment-email";

function longLivedCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 15,
  };
}

export type MfaEnrollmentStartResult =
  | { destination: string; updated: "mfa_started" | "mfa_exists" }
  /** A9-b ② (SEC-01): no factor yet and this session has not verified the login mailbox. */
  | { destination: string; error: "mfa_email_required" };

/**
 * Starts MFA enrollment without choosing the caller's navigation transport.
 * Server Actions and native POST routes share the same CSRF, session and
 * cookie state transition so a browser retry cannot change the security rules.
 */
export async function startMfaEnrollment(formData: FormData): Promise<MfaEnrollmentStartResult> {
  await assertServerActionSecurity(formData);
  const auth = await requireAuth();
  const destination = accountSecurityPath(auth);
  if (auth.user.mfaFactor) return { destination, updated: "mfa_exists" };
  // SEC-01: no QR code (and no secret) before the e-mailed code was typed in this session.
  if (!await hasVerifiedMfaEnrollmentEmail({ userId: auth.user.id, sessionId: auth.session.id })) {
    return { destination, error: "mfa_email_required" };
  }

  const cookieStore = await cookies();
  const secret = generateTotpSecret();
  cookieStore.set(MFA_SETUP_COOKIE, serializePendingMfaSetup(secret, auth.user.id), longLivedCookieOptions());
  cookieStore.delete(MFA_RECOVERY_COOKIE);
  return { destination, updated: "mfa_started" };
}

/** Where the setup page goes after an e-mail code step, and the fixed query it shows. */
export type MfaEnrollmentEmailStepResult = { destination: string; query: string };

/**
 * A9-b ② (SEC-01): e-mails a one-time code to the signed-in account's login
 * address (never an address from the form). Native POST route only, like
 * the other enrolment steps.
 */
export async function requestMfaEnrollmentEmailCode(formData: FormData): Promise<MfaEnrollmentEmailStepResult> {
  await assertServerActionSecurity(formData);
  const auth = await requireAuth();
  const destination = accountSecurityPath(auth);
  const result = await sendMfaEnrollmentEmailCode(auth);
  const query = {
    sent: "updated=mfa_email_sent",
    has_factor: "updated=mfa_exists",
    session_stale: "error=session_stale",
    rate_limited: "error=mfa_email_rate_limited",
    failed: "error=mfa_email_failed",
  }[result.status];
  return { destination, query };
}

/** A9-b ② (SEC-01): checks the typed e-mail code for this session. */
export async function confirmMfaEnrollmentEmailCode(formData: FormData): Promise<MfaEnrollmentEmailStepResult> {
  await assertServerActionSecurity(formData);
  const auth = await requireAuth();
  const destination = accountSecurityPath(auth);
  const result = await verifyMfaEnrollmentEmailCode(auth, formData.get("emailCode"));
  const query = {
    verified: "updated=mfa_email_verified",
    has_factor: "updated=mfa_exists",
    invalid: "error=mfa_email_code",
    expired: "error=mfa_email_expired",
  }[result.status];
  return { destination, query };
}

export type MfaEnrollmentResult =
  | { ok: true; destination: string }
  | { ok: false; destination: string; error: "mfa_code" | "session_stale" | "mfa_email_required" };

/**
 * Verifies and commits MFA enrollment without deciding how the caller
 * transports the final navigation. Server Actions and the native POST route
 * share this transaction so security and persistence rules stay identical.
 */
export async function completeMfaEnrollment(formData: FormData): Promise<MfaEnrollmentResult> {
  await assertServerActionSecurity(formData);
  const auth = await requireAuth();
  const destination = accountSecurityPath(auth);
  const code = typeof formData.get("code") === "string" ? String(formData.get("code")).trim() : "";
  const cookieStore = await cookies();
  const pending = parsePendingMfaSetup(cookieStore.get(MFA_SETUP_COOKIE)?.value);
  if (!pending || pending.userId !== auth.user.id || !verifyTotpCode(pending.secret, code)) {
    return { ok: false, destination, error: "mfa_code" };
  }

  const recoveryCodes = generateRecoveryCodes();
  const recoveryCodeHashes = await Promise.all(recoveryCodes.map(hashRecoveryCodeAsync));
  const secretEncrypted = encryptMfaSecret(pending.secret);
  const enrolled = await getDb().$transaction(async (tx) => {
    // Same lock as the login email change revert, which removes factors and
    // ends every session: a revert that ran first leaves this session revoked,
    // so the factor is never written after it.
    if (!await lockUserForCredentialWrite(tx, auth.user.id, auth.session.id)) return { status: "session_stale" as const };
    // A9-b ② (SEC-01): a first factor needs this session's verified e-mail
    // code, consumed here so it enrols exactly one factor. Accounts that
    // already had a factor keep their previous behaviour.
    if (!auth.user.mfaFactor && !await consumeVerifiedMfaEnrollmentEmail(tx, { userId: auth.user.id, sessionId: auth.session.id })) {
      return { status: "mfa_email_required" as const };
    }
    const factor = await tx.userMfaFactor.upsert({
      where: { userId: auth.user.id },
      create: { userId: auth.user.id, factorType: "totp", label: "CelebrateDeal Authenticator", secretEncrypted },
      update: { factorType: "totp", label: "CelebrateDeal Authenticator", secretEncrypted, enabledAt: new Date(), lastUsedAt: new Date() },
      select: { id: true, enabledAt: true },
    });
    await tx.userRecoveryCode.deleteMany({ where: { userId: auth.user.id } });
    await tx.userRecoveryCode.createMany({ data: recoveryCodes.map((codeValue, index) => ({ userId: auth.user.id, codeHash: recoveryCodeHashes[index]! })) });
    return { status: "enrolled" as const, factor };
  }, CREDENTIAL_TRANSACTION_OPTIONS);
  // The session ended (e.g. a login email change revert) or the account is no longer active.
  if (enrolled.status === "session_stale") return { ok: false, destination, error: "session_stale" };
  if (enrolled.status === "mfa_email_required") return { ok: false, destination, error: "mfa_email_required" };
  await markCurrentSessionMfaVerified();
  cookieStore.delete(MFA_SETUP_COOKIE);
  cookieStore.set(MFA_RECOVERY_COOKIE, serializeRecoveryCodes(recoveryCodes), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 10,
  });
  await writeAuditLog({
    // A9-b: a member held for enrolment has no vendor context; the held membership keeps the entry in that vendor's log.
    vendorId: auth.vendor?.id ?? auth.mfaEnrollmentPending?.vendorId ?? null,
    actorId: auth.user.id,
    actorLabel: auth.member?.role ?? auth.mfaEnrollmentPending?.role ?? auth.user.platformRole,
    action: "mfa_enabled",
    targetType: "UserMfaFactor",
    targetId: auth.user.id,
    after: auditSnapshot({ factorType: "totp" }),
  });
  // SEC-01: the login mailbox learns about every new factor (no code, secret or link in the mail).
  await sendMfaEnabledNotice(auth, enrolled.factor);
  return { ok: true, destination };
}

/**
 * Clears the one-time plaintext recovery-code cookie without coupling the
 * security transition to React hydration or a specific navigation transport.
 */
export async function dismissMfaRecoveryCodes(formData: FormData) {
  await assertServerActionSecurity(formData);
  const auth = await requireAuth();
  const cookieStore = await cookies();
  cookieStore.delete(MFA_RECOVERY_COOKIE);
  const next = safeMfaReturnPath(formData.get("next"));
  // Keep return navigation behind the verification page, including recovery acknowledgement.
  if (next) return { destination: withMfaReturnPath("/mfa/verify", next) };
  return { destination: auth.isPlatformAdmin ? "/mfa/verify" : accountSecurityPath(auth) };
}
