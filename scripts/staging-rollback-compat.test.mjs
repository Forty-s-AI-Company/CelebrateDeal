// Node built-ins only: runs in the rehearsal's rollback-check job before anything is deployed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

import {
  MAX_MIGRATIONS_BETWEEN,
  ROLLBACK_REGISTRY_PATH,
  ROLLBACK_REGISTRY_SCHEMA,
  addedMigrations,
  checkRollbackTarget,
  destructiveFindings,
  evaluateRollbackMigrations,
  makeGit,
  parseNameStatus,
  parseRollbackRegistry,
  uniqueIndexNamesIn,
} from "./staging-rollback-compat.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const codeOf = (code, detail) => (error) => error?.code === code && (detail === undefined || error.detail === detail);

test("destructive statements are found outside comments, inside EXECUTE strings, and NOT NULL needs a DEFAULT", () => {
  assert.deepEqual(destructiveFindings('CREATE TABLE "A" ("id" TEXT NOT NULL); CREATE INDEX "a" ON "A"("id");'), []);
  assert.deepEqual(destructiveFindings('-- DROP TABLE "Vendor";\n/* ALTER TABLE "A" RENAME TO "B"; */\nSELECT 1;'), []);
  assert.deepEqual(destructiveFindings('ALTER TABLE "A" DROP COLUMN "x";'), ["DROP_COLUMN"]);
  assert.deepEqual(destructiveFindings('DROP TABLE "A";'), ["DROP_TABLE"]);
  assert.deepEqual(destructiveFindings("EXECUTE format('ALTER TABLE \"A\" RENAME COLUMN \"x\" TO \"y\"');"), ["RENAME"]);
  assert.deepEqual(destructiveFindings('ALTER TABLE "A" ALTER COLUMN "n" SET DATA TYPE BIGINT, ALTER COLUMN "m" TYPE TEXT;'), ["COLUMN_TYPE_CHANGE"]);
  assert.deepEqual(destructiveFindings('ALTER TABLE "A" ALTER COLUMN "c" SET NOT NULL;'), ["SET_NOT_NULL"]);
  assert.deepEqual(destructiveFindings('DROP TYPE "S"; DROP SCHEMA "x"; TRUNCATE "A";'), ["DROP_SCHEMA", "DROP_TYPE", "TRUNCATE"]);
  assert.deepEqual(destructiveFindings('ALTER TABLE "A" ADD COLUMN "c" TEXT NOT NULL;'), ["ADD_COLUMN_NOT_NULL_WITHOUT_DEFAULT"]);
  assert.deepEqual(destructiveFindings('ALTER TABLE "A" ADD COLUMN "c" TEXT NOT NULL DEFAULT \'x\', ADD COLUMN "d" TEXT;'), []);
  assert.deepEqual(destructiveFindings('ALTER TABLE "A" ADD COLUMN "c" DECIMAL(10,2) NOT NULL DEFAULT 0;'), []);
  assert.deepEqual(destructiveFindings('ALTER TABLE "A" ADD COLUMN "c" DECIMAL(10,2) NOT NULL, ADD COLUMN "d" INTEGER NOT NULL DEFAULT 1;'), ["ADD_COLUMN_NOT_NULL_WITHOUT_DEFAULT"]);
  // Without the COLUMN keyword too, and only for ADD of a column (not of a constraint).
  assert.deepEqual(destructiveFindings('ALTER TABLE "A" ADD "b" TEXT NOT NULL;'), ["ADD_COLUMN_NOT_NULL_WITHOUT_DEFAULT"]);
  assert.deepEqual(destructiveFindings('ALTER TABLE "A" ALTER "b" TYPE BIGINT;'), ["COLUMN_TYPE_CHANGE"]);
  // A13-01 review MAJOR-1: constraints, NULL/default/enum changes, triggers and functions are flagged.
  assert.deepEqual(destructiveFindings('ALTER TABLE "A" ADD CONSTRAINT "c" CHECK ("x" IS NOT NULL) NOT VALID;'), ["ADD_CONSTRAINT_EXISTING_TABLE"]);
  assert.deepEqual(destructiveFindings('ALTER TABLE "A" ADD COLUMN "n" TEXT, ADD UNIQUE ("n");'), ["ADD_CONSTRAINT_EXISTING_TABLE"]);
  assert.deepEqual(destructiveFindings("DO $$ BEGIN EXECUTE format('ALTER TABLE \"A\" ADD CONSTRAINT \"c\" CHECK (%L)', 1); END $$;"), ["ADD_CONSTRAINT_EXISTING_TABLE"]);
  assert.deepEqual(destructiveFindings('CREATE UNIQUE INDEX "A_x_key" ON "A"("x");'), ["ADD_UNIQUE_INDEX_EXISTING_TABLE"]);
  assert.deepEqual(destructiveFindings('ALTER TABLE "A" ALTER COLUMN "c" DROP NOT NULL;'), ["DROP_NOT_NULL"]);
  assert.deepEqual(destructiveFindings('ALTER TABLE "A" ALTER COLUMN "c" DROP DEFAULT;'), ["DROP_DEFAULT"]);
  assert.deepEqual(destructiveFindings('ALTER TABLE "A" DROP CONSTRAINT "A_x_key";'), ["DROP_CONSTRAINT"]);
  assert.deepEqual(destructiveFindings('ALTER TYPE "Status" ADD VALUE \'archived\';'), ["ENUM_ADD_VALUE"]);
  assert.deepEqual(destructiveFindings('CREATE OR REPLACE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;'), ["FUNCTION"]);
  assert.deepEqual(destructiveFindings('CREATE TRIGGER "t" AFTER DELETE ON "A" FOR EACH ROW EXECUTE FUNCTION f();'), ["TRIGGER"]);
  assert.deepEqual(destructiveFindings("DROP TRIGGER \"t\" ON \"A\"; DROP FUNCTION f();"), ["FUNCTION", "TRIGGER"]);
  // DROP INDEX: unique (named in the history, or a Prisma `_key`) is flagged, non-unique is not on purpose.
  assert.deepEqual(destructiveFindings('DROP INDEX CONCURRENTLY IF EXISTS "AuditLog_vendorId_createdAt_idx";'), []);
  assert.deepEqual(destructiveFindings('DROP INDEX "A_x_key";'), ["DROP_UNIQUE_INDEX"]);
  assert.deepEqual(destructiveFindings('DROP INDEX "a_partial_unique";', { uniqueIndexNames: uniqueIndexNamesIn('CREATE UNIQUE INDEX "a_partial_unique" ON "A"("x") WHERE "x" IS NOT NULL;') }), ["DROP_UNIQUE_INDEX"]);
  // A new table's own FKs (one that lets the existing row go) and unique indexes, DO blocks that only
  // check, and data fixes are not flagged. A14-04: this FK used to have no ON DELETE; that now counts
  // (NO ACTION refuses the delete, asserted in the A14-04 test), so the negative case uses CASCADE.
  assert.deepEqual(destructiveFindings('CREATE TABLE "N" ("id" TEXT NOT NULL); ALTER TABLE "N" ADD CONSTRAINT "N_a_fkey" FOREIGN KEY ("id") REFERENCES "A"("id") ON DELETE CASCADE; CREATE UNIQUE INDEX "N_id_key" ON "N"("id");'), []);
  assert.deepEqual(destructiveFindings("DO $$ BEGIN IF NOT FOUND THEN RAISE EXCEPTION 'missing index'; END IF; END $$; UPDATE \"A\" SET \"x\" = 1;"), []);
  // A `--` inside a string is text, so the statement after it is still checked (review NIT-1).
  assert.deepEqual(destructiveFindings("SELECT '--'; DROP TABLE \"T\";"), ["DROP_TABLE"]);
  assert.deepEqual(destructiveFindings("SELECT 'it''s -- fine'; /* DROP TABLE x; */ SELECT 1;"), []);
});

