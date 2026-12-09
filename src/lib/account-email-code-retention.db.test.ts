import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { purgeExpiredAccountEmailCodes } from "@/lib/account-email-code-retention";
import { purgeExpiredData } from "@/lib/data-retention";
import { getDb } from "@/lib/db";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const ROLLBACK = "synthetic-email-code-retention-rollback";
const CODE_HASH = `v1:${"A".repeat(43)}`;

/**
 * A8-06: the sweep is global by design, so every case runs inside one
 * interactive transaction that is always rolled back; the shared test
 * database is left exactly as it was.
 */
async function inRollback(body: (tx: Prisma.TransactionClient, now: Date) => Promise<void>) {
  const now = new Date();
  await expect(getDb().$transaction(async (tx) => {
    await body(tx, now);
    throw new Error(ROLLBACK);
  }, { timeout: 60_000 })).rejects.toThrow(ROLLBACK);
}

/** An owner of their own tenant, with one sign-in. */
async function tenantOwner(tx: Prisma.TransactionClient, label: string) {
  const key = randomUUID();
  const vendor = await tx.vendor.create({ data: { name: `A8-06 ${label}`, slug: `a806-${label}-${key}`, email: `a806-vendor-${key}@example.test` } });
  const user = await tx.user.create({ data: { name: label, email: `a806-${label}-${key}@example.test`, passwordHash: "synthetic-only" } });
  await tx.vendorMember.create({ data: { vendorId: vendor.id, userId: user.id, role: "owner", status: "active" } });
  const session = await tx.userSession.create({ data: { userId: user.id, vendorId: vendor.id, tokenHash: createHash("sha256").update(randomUUID()).digest("hex"), expiresAt: new Date(Date.now() + HOUR) } });
  return { vendor, user, session };
}

type Owner = Awaited<ReturnType<typeof tenantOwner>>;

/** A code row created `ageMs` ago with the usual 10-minute expiry, in one of the states a row can end in. */
function codeRow(tx: Prisma.TransactionClient, owner: Owner, now: Date, ageMs: number, state: "open" | "consumed" | "revoked" | "verified") {
  const createdAt = new Date(now.getTime() - ageMs);
  const verifiedAt = state === "consumed" || state === "verified" ? new Date(createdAt.getTime() + 60_000) : null;
  return tx.userMfaEnrollmentEmailChallenge.create({
    data: {
      userId: owner.user.id,
      sessionId: owner.session.id,
      purpose: "mfa_enrollment",
      codeHash: CODE_HASH,
      createdAt,
      expiresAt: new Date(createdAt.getTime() + 10 * 60_000),
      verifiedAt,
      consumedAt: state === "consumed" ? new Date(createdAt.getTime() + 2 * 60_000) : null,
      revokedAt: state === "revoked" ? new Date(createdAt.getTime() + 60_000) : null,
    },
  });
}

