import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers({ "user-agent": "synthetic-agent" })),
  cookies: vi.fn(async () => ({ get: () => undefined, set: vi.fn(), delete: vi.fn() })),
}));

import { confirmAccountEmailChange, processAccountEmailChangeRequest, revertAccountEmailChange } from "@/lib/account-email-change";
import {
  ACCOUNT_LOGIN_EMAIL_CHANGED_BY_SUPPORT_AUDIT_ACTION,
  approveSupportLoginEmailChange,
  requestSupportLoginEmailChange,
} from "@/lib/account-login-email-support";
import { accountRateLimitKeyHash } from "@/lib/account-rate-limit";
import { getDb } from "@/lib/db";
import { maskEmailRecipient } from "@/lib/email-delivery-pii";
import { EMAIL_CHANGE_EMAIL_PURPOSE } from "@/lib/mfa-enrollment-email";
import { isUnusablePasswordHash } from "@/lib/password";
import { consumePasswordResetToken, createPasswordResetToken } from "@/lib/password-reset";

/**
 * A9-02 review MINOR-3: an approval racing another approval, the owner's own
 * confirm / revert / password reset, or an approval of another account to the
 * same address. Every writer takes the user's row lock first (then the
 * address locks in sorted order), so the outcome is one of the serial orders
 * and never a mix. Synthetic data only; the Resend provider is a stubbed
 * `fetch`.
 */
const created = { userIds: [] as string[], emails: [] as string[] };
const REASON = "Company domain expired; owner cannot receive mail any more.";
const NOTE = "Ticket CS-2048; owner approval OA-78; matched beta agreement signer.";
const sent: Array<{ to: string; text: string }> = [];
const provider = vi.fn(async (_url: string, init: RequestInit) => {
  sent.push(JSON.parse(String(init.body)));
  return Response.json({ id: `synthetic-${sent.length}` });
});

function syntheticEmail(prefix: string) {
  const email = `${prefix}-${randomUUID()}@example.test`;
  created.emails.push(email);
  return email;
}

async function createUser(data: { platformRole?: string } = {}) {
  const user = await getDb().user.create({ data: { name: "Synthetic account", email: syntheticEmail("support-race"), passwordHash: "synthetic-only", ...data } });
  created.userIds.push(user.id);
  return user;
}

async function createAdmin() {
  const admin = await createUser({ platformRole: "platform_admin" });
  await getDb().userMfaFactor.create({ data: { userId: admin.id, secretEncrypted: "synthetic-support-race-secret" } });
  return admin;
}

async function createSession(userId: string) {
  return getDb().userSession.create({ data: { userId, tokenHash: createHash("sha256").update(randomUUID()).digest("hex"), expiresAt: new Date(Date.now() + 60 * 60_000) } });
}

async function storedRequest(target: { id: string; email: string }, actorId: string, newEmail: string) {
  const result = await requestSupportLoginEmailChange({
    userId: target.id, actorId, confirmation: maskEmailRecipient(target.email), newEmail, newEmailRepeat: newEmail, reason: REASON, verificationNote: NOTE,
  });
  expect(result).toMatchObject({ status: "requested" });
  // Past the 30-minute wait between request and approval, as if the admins had waited.
  await getDb().supportLoginEmailChangeRequest.update({ where: { id: result.requestId! }, data: { createdAt: new Date(Date.now() - 31 * 60_000) } });
  return result.requestId!;
}

function approve(requestId: string, actorId: string, newEmail: string) {
  return approveSupportLoginEmailChange({ requestId, actorId, confirmation: maskEmailRecipient(newEmail) });
}

function linkFrom(to: string, path: string) {
  const mail = sent.findLast((entry) => entry.to === to);
  const match = mail ? new RegExp(`${path}\\?token=([A-Za-z0-9._%-]+)`, "u").exec(mail.text) : null;
  expect(match).not.toBeNull();
  return decodeURIComponent(match![1]!);
}

