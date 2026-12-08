import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers({ "user-agent": "synthetic-agent" })),
  cookies: vi.fn(async () => ({ get: () => undefined, set: vi.fn(), delete: vi.fn() })),
}));

import { accountRateLimitKeyHash } from "@/lib/account-rate-limit";
import {
  ACCOUNT_LOGIN_EMAIL_CHANGED_BY_SUPPORT_AUDIT_ACTION,
  ACCOUNT_LOGIN_EMAIL_SUPPORT_LOOKUP_AUDIT_ACTION,
  ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTICE_FAILED_AUDIT_ACTION,
  changeAccountLoginEmailBySupport,
  describeAccountForLoginEmailChange,
  lookupAccountForLoginEmailChange,
} from "@/lib/account-login-email-support";
import { ACCOUNT_SECURITY_HOLD_STATUS } from "@/lib/account-security-hold";
import { authenticateUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { maskEmailRecipient } from "@/lib/email-delivery-pii";
import { hashPasswordAsync, isUnusablePasswordHash } from "@/lib/password";
import { consumePasswordResetToken, createPasswordResetToken, sendPasswordResetLink } from "@/lib/password-reset";

/**
 * A9-02 support login email change against PostgreSQL: only a platform admin
 * with a factor, only for an active account without a platform role or MFA
 * other than the admin's own, only with the masked address retyped, the new
 * address typed twice, a reason and a ticket note; never to an address
 * another account uses or has reserved. The change disables the password,
 * ends every session, reset link, pending change and revert link, audits
 * without addresses and notifies both mailboxes without a link. Synthetic
 * data only; the Resend provider is a stubbed `fetch`.
 */
const created = { userIds: [] as string[], vendorIds: [] as string[], emails: [] as string[] };
const REASON = "Company domain expired; owner cannot receive mail any more.";
const NOTE = "Ticket CS-1024; matched beta agreement signer and last invoice.";
const PASSWORD = "Synthetic-Owner-Passphrase-2026";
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
  return getDb().userSession.create({ data: { userId, tokenHash: createHash("sha256").update(randomUUID()).digest("hex"), expiresAt: new Date(Date.now() + 60 * 60_000) } });
}

async function createFounderVendor(owner: { id: string; email: string }) {
  const vendor = await getDb().vendor.create({ data: { name: "Synthetic vendor", slug: `support-email-${randomUUID()}`, email: owner.email } });
  created.vendorIds.push(vendor.id);
  await getDb().vendorMember.create({ data: { vendorId: vendor.id, userId: owner.id, role: "owner", status: "active" } });
  return vendor;
}

function hash() {
  return createHash("sha256").update(randomUUID()).digest("hex");
}

/** A stored email change row; `consumed` opens a revert window that reserves `previousEmail`. */
async function createChangeRow(userId: string, previousEmail: string, newEmail: string, options: { consumed?: boolean } = {}) {
  const now = new Date();
  return getDb().userEmailChangeRequest.create({
    data: {
      userId,
      previousEmail,
      newEmail,
      tokenHash: hash(),
      expiresAt: new Date(now.getTime() + 60 * 60_000),
      revertTokenHash: hash(),
      revertExpiresAt: new Date(now.getTime() + (options.consumed ? 7 * 24 : 1) * 60 * 60_000),
      consumedAt: options.consumed ? now : null,
      verifiedBy: "email_code",
    },
  });
}

type Overrides = { confirmation?: string; newEmail?: unknown; newEmailRepeat?: unknown; reason?: unknown; verificationNote?: unknown };

function change(target: { id: string; email: string }, actorId: string, newEmail: string, overrides: Overrides = {}) {
  return changeAccountLoginEmailBySupport({
    userId: target.id,
    actorId,
    confirmation: overrides.confirmation ?? maskEmailRecipient(target.email),
    newEmail: "newEmail" in overrides ? overrides.newEmail : newEmail,
    newEmailRepeat: "newEmailRepeat" in overrides ? overrides.newEmailRepeat : newEmail,
    reason: "reason" in overrides ? overrides.reason : REASON,
    verificationNote: "verificationNote" in overrides ? overrides.verificationNote : NOTE,
  });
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
  await db.vendor.deleteMany({ where: { id: { in: vendorIds } } });
  // Factors, sessions, reset tokens and change requests cascade with the user.
  await db.user.deleteMany({ where: { id: { in: ids } } });
});

