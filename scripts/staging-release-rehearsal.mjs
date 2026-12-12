// A11-01 / R-03: rehearses the Production release path on the fixed staging
// project with the same building blocks the Production workflows use, only
// pointed at staging. Run only from .github/workflows/staging-release-rehearsal.yml
// (manual, protected master); docs/runbooks/release-rehearsal.md is the runbook.
//
// Commands:
//   backup-restore  1. Read-only preflight on the staging database:
//                      server_version_num >= 150000 (20261119150000 aborts on
//                      PostgreSQL < 15), no unfinished migration (P3009 would
//                      block deploy), pgcrypto/pg_trgm placement.
//                   2. The snapshot script of scripts/production-backup.mjs
//                      (pinned PostgreSQL 17.10 image, exported REPEATABLE READ
//                      snapshot, same pg_dump options, same accounting
//                      aggregates) plus the migration list and per-table row
//                      counts read in that same snapshot.
//                   3. age round trip with a key made for this run only (the
//                      Production key stays offline with the owner, so the
//                      rehearsal cannot use it), then the decrypted archive is
//                      restored into a disposable PostgreSQL container without
//                      network. Migration list, per-table row counts and the
//                      accounting aggregates must equal the source snapshot.
//                   The staging database is only read. Plaintext and the
//                   one-run key live in a 0700 tmpfs directory that is removed
//                   before this script returns; nothing is uploaded but a
//                   receipt without data.
//   alias-drill     App rollback drill on the fixed staging alias: smoke the
//                   deployment this run created, move the alias back to the
//                   deployment it served before, or to the rollback-build
//                   deployment of the older commit (the rollback), smoke that,
//                   move the alias forward again and smoke once more. If the
//                   drill fails after the alias moved back, it still tries to
//                   move it forward before it exits.
//   rollback-check  Only when the workflow input rollback_target_sha is set:
//                   the target must be a 40-hex strict ancestor of the rehearsed
//                   commit and of origin/master, and every migration between the
//                   two is listed and checked against prisma/rollback-compatibility.json
//                   (scripts/staging-rollback-compat.mjs). Git only, no secret.
//   rollback-build  Builds a staging Preview of that older commit (the same
//                   guarded path as the auto deploy, without touching the
//                   alias), in its own job before the backup, the migration
//                   and the rehearsed commit's deploy.
//   alias-restore   Idempotent safety net run by an `if: always()` step after
//                   alias-drill, so a drill that was cancelled or timed out
//                   (Node never reaches its `finally`) cannot leave the alias on
//                   the older deployment. alias-drill writes a marker file under
//                   RUNNER_TEMP right before it moves the alias back and removes
//                   it once the alias is forward again. Only with that marker,
//                   and only while the alias serves the rollback target
//                   (ROLLBACK_DEPLOYMENT_ID with an older-commit target, else
//                   PREVIOUS_DEPLOYMENT_ID), does alias-restore move it back to
//                   NEW_DEPLOYMENT_ID and prove it.
//                   With the marker and the alias on the new deployment it reads
//                   once more after a pause (a move-back request may still land).
//                   Anything else changes nothing and only prints a code: a
//                   person who rolled the alias back by hand is not overridden.
//
// GitHub-hosted (one-off) runners only: a backup-restore killed by a timeout
// or a cancel leaves its tmpfs directory and restore container behind until the
// runner is destroyed, as the Production backup does. Never move this workflow
// to a self-hosted runner.
//
// Only Node built-ins are imported (the jobs holding secrets install no npm
// package). Every printed line is a fixed code, a count, a duration, a digest,
// a commit sha or a Vercel deployment id/host; never a URL with credentials or
// a raw provider response.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  AGE_VERSION,
  AGGREGATES_SQL,
  POSTGRES_IMAGE,
  POSTGRES_IMAGE_DIGEST,
  SNAPSHOT_SCRIPT,
  classifyDumpFailure,
  clientEnvironment,
  sourceSessionArgs,
  trigramOperatorSchema,
} from "./production-backup.mjs";
import { maskCommands, parseStagingDatabaseUrl } from "./staging-migrate.mjs";
import {
  STAGING_ALIAS_HOST,
  classifyRestoreFailure,
  filteredRestoreList,
  parseExtensionPlacements,
  verifyAliasAttestation,
  verifyShaOnProtectedMaster,
} from "./secure-staging-runner.mjs";
import {
  StagingDeployError,
  VERCEL_API_ORIGIN,
  VERCEL_SCOPE,
  assertStagingDeployment,
  assignAlias,
  buildStagingPreview,
  readAliasCommit,
  vercelReadWithRetry,
} from "./staging-auto-deploy.mjs";
import { MIGRATION_NAME, RollbackCheckError, checkRollbackTarget, makeGit } from "./staging-rollback-compat.mjs";

/** 20261119150000_live_studio_draft_live_vendor_fk raises on anything older (ON DELETE SET NULL (col)). */
export const MIN_SERVER_VERSION_NUM = 150000;
export const RECEIPT_DIRECTORY = "staging-release-rehearsal";
export const BACKUP_RECEIPT_NAME = "backup-restore-receipt.json";
export const ALIAS_RECEIPT_NAME = "alias-drill-receipt.json";
export const RESTORE_RECEIPT_NAME = "alias-restore-receipt.json";
export const ROLLBACK_CHECK_RECEIPT_NAME = "rollback-check-receipt.json";
export const BACKUP_RECEIPT_SCHEMA = "celebratedeal-staging-release-rehearsal-backup/v1";
export const ALIAS_RECEIPT_SCHEMA = "celebratedeal-staging-release-rehearsal-alias/v1";
export const RESTORE_RECEIPT_SCHEMA = "celebratedeal-staging-release-rehearsal-alias-restore/v1";
export const ROLLBACK_CHECK_RECEIPT_SCHEMA = "celebratedeal-staging-release-rehearsal-rollback-check/v1";
export const RESTORE_DATABASE = "celebratedeal_restore";
export const CONTAINER_LABEL = "celebratedeal.release-rehearsal";
const COMMANDS = new Set(["backup-restore", "rollback-check", "rollback-build", "alias-drill", "alias-restore"]);
const DUMP_NAME = "production-public.dump";
const CIPHER_NAME = "rehearsal-public.dump.age";
const DECRYPTED_NAME = "rehearsal-restore.dump";
const IDENTITY_NAME = "rehearsal-identity.txt";
const RESTORE_LIST = "/tmp/rehearsal-restore.list";
const TMPFS_MAGIC = 0x01021994;
const MIN_TMPFS_BYTES = 1024 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 25 * 60 * 1000;
const MAX_BUFFER = 64 * 1024 * 1024;
const RUN_ID = /^[1-9]\d{0,19}$/u;
const SAFE_SHA = /^[0-9a-f]{40}$/u;
const SAFE_TABLE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/u;
const DEPLOYMENT_ID = /^dpl_[A-Za-z0-9]{1,64}$/u;
const STAGING_PREVIEW_HOST = /^celebrate-deal-staging-[a-z0-9](?:[a-z0-9-]{0,200}[a-z0-9])?\.vercel\.app$/u;
const AGE_RECIPIENT = /^age1[023456789acdefghjklmnpqrstuvwxyz]{58}$/u;
const AGE_HEADER = Buffer.from("age-encryption.org/v1\n", "utf8");
const READY_ATTEMPTS = 60;
const READY_INTERVAL_MS = 1_000;
const ATTESTATION_POLL_MS = 10_000;
const ATTESTATION_TIMEOUT_MS = 3 * 60_000;
/** Pause before alias-restore re-reads an alias the interrupted drill may still have been moving back. */
const RESTORE_RECHECK_MS = 15_000;
/** Outside the uploaded receipt directory; one job's steps share RUNNER_TEMP. */
export const ROLLBACK_MARKER_NAME = "staging-release-rehearsal-rollback-marker";
const VERCEL_READ_TIMEOUT_MS = 2 * 60_000;
const SMOKE_PAGE = "/login";

/** Read-only preflight. Prefixed rows so parsing never depends on row order. */
export const PREFLIGHT_SQL = [
  "\\set ON_ERROR_STOP on",
  "BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY;",
  "SET LOCAL statement_timeout = '60s';",
  "SET LOCAL row_security = off;",
  "SELECT 'server_version_num|' || current_setting('server_version_num');",
  "SELECT 'unfinished_migrations|' || count(*) FROM public.\"_prisma_migrations\" WHERE finished_at IS NULL AND rolled_back_at IS NULL;",
  "SELECT 'extension|' || e.extname || '|' || n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname IN ('pgcrypto', 'pg_trgm') ORDER BY e.extname;",
  "COMMIT;",
  "",
].join("\n");