/** The owner asks for a self-service change from a fresh session (with the e-mailed code verified) and gets both links. */
async function selfServiceRequest(user: { id: string; email: string }, newEmail: string) {
  const session = await createSession(user.id);
  await getDb().userMfaEnrollmentEmailChallenge.create({
    data: {
      userId: user.id, sessionId: session.id, purpose: EMAIL_CHANGE_EMAIL_PURPOSE,
      codeHash: `v1:${createHash("sha256").update(randomUUID()).digest("base64url")}`, expiresAt: new Date(Date.now() + 10 * 60_000), verifiedAt: new Date(),
    },
  });
  await expect(processAccountEmailChangeRequest({
    userId: user.id, sessionId: session.id, currentEmail: user.email, newEmail, actorLabel: "owner", emailCodeRequired: true,
  })).resolves.toEqual({ outcome: "sent" });
  return { change: linkFrom(newEmail, "/verify-email-change"), revert: linkFrom(user.email, "/revert-email-change") };
}

async function supportChanges(userId: string) {
  return getDb().auditLog.count({ where: { targetId: userId, action: ACCOUNT_LOGIN_EMAIL_CHANGED_BY_SUPPORT_AUDIT_ACTION } });
}

beforeEach(() => {
  sent.length = 0;
  provider.mockClear();
  vi.stubEnv("CSRF_SECRET", "synthetic-support-email-race-db-32b-key");
  vi.stubEnv("JOB_SECRET", "synthetic-support-email-race-job");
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
  await db.auditLog.deleteMany({ where: { OR: [{ targetId: { in: ids } }, { actorId: { in: ids } }] } });
  await db.accountRateLimitBucket.deleteMany({
    where: {
      keyHash: {
        in: [
          ...emails.map((email) => accountRateLimitKeyHash("account_email_change_recipient", email)),
          ...ids.flatMap((id) => emails.map((email) => accountRateLimitKeyHash("account_email_change_pair", `${id}\u0000${email}`))),
          ...ids.map((id) => accountRateLimitKeyHash("account_email_change_request", id)),
          ...emails.map((email) => accountRateLimitKeyHash("password_reset_request", email)),
        ],
      },
    },
  });
  await db.user.deleteMany({ where: { id: { in: ids } } });
});

