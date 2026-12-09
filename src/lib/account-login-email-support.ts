import { Prisma } from "@prisma/client";
import { normalizeLoginEmail } from "@/lib/account-email-change-token";
import { accountEmailChangeLockedUntil, isTransientTransactionError } from "@/lib/account-email-change";
import {
  ACCOUNT_MFA_ADMIN_RESET_AUDIT_ACTION,
  ACCOUNT_MFA_REMOVED_AUDIT_ACTION,
  ACCOUNT_SECURITY_HOLD_RELEASED_AUDIT_ACTION,
} from "@/lib/account-security-hold";
import { auditSnapshot } from "@/lib/audit";
import { getDb } from "@/lib/db";
import {
  sendAccountLoginEmailChangedBySupportNewNoticeEmail,
  sendAccountLoginEmailChangedBySupportPreviousNoticeEmail,
  sendAccountLoginEmailSupportChangeRequestedNoticeEmail,
  TransactionalEmailError,
} from "@/lib/email";
import { maskEmailRecipient } from "@/lib/email-delivery-pii";
import { revokeUserLineAccess } from "@/lib/line-user-access";
import { lockLoginEmails, loginEmailReservedForAnother } from "@/lib/login-email-reservation";
import { unusablePasswordHash } from "@/lib/password";

/*
 * A9-02: support tool "客服變更登入 Email" (/admin/account-holds).
 *
 * For an active account without MFA whose login mailbox no longer receives
 * mail (expired company domain, closed mailbox). After A9-b ② such an owner
 * cannot change the address themselves (the change needs a code sent to the
 * old address) nor reset the password (the reset goes there too). Handing an
 * account to a new mailbox is a takeover if the caller is not the owner, so
 * (review MAJOR-1) it takes two platform admins, each with a recent MFA
 * step-up, after the owner is verified as
 * docs/launch/account-security-hold-runbook.md says:
 *
 * 1. `requestSupportLoginEmailChange`: one admin finds the account (audited
 *    lookup), retypes its masked address, types the new address twice and
 *    writes a reason and a ticket / identity-check note. Stored as a
 *    `SupportLoginEmailChangeRequest` for 24 hours; a notice without a link
 *    goes to the CURRENT address (an owner who still reads it can object).
 * 2. `approveSupportLoginEmailChange`: a DIFFERENT platform admin retypes the
 *    masked new address, no earlier than 30 minutes after the request (the
 *    notice must leave its owner time to object; A9-02 recheck NIT-5, also a
 *    CHECK in the database); every condition is checked again under the
 *    user's row lock and the advisory locks on both addresses, then the
 *    change is applied. `cancelSupportLoginEmailChange`: any platform admin
 *    closes it.
 *
 * Never for an admin's own account, an account with a platform role, an
 * account that is not active or has an MFA factor (its owner changes the
 * address after the MFA step-up), nor for an account in dispute: its MFA
 * factor was removed within 7 days (`User.mfaRemovedAt`, stamped by a
 * database trigger on every factor deletion, manual SQL included; or an
 * audit entry of the removal tool, a hold release or an operator's manual
 * reset recorded as `mfa_admin_reset`, for removals before that column), it still has
 * a usable revert / cancel link, or it is in the 7-day change lock after a
 * revert. Those wait, so a caller cannot chain "remove my MFA" with "move my
 * mailbox", nor take a revert window away from the owner.
 *
 * Applying the change never hands over a working account: the password
 * stops working, every session, unused reset link, pending change, revert
 * link and LINE Login identity ends, and the new address counts as
 * unverified. Only whoever holds the NEW mailbox gets in, through 忘記密碼
 * (which verifies it). Both mailboxes get a notice without a link.
 *
 * Nothing here returns a code, a token, a hash or a full address to the page:
 * lookups return an account id, descriptions masked addresses.
 */