test("A14-04: privilege, row level security, foreign key and object changes are flagged, a new table's own are not", () => {
  const NEW = 'CREATE TABLE "N" ("id" TEXT NOT NULL, "vendorId" TEXT NOT NULL);';
  const cases = [
    // REVOKE: older code may rely on the privilege (directly or through PUBLIC).
    ['REVOKE ALL PRIVILEGES ON TABLE "Vendor" FROM PUBLIC;', ["REVOKE"]],
    ['REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM anon;', ["REVOKE"]],
    ['ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon;', ["REVOKE"]],
    ['CREATE TABLE "tables" ("id" TEXT); ALTER DEFAULT PRIVILEGES REVOKE ALL ON TABLES FROM anon;', ["REVOKE"]],
    ['REVOKE EXECUTE ON FUNCTION f() FROM PUBLIC;', ["REVOKE"]],
    ["DO $$ BEGIN EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', 'Vendor', 'anon'); END $$;", ["REVOKE"]],
    [`${NEW} REVOKE ALL ON TABLE "N", "Vendor" FROM anon;`, ["REVOKE"]],
    [`${NEW} REVOKE ALL ON TABLE "N" FROM anon, authenticated;`, []],
    ['GRANT SELECT ON TABLE "Vendor" TO anon;', []],
    // FORCE ROW LEVEL SECURITY: the owner the application connects as becomes subject to policies.
    ['ALTER TABLE "Vendor" FORCE ROW LEVEL SECURITY;', ["FORCE_ROW_LEVEL_SECURITY"]],
    ['ALTER TABLE IF EXISTS ONLY public."Vendor" FORCE ROW LEVEL SECURITY;', ["FORCE_ROW_LEVEL_SECURITY"]],
    ["DO $$ BEGIN EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', 'public', 'Vendor'); END $$;", ["FORCE_ROW_LEVEL_SECURITY"]],
    [`${NEW} ALTER TABLE "N" ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;`, []],
    ['ALTER TABLE "Vendor" ENABLE ROW LEVEL SECURITY; ALTER TABLE "Vendor" NO FORCE ROW LEVEL SECURITY;', []],
    // CREATE / ALTER / DROP POLICY on an existing table.
    ['CREATE POLICY "vendor_read" ON "Vendor" FOR SELECT TO authenticated USING (true);', ["POLICY"]],
    ['DROP POLICY IF EXISTS "vendor_read" ON public."Vendor";', ["POLICY"]],
    ["DO $$ BEGIN EXECUTE format('CREATE POLICY %I ON %I USING (false)', 'p', 'Vendor'); END $$;", ["POLICY"]],
    [`${NEW} CREATE POLICY "n_read" ON "N" FOR SELECT USING (true); ALTER POLICY "n_read" ON "N" USING (false);`, []],
    // A foreign key that refuses (or may refuse) the delete, pointing at an existing table.
    [`${NEW} ALTER TABLE "N" ADD CONSTRAINT "N_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;`, ["FOREIGN_KEY_RESTRICT_EXISTING_TABLE"]],
    [`${NEW} ALTER TABLE "N" ADD CONSTRAINT "N_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id");`, ["FOREIGN_KEY_RESTRICT_EXISTING_TABLE"]],
    ['CREATE TABLE "M" ("id" TEXT, "vendorId" TEXT REFERENCES "Vendor"("id") ON UPDATE CASCADE ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED);', ["FOREIGN_KEY_RESTRICT_EXISTING_TABLE"]],
    ['ALTER TABLE "Live" ADD COLUMN "videoId" TEXT REFERENCES "Video"("id");', ["FOREIGN_KEY_RESTRICT_EXISTING_TABLE"]],
    // SET NULL / SET DEFAULT fail like RESTRICT on a NOT NULL column (a composite tenant key): counted (review MINOR-2).
    [`${NEW} ALTER TABLE "N" ADD CONSTRAINT "N_live_fkey" FOREIGN KEY ("vendorId", "id") REFERENCES "Live"("vendorId", "id") ON DELETE SET NULL;`, ["FOREIGN_KEY_RESTRICT_EXISTING_TABLE"]],
    [`${NEW} ALTER TABLE "N" ADD CONSTRAINT "N_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE SET DEFAULT;`, ["FOREIGN_KEY_RESTRICT_EXISTING_TABLE"]],
    [`${NEW} ALTER TABLE "N" ADD CONSTRAINT "N_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON UPDATE RESTRICT ON DELETE CASCADE NOT VALID;`, []],
    [`${NEW} CREATE TABLE "O" ("nId" TEXT NOT NULL REFERENCES "N"("id") ON DELETE RESTRICT);`, []],
    ['GRANT REFERENCES ON "Vendor" TO authenticated; GRANT REFERENCES ("id"), SELECT ON "Vendor" TO authenticated;', []],
    // Chain (review MINOR-3): a new table that cascades from an existing one, refused by another new table.
    ['CREATE TABLE "Coupon" ("id" TEXT, "liveId" TEXT REFERENCES "Live"("id") ON DELETE CASCADE); CREATE TABLE "CouponRedemption" ("couponId" TEXT REFERENCES "Coupon"("id") ON DELETE RESTRICT);', ["FOREIGN_KEY_RESTRICT_EXISTING_TABLE"]],
    ['CREATE TABLE "Coupon" ("id" TEXT); CREATE TABLE "CouponRedemption" ("couponId" TEXT); ALTER TABLE "CouponRedemption" ADD CONSTRAINT "r" FOREIGN KEY ("couponId") REFERENCES "Coupon"("id") ON DELETE RESTRICT; ALTER TABLE "Coupon" ADD CONSTRAINT "c" FOREIGN KEY ("liveId") REFERENCES "Live"("id") ON DELETE CASCADE;', ["FOREIGN_KEY_RESTRICT_EXISTING_TABLE"]],
    ['CREATE TABLE "Coupon" ("id" TEXT, "liveId" TEXT REFERENCES "Live"("id") ON DELETE CASCADE); CREATE TABLE "CouponRedemption" ("couponId" TEXT REFERENCES "Coupon"("id") ON DELETE CASCADE);', []],
    // Owner and role changes.
    ['ALTER TABLE "Vendor" OWNER TO "reporting";', ["OWNER_OR_ROLE_CHANGE"]],
    ['SET ROLE "migrator"; CREATE TABLE "N" ("id" TEXT);', ["OWNER_OR_ROLE_CHANGE"]],
    ['REASSIGN OWNED BY "old" TO "new";', ["OWNER_OR_ROLE_CHANGE"]],
    ['DROP OWNED BY "old";', ["OWNER_OR_ROLE_CHANGE"]],
    ['SET SESSION AUTHORIZATION "migrator";', ["OWNER_OR_ROLE_CHANGE"]],
    ["UPDATE \"VendorMember\" SET role = 'admin' WHERE \"id\" = 'x';", []],
    // Moving an object to another schema.
    ['ALTER TABLE "Vendor" SET SCHEMA archive;', ["SET_SCHEMA"]],
    ["SET search_path TO public; SET SCHEMA 'public';", []],
    // Rules and triggers: enabling and disabling both count (review MAJOR-1: a disabled guard no longer protects older code).
    ['CREATE RULE "no_delete" AS ON DELETE TO "Vendor" DO INSTEAD NOTHING;', ["RULE"]],
    ['ALTER RULE "no_delete" ON "Vendor" RENAME TO "keep";', ["RENAME", "RULE"]],
    ['ALTER TABLE "Vendor" DISABLE RULE "no_delete";', ["RULE"]],
    ['ALTER TABLE "Vendor" ENABLE ALWAYS TRIGGER "vendor_guard";', ["TRIGGER"]],
    ['ALTER TABLE "CommerceOrderRefund" DISABLE TRIGGER "CommerceOrderRefund_order_limit_trigger";', ["TRIGGER"]],
    ['ALTER TABLE "Vendor" ENABLE ROW LEVEL SECURITY; ALTER TABLE "Vendor" REPLICA IDENTITY FULL;', []],
    // Other objects older code may use.
    ['DROP VIEW IF EXISTS "vendor_summary"; DROP SEQUENCE "s";', ["DROP_OTHER_OBJECT"]],
    ['DROP DOMAIN "email"; DROP EXTENSION "pg_trgm"; DROP MATERIALIZED VIEW "m"; DROP COLLATION "c";', ["DROP_OTHER_OBJECT"]],
    ['CREATE VIEW "vendor_summary" AS SELECT 1; CREATE SEQUENCE "s";', []],
    ['ALTER SEQUENCE "s" MAXVALUE 10;', ["ALTER_OTHER_OBJECT"]],
    ['CREATE OR REPLACE VIEW "vendor_summary" AS SELECT 2;', ["ALTER_OTHER_OBJECT"]],
    ["SELECT setval('\"Invoice_number_seq\"', 1, false);", ["ALTER_OTHER_OBJECT"]],
    ["ALTER EXTENSION pg_trgm UPDATE TO '1.6';", ["ALTER_OTHER_OBJECT"]],
    ['ALTER TABLE "A" ALTER CONSTRAINT "A_b_fkey" NOT DEFERRABLE;', ["ALTER_CONSTRAINT"]],
    ['ALTER TABLE "A" VALIDATE CONSTRAINT "A_b_fkey";', []],
    ['ALTER TABLE "A" ALTER COLUMN "id" ADD GENERATED ALWAYS AS IDENTITY;', ["COLUMN_IDENTITY_OR_GENERATED"]],
    ['ALTER TABLE "A" ALTER COLUMN "id" DROP IDENTITY IF EXISTS;', ["COLUMN_IDENTITY_OR_GENERATED"]],
    ['ALTER TABLE "A" ALTER COLUMN "total" SET EXPRESSION AS ("a" + "b");', ["COLUMN_IDENTITY_OR_GENERATED"]],
    ['ALTER TABLE "A" ALTER COLUMN "id" RESTART WITH 1000;', ["COLUMN_IDENTITY_OR_GENERATED"]],
    ['ALTER TABLE "A" ALTER COLUMN "id" SET INCREMENT BY 2;', ["COLUMN_IDENTITY_OR_GENERATED"]],
    ['ALTER TABLE "A" ADD COLUMN "n" INTEGER GENERATED ALWAYS AS IDENTITY; TRUNCATE "B" RESTART IDENTITY;', ["TRUNCATE"]],
    // SET DEFAULT on an existing table changes what older code writes (review MINOR-4); a new table's own does not.
    ["ALTER TABLE \"Live\" ALTER COLUMN \"requiresApproval\" SET DEFAULT true;", ["SET_DEFAULT"]],
    [`${NEW} ALTER TABLE "N" ALTER COLUMN "vendorId" SET DEFAULT 'x';`, []],
    // TEMP tables and CREATE TABLE IF NOT EXISTS are not new; an explicit schema only matches the same schema (review MINOR-1).
    ['CREATE TEMP TABLE "Vendor" ("id" TEXT); ALTER TABLE public."Vendor" ADD CONSTRAINT c CHECK (false);', ["ADD_CONSTRAINT_EXISTING_TABLE"]],
    ['CREATE TEMPORARY TABLE "Vendor" ("id" TEXT); CREATE POLICY p ON "Vendor" USING (true);', ["POLICY"]],
    ['CREATE TABLE archive."Vendor" ("id" TEXT); ALTER TABLE public."Vendor" FORCE ROW LEVEL SECURITY;', ["FORCE_ROW_LEVEL_SECURITY"]],
    [`${NEW} ALTER TABLE public."N" ADD CONSTRAINT "N_check" CHECK (true);`, ["ADD_CONSTRAINT_EXISTING_TABLE"]],
    ['CREATE TABLE archive."N" ("id" TEXT); ALTER TABLE archive."N" ADD CONSTRAINT "N_check" CHECK (true);', []],
    ['CREATE TABLE IF NOT EXISTS "A" ("id" TEXT); ALTER TABLE "A" ADD CONSTRAINT "A_id_check" CHECK ("id" <> \'\');', ["ADD_CONSTRAINT_EXISTING_TABLE"]],
    // Names the detection cannot resolve always count (review MAJOR-2): format() placeholders, positional ones, concatenation.
    ["DO $$ BEGIN EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (true)', 'A', 'c'); END $$;", ["ADD_CONSTRAINT_EXISTING_TABLE"]],
    ["DO $$ BEGIN EXECUTE format('ALTER TABLE %1$I ADD CONSTRAINT c FOREIGN KEY (v) REFERENCES %2$I(id)', 'N', 'Vendor'); END $$;", ["ADD_CONSTRAINT_EXISTING_TABLE", "FOREIGN_KEY_RESTRICT_EXISTING_TABLE"]],
    ["DO $$ BEGIN EXECUTE 'ALTER TABLE ' || quote_ident('Vendor') || ' ADD CONSTRAINT c CHECK (false)'; END $$;", ["ADD_CONSTRAINT_EXISTING_TABLE", "DYNAMIC_SQL_UNRESOLVED"]],
    [`${NEW} DO $$ BEGIN EXECUTE 'ALTER TABLE "N" ADD CONSTRAINT c FOREIGN KEY ("vendorId") REFERENCES ' || quote_ident('Vendor') || '(id)'; END $$;`, ["DYNAMIC_SQL_UNRESOLVED", "FOREIGN_KEY_RESTRICT_EXISTING_TABLE"]],
    ["DO $$ BEGIN EXECUTE format('CREATE UNIQUE INDEX %I ON %I (x)', 'i', 'Vendor'); END $$;", ["ADD_UNIQUE_INDEX_EXISTING_TABLE"]],
    ['CREATE UNIQUE INDEX ON "Vendor" ("slug");', ["ADD_UNIQUE_INDEX_EXISTING_TABLE"]],
    ["DO $$ BEGIN EXECUTE format('DROP INDEX %I', 'Vendor_slug_key'); END $$;", ["DROP_UNIQUE_INDEX"]],
    ["DO $$ BEGIN EXECUTE 'DROP INDEX ' || quote_ident('Vendor_slug_key'); END $$;", ["DROP_UNIQUE_INDEX", "DYNAMIC_SQL_UNRESOLVED"]],
    ["DO $$ BEGIN EXECUTE format('ALTER TABLE %I ALTER COLUMN %I TYPE BIGINT', 'A', 'x'); END $$;", ["COLUMN_TYPE_CHANGE"]],
    ["DO $$ BEGIN EXECUTE format('ALTER TABLE %I ADD COLUMN %I TEXT NOT NULL', 'A', 'x'); END $$;", ["ADD_COLUMN_NOT_NULL_WITHOUT_DEFAULT"]],
    ["DO $$ BEGIN EXECUTE format('ALTER TABLE %I %s', 'A', 'ENABLE ROW LEVEL SECURITY'); END $$;", ["DYNAMIC_SQL_UNRESOLVED"]],
    // A FORCE on a new table does not hide one on an existing table cut by concatenation.
    [`${NEW} DO $$ BEGIN EXECUTE 'ALTER TABLE "N" FORCE ROW LEVEL SECURITY; ALTER TABLE ' || quote_ident('Vendor') || ' FORCE ROW LEVEL SECURITY'; END $$;`, ["DYNAMIC_SQL_UNRESOLVED", "FORCE_ROW_LEVEL_SECURITY"]],
    ["DO $$ BEGIN EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', 'public', 'Vendor'); RAISE NOTICE 'done: %', 'x' || 'y'; END $$;", []],
    // Lower case, several lines and comments in between still count.
    ['alter table\n  "Vendor" -- the tenant\n  force /* really */ row level security;\ncreate policy p\non "Vendor" using (true);', ["FORCE_ROW_LEVEL_SECURITY", "POLICY"]],
  ];
  for (const [sql, expected] of cases) assert.deepEqual(destructiveFindings(sql), expected, sql);
  // Unregistered, each of them blocks the rollback like any other finding.
  const sqlWith = (prefix, expected) => cases.find(([sql, codes]) => sql.startsWith(prefix) && codes.join() === expected.join())[0];
  const evaluated = evaluateRollbackMigrations([
    { name: "20261201000000_revoke", sql: sqlWith("REVOKE", ["REVOKE"]) },
    { name: "20261202000000_fk", sql: sqlWith(NEW, ["FOREIGN_KEY_RESTRICT_EXISTING_TABLE"]) },
    { name: "20261203000000_new_table_policy", sql: sqlWith(`${NEW} CREATE POLICY`, []) },
  ], new Set(), new Map());
  assert.deepEqual(evaluated.migrations.map((item) => item.status), ["BLOCKED_UNREVIEWED", "BLOCKED_UNREVIEWED", "NOT_FLAGGED"]);
  // CREATE UNIQUE INDEX names, also from format() (a placeholder name is not recorded).
  assert.deepEqual([...uniqueIndexNamesIn('CREATE UNIQUE INDEX IF NOT EXISTS "u1" ON "A"("x"); CREATE UNIQUE INDEX ON "A"("y"); CREATE UNIQUE INDEX %I ON %I (x);')], ["u1"]);
});

