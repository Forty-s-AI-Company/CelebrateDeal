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

const IDENT = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const QUALIFIED = String.raw`${IDENT}(?:\s*\.\s*${IDENT})?`;
/**
 * A format() placeholder for a name (`%I`, `%1$I`, `%I.%I`, `%s`): the object is unknown, so it
 * never counts as a table this migration created.
 */
const PLACEHOLDER = String.raw`%(?:\d+\$)?[IsL](?:\s*\.\s*%(?:\d+\$)?[IsL])?`;
const NAME = String.raw`(?:${QUALIFIED}|${PLACEHOLDER})`;

/**
 * Statements that often break code written for the schema before them: it reads or writes a column,
 * table or type that is gone or renamed, sends a value the new type or a new constraint rejects,
 * inserts without a column that is now required or lost its default, reads a NULL or an enum value
 * its Prisma Client does not expect, or runs into a trigger or function it does not know about.
 * Best effort and deliberately broad (a hit is reviewed and registered, often as compatible);
 * prisma/rollback-compatibility.json is the authoritative list. A name the detection cannot resolve
 * (a format() placeholder, string concatenation) never counts as a table this migration created.
 *
 * Deliberately NOT flagged: DROP INDEX of a non-unique index (Prisma Client never names an index,
 * so older code only gets another query plan), plain CREATE INDEX, CREATE TABLE and nullable
 * ADD COLUMN, DO blocks that only check or RAISE, and data fixes (UPDATE/INSERT/DELETE). Also
 * (A14-04): ENABLE ROW LEVEL SECURITY (the application connects as the table owner and no table
 * is FORCEd, 20261020090000_enable_rls_all_tables), GRANT, VALIDATE CONSTRAINT (the NOT VALID
 * constraint already applied to every write), and a new table's own policies, FORCE, REVOKE and
 * SET DEFAULT (older code never touches a table it does not know).
 *
 * A14-04 (A13-01 review MINOR-1, then its own review) added: REVOKE, FORCE ROW LEVEL SECURITY,
 * CREATE/ALTER/DROP POLICY, a foreign key whose ON DELETE is anything but CASCADE pointing at an
 * existing table or at a new table that existing rows cascade into, SET DEFAULT on an existing
 * table, a foreign key to a column other than id/vendorId of an existing table without ON UPDATE
 * CASCADE (A15-05), owner or role changes, SET SCHEMA, rules, ENABLE/DISABLE TRIGGER, dropping or changing
 * other objects (sequence, view, domain, extension, ...), ALTER CONSTRAINT, identity or generated
 * changes, and DDL built by string concatenation or with a `%s` placeholder.
 */
