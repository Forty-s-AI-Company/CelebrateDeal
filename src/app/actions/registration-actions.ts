"use server";

import { randomUUID } from "node:crypto";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { LEGACY_VENDOR_COOKIE, createUserSession } from "@/lib/auth";
import { writeSessionCookie } from "@/lib/session-cookie";
import { getCanonicalAppUrl } from "@/lib/app-url";
import { getDb } from "@/lib/db";
import { assertPreSessionFormSecurity } from "@/lib/pre-session-form-security";
import { hashPasswordAsync } from "@/lib/password";
import { PASSWORD_INPUT_LIMIT, validateNewPassword } from "@/lib/password-policy";
import { merchantRegistrationPolicyVersions } from "@/lib/public-policy-content";
import { checkRateLimit } from "@/lib/rate-limit";
import { copyTrustedClientIpHeaders, getTrustedClientIp } from "@/lib/request-client-ip";
import { merchantRegistrationInviteMatchesEmail, verifyMerchantRegistrationInvite } from "@/lib/merchant-registration-invite";
import { isMerchantRegistrationInviteRevoked } from "@/lib/merchant-registration-invite-records";
import { registrationMode } from "@/lib/registration-mode";
import { assertLoginEmailAvailableForNewAccount, LoginEmailReservedError } from "@/lib/login-email-reservation";
import { scheduleMerchantEmailVerification } from "@/lib/merchant-email-verification";
import { TURNSTILE_ACTIONS, TURNSTILE_RESPONSE_FIELD, turnstileErrorCode, verifyTurnstileToken } from "@/lib/turnstile";
import { isFirstSuccessTurnstileExempt } from "@/lib/staging-first-success";

const RegistrationInput = z.object({
  name: z.string().trim().min(2).max(120),
  workspaceName: z.string().trim().min(2).max(120),
  email: z.string().trim().toLowerCase().email().max(320),
  // Match the existing login action, which trims submitted passwords. Length
  // and commonness are the password policy's job; this only bounds the input.
  password: z.string().max(PASSWORD_INPUT_LIMIT).transform((value) => value.trim()),
});

/**
 * Create the original self-service workspace flow using current security boundaries.
 *
 * In `invite` mode (the closed-beta default) the form must carry a valid
 * platform invitation for the submitted email; the token is re-verified here
 * and never trusted from the page. Without one nothing is written.
 */
/**
 * The submitted invitation, re-verified on the server. In invite mode a
 * missing, invalid or revoked token ends the request before anything else.
 */
async function resolveRegistrationInvite(formData: FormData) {
  const inviteOnly = registrationMode() === "invite";
  const inviteToken = formData.get("invite");
  const verified = verifyMerchantRegistrationInvite(inviteToken);
  if (inviteOnly && !verified) redirect("/register?error=invite_required");
  // A platform admin may have revoked a still-valid token (one indexed audit lookup).
  const invite = verified && !await isMerchantRegistrationInviteRevoked(verified.jti) ? verified : null;
  if (inviteOnly && !invite) redirect("/register?error=invite_revoked");
  // Errors keep a usable invitation in the URL so the invited person can retry.
  const retryQuery = invite && typeof inviteToken === "string" ? `&invite=${encodeURIComponent(inviteToken)}` : "";
  return { inviteOnly, invite, retryQuery };
}

class InviteRevokedError extends Error {}

/** Re-checked inside the provisioning transaction, right before any insert. */
async function assertInviteNotRevoked(invite: { jti: string } | null, tx: Parameters<typeof isMerchantRegistrationInviteRevoked>[1]) {
  if (!invite || await isMerchantRegistrationInviteRevoked(invite.jti, tx)) throw new InviteRevokedError();
}

function transactionFailurePath(error: unknown, failure: (error: string) => string) {
  if (error instanceof InviteRevokedError) return "/register?error=invite_revoked";
  // An address reserved for its previous owner's email revert reads like one in use.
  const duplicate = error instanceof LoginEmailReservedError || (typeof error === "object" && error !== null && "code" in error && error.code === "P2002");
  return failure(duplicate ? "exists" : "temporarily_unavailable");
}

/**
 * Where a registration form left open past its CSRF token goes. A correctly
 * signed invitation stays in the URL so the invited person gets the form back
 * (a pure signature check; the page and the next submission re-check
 * revocation). Nothing the visitor typed is carried over.
 */
function registrationStaleFormPath(formData: FormData) {
  const inviteToken = formData.get("invite");
  const invite = verifyMerchantRegistrationInvite(inviteToken) && typeof inviteToken === "string" ? `&invite=${encodeURIComponent(inviteToken)}` : "";
  return `/register?error=form_expired${invite}`;
}

