import { Prisma } from "@prisma/client";
import { normalizeLoginEmail } from "@/lib/account-email-change-token";
import { isTransientTransactionError } from "@/lib/account-email-change";
import { auditSnapshot } from "@/lib/audit";
import { getDb } from "@/lib/db";
import {
  sendAccountLoginEmailChangedBySupportNewNoticeEmail,
  sendAccountLoginEmailChangedBySupportPreviousNoticeEmail,
  TransactionalEmailError,
} from "@/lib/email";
import { maskEmailRecipient } from "@/lib/email-delivery-pii";
import { lockLoginEmails, loginEmailReservedForAnother } from "@/lib/login-email-reservation";
import { unusablePasswordHash } from "@/lib/password";

/*
 * A9-02: support tool "客服變更登入 Email" (/admin/account-holds).
 *
 * For an active account without MFA whose login mailbox no longer receives
 * mail (expired company domain, closed mailbox). After A9-b ② such an owner
 * cannot change the address themselves (the change needs a code sent to the
 * old address) nor reset the password (the reset goes there too). Platform
 * admins only, with a recent MFA step-up, after verifying the owner as
 * docs/launch/account-security-hold-runbook.md says.
 *
 * The admin finds the account by its login email (audited), sees only the
 * masked address, retypes it, types the new address twice, and writes a
 * reason and a ticket / identity-check note that the audit entry keeps. Never
 * for the admin's own account, an account with a platform role, an account
 * that is not active, or an account with an MFA factor (its owner changes the
 * address themselves after the MFA step-up).
 *
 * A phone call can be social engineering, so the change never hands over a
 * working account: the password stops working, every session, unused reset
 * link, pending email change and revert link ends, and the new address counts
 * as unverified. Only whoever holds the NEW mailbox gets in, through 忘記密碼
 * (which verifies it). Both mailboxes get a notice without a link.
 *
 * Nothing here reads or returns a code, a token, a hash or a full address to
 * the page: lookups return an account id, descriptions a masked address.
 */

export const ACCOUNT_LOGIN_EMAIL_SUPPORT_LOOKUP_AUDIT_ACTION = "account_login_email_support_lookup";
export const ACCOUNT_LOGIN_EMAIL_CHANGED_BY_SUPPORT_AUDIT_ACTION = "account_login_email_changed_by_support";
export const ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTICE_FAILED_AUDIT_ACTION = "account_login_email_support_notice_failed";
export const ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MIN_LENGTH = 10;
export const ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MAX_LENGTH = 500;
const TRANSACTION_OPTIONS = { maxWait: 5_000, timeout: 10_000 } as const;

type Tx = Prisma.TransactionClient;
type AuditMeta = { ipAddress?: string | null; userAgent?: string | null };

export type AccountLoginEmailSupportTarget = {
  userId: string;
  maskedEmail: string;
  status: string;
  hasMfaFactor: boolean;
  isPlatformAdmin: boolean;
};

export type AccountLoginEmailSupportStatus =
  | "changed"
  | "not_found"
  | "not_active"
  | "self"
  | "platform_role"
  | "has_mfa"
  | "actor_not_allowed"
  | "confirmation_mismatch"
  | "invalid_reason"
  | "invalid_note"
  | "invalid_email"
  | "email_mismatch"
  | "same_email"
  | "email_taken"
  | "retry";

export type AccountLoginEmailSupportResult = { status: AccountLoginEmailSupportStatus };

function maskedOrPlaceholder(email: string) {
  try {
    return maskEmailRecipient(email);
  } catch {
    return "***";
  }
}

/** Any platform role (not only today's `platform_admin`) keeps an account out of the support tool. */
function hasPlatformRole(platformRole: string) {
  return platformRole !== "none";
}

/**
 * The account id for a login email, or null. The address is normalized like
 * a sign-in. Every lookup is audited with the admin and the account found (or
 * `not_found`), never the address typed.
 */
export async function lookupAccountForLoginEmailChange(input: { email: unknown; actorId: string } & AuditMeta): Promise<string | null> {
  const normalized = normalizeLoginEmail(input.email);
  const user = normalized ? await getDb().user.findUnique({ where: { email: normalized }, select: { id: true } }) : null;
  await getDb().auditLog.create({
    data: {
      actorId: input.actorId,
      actorLabel: "platform_admin",
      action: ACCOUNT_LOGIN_EMAIL_SUPPORT_LOOKUP_AUDIT_ACTION,
      targetType: "User",
      targetId: user?.id ?? null,
      after: auditSnapshot({ result: user ? "found" : "not_found" }),
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
    },
  });
  return user?.id ?? null;
}