export const DESTRUCTIVE_PATTERNS = Object.freeze([
  ["DROP_TABLE", /\bDROP\s+TABLE\b/iu],
  ["DROP_COLUMN", /\bDROP\s+COLUMN\b/iu],
  ["DROP_TYPE", /\bDROP\s+TYPE\b/iu],
  ["DROP_SCHEMA", /\bDROP\s+SCHEMA\b/iu],
  ["DROP_OTHER_OBJECT", /\bDROP\s+(?:SEQUENCE|VIEW|MATERIALIZED\s+VIEW|DOMAIN|EXTENSION|COLLATION|TEXT\s+SEARCH|AGGREGATE|FOREIGN\s+TABLE|OPERATOR|CAST|CONVERSION|SERVER)\b/iu],
  ["TRUNCATE", /\bTRUNCATE\b/iu],
  ["RENAME", /\bRENAME\b/iu],
  ["SET_SCHEMA", /\bALTER\b[^;]*?\bSET\s+SCHEMA\b/iu],
  ["SET_NOT_NULL", /\bSET\s+NOT\s+NULL\b/iu],
  ["DROP_NOT_NULL", /\bDROP\s+NOT\s+NULL\b/iu],
  ["DROP_DEFAULT", /\bDROP\s+DEFAULT\b/iu],
  ["DROP_CONSTRAINT", /\bDROP\s+CONSTRAINT\b/iu],
  ["ALTER_CONSTRAINT", /\bALTER\s+CONSTRAINT\b/iu],
  ["COLUMN_IDENTITY_OR_GENERATED", new RegExp(String.raw`\b(?:ADD|SET|DROP)\s+(?:GENERATED|IDENTITY|EXPRESSION)\b|\bALTER\s+(?:COLUMN\s+)?(?!(?:TABLE|SEQUENCE)\b)${NAME}\s+(?:RESTART|SET\s+(?:INCREMENT|START|MINVALUE|MAXVALUE|NO\s+MINVALUE|NO\s+MAXVALUE|CYCLE|NO\s+CYCLE))\b`, "iu")],
  // Objects older code may read or whose values it relies on (views, sequences, extensions, ...).
  ["ALTER_OTHER_OBJECT", /\bALTER\s+(?:SEQUENCE|DOMAIN|VIEW|MATERIALIZED\s+VIEW|EXTENSION|COLLATION|TEXT\s+SEARCH|AGGREGATE|OPERATOR|FOREIGN\s+TABLE)\b|\bCREATE\s+OR\s+REPLACE\s+(?:(?:TEMP|TEMPORARY|RECURSIVE)\s+)*(?:VIEW|AGGREGATE)\b|\bsetval\s*\(/iu],
  ["ENUM_ADD_VALUE", /\bALTER\s+TYPE\b[^;]*?\bADD\s+VALUE\b/iu],
  // DISABLE is flagged like DROP: older code may rely on a guard trigger or rule (A14-04 review MAJOR-1).
  ["TRIGGER", /\b(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?|DROP\s+|ALTER\s+|(?:EN|DIS)ABLE\s+(?:ALWAYS\s+|REPLICA\s+)?)TRIGGER\b/iu],
  ["RULE", /\b(?:CREATE\s+(?:OR\s+REPLACE\s+)?|DROP\s+|ALTER\s+|(?:EN|DIS)ABLE\s+(?:ALWAYS\s+|REPLICA\s+)?)RULE\b/iu],
  ["FUNCTION", /\b(?:CREATE\s+(?:OR\s+REPLACE\s+)?|DROP\s+|ALTER\s+)(?:FUNCTION|PROCEDURE)\b/iu],
  // Who owns or may use an object: older code connects as one role and loses access.
  ["OWNER_OR_ROLE_CHANGE", /\bOWNER\s+TO\b|\b(?:REASSIGN|DROP)\s+OWNED\b|\b(?:CREATE|ALTER|DROP)\s+(?:ROLE|USER|GROUP)\b(?!\s+MAPPING\b)|\bSET\s+(?:(?:LOCAL|SESSION)\s+)?(?:ROLE|SESSION\s+AUTHORIZATION)\b(?!\s*=)/iu],
]);

/** CREATE [UNLOGGED|TEMP] TABLE [IF NOT EXISTS] name; only plain and UNLOGGED tables without IF NOT EXISTS count as new. */
const CREATE_TABLE = new RegExp(String.raw`\bCREATE\s+(?:((?:GLOBAL\s+|LOCAL\s+)?(?:TEMPORARY|TEMP))\s+|UNLOGGED\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?(${QUALIFIED})`, "giu");
const ALTER_TABLE_KEYWORD = /\bALTER\s+TABLE\b/giu;
const ALTER_TABLE_TARGET = new RegExp(String.raw`ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(${NAME})`, "iuy");
/** FORCE (not NO FORCE) ROW LEVEL SECURITY: the owner the application connects as becomes subject to policies. */
const FORCE_RLS = /(?<!\bNO\s+)\bFORCE\s+ROW\s+LEVEL\s+SECURITY\b/giu;
const POLICY_KEYWORD = /\b(?:CREATE|ALTER|DROP)\s+POLICY\b/giu;
const POLICY_TARGET = new RegExp(String.raw`(?:CREATE|ALTER|DROP)\s+POLICY\s+(?:IF\s+EXISTS\s+)?${NAME}\s+ON\s+(${NAME})`, "iuy");
const REVOKE_KEYWORD = /\bREVOKE\b/giu;
/** REVOKE ... ON [TABLE] t[, u] FROM ...; ON ALL TABLES, SEQUENCE, FUNCTION, SCHEMA etc. stay flagged. */
const REVOKE_TABLES = new RegExp(String.raw`REVOKE\b[^;]*?\bON\s+(?:TABLE\s+)?(${NAME}(?:\s*,\s*${NAME})*)\s+FROM\b`, "iuy");
const FK_OPTION = String.raw`(?:MATCH\s+(?:FULL|PARTIAL|SIMPLE)|ON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|RESTRICT|NO\s+ACTION|SET\s+NULL|SET\s+DEFAULT)(?:\s*\([^()]*\))?|NOT\s+DEFERRABLE|DEFERRABLE|INITIALLY\s+(?:DEFERRED|IMMEDIATE)|NOT\s+VALID)`;
/** REFERENCES as a foreign key; `GRANT REFERENCES ON ...` and `REFERENCES (column)` are privileges. */
const REFERENCES_KEYWORD = /\bREFERENCES\b(?!\s*(?:ON\b|[(,]))/giu;
const REFERENCES_TARGET = new RegExp(String.raw`REFERENCES\s+(${NAME})\s*(\([^()]*\))?((?:\s*${FK_OPTION})*)`, "iuy");
const ON_DELETE = /\bON\s+DELETE\s+(CASCADE|RESTRICT|NO\s+ACTION|SET\s+NULL|SET\s+DEFAULT)\b/iu;
const ON_UPDATE = /\bON\s+UPDATE\s+(CASCADE|RESTRICT|NO\s+ACTION|SET\s+NULL|SET\s+DEFAULT)\b/iu;
/** Referenced columns that never change in this schema: the primary key and the tenant column (A15-05). */
const IMMUTABLE_REFERENCED_COLUMNS = new Set(["id", "vendorId"]);
const CREATE_UNIQUE_INDEX_KEYWORD = /\bCREATE\s+UNIQUE\s+INDEX\b/giu;
/** CREATE UNIQUE INDEX [CONCURRENTLY] [[IF NOT EXISTS] name] ON [ONLY] table (the name is optional in PostgreSQL). */
const CREATE_UNIQUE_INDEX = new RegExp(String.raw`CREATE\s+UNIQUE\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:(?:IF\s+NOT\s+EXISTS\s+)?(${NAME})\s+)?ON\s+(?:ONLY\s+)?(${NAME})`, "iuy");
const DROP_INDEX_KEYWORD = /\bDROP\s+INDEX\b/giu;
const DROP_INDEX = new RegExp(String.raw`DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?(${NAME}(?:\s*,\s*${NAME})*)`, "iuy");
const ADD_CONSTRAINT = /\bADD\s+(?:CONSTRAINT\b|CHECK\b|UNIQUE\b|PRIMARY\s+KEY\b|FOREIGN\s+KEY\b|EXCLUDE\b)/iu;
/**
 * One ADD [COLUMN] clause of ALTER TABLE, up to the next top-level comma (one level of parentheses).
 * The column name may be a placeholder or cut by string concatenation (`'`).
 */
const ADD_COLUMN_CLAUSE = new RegExp(String.raw`\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?!(?:CONSTRAINT|CHECK|UNIQUE|PRIMARY|FOREIGN|EXCLUDE|VALUE)\b)(?:${NAME}|')(?:[^,()]|\([^()]*\))*`, "giu");
const COLUMN_TYPE_CHANGE = new RegExp(String.raw`\bALTER\s+(?:COLUMN\s+)?(?!(?:TABLE|TYPE|INDEX|SEQUENCE|FUNCTION|TRIGGER|CONSTRAINT)\b)(?:${NAME}\s+|'[^,;]*?)(?:SET\s+DATA\s+)?TYPE\b`, "iu");
/** ALTER COLUMN ... SET DEFAULT, not ON DELETE/UPDATE SET DEFAULT of a foreign key. */
const SET_DEFAULT = /(?<!\bON\s+(?:DELETE|UPDATE)\s+)\bSET\s+DEFAULT\b/iu;
/**
 * DDL whose names or clauses come from string concatenation, quote_ident() or a `%s` placeholder:
 * the detection cannot tell which table or clause it is, so it always counts (A14-04 review MAJOR-2).
 */
const DYNAMIC_SQL = /\|\||\bquote_(?:ident|literal|nullable)\s*\(|%(?:\d+\$)?s\b/iu;
const DYNAMIC_DDL = /\b(?:ALTER\s+(?:TABLE|COLUMN|POLICY|INDEX)|ADD\s+(?:CONSTRAINT|COLUMN|CHECK|UNIQUE|PRIMARY|FOREIGN|EXCLUDE)|REFERENCES|CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX|CREATE\s+POLICY|FORCE\s+ROW)\b/iu;
/** Unquoted words that follow ON in GRANT/REVOKE but are not table names. */
const PRIVILEGE_OBJECT_WORDS = new Set(["all", "tables", "sequences", "functions", "procedures", "routines", "types", "schemas", "table", "sequence", "function", "procedure", "routine", "schema", "database", "domain", "type", "language", "large", "foreign", "tablespace", "parameter"]);

/** Unquoted names fold to lower case, quoted ones keep their case. */
function foldIdentifier(part) {
  return part.startsWith('"') ? part.slice(1, -1).replaceAll('""', '"') : part.toLowerCase();
}

/** Unquoted names fold to lower case, quoted ones keep their case; the schema prefix is dropped. */
function identifierKey(qualified) {
  const parts = [...String(qualified).matchAll(new RegExp(IDENT, "gu"))].map((match) => match[0]);
  return foldIdentifier(parts.at(-1) ?? "");
}

/**
 * `schema.name` or `.name` (no schema) for a table name, or null when it cannot be resolved (a
 * format() placeholder, a GRANT/REVOKE object word). An explicit schema only matches a table created
 * with the same explicit schema (A14-04 review MINOR-1).
 */
function tableKey(name) {
  const text = String(name ?? "");
  if (text === "" || text.includes("%")) return null;
  const parts = [...text.matchAll(new RegExp(IDENT, "gu"))].map((match) => match[0]);
  if (parts.length === 0 || parts.length > 2) return null;
  if (parts.length === 1 && !parts[0].startsWith('"') && PRIVILEGE_OBJECT_WORDS.has(parts[0].toLowerCase())) return null;
  return parts.length === 2 ? `${foldIdentifier(parts[0])}.${foldIdentifier(parts[1])}` : `.${foldIdentifier(parts[0])}`;
}

/** Each match of a global `keyword` regex, with the sticky `target` regex tried at the same index (null when it does not parse). */
function keywordTargets(statement, keyword, target) {
  return [...statement.matchAll(keyword)].map((match) => {
    target.lastIndex = match.index;
    return { index: match.index, target: target.exec(statement) };
  });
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
    for (const { target } of keywordTargets(statement, CREATE_UNIQUE_INDEX_KEYWORD, CREATE_UNIQUE_INDEX)) {
      if (target?.[1] && !target[1].includes("%")) names.add(identifierKey(target[1]));
    }
  }
  return names;
}

/** The ON DELETE action of a foreign key's options, NO ACTION when it has none. */
function onDeleteAction(options) {
  const match = ON_DELETE.exec(options ?? "");
  return match ? match[1].toUpperCase().replace(/\s+/gu, " ") : "NO ACTION";
}

/**
 * True when a foreign key to an existing table refers to a column older code may change and does not
 * say ON UPDATE CASCADE: an update of that column then fails (23503) once new rows reference it.
 * No column list means the primary key. Anything that cannot be read as plain identifiers counts as
 * mutable (A15-05, A14-04 recheck MINOR-5).
 */
function updateMayBeRefused(columns, options) {
  const action = ON_UPDATE.exec(options ?? "");
  if (action && /^CASCADE$/iu.test(action[1])) return false;
  if (!columns) return false;
  const names = [...columns.slice(1, -1).matchAll(new RegExp(NAME, "gu"))].map((item) => item[0]);
  if (names.length === 0) return true;
  return names.some((name) => !IMMUTABLE_REFERENCED_COLUMNS.has(identifierKey(name)));
}

/**
 * Sorted, unique finding codes for one migration's SQL. `uniqueIndexNames`: the unique indexes the
 * history creates (DROP INDEX of one of them, or of a Prisma `_key` index, is flagged; a non-unique
 * index is not).
 */
export function destructiveFindings(sql, { uniqueIndexNames = new Set() } = {}) {
  const statements = sqlStatements(sql);
  // Tables this migration creates. TEMP tables and CREATE TABLE IF NOT EXISTS (the table may already
  // exist) do not count (A14-04 review MINOR-1).
  const created = new Set();
  for (const statement of statements) {
    for (const match of statement.matchAll(CREATE_TABLE)) if (!match[1] && !match[2]) created.add(tableKey(match[3]));
  }
  const isNew = (name) => { const key = tableKey(name); return key !== null && created.has(key); };
  const found = new Set();
  const foreignKeys = [];
  for (const statement of statements) {
    for (const [code, pattern] of DESTRUCTIVE_PATTERNS) if (pattern.test(statement)) found.add(code);
    if (DYNAMIC_SQL.test(statement) && DYNAMIC_DDL.test(statement)) found.add("DYNAMIC_SQL_UNRESOLVED");

    // A new RLS policy (or a changed or dropped one) on an existing table; only a new table's own is safe.
    for (const { target } of keywordTargets(statement, POLICY_KEYWORD, POLICY_TARGET)) {
      if (!target || !isNew(target[1])) found.add("POLICY");
    }
    // REVOKE takes privileges older code may rely on (directly or through PUBLIC); only a new table's own is safe.
    for (const { target } of keywordTargets(statement, REVOKE_KEYWORD, REVOKE_TABLES)) {
      const tables = target ? [...target[1].matchAll(new RegExp(NAME, "gu"))].map((item) => item[0]) : [];
      if (tables.length === 0 || !tables.every(isNew)) found.add("REVOKE");
    }
    for (const { target } of keywordTargets(statement, DROP_INDEX_KEYWORD, DROP_INDEX)) {
      const names = target ? [...target[1].matchAll(new RegExp(NAME, "gu"))].map((item) => item[0]) : [];
      if (names.length === 0) found.add("DROP_UNIQUE_INDEX");
      for (const name of names) {
        const key = identifierKey(name);
        if (name.includes("%") || uniqueIndexNames.has(key) || key.endsWith("_key")) found.add("DROP_UNIQUE_INDEX");
      }
    }
    for (const { target } of keywordTargets(statement, CREATE_UNIQUE_INDEX_KEYWORD, CREATE_UNIQUE_INDEX)) {
      if (!target || !isNew(target[2])) found.add("ADD_UNIQUE_INDEX_EXISTING_TABLE");
    }

    // ALTER TABLE bodies run up to the next ALTER TABLE keyword, parsed or not; an unparsable target is existing.
    const owners = [];
    for (const match of statement.matchAll(CREATE_TABLE)) owners.push({ index: match.index, table: !match[1] && !match[2] ? match[3] : null });
    const alters = keywordTargets(statement, ALTER_TABLE_KEYWORD, ALTER_TABLE_TARGET);
    let forceOnNewTables = 0;
    for (const [position, { index, target }] of alters.entries()) {
      owners.push({ index, table: target?.[1] ?? null });
      const body = statement.slice(index + (target?.[0].length ?? 0), alters[position + 1]?.index ?? statement.length);
      const existing = !isNew(target?.[1]);
      if (!existing) forceOnNewTables += [...body.matchAll(FORCE_RLS)].length;
      if (existing && ADD_CONSTRAINT.test(body)) found.add("ADD_CONSTRAINT_EXISTING_TABLE");
      // Prisma Client leaves @default columns to the database, so a new default changes what older code writes.
      if (existing && SET_DEFAULT.test(body)) found.add("SET_DEFAULT");
      if (COLUMN_TYPE_CHANGE.test(body)) found.add("COLUMN_TYPE_CHANGE");
      for (const clause of body.matchAll(ADD_COLUMN_CLAUSE)) {
        if (/\bNOT\s+NULL\b/iu.test(clause[0]) && !/\bDEFAULT\b/iu.test(clause[0])) found.add("ADD_COLUMN_NOT_NULL_WITHOUT_DEFAULT");
      }
    }
    // FORCE ROW LEVEL SECURITY anywhere but on a table this migration creates (also inside EXECUTE format).
    if ([...statement.matchAll(FORCE_RLS)].length > forceOnNewTables) found.add("FORCE_ROW_LEVEL_SECURITY");

    // Foreign keys, with the table they belong to (the closest CREATE TABLE or ALTER TABLE before them).
    owners.sort((a, b) => a.index - b.index);
    for (const { index, target } of keywordTargets(statement, REFERENCES_KEYWORD, REFERENCES_TARGET)) {
      const owner = owners.filter((item) => item.index < index).at(-1)?.table ?? null;
      foreignKeys.push({ owner, target: target?.[1] ?? null, action: target ? onDeleteAction(target[3]) : null, updateRefused: target ? updateMayBeRefused(target[2], target[3]) : false });
    }
  }

  // New tables whose rows go when an existing row is deleted (ON DELETE CASCADE, directly or through
  // other such new tables). A key refusing that delete makes the existing delete fail too (review MINOR-3).
  const cascaded = new Set();
  for (let changed = true; changed;) {
    changed = false;
    for (const key of foreignKeys) {
      if (key.action !== "CASCADE" || !isNew(key.owner) || cascaded.has(tableKey(key.owner))) continue;
      if (!isNew(key.target) || cascaded.has(tableKey(key.target))) { cascaded.add(tableKey(key.owner)); changed = true; }
    }
  }
  // Anything but CASCADE refuses or may refuse the delete: RESTRICT and NO ACTION always, SET NULL and
  // SET DEFAULT when a column is NOT NULL or the default has no row (review MINOR-2, counted without
  // checking the columns). An unparsable foreign key counts too.
  for (const key of foreignKeys) {
    if (key.action === "CASCADE") continue;
    if (key.action === null || !isNew(key.target) || cascaded.has(tableKey(key.target))) found.add("FOREIGN_KEY_RESTRICT_EXISTING_TABLE");
  }
  // A foreign key to a column of an existing table that older code may update, without ON UPDATE
  // CASCADE, makes that update fail (A15-05). A key to a new table is not about old rows.
  for (const key of foreignKeys) {
    if (key.updateRefused && !isNew(key.target)) found.add("FOREIGN_KEY_NO_UPDATE_CASCADE");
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