const NAME_A = "20261201000000_a";
const NAME_B = "20261202000000_b";
const registryText = (migrations, extra = {}) => JSON.stringify({ schemaVersion: ROLLBACK_REGISTRY_SCHEMA, migrations, ...extra });

test("the registry is parsed strictly and fails closed on any unexpected shape", () => {
  const parsed = parseRollbackRegistry(registryText({
    [NAME_A]: { verdict: "compatible", reason: "widening only" },
    [NAME_B]: { verdict: "requires-target-migration", requiresTargetMigration: NAME_A, reason: "needs A's code" },
  }, { $comment: "free text" }));
  assert.equal(parsed.size, 2);
  assert.equal(parsed.get(NAME_B).requiresTargetMigration, NAME_A);
  for (const [text, detail] of [
    ["not json", "json"],
    ["[]", "shape"],
    [registryText({}, { other: 1 }), "keys"],
    [JSON.stringify({ schemaVersion: "v0", migrations: {} }), "schemaVersion"],
    [registryText([]), "migrations"],
    [registryText({ "../x": { verdict: "compatible", reason: "r" } }), "entry"],
    [registryText({ [NAME_A]: { verdict: "maybe", reason: "r" } }), "verdict"],
    [registryText({ [NAME_A]: { verdict: "compatible", reason: " " } }), "reason"],
    [registryText({ [NAME_A]: { verdict: "compatible", reason: "r".repeat(501) } }), "reason"],
    [registryText({ [NAME_A]: { verdict: "compatible", reason: "r", extra: true } }), "entry-keys"],
    [registryText({ [NAME_A]: { verdict: "compatible", reason: "r", requiresTargetMigration: NAME_B } }), "entry-keys"],
    [registryText({ [NAME_B]: { verdict: "requires-target-migration", reason: "r" } }), "entry-keys"],
    [registryText({ [NAME_A]: { verdict: "requires-target-migration", requiresTargetMigration: NAME_B, reason: "r" } }), "requiresTargetMigration"],
  ]) {
    assert.throws(() => parseRollbackRegistry(text), codeOf("REHEARSAL_ROLLBACK_REGISTRY_INVALID", detail), detail);
  }
});

