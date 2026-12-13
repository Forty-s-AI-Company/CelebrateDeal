import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers({ "user-agent": "synthetic-agent" })),
  cookies: vi.fn(async () => ({ get: () => undefined, set: vi.fn(), delete: vi.fn() })),
}));

import { accountRateLimitKeyHash } from "@/lib/account-rate-limit";
import {
  ACCOUNT_LOGIN_EMAIL_CHANGED_BY_SUPPORT_AUDIT_ACTION,
  ACCOUNT_LOGIN_EMAIL_SUPPORT_CANCELLED_AUDIT_ACTION,
  ACCOUNT_LOGIN_EMAIL_SUPPORT_LOOKUP_AUDIT_ACTION,
  ACCOUNT_LOGIN_EMAIL_SUPPORT_MIN_WAIT_MINUTES,
  ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTICE_FAILED_AUDIT_ACTION,
  ACCOUNT_LOGIN_EMAIL_SUPPORT_REQUESTED_AUDIT_ACTION,
  approveSupportLoginEmailChange,
  cancelSupportLoginEmailChange,
  describeAccountForLoginEmailChange,
  listPendingSupportLoginEmailChanges,
  lookupAccountForLoginEmailChange,
  requestSupportLoginEmailChange,
} from "@/lib/account-login-email-support";
import {
  ACCOUNT_MFA_ADMIN_RESET_AUDIT_ACTION,
  ACCOUNT_MFA_REMOVED_AUDIT_ACTION,
  ACCOUNT_SECURITY_HOLD_RELEASED_AUDIT_ACTION,
  ACCOUNT_SECURITY_HOLD_STATUS,
  releaseAccountSecurityHold,
  removeAccountMfaBySupport,
} from "@/lib/account-security-hold";
import { authenticateUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { maskEmailRecipient } from "@/lib/email-delivery-pii";
import { hashPasswordAsync, isUnusablePasswordHash } from "@/lib/password";
import { consumePasswordResetToken, createPasswordResetToken, sendPasswordResetLink } from "@/lib/password-reset";

/**
 * A9-02 support login email change against PostgreSQL (review MAJOR-1: two
 * platform admins). One admin stores a request (reason, ticket note, masked
 * address retyped, new address typed twice); a DIFFERENT admin approves it
 * no earlier than 30 minutes and within 24 hours after the request, when
 * every condition is checked again under the locks. Accounts in dispute (MFA
 * removed within 7 days: `User.mfaRemovedAt`, stamped by a trigger on every
 * factor deletion, or a removal audit entry; a usable revert or cancel link;
 * the change lock) are refused at both steps. The approved
 * change disables the password, ends every session, reset link, pending
 * change, revert link and LINE Login identity, audits without addresses and
 * notifies both mailboxes without a link. Synthetic data only; the Resend
 * provider is a stubbed `fetch`. Races are in
 * account-login-email-support-concurrency.db.test.ts.
 */
const created = { userIds: [] as string[], vendorIds: [] as string[], emails: [] as string[] };
const REASON = "Company domain expired; owner cannot receive mail any more.";
const NOTE = "Ticket CS-1024; owner approval OA-77; matched beta agreement signer.";
const PASSWORD = "Synthetic-Owner-Passphrase-2026";
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const sent: Array<{ to: string; subject: string; text: string; html: string }> = [];
let providerFails = false;
const provider = vi.fn(async (_url: string, init: RequestInit) => {
  if (providerFails) return new Response("synthetic outage", { status: 503 });
  sent.push(JSON.parse(String(init.body)));
  return Response.json({ id: `synthetic-${sent.length}` });
});

function syntheticEmail(prefix: string) {
  const email = `${prefix}-${randomUUID()}@example.test`;
  created.emails.push(email);
  return email;
}

async function createUser(data: { status?: string; platformRole?: string; passwordHash?: string } = {}) {
  const user = await getDb().user.create({ data: { name: "Synthetic account", email: syntheticEmail("support-email"), passwordHash: "synthetic-only", ...data } });
  created.userIds.push(user.id);
  return user;
}

async function withFactor(userId: string) {
  return getDb().userMfaFactor.create({ data: { userId, secretEncrypted: "synthetic-support-email-secret" } });
}

/** A platform admin as `requireFinanceAdmin` admits one: platform role and a confirmed factor. */
async function createAdmin() {
  const admin = await createUser({ platformRole: "platform_admin" });
  await withFactor(admin.id);
  return admin;
}

async function createSession(userId: string) {
  return getDb().userSession.create({ data: { userId, tokenHash: hash(), expiresAt: new Date(Date.now() + HOUR_MS) } });
}

async function createVendor(email: string) {
  const vendor = await getDb().vendor.create({ data: { name: "Synthetic vendor", slug: `support-email-${randomUUID()}`, email } });
  created.vendorIds.push(vendor.id);
  return vendor;
}

async function createFounderVendor(owner: { id: string; email: string }) {
  const vendor = await createVendor(owner.email);
  await getDb().vendorMember.create({ data: { vendorId: vendor.id, userId: owner.id, role: "owner", status: "active" } });
  return vendor;
}

function hash() {
  return createHash("sha256").update(randomUUID()).digest("hex");
}

/** A stored self-service email change row. `consumed` opens a 7-day revert window; `expired` puts every link in the past. */
async function createChangeRow(userId: string, previousEmail: string, newEmail: string, options: { consumed?: boolean; expired?: boolean; revertedAt?: Date } = {}) {
  const now = Date.now();
  const base = options.expired ? now - 3 * DAY_MS : now;
  return getDb().userEmailChangeRequest.create({
    data: {
      userId,
      previousEmail,
      newEmail,
      tokenHash: hash(),
      createdAt: new Date(base),
      expiresAt: new Date(base + HOUR_MS),
      revertTokenHash: hash(),
      revertExpiresAt: options.expired ? new Date(now - DAY_MS) : new Date(now + (options.consumed ? 7 * DAY_MS : HOUR_MS)),
      consumedAt: options.consumed || options.revertedAt ? new Date(base) : null,
      revertedAt: options.revertedAt ?? null,
      verifiedBy: "email_code",
    },
  });
}

async function supportAudit(userId: string, action: string, after: Record<string, unknown>, createdAt = new Date()) {
  await getDb().auditLog.create({ data: { actorLabel: "platform_admin", action, targetType: "User", targetId: userId, after: after as object, createdAt } });
}

type Overrides = { confirmation?: string; newEmail?: unknown; newEmailRepeat?: unknown; reason?: unknown; verificationNote?: unknown };

function requestChange(target: { id: string; email: string }, actorId: string, newEmail: string, overrides: Overrides = {}) {
  return requestSupportLoginEmailChange({
    userId: target.id,
    actorId,
    confirmation: overrides.confirmation ?? maskEmailRecipient(target.email),
    newEmail: "newEmail" in overrides ? overrides.newEmail : newEmail,
    newEmailRepeat: "newEmailRepeat" in overrides ? overrides.newEmailRepeat : newEmail,
    reason: "reason" in overrides ? overrides.reason : REASON,
    verificationNote: "verificationNote" in overrides ? overrides.verificationNote : NOTE,
  });
}

/** Moves a request's creation `minutes` into the past, as if the admins had waited that long. */
async function ageRequest(requestId: string, minutes = ACCOUNT_LOGIN_EMAIL_SUPPORT_MIN_WAIT_MINUTES + 1) {
  await getDb().supportLoginEmailChangeRequest.update({ where: { id: requestId }, data: { createdAt: new Date(Date.now() - minutes * 60_000) } });
}

/** A stored request past the 30-minute wait (the wait itself has its own tests). */
async function storedRequest(target: { id: string; email: string }, actorId: string, newEmail: string) {
  const result = await requestChange(target, actorId, newEmail);
  expect(result).toMatchObject({ status: "requested", requestId: expect.any(String) });
  await ageRequest(result.requestId!);
  return result.requestId!;
}

async function mfaRemovedAt(userId: string) {
  return (await getDb().user.findUniqueOrThrow({ where: { id: userId }, select: { mfaRemovedAt: true } })).mfaRemovedAt;
}

const MFA_REMOVED_AT_MIGRATION_SQL = readFileSync(
  nodePath.resolve(__dirname, "../../prisma/migrations/20261211100000_user_mfa_removed_at/migration.sql"),
  "utf8",
);

function approve(requestId: string, actorId: string, newEmail: string, confirmation = maskEmailRecipient(newEmail)) {
  return approveSupportLoginEmailChange({ requestId, actorId, confirmation });
}

/** Asserts the account and its credentials are exactly as before. */
async function expectUnchanged(user: { id: string; email: string; passwordHash: string }, sessionId: string) {
  expect(await getDb().user.findUniqueOrThrow({ where: { id: user.id } })).toMatchObject({ email: user.email, passwordHash: user.passwordHash });
  expect((await getDb().userSession.findUniqueOrThrow({ where: { id: sessionId } })).revokedAt).toBeNull();
  expect(await getDb().auditLog.count({ where: { targetId: user.id, action: ACCOUNT_LOGIN_EMAIL_CHANGED_BY_SUPPORT_AUDIT_ACTION } })).toBe(0);
}

beforeEach(() => {
  sent.length = 0;
  providerFails = false;
  provider.mockClear();
  vi.stubEnv("CSRF_SECRET", "synthetic-support-email-change-db-32b-key");
  vi.stubEnv("JOB_SECRET", "synthetic-support-email-change-job");
  vi.stubEnv("RESEND_API_KEY", "synthetic-resend-key");
  vi.stubEnv("EMAIL_FROM", "CelebrateDeal <no-reply@example.test>");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test");
  vi.stubGlobal("fetch", provider);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  const db = getDb();
  const emails = created.emails.splice(0);
  const ids = created.userIds.splice(0);
  const vendorIds = created.vendorIds.splice(0);
  await db.auditLog.deleteMany({ where: { OR: [{ targetId: { in: ids } }, { actorId: { in: ids } }, { vendorId: { in: vendorIds } }] } });
  await db.accountRateLimitBucket.deleteMany({ where: { keyHash: { in: emails.map((email) => accountRateLimitKeyHash("password_reset_request", email)) } } });
  // LINE identities and states cascade with the vendor.
  await db.vendor.deleteMany({ where: { id: { in: vendorIds } } });
  // Factors, sessions, reset tokens, change requests and support requests cascade with the user.
  await db.user.deleteMany({ where: { id: { in: ids } } });
});

describe("support login email change: request and approval (PostgreSQL)", () => {
  it("applies an approved request: new unverified address, unusable password, every session, link and LINE identity ended, audited and notified", async () => {
    const requester = await createAdmin();
    const approver = await createAdmin();
    const user = await createUser({ passwordHash: await hashPasswordAsync(PASSWORD) });
    const previousEmail = user.email;
    const newEmail = syntheticEmail("support-new");
    const vendor = await createFounderVendor(user);
    const sessions = [await createSession(user.id), await createSession(user.id)];
    await createPasswordResetToken({ email: previousEmail });
    // An older completed change and a pending one, both with expired links (a usable one is a dispute).
    const older = await createChangeRow(user.id, syntheticEmail("support-older"), previousEmail, { consumed: true, expired: true });
    const pending = await createChangeRow(user.id, previousEmail, syntheticEmail("support-pending"), { expired: true });
    const identity = await getDb().lineUserIdentity.create({
      data: { vendorId: vendor.id, subjectType: "user", subjectId: user.id, lineUserIdHash: hash(), lineUserIdEncrypted: "v1.synthetic" },
    });
    const lineState = await getDb().lineLoginState.create({
      data: {
        vendorId: vendor.id, stateHash: hash(), nonceHash: hash(), codeVerifierEncrypted: "v1.synthetic",
        subjectType: "user", subjectId: user.id, redirectPath: "/settings/line", expiresAt: new Date(Date.now() + HOUR_MS),
      },
    });
    const bystander = await createUser();
    const bystanderSession = await createSession(bystander.id);

    const requested = await requestSupportLoginEmailChange({
      userId: user.id,
      actorId: requester.id,
      confirmation: `  ${maskEmailRecipient(previousEmail).toUpperCase()} `,
      newEmail: `  ${newEmail.toUpperCase()} `,
      newEmailRepeat: newEmail,
      reason: `  ${REASON}  `,
      verificationNote: NOTE,
      ipAddress: "203.0.113.7",
      userAgent: "synthetic-agent",
    });
    expect(requested).toMatchObject({ status: "requested" });
    const requestId = requested.requestId!;

    // Stored, nothing applied yet; the current mailbox hears about it without a link.
    const row = await getDb().supportLoginEmailChangeRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(row).toMatchObject({ userId: user.id, previousEmail, newEmail, reason: REASON, verificationNote: NOTE, requestedById: requester.id, approvedAt: null, cancelledAt: null });
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(DAY_MS);
    expect((await getDb().user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe(previousEmail);
    expect(sent.map((mail) => mail.to)).toEqual([previousEmail]);
    expect(sent[0]!.text).toContain(`更換為 ${maskEmailRecipient(newEmail)} 的申請，經另一位管理員核准後才會生效，最快 30 分鐘後生效`);
    expect(`${sent[0]!.text}${sent[0]!.html}`).not.toContain(newEmail);
    expect(sent[0]!.html).not.toMatch(/<a\s|https?:\/\//u);
    const requestAudit = await getDb().auditLog.findFirstOrThrow({ where: { targetId: user.id, action: ACCOUNT_LOGIN_EMAIL_SUPPORT_REQUESTED_AUDIT_ACTION } });
    expect(requestAudit).toMatchObject({ actorId: requester.id, actorLabel: "platform_admin", ipAddress: "203.0.113.7" });
    expect(requestAudit.after).toEqual({ requestId, reason: REASON, verificationNote: NOTE, expiresAt: row.expiresAt.toISOString(), expiredRequestClosed: false });
    await expect(listPendingSupportLoginEmailChanges()).resolves.toContainEqual(expect.objectContaining({
      id: requestId, userId: user.id, maskedCurrentEmail: maskEmailRecipient(previousEmail), maskedNewEmail: maskEmailRecipient(newEmail), accountChanged: false, requestedById: requester.id, noticeStatus: "sent",
    }));
    expect(JSON.stringify(await listPendingSupportLoginEmailChanges())).not.toContain(newEmail);

    // A second admin right away is too early: the owner gets 30 minutes to object.
    sent.length = 0;
    await expect(approve(requestId, approver.id, newEmail)).resolves.toEqual({ status: "too_early", waitMinutes: ACCOUNT_LOGIN_EMAIL_SUPPORT_MIN_WAIT_MINUTES });
    expect((await getDb().user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe(previousEmail);
    expect(sent).toHaveLength(0);
    await ageRequest(requestId);

    await expect(approveSupportLoginEmailChange({
      requestId, actorId: approver.id, confirmation: ` ${maskEmailRecipient(newEmail).toUpperCase()}`, ipAddress: "203.0.113.8", userAgent: "synthetic-agent",
    })).resolves.toEqual({ status: "changed", vendorNotSynced: false });

    const after = await getDb().user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after).toMatchObject({ email: newEmail, emailVerifiedAt: null, status: "active" });
    expect(isUnusablePasswordHash(after.passwordHash)).toBe(true);
    await expect(authenticateUser(previousEmail, PASSWORD)).resolves.toBeNull();
    await expect(authenticateUser(newEmail, PASSWORD)).resolves.toBeNull();
    for (const session of sessions) expect((await getDb().userSession.findUniqueOrThrow({ where: { id: session.id } })).revokedAt).toBeInstanceOf(Date);
    expect(await getDb().passwordResetToken.count({ where: { userId: user.id, usedAt: null } })).toBe(0);
    expect((await getDb().userEmailChangeRequest.findUniqueOrThrow({ where: { id: pending.id } })).revokedAt).toBeInstanceOf(Date);
    for (const changeRow of [older, pending]) expect((await getDb().userEmailChangeRequest.findUniqueOrThrow({ where: { id: changeRow.id } })).revertRevokedAt).toBeInstanceOf(Date);
    expect((await getDb().lineUserIdentity.findUniqueOrThrow({ where: { id: identity.id } })).revokedAt).toBeInstanceOf(Date);
    expect((await getDb().lineLoginState.findUniqueOrThrow({ where: { id: lineState.id } })).consumedAt).toBeInstanceOf(Date);
    // The founder's workspace follows, as with a self-service change.
    expect((await getDb().vendor.findUniqueOrThrow({ where: { id: vendor.id } })).email).toBe(newEmail);
    expect(await getDb().supportLoginEmailChangeRequest.findUniqueOrThrow({ where: { id: requestId } })).toMatchObject({ approvedById: approver.id, approvedAt: expect.any(Date), cancelledAt: null });

    const audit = await getDb().auditLog.findFirstOrThrow({ where: { targetId: user.id, action: ACCOUNT_LOGIN_EMAIL_CHANGED_BY_SUPPORT_AUDIT_ACTION } });
    expect(audit).toMatchObject({ actorId: approver.id, actorLabel: "platform_admin", vendorId: vendor.id, targetType: "User", ipAddress: "203.0.113.8", userAgent: "synthetic-agent" });
    expect(audit.after).toEqual({
      requestId,
      requestedById: requester.id,
      reason: REASON,
      verificationNote: NOTE,
      sessionsRevoked: 2,
      resetLinksRevoked: 1,
      pendingCancelled: 1,
      revertLinksRevoked: 2,
      lineIdentitiesRevoked: 1,
      lineStatesConsumed: 1,
      founderVendorUpdated: true,
      founderVendorNotSynced: false,
      loginCredentialDisabled: true,
      loginVerificationCleared: true,
    });
    const serialized = JSON.stringify([audit, requestAudit]).toLowerCase();
    expect(serialized).not.toContain(previousEmail);
    expect(serialized).not.toContain(newEmail);
    expect(serialized).not.toContain("synthetic-support-email-secret");

    // One notice to each mailbox, neither with a link; the old one names the new address only masked.
    expect(sent.map((mail) => mail.to).sort()).toEqual([newEmail, previousEmail].sort());
    const previousNotice = sent.find((mail) => mail.to === previousEmail)!;
    expect(previousNotice.text).toContain(`已依客服程序更換為 ${maskEmailRecipient(newEmail)}`);
    expect(previousNotice.text).toContain("LINE 登入已解除綁定");
    expect(`${previousNotice.text}${previousNotice.html}`).not.toContain(newEmail);
    const newNotice = sent.find((mail) => mail.to === newEmail)!;
    expect(newNotice.text).toContain("請到登入頁使用「忘記密碼」設定新密碼");
    for (const mail of [previousNotice, newNotice]) {
      expect(mail.text).not.toMatch(/https?:\/\//u);
      expect(mail.html).not.toMatch(/<a\s|https?:\/\//u);
    }
    expect(await getDb().auditLog.count({ where: { targetId: user.id, action: ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTICE_FAILED_AUDIT_ACTION } })).toBe(0);

    // A second approval of the same request does nothing.
    const third = await createAdmin();
    await expect(approve(requestId, third.id, newEmail)).resolves.toEqual({ status: "not_pending" });

    // Only the new mailbox gets back in, through a password reset that also verifies it.
    sent.length = 0;
    await sendPasswordResetLink({ email: previousEmail, appUrl: "https://app.example.test" });
    expect(sent).toHaveLength(0);
    await sendPasswordResetLink({ email: newEmail, appUrl: "https://app.example.test" });
    const link = /\/password-reset\/confirm\?token=([A-Za-z0-9._%-]+)/u.exec(sent[0]!.text);
    expect(link).not.toBeNull();
    const newPassword = "Synthetic-Recovered-Passphrase-2026";
    await expect(consumePasswordResetToken(decodeURIComponent(link![1]!), newPassword)).resolves.toMatchObject({ ok: true });
    await expect(authenticateUser(newEmail, newPassword)).resolves.toMatchObject({ user: { id: user.id } });
    expect((await getDb().user.findUniqueOrThrow({ where: { id: user.id } })).emailVerifiedAt).toBeInstanceOf(Date);

    // Nobody else changes.
    expect((await getDb().userSession.findUniqueOrThrow({ where: { id: bystanderSession.id } })).revokedAt).toBeNull();
    expect(await getDb().user.findUniqueOrThrow({ where: { id: bystander.id } })).toMatchObject({ email: bystander.email, passwordHash: "synthetic-only" });
  // Three password hashes (scrypt) on top of the database work; the shared 30s DB timeout covers it.
  });

  it("never lets the requester approve, and needs the requester to still be a platform admin", async () => {
    const requester = await createAdmin();
    const approver = await createAdmin();
    const user = await createUser();
    const session = await createSession(user.id);
    const newEmail = syntheticEmail("support-new");
    const requestId = await storedRequest(user, requester.id, newEmail);

    await expect(approve(requestId, requester.id, newEmail)).resolves.toEqual({ status: "own_request" });
    await getDb().user.update({ where: { id: requester.id }, data: { platformRole: "none" } });
    await expect(approve(requestId, approver.id, newEmail)).resolves.toEqual({ status: "requester_not_allowed" });
    await expectUnchanged(user, session.id);
    expect((await getDb().supportLoginEmailChangeRequest.findUniqueOrThrow({ where: { id: requestId } })).approvedAt).toBeNull();
  });

  it("refuses an approver that is not a platform admin with a factor, such as a merchant owner", async () => {
    const requester = await createAdmin();
    const owner = await createUser();
    await createFounderVendor(owner);
    const adminWithoutFactor = await createUser({ platformRole: "platform_admin" });
    const suspendedAdmin = await createUser({ platformRole: "platform_admin", status: "suspended" });
    await withFactor(suspendedAdmin.id);
    const user = await createUser();
    const session = await createSession(user.id);
    const newEmail = syntheticEmail("support-new");
    const requestId = await storedRequest(user, requester.id, newEmail);

    for (const actor of [owner, adminWithoutFactor, suspendedAdmin]) {
      await expect(approve(requestId, actor.id, newEmail)).resolves.toEqual({ status: "actor_not_allowed" });
      await expect(cancelSupportLoginEmailChange({ requestId, actorId: actor.id })).resolves.toEqual({ status: "actor_not_allowed" });
      await expect(requestChange(user, actor.id, syntheticEmail("support-other"))).resolves.toEqual({ status: "actor_not_allowed" });
    }
    await expect(approve(requestId, `missing-${randomUUID()}`, newEmail)).resolves.toEqual({ status: "actor_not_allowed" });
    await expectUnchanged(user, session.id);
  });

  it("refuses an expired request, and a new request closes the expired one", async () => {
    const requester = await createAdmin();
    const approver = await createAdmin();
    const user = await createUser();
    const session = await createSession(user.id);
    const newEmail = syntheticEmail("support-new");
    const requestId = await storedRequest(user, requester.id, newEmail);
    await getDb().supportLoginEmailChangeRequest.update({ where: { id: requestId }, data: { createdAt: new Date(Date.now() - 25 * HOUR_MS), expiresAt: new Date(Date.now() - HOUR_MS) } });

    await expect(approve(requestId, approver.id, newEmail)).resolves.toEqual({ status: "not_pending" });
    await expectUnchanged(user, session.id);
    await expect(listPendingSupportLoginEmailChanges()).resolves.not.toContainEqual(expect.objectContaining({ id: requestId }));
    await expect(describeAccountForLoginEmailChange(user.id)).resolves.toMatchObject({ hasOpenRequest: false });

    const fresh = await storedRequest(user, approver.id, newEmail);
    expect(await getDb().supportLoginEmailChangeRequest.findUniqueOrThrow({ where: { id: requestId } })).toMatchObject({ cancelledAt: expect.any(Date), cancelledById: null });
    const audit = await getDb().auditLog.findFirstOrThrow({ where: { targetId: user.id, action: ACCOUNT_LOGIN_EMAIL_SUPPORT_REQUESTED_AUDIT_ACTION, actorId: approver.id } });
    expect(audit.after).toMatchObject({ requestId: fresh, expiredRequestClosed: true });
  });

  it("keeps one open request per account, and any platform admin can cancel it (audited)", async () => {
    const requester = await createAdmin();
    const other = await createAdmin();
    const user = await createUser();
    const session = await createSession(user.id);
    const newEmail = syntheticEmail("support-new");
    const requestId = await storedRequest(user, requester.id, newEmail);

    await expect(requestChange(user, other.id, syntheticEmail("support-second"))).resolves.toEqual({ status: "pending_exists" });
    await expect(describeAccountForLoginEmailChange(user.id)).resolves.toMatchObject({ hasOpenRequest: true });
    await expect(cancelSupportLoginEmailChange({ requestId, actorId: requester.id, ipAddress: "203.0.113.9" })).resolves.toEqual({ status: "cancelled" });
    await expect(cancelSupportLoginEmailChange({ requestId, actorId: other.id })).resolves.toEqual({ status: "not_pending" });
    await expect(approve(requestId, other.id, newEmail)).resolves.toEqual({ status: "not_pending" });
    await expect(cancelSupportLoginEmailChange({ requestId: `missing-${randomUUID()}`, actorId: other.id })).resolves.toEqual({ status: "not_pending" });

    expect(await getDb().supportLoginEmailChangeRequest.findUniqueOrThrow({ where: { id: requestId } })).toMatchObject({ cancelledById: requester.id, approvedAt: null });
    const audits = await getDb().auditLog.findMany({ where: { targetId: user.id, action: ACCOUNT_LOGIN_EMAIL_SUPPORT_CANCELLED_AUDIT_ACTION } });
    expect(audits).toEqual([expect.objectContaining({ actorId: requester.id, ipAddress: "203.0.113.9", after: { requestId, requestedById: requester.id, expired: false } })]);
    await expectUnchanged(user, session.id);
    // Cancelled: a new request may be stored.
    await storedRequest(user, other.id, newEmail);
  });

  it.each([
    ["support removed its MFA within 7 days", "recent_mfa_removal"],
    ["a security hold release removed its factor within 7 days", "recent_mfa_removal"],
    ["an operator reset its MFA by hand within 7 days (mfa_admin_reset)", "recent_mfa_removal"],
    ["a completed change can still be reverted", "revert_window_open"],
    ["a pending self-service change still has its cancel link", "revert_window_open"],
    ["a revert happened within the 7-day change lock", "change_locked"],
  ] as const)("refuses an account in dispute (%s) when requested and when approved", async (dispute, status) => {
    const requester = await createAdmin();
    const approver = await createAdmin();
    const user = await createUser();
    const session = await createSession(user.id);
    const newEmail = syntheticEmail("support-new");
    const enterDispute = async () => {
      switch (dispute) {
        case "support removed its MFA within 7 days": return supportAudit(user.id, ACCOUNT_MFA_REMOVED_AUDIT_ACTION, { factorRemoved: true });
        case "a security hold release removed its factor within 7 days": return supportAudit(user.id, ACCOUNT_SECURITY_HOLD_RELEASED_AUDIT_ACTION, { factorsRemoved: 1 });
        // As docs/admin-mfa-recovery-sop.md §5 tells the operator to write it.
        case "an operator reset its MFA by hand within 7 days (mfa_admin_reset)": return supportAudit(user.id, ACCOUNT_MFA_ADMIN_RESET_AUDIT_ACTION, { ticket: "CS-1024" });
        case "a completed change can still be reverted": return createChangeRow(user.id, syntheticEmail("support-before"), user.email, { consumed: true });
        case "a pending self-service change still has its cancel link": return createChangeRow(user.id, user.email, syntheticEmail("support-self"));
        case "a revert happened within the 7-day change lock": return createChangeRow(user.id, user.email, syntheticEmail("support-reverted"), { expired: true, revertedAt: new Date(Date.now() - DAY_MS) });
      }
    };

    // At approval: the dispute began after the request was stored.
    const requestId = await storedRequest(user, requester.id, newEmail);
    await enterDispute();
    await expect(approve(requestId, approver.id, newEmail)).resolves.toEqual({ status });
    await expectUnchanged(user, session.id);
    await expect(describeAccountForLoginEmailChange(user.id)).resolves.toMatchObject({ dispute: status });

    // At request time.
    await expect(cancelSupportLoginEmailChange({ requestId, actorId: approver.id })).resolves.toEqual({ status: "cancelled" });
    await expect(requestChange(user, requester.id, newEmail)).resolves.toEqual({ status });
  });

  it("backs the one-open-request rule with a partial unique index that closed requests do not count against", async () => {
    const requester = await createAdmin();
    const user = await createUser();
    const requestId = await storedRequest(user, requester.id, syntheticEmail("support-new"));
    const row = (newEmail: string) => ({
      userId: user.id, previousEmail: user.email, newEmail, reason: REASON, verificationNote: NOTE, requestedById: requester.id, expiresAt: new Date(Date.now() + HOUR_MS),
    });
    // A second open row written around the application (a script, say) is refused by the database.
    await expect(getDb().supportLoginEmailChangeRequest.create({ data: row(syntheticEmail("support-direct")) })).rejects.toMatchObject({ code: "P2002" });
    await expect(cancelSupportLoginEmailChange({ requestId, actorId: requester.id })).resolves.toEqual({ status: "cancelled" });
    await expect(getDb().supportLoginEmailChangeRequest.create({ data: row(syntheticEmail("support-direct")) })).resolves.toMatchObject({ userId: user.id });
  });

  it("refuses an account right after the MFA removal tool removed its factor (the real path, not a stand-in audit row)", async () => {
    const requester = await createAdmin();
    const user = await createUser();
    await withFactor(user.id);
    await expect(removeAccountMfaBySupport({
      userId: user.id, actorId: requester.id, confirmation: maskEmailRecipient(user.email), reason: "Owner lost the phone; identity checked on CS-1024.",
    })).resolves.toEqual({ status: "removed" });
    expect(await getDb().userMfaFactor.count({ where: { userId: user.id } })).toBe(0);
    expect(await mfaRemovedAt(user.id)).toBeInstanceOf(Date);

    await expect(describeAccountForLoginEmailChange(user.id)).resolves.toMatchObject({ hasMfaFactor: false, dispute: "recent_mfa_removal" });
    await expect(requestChange(user, requester.id, syntheticEmail("support-new"))).resolves.toEqual({ status: "recent_mfa_removal" });
    expect(await getDb().supportLoginEmailChangeRequest.count({ where: { userId: user.id } })).toBe(0);
  });

  it("refuses an account right after a security hold release removed its factor (the real path)", async () => {
    const requester = await createAdmin();
    const user = await createUser({ status: ACCOUNT_SECURITY_HOLD_STATUS });
    await withFactor(user.id);
    await expect(releaseAccountSecurityHold({ userId: user.id, actorId: requester.id, removeMfaFactor: true })).resolves.toEqual({ status: "released" });
    expect(await getDb().user.findUniqueOrThrow({ where: { id: user.id } })).toMatchObject({ status: "active" });
    expect(await getDb().userMfaFactor.count({ where: { userId: user.id } })).toBe(0);
    expect(await mfaRemovedAt(user.id)).toBeInstanceOf(Date);

    await expect(describeAccountForLoginEmailChange(user.id)).resolves.toMatchObject({ hasMfaFactor: false, dispute: "recent_mfa_removal" });
    await expect(requestChange(user, requester.id, syntheticEmail("support-new"))).resolves.toEqual({ status: "recent_mfa_removal" });
    expect(await getDb().supportLoginEmailChangeRequest.count({ where: { userId: user.id } })).toBe(0);
  });

  it("does not count an MFA removal older than 7 days or a hold release that removed no factor", async () => {
    const requester = await createAdmin();
    const user = await createUser();
    await supportAudit(user.id, ACCOUNT_MFA_REMOVED_AUDIT_ACTION, { factorRemoved: true }, new Date(Date.now() - 8 * DAY_MS));
    await supportAudit(user.id, ACCOUNT_SECURITY_HOLD_RELEASED_AUDIT_ACTION, { factorsRemoved: 0 });
    await expect(describeAccountForLoginEmailChange(user.id)).resolves.toMatchObject({ dispute: null });
    await storedRequest(user, requester.id, syntheticEmail("support-new"));
  });

  it("refuses at approval when the account moved, gained MFA, or the new address was taken or reserved meanwhile", async () => {
    const requester = await createAdmin();
    const approver = await createAdmin();

    const moved = await createUser();
    const movedEmail = syntheticEmail("support-new");
    const movedRequest = await storedRequest(moved, requester.id, movedEmail);
    await getDb().user.update({ where: { id: moved.id }, data: { email: syntheticEmail("support-moved") } });
    await expect(approve(movedRequest, approver.id, movedEmail)).resolves.toEqual({ status: "account_changed" });
    await expect(listPendingSupportLoginEmailChanges()).resolves.toContainEqual(expect.objectContaining({ id: movedRequest, accountChanged: true }));

    const enrolled = await createUser();
    const enrolledEmail = syntheticEmail("support-new");
    const enrolledRequest = await storedRequest(enrolled, requester.id, enrolledEmail);
    await withFactor(enrolled.id);
    await expect(approve(enrolledRequest, approver.id, enrolledEmail)).resolves.toEqual({ status: "has_mfa" });

    const raced = await createUser();
    const session = await createSession(raced.id);
    const takenEmail = syntheticEmail("support-taken");
    const takenRequest = await storedRequest(raced, requester.id, takenEmail);
    const signup = await getDb().user.create({ data: { name: "Synthetic signup", email: takenEmail, passwordHash: "synthetic-only" } });
    created.userIds.push(signup.id);
    await expect(approve(takenRequest, approver.id, takenEmail)).resolves.toEqual({ status: "email_taken" });
    await expectUnchanged(raced, session.id);

    const reservedEmail = syntheticEmail("support-reserved");
    const reservedTarget = await createUser();
    const reservedRequest = await storedRequest(reservedTarget, requester.id, reservedEmail);
    // Another account moves away from that address and can still restore it.
    const mover = await createUser();
    await createChangeRow(mover.id, reservedEmail, mover.email, { consumed: true });
    await expect(approve(reservedRequest, approver.id, reservedEmail)).resolves.toEqual({ status: "email_taken" });

    // The approver retypes the masked new address; anything else is refused first.
    for (const confirmation of ["", "x***@example.test", reservedEmail]) {
      await expect(approve(reservedRequest, approver.id, reservedEmail, confirmation)).resolves.toEqual({ status: "confirmation_mismatch" });
    }
    await expect(approve(`missing-${randomUUID()}`, approver.id, reservedEmail)).resolves.toEqual({ status: "not_pending" });
    expect(await getDb().auditLog.count({ where: { action: ACCOUNT_LOGIN_EMAIL_CHANGED_BY_SUPPORT_AUDIT_ACTION, actorId: approver.id } })).toBe(0);
  });

  it("tells the approver when the founder's workspace keeps its old address, and still audits the workspace", async () => {
    const requester = await createAdmin();
    const approver = await createAdmin();
    const user = await createUser();
    const vendor = await createFounderVendor(user);
    const newEmail = syntheticEmail("support-new");
    // Another workspace already uses the new address (vendor addresses are not login reservations).
    await createVendor(newEmail);
    const requestId = await storedRequest(user, requester.id, newEmail);

    await expect(approve(requestId, approver.id, newEmail)).resolves.toEqual({ status: "changed", vendorNotSynced: true });
    expect((await getDb().user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe(newEmail);
    expect((await getDb().vendor.findUniqueOrThrow({ where: { id: vendor.id } })).email).toBe(user.email);
    const audit = await getDb().auditLog.findFirstOrThrow({ where: { targetId: user.id, action: ACCOUNT_LOGIN_EMAIL_CHANGED_BY_SUPPORT_AUDIT_ACTION } });
    expect(audit.vendorId).toBe(vendor.id);
    expect(audit.after).toMatchObject({ founderVendorUpdated: false, founderVendorNotSynced: true });
  });

  it("refuses the admin's own account, platform roles, accounts with MFA and accounts that are not active", async () => {
    const admin = await createAdmin();
    const peer = await createUser({ platformRole: "platform_admin" });
    const support = await createUser({ platformRole: "platform_support" });
    const withMfa = await createUser();
    await withFactor(withMfa.id);
    const held = await createUser({ status: ACCOUNT_SECURITY_HOLD_STATUS });
    const suspended = await createUser({ status: "suspended" });

    await expect(requestChange(admin, admin.id, syntheticEmail("support-new"))).resolves.toEqual({ status: "self" });
    for (const target of [peer, support]) await expect(requestChange(target, admin.id, syntheticEmail("support-new"))).resolves.toEqual({ status: "platform_role" });
    await expect(requestChange(withMfa, admin.id, syntheticEmail("support-new"))).resolves.toEqual({ status: "has_mfa" });
    for (const target of [held, suspended]) await expect(requestChange(target, admin.id, syntheticEmail("support-new"))).resolves.toEqual({ status: "not_active" });
    await expect(requestSupportLoginEmailChange({
      userId: `missing-${randomUUID()}`, actorId: admin.id, confirmation: "a***@example.test",
      newEmail: syntheticEmail("support-new"), newEmailRepeat: created.emails.at(-1), reason: REASON, verificationNote: NOTE,
    })).resolves.toEqual({ status: "not_found" });

    expect(await getDb().supportLoginEmailChangeRequest.count({ where: { requestedById: admin.id } })).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it("refuses a wrong confirmation, a missing reason or note, a bad, mistyped, unchanged or taken new address", async () => {
    const admin = await createAdmin();
    const user = await createUser();
    const session = await createSession(user.id);
    const newEmail = syntheticEmail("support-new");
    const other = await createUser();

    for (const confirmation of ["", "x***@example.test", user.email, user.id]) {
      await expect(requestChange(user, admin.id, newEmail, { confirmation })).resolves.toEqual({ status: "confirmation_mismatch" });
    }
    for (const reason of [undefined, "", "   ", "too short", "x".repeat(501), 42]) {
      await expect(requestChange(user, admin.id, newEmail, { reason })).resolves.toEqual({ status: "invalid_reason" });
    }
    for (const verificationNote of [undefined, "", "CS-1", "x".repeat(501)]) {
      await expect(requestChange(user, admin.id, newEmail, { verificationNote })).resolves.toEqual({ status: "invalid_note" });
    }
    for (const value of [undefined, "", "not-an-email", 42]) {
      await expect(requestChange(user, admin.id, newEmail, { newEmail: value })).resolves.toEqual({ status: "invalid_email" });
    }
    for (const newEmailRepeat of [undefined, "", syntheticEmail("support-typo")]) {
      await expect(requestChange(user, admin.id, newEmail, { newEmailRepeat })).resolves.toEqual({ status: "email_mismatch" });
    }
    await expect(requestChange(user, admin.id, user.email.toUpperCase())).resolves.toEqual({ status: "same_email" });
    await expect(requestChange(user, admin.id, other.email)).resolves.toEqual({ status: "email_taken" });

    await expectUnchanged(user, session.id);
    expect(await getDb().supportLoginEmailChangeRequest.count({ where: { userId: user.id } })).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it("keeps the request and the change, and audits each notice that could not be sent, without an address", async () => {
    const requester = await createAdmin();
    const approver = await createAdmin();
    const user = await createUser();
    const newEmail = syntheticEmail("support-new");
    providerFails = true;
    const requestId = await storedRequest(user, requester.id, newEmail);
    // The approver sees that the owner was not told (review MINOR-2).
    expect(await getDb().supportLoginEmailChangeRequest.findUniqueOrThrow({ where: { id: requestId } })).toMatchObject({ requestNoticeSentAt: null, requestNoticeFailedAt: expect.any(Date) });
    await expect(listPendingSupportLoginEmailChanges()).resolves.toContainEqual(expect.objectContaining({ id: requestId, noticeStatus: "failed" }));
    await expect(approve(requestId, approver.id, newEmail)).resolves.toEqual({ status: "changed", vendorNotSynced: false });
    expect((await getDb().user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe(newEmail);
    const requested = await getDb().auditLog.findFirstOrThrow({ where: { targetId: user.id, action: ACCOUNT_LOGIN_EMAIL_SUPPORT_REQUESTED_AUDIT_ACTION } });
    const changed = await getDb().auditLog.findFirstOrThrow({ where: { targetId: user.id, action: ACCOUNT_LOGIN_EMAIL_CHANGED_BY_SUPPORT_AUDIT_ACTION } });
    const failed = await getDb().auditLog.findMany({ where: { targetId: user.id, action: ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTICE_FAILED_AUDIT_ACTION }, orderBy: { createdAt: "asc" } });
    expect(failed.map((entry) => [entry.actorId, (entry.after as { notice: string; auditId: string }).notice, (entry.after as { auditId: string }).auditId])).toEqual([
      [requester.id, "requested", requested.id],
      [approver.id, "previous", changed.id],
      [approver.id, "new", changed.id],
    ]);
    for (const entry of failed) expect(entry.after).toMatchObject({ errorCode: expect.any(String) });
    expect(JSON.stringify(failed)).not.toContain(user.email);
    expect(JSON.stringify(failed)).not.toContain(newEmail);
  });

  it("finds an account by its normalized login email, audits every lookup without the address, and describes it masked", async () => {
    const admin = await createAdmin();
    const user = await createUser();
    const meta = { actorId: admin.id, ipAddress: "203.0.113.7", userAgent: "synthetic-agent" };
    await expect(lookupAccountForLoginEmailChange({ ...meta, email: `  ${user.email.toUpperCase()} ` })).resolves.toBe(user.id);
    const missing = `nobody-${randomUUID()}@example.test`;
    await expect(lookupAccountForLoginEmailChange({ ...meta, email: missing })).resolves.toBeNull();
    for (const value of [undefined, "not-an-email"]) await expect(lookupAccountForLoginEmailChange({ ...meta, email: value })).resolves.toBeNull();

    const audits = await getDb().auditLog.findMany({ where: { actorId: admin.id, action: ACCOUNT_LOGIN_EMAIL_SUPPORT_LOOKUP_AUDIT_ACTION } });
    expect(audits).toHaveLength(4);
    expect(audits.filter((audit) => audit.targetId === user.id)).toEqual([
      expect.objectContaining({ actorLabel: "platform_admin", targetType: "User", after: { result: "found" }, ipAddress: "203.0.113.7" }),
    ]);
    for (const audit of audits.filter((entry) => entry.targetId === null)) expect(audit.after).toEqual({ result: "not_found" });
    const serialized = JSON.stringify(audits).toLowerCase();
    expect(serialized).not.toContain(user.email);
    expect(serialized).not.toContain(missing);

    const described = await describeAccountForLoginEmailChange(user.id);
    expect(described).toEqual({
      userId: user.id, maskedEmail: maskEmailRecipient(user.email), status: "active", hasMfaFactor: false, isPlatformAdmin: false, dispute: null, hasOpenRequest: false,
    });
    expect(JSON.stringify(described)).not.toContain(user.email);
    await expect(describeAccountForLoginEmailChange(admin.id)).resolves.toMatchObject({ isPlatformAdmin: true, hasMfaFactor: true });
    await expect(describeAccountForLoginEmailChange(`missing-${randomUUID()}`)).resolves.toBeNull();
  });

  it("refuses an approval within 30 minutes of the request, shows the earliest approval time, and approves once it has passed", async () => {
    const requester = await createAdmin();
    const approver = await createAdmin();
    const user = await createUser();
    const session = await createSession(user.id);
    const newEmail = syntheticEmail("support-new");
    const requested = await requestChange(user, requester.id, newEmail);
    expect(requested).toMatchObject({ status: "requested" });
    const requestId = requested.requestId!;

    // The database refuses an early approval written around the application too.
    await expect(getDb().supportLoginEmailChangeRequest.update({ where: { id: requestId }, data: { approvedAt: new Date(), approvedById: approver.id } })).rejects.toThrow();

    // 29 minutes in: one minute left, and the pending list says when.
    await ageRequest(requestId, 29);
    await expect(approve(requestId, approver.id, newEmail)).resolves.toEqual({ status: "too_early", waitMinutes: 1 });
    const row = await getDb().supportLoginEmailChangeRequest.findUniqueOrThrow({ where: { id: requestId } });
    const earliest = new Date(row.createdAt.getTime() + ACCOUNT_LOGIN_EMAIL_SUPPORT_MIN_WAIT_MINUTES * 60_000);
    await expect(listPendingSupportLoginEmailChanges()).resolves.toContainEqual(expect.objectContaining({ id: requestId, earliestApprovalAt: earliest, waitMinutes: 1 }));
    await expectUnchanged(user, session.id);
    expect(row).toMatchObject({ approvedAt: null, approvedById: null, cancelledAt: null });

    // Once the 30 minutes have passed the second admin can approve.
    await ageRequest(requestId);
    await expect(listPendingSupportLoginEmailChanges()).resolves.toContainEqual(expect.objectContaining({ id: requestId, waitMinutes: 0 }));
    await expect(approve(requestId, approver.id, newEmail)).resolves.toEqual({ status: "changed", vendorNotSynced: false });
    expect((await getDb().user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe(newEmail);
    const approved = await getDb().supportLoginEmailChangeRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(approved.approvedAt!.getTime() - approved.createdAt.getTime()).toBeGreaterThanOrEqual(ACCOUNT_LOGIN_EMAIL_SUPPORT_MIN_WAIT_MINUTES * 60_000);
  });

  it("lets the database refuse an approval written after the request expired", async () => {
    const requester = await createAdmin();
    const approver = await createAdmin();
    const user = await createUser();
    // Times after the migration's cutoff (requests from before it are exempt), so the CHECK applies.
    const createdAt = new Date(Date.now() + MINUTE_MS);
    const request = await getDb().supportLoginEmailChangeRequest.create({
      data: {
        userId: user.id, previousEmail: user.email, newEmail: syntheticEmail("support-new"), reason: REASON, verificationNote: NOTE, requestedById: requester.id,
        createdAt, expiresAt: new Date(createdAt.getTime() + 50 * MINUTE_MS),
      },
    });
    const approveAt = (minutes: number) => getDb().supportLoginEmailChangeRequest.update({
      where: { id: request.id }, data: { approvedAt: new Date(createdAt.getTime() + minutes * MINUTE_MS), approvedById: approver.id },
    });
    await expect(approveAt(29)).rejects.toThrow();
    await expect(approveAt(50)).rejects.toThrow();
    // Inside the window (30 minutes after the request, before it expires) the same write is allowed.
    await expect(approveAt(40)).resolves.toMatchObject({ approvedById: approver.id });
  });

  it("shows the approver when a request has no notice record", async () => {
    const requester = await createAdmin();
    const user = await createUser();
    const row = await getDb().supportLoginEmailChangeRequest.create({
      data: {
        userId: user.id, previousEmail: user.email, newEmail: syntheticEmail("support-new"), reason: REASON, verificationNote: NOTE, requestedById: requester.id,
        expiresAt: new Date(Date.now() + HOUR_MS),
      },
    });
    await expect(listPendingSupportLoginEmailChanges()).resolves.toContainEqual(expect.objectContaining({ id: row.id, noticeStatus: "unknown" }));
  });

  it("validates the approval-window CHECK in the migration even when an older request was approved within 30 minutes (migration replay)", async () => {
    const add = /DO \$\$\nDECLARE[\s\S]*?END\n\$\$;/u.exec(MFA_REMOVED_AT_MIGRATION_SQL)?.[0];
    const validate = /ALTER TABLE "SupportLoginEmailChangeRequest" VALIDATE CONSTRAINT[^;]*;/u.exec(MFA_REMOVED_AT_MIGRATION_SQL)?.[0];
    expect(add).toContain("SupportLoginEmailChangeRequest_approval_window_check");
    expect(validate).toBeDefined();
    const requester = await createAdmin();
    const approver = await createAdmin();
    const oldUser = await createUser();
    const newUser = await createUser();
    const rollback = new Error("rollback the replay");
    await expect(getDb().$transaction(async (tx) => {
      // As before the migration: no CHECK, and a request approved one minute after it was stored (staging QA).
      await tx.$executeRawUnsafe(`ALTER TABLE "SupportLoginEmailChangeRequest" DROP CONSTRAINT "SupportLoginEmailChangeRequest_approval_window_check"`);
      const oldCreatedAt = new Date(Date.now() - 2 * HOUR_MS);
      await tx.supportLoginEmailChangeRequest.create({
        data: {
          userId: oldUser.id, previousEmail: oldUser.email, newEmail: syntheticEmail("support-old"), reason: REASON, verificationNote: NOTE, requestedById: requester.id,
          createdAt: oldCreatedAt, expiresAt: new Date(oldCreatedAt.getTime() + DAY_MS),
          approvedAt: new Date(oldCreatedAt.getTime() + MINUTE_MS), approvedById: approver.id,
        },
      });
      // The migration's statements: the constraint is added and validated without tripping over that row.
      await tx.$executeRawUnsafe(add!);
      await tx.$executeRawUnsafe(validate!);
      const state = await tx.$queryRaw<Array<{ validated: boolean }>>`
        SELECT convalidated AS validated FROM pg_constraint
        WHERE conname = 'SupportLoginEmailChangeRequest_approval_window_check' AND conrelid = '"SupportLoginEmailChangeRequest"'::regclass`;
      expect(state).toEqual([{ validated: true }]);
      // The old row can still be updated (a later masking batch, say).
      await tx.supportLoginEmailChangeRequest.updateMany({ where: { userId: oldUser.id }, data: { reason: `${REASON} (masked)` } });
      // A request stored after the migration is still checked.
      const createdAt = new Date(Date.now() + MINUTE_MS);
      const fresh = await tx.supportLoginEmailChangeRequest.create({
        data: {
          userId: newUser.id, previousEmail: newUser.email, newEmail: syntheticEmail("support-new"), reason: REASON, verificationNote: NOTE, requestedById: requester.id,
          createdAt, expiresAt: new Date(createdAt.getTime() + DAY_MS),
        },
      });
      await tx.$executeRawUnsafe("SAVEPOINT early_approval");
      await expect(tx.$executeRaw`UPDATE "SupportLoginEmailChangeRequest" SET "approvedAt" = ${new Date(createdAt.getTime() + MINUTE_MS)}, "approvedById" = ${approver.id} WHERE "id" = ${fresh.id}`).rejects.toThrow();
      await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT early_approval");
      throw rollback;
    }, { timeout: 30_000 })).rejects.toBe(rollback);
    // Everything above was rolled back: the migrated constraint is in place again.
    const after = await getDb().$queryRaw<Array<{ validated: boolean }>>`
      SELECT convalidated AS validated FROM pg_constraint
      WHERE conname = 'SupportLoginEmailChangeRequest_approval_window_check' AND conrelid = '"SupportLoginEmailChangeRequest"'::regclass`;
    expect(after).toEqual([{ validated: true }]);
  });

  it("masks addresses typed into the reason or note before other admins see the pending list (the audit keeps the text)", async () => {
    const requester = await createAdmin();
    const user = await createUser();
    const typed = `contact-${randomUUID()}@example.test`;
    const result = await requestChange(user, requester.id, syntheticEmail("support-new"), {
      reason: `Owner wrote from ${typed}. Old domain expired.`,
      verificationNote: `Ticket CS-1024, reply-to: ${typed.toUpperCase()}`,
    });
    expect(result).toMatchObject({ status: "requested" });
    const pending = (await listPendingSupportLoginEmailChanges()).find((entry) => entry.id === result.requestId);
    expect(pending).toBeDefined();
    expect(pending!.reason).toBe(`Owner wrote from ${maskEmailRecipient(typed)}. Old domain expired.`);
    expect(pending!.verificationNote).toBe(`Ticket CS-1024, reply-to: ${maskEmailRecipient(typed)}`);
    expect(JSON.stringify(pending).toLowerCase()).not.toContain(typed);
    const audit = await getDb().auditLog.findFirstOrThrow({ where: { targetId: user.id, action: ACCOUNT_LOGIN_EMAIL_SUPPORT_REQUESTED_AUDIT_ACTION } });
    expect(audit.after).toMatchObject({ reason: `Owner wrote from ${typed}. Old domain expired.` });
  });

  it("stamps mfaRemovedAt (in UTC) when an operator deletes a factor by hand without the audit entry, and refuses the account for 7 days", async () => {
    const requester = await createAdmin();
    const approver = await createAdmin();
    const user = await createUser();
    await withFactor(user.id);
    expect(await mfaRemovedAt(user.id)).toBeNull();

    // A manual deletion in a session whose time zone is not UTC, and no mfa_admin_reset entry.
    const before = Date.now();
    await getDb().$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL TIME ZONE 'Asia/Taipei'`;
      await tx.$executeRaw`DELETE FROM "UserMfaFactor" WHERE "userId" = ${user.id}`;
    });
    const stamped = await mfaRemovedAt(user.id);
    expect(stamped).toBeInstanceOf(Date);
    expect(Math.abs(stamped!.getTime() - before)).toBeLessThan(60_000);
    expect(await getDb().auditLog.count({ where: { targetId: user.id } })).toBe(0);

    await expect(describeAccountForLoginEmailChange(user.id)).resolves.toMatchObject({ hasMfaFactor: false, dispute: "recent_mfa_removal" });
    await expect(requestChange(user, requester.id, syntheticEmail("support-new"))).resolves.toEqual({ status: "recent_mfa_removal" });

    // A factor deleted after the request was stored: refused at approval.
    const later = await createUser();
    const laterSession = await createSession(later.id);
    const laterEmail = syntheticEmail("support-new");
    const requestId = await storedRequest(later, requester.id, laterEmail);
    await withFactor(later.id);
    await getDb().userMfaFactor.deleteMany({ where: { userId: later.id } });
    expect(await mfaRemovedAt(later.id)).toBeInstanceOf(Date);
    await expect(approve(requestId, approver.id, laterEmail)).resolves.toEqual({ status: "recent_mfa_removal" });
    await expectUnchanged(later, laterSession.id);

    // Older than 7 days: no longer a dispute.
    await getDb().user.update({ where: { id: user.id }, data: { mfaRemovedAt: new Date(Date.now() - 8 * DAY_MS) } });
    await expect(describeAccountForLoginEmailChange(user.id)).resolves.toMatchObject({ dispute: null });
    await storedRequest(user, requester.id, syntheticEmail("support-new"));
  });

  it("stamps the account in the schema of the factor table that fired the trigger, whatever the caller's search_path", async () => {
    // CI deploys the migrations into wp18_ci / wp17_ci, not public (A10-01 recheck BLOCKER-1).
    const [fn] = await getDb().$queryRaw<Array<{ config: string[] | null; source: string; schema: string }>>`
      SELECT p.proconfig AS config, p.prosrc AS source, n.nspname AS schema
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.proname = 'mark_user_mfa_removed' AND n.nspname = current_schema()`;
    expect(fn).toBeDefined();
    expect(fn!.config).toEqual(["search_path=pg_catalog, pg_temp"]);
    expect(fn!.source).not.toMatch(/public/u);
    expect(fn!.source).toContain("TG_TABLE_SCHEMA");
    expect(fn!.schema).toMatch(/^[a-z0-9_]+$/u);
    expect(MFA_REMOVED_AT_MIGRATION_SQL).not.toMatch(/\bpublic\./u);

    const user = await createUser();
    const probe = `a10_probe_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const home = `"${fn!.schema}"`;
    const rollback = new Error("rollback the probe schema");
    await expect(getDb().$transaction(async (tx) => {
      // A second schema holding its own "User" and "UserMfaFactor", wired to the same function.
      await tx.$executeRawUnsafe(`CREATE SCHEMA "${probe}"`);
      await tx.$executeRawUnsafe(`CREATE TABLE "${probe}"."User" ("id" TEXT PRIMARY KEY, "mfaRemovedAt" TIMESTAMP(3))`);
      await tx.$executeRawUnsafe(`CREATE TABLE "${probe}"."UserMfaFactor" ("userId" TEXT NOT NULL)`);
      await tx.$executeRawUnsafe(`CREATE TRIGGER probe_marks AFTER DELETE ON "${probe}"."UserMfaFactor" FOR EACH ROW EXECUTE FUNCTION ${home}.mark_user_mfa_removed()`);
      await tx.$executeRawUnsafe(`INSERT INTO "${probe}"."User" ("id") VALUES ($1)`, user.id);
      await tx.$executeRawUnsafe(`INSERT INTO "${probe}"."UserMfaFactor" ("userId") VALUES ($1)`, user.id);
      // The caller's search_path names neither schema.
      await tx.$executeRawUnsafe("SET LOCAL search_path = pg_catalog");
      await tx.$executeRawUnsafe(`DELETE FROM "${probe}"."UserMfaFactor" WHERE "userId" = $1`, user.id);
      const rows = await tx.$queryRawUnsafe<Array<{ probe: Date | null; home: Date | null }>>(
        `SELECT (SELECT "mfaRemovedAt" FROM "${probe}"."User" WHERE "id" = $1) AS probe,
                (SELECT "mfaRemovedAt" FROM ${home}."User" WHERE "id" = $1) AS home`,
        user.id,
      );
      expect(rows[0]!.probe).toBeInstanceOf(Date);
      expect(rows[0]!.home).toBeNull();
      throw rollback;
    }, { timeout: 30_000 })).rejects.toBe(rollback);
    expect(await mfaRemovedAt(user.id)).toBeNull();
  });

  it("still deletes an account that has a factor (the cascade leaves the trigger nothing to stamp)", async () => {
    const user = await createUser();
    await withFactor(user.id);
    await getDb().user.delete({ where: { id: user.id } });
    expect(await getDb().user.findUnique({ where: { id: user.id } })).toBeNull();
    expect(await getDb().userMfaFactor.count({ where: { userId: user.id } })).toBe(0);
  });

  it("backfills mfaRemovedAt only for accounts that once enrolled a factor and have none now (migration replay)", async () => {
    const backfill = /UPDATE "User" AS u[\s\S]*?;/u.exec(MFA_REMOVED_AT_MIGRATION_SQL)?.[0];
    expect(backfill).toBeDefined();
    const enrolledThenRemoved = await createUser();
    const enrolledStillHas = await createUser();
    await withFactor(enrolledStillHas.id);
    const neverEnrolled = await createUser();
    const alreadyStamped = await createUser();
    const oldStamp = new Date(Date.now() - 30 * DAY_MS);
    await getDb().user.update({ where: { id: alreadyStamped.id }, data: { mfaRemovedAt: oldStamp } });
    for (const user of [enrolledThenRemoved, enrolledStillHas, alreadyStamped]) {
      await getDb().auditLog.create({ data: { actorId: user.id, actorLabel: "owner", action: "mfa_enabled", targetType: "UserMfaFactor", targetId: user.id } });
    }
    // Limited to this test's accounts; the statement itself is the migration's.
    const ids = [enrolledThenRemoved, enrolledStillHas, neverEnrolled, alreadyStamped].map((user) => user.id);
    const before = Date.now();
    await expect(getDb().$executeRawUnsafe(`${backfill!.replace(/;$/u, "")} AND u."id" = ANY($1::text[])`, ids)).resolves.toBe(1);

    const stamped = await mfaRemovedAt(enrolledThenRemoved.id);
    expect(Math.abs(stamped!.getTime() - before)).toBeLessThan(60_000);
    expect(await mfaRemovedAt(enrolledStillHas.id)).toBeNull();
    expect(await mfaRemovedAt(neverEnrolled.id)).toBeNull();
    expect(await mfaRemovedAt(alreadyStamped.id)).toEqual(oldStamp);
    await expect(describeAccountForLoginEmailChange(enrolledThenRemoved.id)).resolves.toMatchObject({ dispute: "recent_mfa_removal" });
  });
});
