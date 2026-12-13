// A13-01: before the staging release rehearsal rolls the fixed staging alias back to an OLDER
// master commit (workflow input `rollback_target_sha`), prove from git alone that
//   1. the target is a full 40-hex commit that is a strict ancestor of the commit being rehearsed
//      and of origin/master (no branch name, tag, PR ref or fork commit is accepted), and
//   2. the schema the old code would run against is one it can live with: every migration added
//      between the target and the rehearsed commit is listed, and the check fails when one of them
//      is registered as incompatible in prisma/rollback-compatibility.json, or carries DDL that
//      often breaks older code (see DESTRUCTIVE_PATTERNS and destructiveFindings) without a
//      reviewed entry.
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

export class RollbackCheckError extends Error {
  constructor(code, detail = "") {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

const fail = (code, detail) => { throw new RollbackCheckError(code, detail); };

/**
 * Statements that often break code written for the schema before them: it reads or writes a column,
 * table or type that is gone or renamed, sends a value the new type or a new constraint rejects,
 * inserts without a column that is now required or lost its default, reads a NULL or an enum value
 * its Prisma Client does not expect, or runs into a trigger or function it does not know about.
 * Best effort and deliberately broad (a hit is reviewed and registered, often as compatible);
 * prisma/rollback-compatibility.json is the authoritative list.
 *
 * Deliberately NOT flagged: DROP INDEX of a non-unique index (Prisma Client never names an index,
 * so older code only gets another query plan), plain CREATE INDEX, CREATE TABLE and nullable
 * ADD COLUMN, DO blocks that only check or RAISE, and data fixes (UPDATE/INSERT/DELETE). Also
 * (A14-04): ENABLE ROW LEVEL SECURITY (the application connects as the table owner and no table
 * is FORCEd, 20261020090000_enable_rls_all_tables), ALTER COLUMN ... SET DEFAULT (older code that
 * omits the column only gets another value its schema already allows), GRANT, VALIDATE CONSTRAINT
 * (the NOT VALID constraint already applied to every write), DISABLE TRIGGER/RULE, and a new
 * table's own policies, FORCE and REVOKE (older code never touches a table it does not know).
 *
 * A14-04 (A13-01 review MINOR-1) added the privilege, row-level-security, foreign-key and object
 * blind spots: REVOKE, FORCE ROW LEVEL SECURITY, CREATE/ALTER/DROP POLICY, a foreign key whose
 * ON DELETE is RESTRICT or NO ACTION (the default) pointing at an existing table, owner or role
 * changes, SET SCHEMA, CREATE/ALTER/DROP/ENABLE RULE, ENABLE TRIGGER, DROP of a sequence, view,
 * domain or extension, ALTER SEQUENCE/DOMAIN/CONSTRAINT, and identity or generated changes.
 */
export const DESTRUCTIVE_PATTERNS = Object.freeze([
  ["DROP_TABLE", /\bDROP\s+TABLE\b/iu],
  ["DROP_COLUMN", /\bDROP\s+COLUMN\b/iu],
  ["DROP_TYPE", /\bDROP\s+TYPE\b/iu],
  ["DROP_SCHEMA", /\bDROP\s+SCHEMA\b/iu],
  ["DROP_OTHER_OBJECT", /\bDROP\s+(?:SEQUENCE|VIEW|MATERIALIZED\s+VIEW|DOMAIN|EXTENSION)\b/iu],
  ["TRUNCATE", /\bTRUNCATE\b/iu],
  ["RENAME", /\bRENAME\b/iu],
  ["SET_SCHEMA", /\bALTER\b[^;]*?\bSET\s+SCHEMA\b/iu],
  ["SET_NOT_NULL", /\bSET\s+NOT\s+NULL\b/iu],
  ["DROP_NOT_NULL", /\bDROP\s+NOT\s+NULL\b/iu],
  ["DROP_DEFAULT", /\bDROP\s+DEFAULT\b/iu],
  ["DROP_CONSTRAINT", /\bDROP\s+CONSTRAINT\b/iu],
  ["ALTER_CONSTRAINT", /\bALTER\s+CONSTRAINT\b/iu],
  ["COLUMN_IDENTITY_OR_GENERATED", /\b(?:ADD|SET|DROP)\s+(?:GENERATED|IDENTITY|EXPRESSION)\b/iu],
  ["ALTER_SEQUENCE_OR_DOMAIN", /\bALTER\s+(?:SEQUENCE|DOMAIN)\b/iu],
  ["ENUM_ADD_VALUE", /\bALTER\s+TYPE\b[^;]*?\bADD\s+VALUE\b/iu],
  ["TRIGGER", /\b(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?|DROP\s+|ALTER\s+|ENABLE\s+(?:ALWAYS\s+|REPLICA\s+)?)TRIGGER\b/iu],
  ["RULE", /\b(?:CREATE\s+(?:OR\s+REPLACE\s+)?|DROP\s+|ALTER\s+|ENABLE\s+(?:ALWAYS\s+|REPLICA\s+)?)RULE\b/iu],
  ["FUNCTION", /\b(?:CREATE\s+(?:OR\s+REPLACE\s+)?|DROP\s+|ALTER\s+)(?:FUNCTION|PROCEDURE)\b/iu],
  // Who owns or may use an object: older code connects as one role and loses access.
  ["OWNER_OR_ROLE_CHANGE", /\bOWNER\s+TO\b|\b(?:REASSIGN|DROP)\s+OWNED\b|\b(?:CREATE|ALTER|DROP)\s+(?:ROLE|USER|GROUP)\b(?!\s+MAPPING\b)|\bSET\s+(?:(?:LOCAL|SESSION)\s+)?(?:ROLE|SESSION\s+AUTHORIZATION)\b(?!\s*=)/iu],
]);

const IDENT = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const QUALIFIED = String.raw`${IDENT}(?:\s*\.\s*${IDENT})?`;
/** A format() placeholder for a table name (`%I`, `%I.%I`): the table is unknown, so it counts as existing. */
const PLACEHOLDER = String.raw`%[IsL](?:\s*\.\s*%[IsL])?`;
// CREATE TABLE IF NOT EXISTS may name a table that already exists, so it does not count as new.
const CREATE_TABLE = new RegExp(String.raw`\bCREATE\s+(?:(?:GLOBAL\s+|LOCAL\s+)?(?:TEMPORARY|TEMP)\s+|UNLOGGED\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?(${QUALIFIED})`, "giu");
const ALTER_TABLE = new RegExp(String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(${QUALIFIED}|${PLACEHOLDER})`, "giu");
/** FORCE (not NO FORCE) ROW LEVEL SECURITY: the owner the application connects as becomes subject to policies. */
const FORCE_RLS = /(?<!\bNO\s+)\bFORCE\s+ROW\s+LEVEL\s+SECURITY\b/giu;
const POLICY_KEYWORD = /\b(?:CREATE|ALTER|DROP)\s+POLICY\b/giu;
const POLICY_TARGET = new RegExp(String.raw`(?:CREATE|ALTER|DROP)\s+POLICY\s+(?:IF\s+EXISTS\s+)?${IDENT}\s+ON\s+(${QUALIFIED})`, "iuy");
const REVOKE_KEYWORD = /\bREVOKE\b/giu;
/** REVOKE ... ON [TABLE] t[, u] FROM ...; ON ALL TABLES, SEQUENCE, FUNCTION, SCHEMA etc. do not match and stay flagged. */
const REVOKE_TABLES = new RegExp(String.raw`REVOKE\b[^;]*?\bON\s+(?:TABLE\s+)?(${QUALIFIED}(?:\s*,\s*${QUALIFIED})*)\s+FROM\b`, "iuy");
const FK_OPTION = String.raw`(?:MATCH\s+(?:FULL|PARTIAL|SIMPLE)|ON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|RESTRICT|NO\s+ACTION|SET\s+NULL|SET\s+DEFAULT)(?:\s*\([^()]*\))?|NOT\s+DEFERRABLE|DEFERRABLE|INITIALLY\s+(?:DEFERRED|IMMEDIATE)|NOT\s+VALID)`;
/** REFERENCES <table> [(columns)] [options]; `GRANT REFERENCES ON ...` is a privilege, not a foreign key. */
const REFERENCES = new RegExp(String.raw`\bREFERENCES\s+(?!ON\b)(${QUALIFIED}|${PLACEHOLDER})\s*(?:\([^()]*\))?((?:\s*${FK_OPTION})*)`, "giu");
const ON_DELETE = /\bON\s+DELETE\s+(CASCADE|RESTRICT|NO\s+ACTION|SET\s+NULL|SET\s+DEFAULT)\b/iu;
const CREATE_UNIQUE_INDEX = new RegExp(String.raw`\bCREATE\s+UNIQUE\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(${IDENT})\s+ON\s+(?:ONLY\s+)?(${QUALIFIED})`, "giu");
const DROP_INDEX = new RegExp(String.raw`\bDROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?(${QUALIFIED}(?:\s*,\s*${QUALIFIED})*)`, "giu");
const ADD_CONSTRAINT = /\bADD\s+(?:CONSTRAINT\b|CHECK\b|UNIQUE\b|PRIMARY\s+KEY\b|FOREIGN\s+KEY\b|EXCLUDE\b)/iu;
/** One ADD [COLUMN] clause of ALTER TABLE, up to the next top-level comma (one level of parentheses). */
const ADD_COLUMN_CLAUSE = new RegExp(String.raw`\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?!(?:CONSTRAINT|CHECK|UNIQUE|PRIMARY|FOREIGN|EXCLUDE|VALUE)\b)${IDENT}(?:[^,()]|\([^()]*\))*`, "giu");
const COLUMN_TYPE_CHANGE = new RegExp(String.raw`\bALTER\s+(?:COLUMN\s+)?(?!(?:TABLE|TYPE|INDEX|SEQUENCE|FUNCTION|TRIGGER)\b)${IDENT}\s+(?:SET\s+DATA\s+)?TYPE\b`, "iu");

/** Unquoted names fold to lower case, quoted ones keep their case; the schema prefix is dropped. */
function identifierKey(qualified) {
  const parts = [...String(qualified).matchAll(new RegExp(IDENT, "gu"))].map((match) => match[0]);
  const last = parts.at(-1) ?? "";
  return last.startsWith('"') ? last.slice(1, -1).replaceAll('""', '"') : last.toLowerCase();
}

/**
 * SQL without comments, split into statements at semicolons outside quotes. Text in single quotes
 * stays (DDL inside EXECUTE format('...') is still checked) and a `--` or `/*` inside it is text,
 * not a comment. Dollar-quoted bodies (DO $$ ... $$, function bodies) are scanned like plain SQL.
 */
export function sqlStatements(sql) {
  const text = String(sql ?? "");
  const statements = [];
  let current = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    if (char === "-" && next === "-") {
      const end = text.indexOf("\n", index);
      index = end === -1 ? text.length : end;
      current += " ";
      continue;
    }
    if (char === "/" && next === "*") {
      const end = text.indexOf("*/", index + 2);
      index = end === -1 ? text.length : end + 2;
      current += " ";
      continue;
    }
    if (char === "'" || char === '"') {
      // Doubled quotes stay inside the literal or identifier.
      let end = index + 1;
      for (;;) {
        const close = text.indexOf(char, end);
        if (close === -1) { end = text.length; break; }
        if (text[close + 1] === char) { end = close + 2; continue; }
        end = close + 1;
        break;
      }
      current += text.slice(index, end);
      index = end;
      continue;
    }
    if (char === ";") {
      if (current.trim() !== "") statements.push(current);
      current = "";
      index += 1;
      continue;
    }
    current += char;
    index += 1;
  }
  if (current.trim() !== "") statements.push(current);
  return statements;
}