test("each migration gets one verdict and any BLOCKED_* blocks the rollback", () => {
  const registry = parseRollbackRegistry(registryText({
    "20261203000000_c": { verdict: "incompatible", reason: "drops a column old code reads" },
    "20261204000000_d": { verdict: "requires-target-migration", requiresTargetMigration: NAME_A, reason: "needs A" },
    "20261205000000_e": { verdict: "compatible", reason: "reviewed" },
  }));
  const migrations = [
    { name: NAME_B, sql: 'CREATE TABLE "B" ("id" TEXT);' },
    { name: "20261203000000_c", sql: "SELECT 1;" },
    { name: "20261204000000_d", sql: 'ALTER TABLE "A" ALTER COLUMN "x" SET NOT NULL;' },
    { name: "20261205000000_e", sql: 'ALTER TABLE "A" DROP COLUMN "x";' },
    { name: "20261206000000_f", sql: 'ALTER TABLE "A" RENAME TO "Z";' },
  ];
  const withA = evaluateRollbackMigrations(migrations, new Set([NAME_A]), registry);
  assert.deepEqual(withA.migrations.map((item) => item.status), ["NOT_FLAGGED", "BLOCKED_INCOMPATIBLE", "REVIEWED_COMPATIBLE", "REVIEWED_COMPATIBLE", "BLOCKED_UNREVIEWED"]);
  assert.deepEqual(withA.migrations[4].findings, ["RENAME"]);
  assert.equal(withA.migrations[1].reason, "drops a column old code reads");
  assert.equal(withA.blocked, true);
  const withoutA = evaluateRollbackMigrations(migrations.slice(2, 4), new Set(), registry);
  assert.deepEqual(withoutA.migrations.map((item) => item.status), ["BLOCKED_REQUIRES", "REVIEWED_COMPATIBLE"]);
  assert.equal(evaluateRollbackMigrations([migrations[0], migrations[3]], new Set(), registry).blocked, false);
  assert.deepEqual(evaluateRollbackMigrations([], new Set(), registry), { migrations: [], blocked: false });
});