describe("support login email change (PostgreSQL)", () => {
  it("moves the account to the new address, disables the password, ends every session and link, audits and notifies both mailboxes without a link", async () => {
    const admin = await createAdmin();
    const user = await createUser({ passwordHash: await hashPasswordAsync(PASSWORD) });
    const previousEmail = user.email;
    const newEmail = syntheticEmail("support-new");
    const vendor = await createFounderVendor(user);
    const sessions = [await createSession(user.id), await createSession(user.id)];
    await createPasswordResetToken({ email: previousEmail });
    // A pending change of the owner's own and an older completed one whose revert link is still usable.
    const older = await createChangeRow(user.id, syntheticEmail("support-older"), previousEmail, { consumed: true });
    const pending = await createChangeRow(user.id, previousEmail, syntheticEmail("support-pending"));
    const bystander = await createUser();
    const bystanderSession = await createSession(bystander.id);

    await expect(changeAccountLoginEmailBySupport({
      userId: user.id,
      actorId: admin.id,
      confirmation: `  ${maskEmailRecipient(previousEmail).toUpperCase()} `,
      newEmail: `  ${newEmail.toUpperCase()} `,
      newEmailRepeat: newEmail,
      reason: `  ${REASON}  `,
      verificationNote: NOTE,
      ipAddress: "203.0.113.7",
      userAgent: "synthetic-agent",
    })).resolves.toEqual({ status: "changed" });

    const after = await getDb().user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after).toMatchObject({ email: newEmail, emailVerifiedAt: null, status: "active" });
    expect(isUnusablePasswordHash(after.passwordHash)).toBe(true);
    await expect(authenticateUser(previousEmail, PASSWORD)).resolves.toBeNull();
    await expect(authenticateUser(newEmail, PASSWORD)).resolves.toBeNull();
    for (const session of sessions) expect((await getDb().userSession.findUniqueOrThrow({ where: { id: session.id } })).revokedAt).toBeInstanceOf(Date);
    expect(await getDb().passwordResetToken.count({ where: { userId: user.id, usedAt: null } })).toBe(0);
    expect((await getDb().userEmailChangeRequest.findUniqueOrThrow({ where: { id: pending.id } })).revokedAt).toBeInstanceOf(Date);
    for (const row of [older, pending]) expect((await getDb().userEmailChangeRequest.findUniqueOrThrow({ where: { id: row.id } })).revertRevokedAt).toBeInstanceOf(Date);
    // The founder's workspace follows, as with a self-service change.
    expect((await getDb().vendor.findUniqueOrThrow({ where: { id: vendor.id } })).email).toBe(newEmail);

    const audit = await getDb().auditLog.findFirstOrThrow({ where: { targetId: user.id, action: ACCOUNT_LOGIN_EMAIL_CHANGED_BY_SUPPORT_AUDIT_ACTION } });
    expect(audit).toMatchObject({ actorId: admin.id, actorLabel: "platform_admin", vendorId: vendor.id, targetType: "User", ipAddress: "203.0.113.7", userAgent: "synthetic-agent" });
    expect(audit.after).toEqual({
      reason: REASON,
      verificationNote: NOTE,
      sessionsRevoked: 2,
      resetLinksRevoked: 1,
      pendingCancelled: 1,
      revertLinksRevoked: 2,
      founderVendorUpdated: true,
      loginCredentialDisabled: true,
      loginVerificationCleared: true,
    });
    const serialized = JSON.stringify(audit).toLowerCase();
    expect(serialized).not.toContain(previousEmail);
    expect(serialized).not.toContain(newEmail);
    expect(serialized).not.toContain("synthetic-support-email-secret");

    // One notice to each mailbox, neither with a link; the old one names the new address only masked.
    expect(sent.map((mail) => mail.to).sort()).toEqual([newEmail, previousEmail].sort());
    const previousNotice = sent.find((mail) => mail.to === previousEmail)!;
    expect(previousNotice.text).toContain(`已依客服程序更換為 ${maskEmailRecipient(newEmail)}`);
    expect(previousNotice.text).toContain("若不是你申請的，請立即聯絡客服");
    expect(`${previousNotice.text}${previousNotice.html}`).not.toContain(newEmail);
    const newNotice = sent.find((mail) => mail.to === newEmail)!;
    expect(newNotice.text).toContain("請到登入頁使用「忘記密碼」設定新密碼");
    for (const mail of [previousNotice, newNotice]) {
      expect(mail.text).not.toMatch(/https?:\/\//u);
      expect(mail.html).not.toMatch(/<a\s|https?:\/\//u);
    }
    expect(await getDb().auditLog.count({ where: { targetId: user.id, action: ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTICE_FAILED_AUDIT_ACTION } })).toBe(0);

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
  // Three password hashes (scrypt) on top of the database work.
  }, 30_000);

  it("refuses an address another account uses or has reserved, and changes nothing", async () => {
    const admin = await createAdmin();
    const user = await createUser();
    const session = await createSession(user.id);
    const other = await createUser();
    // Another account moved away from `reserved` and can still restore it.
    const reserved = syntheticEmail("support-reserved");
    const mover = await createUser();
    await createChangeRow(mover.id, reserved, mover.email, { consumed: true });

    await expect(change(user, admin.id, other.email)).resolves.toEqual({ status: "email_taken" });
    await expect(change(user, admin.id, other.email.toUpperCase())).resolves.toEqual({ status: "email_taken" });
    await expect(change(user, admin.id, reserved)).resolves.toEqual({ status: "email_taken" });
    await expectUnchanged(user, session.id);
    expect((await getDb().user.findUniqueOrThrow({ where: { id: other.id } })).email).toBe(other.email);
    expect(sent).toHaveLength(0);
  });

  it("refuses an acting account that is not a platform admin with a factor, such as a merchant owner", async () => {
    const owner = await createUser();
    await createFounderVendor(owner);
    const adminWithoutFactor = await createUser({ platformRole: "platform_admin" });
    const suspendedAdmin = await createUser({ platformRole: "platform_admin", status: "suspended" });
    await withFactor(suspendedAdmin.id);
    const user = await createUser();
    const session = await createSession(user.id);

    for (const actor of [owner, adminWithoutFactor, suspendedAdmin]) {
      await expect(change(user, actor.id, syntheticEmail("support-new"))).resolves.toEqual({ status: "actor_not_allowed" });
    }
    await expect(change(user, `missing-${randomUUID()}`, syntheticEmail("support-new"))).resolves.toEqual({ status: "actor_not_allowed" });
    await expectUnchanged(user, session.id);
    expect(sent).toHaveLength(0);
  });

  it("refuses the admin's own account, platform roles, accounts with MFA and accounts that are not active", async () => {
    const admin = await createAdmin();
    const peer = await createUser({ platformRole: "platform_admin" });
    const support = await createUser({ platformRole: "platform_support" });
    const withMfa = await createUser();
    await withFactor(withMfa.id);
    const held = await createUser({ status: ACCOUNT_SECURITY_HOLD_STATUS });
    const suspended = await createUser({ status: "suspended" });

    await expect(change(admin, admin.id, syntheticEmail("support-new"))).resolves.toEqual({ status: "self" });
    for (const target of [peer, support]) await expect(change(target, admin.id, syntheticEmail("support-new"))).resolves.toEqual({ status: "platform_role" });
    await expect(change(withMfa, admin.id, syntheticEmail("support-new"))).resolves.toEqual({ status: "has_mfa" });
    for (const target of [held, suspended]) await expect(change(target, admin.id, syntheticEmail("support-new"))).resolves.toEqual({ status: "not_active" });
    await expect(changeAccountLoginEmailBySupport({
      userId: `missing-${randomUUID()}`, actorId: admin.id, confirmation: "a***@example.test",
      newEmail: syntheticEmail("support-new"), newEmailRepeat: created.emails.at(-1), reason: REASON, verificationNote: NOTE,
    })).resolves.toEqual({ status: "not_found" });

    for (const target of [admin, peer, support, withMfa, held, suspended]) {
      expect((await getDb().user.findUniqueOrThrow({ where: { id: target.id } })).email).toBe(target.email);
    }
    expect(await getDb().auditLog.count({ where: { action: ACCOUNT_LOGIN_EMAIL_CHANGED_BY_SUPPORT_AUDIT_ACTION, actorId: admin.id } })).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it("refuses a wrong confirmation, a missing reason or note, and a bad, mistyped or unchanged new address", async () => {
    const admin = await createAdmin();
    const user = await createUser();
    const session = await createSession(user.id);
    const newEmail = syntheticEmail("support-new");

    for (const confirmation of ["", "x***@example.test", user.email, user.id]) {
      await expect(change(user, admin.id, newEmail, { confirmation })).resolves.toEqual({ status: "confirmation_mismatch" });
    }
    for (const reason of [undefined, "", "   ", "too short", "x".repeat(501), 42]) {
      await expect(change(user, admin.id, newEmail, { reason })).resolves.toEqual({ status: "invalid_reason" });
    }
    for (const verificationNote of [undefined, "", "CS-1", "x".repeat(501)]) {
      await expect(change(user, admin.id, newEmail, { verificationNote })).resolves.toEqual({ status: "invalid_note" });
    }
    for (const value of [undefined, "", "not-an-email", 42]) {
      await expect(change(user, admin.id, newEmail, { newEmail: value })).resolves.toEqual({ status: "invalid_email" });
    }
    for (const newEmailRepeat of [undefined, "", syntheticEmail("support-typo")]) {
      await expect(change(user, admin.id, newEmail, { newEmailRepeat })).resolves.toEqual({ status: "email_mismatch" });
    }
    await expect(change(user, admin.id, user.email.toUpperCase())).resolves.toEqual({ status: "same_email" });

    await expectUnchanged(user, session.id);
    expect(sent).toHaveLength(0);
  });

  it("keeps the change and audits each notice that could not be sent, without an address", async () => {
    const admin = await createAdmin();
    const user = await createUser();
    const newEmail = syntheticEmail("support-new");
    providerFails = true;
    await expect(change(user, admin.id, newEmail)).resolves.toEqual({ status: "changed" });
    expect((await getDb().user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe(newEmail);
    const changed = await getDb().auditLog.findFirstOrThrow({ where: { targetId: user.id, action: ACCOUNT_LOGIN_EMAIL_CHANGED_BY_SUPPORT_AUDIT_ACTION } });
    const failed = await getDb().auditLog.findMany({ where: { targetId: user.id, action: ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTICE_FAILED_AUDIT_ACTION } });
    expect(failed.map((entry) => (entry.after as { notice: string }).notice).sort()).toEqual(["new", "previous"]);
    for (const entry of failed) {
      expect(entry).toMatchObject({ actorId: admin.id, targetType: "User" });
      expect(entry.after).toMatchObject({ changeAuditId: changed.id, errorCode: expect.any(String) });
    }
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
    expect(described).toEqual({ userId: user.id, maskedEmail: maskEmailRecipient(user.email), status: "active", hasMfaFactor: false, isPlatformAdmin: false });
    expect(JSON.stringify(described)).not.toContain(user.email);
    await expect(describeAccountForLoginEmailChange(admin.id)).resolves.toMatchObject({ isPlatformAdmin: true, hasMfaFactor: true });
    await expect(describeAccountForLoginEmailChange(`missing-${randomUUID()}`)).resolves.toBeNull();
  });
});