/** SQL without comments (kept for callers that want one string). */
export function stripSqlComments(sql) {
  return sqlStatements(sql).join(";\n");
}

/** Names of unique indexes this SQL creates (CREATE UNIQUE INDEX), as identifierKey keys. */
export function uniqueIndexNamesIn(sql) {
  const names = new Set();
  for (const statement of sqlStatements(sql)) {
    for (const match of statement.matchAll(CREATE_UNIQUE_INDEX)) names.add(identifierKey(match[1]));
  }
  return names;
}

/**
 * Sorted, unique finding codes for one migration's SQL. `uniqueIndexNames`: the unique indexes the
 * history creates (DROP INDEX of one of them, or of a Prisma `_key` index, is flagged; a non-unique
 * index is not).
 */
export function destructiveFindings(sql, { uniqueIndexNames = new Set() } = {}) {
  const statements = sqlStatements(sql);
  const created = new Set();
  for (const statement of statements) for (const match of statement.matchAll(CREATE_TABLE)) if (!match[1]) created.add(identifierKey(match[2]));
  // A placeholder (`%I`) or an unparsable name is never a table this migration created.
  const isNew = (name) => !/^%/u.test(name) && created.has(identifierKey(name));
  const found = new Set();
  for (const statement of statements) {
    for (const [code, pattern] of DESTRUCTIVE_PATTERNS) if (pattern.test(statement)) found.add(code);
    // A new RLS policy (or a changed or dropped one) on an existing table; only a new table's own is safe.
    for (const match of statement.matchAll(POLICY_KEYWORD)) {
      POLICY_TARGET.lastIndex = match.index;
      const target = POLICY_TARGET.exec(statement);
      if (!target || !isNew(target[1])) found.add("POLICY");
    }
    // REVOKE takes privileges older code may rely on (directly or through PUBLIC); only a new table's own is safe.
    for (const match of statement.matchAll(REVOKE_KEYWORD)) {
      REVOKE_TABLES.lastIndex = match.index;
      const target = REVOKE_TABLES.exec(statement);
      const tables = target ? [...target[1].matchAll(new RegExp(QUALIFIED, "gu"))].map((item) => item[0]) : [];
      if (tables.length === 0 || !tables.every(isNew)) found.add("REVOKE");
    }
    // A foreign key that refuses the delete (RESTRICT, NO ACTION or no ON DELETE at all) pointing at an
    // existing table: older code deleting a row there fails once newer code linked a row to it. A key
    // pointing at a table this migration creates only guards rows older code never deletes.
    for (const match of statement.matchAll(REFERENCES)) {
      const onDelete = ON_DELETE.exec(match[2]);
      const refuses = !onDelete || /^(?:RESTRICT|NO\s+ACTION)$/iu.test(onDelete[1]);
      if (refuses && !isNew(match[1])) found.add("FOREIGN_KEY_RESTRICT_EXISTING_TABLE");
    }
    let forceOnNewTables = 0;
    for (const match of statement.matchAll(DROP_INDEX)) {
      for (const name of match[1].split(",")) {
        const key = identifierKey(name.trim());
        if (uniqueIndexNames.has(key) || key.endsWith("_key")) found.add("DROP_UNIQUE_INDEX");
      }
    }
    for (const match of statement.matchAll(CREATE_UNIQUE_INDEX)) {
      if (!isNew(match[2])) found.add("ADD_UNIQUE_INDEX_EXISTING_TABLE");
    }
    const alters = [...statement.matchAll(ALTER_TABLE)];
    for (const [position, match] of alters.entries()) {
      const body = statement.slice(match.index + match[0].length, alters[position + 1]?.index ?? statement.length);
      const existing = !isNew(match[1]);
      if (!existing) forceOnNewTables += [...body.matchAll(FORCE_RLS)].length;
      if (existing && ADD_CONSTRAINT.test(body)) found.add("ADD_CONSTRAINT_EXISTING_TABLE");
      if (COLUMN_TYPE_CHANGE.test(body)) found.add("COLUMN_TYPE_CHANGE");
      for (const clause of body.matchAll(ADD_COLUMN_CLAUSE)) {
        if (/\bNOT\s+NULL\b/iu.test(clause[0]) && !/\bDEFAULT\b/iu.test(clause[0])) found.add("ADD_COLUMN_NOT_NULL_WITHOUT_DEFAULT");
      }
    }
    // FORCE ROW LEVEL SECURITY anywhere but on a table this migration creates (also inside EXECUTE format).
    if ([...statement.matchAll(FORCE_RLS)].length > forceOnNewTables) found.add("FORCE_ROW_LEVEL_SECURITY");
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
 *   NOT_FLAGGED          no registry entry and the best-effort detection found nothing (that is
 *                        not proof of compatibility: the registry is authoritative)
 *   REVIEWED_COMPATIBLE  registry says compatible, or requires a migration the target already has
 *   BLOCKED_INCOMPATIBLE registry says incompatible
 *   BLOCKED_REQUIRES     registry requires a migration the target does not have
 *   BLOCKED_UNREVIEWED   destructive pattern found and no registry entry
 */
export function evaluateRollbackMigrations(newMigrations, targetMigrations, registry, { uniqueIndexNames = new Set() } = {}) {
  const results = [];
  for (const { name, sql } of newMigrations) {
    const findings = destructiveFindings(sql, { uniqueIndexNames });
    const entry = registry.get(name);
    let status;
    if (entry?.verdict === "incompatible") status = "BLOCKED_INCOMPATIBLE";
    else if (entry?.verdict === "requires-target-migration") status = targetMigrations.has(entry.requiresTargetMigration) ? "REVIEWED_COMPATIBLE" : "BLOCKED_REQUIRES";
    else if (entry?.verdict === "compatible") status = "REVIEWED_COMPATIBLE";
    else status = findings.length > 0 ? "BLOCKED_UNREVIEWED" : "NOT_FLAGGED";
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

/**
 * Unique index names the rehearsed commit's migrations create (one `git grep`, not one read per
 * file). Prisma writes CREATE UNIQUE INDEX "<name>" ON ... on one line; a `_key` suffix is
 * treated as unique by destructiveFindings anyway.
 */
function uniqueIndexNamesAt(git, sha) {
  const result = git(["grep", "-h", "-i", "-I", "-E", "-o", "CREATE[[:space:]]+UNIQUE[[:space:]]+INDEX[^;]*", sha, "--", "prisma/migrations"]);
  if (result.status === 1) return new Set();
  if (result.status !== 0) return fail("REHEARSAL_ROLLBACK_GIT_FAILED", "grep");
  return uniqueIndexNamesIn(result.stdout.toString("utf8").split("\n").map((line) => `${line};`).join("\n"));
}

/** Whether `sha` is on the first-parent chain of `tip` (a commit master itself pointed at). */
function onFirstParentChain(git, sha, tip) {
  const result = git(["rev-list", "--first-parent", tip]);
  if (result.status !== 0) return fail("REHEARSAL_ROLLBACK_GIT_FAILED", "rev-list");
  return result.stdout.toString("utf8").split("\n").includes(sha);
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
  // A commit of a branch that was merged (not squashed) into master is an ancestor too, but master
  // never pointed at it: only commits on the first-parent chain were ever deployable master tips.
  if (!onFirstParentChain(git, targetSha, sourceSha)) fail("REHEARSAL_ROLLBACK_TARGET_NOT_ON_MASTER", "not-first-parent");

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
  const evaluated = evaluateRollbackMigrations(newMigrations, targetMigrations, registry, { uniqueIndexNames: uniqueIndexNamesAt(git, sourceSha) });
  return { sourceSha, targetSha, masterSha, ...evaluated };
}