test("only added migration files count; any change to existing history fails closed", () => {
  const z = (...parts) => Buffer.from(`${parts.join("\0")}\0`);
  const changes = parseNameStatus(z("A", `prisma/migrations/${NAME_B}/migration.sql`, "A", `prisma/migrations/${NAME_B}/README.md`, "A", `prisma/migrations/${NAME_A}/migration.sql`));
  assert.deepEqual(addedMigrations(changes), [NAME_A, NAME_B]);
  assert.deepEqual(addedMigrations([]), []);
  for (const [status, file] of [
    ["M", `prisma/migrations/${NAME_A}/migration.sql`],
    ["D", `prisma/migrations/${NAME_A}/migration.sql`],
    ["M", "prisma/migrations/migration_lock.toml"],
    ["A", "prisma/migrations/notes.txt"],
    ["A", "prisma/migrations/x/y/z.sql"],
  ]) {
    assert.throws(() => addedMigrations([{ status, path: file }]), codeOf("REHEARSAL_ROLLBACK_MIGRATION_HISTORY_CHANGED"), `${status} ${file}`);
  }
  assert.throws(() => parseNameStatus(Buffer.from("A\0")), codeOf("REHEARSAL_ROLLBACK_GIT_OUTPUT_INVALID"));
});

/**
 * Entries registered before their migration lands on master (A13-03, reviewed with A13-01). Once
 * the migration exists the name can be dropped from this list; nothing else may name a missing one.
 */