export const ACCOUNT_LOGIN_EMAIL_SUPPORT_LOOKUP_AUDIT_ACTION = "account_login_email_support_lookup";
export const ACCOUNT_LOGIN_EMAIL_SUPPORT_REQUESTED_AUDIT_ACTION = "account_login_email_support_change_requested";
export const ACCOUNT_LOGIN_EMAIL_SUPPORT_CANCELLED_AUDIT_ACTION = "account_login_email_support_change_cancelled";
export const ACCOUNT_LOGIN_EMAIL_CHANGED_BY_SUPPORT_AUDIT_ACTION = "account_login_email_changed_by_support";
export const ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTICE_FAILED_AUDIT_ACTION = "account_login_email_support_notice_failed";
export const ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MIN_LENGTH = 10;
export const ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MAX_LENGTH = 500;
export const ACCOUNT_LOGIN_EMAIL_SUPPORT_REQUEST_TTL_HOURS = 24;
/**
 * The shortest time between a request and its approval, so the owner who
 * still reads the current mailbox can object to the notice. The CHECK
 * "SupportLoginEmailChangeRequest_approval_window_check" (migration
 * 20261211100000) repeats this value.
 */
export const ACCOUNT_LOGIN_EMAIL_SUPPORT_MIN_WAIT_MINUTES = 30;
/** How long after support removed an account's MFA this tool refuses it. */
export const ACCOUNT_LOGIN_EMAIL_SUPPORT_MFA_REMOVAL_COOLDOWN_DAYS = 7;
const REQUEST_TTL_MS = ACCOUNT_LOGIN_EMAIL_SUPPORT_REQUEST_TTL_HOURS * 60 * 60 * 1_000;
const MINUTE_MS = 60 * 1_000;
const MIN_WAIT_MS = ACCOUNT_LOGIN_EMAIL_SUPPORT_MIN_WAIT_MINUTES * MINUTE_MS;
const MFA_REMOVAL_COOLDOWN_MS = ACCOUNT_LOGIN_EMAIL_SUPPORT_MFA_REMOVAL_COOLDOWN_DAYS * 24 * 60 * 60 * 1_000;
const PENDING_LIST_LIMIT = 50;
const TRANSACTION_OPTIONS = { maxWait: 5_000, timeout: 10_000 } as const;

type Tx = Prisma.TransactionClient;
type AuditMeta = { ipAddress?: string | null; userAgent?: string | null };
type DisputeReader = Pick<Prisma.TransactionClient, "auditLog" | "user" | "userEmailChangeRequest">;

/** Why an account is in dispute and must wait. */
export type AccountLoginEmailSupportDispute = "recent_mfa_removal" | "revert_window_open" | "change_locked";

export type AccountLoginEmailSupportTarget = {
  userId: string;
  maskedEmail: string;
  status: string;
  hasMfaFactor: boolean;
  isPlatformAdmin: boolean;
  dispute: AccountLoginEmailSupportDispute | null;
  hasOpenRequest: boolean;
};

export type PendingSupportLoginEmailChange = {
  id: string;
  userId: string;
  maskedCurrentEmail: string;
  maskedNewEmail: string;
  /** The account's address moved since the request: approval will refuse it. */
  accountChanged: boolean;
  requestedById: string;
  /** Free text with every address-like word masked (review NIT-4). */
  reason: string;
  verificationNote: string;
  createdAt: Date;
  expiresAt: Date;
  /** `createdAt` plus the minimum wait: no approval before it. */
  earliestApprovalAt: Date;
  /** Whole minutes (rounded up) until `earliestApprovalAt`; 0 when it may be approved now. */
  waitMinutes: number;
  /**
   * Whether the request notice reached the provider: `sent`, `failed`, or
   * `unknown` (no record: the process ended before sending, or the request
   * predates A10-01). The 30-minute wait only helps when the owner was told.
   */
  noticeStatus: SupportLoginEmailNoticeStatus;
};

export type SupportLoginEmailNoticeStatus = "sent" | "failed" | "unknown";

type TargetRefusal = "not_found" | "not_active" | "platform_role" | "has_mfa";
type InputRefusal = "self" | "invalid_reason" | "invalid_note" | "invalid_email" | "email_mismatch";

export type SupportLoginEmailRequestStatus =
  | "requested"
  | TargetRefusal
  | InputRefusal
  | AccountLoginEmailSupportDispute
  | "actor_not_allowed"
  | "confirmation_mismatch"
  | "same_email"
  | "email_taken"
  | "pending_exists"
  | "retry";

