// A13-01: before the staging release rehearsal rolls the fixed staging alias back to an OLDER
// master commit (workflow input `rollback_target_sha`), prove from git alone that
//   1. the target is a full 40-hex commit that is a strict ancestor of the commit being rehearsed
//      and of origin/master (no branch name, tag, PR ref or fork commit is accepted), and
//   2. the schema the old code would run against is one it can live with: every migration added
//      between the target and the rehearsed commit is listed, and the check fails when one of them
//      is registered as incompatible in prisma/rollback-compatibility.json, or carries DDL that
//      usually breaks older code (DROP/RENAME/type change/NOT NULL ...) without a reviewed entry.
// Run by the `rollback-check` job of .github/workflows/staging-release-rehearsal.yml, which has no
// secret and only `contents: read`; nothing here talks to Vercel, GitHub or a database.
//
// Only Node built-ins are imported. git runs with shell: false and only after both commits passed
// the 40-hex check, so no input reaches git as an option or a ref expression.
import { spawnSync } from "node:child_process";
import os from "node:os";

export const ROLLBACK_REGISTRY_PATH = "prisma/rollback-compatibility.json";
export const ROLLBACK_REGISTRY_SCHEMA = "celebratedeal-rollback-compatibility/v1";
/** Keeps the report readable and the old code recent enough to share /api/health's shape. */
export const MAX_MIGRATIONS_BETWEEN = 40;
export const VERDICTS = Object.freeze(["compatible", "incompatible", "requires-target-migration"]);

const SAFE_SHA = /^[0-9a-f]{40}$/u;
export const MIGRATION_NAME = /^\d{12,14}_[a-z0-9_]+$/u;
const MIGRATION_SQL = /^prisma\/migrations\/(\d{12,14}_[a-z0-9_]+)\/migration\.sql$/u;
const MIGRATION_FILE = /^prisma\/migrations\/(\d{12,14}_[a-z0-9_]+)\/[A-Za-z0-9_.-]{1,64}$/u;
const MAX_REASON_LENGTH = 500;
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;

/**
 * Statements that usually break code written for the schema before them: it reads or writes a
 * column, table or type that is gone or renamed, sends a value the new type rejects, or inserts
 * without a column that is now required. Best effort (a CHECK or unique index can break old writes
 * too); prisma/rollback-compatibility.json is the authoritative list.
 */
