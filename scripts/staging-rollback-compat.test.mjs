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
  // Additive constraints and data fixes are not flagged by pattern (the registry covers those that break old code).
  assert.deepEqual(destructiveFindings('ALTER TABLE "A" ADD CONSTRAINT "c" CHECK ("x" IS NOT NULL) NOT VALID; UPDATE "A" SET "x" = 1; DROP INDEX "i";'), []);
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
  assert.deepEqual(withA.migrations.map((item) => item.status), ["ADDITIVE", "BLOCKED_INCOMPATIBLE", "REVIEWED_COMPATIBLE", "REVIEWED_COMPATIBLE", "BLOCKED_UNREVIEWED"]);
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

test("the repository registry parses and every entry names a real migration", () => {
  const registry = parseRollbackRegistry(fs.readFileSync(path.join(ROOT, ROLLBACK_REGISTRY_PATH), "utf8"));
  const directories = new Set(fs.readdirSync(path.join(ROOT, "prisma", "migrations")));
  assert.ok(registry.size > 0);
  for (const [name, entry] of registry) {
    assert.ok(directories.has(name), name);
    if (entry.requiresTargetMigration) assert.ok(directories.has(entry.requiresTargetMigration), entry.requiresTargetMigration);
  }
  // Every migration up to this change that the patterns flag has a reviewed entry (frozen list: a
  // later migration is checked when a rehearsal rolls back across it, not by this test).
  const flagged = [...directories].filter((name) => name >= "20261101000000" && name <= "20261212100000_user_email_change_request_verified_by_required")
    .filter((name) => destructiveFindings(fs.readFileSync(path.join(ROOT, "prisma", "migrations", name, "migration.sql"), "utf8")).length > 0);
  assert.ok(flagged.length > 0);
  for (const name of flagged) assert.ok(registry.has(name), name);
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
  assert.deepEqual(result.migrations, [{ name: "20261201000000_add_table", status: "ADDITIVE", findings: [], reason: null, requiresTargetMigration: null }]);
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
    ["20261201000000_add_table", "ADDITIVE", []],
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
  assert.deepEqual(tooOld.migrations.map((item) => item.status), ["ADDITIVE", "BLOCKED_REQUIRES"]);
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