const REGISTERED_AHEAD = new Set([
  "20261212130000_audit_log_vendor_created_at_id_idx_preflight",
  "20261212130100_audit_log_vendor_created_at_idx_drop",
]);

test("the repository registry parses, names real migrations, and covers every flagged migration", () => {
  const registry = parseRollbackRegistry(fs.readFileSync(path.join(ROOT, ROLLBACK_REGISTRY_PATH), "utf8"));
  const migrationsDir = path.join(ROOT, "prisma", "migrations");
  const directories = new Set(fs.readdirSync(migrationsDir).filter((name) => fs.statSync(path.join(migrationsDir, name)).isDirectory()));
  assert.ok(registry.size > 0);
  for (const [name, entry] of registry) {
    assert.ok(directories.has(name) || REGISTERED_AHEAD.has(name), `${name} is not a migration`);
    if (entry.requiresTargetMigration) assert.ok(directories.has(entry.requiresTargetMigration), entry.requiresTargetMigration);
  }
  // No upper bound (review MINOR-1): a new migration the detection flags fails CI until its PR
  // registers it, so every master commit from here on can be rehearsed. Before 2026-11-01 the
  // migrations are far more than MAX_MIGRATIONS_BETWEEN behind and can no longer be crossed.
  const sqlOf = (name) => fs.readFileSync(path.join(migrationsDir, name, "migration.sql"), "utf8");
  const uniqueIndexNames = new Set([...directories].flatMap((name) => [...uniqueIndexNamesIn(sqlOf(name))]));
  const flagged = [...directories].filter((name) => name >= "20261101000000").filter((name) => destructiveFindings(sqlOf(name), { uniqueIndexNames }).length > 0);
  assert.ok(flagged.length > 0);
  const missing = flagged.filter((name) => !registry.has(name));
  assert.deepEqual(missing, [], "register these in prisma/rollback-compatibility.json (docs/runbooks/release-rehearsal.md 4.1a)");
});

/* ------------------------------------------------------------------ */
/* checkRollbackTarget against a throwaway git repository              */
/* ------------------------------------------------------------------ */

const temps = [];
after(() => { for (const directory of temps) fs.rmSync(directory, { recursive: true, force: true }); });

function fixtureRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "a1301-rollback-"));
  temps.push(root);
  const globalConfig = path.join(root, "empty-gitconfig");
  fs.writeFileSync(globalConfig, "");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  // Hermetic: no user or system git config, fixed identity and dates.
  const env = {
    PATH: process.env.PATH ?? "", HOME: root, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    GIT_AUTHOR_DATE: "2026-12-12T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-12T00:00:00Z",
  };
  const run = (...args) => {
    const child = spawnSync("git", args, { cwd: repo, env, encoding: "utf8", shell: false, windowsHide: true });
    assert.equal(child.status, 0, `git ${args.join(" ")}: ${child.stderr}`);
    return child.stdout.trim();
  };
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  };
  const commit = (message) => {
    run("add", "--all");
    run("commit", "--quiet", "--message", message);
    return run("rev-parse", "HEAD");
  };
  run("init", "--quiet", "--initial-branch", "master");
  return { repo, run, write, commit };
}

const migration = (name) => `prisma/migrations/${name}/migration.sql`;

/** master: base (init + registry) -> additive -> destructive; a side branch off base; origin/master at the tip. */
function standardHistory({ registry = {}, destructiveSql = 'ALTER TABLE "Vendor" DROP COLUMN "legacy";' } = {}) {
  const fixture = fixtureRepo();
  fixture.write("prisma/migrations/migration_lock.toml", 'provider = "postgresql"\n');
  fixture.write(migration("20260101000000_init"), 'CREATE TABLE "Vendor" ("id" TEXT NOT NULL);\n');
  fixture.write(ROLLBACK_REGISTRY_PATH, registryText(registry));
  const base = fixture.commit("base");
  fixture.write(migration("20261201000000_add_table"), 'CREATE TABLE "Note" ("id" TEXT NOT NULL);\n');
  fixture.write("src/app.ts", "export {};\n");
  const additive = fixture.commit("additive");
  fixture.write(migration("20261202000000_drop_legacy"), `${destructiveSql}\n`);
  const tip = fixture.commit("destructive");
  fixture.run("update-ref", "refs/remotes/origin/master", tip);
  fixture.run("checkout", "--quiet", "-b", "side", base);
  fixture.write("src/side.ts", "export {};\n");
  const side = fixture.commit("side");
  fixture.run("checkout", "--quiet", "master");
  return { ...fixture, base, additive, tip, side, git: makeGit(fixture.repo) };
}

test("an older master commit with only additive migrations in between passes and lists them", () => {
  const world = standardHistory();
  const result = checkRollbackTarget({ sourceSha: world.additive, targetSha: world.base, git: world.git });
  assert.equal(result.blocked, false);
  assert.equal(result.masterSha, world.tip);
  assert.deepEqual(result.migrations, [{ name: "20261201000000_add_table", status: "NOT_FLAGGED", findings: [], reason: null, requiresTargetMigration: null }]);
  // Code-only history between the two commits: nothing to list, still a valid target.
  world.write("src/app.ts", "export const changed = true;\n");
  const codeOnly = world.commit("code only");
  world.run("update-ref", "refs/remotes/origin/master", codeOnly);
  const noMigration = checkRollbackTarget({ sourceSha: codeOnly, targetSha: world.tip, git: world.git });
  assert.deepEqual(noMigration, { sourceSha: codeOnly, targetSha: world.tip, masterSha: codeOnly, migrations: [], blocked: false });
});

