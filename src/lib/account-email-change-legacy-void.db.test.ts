import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers({ "user-agent": "synthetic-agent" })),
  cookies: vi.fn(async () => ({ get: () => undefined, set: vi.fn(), delete: vi.fn() })),
}));

import {
  ACCOUNT_EMAIL_CHANGE_LEGACY_VOIDED_AUDIT_ACTION,
  confirmAccountEmailChange,
  describeAccountEmailChangeLink,
  describeAccountEmailRevertLink,
  processAccountEmailChangeRequest,
} from "@/lib/account-email-change";
import { accountRateLimitKeyHash } from "@/lib/account-rate-limit";
import { getDb } from "@/lib/db";
import { EMAIL_CHANGE_EMAIL_PURPOSE } from "@/lib/mfa-enrollment-email";

/**
 * A9-02: login email change requests stored before A9-b ② (#772), when an
 * account without a factor needed only its password, never complete.
 *
 * - New requests record how the requester was verified (`verifiedBy`).
 * - Migration 20261210101000 voids every open request without it, with an
 *   audit entry, and leaves completed, revoked and expired rows alone. Its
 *   voiding statement is read from the migration file and run unchanged.
 * - A row without it that is still open later (stored by the previous release
 *   after the migration) is refused and voided at confirmation.
 *
 * Synthetic data; the Resend provider is a stubbed `fetch`.
 */