export type SupportLoginEmailApproveStatus =
  | "changed"
  | TargetRefusal
  | AccountLoginEmailSupportDispute
  | "not_pending"
  | "own_request"
  | "too_early"
  | "actor_not_allowed"
  | "requester_not_allowed"
  | "confirmation_mismatch"
  | "account_changed"
  | "email_taken"
  | "vendor_email_taken"
  | "retry";

export type SupportLoginEmailCancelStatus = "cancelled" | "not_pending" | "actor_not_allowed" | "retry";

export type SupportLoginEmailApproveResult = {
  status: SupportLoginEmailApproveStatus;
  /** The founder's workspace kept its old address (another workspace uses the new one): support follows up. */
  vendorNotSynced?: boolean;
  /** With `too_early`: whole minutes (rounded up, at least 1) until the request may be approved. */
  waitMinutes?: number;
};

/** The earliest moment a request stored at `createdAt` may be approved. */
export function supportLoginEmailEarliestApprovalAt(createdAt: Date) {
  return new Date(createdAt.getTime() + MIN_WAIT_MS);
}

/** Whole minutes (rounded up) from `now` until the request may be approved; 0 when it may be now. */
export function supportLoginEmailWaitMinutes(createdAt: Date, now: Date) {
  const remaining = supportLoginEmailEarliestApprovalAt(createdAt).getTime() - now.getTime();
  return remaining > 0 ? Math.ceil(remaining / MINUTE_MS) : 0;
}

/**
 * Masks every address-like word in a reason or note before the pending list
 * shows it to other platform admins (the form asks for no full address, but
 * nothing stops one being typed). The text is NFKC-normalized first, so the
 * shown text may differ in width from what was typed. The stored text and the
 * audit entry keep what was typed.
 */
export function maskEmailsInSupportNote(text: string) {
  // NFKC first: a full-width "＠" (Chinese input methods) or "﹫" becomes "@", full-width letters ASCII (review MINOR-3).
  return text.normalize("NFKC").replace(/[^\s@<>()[\]{}"'`,;:，。、：；（）「」]+@[^\s@<>()[\]{}"'`,;:，。、：；（）「」]+/gu, (match) => {
    const trimmed = match.replace(/[.!?。！？]+$/u, "");
    return `${maskedOrPlaceholder(trimmed)}${match.slice(trimmed.length)}`;
  });
}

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

/**
 * Whether the account is in dispute (see the module comment). Read under the
 * user's row lock by the request and the approval; the page reads it without
 * a lock for display only.
 */
export async function loginEmailSupportDispute(db: DisputeReader, userId: string, now = new Date()): Promise<AccountLoginEmailSupportDispute | null> {
  const since = new Date(now.getTime() - MFA_REMOVAL_COOLDOWN_MS);
  // Stamped by the database on every factor deletion, a hand-made one included.
  const stamped = await db.user.findUnique({ where: { id: userId }, select: { mfaRemovedAt: true } });
  if (stamped?.mfaRemovedAt && stamped.mfaRemovedAt >= since) return "recent_mfa_removal";
  // Removals from before the column existed are known from the audit log only.
  const removal = await db.auditLog.findFirst({
    where: {
      targetType: "User",
      targetId: userId,
      createdAt: { gte: since },
      OR: [
        { action: ACCOUNT_MFA_REMOVED_AUDIT_ACTION },
        // An operator's manual factor deletion; the SOPs require this entry.
        { action: ACCOUNT_MFA_ADMIN_RESET_AUDIT_ACTION },
        { action: ACCOUNT_SECURITY_HOLD_RELEASED_AUDIT_ACTION, after: { path: ["factorsRemoved"], gt: 0 } },
      ],
    },
    select: { id: true },
  });
  if (removal) return "recent_mfa_removal";
  // A pending change's cancel link counts too: its owner may still use it.
  const revertLink = await db.userEmailChangeRequest.findFirst({
    where: { userId, revertedAt: null, revertRevokedAt: null, revertExpiresAt: { gt: now } },
    select: { id: true },
  });
  if (revertLink) return "revert_window_open";
  if (await accountEmailChangeLockedUntil(db, userId, now)) return "change_locked";
  return null;
}

function openRequestWhere(userId: string) {
  return { userId, approvedAt: null, cancelledAt: null } satisfies Prisma.SupportLoginEmailChangeRequestWhereInput;
}

