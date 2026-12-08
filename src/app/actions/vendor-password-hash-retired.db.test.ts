import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import nodePath from "node:path";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// SEC-08 (A7-07): Vendor.passwordHash used to keep the creator's first password
// hash forever. These tests run the real registration and password-change
// actions against PostgreSQL and look at the raw column and every table.
const runtime = vi.hoisted(() => ({ database: null as unknown, cookies: new Map<string, string>() }));
vi.mock("next/server", async (importOriginal) => ({ ...await importOriginal<typeof import("next/server")>(), after: () => undefined }));
vi.mock("@/lib/db", () => ({ getDb: () => runtime.database }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    get: (key: string) => runtime.cookies.has(key) ? { value: runtime.cookies.get(key) } : undefined,
    set: (key: string, value: string) => runtime.cookies.set(key, value),
    delete: (key: string | { name: string }) => runtime.cookies.delete(typeof key === "string" ? key : key.name),
  }),
}));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: async () => undefined }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: async () => null }));
vi.mock("@/lib/app-url", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/app-url")>(), getCanonicalAppUrl: () => "http://127.0.0.1:31027" }));

import { registerAction } from "./registration-actions";
import { updatePasswordAction } from "./auth-security-actions";
import { authenticateUser } from "@/lib/auth";
import { merchantRegistrationPolicyVersions } from "@/lib/public-policy-content";
import { createMerchantRegistrationInvite } from "@/lib/merchant-registration-invite";

const RETIRED = "!retired:vendor-password-hash";
// The data conversion is read from the migration file and run unchanged, so the
// test and the deployed SQL are one text (same approach as
// src/lib/course-lesson-chapter-not-null-migration.db.test.ts).
const MIGRATION_SQL = readFileSync(nodePath.resolve(__dirname, "../../../prisma/migrations/20261208122000_vendor_password_hash_retired/migration.sql"), "utf8");
const MIGRATION_STATEMENTS = MIGRATION_SQL.split(/\r?\n/u).filter((line) => !line.trim().startsWith("--")).join("\n");
function migrationStatement(pattern: RegExp) {
  const matches = MIGRATION_STATEMENTS.match(pattern) ?? [];
  if (matches.length !== 1) throw new Error(`Expected one statement matching ${pattern} in the migration, found ${matches.length}.`);
  return matches[0]!;
}
const CONVERT_EXISTING_ROWS = migrationStatement(/^UPDATE "Vendor" [^;]+;/gmu);
const ADD_RETIRED_CHECK = migrationStatement(/^ALTER TABLE "Vendor" ADD CONSTRAINT "Vendor_passwordHash_retired_check"[^;]+;/gmu);
const PASSWORD = "SyntheticPassword123!";
const NEW_PASSWORD = "AnotherSyntheticPassword456!";
const policy = merchantRegistrationPolicyVersions();
const db = new PrismaClient();
let email = "";

function registrationForm() {
  const form = new FormData();
  for (const [key, value] of Object.entries({
    name: "Synthetic owner", workspaceName: "Synthetic workspace", email, password: PASSWORD, acceptPolicies: "on",
    policyVersion: policy.consentVersion, invite: createMerchantRegistrationInvite({ email }).token,
  })) form.set(key, value);
  return form;
}

async function rawVendorPasswordHash(vendorId: string) {
  const rows = await db.$queryRaw<{ passwordHash: string }[]>`SELECT "passwordHash" FROM "Vendor" WHERE "id" = ${vendorId}`;
  return rows[0]?.passwordHash;
}

/** Tables (in the migrated schema) holding any row whose JSON form contains `needle`. */
async function tablesContaining(needle: string) {
  const tables = await db.$queryRaw<{ name: string }[]>`
    SELECT relname AS name FROM pg_class
    WHERE relkind = 'r' AND relnamespace = current_schema()::regnamespace ORDER BY relname`;
  const hits: string[] = [];
  for (const { name } of tables) {
    const quoted = `"${name.replaceAll("\"", "\"\"")}"`;
    const rows = await db.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM ${quoted} t WHERE strpos(row_to_json(t)::text, $1) > 0`, needle);
    if ((rows[0]?.n ?? 0) > 0) hits.push(name);
  }
  return hits;
}

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "synthetic-registration-db-invite-secret-32b");
  vi.stubEnv("REGISTRATION_MODE", "");
  runtime.database = db;
  runtime.cookies.clear();
  email = `vendor-hash-${randomUUID()}@example.test`;
});
afterEach(async () => {
  const users = await db.user.findMany({ where: { email }, select: { id: true } });
  const vendors = await db.vendor.findMany({ where: { email }, select: { id: true } });
  await db.auditLog.deleteMany({ where: { OR: [{ actorId: { in: users.map((u) => u.id) } }, { vendorId: { in: vendors.map((v) => v.id) } }] } });
  await db.vendor.deleteMany({ where: { email } });
  await db.user.deleteMany({ where: { email } });
  vi.unstubAllEnvs();
});
afterAll(async () => db.$disconnect());

describe("Vendor.passwordHash is retired (SEC-08)", () => {
  it("registration stores the password hash on the User only", async () => {
    await expect(registerAction(registrationForm())).rejects.toThrow("redirect:/welcome");
    const user = await db.user.findUniqueOrThrow({ where: { email } });
    const vendor = await db.vendor.findUniqueOrThrow({ where: { email } });
    expect(user.passwordHash).toMatch(/^scrypt:/u);
    expect(await rawVendorPasswordHash(vendor.id)).toBe(RETIRED);
    // The generated client cannot read the column at all.
    expect(vendor).not.toHaveProperty("passwordHash");
    expect(await tablesContaining(user.passwordHash)).toEqual(["User"]);

    // Sign-in still works from User.passwordHash, and the vendor in the auth
    // object carries no hash.
    const auth = await authenticateUser(email, PASSWORD);
    expect(auth?.vendor?.id).toBe(vendor.id);
    expect(auth?.vendor).not.toHaveProperty("passwordHash");
    expect(JSON.stringify(auth?.vendor)).not.toContain(user.passwordHash);
    expect(JSON.stringify(auth?.vendor)).not.toContain(RETIRED);
    expect(await authenticateUser(email, "WrongSyntheticPassword789!")).toBeNull();
  });

  it("after a password change the old hash is in no table", async () => {
    await expect(registerAction(registrationForm())).rejects.toThrow("redirect:/welcome");
    const before = await db.user.findUniqueOrThrow({ where: { email } });
    expect(await tablesContaining(before.passwordHash)).toEqual(["User"]);

    const form = new FormData();
    form.set("currentPassword", PASSWORD);
    form.set("password", NEW_PASSWORD);
    form.set("confirmPassword", NEW_PASSWORD);
    await expect(updatePasswordAction(form)).rejects.toThrow("redirect:/login?password_changed=1");

    const after = await db.user.findUniqueOrThrow({ where: { email } });
    expect(after.passwordHash).not.toBe(before.passwordHash);
    expect(await tablesContaining(before.passwordHash)).toEqual([]);
    expect(await authenticateUser(email, PASSWORD)).toBeNull();
    expect((await authenticateUser(email, NEW_PASSWORD))?.user.id).toBe(after.id);
  });

  it("discards a hash written by a pre-migration deployment through the trigger", async () => {
    await expect(registerAction(registrationForm())).rejects.toThrow("redirect:/welcome");
    const user = await db.user.findUniqueOrThrow({ where: { email } });
    const vendor = await db.vendor.findUniqueOrThrow({ where: { email } });
    // The previous Prisma Client still sends the column on create and could update it.
    await db.$executeRaw`UPDATE "Vendor" SET "passwordHash" = ${user.passwordHash} WHERE "id" = ${vendor.id}`;
    expect(await rawVendorPasswordHash(vendor.id)).toBe(RETIRED);
    const legacyId = `legacy-${randomUUID()}`;
    const legacyEmail = `legacy-${email}`;
    try {
      await db.$executeRaw`INSERT INTO "Vendor" ("id", "name", "slug", "email", "passwordHash", "updatedAt")
        VALUES (${legacyId}, 'Legacy synthetic vendor', ${legacyId}, ${legacyEmail}, ${user.passwordHash}, CURRENT_TIMESTAMP)`;
      expect(await rawVendorPasswordHash(legacyId)).toBe(RETIRED);
      expect(await tablesContaining(user.passwordHash)).toEqual(["User"]);
    } finally {
      await db.vendor.deleteMany({ where: { id: legacyId } });
    }
  });

  it("the migration converts vendor rows that already hold a password hash", async () => {
    // Recreate the pre-migration state inside one transaction (no CHECK,
    // trigger off, legacy rows with hashes), run the migration's own UPDATE and
    // ADD CONSTRAINT text, then roll everything back.
    const rollback = new Error("rollback");
    const suffix = randomUUID();
    const legacy = [
      { id: `legacy-a-${suffix}`, hash: `scrypt:${"a".repeat(32)}:${"b".repeat(128)}` },
      { id: `legacy-b-${suffix}`, hash: `$2b$10$${"s".repeat(53)}` },
    ];
    let converted: { id: string; passwordHash: string }[] = [];
    let remaining: number | undefined;
    let checkValidated: boolean | undefined;
    await expect(db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`ALTER TABLE "Vendor" DROP CONSTRAINT "Vendor_passwordHash_retired_check"`);
      await tx.$executeRawUnsafe(`ALTER TABLE "Vendor" DISABLE TRIGGER vendor_password_hash_retired`);
      for (const row of legacy) {
        await tx.$executeRaw`INSERT INTO "Vendor" ("id", "name", "slug", "email", "passwordHash", "updatedAt")
          VALUES (${row.id}, 'Legacy synthetic vendor', ${row.id}, ${`${row.id}@example.test`}, ${row.hash}, CURRENT_TIMESTAMP)`;
      }
      const stored = await tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM "Vendor" WHERE "id" IN (${Prisma.join(legacy.map((row) => row.id))}) AND "passwordHash" <> ${RETIRED}`;
      if (stored[0]?.n !== legacy.length) throw new Error("legacy rows were not stored with their hashes");
      await tx.$executeRawUnsafe(CONVERT_EXISTING_ROWS);
      await tx.$executeRawUnsafe(ADD_RETIRED_CHECK);
      converted = await tx.$queryRaw<{ id: string; passwordHash: string }[]>`
        SELECT "id", "passwordHash" FROM "Vendor" WHERE "id" IN (${Prisma.join(legacy.map((row) => row.id))}) ORDER BY "id"`;
      remaining = (await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "Vendor" WHERE "passwordHash" <> ${RETIRED}`)[0]?.n;
      checkValidated = (await tx.$queryRaw<{ validated: boolean }[]>`
        SELECT convalidated AS validated FROM pg_constraint
        WHERE conname = 'Vendor_passwordHash_retired_check' AND conrelid = '"Vendor"'::regclass`)[0]?.validated;
      throw rollback;
    }, { timeout: 30_000 })).rejects.toBe(rollback);
    expect(converted).toEqual(legacy.map((row) => ({ id: row.id, passwordHash: RETIRED })));
    expect(remaining).toBe(0);
    expect(checkValidated).toBe(true);
    // The rollback restored the guards and left no legacy row behind.
    expect(await db.vendor.count({ where: { id: { in: legacy.map((row) => row.id) } } })).toBe(0);
    const [guards] = await db.$queryRaw<{ trigger: boolean; check: boolean }[]>`
      SELECT
        EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'vendor_password_hash_retired' AND tgrelid = '"Vendor"'::regclass AND tgenabled = 'O') AS trigger,
        EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Vendor_passwordHash_retired_check' AND conrelid = '"Vendor"'::regclass AND convalidated) AS check`;
    expect(guards).toEqual({ trigger: true, check: true });
  });

  it("keeps the retired column guarded by default, trigger and CHECK", async () => {
    const [column] = await db.$queryRaw<{ nullable: string; defaultValue: string | null }[]>`
      SELECT is_nullable AS nullable, column_default AS "defaultValue" FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'Vendor' AND column_name = 'passwordHash'`;
    // NOT NULL on purpose: the previous Prisma Client reads it as a required String.
    expect(column).toEqual({ nullable: "NO", defaultValue: `'${RETIRED}'::text` });
    const [guards] = await db.$queryRaw<{ trigger: boolean; check: boolean }[]>(Prisma.sql`
      SELECT
        EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'vendor_password_hash_retired' AND tgrelid = '"Vendor"'::regclass AND NOT tgisinternal AND tgenabled = 'O') AS trigger,
        EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Vendor_passwordHash_retired_check' AND conrelid = '"Vendor"'::regclass AND contype = 'c' AND convalidated) AS check`);
    expect(guards).toEqual({ trigger: true, check: true });
    expect((await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "Vendor" WHERE "passwordHash" <> ${RETIRED}`)[0]?.n).toBe(0);
  });
});