describe("purgeExpiredAccountEmailCodes (PostgreSQL)", () => {
  it("deletes only rows past both the daily cap and their expiry, for every tenant's accounts alike", async () => {
    await inRollback(async (tx, now) => {
      const a = await tenantOwner(tx, "tenant-a");
      const b = await tenantOwner(tx, "tenant-b");
      const doomed: string[] = [];
      const kept: string[] = [];
      for (const owner of [a, b]) {
        // Past the day: used, closed, abandoned or verified-but-unused alike.
        for (const state of ["consumed", "revoked", "open", "verified"] as const) doomed.push((await codeRow(tx, owner, now, 2 * DAY, state)).id);
        doomed.push((await codeRow(tx, owner, now, DAY + 11 * 60_000, "open")).id);
        // Within the day: expired or used, but the daily cap still counts them.
        kept.push((await codeRow(tx, owner, now, DAY - HOUR, "consumed")).id);
        kept.push((await codeRow(tx, owner, now, 2 * HOUR, "revoked")).id);
        kept.push((await codeRow(tx, owner, now, 20 * 60_000, "open")).id);
        // Still usable right now.
        kept.push((await codeRow(tx, owner, now, 60_000, "open")).id);
        kept.push((await codeRow(tx, owner, now, 5 * 60_000, "verified")).id);
        // Created more than a day ago but (synthetically) not yet expired a day ago: kept.
        const created = new Date(now.getTime() - 2 * DAY);
        kept.push((await tx.userMfaEnrollmentEmailChallenge.create({
          data: { userId: owner.user.id, sessionId: owner.session.id, purpose: "email_change", codeHash: CODE_HASH, createdAt: created, expiresAt: new Date(now.getTime() - DAY + HOUR) },
        })).id);
      }

      const result = await purgeExpiredAccountEmailCodes(tx, { now });
      expect(result.deleted).toBeGreaterThanOrEqual(doomed.length);
      expect(result.remaining).toBe(false);
      expect(await tx.userMfaEnrollmentEmailChallenge.count({ where: { id: { in: doomed } } })).toBe(0);
      expect(await tx.userMfaEnrollmentEmailChallenge.count({ where: { id: { in: kept } } })).toBe(kept.length);
      // Only code rows: the accounts, sign-ins, memberships and tenants stay.
      for (const owner of [a, b]) {
        expect(await tx.user.count({ where: { id: owner.user.id } })).toBe(1);
        expect(await tx.userSession.count({ where: { id: owner.session.id } })).toBe(1);
        expect(await tx.vendorMember.count({ where: { vendorId: owner.vendor.id, userId: owner.user.id } })).toBe(1);
      }

      // Idempotent.
      await expect(purgeExpiredAccountEmailCodes(tx, { now })).resolves.toEqual({ deleted: 0, remaining: false });
    });
  });

  it("stops at the batch cap, oldest expiry first, and reports remaining work", async () => {
    await inRollback(async (tx, now) => {
      await purgeExpiredAccountEmailCodes(tx, { now });
      const owner = await tenantOwner(tx, "batch");
      const oldest = await codeRow(tx, owner, now, 5 * DAY, "open");
      const older = await codeRow(tx, owner, now, 4 * DAY, "consumed");
      const old = await codeRow(tx, owner, now, 3 * DAY, "revoked");

      await expect(purgeExpiredAccountEmailCodes(tx, { now, batchSize: 1, maxBatches: 2 })).resolves.toEqual({ deleted: 2, remaining: true });
      expect(await tx.userMfaEnrollmentEmailChallenge.findMany({ where: { id: { in: [oldest.id, older.id, old.id] } }, select: { id: true } })).toEqual([{ id: old.id }]);
      await expect(purgeExpiredAccountEmailCodes(tx, { now, batchSize: 1, maxBatches: 2 })).resolves.toEqual({ deleted: 1, remaining: false });
    });
  });

  it("runs as part of the data retention sweep and counts what it deleted", async () => {
    await inRollback(async (tx, now) => {
      const owner = await tenantOwner(tx, "retention");
      const old = await codeRow(tx, owner, now, 3 * DAY, "consumed");
      const recent = await codeRow(tx, owner, now, HOUR, "consumed");
      const result = await purgeExpiredData(tx, { now, policy: { webhookPayloadDays: 180, analyticsEventDays: 365, auditLogIpDays: 365 } });
      expect(result.accountEmailCodesDeleted).toBeGreaterThanOrEqual(1);
      expect(await tx.userMfaEnrollmentEmailChallenge.findUnique({ where: { id: old.id } })).toBeNull();
      expect(await tx.userMfaEnrollmentEmailChallenge.findUnique({ where: { id: recent.id } })).not.toBeNull();

      // A batch cap on the shared sweep also bounds this step.
      await codeRow(tx, owner, now, 4 * DAY, "open");
      await codeRow(tx, owner, now, 5 * DAY, "open");
      const capped = await purgeExpiredData(tx, { now, policy: { webhookPayloadDays: 180, analyticsEventDays: 365, auditLogIpDays: 365 }, batchSize: 1, maxBatches: 1 });
      expect(capped.accountEmailCodesDeleted).toBe(1);
      expect(capped.remaining).toBe(true);
    });
  });

  it("A10-02: also deletes wrong-code records past the sliding window and its margin, for every account, never those still counted", async () => {
    await inRollback(async (tx, now) => {
      await purgeExpiredAccountEmailCodes(tx, { now });
      const a = await tenantOwner(tx, "failures-a");
      const b = await tenantOwner(tx, "failures-b");
      const failure = (owner: Owner, ageMs: number) => tx.accountEmailCodeFailure.create({ data: { userId: owner.user.id, failedAt: new Date(now.getTime() - ageMs) } });
      const doomed: string[] = [];
      const kept: string[] = [];
      for (const owner of [a, b]) {
        doomed.push((await failure(owner, 3 * DAY)).id, (await failure(owner, DAY + HOUR + 60_000)).id);
        // Within the window, or past it by less than the margin: kept.
        kept.push((await failure(owner, DAY - 60_000)).id, (await failure(owner, DAY + 30 * 60_000)).id, (await failure(owner, 60_000)).id);
      }

      await expect(purgeExpiredAccountEmailCodes(tx, { now })).resolves.toEqual({ deleted: doomed.length, remaining: false });
      expect(await tx.accountEmailCodeFailure.count({ where: { id: { in: doomed } } })).toBe(0);
      expect(await tx.accountEmailCodeFailure.count({ where: { id: { in: kept } } })).toBe(kept.length);
      for (const owner of [a, b]) expect(await tx.user.count({ where: { id: owner.user.id } })).toBe(1);

      // Same batch caps, reported as remaining work.
      await failure(a, 4 * DAY);
      await failure(b, 5 * DAY);
      await expect(purgeExpiredAccountEmailCodes(tx, { now, batchSize: 1, maxBatches: 1 })).resolves.toEqual({ deleted: 1, remaining: true });
      await expect(purgeExpiredAccountEmailCodes(tx, { now, batchSize: 1, maxBatches: 1 })).resolves.toEqual({ deleted: 1, remaining: true });
      await expect(purgeExpiredAccountEmailCodes(tx, { now, batchSize: 1, maxBatches: 1 })).resolves.toEqual({ deleted: 0, remaining: false });
    });
  });
});