export async function registerAction(formData: FormData) {
  await assertPreSessionFormSecurity(formData, registrationStaleFormPath(formData));
  const { inviteOnly, invite, retryQuery } = await resolveRegistrationInvite(formData);
  const failure = (error: string) => `/register?error=${error}${retryQuery}`;
  // F-114: the merchant must accept the terms and privacy policy. The stored
  // versions are the server's current ones; the form echoes the version it
  // displayed so a stale page cannot record consent to a newer text.
  const policyVersions = merchantRegistrationPolicyVersions();
  if (formData.get("acceptPolicies") !== "on") redirect(failure("consent_required"));
  if (formData.get("policyVersion") !== policyVersions.consentVersion) redirect(failure("policy_updated"));
  const parsed = RegistrationInput.safeParse({ name: formData.get("name"), workspaceName: formData.get("workspaceName"), email: formData.get("email"), password: formData.get("password") });
  if (!parsed.success) redirect(failure("invalid"));
  const input = parsed.data;
  // The page shows the invited address read-only; any other address is a tampered form.
  const inviteMatches = invite ? merchantRegistrationInviteMatchesEmail(invite, input.email) : false;
  if (inviteOnly && !inviteMatches) redirect(failure("invite_mismatch"));
  // Recorded whenever a valid, unrevoked invitation for this email was used, whatever the mode.
  const usedInvite = invite && inviteMatches ? invite : null;
  const passwordPolicy = validateNewPassword(input.password, { email: input.email });
  // Length failures keep the existing "invalid" copy, which states the minimum.
  if (!passwordPolicy.ok) redirect(failure(passwordPolicy.reason === "short" || passwordPolicy.reason === "long" ? "invalid" : passwordPolicy.reason));
  const incoming = await headers();
  const forwarded = copyTrustedClientIpHeaders(incoming);
  const limited = await checkRateLimit(new Request(getCanonicalAppUrl(), { headers: forwarded }), "registration-source", 4, 15 * 60 * 1000);
  if (limited) redirect(failure(limited.status === 429 ? "rate_limited" : "temporarily_unavailable"));
  // Bot protection (disabled only while no Turnstile key is configured). Any
  // siteverify failure, including a network error, refuses before any write.
  // The staging first-success runner cannot (and must not) solve a challenge: a
  // valid signed invite to its Resend test mailbox skips it on the bound staging
  // runtime only (staging-first-success.ts). Everywhere else this is false.
  const turnstileExempt = Boolean(usedInvite && isFirstSuccessTurnstileExempt(usedInvite.email));
  const turnstile = turnstileExempt ? { ok: true as const } : await verifyTurnstileToken({
    token: formData.get(TURNSTILE_RESPONSE_FIELD),
    action: TURNSTILE_ACTIONS.register,
    remoteIp: getTrustedClientIp(incoming),
  });
  if (!turnstile.ok) redirect(failure(turnstileErrorCode(turnstile)));
  const passwordHash = await hashPasswordAsync(input.password);
  const slugBase = input.workspaceName.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 80) || "workspace";
  let created: { userId: string; vendorId: string };
  try {
    // Ownership, onboarding state and audit become visible together or roll back together.
    created = await getDb().$transaction(async (tx) => {
      // Narrows (does not close) the window between the first check and a revocation.
      // A Turnstile exemption rests on the invite, so it is re-checked in open mode too.
      if (inviteOnly || turnstileExempt) await assertInviteNotRevoked(usedInvite, tx);
      await assertLoginEmailAvailableForNewAccount(tx, input.email);
      const user = await tx.user.create({ data: { name: input.name, email: input.email, passwordHash } });
      // The password hash lives only on the User (SEC-08); Vendor.passwordHash is retired.
      const vendor = await tx.vendor.create({ data: { name: input.workspaceName, slug: `${slugBase}-${randomUUID()}`, email: input.email } });
      await tx.vendorMember.create({ data: { vendorId: vendor.id, userId: user.id, role: "owner", status: "active" } });
      await tx.userOnboardingPreference.create({ data: { userId: user.id, vendorId: vendor.id, questionnaireStep: 0, taskPanelCollapsed: false } });
      await tx.userPolicyConsent.create({ data: { userId: user.id, vendorId: vendor.id, context: "merchant_registration", termsVersion: policyVersions.termsVersion, privacyVersion: policyVersions.privacyVersion } });
      await tx.auditLog.create({ data: { vendorId: vendor.id, actorId: user.id, actorLabel: "owner", action: "registration_completed", targetType: "User", targetId: user.id,
        after: { policyConsent: { termsVersion: policyVersions.termsVersion, privacyVersion: policyVersions.privacyVersion }, ...(usedInvite ? { registrationInvite: { jti: usedInvite.jti } } : {}), ...(turnstileExempt ? { turnstile: "first_success_exempt" } : {}) } } });
      return { userId: user.id, vendorId: vendor.id };
    });
  } catch (error) {
    redirect(transactionFailurePath(error, failure));
  }
  // After the response: the link goes to the address just registered. An
  // invite only shows that someone held the link, so this is always sent.
  scheduleMerchantEmailVerification(created);
  try {
    const session = await createUserSession({ ...created, ipAddress: getTrustedClientIp(incoming), userAgent: incoming.get("user-agent") });
    const store = await cookies();
    writeSessionCookie(store, session.token, session.expiresAt);
    store.delete(LEGACY_VENDOR_COOKIE);
  } catch {
    // Provisioning has committed: offer login recovery instead of asking for another signup.
    redirect("/login?registered=1");
  }
  redirect("/welcome");
}