/** What the support page shows before a request: masked address and flags only. */
export async function describeAccountForLoginEmailChange(userId: string, now = new Date()): Promise<AccountLoginEmailSupportTarget | null> {
  const db = getDb();
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, status: true, platformRole: true, mfaFactor: { select: { id: true } } },
  });
  if (!user) return null;
  const open = await db.supportLoginEmailChangeRequest.findFirst({ where: { ...openRequestWhere(user.id), expiresAt: { gt: now } }, select: { id: true } });
  return {
    userId: user.id,
    maskedEmail: maskedOrPlaceholder(user.email),
    status: user.status,
    hasMfaFactor: Boolean(user.mfaFactor),
    isPlatformAdmin: hasPlatformRole(user.platformRole),
    dispute: await loginEmailSupportDispute(db, user.id, now),
    hasOpenRequest: Boolean(open),
  };
}

/** Requests waiting for a second admin, oldest first, with masked addresses only. */
export async function listPendingSupportLoginEmailChanges(now = new Date()): Promise<PendingSupportLoginEmailChange[]> {
  const rows = await getDb().supportLoginEmailChangeRequest.findMany({
    where: { approvedAt: null, cancelledAt: null, expiresAt: { gt: now } },
    orderBy: { createdAt: "asc" },
    take: PENDING_LIST_LIMIT,
    select: {
      id: true, userId: true, previousEmail: true, newEmail: true, requestedById: true, reason: true, verificationNote: true, createdAt: true, expiresAt: true,
      requestNoticeSentAt: true, requestNoticeFailedAt: true,
      user: { select: { email: true } },
    },
  });
  return rows.map((row) => ({
    id: row.id,
    userId: row.userId,
    maskedCurrentEmail: maskedOrPlaceholder(row.user.email),
    maskedNewEmail: maskedOrPlaceholder(row.newEmail),
    accountChanged: row.user.email !== row.previousEmail,
    requestedById: row.requestedById,
    reason: maskEmailsInSupportNote(row.reason),
    verificationNote: maskEmailsInSupportNote(row.verificationNote),
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    earliestApprovalAt: supportLoginEmailEarliestApprovalAt(row.createdAt),
    waitMinutes: supportLoginEmailWaitMinutes(row.createdAt, now),
    noticeStatus: row.requestNoticeSentAt ? "sent" : row.requestNoticeFailedAt ? "failed" : "unknown",
  }));
}

/** The trimmed reason or ticket note, or null when it is missing, too short or too long. */
export function normalizeLoginEmailSupportNote(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const note = value.trim();
  const length = [...note].length;
  return length >= ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MIN_LENGTH && length <= ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MAX_LENGTH ? note : null;
}

/** The typed confirmation must equal the masked address the page showed (case and spaces ignored). */
function confirmationMatches(confirmation: unknown, email: string) {
  if (typeof confirmation !== "string") return false;
  try {
    return confirmation.trim().toLowerCase() === maskEmailRecipient(email);
  } catch {
    return false;
  }
}

function isUniqueViolation(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

/** A unique violation raised by the founder's `Vendor.email` update (another workspace took the address meanwhile). */
function isVendorUniqueViolation(error: unknown) {
  return isUniqueViolation(error) && (error as Prisma.PrismaClientKnownRequestError).meta?.modelName === "Vendor";
}

/** Thrown inside a transaction to roll it back. */
class SupportChangeRollback extends Error {}

/** The acting (or requesting) account, re-read inside the transaction: an active platform admin with a factor. */
async function isActivePlatformAdmin(tx: Tx, userId: string) {
  const user = await tx.user.findUnique({ where: { id: userId }, select: { status: true, platformRole: true, mfaFactor: { select: { id: true } } } });
  return Boolean(user && user.status === "active" && user.platformRole === "platform_admin" && user.mfaFactor);
}

async function lockUser(tx: Tx, userId: string) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
  return rows.length === 1;
}

/** The target under its row lock: its current address, or why the tool refuses it. */
async function readTarget(tx: Tx, userId: string): Promise<{ refusal: TargetRefusal } | { refusal: null; email: string }> {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { email: true, status: true, platformRole: true, mfaFactor: { select: { id: true } } },
  });
  if (!user) return { refusal: "not_found" };
  if (user.status !== "active") return { refusal: "not_active" };
  if (hasPlatformRole(user.platformRole)) return { refusal: "platform_role" };
  if (user.mfaFactor) return { refusal: "has_mfa" };
  return { refusal: null, email: user.email };
}