/** Applied migrations with checksums; identical on source and restored database. */
export const MIGRATION_LIST_SQL = "SELECT migration_name || '|' || checksum FROM public.\"_prisma_migrations\" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name, checksum;";

/** Exact row count of every table in schema public (names are schema identifiers, not data). */
export const TABLE_COUNTS_SQL = [
  "SELECT c.relname || '|' || (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM public.%I', c.relname), false, true, '')))[1]::text",
  "  FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace",
  " WHERE ns.nspname = 'public' AND c.relkind IN ('r', 'p')",
  " ORDER BY c.relname;",
].join("\n");

/**
 * The Production snapshot script, unchanged, with the migration list and the
 * per-table row counts read inside the same snapshot right before COMMIT.
 */
export function withVerificationQueries(script) {
  const commits = String(script).match(/^COMMIT;$/gmu) ?? [];
  if (commits.length !== 1) throw new Error("REHEARSAL_SNAPSHOT_SCRIPT_SHAPE");
  return String(script).replace(/^COMMIT;$/mu, [
    "\\o /out/migration-list.txt",
    MIGRATION_LIST_SQL,
    "\\o",
    "\\o /out/table-counts.txt",
    TABLE_COUNTS_SQL,
    "\\o",
    "\\! touch /out/verification.ok",
    "COMMIT;",
  ].join("\n"));
}

export const REHEARSAL_SNAPSHOT_SCRIPT = withVerificationQueries(SNAPSHOT_SCRIPT);