/** What the support page shows before the change: masked address and flags only. */
export async function describeAccountForLoginEmailChange(userId: string): Promise<AccountLoginEmailSupportTarget | null> {
  const user = await getDb().user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, status: true, platformRole: true, mfaFactor: { select: { id: true } } },
  });
  if (!user) return null;
  return {
    userId: user.id,
    maskedEmail: maskedOrPlaceholder(user.email),
    status: user.status,
    hasMfaFactor: Boolean(user.mfaFactor),
    isPlatformAdmin: hasPlatformRole(user.platformRole),
  };
}

/** The trimmed reason or ticket note, or null when it is missing, too short or too long. */
export function normalizeLoginEmailSupportNote(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const note = value.trim();
  const length = [...note].length;
  return length >= ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MIN_LENGTH && length <= ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MAX_LENGTH ? note : null;
}

/** The typed confirmation must equal the masked login email the page showed (case and spaces ignored). */
function confirmationMatches(confirmation: string, email: string) {
  try {
    return confirmation.trim().toLowerCase() === maskEmailRecipient(email);
  } catch {
    return false;
  }
}

function isUniqueViolation(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

/** Thrown inside the transaction to roll it back. */
class SupportChangeRollback extends Error {}

type ChangeInput = {
  userId: string;
  actorId: string;
  /** The masked current address as the admin retyped it. */
  confirmation: string;
  newEmail: unknown;
  newEmailRepeat: unknown;
  reason: unknown;
  verificationNote: unknown;
} & AuditMeta;

type Validated = { newEmail: string; reason: string; verificationNote: string };
type Notice = { previousEmail: string; newEmail: string; auditId: string };
type Outcome = { result: AccountLoginEmailSupportResult; notice: Notice | null };

/** Form checks that need no database. */
function validateInput(input: ChangeInput): { status: AccountLoginEmailSupportStatus } | Validated {
  if (input.userId === input.actorId) return { status: "self" };
  const reason = normalizeLoginEmailSupportNote(input.reason);
  if (!reason) return { status: "invalid_reason" };
  const verificationNote = normalizeLoginEmailSupportNote(input.verificationNote);
  if (!verificationNote) return { status: "invalid_note" };
  const newEmail = normalizeLoginEmail(input.newEmail);
  if (!newEmail) return { status: "invalid_email" };
  // Typed twice: a typo would hand the account to whoever holds the mistyped mailbox.
  if (normalizeLoginEmail(input.newEmailRepeat) !== newEmail) return { status: "email_mismatch" };
  return { newEmail, reason, verificationNote };
}

/** The acting account, re-read inside the transaction: an active platform admin with a factor. */
async function actorAllowed(tx: Tx, actorId: string) {
  const actor = await tx.user.findUnique({ where: { id: actorId }, select: { status: true, platformRole: true, mfaFactor: { select: { id: true } } } });
  return Boolean(actor && actor.status === "active" && actor.platformRole === "platform_admin" && actor.mfaFactor);
}

/** Everything about the target that must hold under its row lock, or the refusal. */
async function targetRefusal(tx: Tx, userId: string, confirmation: string, newEmail: string) {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { email: true, status: true, platformRole: true, mfaFactor: { select: { id: true } } },
  });
  if (!user) return { refusal: "not_found" as const };
  if (user.status !== "active") return { refusal: "not_active" as const };
  if (hasPlatformRole(user.platformRole)) return { refusal: "platform_role" as const };
  if (user.mfaFactor) return { refusal: "has_mfa" as const };
  if (!confirmationMatches(confirmation, user.email)) return { refusal: "confirmation_mismatch" as const };
  if (user.email === newEmail) return { refusal: "same_email" as const };
  return { refusal: null, currentEmail: user.email };
}

/**
 * Changes the login email of an active account without MFA, in one
 * transaction under the user's row lock and advisory locks on both addresses
 * (the order every login email writer uses): re-checks the acting admin, the
 * account and the confirmation, refuses an address another account uses or
 * has reserved, then sets the address (unverified), disables the password,
 * moves the founder's `Vendor.email` along like a self-service change, ends
 * every session, unused reset link, pending change and revert link, and
 * audits the reason and note (no address). After the commit both mailboxes
 * get a notice without a link; a failed send is audited and does not undo
 * the change.
 */
export async function changeAccountLoginEmailBySupport(input: ChangeInput): Promise<AccountLoginEmailSupportResult> {
  const validated = validateInput(input);
  if ("status" in validated) return { status: validated.status };
  let outcome: Outcome;
  try {
    outcome = await getDb().$transaction((tx) => changeInTransaction(tx, input, validated), TRANSACTION_OPTIONS);
  } catch (error) {
    if (isUniqueViolation(error)) return { status: "email_taken" };
    if (error instanceof SupportChangeRollback || isTransientTransactionError(error)) return { status: "retry" };
    throw error;
  }
  if (outcome.notice) await sendSupportChangeNotices(outcome.notice, input);
  return outcome.result;
}