describe("support login email change races (PostgreSQL)", () => {
  it("two admins approving the same request at once change the account exactly once", async () => {
    const requester = await createAdmin();
    const approvers = [await createAdmin(), await createAdmin()];
    const user = await createUser();
    const newEmail = syntheticEmail("support-new");
    const requestId = await storedRequest(user, requester.id, newEmail);

    const results = await Promise.all(approvers.map((approver) => approve(requestId, approver.id, newEmail)));
    expect(results.map((result) => result.status).sort()).toEqual(["changed", "not_pending"]);
    expect((await getDb().user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe(newEmail);
    expect(await supportChanges(user.id)).toBe(1);
    const row = await getDb().supportLoginEmailChangeRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(approvers.map((approver) => approver.id)).toContain(row.approvedById);
    // One notice to the new mailbox for the one change.
    expect(sent.filter((mail) => mail.to === newEmail)).toHaveLength(1);
  }, 30_000);

  it("two admins requesting a change for the same account at once store exactly one request", async () => {
    const admins = [await createAdmin(), await createAdmin()];
    const user = await createUser();
    const results = await Promise.all(admins.map((admin) => requestSupportLoginEmailChange({
      userId: user.id,
      actorId: admin.id,
      confirmation: maskEmailRecipient(user.email),
      newEmail: syntheticEmail("support-new"),
      newEmailRepeat: created.emails.at(-1),
      reason: REASON,
      verificationNote: NOTE,
    })));
    expect(results.map((result) => result.status).sort()).toEqual(["pending_exists", "requested"]);
    expect(await getDb().supportLoginEmailChangeRequest.count({ where: { userId: user.id, approvedAt: null, cancelledAt: null } })).toBe(1);
    // Only the stored request notified the current mailbox.
    expect(sent.filter((mail) => mail.to === user.email)).toHaveLength(1);
  }, 30_000);

  it("an approval racing the owner's own confirmation never moves the account to the support address", async () => {
    const requester = await createAdmin();
    const approver = await createAdmin();
    const user = await createUser();
    const supportEmail = syntheticEmail("support-new");
    const selfEmail = syntheticEmail("support-self");
    const requestId = await storedRequest(user, requester.id, supportEmail);
    const links = await selfServiceRequest(user, selfEmail);

    const [approval, confirmation] = await Promise.all([approve(requestId, approver.id, supportEmail), confirmAccountEmailChange(links.change)]);
    expect(confirmation).toEqual({ status: "changed" });
    // Before the confirmation the pending change's cancel link is a dispute; after it the address moved.
    expect(["revert_window_open", "account_changed"]).toContain(approval.status);
    expect((await getDb().user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe(selfEmail);
    expect(await supportChanges(user.id)).toBe(0);
    expect((await getDb().supportLoginEmailChangeRequest.findUniqueOrThrow({ where: { id: requestId } })).approvedAt).toBeNull();
  }, 30_000);

  it("an approval racing the owner's revert leaves the restored address and refuses", async () => {
    const requester = await createAdmin();
    const approver = await createAdmin();
    const user = await createUser();
    const originalEmail = user.email;
    const supportEmail = syntheticEmail("support-new");
    const requestId = await storedRequest(user, requester.id, supportEmail);
    // The owner (or someone in the owner's mailbox) completes a change; the old mailbox reverts it.
    const links = await selfServiceRequest(user, syntheticEmail("support-self"));
    await expect(confirmAccountEmailChange(links.change)).resolves.toEqual({ status: "changed" });

    const [approval, revert] = await Promise.all([approve(requestId, approver.id, supportEmail), revertAccountEmailChange(links.revert)]);
    expect(revert).toEqual({ status: "reverted" });
    // Before the revert the address differs from the request's; after it the 7-day change lock applies.
    expect(["account_changed", "change_locked"]).toContain(approval.status);
    expect((await getDb().user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe(originalEmail);
    expect(await supportChanges(user.id)).toBe(0);
  }, 30_000);

  it("an approval racing a password reset ends with the new address, an unusable password and no usable reset link", async () => {
    const requester = await createAdmin();
    const approver = await createAdmin();
    const user = await createUser();
    const newEmail = syntheticEmail("support-new");
    const requestId = await storedRequest(user, requester.id, newEmail);
    const reset = await createPasswordResetToken({ email: user.email });
    expect(reset).not.toBeNull();

    const [approval, consumed] = await Promise.all([
      approve(requestId, approver.id, newEmail),
      consumePasswordResetToken(reset!.token, "Synthetic-Race-Passphrase-2026"),
    ]);
    // A reset is no dispute: the approval applies whether it ran first or second.
    expect(approval).toEqual({ status: "changed", vendorNotSynced: false });
    expect(typeof consumed === "object" && consumed !== null && "ok" in consumed).toBe(true);
    const after = await getDb().user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after).toMatchObject({ email: newEmail, emailVerifiedAt: null });
    expect(isUnusablePasswordHash(after.passwordHash)).toBe(true);
    expect(await getDb().passwordResetToken.count({ where: { userId: user.id, usedAt: null } })).toBe(0);
    expect(await getDb().userSession.count({ where: { userId: user.id, revokedAt: null } })).toBe(0);
    expect(await supportChanges(user.id)).toBe(1);
  }, 30_000);

  it("two accounts approved to the same new address at once: one changes, the other is refused", async () => {
    const requester = await createAdmin();
    const approver = await createAdmin();
    const users = [await createUser(), await createUser()];
    const sharedEmail = syntheticEmail("support-shared");
    // Nobody uses the address yet, so both requests are stored.
    const requestIds = [await storedRequest(users[0]!, requester.id, sharedEmail), await storedRequest(users[1]!, requester.id, sharedEmail)];

    const results = await Promise.all(requestIds.map((requestId) => approve(requestId, approver.id, sharedEmail)));
    expect(results.map((result) => result.status).sort()).toEqual(["changed", "email_taken"]);
    const owners = await getDb().user.findMany({ where: { email: sharedEmail }, select: { id: true } });
    expect(owners).toHaveLength(1);
    const loser = users.find((user) => user.id !== owners[0]!.id)!;
    expect((await getDb().user.findUniqueOrThrow({ where: { id: loser.id } })).email).toBe(loser.email);
    expect(await supportChanges(loser.id)).toBe(0);
  }, 30_000);
});