export class RehearsalError extends Error {
  constructor(code, detail = "") {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

const fail = (code, detail) => { throw new RehearsalError(code, detail); };
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const seconds = (ms) => Math.round(ms / 100) / 10;
const fixedCode = (error) => String(error?.code ?? error?.message ?? "").replace(/[^A-Z0-9_]/gu, "") || "UNEXPECTED";
const rows = (text) => String(text ?? "").split(/\r?\n/u).map((line) => line.trimEnd()).filter(Boolean);
// Source (Supabase locale) and the alpine target sort text differently, so row sets
// are compared in code-point order, never in the database's ORDER BY order.
const sameRows = (left, right) => JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());

function defaultExec(command, args, { env, input } = {}) {
  const child = spawnSync(command, args, {
    env, input, shell: false, windowsHide: true, timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_BUFFER,
  });
  return { status: child.status, error: child.error, stdout: child.stdout ?? Buffer.alloc(0), stderr: child.stderr ?? Buffer.alloc(0) };
}

const defaultDeps = Object.freeze({
  exec: defaultExec,
  statfs: (target) => fs.statfsSync(target),
  shmRoot: "/dev/shm",
  now: () => Date.now(),
  sleepSync: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  randomId: () => crypto.randomBytes(8).toString("hex"),
});

/** Parses the prefixed preflight rows; throws a fixed code when anything is missing or malformed. */
export function parsePreflight(text) {
  const lines = rows(text);
  const version = lines.map((line) => /^server_version_num\|(\d{5,7})$/u.exec(line)).find(Boolean);
  const unfinished = lines.map((line) => /^unfinished_migrations\|(\d{1,6})$/u.exec(line)).find(Boolean);
  if (!version || !unfinished) fail("REHEARSAL_PREFLIGHT_OUTPUT_INVALID");
  const extensionLines = lines.filter((line) => line.startsWith("extension|")).map((line) => line.slice("extension|".length));
  let extensions;
  try {
    extensions = parseExtensionPlacements(extensionLines.join("\n"));
  } catch (error) {
    fail("REHEARSAL_SOURCE_EXTENSIONS_UNSUPPORTED", fixedCode(error));
  }
  return { serverVersionNum: Number(version[1]), unfinishedMigrations: Number(unfinished[1]), extensions };
}

/** `name|count` rows into a Map; throws when a row is not a safe identifier and an integer. */
export function parseTableCounts(text) {
  const counts = new Map();
  for (const line of rows(text)) {
    const match = /^([^|]+)\|(\d{1,19})$/u.exec(line);
    if (!match || !SAFE_TABLE.test(match[1]) || counts.has(match[1])) fail("REHEARSAL_TABLE_COUNTS_INVALID");
    counts.set(match[1], BigInt(match[2]));
  }
  if (counts.size === 0) fail("REHEARSAL_TABLE_COUNTS_INVALID");
  return counts;
}

/** Tables whose count differs or that exist on one side only (sorted, at most 20 names). */
export function tableCountDifferences(source, restored) {
  const names = new Set([...source.keys(), ...restored.keys()]);
  return [...names].filter((name) => source.get(name) !== restored.get(name)).sort().slice(0, 20);
}

function readIfMarked(directory, name, marker) {
  if (!fs.existsSync(path.join(directory, marker))) return null;
  const file = path.join(directory, name);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

function startsWithAgeHeader(file) {
  if (!fs.existsSync(file)) return false;
  const head = Buffer.alloc(AGE_HEADER.length);
  const handle = fs.openSync(file, "r");
  try { fs.readSync(handle, head, 0, head.length, 0); } finally { fs.closeSync(handle); }
  return head.equals(AGE_HEADER);
}

function psqlArgs(containerId, extra) {
  return ["exec", containerId, "psql", "-U", "postgres", "-d", RESTORE_DATABASE, "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", ...extra];
}

/** pg_restore into the disposable database: no owner, no privileges, one transaction, stop at the first error. */
export function restoreArgs(containerId) {
  if (!/^[a-f0-9]{64}$/u.test(String(containerId))) fail("REHEARSAL_CONTAINER_ID_INVALID");
  return ["exec", containerId, "pg_restore", "--username=postgres", "--no-owner", "--no-privileges", "--exit-on-error",
    "--single-transaction", `--use-list=${RESTORE_LIST}`, `--dbname=${RESTORE_DATABASE}`, `/in/${DECRYPTED_NAME}`];
}

/** The disposable target: pinned image, no network, data on tmpfs, archive mounted read-only. */
export function restoreContainerArgs(name, runId, plainDirectory) {
  return ["run", "--detach", "--pull=never", "--network", "none", "--name", name, "--label", `${CONTAINER_LABEL}=${runId}`,
    "--env", "POSTGRES_HOST_AUTH_METHOD=trust", "--env", `POSTGRES_DB=${RESTORE_DATABASE}`,
    "--tmpfs", "/var/lib/postgresql/data", "--volume", `${plainDirectory}:/in:ro`, POSTGRES_IMAGE];
}

/** Recreates schema public and the two extensions where the source has them, before pg_restore. */
export function prepareTargetSql(extensions) {
  const statements = ["DROP SCHEMA public CASCADE;", "CREATE SCHEMA public;", "CREATE SCHEMA IF NOT EXISTS extensions;"];
  for (const name of ["pgcrypto", "pg_trgm"]) {
    const schema = extensions?.[name];
    if (schema !== "public" && schema !== "extensions") fail("REHEARSAL_SOURCE_EXTENSIONS_UNSUPPORTED");
    statements.push(`CREATE EXTENSION ${name} WITH SCHEMA ${schema};`);
  }
  return statements.join(" ");
}

function checkTools(exec, baseEnv) {
  const age = exec("age", ["--version"], { env: baseEnv });
  if (age.error || age.status !== 0 || String(age.stdout ?? "").trim() !== AGE_VERSION) fail("REHEARSAL_AGE_UNAVAILABLE");
  const inspected = exec("docker", ["image", "inspect", "--format", "{{json .RepoDigests}}", POSTGRES_IMAGE], { env: baseEnv });
  if (inspected.error || inspected.status !== 0 || !String(inspected.stdout).includes(`@${POSTGRES_IMAGE_DIGEST}`)) fail("REHEARSAL_IMAGE_UNVERIFIED");
  const version = exec("docker", ["run", "--rm", "--network", "none", POSTGRES_IMAGE, "pg_dump", "--version"], { env: baseEnv });
  const tool = String(version.stdout ?? "").trim();
  if (version.error || version.status !== 0 || !/^pg_dump \(PostgreSQL\) 17\.10(?:\s|$)/u.test(tool)) fail("REHEARSAL_IMAGE_UNVERIFIED");
  return tool;
}

function sourceSession(exec, env, target, plainDirectory, script) {
  const sessionEnv = { ...clientEnvironment(env, target.url), PGAPPNAME: "celebratedeal-staging-release-rehearsal" };
  return exec("docker", sourceSessionArgs(plainDirectory), { env: sessionEnv, input: script });
}

/** age round trip with a key made for this run: returns the ciphertext digest. */
function encryptionRoundTrip(exec, baseEnv, plainDirectory) {
  const identity = path.join(plainDirectory, IDENTITY_NAME);
  const generated = exec("age-keygen", ["-o", identity], { env: baseEnv });
  if (generated.error || generated.status !== 0 || !fs.existsSync(identity)) fail("REHEARSAL_EPHEMERAL_KEY_FAILED");
  fs.chmodSync(identity, 0o600);
  const derived = exec("age-keygen", ["-y", identity], { env: baseEnv });
  const recipient = String(derived.stdout ?? "").trim();
  if (derived.error || derived.status !== 0 || !AGE_RECIPIENT.test(recipient)) fail("REHEARSAL_EPHEMERAL_KEY_FAILED");
  const plain = path.join(plainDirectory, DUMP_NAME);
  const cipher = path.join(plainDirectory, CIPHER_NAME);
  const encrypted = exec("age", ["--encrypt", "--recipient", recipient, "--output", cipher, plain], { env: baseEnv });
  if (encrypted.error || encrypted.status !== 0 || !startsWithAgeHeader(cipher)) fail("REHEARSAL_ENCRYPTION_FAILED");
  const decrypted = path.join(plainDirectory, DECRYPTED_NAME);
  const opened = exec("age", ["--decrypt", "--identity", identity, "--output", decrypted, cipher], { env: baseEnv });
  if (opened.error || opened.status !== 0 || !fs.existsSync(decrypted)) fail("REHEARSAL_DECRYPTION_FAILED");
  if (sha256(fs.readFileSync(decrypted)) !== sha256(fs.readFileSync(plain))) fail("REHEARSAL_ROUND_TRIP_MISMATCH");
  fs.rmSync(identity, { force: true });
  return sha256(fs.readFileSync(cipher));
}

function waitForTarget(exec, baseEnv, containerId, sleepSync) {
  for (let attempt = 0; attempt < READY_ATTEMPTS; attempt += 1) {
    // The image's init server listens only on the Unix socket; a TCP check waits for the real server.
    const probe = exec("docker", ["exec", containerId, "pg_isready", "--host", "127.0.0.1", "--username", "postgres", "--dbname", RESTORE_DATABASE], { env: baseEnv });
    if (!probe.error && probe.status === 0) return;
    sleepSync(READY_INTERVAL_MS);
  }
  fail("REHEARSAL_TARGET_NOT_READY");
}

function targetQuery(exec, baseEnv, containerId, sql, code) {
  const result = exec("docker", psqlArgs(containerId, ["-c", sql]), { env: baseEnv });
  if (result.error || result.status !== 0) fail(code);
  return String(result.stdout ?? "");
}

function restoreAndVerify(exec, baseEnv, plainDirectory, source, deps, timings) {
  const name = `celebratedeal-release-rehearsal-${source.runToken}`;
  const started = exec("docker", restoreContainerArgs(name, source.runToken, plainDirectory), { env: baseEnv });
  const containerId = String(started.stdout ?? "").trim();
  if (started.error || started.status !== 0 || !/^[a-f0-9]{64}$/u.test(containerId)) fail("REHEARSAL_TARGET_CREATE_FAILED");
  source.containerId = containerId;
  const restoreStarted = deps.now();
  waitForTarget(exec, baseEnv, containerId, deps.sleepSync);
  const listed = exec("docker", ["exec", containerId, "pg_restore", "--list", `/in/${DECRYPTED_NAME}`], { env: baseEnv });
  if (listed.error || listed.status !== 0) fail("REHEARSAL_RESTORE_LIST_FAILED");
  let restoreList;
  try { restoreList = filteredRestoreList(String(listed.stdout)); } catch (error) { fail("REHEARSAL_RESTORE_LIST_FAILED", fixedCode(error)); }
  const written = exec("docker", ["exec", "-i", containerId, "tee", RESTORE_LIST], { env: baseEnv, input: restoreList });
  if (written.error || written.status !== 0) fail("REHEARSAL_RESTORE_LIST_FAILED");
  const prepared = exec("docker", psqlArgs(containerId, ["-c", prepareTargetSql(source.extensions)]), { env: baseEnv });
  if (prepared.error || prepared.status !== 0) fail("REHEARSAL_TARGET_PREPARE_FAILED");
  const restored = exec("docker", restoreArgs(containerId), { env: baseEnv });
  if (restored.error || restored.status !== 0) fail("REHEARSAL_RESTORE_FAILED", classifyRestoreFailure(restored.stderr));
  timings.restore = seconds(deps.now() - restoreStarted);

  const verifyStarted = deps.now();
  const migrations = rows(targetQuery(exec, baseEnv, containerId, MIGRATION_LIST_SQL, "REHEARSAL_VERIFY_QUERY_FAILED"));
  const tables = parseTableCounts(targetQuery(exec, baseEnv, containerId, TABLE_COUNTS_SQL, "REHEARSAL_VERIFY_QUERY_FAILED"));
  // Always present: the rehearsal requires the aggregates the Production backup treats as optional.
  const aggregates = rows(targetQuery(exec, baseEnv, containerId, AGGREGATES_SQL, "REHEARSAL_VERIFY_QUERY_FAILED"));
  timings.verify = seconds(deps.now() - verifyStarted);
  const differences = tableCountDifferences(source.tables, tables);
  return {
    migrationsMatched: sameRows(migrations, source.migrations),
    restoredMigrations: migrations.length,
    tableCountsMatched: differences.length === 0,
    mismatchedTables: differences,
    restoredTables: tables.size,
    restoredRows: [...tables.values()].reduce((sum, value) => sum + value, 0n).toString(),
    aggregatesMatched: aggregates !== null && sameRows(aggregates, source.aggregates),
  };
}

function removeOwnedContainer(exec, baseEnv, containerId, runToken) {
  const inspected = exec("docker", ["inspect", "--format", `{{index .Config.Labels "${CONTAINER_LABEL}"}}`, containerId], { env: baseEnv });
  if (inspected.error || inspected.status !== 0 || String(inspected.stdout ?? "").trim() !== runToken) return false;
  const removed = exec("docker", ["rm", "--force", "--volumes", containerId], { env: baseEnv });
  return !removed.error && removed.status === 0;
}

/**
 * backup-restore. Returns { code, lines, receipt }. The receipt holds only
 * fixed codes, counts, durations, digests and table names.
 */
export function runBackupRestore(env = process.env, overrides = {}) {
  const deps = { ...defaultDeps, ...overrides };
  const emit = overrides.emit ?? console.log;
  const startedAt = deps.now();
  const timings = {};
  const receipt = {
    schemaVersion: BACKUP_RECEIPT_SCHEMA,
    result: "FAILED",
    failure: null,
    runId: RUN_ID.test(env.GITHUB_RUN_ID ?? "") ? env.GITHUB_RUN_ID : null,
    sourceCommit: SAFE_SHA.test(env.GITHUB_SHA ?? "") ? env.GITHUB_SHA : null,
    startedAtUtc: new Date(startedAt).toISOString(),
    finishedAtUtc: null,
    database: { project: "fixed-staging", connection: "session-tls", access: "read-only" },
    preflight: null,
    backup: null,
    restore: null,
    durationsSeconds: timings,
  };
  const finish = (code, lines) => {
    receipt.finishedAtUtc = new Date(deps.now()).toISOString();
    timings.total = seconds(deps.now() - startedAt);
    return { code, lines, receipt };
  };

  const target = parseStagingDatabaseUrl(env.STAGING_DATABASE_URL);
  if (target.failure) { receipt.failure = target.failure; return finish(1, [target.failure]); }
  for (const line of maskCommands(target)) emit(line);
  const runnerTemp = env.RUNNER_TEMP ?? "";
  if (!receipt.runId || !path.isAbsolute(runnerTemp) || !fs.existsSync(runnerTemp)) {
    receipt.failure = "REHEARSAL_RUN_CONTEXT_INVALID";
    return finish(1, [receipt.failure]);
  }

  const baseEnv = { PATH: env.PATH ?? "", HOME: env.HOME ?? "" };
  const source = { runToken: deps.randomId(), containerId: null };
  let plainDirectory = null;
  const lines = [];
  try {
    const tool = checkTools(deps.exec, baseEnv);
    let shm;
    try { shm = deps.statfs(deps.shmRoot); } catch { shm = null; }
    if (!shm || Number(shm.type) !== TMPFS_MAGIC || Number(shm.bavail) * Number(shm.bsize) < MIN_TMPFS_BYTES) fail("REHEARSAL_TMPFS_UNAVAILABLE");
    plainDirectory = fs.mkdtempSync(path.join(deps.shmRoot, "celebratedeal-release-rehearsal-"));
    fs.chmodSync(plainDirectory, 0o700);

    // 1. Read-only preflight (same pinned client, same session settings as the backup).
    const preflightStarted = deps.now();
    const checked = sourceSession(deps.exec, env, target, plainDirectory, PREFLIGHT_SQL);
    if (checked.error || checked.status !== 0) fail("REHEARSAL_PREFLIGHT_FAILED", classifyDumpFailure(checked.stderr));
    const preflight = parsePreflight(checked.stdout);
    timings.preflight = seconds(deps.now() - preflightStarted);
    receipt.preflight = { ...preflight, minServerVersionNum: MIN_SERVER_VERSION_NUM };
    lines.push(`REHEARSAL_SERVER_VERSION_NUM ${preflight.serverVersionNum}`, `REHEARSAL_UNFINISHED_MIGRATIONS ${preflight.unfinishedMigrations}`);
    if (preflight.serverVersionNum < MIN_SERVER_VERSION_NUM) fail("REHEARSAL_POSTGRES_TOO_OLD");
    if (preflight.unfinishedMigrations !== 0) fail("REHEARSAL_UNFINISHED_MIGRATION_PRESENT");
    source.extensions = preflight.extensions;

    // 2. The Production snapshot (dump + aggregates) plus the verification reads, one snapshot.
    const backupStarted = deps.now();
    const session = sourceSession(deps.exec, env, target, plainDirectory, REHEARSAL_SNAPSHOT_SCRIPT);
    if (session.error || !fs.existsSync(path.join(plainDirectory, "pg_dump.ok")) || !fs.existsSync(path.join(plainDirectory, DUMP_NAME))) {
      fail("REHEARSAL_BACKUP_DUMP_FAILED", classifyDumpFailure(session.stderr));
    }
    const aggregatesText = readIfMarked(plainDirectory, "aggregates.txt", "aggregates.ok");
    const migrationsText = readIfMarked(plainDirectory, "migration-list.txt", "verification.ok");
    const tablesText = readIfMarked(plainDirectory, "table-counts.txt", "verification.ok");
    if (aggregatesText === null || migrationsText === null || tablesText === null || session.status !== 0) fail("REHEARSAL_SOURCE_SNAPSHOT_INCOMPLETE");
    source.aggregates = rows(aggregatesText);
    source.migrations = rows(migrationsText);
    source.tables = parseTableCounts(tablesText);
    if (source.migrations.length === 0 || !source.migrations.every((line) => /^\d{12,14}_[a-z0-9_]+\|[a-f0-9]{64}$/u.test(line))) fail("REHEARSAL_SOURCE_SNAPSHOT_INCOMPLETE");
    const offline = (args) => deps.exec("docker", ["run", "--rm", "--network", "none", "--volume", `${plainDirectory}:/in:ro`, POSTGRES_IMAGE, "pg_restore", ...args], { env: baseEnv });
    const listed = offline(["--list", `/in/${DUMP_NAME}`]);
    const toc = String(listed.stdout ?? "");
    const tocEntries = toc.split("\n").filter((line) => /^\d+;/u.test(line)).length;
    if (listed.error || listed.status !== 0 || tocEntries === 0 || !/\bTABLE DATA public _prisma_migrations\b/u.test(toc)) fail("REHEARSAL_BACKUP_ARCHIVE_INVALID");
    const ddl = offline(["--schema-only", "--file=-", `/in/${DUMP_NAME}`]);
    if (ddl.error || ddl.status !== 0) fail("REHEARSAL_BACKUP_ARCHIVE_INVALID");
    timings.backup = seconds(deps.now() - backupStarted);

    // 3. Encrypt and decrypt with a one-run key, then restore into the disposable database.
    const cryptoStarted = deps.now();
    const archiveSha256 = encryptionRoundTrip(deps.exec, baseEnv, plainDirectory);
    timings.encryptionRoundTrip = seconds(deps.now() - cryptoStarted);
    const latest = [...source.migrations].sort().at(-1)?.split("|")[0] ?? null;
    receipt.backup = {
      tool,
      imageDigest: POSTGRES_IMAGE_DIGEST,
      snapshot: "exported-repeatable-read",
      tocEntries,
      trigramOperatorSchema: trigramOperatorSchema(ddl.stdout),
      migrationsApplied: source.migrations.length,
      latestMigration: latest,
      tables: source.tables.size,
      archive: { encryption: `age ${AGE_VERSION} one-run key`, sha256: archiveSha256, roundTrip: "MATCH" },
    };
    lines.push(
      `REHEARSAL_BACKUP_ARCHIVE_SHA256 ${archiveSha256}`,
      `REHEARSAL_BACKUP_TOC_ENTRIES ${tocEntries}`,
      `REHEARSAL_BACKUP_MIGRATIONS_APPLIED ${source.migrations.length}`,
      `REHEARSAL_BACKUP_TRIGRAM_SCHEMA ${receipt.backup.trigramOperatorSchema}`,
    );

    const restore = restoreAndVerify(deps.exec, baseEnv, plainDirectory, source, deps, timings);
    receipt.restore = { target: "disposable-container-no-network", ...restore };
    lines.push(
      `REHEARSAL_RESTORE_TABLES ${restore.restoredTables}`,
      `REHEARSAL_RESTORE_ROWS ${restore.restoredRows}`,
      `REHEARSAL_RESTORE_MIGRATIONS_MATCH ${restore.migrationsMatched}`,
      `REHEARSAL_RESTORE_TABLE_COUNTS_MATCH ${restore.tableCountsMatched}`,
      `REHEARSAL_RESTORE_AGGREGATES_MATCH ${restore.aggregatesMatched}`,
    );
    for (const name of restore.mismatchedTables) lines.push(`REHEARSAL_RESTORE_TABLE_MISMATCH ${name}`);
    if (!restore.migrationsMatched || !restore.tableCountsMatched || !restore.aggregatesMatched) fail("REHEARSAL_RESTORE_MISMATCH");
    receipt.result = "PASS";
  } catch (error) {
    receipt.failure = error instanceof RehearsalError ? [error.code, error.detail].filter(Boolean).join(" ") : "REHEARSAL_UNEXPECTED_FAILURE";
    lines.push(receipt.failure);
  } finally {
    if (source.containerId && !removeOwnedContainer(deps.exec, baseEnv, source.containerId, source.runToken)) {
      receipt.result = "FAILED";
      receipt.failure = receipt.failure ?? "REHEARSAL_TARGET_CLEANUP_FAILED";
      lines.push("REHEARSAL_TARGET_CLEANUP_FAILED");
    }
    if (plainDirectory) fs.rmSync(plainDirectory, { recursive: true, force: true });
  }
  const result = finish(receipt.result === "PASS" ? 0 : 1, lines);
  lines.push(`REHEARSAL_DURATION_SECONDS ${formatTimings(timings)}`);
  if (receipt.result === "PASS") lines.push("REHEARSAL_BACKUP_RESTORE_PASS");
  return result;
}

function formatTimings(timings) {
  return Object.entries(timings).map(([key, value]) => `${key}=${value}`).join(" ");
}

/* ------------------------------------------------------------------ */
/* rollback-check / rollback-build (older-commit rollback target)       */
/* ------------------------------------------------------------------ */

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const failureText = (error) => (error instanceof RehearsalError || error instanceof RollbackCheckError || error instanceof StagingDeployError
  ? [error.code, error.detail].filter(Boolean).join(" ")
  : "REHEARSAL_UNEXPECTED_FAILURE");

/** Space-separated migration names handed from rollback-check to alias-drill; each one checked again. */
export function parseMigrationList(value) {
  const names = String(value ?? "").split(" ").filter(Boolean);
  if (names.some((name) => !MIGRATION_NAME.test(name)) || new Set(names).size !== names.length) fail("REHEARSAL_ROLLBACK_MIGRATIONS_INVALID");
  return names;
}

/**
 * rollback-check. Returns { code, lines, receipt, outputs }. With ROLLBACK_TARGET_SHA empty the
 * rehearsal keeps its previous-deployment drill and this only records NOT_REQUESTED.
 */
export function runRollbackCheck(env = process.env, overrides = {}) {
  const git = overrides.git ?? makeGit(overrides.cwd ?? process.cwd(), env);
  const target = env.ROLLBACK_TARGET_SHA ?? "";
  const lines = [];
  const receipt = {
    schemaVersion: ROLLBACK_CHECK_RECEIPT_SCHEMA,
    result: "FAILED",
    failure: null,
    runId: RUN_ID.test(env.GITHUB_RUN_ID ?? "") ? env.GITHUB_RUN_ID : null,
    sourceSha: SAFE_SHA.test(env.SOURCE_SHA ?? "") ? env.SOURCE_SHA : null,
    targetSha: null,
    migrations: [],
  };
  const outputs = { target_sha: "", migrations: "", migration_count: "0" };
  if (target === "") {
    receipt.result = "NOT_REQUESTED";
    lines.push("REHEARSAL_ROLLBACK_TARGET_NOT_REQUESTED");
    return { code: 0, lines, receipt, outputs };
  }
  try {
    const checked = checkRollbackTarget({ sourceSha: env.SOURCE_SHA ?? "", targetSha: target, git });
    receipt.targetSha = checked.targetSha;
    receipt.migrations = checked.migrations;
    lines.push(`REHEARSAL_ROLLBACK_TARGET ${checked.targetSha}`, `REHEARSAL_ROLLBACK_MIGRATIONS_BETWEEN ${checked.migrations.length}`);
    for (const item of checked.migrations) {
      lines.push(`REHEARSAL_ROLLBACK_MIGRATION ${item.name} ${item.status}${item.findings.length ? ` ${item.findings.join(",")}` : ""}`);
    }
    if (checked.blocked) fail("REHEARSAL_ROLLBACK_SCHEMA_INCOMPATIBLE");
    receipt.result = "PASS";
    outputs.target_sha = checked.targetSha;
    outputs.migrations = checked.migrations.map((item) => item.name).join(" ");
    outputs.migration_count = String(checked.migrations.length);
    lines.push("REHEARSAL_ROLLBACK_CHECK_PASS");
  } catch (error) {
    receipt.failure = failureText(error);
    lines.push(receipt.failure);
  }
  return { code: receipt.result === "PASS" ? 0 : 1, lines, receipt, outputs };
}

/**
 * rollback-build. Builds and lineage-checks a staging Preview of ROLLBACK_TARGET_SHA (never the
 * alias). Returns { code, lines, outputs }.
 */
export async function runRollbackBuild(env = process.env, overrides = {}) {
  const deps = { fetchImpl: fetch, sleep: realSleep, now: Date.now, ...overrides };
  const lines = [];
  const outputs = { rollback_deployment_id: "", rollback_deployment_host: "" };
  try {
    const target = env.ROLLBACK_TARGET_SHA ?? "";
    if (!SAFE_SHA.test(env.SOURCE_SHA ?? "")) fail("REHEARSAL_SOURCE_SHA_INVALID");
    if (!SAFE_SHA.test(target) || target === env.SOURCE_SHA) fail("REHEARSAL_ROLLBACK_TARGET_INVALID");
    if (!env.VERCEL_STAGING_DEPLOY_TOKEN) fail("BLOCKED_DEPLOY_TOKEN_MISSING");
    if (!env.GITHUB_TOKEN) fail("REHEARSAL_GITHUB_TOKEN_MISSING");
    const built = await buildStagingPreview(target, { vercelToken: env.VERCEL_STAGING_DEPLOY_TOKEN, githubToken: env.GITHUB_TOKEN }, deps);
    if (built.sha !== target || !DEPLOYMENT_ID.test(built.deploymentId) || !STAGING_PREVIEW_HOST.test(built.deploymentHost)) fail("REHEARSAL_ROLLBACK_BUILD_INVALID");
    outputs.rollback_deployment_id = built.deploymentId;
    outputs.rollback_deployment_host = built.deploymentHost;
    lines.push(`REHEARSAL_ROLLBACK_TARGET_BUILT ${built.deploymentId} ${built.deploymentHost} ${target}`);
    return { code: 0, lines, outputs };
  } catch (error) {
    lines.push(`REHEARSAL_ROLLBACK_BUILD_FAILED ${failureText(error)}`);
    return { code: 1, lines, outputs };
  }
}

/* ------------------------------------------------------------------ */
/* alias-drill                                                          */
/* ------------------------------------------------------------------ */

async function readDeployment(token, id, deps) {
  const response = await vercelReadWithRetry(`${VERCEL_API_ORIGIN}/v13/deployments/${id}?slug=${VERCEL_SCOPE}`, token, {
    ...deps, deadline: deps.now() + VERCEL_READ_TIMEOUT_MS, exceptionCode: "REHEARSAL_DEPLOYMENT_READ_FAILED",
  });
  if (response.status !== 200) fail("REHEARSAL_DEPLOYMENT_READ_FAILED", `status=${response.status}`);
  return response.json();
}

/** A READY Preview of the staging project, built from `sha` when given (else from its own commit). */
async function readyStagingDeployment(token, id, sha, deps) {
  const deployment = await readDeployment(token, id, deps);
  const commit = sha ?? deployment?.meta?.githubCommitSha ?? deployment?.gitSource?.sha;
  if (!SAFE_SHA.test(String(commit ?? ""))) fail("REHEARSAL_DEPLOYMENT_SOURCE_UNKNOWN");
  let checked;
  try {
    checked = assertStagingDeployment(deployment, commit);
  } catch (error) {
    fail("REHEARSAL_DEPLOYMENT_NOT_STAGING", fixedCode(error));
  }
  if (checked.id !== id) fail("REHEARSAL_DEPLOYMENT_NOT_STAGING");
  if (deployment.readyState !== "READY") fail("REHEARSAL_DEPLOYMENT_NOT_READY");
  return { id, host: checked.host, sha: commit };
}

async function pollAttestation(deployment, deps) {
  const deadline = deps.now() + ATTESTATION_TIMEOUT_MS;
  while (true) {
    try {
      return await verifyAliasAttestation({ sourceSha: deployment.sha, previewHost: deployment.host }, deps.fetchImpl);
    } catch (error) {
      if (deps.now() + ATTESTATION_POLL_MS > deadline) fail("REHEARSAL_ALIAS_ATTESTATION_FAILED", fixedCode(error));
    }
    await deps.sleep(ATTESTATION_POLL_MS);
  }
}

/** Public page smoke through the alias: 200 and an HTML document, no redirect. */
async function smokePage(fetchImpl) {
  let response;
  try {
    response = await fetchImpl(`https://${STAGING_ALIAS_HOST}${SMOKE_PAGE}`, {
      method: "GET", headers: { Accept: "text/html" }, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(15_000),
    });
  } catch {
    fail("REHEARSAL_SMOKE_PAGE_UNREACHABLE");
  }
  const type = response.headers?.get?.("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  await response.body?.cancel?.().catch(() => undefined);
  if (response.status !== 200 || type !== "text/html") fail("REHEARSAL_SMOKE_PAGE_FAILED", `status=${response.status}`);
}

async function smoke(deployment, deps) {
  await pollAttestation(deployment, deps);
  await smokePage(deps.fetchImpl);
}

async function moveAlias(token, deployment, deps) {
  try {
    await assignAlias(token, { id: deployment.id }, deps);
  } catch (error) {
    fail("REHEARSAL_ALIAS_MOVE_FAILED", fixedCode(error));
  }
}

export function rollbackMarkerPath(env) {
  return path.join(env.RUNNER_TEMP ?? os.tmpdir(), ROLLBACK_MARKER_NAME);
}

function writeRollbackMarker(env, previousId) {
  try {
    fs.writeFileSync(rollbackMarkerPath(env), `${previousId}\n`, { mode: 0o600 });
  } catch {
    fail("REHEARSAL_ROLLBACK_MARKER_FAILED");
  }
}

function clearRollbackMarker(env) {
  fs.rmSync(rollbackMarkerPath(env), { force: true });
}

/** The previous deployment id the drill was moving the alias back to, or null. */
function readRollbackMarker(env) {
  try {
    const value = fs.readFileSync(rollbackMarkerPath(env), "utf8").trim();
    return DEPLOYMENT_ID.test(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Which deployment the drill rolls back to, and which one alias-restore may move the alias away
 * from. With ROLLBACK_TARGET_SHA set (older-commit rehearsal) it is the rollback-build deployment
 * of that commit; otherwise the deployment the alias served before this run's deploy.
 */
export function rollbackPlan(env) {
  const targetSha = env.ROLLBACK_TARGET_SHA ?? "";
  if (targetSha === "") return { mode: "PREVIOUS_DEPLOYMENT", targetSha: null, deploymentId: env.PREVIOUS_DEPLOYMENT_ID ?? "", host: null };
  return { mode: "OLDER_COMMIT", targetSha, deploymentId: env.ROLLBACK_DEPLOYMENT_ID ?? "", host: env.ROLLBACK_DEPLOYMENT_HOST ?? "" };
}

/**
 * alias-drill. Returns { code, lines, receipt }. The alias moves back only to
 * the rollback target (rollbackPlan: a READY staging Preview on protected
 * master), and only while it still serves this run's deployment.
 */
export async function runAliasDrill(env = process.env, overrides = {}) {
  const deps = { fetchImpl: fetch, sleep: realSleep, now: Date.now, ...overrides };
  const startedAt = deps.now();
  const timings = {};
  const lines = [];
  const plan = rollbackPlan(env);
  const receipt = {
    schemaVersion: ALIAS_RECEIPT_SCHEMA,
    result: "FAILED",
    failure: null,
    runId: RUN_ID.test(env.GITHUB_RUN_ID ?? "") ? env.GITHUB_RUN_ID : null,
    alias: STAGING_ALIAS_HOST,
    rollbackMode: plan.mode,
    current: null,
    previous: null,
    rollbackTarget: null,
    previousSameCommit: null,
    migrationsBetween: null,
    finalAlias: "UNCHANGED",
    durationsSeconds: timings,
  };
  const sha = env.SOURCE_SHA ?? "";
  const newId = env.NEW_DEPLOYMENT_ID ?? "";
  const newHost = env.NEW_DEPLOYMENT_HOST ?? "";
  const previousId = env.PREVIOUS_DEPLOYMENT_ID ?? "";
  const vercelToken = env.VERCEL_STAGING_DEPLOY_TOKEN ?? "";
  const githubToken = env.GITHUB_TOKEN ?? "";
  let rolledBack = false;
  let current = null;
  try {
    if (!SAFE_SHA.test(sha)) fail("REHEARSAL_SOURCE_SHA_INVALID");
    // Empty when the deploy job skipped (master advanced or the alias was already newer).
    if (!DEPLOYMENT_ID.test(newId) || !STAGING_PREVIEW_HOST.test(newHost) || !DEPLOYMENT_ID.test(previousId)) fail("REHEARSAL_DEPLOY_NOT_ALIASED");
    if (plan.mode === "OLDER_COMMIT") {
      if (!SAFE_SHA.test(plan.targetSha) || plan.targetSha === sha) fail("REHEARSAL_ROLLBACK_TARGET_INVALID");
      receipt.migrationsBetween = parseMigrationList(env.ROLLBACK_MIGRATIONS);
      if (!DEPLOYMENT_ID.test(plan.deploymentId) || !STAGING_PREVIEW_HOST.test(plan.host) || plan.deploymentId === newId) fail("REHEARSAL_ROLLBACK_TARGET_NOT_BUILT");
    } else if (previousId === newId) {
      fail("REHEARSAL_NO_PREVIOUS_DEPLOYMENT");
    }
    if (!vercelToken) fail("BLOCKED_DEPLOY_TOKEN_MISSING");
    if (!githubToken) fail("REHEARSAL_GITHUB_TOKEN_MISSING");

    current = await readyStagingDeployment(vercelToken, newId, sha, deps);
    if (current.host !== newHost) fail("REHEARSAL_DEPLOYMENT_NOT_STAGING");
    receipt.current = { deploymentId: current.id, host: current.host, sha: current.sha };
    let previous;
    if (plan.mode === "OLDER_COMMIT") {
      // Built by rollback-build from staging-deploy/<target8>: the commit must be exactly the target.
      previous = await readyStagingDeployment(vercelToken, plan.deploymentId, plan.targetSha, deps);
      if (previous.host !== plan.host) fail("REHEARSAL_DEPLOYMENT_NOT_STAGING");
      try {
        await verifyShaOnProtectedMaster(previous.sha, githubToken, deps.fetchImpl);
      } catch (error) {
        fail("REHEARSAL_ROLLBACK_TARGET_NOT_ON_PROTECTED_MASTER", fixedCode(error));
      }
      receipt.previous = { deploymentId: previousId };
    } else {
      previous = await readyStagingDeployment(vercelToken, previousId, null, deps);
      try {
        await verifyShaOnProtectedMaster(previous.sha, githubToken, deps.fetchImpl);
      } catch (error) {
        fail("REHEARSAL_PREVIOUS_NOT_ON_PROTECTED_MASTER", fixedCode(error));
      }
      receipt.previous = { deploymentId: previous.id, host: previous.host, sha: previous.sha };
    }
    receipt.rollbackTarget = { deploymentId: previous.id, host: previous.host, sha: previous.sha };
    // Same commit: the drill proves the alias switch and its timing, not old code on the new schema.
    receipt.previousSameCommit = previous.sha === current.sha;
    lines.push(
      `REHEARSAL_ROLLBACK_MODE ${plan.mode}`,
      `REHEARSAL_ALIAS_CURRENT ${current.id} ${current.sha}`,
      `REHEARSAL_ALIAS_ROLLBACK_TARGET ${previous.id} ${previous.sha}`,
      `REHEARSAL_ROLLBACK_SAME_COMMIT ${receipt.previousSameCommit}`,
    );
    if (receipt.migrationsBetween) lines.push(`REHEARSAL_ROLLBACK_MIGRATIONS_BETWEEN ${receipt.migrationsBetween.length}`);

    let aliasNow;
    try { aliasNow = await readAliasCommit(vercelToken, deps); } catch (error) { fail("REHEARSAL_ALIAS_READ_FAILED", fixedCode(error)); }
    if (aliasNow.deploymentId !== current.id) fail("REHEARSAL_ALIAS_NOT_ON_NEW_DEPLOYMENT");

    let mark = deps.now();
    await smoke(current, deps);
    timings.smokeNew = seconds(deps.now() - mark);
    lines.push("REHEARSAL_SMOKE_NEW_PASS");

    mark = deps.now();
    // Written before the request: a run killed while the request is in flight still leaves it.
    writeRollbackMarker(env, previous.id);
    rolledBack = true;
    await moveAlias(vercelToken, previous, deps);
    await smoke(previous, deps);
    timings.rollback = seconds(deps.now() - mark);
    lines.push("REHEARSAL_ROLLBACK_PASS");

    mark = deps.now();
    await moveAlias(vercelToken, current, deps);
    clearRollbackMarker(env);
    await smoke(current, deps);
    rolledBack = false;
    receipt.finalAlias = "NEW_DEPLOYMENT";
    timings.rollForward = seconds(deps.now() - mark);
    lines.push("REHEARSAL_ROLL_FORWARD_PASS");
    receipt.result = "PASS";
  } catch (error) {
    receipt.failure = error instanceof RehearsalError ? [error.code, error.detail].filter(Boolean).join(" ") : "REHEARSAL_UNEXPECTED_FAILURE";
    lines.push(receipt.failure);
  } finally {
    if (rolledBack && current) {
      // Never leave staging on the older deployment because the drill failed half-way.
      try {
        await moveAlias(vercelToken, current, deps);
        clearRollbackMarker(env);
        await pollAttestation(current, deps);
        receipt.finalAlias = "NEW_DEPLOYMENT";
        lines.push("REHEARSAL_ALIAS_RESTORED_TO_NEW");
      } catch (error) {
        receipt.finalAlias = "UNKNOWN";
        lines.push(`REHEARSAL_ALIAS_RESTORE_FAILED ${fixedCode(error)}`);
      }
    }
  }
  timings.total = seconds(deps.now() - startedAt);
  lines.push(`REHEARSAL_DURATION_SECONDS ${formatTimings(timings)}`);
  if (receipt.result === "PASS") lines.push("REHEARSAL_ALIAS_DRILL_PASS");
  return { code: receipt.result === "PASS" ? 0 : 1, lines, receipt };
}

/**
 * alias-restore. Returns { code, lines, receipt }. Safe to run any number of
 * times: it moves the alias only from the rollback target (rollbackPlan:
 * ROLLBACK_DEPLOYMENT_ID for an older-commit rehearsal, else
 * PREVIOUS_DEPLOYMENT_ID) to this run's deployment (a READY staging Preview of
 * SOURCE_SHA), and only when the drill's rollback marker names that target. It
 * leaves the alias alone when it already serves the new deployment, serves
 * anything else, or serves the rollback target without the marker.
 */
export async function runAliasRestore(env = process.env, overrides = {}) {
  const deps = { fetchImpl: fetch, sleep: realSleep, now: Date.now, ...overrides };
  const startedAt = deps.now();
  const timings = {};
  const lines = [];
  const plan = rollbackPlan(env);
  const receipt = {
    schemaVersion: RESTORE_RECEIPT_SCHEMA,
    result: "FAILED",
    failure: null,
    runId: RUN_ID.test(env.GITHUB_RUN_ID ?? "") ? env.GITHUB_RUN_ID : null,
    alias: STAGING_ALIAS_HOST,
    rollbackMode: plan.mode,
    drillMarker: null,
    aliasBefore: null,
    finalAlias: "UNKNOWN",
    durationsSeconds: timings,
  };
  const sha = env.SOURCE_SHA ?? "";
  const newId = env.NEW_DEPLOYMENT_ID ?? "";
  const newHost = env.NEW_DEPLOYMENT_HOST ?? "";
  // The deployment the drill moves the alias back to (the previous one, or the older commit's build).
  const rollbackId = plan.deploymentId;
  const vercelToken = env.VERCEL_STAGING_DEPLOY_TOKEN ?? "";
  try {
    if (!DEPLOYMENT_ID.test(newId) || !STAGING_PREVIEW_HOST.test(newHost) || !DEPLOYMENT_ID.test(rollbackId) || rollbackId === newId) {
      // The deploy job did not move the alias (or the older commit was never built), so the drill
      // refused before moving anything.
      receipt.result = "NOT_NEEDED";
      receipt.finalAlias = "UNCHANGED";
      lines.push("REHEARSAL_ALIAS_RESTORE_NOT_NEEDED");
    } else {
      if (!SAFE_SHA.test(sha)) fail("REHEARSAL_SOURCE_SHA_INVALID");
      if (!vercelToken) fail("BLOCKED_DEPLOY_TOKEN_MISSING");
      const readAlias = async () => {
        try { return await readAliasCommit(vercelToken, deps); } catch (error) { return fail("REHEARSAL_ALIAS_READ_FAILED", fixedCode(error)); }
      };
      // Only a marker naming this run's rollback target means the drill itself moved (or was moving) the alias back.
      const marked = readRollbackMarker(env) === rollbackId;
      receipt.drillMarker = marked;
      let aliasNow = await readAlias();
      if (marked && aliasNow.deploymentId === newId) {
        // The drill may have been killed with its move-back request still in flight: look once more.
        await deps.sleep(RESTORE_RECHECK_MS);
        aliasNow = await readAlias();
        lines.push("REHEARSAL_ALIAS_RECHECKED");
      }
      receipt.aliasBefore = aliasNow.deploymentId;
      if (aliasNow.deploymentId === newId) {
        clearRollbackMarker(env);
        receipt.result = "ALREADY_ON_NEW";
        receipt.finalAlias = "NEW_DEPLOYMENT";
        lines.push(`REHEARSAL_ALIAS_ALREADY_ON_NEW ${newId}`);
      } else if (aliasNow.deploymentId !== rollbackId) {
        // Not a state this drill creates: leave it for a person to look at.
        receipt.result = "OTHER_DEPLOYMENT";
        receipt.finalAlias = "OTHER_DEPLOYMENT";
        lines.push(`REHEARSAL_ALIAS_ON_OTHER_DEPLOYMENT ${aliasNow.deploymentId}`);
      } else if (!marked) {
        // On the rollback target, but not by this drill (e.g. a person rolled back by hand): keep it.
        receipt.result = "PREVIOUS_NOT_BY_DRILL";
        receipt.finalAlias = "PREVIOUS_DEPLOYMENT";
        lines.push(`REHEARSAL_ALIAS_ON_PREVIOUS_NOT_BY_DRILL ${rollbackId}`);
      } else {
        const current = await readyStagingDeployment(vercelToken, newId, sha, deps);
        if (current.host !== newHost) fail("REHEARSAL_DEPLOYMENT_NOT_STAGING");
        const mark = deps.now();
        await moveAlias(vercelToken, current, deps);
        clearRollbackMarker(env);
        await pollAttestation(current, deps);
        timings.restore = seconds(deps.now() - mark);
        receipt.result = "RESTORED_TO_NEW";
        receipt.finalAlias = "NEW_DEPLOYMENT";
        lines.push(`REHEARSAL_ALIAS_RESTORED_TO_NEW ${newId}`);
      }
    }
  } catch (error) {
    receipt.failure = error instanceof RehearsalError ? [error.code, error.detail].filter(Boolean).join(" ") : "REHEARSAL_UNEXPECTED_FAILURE";
    lines.push(`REHEARSAL_ALIAS_RESTORE_FAILED ${receipt.failure}`);
  }
  timings.total = seconds(deps.now() - startedAt);
  lines.push(`REHEARSAL_DURATION_SECONDS ${formatTimings(timings)}`);
  return { code: receipt.result === "FAILED" ? 1 : 0, lines, receipt };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                  */
/* ------------------------------------------------------------------ */

const BACKUP_SUMMARY_TITLE = "## 上線演練：備份 → 還原到一次性資料庫";
const ALIAS_SUMMARY_TITLE = "## 上線演練：程式回滾（固定網址切回回滾目標再切回）";
const ROLLBACK_CHECK_SUMMARY_TITLE = "## 上線演練：回滾目標檢查（舊程式配新 schema）";
const RESTORE_SUMMARY_TITLE = "## 上線演練：結束前確認固定網址回到新部署";
const FINAL_ALIAS_TEXT = {
  UNCHANGED: "沒有被移動過",
  NEW_DEPLOYMENT: "新部署",
  OTHER_DEPLOYMENT: "其他部署（不是這次演練造成的，請人工確認）",
  PREVIOUS_DEPLOYMENT: "回滾目標（不是這次演練切的，沒有變更，請人工確認）",
  UNKNOWN: "**無法確認，可能停在回滾目標（上一個部署或指定的較舊 commit）**：見 runbook 4.5",
};

function sameCommitText(receipt) {
  if (receipt.previousSameCommit === true) return "是：只驗證了切換機制與耗時，沒有驗證「舊程式配新 schema」";
  if (receipt.previousSameCommit === false) return "否：回滾時跑的是較舊的 commit，配上目前的 schema（兩個 commit 之間有 migration 時，才算驗到「舊程式配新 schema」）";
  return "未取得";
}

export function backupSummary(receipt) {
  const t = receipt.durationsSeconds ?? {};
  return [
    BACKUP_SUMMARY_TITLE,
    "",
    `- 結果：**${receipt.result}**${receipt.failure ? `（\`${receipt.failure}\`）` : ""}`,
    `- PostgreSQL 版本（server_version_num）：${receipt.preflight?.serverVersionNum ?? "未取得"}（需要 ≥ ${MIN_SERVER_VERSION_NUM}）`,
    `- 未完成的 migration：${receipt.preflight?.unfinishedMigrations ?? "未取得"}`,
    `- 備份內的 migration 數：${receipt.backup?.migrationsApplied ?? "—"}（最新 \`${receipt.backup?.latestMigration ?? "—"}\`）`,
    `- 還原後：${receipt.restore?.restoredTables ?? "—"} 張表、${receipt.restore?.restoredRows ?? "—"} 列；migration 一致 ${receipt.restore?.migrationsMatched ?? "—"}、各表筆數一致 ${receipt.restore?.tableCountsMatched ?? "—"}、帳務彙總一致 ${receipt.restore?.aggregatesMatched ?? "—"}`,
    `- 耗時（秒）：前置 ${t.preflight ?? "—"}、備份 ${t.backup ?? "—"}、加解密 ${t.encryptionRoundTrip ?? "—"}、還原 ${t.restore ?? "—"}、比對 ${t.verify ?? "—"}、合計 ${t.total ?? "—"}`,
    "",
  ].join("\n");
}

const MODE_TEXT = {
  PREVIOUS_DEPLOYMENT: "上一個部署（演練開始前固定網址指向的部署）",
  OLDER_COMMIT: "指定的較舊 master commit（`rollback_target_sha`，這次演練另外建置）",
};

const MIGRATION_STATUS_TEXT = {
  NOT_FLAGGED: "未登記，自動偵測沒有命中（偵測只是盡力而為，以登記檔為準）",
  REVIEWED_COMPATIBLE: "已審查：舊程式可用",
  BLOCKED_INCOMPATIBLE: "已登記為舊程式不相容",
  BLOCKED_REQUIRES: "回滾目標太舊，缺少它需要的 migration",
  BLOCKED_UNREVIEWED: "有可能讓舊程式壞掉的語句，尚未審查登記",
};

export function aliasSummary(receipt) {
  const t = receipt.durationsSeconds ?? {};
  const target = receipt.rollbackTarget ?? receipt.previous;
  const between = Array.isArray(receipt.migrationsBetween)
    ? [`- 兩個 commit 之間的 migration：${receipt.migrationsBetween.length} 條${receipt.migrationsBetween.length ? `（${receipt.migrationsBetween.map((name) => `\`${name}\``).join("、")}）` : "：沒有，這次只驗到舊程式本身，沒有驗到新 schema"}`]
    : [];
  return [
    ALIAS_SUMMARY_TITLE,
    "",
    `- 結果：**${receipt.result}**${receipt.failure ? `（\`${receipt.failure}\`）` : ""}`,
    `- 回滾方式：${MODE_TEXT[receipt.rollbackMode] ?? "—"}`,
    `- 新部署：\`${receipt.current?.deploymentId ?? "—"}\`（commit \`${receipt.current?.sha ?? "—"}\`）`,
    `- 回滾目標：\`${target?.deploymentId ?? "—"}\`（commit \`${target?.sha ?? "—"}\`）`,
    ...between,
    `- 回滾目標與新部署是同一個 commit：${sameCommitText(receipt)}`,
    `- 結束時固定網址指向：${FINAL_ALIAS_TEXT[receipt.finalAlias] ?? receipt.finalAlias}`,
    `- 耗時（秒）：新部署 smoke ${t.smokeNew ?? "—"}、回滾＋smoke ${t.rollback ?? "—"}、切回＋smoke ${t.rollForward ?? "—"}、合計 ${t.total ?? "—"}`,
    "",
  ].join("\n");
}

export function restoreSummary(receipt) {
  const text = {
    NOT_NEEDED: "不需要：部署那一步沒有切換固定網址",
    ALREADY_ON_NEW: "固定網址已在新部署，沒有變更",
    RESTORED_TO_NEW: "固定網址原本停在回滾目標，已切回新部署並確認",
    OTHER_DEPLOYMENT: "固定網址指向其他部署，沒有變更，請人工確認",
    PREVIOUS_NOT_BY_DRILL: "固定網址在回滾目標，但不是這次演練切的（沒有演練標記），沒有變更，請人工確認",
    FAILED: "失敗",
  }[receipt.result] ?? receipt.result;
  return [
    RESTORE_SUMMARY_TITLE,
    "",
    `- 結果：**${text}**${receipt.failure ? `（\`${receipt.failure}\`）` : ""}`,
    `- 檢查時固定網址指向：\`${receipt.aliasBefore ?? "—"}\``,
    `- 結束時固定網址指向：${FINAL_ALIAS_TEXT[receipt.finalAlias] ?? receipt.finalAlias}`,
    "",
  ].join("\n");
}

export function rollbackCheckSummary(receipt) {
  if (receipt.result === "NOT_REQUESTED") {
    return [ROLLBACK_CHECK_SUMMARY_TITLE, "", "- 沒有填 `rollback_target_sha`：回滾演練照舊切回上一個部署。", ""].join("\n");
  }
  const rows = (receipt.migrations ?? []).map((item) => {
    const findings = item.findings?.length ? `；語句：${item.findings.join("、")}` : "";
    const requires = item.requiresTargetMigration ? `；需要回滾目標已有 \`${item.requiresTargetMigration}\`` : "";
    const reason = item.reason ? `；登記說明：${item.reason}` : "";
    return `  - \`${item.name}\`：${MIGRATION_STATUS_TEXT[item.status] ?? item.status}${findings}${requires}${reason}`;
  });
  return [
    ROLLBACK_CHECK_SUMMARY_TITLE,
    "",
    `- 結果：**${receipt.result}**${receipt.failure ? `（\`${receipt.failure}\`）` : ""}`,
    `- 這次部署的 commit：\`${receipt.sourceSha ?? "—"}\``,
    `- 回滾目標 commit：\`${receipt.targetSha ?? "—"}\``,
    receipt.targetSha === null
      ? "- 兩者之間新增的 migration：檢查沒有完成（見上面的失敗代碼）"
      : `- 兩者之間新增的 migration：${receipt.migrations?.length ?? 0} 條${rows.length ? "" : "（沒有：回滾只會驗到舊程式本身，沒有驗到新 schema）"}`,
    ...rows,
    "",
  ].join("\n");
}

function writeReceipt(env, name, receipt) {
  const directory = path.join(env.RUNNER_TEMP ?? os.tmpdir(), RECEIPT_DIRECTORY);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(directory, name), `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
}

function appendSummary(env, text) {
  if (typeof env.GITHUB_STEP_SUMMARY === "string" && env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, text);
}

/** Step outputs; every value is a checked sha, deployment id/host, count or migration-name list. */
function appendOutputs(env, outputs) {
  if (typeof env.GITHUB_OUTPUT !== "string" || !env.GITHUB_OUTPUT) return;
  const text = Object.entries(outputs).map(([key, value]) => {
    if (/[\r\n]/u.test(String(value))) throw new RehearsalError("REHEARSAL_OUTPUT_INVALID");
    return `${key}=${value}`;
  }).join("\n");
  fs.appendFileSync(env.GITHUB_OUTPUT, `${text}\n`);
}

async function main() {
  const env = process.env;
  const args = process.argv.slice(2);
  if (args.length !== 1 || !COMMANDS.has(args[0])) {
    console.log("REHEARSAL_COMMAND_INVALID");
    process.exitCode = 2;
    return;
  }
  if (args[0] === "backup-restore") {
    if (os.platform() !== "linux") {
      console.log("REHEARSAL_LINUX_RUNNER_REQUIRED");
      process.exitCode = 1;
      return;
    }
    const result = runBackupRestore(env);
    for (const line of result.lines) console.log(line);
    writeReceipt(env, BACKUP_RECEIPT_NAME, result.receipt);
    appendSummary(env, backupSummary(result.receipt));
    process.exitCode = result.code;
    return;
  }
  if (args[0] === "rollback-check") {
    const result = runRollbackCheck(env);
    for (const line of result.lines) console.log(line);
    writeReceipt(env, ROLLBACK_CHECK_RECEIPT_NAME, result.receipt);
    appendSummary(env, rollbackCheckSummary(result.receipt));
    if (result.code === 0) appendOutputs(env, result.outputs);
    process.exitCode = result.code;
    return;
  }
  if (args[0] === "rollback-build") {
    const result = await runRollbackBuild(env);
    for (const line of result.lines) console.log(line);
    appendSummary(env, [
      "## 上線演練：建置較舊 commit 作為回滾目標",
      "",
      result.code === 0
        ? `- 已建置（固定網址沒有切換）：\`${result.outputs.rollback_deployment_id}\` https://${result.outputs.rollback_deployment_host}（commit \`${env.ROLLBACK_TARGET_SHA}\`）`
        : `- 失敗：\`${result.lines.at(-1)}\`（固定網址沒有被動過，這次的新版本也不會部署）`,
      "",
    ].join("\n"));
    if (result.code === 0) appendOutputs(env, result.outputs);
    process.exitCode = result.code;
    return;
  }
  if (args[0] === "alias-restore") {
    const result = await runAliasRestore(env);
    for (const line of result.lines) console.log(line);
    writeReceipt(env, RESTORE_RECEIPT_NAME, result.receipt);
    appendSummary(env, restoreSummary(result.receipt));
    process.exitCode = result.code;
    return;
  }
  const result = await runAliasDrill(env);
  for (const line of result.lines) console.log(line);
  writeReceipt(env, ALIAS_RECEIPT_NAME, result.receipt);
  appendSummary(env, aliasSummary(result.receipt));
  process.exitCode = result.code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