export const DESTRUCTIVE_PATTERNS = Object.freeze([
  ["DROP_TABLE", /\bDROP\s+TABLE\b/iu],
  ["DROP_COLUMN", /\bDROP\s+COLUMN\b/iu],
  ["DROP_TYPE", /\bDROP\s+TYPE\b/iu],
  ["DROP_SCHEMA", /\bDROP\s+SCHEMA\b/iu],
  ["TRUNCATE", /\bTRUNCATE\b/iu],
  ["RENAME", /\bRENAME\b/iu],
  ["COLUMN_TYPE_CHANGE", /\bALTER\s+COLUMN\s+(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+(?:SET\s+DATA\s+)?TYPE\b/iu],
  ["SET_NOT_NULL", /\bSET\s+NOT\s+NULL\b/iu],
]);
/** One ADD COLUMN clause: up to the next top-level comma or semicolon (one level of parentheses). */
const ADD_COLUMN_CLAUSE = /\bADD\s+COLUMN\b(?:[^,;()]|\([^()]*\))*/giu;

export class RollbackCheckError extends Error {
  constructor(code, detail = "") {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

const fail = (code, detail) => { throw new RollbackCheckError(code, detail); };

/** SQL without comments. String contents stay: DDL inside EXECUTE format('...') is still checked. */
export function stripSqlComments(sql) {
  return String(sql ?? "").replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/--[^\r\n]*/gu, "");
}

/** Sorted, unique codes of the DESTRUCTIVE_PATTERNS found in one migration's SQL. */
export function destructiveFindings(sql) {
  const text = stripSqlComments(sql);
  const found = new Set();
  for (const [code, pattern] of DESTRUCTIVE_PATTERNS) if (pattern.test(text)) found.add(code);
  for (const match of text.matchAll(ADD_COLUMN_CLAUSE)) {
    if (/\bNOT\s+NULL\b/iu.test(match[0]) && !/\bDEFAULT\b/iu.test(match[0])) found.add("ADD_COLUMN_NOT_NULL_WITHOUT_DEFAULT");
  }
  return [...found].sort();
}

/**
 * prisma/rollback-compatibility.json, checked strictly:
 *   { "schemaVersion": "...v1", "migrations": { "<migration>": { "verdict": ..., "reason": "...",
 *     "requiresTargetMigration": "<migration>" (only with verdict requires-target-migration) } } }
 * Anything else fails closed.
 */
export function parseRollbackRegistry(text) {
  let body;
  try { body = JSON.parse(String(text)); } catch { fail("REHEARSAL_ROLLBACK_REGISTRY_INVALID", "json"); }
  if (body === null || typeof body !== "object" || Array.isArray(body)) fail("REHEARSAL_ROLLBACK_REGISTRY_INVALID", "shape");
  const keys = Object.keys(body).sort().join(",");
  if (keys !== "$comment,migrations,schemaVersion" && keys !== "migrations,schemaVersion") fail("REHEARSAL_ROLLBACK_REGISTRY_INVALID", "keys");
  if (body.schemaVersion !== ROLLBACK_REGISTRY_SCHEMA) fail("REHEARSAL_ROLLBACK_REGISTRY_INVALID", "schemaVersion");
  const migrations = body.migrations;
  if (migrations === null || typeof migrations !== "object" || Array.isArray(migrations)) fail("REHEARSAL_ROLLBACK_REGISTRY_INVALID", "migrations");
  const entries = new Map();
  for (const [name, entry] of Object.entries(migrations)) {
    if (!MIGRATION_NAME.test(name) || entry === null || typeof entry !== "object" || Array.isArray(entry)) fail("REHEARSAL_ROLLBACK_REGISTRY_INVALID", "entry");
    if (!VERDICTS.includes(entry.verdict)) fail("REHEARSAL_ROLLBACK_REGISTRY_INVALID", "verdict");
    if (typeof entry.reason !== "string" || entry.reason.trim() === "" || entry.reason.length > MAX_REASON_LENGTH) fail("REHEARSAL_ROLLBACK_REGISTRY_INVALID", "reason");
    const requires = entry.verdict === "requires-target-migration";
    const expected = requires ? "reason,requiresTargetMigration,verdict" : "reason,verdict";
    if (Object.keys(entry).sort().join(",") !== expected) fail("REHEARSAL_ROLLBACK_REGISTRY_INVALID", "entry-keys");
    if (requires && (!MIGRATION_NAME.test(String(entry.requiresTargetMigration)) || entry.requiresTargetMigration >= name)) {
      fail("REHEARSAL_ROLLBACK_REGISTRY_INVALID", "requiresTargetMigration");
    }
    entries.set(name, Object.freeze({ ...entry }));
  }
  return entries;
}

/**
 * One verdict per migration added between the rollback target and the rehearsed commit.
 *   ADDITIVE             no registry entry, none of the destructive patterns
 *   REVIEWED_COMPATIBLE  registry says compatible, or requires a migration the target already has
 *   BLOCKED_INCOMPATIBLE registry says incompatible
 *   BLOCKED_REQUIRES     registry requires a migration the target does not have
 *   BLOCKED_UNREVIEWED   destructive pattern found and no registry entry
 */
export function evaluateRollbackMigrations(newMigrations, targetMigrations, registry) {
  const results = [];
  for (const { name, sql } of newMigrations) {
    const findings = destructiveFindings(sql);
    const entry = registry.get(name);
    let status;
    if (entry?.verdict === "incompatible") status = "BLOCKED_INCOMPATIBLE";
    else if (entry?.verdict === "requires-target-migration") status = targetMigrations.has(entry.requiresTargetMigration) ? "REVIEWED_COMPATIBLE" : "BLOCKED_REQUIRES";
    else if (entry?.verdict === "compatible") status = "REVIEWED_COMPATIBLE";
    else status = findings.length > 0 ? "BLOCKED_UNREVIEWED" : "ADDITIVE";
    results.push({
      name,
      status,
      findings,
      reason: entry?.reason ?? null,
      requiresTargetMigration: entry?.requiresTargetMigration ?? null,
    });
  }
  return { migrations: results, blocked: results.some((item) => item.status.startsWith("BLOCKED_")) };
}

/** `git diff --name-status -z` output into [{ status, path }]. */
export function parseNameStatus(buffer) {
  const parts = Buffer.isBuffer(buffer) ? buffer.toString("utf8").split("\0") : String(buffer ?? "").split("\0");
  if (parts.at(-1) === "") parts.pop();
  if (parts.length % 2 !== 0) fail("REHEARSAL_ROLLBACK_GIT_OUTPUT_INVALID");
  const changes = [];
  for (let index = 0; index < parts.length; index += 2) changes.push({ status: parts[index], path: parts[index + 1] });
  return changes;
}

/**
 * Migrations added between the two commits. Forward-only history: an existing migration that was
 * modified, deleted or renamed, a changed migration_lock.toml or any unexpected path fails.
 */
export function addedMigrations(changes) {
  const names = new Set();
  for (const { status, path } of changes) {
    if (status === "A" && MIGRATION_SQL.test(path)) {
      names.add(MIGRATION_SQL.exec(path)[1]);
      continue;
    }
    if (status === "A" && MIGRATION_FILE.test(path)) continue;
    fail("REHEARSAL_ROLLBACK_MIGRATION_HISTORY_CHANGED", MIGRATION_FILE.test(path) || path === "prisma/migrations/migration_lock.toml" ? `${status} ${path}` : status.replace(/[^A-Z0-9]/gu, ""));
  }
  return [...names].sort();
}

function gitEnvironment(env) {
  return {
    PATH: env.PATH ?? "",
    HOME: env.HOME ?? os.homedir(),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
}

/** spawnSync-based git; returns { status, stdout: Buffer }. */
export function makeGit(cwd, env = process.env) {
  const gitEnv = gitEnvironment(env);
  return (args) => {
    const child = spawnSync("git", args, { cwd, env: gitEnv, shell: false, windowsHide: true, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER });
    return { status: child.error ? null : child.status, stdout: child.stdout ?? Buffer.alloc(0) };
  };
}

function gitText(git, args, code) {
  const result = git(args);
  if (result.status !== 0) fail(code);
  return result.stdout;
}

/** 0 = ancestor, 1 = not an ancestor, anything else fails closed. */
function isAncestor(git, ancestor, descendant) {
  const result = git(["merge-base", "--is-ancestor", ancestor, descendant]);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  return fail("REHEARSAL_ROLLBACK_GIT_FAILED", "merge-base");
}

/**
 * The whole check. `sourceSha` is the commit the rehearsal deploys (the preflight's protected
 * master tip); `targetSha` the older commit to roll back to. Returns
 * { targetSha, sourceSha, migrations, blocked }; throws RollbackCheckError with a fixed code.
 */
export function checkRollbackTarget({ sourceSha, targetSha, git }) {
  if (!SAFE_SHA.test(String(sourceSha ?? ""))) fail("REHEARSAL_SOURCE_SHA_INVALID");
  if (!SAFE_SHA.test(String(targetSha ?? ""))) fail("REHEARSAL_ROLLBACK_TARGET_INVALID", "not-40-hex");
  if (targetSha === sourceSha) fail("REHEARSAL_ROLLBACK_TARGET_INVALID", "same-commit");
  if (git(["cat-file", "-e", `${sourceSha}^{commit}`]).status !== 0) fail("REHEARSAL_SOURCE_COMMIT_UNAVAILABLE");
  if (git(["cat-file", "-e", `${targetSha}^{commit}`]).status !== 0) fail("REHEARSAL_ROLLBACK_TARGET_NOT_ON_MASTER", "unknown-commit");
  const masterSha = gitText(git, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/master^{commit}"], "REHEARSAL_ROLLBACK_MASTER_UNAVAILABLE").toString("utf8").trim();
  if (!SAFE_SHA.test(masterSha)) fail("REHEARSAL_ROLLBACK_MASTER_UNAVAILABLE");
  if (!isAncestor(git, sourceSha, masterSha)) fail("REHEARSAL_SOURCE_NOT_ON_MASTER");
  if (!isAncestor(git, targetSha, masterSha) || !isAncestor(git, targetSha, sourceSha)) fail("REHEARSAL_ROLLBACK_TARGET_NOT_ON_MASTER", "not-ancestor");

  const diff = gitText(git, ["diff", "--name-status", "--no-renames", "-z", targetSha, sourceSha, "--", "prisma/migrations"], "REHEARSAL_ROLLBACK_GIT_FAILED");
  const names = addedMigrations(parseNameStatus(diff));
  if (names.length > MAX_MIGRATIONS_BETWEEN) fail("REHEARSAL_ROLLBACK_TARGET_TOO_FAR", `migrations=${names.length}`);

  const targetList = git(["ls-tree", "-z", "--name-only", `${targetSha}:prisma/migrations`]);
  if (targetList.status !== 0) fail("REHEARSAL_ROLLBACK_TARGET_HAS_NO_MIGRATIONS");
  const targetMigrations = new Set(targetList.stdout.toString("utf8").split("\0").filter((name) => MIGRATION_NAME.test(name)));
  if (targetMigrations.size === 0) fail("REHEARSAL_ROLLBACK_TARGET_HAS_NO_MIGRATIONS");

  const registryText = git(["show", `${sourceSha}:${ROLLBACK_REGISTRY_PATH}`]);
  if (registryText.status !== 0) fail("REHEARSAL_ROLLBACK_REGISTRY_MISSING");
  const registry = parseRollbackRegistry(registryText.stdout.toString("utf8"));

  const newMigrations = names.map((name) => ({
    name,
    sql: gitText(git, ["show", `${sourceSha}:prisma/migrations/${name}/migration.sql`], "REHEARSAL_ROLLBACK_GIT_FAILED").toString("utf8"),
  }));
  const evaluated = evaluateRollbackMigrations(newMigrations, targetMigrations, registry);
  return { sourceSha, targetSha, masterSha, ...evaluated };
}