const MIGRATION_SQL = readFileSync(
  nodePath.resolve(__dirname, "../../prisma/migrations/20261210101000_user_email_change_request_verified_by/migration.sql"),
  "utf8",
);
const MIGRATION_STATEMENTS = MIGRATION_SQL.split(/\r?\n/u).filter((line) => !line.trim().startsWith("--")).join("\n");
const VOID_OPEN_LEGACY_REQUESTS = (() => {
  const matches = MIGRATION_STATEMENTS.match(/^WITH "voided" AS \([^;]+;/gmu) ?? [];
  if (matches.length !== 1) throw new Error(`Expected one voiding statement in the migration, found ${matches.length}.`);
  return matches[0]!;
})();

const created = { userIds: [] as string[], emails: [] as string[] };
const sent: Array<{ to: string; subject: string; text: string; html: string }> = [];
const provider = vi.fn(async (_url: string, init: RequestInit) => {
  sent.push(JSON.parse(String(init.body)));
  return Response.json({ id: `synthetic-${sent.length}` });
});

function syntheticEmail(prefix: string) {
  const email = `${prefix}-${randomUUID()}@example.test`;
  created.emails.push(email);
  return email;
}

async function createUser() {
  const user = await getDb().user.create({ data: { name: "Synthetic owner", email: syntheticEmail("legacy"), passwordHash: "synthetic-only" } });
  created.userIds.push(user.id);
  return user;
}

async function createSession(userId: string) {
  return getDb().userSession.create({ data: { userId, tokenHash: createHash("sha256").update(randomUUID()).digest("hex"), expiresAt: new Date(Date.now() + 60 * 60_000) } });
}

function hash() {
  return createHash("sha256").update(randomUUID()).digest("hex");
}

function linkFrom(mail: { text: string }, path: string) {
  const match = new RegExp(`${path}\\?token=([A-Za-z0-9._%-]+)`, "u").exec(mail.text);
  expect(match).not.toBeNull();
  return decodeURIComponent(match![1]!);
}

/** A request through the current code: the account has no factor, so it verifies an e-mailed code first. */
async function requestLinks(user: { id: string; email: string }, newEmail: string) {
  const session = await createSession(user.id);
  await getDb().userMfaEnrollmentEmailChallenge.create({
    data: {
      userId: user.id,
      sessionId: session.id,
      purpose: EMAIL_CHANGE_EMAIL_PURPOSE,
      codeHash: `v1:${createHash("sha256").update(randomUUID()).digest("base64url")}`,
      expiresAt: new Date(Date.now() + 10 * 60_000),
      verifiedAt: new Date(),
    },
  });
  const before = sent.length;
  await expect(processAccountEmailChangeRequest({ userId: user.id, sessionId: session.id, currentEmail: user.email, newEmail, emailCodeRequired: true }))
    .resolves.toEqual({ outcome: "sent" });
  const mails = sent.slice(before);
  return { change: linkFrom(mails.find((mail) => mail.to === newEmail)!, "/verify-email-change"), revert: linkFrom(mails.find((mail) => mail.to === user.email)!, "/revert-email-change") };
}

/** A row as the code before A9-b ② stored it: no `verifiedBy`. */
async function legacyRow(userId: string, previousEmail: string, options: { createdAt?: Date; consumed?: boolean; revoked?: boolean } = {}) {
  const createdAt = options.createdAt ?? new Date();
  return getDb().userEmailChangeRequest.create({
    data: {
      userId,
      previousEmail,
      newEmail: syntheticEmail("legacy-new"),
      tokenHash: hash(),
      expiresAt: new Date(createdAt.getTime() + 60 * 60_000),
      revertTokenHash: hash(),
      revertExpiresAt: new Date(createdAt.getTime() + 60 * 60_000),
      consumedAt: options.consumed ? createdAt : null,
      revokedAt: options.revoked ? createdAt : null,
      createdAt,
    },
  });
}

beforeEach(() => {
  sent.length = 0;
  provider.mockClear();
  vi.stubEnv("CSRF_SECRET", "synthetic-email-change-legacy-db-32b-key");
  vi.stubEnv("JOB_SECRET", "synthetic-email-change-legacy-job");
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
  const userIds = created.userIds.splice(0);
  await db.auditLog.deleteMany({ where: { OR: [{ targetId: { in: userIds } }, { actorId: { in: userIds } }] } });
  await db.accountRateLimitBucket.deleteMany({
    where: {
      keyHash: {
        in: [
          ...emails.map((email) => accountRateLimitKeyHash("account_email_change_recipient", email)),
          ...userIds.flatMap((id) => emails.map((email) => accountRateLimitKeyHash("account_email_change_pair", `${id}\u0000${email}`))),
        ],
      },
    },
  });
  // Requests, sessions and codes cascade with the user.
  await db.user.deleteMany({ where: { id: { in: userIds } } });
});

describe("login email change requests without verification (A9-02, PostgreSQL)", () => {
  it("records how each new request was verified and accepts only the two known values", async () => {
    const withoutFactor = await createUser();
    await requestLinks(withoutFactor, syntheticEmail("legacy-target"));
    expect((await getDb().userEmailChangeRequest.findFirstOrThrow({ where: { userId: withoutFactor.id } })).verifiedBy).toBe("email_code");

    const withFactor = await createUser();
    await getDb().userMfaFactor.create({ data: { userId: withFactor.id, secretEncrypted: "synthetic-legacy-secret" } });
    const session = await createSession(withFactor.id);
    await expect(processAccountEmailChangeRequest({ userId: withFactor.id, sessionId: session.id, currentEmail: withFactor.email, newEmail: syntheticEmail("legacy-target"), emailCodeRequired: false }))
      .resolves.toEqual({ outcome: "sent" });
    expect((await getDb().userEmailChangeRequest.findFirstOrThrow({ where: { userId: withFactor.id } })).verifiedBy).toBe("recent_mfa");

    await expect(getDb().$executeRaw`UPDATE "UserEmailChangeRequest" SET "verifiedBy" = 'password' WHERE "userId" = ${withFactor.id}`).rejects.toThrow();
  });

  it("refuses an open request without verification at confirmation, voids it with an audit entry, and keeps its revert link", async () => {
    const user = await createUser();
    const newEmail = syntheticEmail("legacy-target");
    const links = await requestLinks(user, newEmail);
    // As stored by the code before A9-b ②.
    await getDb().userEmailChangeRequest.updateMany({ where: { userId: user.id }, data: { verifiedBy: null } });
    const row = await getDb().userEmailChangeRequest.findFirstOrThrow({ where: { userId: user.id } });

    await expect(describeAccountEmailChangeLink(links.change)).resolves.toBeNull();
    await expect(confirmAccountEmailChange(links.change)).resolves.toEqual({ status: "invalid" });
    expect((await getDb().user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe(user.email);
    const voided = await getDb().userEmailChangeRequest.findUniqueOrThrow({ where: { id: row.id } });
    expect(voided.revokedAt).toBeInstanceOf(Date);
    expect(voided.consumedAt).toBeNull();

    const audits = await getDb().auditLog.findMany({ where: { targetId: user.id, action: ACCOUNT_EMAIL_CHANGE_LEGACY_VOIDED_AUDIT_ACTION } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ targetType: "User", actorLabel: "account_email_change", after: { requestId: row.id, source: "confirmation" } });
    expect(JSON.stringify(audits).toLowerCase()).not.toContain(newEmail);
    expect(JSON.stringify(audits)).not.toContain(row.tokenHash);

    // Single outcome: a second try changes nothing and writes no second entry.
    await expect(confirmAccountEmailChange(links.change)).resolves.toEqual({ status: "invalid" });
    expect(await getDb().auditLog.count({ where: { targetId: user.id, action: ACCOUNT_EMAIL_CHANGE_LEGACY_VOIDED_AUDIT_ACTION } })).toBe(1);
    // The old mailbox can still cancel and evict whoever asked.
    await expect(describeAccountEmailRevertLink(links.revert)).resolves.toEqual({ mode: "cancel" });
  });

  it("the migration voids open requests without verification only, with an audit entry each, and keeps every other row", async () => {
    const user = await createUser();
    const open = await legacyRow(user.id, user.email);
    const other = await createUser();
    const expired = await legacyRow(other.id, other.email, { createdAt: new Date(Date.now() - 2 * 60 * 60_000) });
    const completed = await legacyRow(other.id, other.email, { consumed: true });
    const revoked = await legacyRow(other.id, other.email, { revoked: true });
    const verified = await createUser();
    await requestLinks(verified, syntheticEmail("legacy-target"));
    const verifiedRow = await getDb().userEmailChangeRequest.findFirstOrThrow({ where: { userId: verified.id } });

    await getDb().$executeRawUnsafe(VOID_OPEN_LEGACY_REQUESTS);

    expect((await getDb().userEmailChangeRequest.findUniqueOrThrow({ where: { id: open.id } })).revokedAt).toBeInstanceOf(Date);
    expect(await getDb().userEmailChangeRequest.findUniqueOrThrow({ where: { id: expired.id } })).toMatchObject({ revokedAt: null, consumedAt: null });
    expect(await getDb().userEmailChangeRequest.findUniqueOrThrow({ where: { id: completed.id } })).toMatchObject({ revokedAt: null, consumedAt: completed.consumedAt });
    expect((await getDb().userEmailChangeRequest.findUniqueOrThrow({ where: { id: revoked.id } })).revokedAt).toEqual(revoked.revokedAt);
    expect(await getDb().userEmailChangeRequest.findUniqueOrThrow({ where: { id: verifiedRow.id } })).toMatchObject({ revokedAt: null, verifiedBy: "email_code" });
    // Nothing is deleted, and the revert side is untouched.
    expect(await getDb().userEmailChangeRequest.count({ where: { userId: { in: [user.id, other.id, verified.id] } } })).toBe(5);
    expect((await getDb().userEmailChangeRequest.findUniqueOrThrow({ where: { id: open.id } })).revertRevokedAt).toBeNull();

    const audits = await getDb().auditLog.findMany({ where: { action: ACCOUNT_EMAIL_CHANGE_LEGACY_VOIDED_AUDIT_ACTION, targetId: { in: [user.id, other.id, verified.id] } } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorId: null,
      actorLabel: "migration:20261210101000",
      targetType: "User",
      targetId: user.id,
      after: { requestId: open.id, source: "migration" },
    });
    expect(audits[0]!.id).toMatch(/^mig_[0-9a-f]{32}$/u);
    expect(JSON.stringify(audits).toLowerCase()).not.toContain(user.email);

    // Running the statement again finds nothing left to void.
    await getDb().$executeRawUnsafe(VOID_OPEN_LEGACY_REQUESTS);
    expect(await getDb().auditLog.count({ where: { action: ACCOUNT_EMAIL_CHANGE_LEGACY_VOIDED_AUDIT_ACTION, targetId: user.id } })).toBe(1);
  });
});