test("a destructive migration in between blocks unless the registry reviewed it", () => {
  const unreviewed = standardHistory();
  const blocked = checkRollbackTarget({ sourceSha: unreviewed.tip, targetSha: unreviewed.base, git: unreviewed.git });
  assert.equal(blocked.blocked, true);
  assert.deepEqual(blocked.migrations.map((item) => [item.name, item.status, item.findings]), [
    ["20261201000000_add_table", "NOT_FLAGGED", []],
    ["20261202000000_drop_legacy", "BLOCKED_UNREVIEWED", ["DROP_COLUMN"]],
  ]);

  // The registry is read from the rehearsed commit, so the entry lands with the migration.
  const reviewed = standardHistory();
  reviewed.write(ROLLBACK_REGISTRY_PATH, registryText({ "20261202000000_drop_legacy": { verdict: "compatible", reason: "no code reads legacy" } }));
  const source = reviewed.commit("register");
  reviewed.run("update-ref", "refs/remotes/origin/master", source);
  const passed = checkRollbackTarget({ sourceSha: source, targetSha: reviewed.base, git: reviewed.git });
  assert.equal(passed.blocked, false);
  assert.equal(passed.migrations[1].status, "REVIEWED_COMPATIBLE");
  assert.equal(passed.migrations[1].reason, "no code reads legacy");
});

test("a migration registered as incompatible, or needing a migration the target lacks, blocks", () => {
  const incompatible = standardHistory({ registry: { "20261201000000_add_table": { verdict: "incompatible", reason: "old code cannot run" } }, destructiveSql: "SELECT 1;" });
  const first = checkRollbackTarget({ sourceSha: incompatible.tip, targetSha: incompatible.base, git: incompatible.git });
  assert.equal(first.blocked, true);
  assert.equal(first.migrations[0].status, "BLOCKED_INCOMPATIBLE");

  const requires = standardHistory({
    registry: { "20261202000000_drop_legacy": { verdict: "requires-target-migration", requiresTargetMigration: "20261201000000_add_table", reason: "needs the code that stopped reading legacy" } },
  });
  const tooOld = checkRollbackTarget({ sourceSha: requires.tip, targetSha: requires.base, git: requires.git });
  assert.deepEqual(tooOld.migrations.map((item) => item.status), ["NOT_FLAGGED", "BLOCKED_REQUIRES"]);
  const recentEnough = checkRollbackTarget({ sourceSha: requires.tip, targetSha: requires.additive, git: requires.git });
  assert.equal(recentEnough.blocked, false);
  assert.deepEqual(recentEnough.migrations.map((item) => item.status), ["REVIEWED_COMPATIBLE"]);
});

test("only a 40-hex strict ancestor on master is accepted, checked before git sees it", () => {
  const world = standardHistory();
  const calls = [];
  const spy = (args) => { calls.push(args); return world.git(args); };
  for (const [target, detail] of [["master", "not-40-hex"], ["origin/master", "not-40-hex"], [world.base.slice(0, 12), "not-40-hex"], [world.base.toUpperCase(), "not-40-hex"], [`${world.base}\n`, "not-40-hex"], ["", "not-40-hex"]]) {
    assert.throws(() => checkRollbackTarget({ sourceSha: world.tip, targetSha: target, git: spy }), codeOf("REHEARSAL_ROLLBACK_TARGET_INVALID", detail), JSON.stringify(target));
  }
  assert.throws(() => checkRollbackTarget({ sourceSha: world.tip, targetSha: world.tip, git: spy }), codeOf("REHEARSAL_ROLLBACK_TARGET_INVALID", "same-commit"));
  assert.deepEqual(calls, [], "nothing reached git");
  assert.throws(() => checkRollbackTarget({ sourceSha: "HEAD", targetSha: world.base, git: spy }), codeOf("REHEARSAL_SOURCE_SHA_INVALID"));

  // A side-branch commit, a newer commit than the rehearsed one, and a commit that does not exist.
  assert.throws(() => checkRollbackTarget({ sourceSha: world.tip, targetSha: world.side, git: world.git }), codeOf("REHEARSAL_ROLLBACK_TARGET_NOT_ON_MASTER", "not-ancestor"));
  assert.throws(() => checkRollbackTarget({ sourceSha: world.additive, targetSha: world.tip, git: world.git }), codeOf("REHEARSAL_ROLLBACK_TARGET_NOT_ON_MASTER", "not-ancestor"));
  assert.throws(() => checkRollbackTarget({ sourceSha: world.tip, targetSha: "e".repeat(40), git: world.git }), codeOf("REHEARSAL_ROLLBACK_TARGET_NOT_ON_MASTER", "unknown-commit"));
  // The rehearsed commit itself must be on origin/master.
  assert.throws(() => checkRollbackTarget({ sourceSha: world.side, targetSha: world.base, git: world.git }), codeOf("REHEARSAL_SOURCE_NOT_ON_MASTER"));
  world.run("update-ref", "-d", "refs/remotes/origin/master");
  assert.throws(() => checkRollbackTarget({ sourceSha: world.tip, targetSha: world.base, git: world.git }), codeOf("REHEARSAL_ROLLBACK_MASTER_UNAVAILABLE"));
});

test("a commit of a merged (not squashed) branch is an ancestor but not a master tip, so it is refused", () => {
  const world = standardHistory({ destructiveSql: "SELECT 1;" });
  world.run("merge", "--quiet", "--no-ff", "--no-edit", world.side);
  const merged = world.run("rev-parse", "HEAD");
  world.run("update-ref", "refs/remotes/origin/master", merged);
  assert.throws(() => checkRollbackTarget({ sourceSha: merged, targetSha: world.side, git: world.git }), codeOf("REHEARSAL_ROLLBACK_TARGET_NOT_ON_MASTER", "not-first-parent"));
  assert.equal(checkRollbackTarget({ sourceSha: merged, targetSha: world.tip, git: world.git }).blocked, false);
});