/** Whether another account uses or has reserved `email`; takes the address locks in the shared order first. */
async function addressTaken(tx: Tx, userId: string, emails: { current: string; next: string }, now: Date) {
  await lockLoginEmails(tx, [emails.current, emails.next]);
  return Boolean(await tx.user.findFirst({ where: { email: emails.next, id: { not: userId } }, select: { id: true } }))
    || await loginEmailReservedForAnother(tx, emails.next, userId, now);
}

/* ------------------------------------------------------------------ */
/* Step 1: request                                                     */
/* ------------------------------------------------------------------ */

type RequestInput = {
  userId: string;
  actorId: string;
  /** The masked current address as the admin retyped it. */
  confirmation: unknown;
  newEmail: unknown;
  newEmailRepeat: unknown;
  reason: unknown;
  verificationNote: unknown;
} & AuditMeta;

type ValidatedRequest = { newEmail: string; reason: string; verificationNote: string };
type RequestedNotice = { to: string; newEmail: string; auditId: string };

/** Form checks that need no database. */
function validateRequest(input: RequestInput): { status: InputRefusal } | ValidatedRequest {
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

/**
 * Stores a support login email change for a second admin to approve. Under
 * the user's row lock: the acting admin, the account (active, no platform
 * role, no factor, not in dispute), the retyped masked address, no other open
 * request (an expired one is closed), and the new address (not the current
 * one, not used or reserved by another account; approval checks it again).
 * Audited with the reason and note, never an address. After the commit a
 * notice without a link goes to the current address.
 */
export async function requestSupportLoginEmailChange(input: RequestInput): Promise<{ status: SupportLoginEmailRequestStatus; requestId?: string }> {
  const validated = validateRequest(input);
  if ("status" in validated) return { status: validated.status };
  let outcome: { status: SupportLoginEmailRequestStatus; requestId?: string; notice?: RequestedNotice };
  try {
    outcome = await getDb().$transaction((tx) => storeRequest(tx, input, validated), TRANSACTION_OPTIONS);
  } catch (error) {
    if (isTransientTransactionError(error)) return { status: "retry" };
    // The partial unique index on open requests; the user's row lock normally prevents this.
    if (isUniqueViolation(error)) return { status: "pending_exists" };
    throw error;
  }
  if (outcome.notice && outcome.requestId) {
    const notice = outcome.notice;
    const delivered = await sendNotice(input, notice.auditId, "requested", () => sendAccountLoginEmailSupportChangeRequestedNoticeEmail({
      to: notice.to,
      maskedNewEmail: maskEmailRecipient(notice.newEmail),
      minWaitMinutes: ACCOUNT_LOGIN_EMAIL_SUPPORT_MIN_WAIT_MINUTES,
      idempotencyKey: `account-login-email-support-requested:${notice.auditId}`,
    }));
    // The approver sees whether the owner was told (review MINOR-2); never throws.
    const now = new Date();
    await getDb().supportLoginEmailChangeRequest.updateMany({
      where: { id: outcome.requestId },
      data: delivered ? { requestNoticeSentAt: now } : { requestNoticeFailedAt: now },
    }).catch(() => undefined);
  }
  return { status: outcome.status, requestId: outcome.requestId };
}

async function storeRequest(tx: Tx, input: RequestInput, validated: ValidatedRequest) {
  const done = (status: SupportLoginEmailRequestStatus) => ({ status });
  if (!await isActivePlatformAdmin(tx, input.actorId)) return done("actor_not_allowed");
  if (!await lockUser(tx, input.userId)) return done("not_found");
  const target = await readTarget(tx, input.userId);
  if (target.refusal) return done(target.refusal);
  if (!confirmationMatches(input.confirmation, target.email)) return done("confirmation_mismatch");
  if (target.email === validated.newEmail) return done("same_email");
  const now = new Date();
  const dispute = await loginEmailSupportDispute(tx, input.userId, now);
  if (dispute) return done(dispute);
  const open = await tx.supportLoginEmailChangeRequest.findFirst({ where: openRequestWhere(input.userId), select: { id: true, expiresAt: true } });
  if (open && open.expiresAt > now) return done("pending_exists");
  // Conditional: an admin who cancelled it meanwhile keeps their cancellation time.
  const closed = open
    ? (await tx.supportLoginEmailChangeRequest.updateMany({ where: { id: open.id, approvedAt: null, cancelledAt: null }, data: { cancelledAt: now } })).count
    : 0;
  if (await addressTaken(tx, input.userId, { current: target.email, next: validated.newEmail }, now)) return done("email_taken");

  const expiresAt = new Date(now.getTime() + REQUEST_TTL_MS);
  const request = await tx.supportLoginEmailChangeRequest.create({
    data: {
      userId: input.userId,
      previousEmail: target.email,
      newEmail: validated.newEmail,
      reason: validated.reason,
      verificationNote: validated.verificationNote,
      requestedById: input.actorId,
      createdAt: now,
      expiresAt,
    },
    select: { id: true },
  });
  const audit = await tx.auditLog.create({
    data: {
      actorId: input.actorId,
      actorLabel: "platform_admin",
      action: ACCOUNT_LOGIN_EMAIL_SUPPORT_REQUESTED_AUDIT_ACTION,
      targetType: "User",
      targetId: input.userId,
      after: auditSnapshot({
        requestId: request.id,
        reason: validated.reason,
        verificationNote: validated.verificationNote,
        expiresAt: expiresAt.toISOString(),
        expiredRequestClosed: closed === 1,
      }),
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
    },
    select: { id: true },
  });
  return { status: "requested" as const, requestId: request.id, notice: { to: target.email, newEmail: validated.newEmail, auditId: audit.id } };
}

/* ------------------------------------------------------------------ */
/* Step 2: approve or cancel                                           */
/* ------------------------------------------------------------------ */

type DecisionInput = { requestId: string; actorId: string } & AuditMeta;
type ChangedNotice = { previousEmail: string; newEmail: string; auditId: string; userId: string };
type ApproveOutcome = { result: SupportLoginEmailApproveResult; notice: ChangedNotice | null };

/**
 * A second platform admin approves a stored request and the change applies,
 * all in one transaction under the user's row lock, then the request row's
 * lock, then the advisory locks on both addresses (the order every login
 * email writer uses). Everything is checked again: the approver (an active
 * platform admin with a factor, not the requester), the requester (still
 * one), the request (open, not expired, stored at least 30 minutes ago:
 * `too_early` with the minutes left otherwise), the retyped masked new address, the
 * account (same address as when requested, active, no platform role, no
 * factor, not in dispute) and the new address (not used or reserved by
 * another account). Then: the address (unverified), an unusable password,
 * the founder's `Vendor.email` like a self-service change, every session,
 * unused reset link, pending change, revert link and LINE Login identity end,
 * and an audit entry keeps the reason, note and counts (no address). After the
 * commit both mailboxes get a notice without a link; a failed send is audited
 * and does not undo the change.
 */
export async function approveSupportLoginEmailChange(input: DecisionInput & { confirmation: unknown }): Promise<SupportLoginEmailApproveResult> {
  let outcome: ApproveOutcome;
  try {
    outcome = await getDb().$transaction((tx) => approveInTransaction(tx, input), TRANSACTION_OPTIONS);
  } catch (error) {
    if (isVendorUniqueViolation(error)) return { status: "vendor_email_taken" };
    if (isUniqueViolation(error)) return { status: "email_taken" };
    if (error instanceof SupportChangeRollback || isTransientTransactionError(error)) return { status: "retry" };
    throw error;
  }
  if (outcome.notice) await sendChangedNotices(outcome.notice, input);
  return outcome.result;
}

async function lockOpenRequest(tx: Tx, requestId: string) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "SupportLoginEmailChangeRequest" WHERE "id" = ${requestId} FOR UPDATE`;
  if (rows.length !== 1) return null;
  const request = await tx.supportLoginEmailChangeRequest.findUnique({ where: { id: requestId } });
  return request && !request.approvedAt && !request.cancelledAt ? request : null;
}

async function approveInTransaction(tx: Tx, input: DecisionInput & { confirmation: unknown }): Promise<ApproveOutcome> {
  const done = (status: SupportLoginEmailApproveStatus): ApproveOutcome => ({ result: { status }, notice: null });
  const first = await tx.supportLoginEmailChangeRequest.findUnique({ where: { id: input.requestId }, select: { userId: true, requestedById: true } });
  if (!first) return done("not_pending");
  if (first.requestedById === input.actorId) return done("own_request");
  if (!await isActivePlatformAdmin(tx, input.actorId)) return done("actor_not_allowed");
  // The user's row first, as every login email writer does, then the request.
  if (!await lockUser(tx, first.userId)) return done("not_found");
  const request = await lockOpenRequest(tx, input.requestId);
  const now = new Date();
  if (!request || request.expiresAt <= now) return done("not_pending");
  // The owner gets the request notice first and needs time to object.
  const waitMinutes = supportLoginEmailWaitMinutes(request.createdAt, now);
  if (waitMinutes > 0) return { result: { status: "too_early", waitMinutes }, notice: null };
  if (!await isActivePlatformAdmin(tx, request.requestedById)) return done("requester_not_allowed");
  if (!confirmationMatches(input.confirmation, request.newEmail)) return done("confirmation_mismatch");
  const target = await readTarget(tx, request.userId);
  if (target.refusal) return done(target.refusal);
  if (target.email !== request.previousEmail) return done("account_changed");
  const dispute = await loginEmailSupportDispute(tx, request.userId, now);
  if (dispute) return done(dispute);
  if (await addressTaken(tx, request.userId, { current: target.email, next: request.newEmail }, now)) return done("email_taken");

  const applied = await applyChange(tx, { userId: request.userId, currentEmail: target.email, newEmail: request.newEmail }, now);
  const approved = await tx.supportLoginEmailChangeRequest.updateMany({
    where: { id: request.id, approvedAt: null, cancelledAt: null },
    data: { approvedAt: now, approvedById: input.actorId },
  });
  if (approved.count !== 1) throw new SupportChangeRollback();

  const audit = await tx.auditLog.create({
    data: {
      // Like a self-service change: the founder's workspace, synced or not.
      vendorId: applied.founderVendorId,
      actorId: input.actorId,
      actorLabel: "platform_admin",
      action: ACCOUNT_LOGIN_EMAIL_CHANGED_BY_SUPPORT_AUDIT_ACTION,
      targetType: "User",
      targetId: request.userId,
      after: auditSnapshot({
        requestId: request.id,
        requestedById: request.requestedById,
        reason: request.reason,
        verificationNote: request.verificationNote,
        ...applied.counts,
        founderVendorUpdated: applied.vendorSynced,
        founderVendorNotSynced: applied.vendorNotSynced,
        loginCredentialDisabled: true,
        loginVerificationCleared: true,
      }),
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
    },
    select: { id: true },
  });
  return {
    result: { status: "changed", vendorNotSynced: applied.vendorNotSynced },
    notice: { previousEmail: target.email, newEmail: request.newEmail, auditId: audit.id, userId: request.userId },
  };
}

/** The writes of an approved change, under all locks. */
async function applyChange(tx: Tx, change: { userId: string; currentEmail: string; newEmail: string }, now: Date) {
  const { userId, currentEmail, newEmail } = change;
  // Same rule as a self-service change: the founding account keeps its
  // workspace's address while it is still an active owner of it and no
  // other workspace already uses the new address.
  const founded = await tx.vendor.findFirst({
    where: { email: currentEmail, members: { some: { userId, status: "active", role: "owner" } } },
    select: { id: true },
  });
  const vendorSynced = Boolean(founded) && !await tx.vendor.findUnique({ where: { email: newEmail }, select: { id: true } });

  // Bound to the id, address and status read under the lock. A unique
  // violation here rolls everything back.
  const updated = await tx.user.updateMany({
    where: { id: userId, email: currentEmail, status: "active" },
    data: { email: newEmail, emailVerifiedAt: null, passwordHash: unusablePasswordHash("support_email_change") },
  });
  if (updated.count !== 1) throw new SupportChangeRollback();
  if (vendorSynced) await tx.vendor.update({ where: { id: founded!.id }, data: { email: newEmail } });

  const sessions = await tx.userSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
  const resetLinks = await tx.passwordResetToken.updateMany({ where: { userId, usedAt: null }, data: { usedAt: now } });
  const pending = await tx.userEmailChangeRequest.updateMany({ where: { userId, consumedAt: null, revokedAt: null }, data: { revokedAt: now } });
  // The dispute check refused any usable one; expired ones end here too, so no older link can move the account back.
  const revertLinks = await tx.userEmailChangeRequest.updateMany({ where: { userId, revertedAt: null, revertRevokedAt: null }, data: { revertRevokedAt: now } });
  // A LINE Login identity signs in without the password; whoever linked it may not be the owner (review MINOR-1).
  const line = await revokeUserLineAccess(tx, userId, now);
  return {
    founderVendorId: founded?.id ?? null,
    vendorSynced,
    vendorNotSynced: Boolean(founded) && !vendorSynced,
    counts: {
      sessionsRevoked: sessions.count,
      resetLinksRevoked: resetLinks.count,
      pendingCancelled: pending.count,
      revertLinksRevoked: revertLinks.count,
      lineIdentitiesRevoked: line.identities,
      lineStatesConsumed: line.states,
    },
  };
}

/** Any platform admin (the requester included) closes an open request; nothing else changes. Audited. */
export async function cancelSupportLoginEmailChange(input: DecisionInput): Promise<{ status: SupportLoginEmailCancelStatus }> {
  try {
    return await getDb().$transaction(async (tx) => {
      if (!await isActivePlatformAdmin(tx, input.actorId)) return { status: "actor_not_allowed" as const };
      const request = await lockOpenRequest(tx, input.requestId);
      if (!request) return { status: "not_pending" as const };
      const now = new Date();
      await tx.supportLoginEmailChangeRequest.update({ where: { id: request.id }, data: { cancelledAt: now, cancelledById: input.actorId } });
      await tx.auditLog.create({
        data: {
          actorId: input.actorId,
          actorLabel: "platform_admin",
          action: ACCOUNT_LOGIN_EMAIL_SUPPORT_CANCELLED_AUDIT_ACTION,
          targetType: "User",
          targetId: request.userId,
          after: auditSnapshot({ requestId: request.id, requestedById: request.requestedById, expired: request.expiresAt <= now }),
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
        },
      });
      return { status: "cancelled" as const };
    }, TRANSACTION_OPTIONS);
  } catch (error) {
    if (isTransientTransactionError(error)) return { status: "retry" };
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* Notices                                                             */
/* ------------------------------------------------------------------ */

/** Sends one notice; never throws, returns whether the provider accepted it. A failure is audited (which mailbox, never its address). */
async function sendNotice(
  context: { actorId: string; userId: string } & AuditMeta,
  auditId: string,
  recipient: "requested" | "previous" | "new",
  send: () => Promise<unknown>,
): Promise<boolean> {
  try {
    await send();
    return true;
  } catch (error) {
    await getDb().auditLog.create({
      data: {
        actorId: context.actorId,
        actorLabel: "platform_admin",
        action: ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTICE_FAILED_AUDIT_ACTION,
        targetType: "User",
        targetId: context.userId,
        after: auditSnapshot({ auditId, notice: recipient, errorCode: error instanceof TransactionalEmailError ? error.code : "unknown" }),
        ipAddress: context.ipAddress ?? null,
        userAgent: context.userAgent ?? null,
      },
    }).catch(() => undefined);
    return false;
  }
}

/** After an approval commits: tell both mailboxes. */
async function sendChangedNotices(notice: ChangedNotice, input: DecisionInput) {
  const context = { actorId: input.actorId, userId: notice.userId, ipAddress: input.ipAddress, userAgent: input.userAgent };
  await sendNotice(context, notice.auditId, "previous", () => sendAccountLoginEmailChangedBySupportPreviousNoticeEmail({
    to: notice.previousEmail,
    maskedNewEmail: maskEmailRecipient(notice.newEmail),
    idempotencyKey: `account-login-email-support-previous:${notice.auditId}`,
  }));
  await sendNotice(context, notice.auditId, "new", () => sendAccountLoginEmailChangedBySupportNewNoticeEmail({
    to: notice.newEmail,
    idempotencyKey: `account-login-email-support-new:${notice.auditId}`,
  }));
}