async function changeInTransaction(tx: Tx, input: ChangeInput, validated: Validated): Promise<Outcome> {
  const done = (status: AccountLoginEmailSupportStatus): Outcome => ({ result: { status }, notice: null });
  if (!await actorAllowed(tx, input.actorId)) return done("actor_not_allowed");
  const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "User" WHERE "id" = ${input.userId} FOR UPDATE`;
  if (locked.length !== 1) return done("not_found");
  const target = await targetRefusal(tx, input.userId, input.confirmation, validated.newEmail);
  if (target.refusal) return done(target.refusal);
  const currentEmail = target.currentEmail!;
  const { newEmail } = validated;
  await lockLoginEmails(tx, [currentEmail, newEmail]);
  const now = new Date();
  const taken = Boolean(await tx.user.findFirst({ where: { email: newEmail, id: { not: input.userId } }, select: { id: true } }))
    || await loginEmailReservedForAnother(tx, newEmail, input.userId, now);
  if (taken) return done("email_taken");

  // Same rule as a self-service change: the founding account keeps its
  // workspace's address while it is still an active owner of it and no
  // other workspace already uses the new address.
  const founded = await tx.vendor.findFirst({
    where: { email: currentEmail, members: { some: { userId: input.userId, status: "active", role: "owner" } } },
    select: { id: true },
  });
  const syncVendor = Boolean(founded) && !await tx.vendor.findUnique({ where: { email: newEmail }, select: { id: true } });

  // Bound to the id, address and status read under the lock. A unique
  // violation here rolls everything back and reports email_taken.
  const updated = await tx.user.updateMany({
    where: { id: input.userId, email: currentEmail, status: "active" },
    data: { email: newEmail, emailVerifiedAt: null, passwordHash: unusablePasswordHash("support_email_change") },
  });
  if (updated.count !== 1) throw new SupportChangeRollback();
  if (syncVendor) await tx.vendor.update({ where: { id: founded!.id }, data: { email: newEmail } });

  const sessions = await tx.userSession.updateMany({ where: { userId: input.userId, revokedAt: null }, data: { revokedAt: now } });
  const resetLinks = await tx.passwordResetToken.updateMany({ where: { userId: input.userId, usedAt: null }, data: { usedAt: now } });
  const pending = await tx.userEmailChangeRequest.updateMany({ where: { userId: input.userId, consumedAt: null, revokedAt: null }, data: { revokedAt: now } });
  // No older revert link may move the account back to a mailbox its owner no longer holds.
  const revertLinks = await tx.userEmailChangeRequest.updateMany({
    where: { userId: input.userId, revertedAt: null, revertRevokedAt: null },
    data: { revertRevokedAt: now },
  });

  const audit = await tx.auditLog.create({
    data: {
      vendorId: syncVendor ? founded!.id : null,
      actorId: input.actorId,
      actorLabel: "platform_admin",
      action: ACCOUNT_LOGIN_EMAIL_CHANGED_BY_SUPPORT_AUDIT_ACTION,
      targetType: "User",
      targetId: input.userId,
      after: auditSnapshot({
        reason: validated.reason,
        verificationNote: validated.verificationNote,
        sessionsRevoked: sessions.count,
        resetLinksRevoked: resetLinks.count,
        pendingCancelled: pending.count,
        revertLinksRevoked: revertLinks.count,
        founderVendorUpdated: syncVendor,
        loginCredentialDisabled: true,
        loginVerificationCleared: true,
      }),
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
    },
    select: { id: true },
  });
  return { result: { status: "changed" }, notice: { previousEmail: currentEmail, newEmail, auditId: audit.id } };
}

/** After the commit: tell both mailboxes. Never throws; each failure is audited for support. */
async function sendSupportChangeNotices(notice: Notice, input: { userId: string; actorId: string } & AuditMeta) {
  const attempts: Array<{ recipient: "previous" | "new"; send: () => Promise<unknown> }> = [
    {
      recipient: "previous",
      send: () => sendAccountLoginEmailChangedBySupportPreviousNoticeEmail({
        to: notice.previousEmail,
        maskedNewEmail: maskEmailRecipient(notice.newEmail),
        idempotencyKey: `account-login-email-support-previous:${notice.auditId}`,
      }),
    },
    {
      recipient: "new",
      send: () => sendAccountLoginEmailChangedBySupportNewNoticeEmail({
        to: notice.newEmail,
        idempotencyKey: `account-login-email-support-new:${notice.auditId}`,
      }),
    },
  ];
  for (const attempt of attempts) {
    try {
      await attempt.send();
    } catch (error) {
      await getDb().auditLog.create({
        data: {
          actorId: input.actorId,
          actorLabel: "platform_admin",
          action: ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTICE_FAILED_AUDIT_ACTION,
          targetType: "User",
          targetId: input.userId,
          // `notice` names which mailbox, never its address.
          after: auditSnapshot({ changeAuditId: notice.auditId, notice: attempt.recipient, errorCode: error instanceof TransactionalEmailError ? error.code : "unknown" }),
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
        },
      }).catch(() => undefined);
    }
  }
}