test("dropping a unique index created anywhere in the history blocks; a non-unique one does not", () => {
  const world = standardHistory({ destructiveSql: "SELECT 1;" });
  world.write(migration("20261203000000_indexes"), 'CREATE UNIQUE INDEX "vendor_slug_unique" ON "Vendor"("id");\nCREATE INDEX "Vendor_id_idx" ON "Vendor"("id");\n');
  const indexed = world.commit("indexes");
  world.write(migration("20261204000000_drop_plain"), 'DROP INDEX CONCURRENTLY IF EXISTS "Vendor_id_idx";\n');
  const plain = world.commit("drop plain index");
  world.write(migration("20261205000000_drop_unique"), 'DROP INDEX "vendor_slug_unique";\n');
  const unique = world.commit("drop unique index");
  world.run("update-ref", "refs/remotes/origin/master", unique);
  const result = checkRollbackTarget({ sourceSha: unique, targetSha: indexed, git: world.git });
  assert.deepEqual(result.migrations.map((item) => [item.name, item.status, item.findings]), [
    ["20261204000000_drop_plain", "NOT_FLAGGED", []],
    ["20261205000000_drop_unique", "BLOCKED_UNREVIEWED", ["DROP_UNIQUE_INDEX"]],
  ]);
  assert.equal(checkRollbackTarget({ sourceSha: plain, targetSha: indexed, git: world.git }).blocked, false);
});

test("a foreign key to a changeable column of an existing table needs ON UPDATE CASCADE (A15-05)", () => {
  const NEW = 'CREATE TABLE "N" ("id" TEXT NOT NULL, "vendorId" TEXT NOT NULL);';
  const U = "FOREIGN_KEY_NO_UPDATE_CASCADE";
  const fk = (referenced, onUpdate) => `${NEW} ALTER TABLE "N" ADD CONSTRAINT "N_fkey" FOREIGN KEY ("vendorId", "slug") REFERENCES "Vendor"(${referenced}) ON DELETE CASCADE${onUpdate ? ` ${onUpdate}` : ""};`;
  // Positive: no ON UPDATE (NO ACTION by default), or one that is not CASCADE.
  for (const onUpdate of ["", "ON UPDATE NO ACTION", "ON UPDATE RESTRICT", "ON UPDATE SET NULL", "ON UPDATE SET DEFAULT"]) {
    assert.deepEqual(destructiveFindings(fk('"id", "slug"', onUpdate)), [U], onUpdate || "no ON UPDATE");
  }
  assert.deepEqual(destructiveFindings(`${NEW} CREATE TABLE "M" ("vendorId" TEXT REFERENCES "Vendor"("slug") ON DELETE CASCADE);`), [U]);
  assert.deepEqual(destructiveFindings('ALTER TABLE "Live" ADD COLUMN "k" TEXT REFERENCES "Video"("customerKeyHash") ON DELETE CASCADE ON UPDATE NO ACTION;'), [U]);
  // Reported together with the restricting delete.
  assert.deepEqual(destructiveFindings(`${NEW} ALTER TABLE "N" ADD CONSTRAINT "f" FOREIGN KEY ("a") REFERENCES "Vendor"("slug") ON DELETE RESTRICT;`), [U, "FOREIGN_KEY_RESTRICT_EXISTING_TABLE"]);
  // Negative: ON UPDATE CASCADE (either order), only the primary key or the tenant column, a new table.
  assert.deepEqual(destructiveFindings(fk('"id", "slug"', "ON UPDATE CASCADE")), []);
  assert.deepEqual(destructiveFindings(`${NEW} CREATE TABLE "M" ("vendorId" TEXT REFERENCES "Vendor"("slug") ON UPDATE CASCADE ON DELETE CASCADE);`), []);
  assert.deepEqual(destructiveFindings(`${NEW} ALTER TABLE "N" ADD CONSTRAINT "f" FOREIGN KEY ("vendorId", "primaryPaymentTransactionId", "id") REFERENCES "CommerceOrder"("vendorId", "primaryPaymentTransactionId", "id") ON DELETE CASCADE ON UPDATE CASCADE;`), []);
  assert.deepEqual(destructiveFindings(`${NEW} ALTER TABLE "N" ADD CONSTRAINT "f" FOREIGN KEY ("vendorId", "id") REFERENCES "Live"("vendorId", "id") ON DELETE CASCADE ON UPDATE NO ACTION;`), []);
  assert.deepEqual(destructiveFindings(`${NEW} ALTER TABLE "N" ADD CONSTRAINT "f" FOREIGN KEY ("liveId") REFERENCES "Live"("id") ON DELETE CASCADE;`), []);
  assert.deepEqual(destructiveFindings(`${NEW} ALTER TABLE "N" ADD CONSTRAINT "f" FOREIGN KEY ("liveId") REFERENCES "Live" ON DELETE CASCADE;`), []);
  assert.deepEqual(destructiveFindings('CREATE TABLE "Coupon" ("id" TEXT, "slug" TEXT UNIQUE); CREATE TABLE "Redemption" ("slug" TEXT REFERENCES "Coupon"("slug") ON DELETE CASCADE);'), []);
});

test("a rewritten migration, a missing registry or too many migrations in between fail closed", () => {
  const edited = standardHistory();
  edited.write(migration("20261201000000_add_table"), 'CREATE TABLE "Note" ("id" TEXT);\n');
  const source = edited.commit("edit an applied migration");
  edited.run("update-ref", "refs/remotes/origin/master", source);
  assert.throws(() => checkRollbackTarget({ sourceSha: source, targetSha: edited.additive, git: edited.git }), codeOf("REHEARSAL_ROLLBACK_MIGRATION_HISTORY_CHANGED"));

  const unregistered = standardHistory();
  unregistered.run("rm", "--quiet", ROLLBACK_REGISTRY_PATH);
  const withoutRegistry = unregistered.commit("drop registry");
  unregistered.run("update-ref", "refs/remotes/origin/master", withoutRegistry);
  assert.throws(() => checkRollbackTarget({ sourceSha: withoutRegistry, targetSha: unregistered.base, git: unregistered.git }), codeOf("REHEARSAL_ROLLBACK_REGISTRY_MISSING"));

  const far = standardHistory({ destructiveSql: "SELECT 1;" });
  for (let index = 0; index <= MAX_MIGRATIONS_BETWEEN; index += 1) far.write(migration(`2026121${String(index).padStart(3, "0")}0000_m${index}`), "SELECT 1;\n");
  const many = far.commit("many");
  far.run("update-ref", "refs/remotes/origin/master", many);
  assert.throws(() => checkRollbackTarget({ sourceSha: many, targetSha: far.additive, git: far.git }), codeOf("REHEARSAL_ROLLBACK_TARGET_TOO_FAR"));
});
