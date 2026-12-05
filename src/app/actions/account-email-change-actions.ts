"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { checkAccountRateLimit } from "@/lib/account-rate-limit";
import { accountEmailChangeLockedUntil, scheduleAccountEmailChangeRequest } from "@/lib/account-email-change";
import { normalizeLoginEmail } from "@/lib/account-email-change-token";
import { getCanonicalAppUrl } from "@/lib/app-url";
import { writeAuditLog } from "@/lib/audit";
import { requireAuth } from "@/lib/auth";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { EMAIL_CHANGE_EMAIL_PURPOSE, hasVerifiedAccountEmailCode } from "@/lib/mfa-enrollment-email";
import { verifyPasswordAsync } from "@/lib/password";
import { PASSWORD_INPUT_LIMIT } from "@/lib/password-policy";
import { checkRateLimit } from "@/lib/rate-limit";
import { copyTrustedClientIpHeaders } from "@/lib/request-client-ip";
import { recentMfaRedirectPath, recentMfaStatus, requireRecentMfa } from "@/lib/recent-mfa";

const SECURITY_PATH = "/settings/security";
const SOURCE_LIMIT = 10;
const SOURCE_WINDOW_MS = 15 * 60 * 1000;

function failure(code: string): never {
  redirect(`${SECURITY_PATH}?error=${code}`);
}

/**
 * Starts a login email change for the signed-in user (變更登入 Email).
 *
 * Nothing in the form names a user: the account, its current address and
 * password hash come from the session. Order: CSRF, session, recent MFA
 * (`requireRecentMfa`, which also sends an account without a factor to
 * enrolment) for any platform role, recent MFA for any account with a factor
 * (accounts with neither are not forced to enrol), for an account without a
 * factor a verified code e-mailed to its current address in this session
 * (A9-b ② review M-1; consumed under the row lock in
 * `processAccountEmailChangeRequest`), IP limit, per-account
 * limit (counted before the password check, so a stolen session cannot guess
 * the password through this form), the seven-day lock after a used revert
 * link, input, current password.
 *
 * Every accepted request answers with the same "已寄出驗證信" message. Whether
 * the address is free, the per-recipient limit and both mails are decided
 * after the response (`scheduleAccountEmailChangeRequest`), so neither the
 * message nor its timing says whether another account uses the address.
 */
export async function requestAccountEmailChangeAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const auth = await requireAuth({ nextPath: SECURITY_PATH });
  if (auth.user.platformRole !== "none") {
    requireRecentMfa(auth, { nextPath: SECURITY_PATH });
  } else if (auth.user.mfaFactor) {
    const status = recentMfaStatus(auth);
    if (status !== "verified") redirect(recentMfaRedirectPath(status, SECURITY_PATH));
  }
  // A9-b ② (M-1): the password alone must not move an account without a factor to another mailbox.
  const emailCodeRequired = !auth.user.mfaFactor;
  if (emailCodeRequired && !await hasVerifiedAccountEmailCode({ userId: auth.user.id, sessionId: auth.session.id, purpose: EMAIL_CHANGE_EMAIL_PURPOSE })) {
    failure("email_change_otp_required");
  }

  const incoming = await headers();
  const forwarded = copyTrustedClientIpHeaders(incoming);
  const sourceLimited = await checkRateLimit(new Request(getCanonicalAppUrl(), { headers: forwarded }), "account-email-change-source", SOURCE_LIMIT, SOURCE_WINDOW_MS);
  if (sourceLimited) failure(sourceLimited.status === 429 ? "email_change_rate_limited" : "email_change_unavailable");
  const accountLimited = await checkAccountRateLimit("account_email_change_request", auth.user.id);
  if (accountLimited) failure(accountLimited.status === 429 ? "email_change_rate_limited" : "email_change_unavailable");
  // The account's own state (a revert link was used): reveals nothing about other accounts.
  let lockedUntil: Date | null;
  try {
    lockedUntil = await accountEmailChangeLockedUntil(getDb(), auth.user.id);
  } catch {
    failure("email_change_unavailable");
  }
  if (lockedUntil) failure("email_change_locked");

  const newEmail = normalizeLoginEmail(formData.get("newEmail"));
  if (!newEmail) failure("email_change_invalid");
  if (newEmail === auth.user.email) failure("email_change_same");

  const rawPassword = formData.get("currentPassword");
  // Trimmed like every other password form (login trims submitted passwords).
  const currentPassword = typeof rawPassword === "string" && rawPassword.length <= PASSWORD_INPUT_LIMIT ? rawPassword.trim() : "";
  const actorLabel = auth.member?.role ?? auth.user.platformRole;
  if (!currentPassword || !await verifyPasswordAsync(currentPassword, auth.user.passwordHash)) {
    await writeAuditLog({
      vendorId: auth.vendor?.id ?? null,
      actorId: auth.user.id,
      actorLabel,
      action: "account_email_change_password_failed",
      targetType: "User",
      targetId: auth.user.id,
    }).catch(() => undefined);
    failure("email_change_password");
  }

  scheduleAccountEmailChangeRequest({
    userId: auth.user.id,
    sessionId: auth.session.id,
    currentEmail: auth.user.email,
    newEmail,
    vendorId: auth.vendor?.id ?? null,
    actorLabel,
    emailCodeRequired,
  });
  redirect(`${SECURITY_PATH}?updated=email_change_sent`);
}
