// Node built-ins only: runs in the jobs that hold the staging secrets, where no npm package is installed.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import { AGGREGATES_SQL, POSTGRES_IMAGE, POSTGRES_IMAGE_DIGEST, SNAPSHOT_SCRIPT } from "./production-backup.mjs";
import { STAGING_ALIAS_HOST } from "./secure-staging-runner.mjs";
import { FIXED_STAGING_REF } from "./staging-migrate.mjs";
import { VERCEL_STAGING_PROJECT_ID } from "./staging-auto-deploy.mjs";
import {
  CONTAINER_LABEL,
  MIGRATION_LIST_SQL,
  MIN_SERVER_VERSION_NUM,
  PREFLIGHT_SQL,
  REHEARSAL_SNAPSHOT_SCRIPT,
  TABLE_COUNTS_SQL,
  aliasSummary,
  parsePreflight,
  parseTableCounts,
  prepareTargetSql,
  restoreArgs,
  restoreContainerArgs,
  parseMigrationList,
  restoreSummary,
  rollbackCheckSummary,
  rollbackMarkerPath,
  rollbackPlan,
  runAliasDrill,
  runAliasRestore,
  runBackupRestore,
  runRollbackBuild,
  runRollbackCheck,
  tableCountDifferences,
  withVerificationQueries,
} from "./staging-release-rehearsal.mjs";

// Built from parts so the repository secret scan does not see a literal database URL (as staging-migrate.test.mjs).
const url = (authority, suffix = "") => ["postgresql:", "", `${authority}/postgres${suffix}`].join("/");
const POOLER_HOST = "aws-0-ap-northeast-1.pooler.supabase.com";
const STAGING_USER = `postgres.${FIXED_STAGING_REF}`;
const STAGING_URL = url(`${STAGING_USER}:synthetic-password@${POOLER_HOST}:6543`, "?pgbouncer=true");
// Any project ref other than the fixed staging one; obviously synthetic, never a real project.
const PRODUCTION_URL = url(`postgres.syntheticproductionref:synthetic-password@${POOLER_HOST}:5432`);
// An age private identity line, built from parts for the secret scan.
const SYNTHETIC_AGE_IDENTITY = ["AGE", "SECRET", "KEY", "SYNTHETIC"].join("-");
const CONTAINER_ID = "c".repeat(64);
const RUN_TOKEN = "0123456789abcdef";
const RECIPIENT = `age1${"q".repeat(58)}`;
const AGE_HEADER = "age-encryption.org/v1\n";
const MIGRATIONS = ["20260101000000_init|" + "a".repeat(64), "20261211103000_policy_consent_copy_email|" + "b".repeat(64)];
const AGGREGATES = ["migrations|2|||", "PaymentTransaction:paid|3|3000|2900|0"];
const TABLES = ["AuditLog|5", "Vendor|2", "_prisma_migrations|2"];

test("the snapshot is the Production script unchanged, with the verification reads added before COMMIT", () => {
  const head = SNAPSHOT_SCRIPT.slice(0, SNAPSHOT_SCRIPT.lastIndexOf("COMMIT;"));
  assert.ok(REHEARSAL_SNAPSHOT_SCRIPT.startsWith(head));
  const tail = REHEARSAL_SNAPSHOT_SCRIPT.slice(head.length);
  assert.ok(tail.includes(MIGRATION_LIST_SQL));
  assert.ok(tail.includes(TABLE_COUNTS_SQL));
  assert.ok(tail.trimEnd().endsWith("\\! touch /out/verification.ok\nCOMMIT;"));
  assert.equal(REHEARSAL_SNAPSHOT_SCRIPT.match(/^COMMIT;$/gmu).length, 1);
  assert.throws(() => withVerificationQueries("SELECT 1;"), /REHEARSAL_SNAPSHOT_SCRIPT_SHAPE/u);
  assert.throws(() => withVerificationQueries("COMMIT;\nCOMMIT;"), /REHEARSAL_SNAPSHOT_SCRIPT_SHAPE/u);
});

test("preflight and verification SQL only read", () => {
  assert.match(PREFLIGHT_SQL, /BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY;/u);
  assert.match(PREFLIGHT_SQL, /server_version_num/u);
  for (const sql of [PREFLIGHT_SQL, MIGRATION_LIST_SQL, TABLE_COUNTS_SQL]) {
    assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COPY)\b/iu);
  }
  assert.equal(MIN_SERVER_VERSION_NUM, 150000);
});

test("parsePreflight reads prefixed rows and refuses unsupported extension placement", () => {
  const ok = parsePreflight("server_version_num|170006\nunfinished_migrations|0\nextension|pg_trgm|public\nextension|pgcrypto|extensions\n");
  assert.deepEqual(ok, { serverVersionNum: 170006, unfinishedMigrations: 0, extensions: { pg_trgm: "public", pgcrypto: "extensions" } });
  assert.throws(() => parsePreflight("unfinished_migrations|0\n"), /REHEARSAL_PREFLIGHT_OUTPUT_INVALID/u);
  assert.throws(() => parsePreflight("server_version_num|170006\nunfinished_migrations|0\nextension|pg_trgm|other\nextension|pgcrypto|public\n"), /REHEARSAL_SOURCE_EXTENSIONS_UNSUPPORTED/u);
});

test("table counts are parsed strictly and differences name only tables", () => {
  const source = parseTableCounts("Vendor|2\nAuditLog|5\n");
  assert.deepEqual(tableCountDifferences(source, parseTableCounts("AuditLog|5\nVendor|2\n")), []);
  assert.deepEqual(tableCountDifferences(source, parseTableCounts("AuditLog|4\nVendor|2\nExtra|0\n")), ["AuditLog", "Extra"]);
  assert.throws(() => parseTableCounts("bad name|1\n"), /REHEARSAL_TABLE_COUNTS_INVALID/u);
  assert.throws(() => parseTableCounts("Vendor|x\n"), /REHEARSAL_TABLE_COUNTS_INVALID/u);
  assert.throws(() => parseTableCounts(""), /REHEARSAL_TABLE_COUNTS_INVALID/u);
});

test("the restore target is the pinned image with no network, tmpfs data and a read-only archive", () => {
  const args = restoreContainerArgs("celebratedeal-release-rehearsal-x", RUN_TOKEN, "/dev/shm/plain");
  assert.equal(args[args.indexOf("--network") + 1], "none");
  assert.ok(args.includes("--pull=never"));
  assert.equal(args[args.indexOf("--tmpfs") + 1], "/var/lib/postgresql/data");
  assert.equal(args[args.indexOf("--volume") + 1], "/dev/shm/plain:/in:ro");
  assert.equal(args[args.indexOf("--label") + 1], `${CONTAINER_LABEL}=${RUN_TOKEN}`);
  assert.equal(args.at(-1), POSTGRES_IMAGE);
  assert.ok(!args.includes("host"));
  const restore = restoreArgs(CONTAINER_ID);
  for (const flag of ["--no-owner", "--no-privileges", "--exit-on-error", "--single-transaction"]) assert.ok(restore.includes(flag));
  assert.throws(() => restoreArgs("not-a-container"), /REHEARSAL_CONTAINER_ID_INVALID/u);
  assert.equal(prepareTargetSql({ pgcrypto: "extensions", pg_trgm: "public" }),
    "DROP SCHEMA public CASCADE; CREATE SCHEMA public; CREATE SCHEMA IF NOT EXISTS extensions; CREATE EXTENSION pgcrypto WITH SCHEMA extensions; CREATE EXTENSION pg_trgm WITH SCHEMA public;");
  assert.throws(() => prepareTargetSql({ pgcrypto: "x; DROP", pg_trgm: "public" }), /REHEARSAL_SOURCE_EXTENSIONS_UNSUPPORTED/u);
});

/* ---------------------------------------------------------------- */
/* runBackupRestore with a fake docker/age                           */
/* ---------------------------------------------------------------- */

function mountedDirectory(args, suffix) {
  const volume = args[args.indexOf("--volume") + 1];
  return volume.slice(0, volume.lastIndexOf(suffix));
}

function fakeBackupExec({ preflight = "server_version_num|170006\nunfinished_migrations|0\nextension|pg_trgm|public\nextension|pgcrypto|extensions\n", restoredTables = TABLES, snapshotFails = false } = {}) {
  const calls = [];
  const ok = (stdout = "") => ({ status: 0, error: undefined, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) });
  const exec = (command, args, { env, input } = {}) => {
    calls.push({ command, args, env, input });
    if (command === "age" && args[0] === "--version") return ok("v1.3.1\n");
    if (command === "age-keygen" && args[0] === "-o") { fs.writeFileSync(args[1], `${SYNTHETIC_AGE_IDENTITY}\n`); return ok(); }
    if (command === "age-keygen" && args[0] === "-y") return ok(`${RECIPIENT}\n`);
    if (command === "age" && args[0] === "--encrypt") {
      fs.writeFileSync(args[4], Buffer.concat([Buffer.from(AGE_HEADER), fs.readFileSync(args[5])]));
      return ok();
    }
    if (command === "age" && args[0] === "--decrypt") {
      fs.writeFileSync(args[4], fs.readFileSync(args[5]).subarray(AGE_HEADER.length));
      return ok();
    }
    assert.equal(command, "docker");
    if (args[0] === "image") return ok(`["public.ecr.aws/docker/library/postgres@${POSTGRES_IMAGE_DIGEST}"]`);
    if (args.includes("--network") && args[args.indexOf("--network") + 1] === "host") {
      if (input === PREFLIGHT_SQL) return ok(preflight);
      assert.equal(input, REHEARSAL_SNAPSHOT_SCRIPT);
      if (snapshotFails) return { status: 2, error: undefined, stdout: Buffer.alloc(0), stderr: Buffer.from("password authentication failed") };
      const out = mountedDirectory(args, ":/out");
      const files = {
        "production-public.dump": "PGDMP synthetic", "pg_dump.ok": "", "migrations.txt": `2|20261211103000_policy_consent_copy_email\n`, "migrations.ok": "",
        "aggregates.txt": `${AGGREGATES.join("\n")}\n`, "aggregates.ok": "", "migration-list.txt": `${MIGRATIONS.join("\n")}\n`,
        "table-counts.txt": `${TABLES.join("\n")}\n`, "verification.ok": "",
      };
      for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(out, name), text);
      return ok();
    }
    if (args[0] === "run" && args.includes("pg_dump")) return ok("pg_dump (PostgreSQL) 17.10\n");
    if (args[0] === "run" && args.includes("--rm") && args.includes("--list")) return ok("1; 0 0 TABLE DATA public _prisma_migrations postgres\n2; 0 0 TABLE public Vendor postgres\n");
    if (args[0] === "run" && args.includes("--schema-only")) return ok("CREATE INDEX x ON public.\"Vendor\" USING gin (name public.gin_trgm_ops);\n");
    if (args[0] === "run" && args.includes("--detach")) return ok(`${CONTAINER_ID}\n`);
    if (args[0] === "exec" && args.includes("pg_isready")) return ok();
    if (args[0] === "exec" && args.includes("pg_restore") && args.includes("--list")) return ok("1; 2615 2200 SCHEMA - public postgres\n2; 0 0 TABLE DATA public _prisma_migrations postgres\n");
    if (args[0] === "exec" && args.includes("tee")) return ok(input);
    if (args[0] === "exec" && args.includes("pg_restore")) return ok();
    if (args[0] === "exec" && args.includes("psql")) {
      const sql = args.at(-1);
      if (sql.startsWith("DROP SCHEMA public CASCADE;")) return ok();
      // The target sorts differently from the source; comparison must not depend on order.
      if (sql === MIGRATION_LIST_SQL) return ok(`${[...MIGRATIONS].reverse().join("\n")}\n`);
      if (sql === TABLE_COUNTS_SQL) return ok(`${restoredTables.join("\n")}\n`);
      if (sql === AGGREGATES_SQL) return ok(`${[...AGGREGATES].reverse().join("\n")}\n`);
    }
    if (args[0] === "inspect") return ok(`${RUN_TOKEN}\n`);
    if (args[0] === "rm") return ok();
    throw new Error(`unexpected docker ${args.join(" ")}`);
  };
  return { exec, calls };
}

function backupEnvironment(runnerTemp, url = STAGING_URL) {
  return { STAGING_DATABASE_URL: url, GITHUB_RUN_ID: "46000000001", GITHUB_SHA: "f".repeat(40), RUNNER_TEMP: runnerTemp, PATH: "/usr/bin", HOME: "/home/runner" };
}

function withTemp(callback) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rehearsal-test-"));
  try { return callback(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

function backupOverrides(root, exec) {
  const shmRoot = path.join(root, "shm");
  fs.mkdirSync(shmRoot);
  let clock = 1_000;
  return {
    exec, shmRoot, emit: () => {}, sleepSync: () => {}, randomId: () => RUN_TOKEN,
    statfs: () => ({ type: 0x01021994, bavail: 1_000_000, bsize: 4096 }),
    now: () => { clock += 500; return clock; },
  };
}

test("backup-restore passes when restore matches the source snapshot and leaves nothing behind", () => withTemp((root) => {
  const { exec, calls } = fakeBackupExec();
  const overrides = backupOverrides(root, exec);
  const result = runBackupRestore(backupEnvironment(root), overrides);
  assert.equal(result.code, 0, result.lines.join("\n"));
  assert.equal(result.lines.at(-1), "REHEARSAL_BACKUP_RESTORE_PASS");
  assert.ok(result.lines.includes("REHEARSAL_SERVER_VERSION_NUM 170006"));
  assert.ok(result.lines.includes("REHEARSAL_RESTORE_TABLE_COUNTS_MATCH true"));
  assert.equal(result.receipt.result, "PASS");
  assert.equal(result.receipt.backup.latestMigration, "20261211103000_policy_consent_copy_email");
  assert.equal(result.receipt.restore.restoredRows, "9");
  assert.deepEqual(fs.readdirSync(overrides.shmRoot), [], "plaintext tmpfs directory removed");
  // Source sessions only ever see PG* variables of the staging host and the read-only/snapshot scripts.
  const sessions = calls.filter((call) => call.args.includes("host"));
  assert.equal(sessions.length, 2);
  for (const session of sessions) {
    assert.equal(session.env.PGHOST, POOLER_HOST);
    assert.equal(session.env.PGUSER, STAGING_USER);
    assert.equal(session.env.PGPORT, "5432");
    assert.equal(session.env.PGSSLMODE, "require");
    assert.ok(!JSON.stringify(session.args).includes("synthetic-password"));
  }
  // Nothing writes to the source: every SQL sent to it is the read-only preflight or the snapshot.
  assert.deepEqual(sessions.map((session) => session.input), [PREFLIGHT_SQL, REHEARSAL_SNAPSHOT_SCRIPT]);
  assert.ok(calls.some((call) => call.args[0] === "rm" && call.args.includes(CONTAINER_ID)));
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes("synthetic-password") && !serialized.includes(SYNTHETIC_AGE_IDENTITY));
}));

test("backup-restore refuses non-staging URLs before running anything", () => withTemp((root) => {
  const { exec, calls } = fakeBackupExec();
  for (const target of [PRODUCTION_URL, "", url("postgres:x@db.example.test:5432")]) {
    const result = runBackupRestore(backupEnvironment(root, target), backupOverrides(fs.mkdtempSync(path.join(root, "r")), exec));
    assert.equal(result.code, 1);
    assert.match(result.lines[0], /^STAGING_/u);
  }
  assert.equal(calls.length, 0);
}));

test("backup-restore stops before the backup on PostgreSQL older than 15 or an unfinished migration", () => withTemp((root) => {
  for (const [preflight, code] of [
    ["server_version_num|140011\nunfinished_migrations|0\nextension|pg_trgm|public\nextension|pgcrypto|public\n", "REHEARSAL_POSTGRES_TOO_OLD"],
    ["server_version_num|170006\nunfinished_migrations|1\nextension|pg_trgm|public\nextension|pgcrypto|public\n", "REHEARSAL_UNFINISHED_MIGRATION_PRESENT"],
  ]) {
    const { exec, calls } = fakeBackupExec({ preflight });
    const overrides = backupOverrides(fs.mkdtempSync(path.join(root, "r")), exec);
    const result = runBackupRestore(backupEnvironment(root), overrides);
    assert.equal(result.code, 1);
    assert.ok(result.lines.includes(code), result.lines.join("\n"));
    assert.ok(!calls.some((call) => call.input === REHEARSAL_SNAPSHOT_SCRIPT), "no dump after a failed preflight");
    assert.deepEqual(fs.readdirSync(overrides.shmRoot), []);
  }
}));

test("backup-restore fails on a restored row count mismatch and names the table", () => withTemp((root) => {
  const { exec } = fakeBackupExec({ restoredTables: ["AuditLog|4", "Vendor|2", "_prisma_migrations|2"] });
  const result = runBackupRestore(backupEnvironment(root), backupOverrides(root, exec));
  assert.equal(result.code, 1);
  assert.ok(result.lines.includes("REHEARSAL_RESTORE_TABLE_MISMATCH AuditLog"));
  assert.ok(result.lines.includes("REHEARSAL_RESTORE_MISMATCH"));
  assert.equal(result.receipt.result, "FAILED");
}));

test("backup-restore reports a failed dump with a fixed category only", () => withTemp((root) => {
  const { exec, calls } = fakeBackupExec({ snapshotFails: true });
  const result = runBackupRestore(backupEnvironment(root), backupOverrides(root, exec));
  assert.equal(result.code, 1);
  assert.ok(result.lines.includes("REHEARSAL_BACKUP_DUMP_FAILED AUTHENTICATION"));
  assert.ok(!calls.some((call) => call.args.includes("--detach")), "no restore target without an archive");
}));

/* ---------------------------------------------------------------- */
/* runAliasDrill with a fake Vercel / GitHub / alias                 */
/* ---------------------------------------------------------------- */

const NEW = { id: "dpl_New123", host: "celebrate-deal-staging-new-a25814740s-projects.vercel.app", sha: "1".repeat(40) };
const OLD = { id: "dpl_Old456", host: "celebrate-deal-staging-old-a25814740s-projects.vercel.app", sha: "2".repeat(40) };

function deploymentBody(deployment, overrides = {}) {
  return {
    id: deployment.id, name: "celebrate-deal-staging", projectId: VERCEL_STAGING_PROJECT_ID, url: deployment.host, target: null,
    readyState: "READY", meta: { githubCommitSha: deployment.sha, githubCommitRef: `staging-deploy/${deployment.sha.slice(0, 8)}` }, ...overrides,
  };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const OTHER = { id: "dpl_Other789", host: "celebrate-deal-staging-other-a25814740s-projects.vercel.app", sha: "3".repeat(40) };
/** rollback-build's deployment of the older master commit (rollback_target_sha). */
const ROLLBACK = { id: "dpl_Rollback321", host: "celebrate-deal-staging-rollback-a25814740s-projects.vercel.app", sha: "4".repeat(40) };

/**
 * rejectAssign: deployment ids whose alias POST answers 500 (alias unchanged).
 * ignoreAssign: deployment ids whose POST answers 200 but the alias does not move (read-back mismatch).
 */
function fakeAliasWorld({
  previousOverrides = {}, aliasStart = NEW.id, unhealthy = new Set(), rejectAssign = new Set(), ignoreAssign = new Set(), previousSameCommit = false,
  flipAfterAliasReads = null, notOnMaster = new Set(),
} = {}) {
  const byId = { [NEW.id]: NEW, [OLD.id]: previousSameCommit ? { ...OLD, sha: NEW.sha } : OLD, [OTHER.id]: OTHER, [ROLLBACK.id]: ROLLBACK };
  const state = { alias: aliasStart, assigned: [], fetches: 0, aliasReads: 0 };
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    state.fetches += 1;
    if (url.startsWith("https://api.vercel.com/v13/deployments/")) {
      const id = url.split("/v13/deployments/")[1].split("?")[0];
      if (!byId[id]) return json({}, 404);
      return json(deploymentBody(byId[id], id === OLD.id || id === ROLLBACK.id ? previousOverrides : {}));
    }
    if (url.startsWith(`https://api.vercel.com/v4/aliases/${STAGING_ALIAS_HOST}`)) {
      const body = { alias: STAGING_ALIAS_HOST, projectId: VERCEL_STAGING_PROJECT_ID, deploymentId: state.alias };
      state.aliasReads += 1;
      // A move requested earlier lands only after this read.
      if (flipAfterAliasReads && state.aliasReads === flipAfterAliasReads.reads) state.alias = flipAfterAliasReads.to;
      return json(body);
    }
    if (url.startsWith("https://api.vercel.com/v2/deployments/") && init.method === "POST") {
      const id = url.split("/v2/deployments/")[1].split("/")[0];
      state.assigned.push(id);
      if (rejectAssign.has(id)) return json({ error: { code: "internal_server_error" } }, 500);
      if (!ignoreAssign.has(id)) state.alias = id;
      return json({ alias: STAGING_ALIAS_HOST });
    }
    if (url.startsWith("https://api.github.com/repos/Forty-s-AI-Company/CelebrateDeal/compare/")) {
      const sha = url.split("/compare/")[1].split("...")[0];
      if (notOnMaster.has(sha)) return json({ status: "diverged", merge_base_commit: { sha: "9".repeat(40) } });
      return json({ status: "ahead", merge_base_commit: { sha } });
    }
    if (url === `https://${STAGING_ALIAS_HOST}/api/health`) {
      const serving = byId[state.alias];
      if (unhealthy.has(serving.id)) return json({ ok: false, database: "error" }, 503);
      return json({ ok: true, database: "ok", deployment: { commitSha: serving.sha, deploymentId: serving.id, vercelUrl: serving.host } });
    }
    if (url === `https://${STAGING_ALIAS_HOST}/login`) return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    throw new Error(`unexpected fetch ${url}`);
  };
  let clock = 0;
  return { state, deps: { fetchImpl, sleep: async () => {}, now: () => { clock += 1_000; return clock; } } };
}

// Each environment gets its own RUNNER_TEMP so rollback markers never leak between tests.
const runnerTemps = [];
after(() => { for (const directory of runnerTemps) fs.rmSync(directory, { recursive: true, force: true }); });

const aliasEnvironment = (overrides = {}) => {
  const runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), "a1101-runner-"));
  runnerTemps.push(runnerTemp);
  return {
    GITHUB_RUN_ID: "46000000001", GITHUB_TOKEN: "synthetic-github-token", VERCEL_STAGING_DEPLOY_TOKEN: "synthetic-vercel-token", RUNNER_TEMP: runnerTemp,
    SOURCE_SHA: NEW.sha, NEW_DEPLOYMENT_ID: NEW.id, NEW_DEPLOYMENT_HOST: NEW.host, PREVIOUS_DEPLOYMENT_ID: OLD.id, ...overrides,
  };
};

/** The state a drill killed after starting its move back leaves on the runner. */
const markedEnvironment = (overrides = {}) => {
  const env = aliasEnvironment(overrides);
  fs.writeFileSync(rollbackMarkerPath(env), `${OLD.id}\n`);
  return env;
};

test("alias-drill rolls back to the previous deployment, smokes it and ends on the new deployment", async () => {
  const { state, deps } = fakeAliasWorld();
  const env = aliasEnvironment();
  const result = await runAliasDrill(env, deps);
  assert.equal(fs.existsSync(rollbackMarkerPath(env)), false, "no rollback marker once the alias is forward again");
  assert.equal(result.code, 0, result.lines.join("\n"));
  assert.deepEqual(state.assigned, [OLD.id, NEW.id]);
  assert.equal(state.alias, NEW.id);
  assert.equal(result.receipt.finalAlias, "NEW_DEPLOYMENT");
  for (const line of ["REHEARSAL_SMOKE_NEW_PASS", "REHEARSAL_ROLLBACK_PASS", "REHEARSAL_ROLL_FORWARD_PASS", "REHEARSAL_ALIAS_DRILL_PASS"]) {
    assert.ok(result.lines.includes(line), line);
  }
  assert.equal(result.receipt.previousSameCommit, false);
  assert.ok(result.lines.includes("REHEARSAL_ROLLBACK_SAME_COMMIT false"));
  assert.ok(!JSON.stringify(result).includes("synthetic-vercel-token"));
});

test("alias-drill says plainly when the rollback target is the same commit as the new deployment", async () => {
  const { deps } = fakeAliasWorld({ previousSameCommit: true });
  const result = await runAliasDrill(aliasEnvironment(), deps);
  assert.equal(result.code, 0, result.lines.join("\n"));
  assert.equal(result.receipt.previousSameCommit, true);
  assert.ok(result.lines.includes("REHEARSAL_ROLLBACK_SAME_COMMIT true"));
  assert.match(aliasSummary(result.receipt), /同一個 commit：是：只驗證了切換機制與耗時/u);
});

test("alias-drill never reports a rollback when Vercel refuses or does not apply the move back", async () => {
  for (const world of [{ rejectAssign: new Set([OLD.id]) }, { ignoreAssign: new Set([OLD.id]) }]) {
    const { state, deps } = fakeAliasWorld(world);
    const result = await runAliasDrill(aliasEnvironment(), deps);
    assert.equal(result.code, 1);
    assert.match(result.receipt.failure, /^REHEARSAL_ALIAS_MOVE_FAILED VERCEL_ALIAS_(?:ASSIGN_REJECTED|BINDING_MISMATCH)/u);
    assert.ok(!result.lines.includes("REHEARSAL_ROLLBACK_PASS"));
    assert.ok(!result.lines.includes("REHEARSAL_ALIAS_DRILL_PASS"));
    // The finally block still pins the alias to the new deployment.
    assert.ok(result.lines.includes("REHEARSAL_ALIAS_RESTORED_TO_NEW"));
    assert.equal(state.alias, NEW.id);
    assert.equal(result.receipt.finalAlias, "NEW_DEPLOYMENT");
  }
});

test("alias-drill reports UNKNOWN when moving forward fails and its own restore fails too", async () => {
  const { state, deps } = fakeAliasWorld({ rejectAssign: new Set([NEW.id]) });
  const env = aliasEnvironment();
  const result = await runAliasDrill(env, deps);
  assert.equal(fs.readFileSync(rollbackMarkerPath(env), "utf8").trim(), OLD.id, "the marker stays for the always() restore step");
  assert.equal(result.code, 1);
  assert.ok(result.lines.includes("REHEARSAL_ROLLBACK_PASS"));
  assert.ok(!result.lines.includes("REHEARSAL_ROLL_FORWARD_PASS"));
  assert.match(result.receipt.failure, /^REHEARSAL_ALIAS_MOVE_FAILED VERCEL_ALIAS_ASSIGN_REJECTED/u);
  assert.ok(result.lines.includes("REHEARSAL_ALIAS_RESTORE_FAILED REHEARSAL_ALIAS_MOVE_FAILED"), result.lines.join(" | "));
  assert.deepEqual(state.assigned, [OLD.id, NEW.id, NEW.id]);
  assert.equal(state.alias, OLD.id, "the fake alias really is left on the previous deployment");
  assert.equal(result.receipt.finalAlias, "UNKNOWN");
  assert.equal(result.receipt.result, "FAILED");
  assert.match(aliasSummary(result.receipt), /無法確認，可能停在回滾目標/u);
});

/* ---------------------------------------------------------------- */
/* runAliasRestore: the always() step after a cancelled/timed-out drill */
/* ---------------------------------------------------------------- */

test("alias-restore moves the alias from the previous deployment back to the new one, and is idempotent", async () => {
  const { state, deps } = fakeAliasWorld({ aliasStart: OLD.id });
  const env = markedEnvironment();
  const first = await runAliasRestore(env, deps);
  assert.equal(first.code, 0, first.lines.join("\n"));
  assert.equal(first.receipt.result, "RESTORED_TO_NEW");
  assert.equal(first.receipt.drillMarker, true);
  assert.equal(first.receipt.aliasBefore, OLD.id);
  assert.equal(first.receipt.finalAlias, "NEW_DEPLOYMENT");
  assert.ok(first.lines.includes(`REHEARSAL_ALIAS_RESTORED_TO_NEW ${NEW.id}`));
  assert.deepEqual(state.assigned, [NEW.id]);
  assert.equal(state.alias, NEW.id);
  assert.equal(fs.existsSync(rollbackMarkerPath(env)), false);
  assert.match(restoreSummary(first.receipt), /已切回新部署/u);

  const second = await runAliasRestore(env, deps);
  assert.equal(second.code, 0);
  assert.equal(second.receipt.result, "ALREADY_ON_NEW");
  assert.deepEqual(state.assigned, [NEW.id], "a second run changes nothing");
  assert.ok(!JSON.stringify([first, second]).includes("synthetic-vercel-token"));
});

test("alias-restore picks up exactly where a drill that failed half-way left the runner", async () => {
  const { state, deps } = fakeAliasWorld({ rejectAssign: new Set([NEW.id]) });
  const env = aliasEnvironment();
  const drilled = await runAliasDrill(env, deps);
  assert.equal(drilled.receipt.finalAlias, "UNKNOWN");
  assert.equal(state.alias, OLD.id);
  const healthy = fakeAliasWorld({ aliasStart: state.alias });
  const restored = await runAliasRestore(env, healthy.deps);
  assert.equal(restored.receipt.result, "RESTORED_TO_NEW", restored.lines.join(" | "));
  assert.equal(healthy.state.alias, NEW.id);
});

test("alias-restore leaves the alias alone on the new deployment, any other deployment, or the previous one without the marker", async () => {
  for (const [aliasStart, result, line, finalAlias] of [
    [NEW.id, "ALREADY_ON_NEW", `REHEARSAL_ALIAS_ALREADY_ON_NEW ${NEW.id}`, "NEW_DEPLOYMENT"],
    [OTHER.id, "OTHER_DEPLOYMENT", `REHEARSAL_ALIAS_ON_OTHER_DEPLOYMENT ${OTHER.id}`, "OTHER_DEPLOYMENT"],
    // A person rolled staging back by hand while the run was going: not the drill's to undo.
    [OLD.id, "PREVIOUS_NOT_BY_DRILL", `REHEARSAL_ALIAS_ON_PREVIOUS_NOT_BY_DRILL ${OLD.id}`, "PREVIOUS_DEPLOYMENT"],
  ]) {
    const { state, deps } = fakeAliasWorld({ aliasStart });
    const restored = await runAliasRestore(aliasEnvironment(), deps);
    assert.equal(restored.code, 0);
    assert.equal(restored.receipt.result, result);
    assert.equal(restored.receipt.drillMarker, false);
    assert.equal(restored.receipt.finalAlias, finalAlias);
    assert.ok(restored.lines.includes(line), restored.lines.join(" | "));
    assert.ok(!restored.lines.includes("REHEARSAL_ALIAS_RECHECKED"), "no pause without a marker");
    assert.deepEqual(state.assigned, []);
    assert.equal(state.alias, aliasStart);
  }
  // A marker for some other rollback target does not count.
  const { state, deps } = fakeAliasWorld({ aliasStart: OLD.id });
  const env = aliasEnvironment();
  fs.writeFileSync(rollbackMarkerPath(env), `${OTHER.id}\n`);
  const restored = await runAliasRestore(env, deps);
  assert.equal(restored.receipt.result, "PREVIOUS_NOT_BY_DRILL");
  assert.deepEqual(state.assigned, []);
});

test("alias-restore looks again after a pause when the marker is there but the alias reads as new", async () => {
  // The killed drill's move-back request lands right after the first read.
  const late = fakeAliasWorld({ flipAfterAliasReads: { reads: 1, to: OLD.id } });
  const sleeps = [];
  const restored = await runAliasRestore(markedEnvironment(), { ...late.deps, sleep: async (ms) => { sleeps.push(ms); } });
  assert.deepEqual(sleeps.slice(0, 1), [15_000]);
  assert.ok(restored.lines.includes("REHEARSAL_ALIAS_RECHECKED"));
  assert.equal(restored.receipt.result, "RESTORED_TO_NEW", restored.lines.join(" | "));
  assert.equal(late.state.alias, NEW.id);

  // Still on the new deployment after the pause: nothing to do, marker cleared.
  const steady = fakeAliasWorld();
  const env = markedEnvironment();
  const unchanged = await runAliasRestore(env, steady.deps);
  assert.equal(unchanged.receipt.result, "ALREADY_ON_NEW");
  assert.ok(unchanged.lines.includes("REHEARSAL_ALIAS_RECHECKED"));
  assert.deepEqual(steady.state.assigned, []);
  assert.equal(fs.existsSync(rollbackMarkerPath(env)), false);
});

test("alias-restore does nothing without the deploy outputs and fails loudly when the move back fails", async () => {
  const idle = fakeAliasWorld({ aliasStart: OLD.id });
  const skipped = await runAliasRestore(aliasEnvironment({ NEW_DEPLOYMENT_ID: "", PREVIOUS_DEPLOYMENT_ID: "" }), idle.deps);
  assert.equal(skipped.code, 0);
  assert.equal(skipped.receipt.result, "NOT_NEEDED");
  assert.equal(idle.state.fetches, 0);

  const refused = fakeAliasWorld({ aliasStart: OLD.id, rejectAssign: new Set([NEW.id]) });
  const failed = await runAliasRestore(markedEnvironment(), refused.deps);
  assert.equal(failed.code, 1);
  assert.equal(failed.receipt.result, "FAILED");
  assert.equal(failed.receipt.finalAlias, "UNKNOWN");
  assert.ok(failed.lines.some((line) => line.startsWith("REHEARSAL_ALIAS_RESTORE_FAILED REHEARSAL_ALIAS_MOVE_FAILED")));

  // The new deployment must still be the run's staging Preview before the alias moves to it.
  const wrongHost = fakeAliasWorld({ aliasStart: OLD.id });
  const refusedHost = await runAliasRestore(markedEnvironment({ NEW_DEPLOYMENT_HOST: OTHER.host }), wrongHost.deps);
  assert.equal(refusedHost.code, 1);
  assert.deepEqual(wrongHost.state.assigned, []);
});

test("alias-drill fails closed without moving the alias when the deploy did not alias or the target is not staging", async () => {
  const cases = [
    [aliasEnvironment({ PREVIOUS_DEPLOYMENT_ID: "" }), {}, "REHEARSAL_DEPLOY_NOT_ALIASED"],
    [aliasEnvironment({ PREVIOUS_DEPLOYMENT_ID: NEW.id }), {}, "REHEARSAL_NO_PREVIOUS_DEPLOYMENT"],
    [aliasEnvironment(), { previousOverrides: { target: "production" } }, "REHEARSAL_DEPLOYMENT_NOT_STAGING STAGING_DEPLOY_GUARD_PRODUCTION_TARGET"],
    [aliasEnvironment(), { previousOverrides: { readyState: "ERROR" } }, "REHEARSAL_DEPLOYMENT_NOT_READY"],
    [aliasEnvironment(), { aliasStart: OLD.id }, "REHEARSAL_ALIAS_NOT_ON_NEW_DEPLOYMENT"],
  ];
  for (const [env, world, code] of cases) {
    const { state, deps } = fakeAliasWorld(world);
    const result = await runAliasDrill(env, deps);
    assert.equal(result.code, 1);
    assert.ok(result.lines.includes(code), `${code}: ${result.lines.join(" | ")}`);
    assert.deepEqual(state.assigned, []);
    assert.equal(result.receipt.finalAlias, "UNCHANGED");
  }
});

test("alias-drill moves the alias forward again when the rolled-back deployment fails its smoke", async () => {
  const { state, deps } = fakeAliasWorld({ unhealthy: new Set([OLD.id]) });
  const result = await runAliasDrill(aliasEnvironment(), deps);
  assert.equal(result.code, 1);
  assert.ok(result.lines.some((line) => line.startsWith("REHEARSAL_ALIAS_ATTESTATION_FAILED")));
  assert.ok(result.lines.includes("REHEARSAL_ALIAS_RESTORED_TO_NEW"));
  assert.deepEqual(state.assigned, [OLD.id, NEW.id]);
  assert.equal(state.alias, NEW.id);
  assert.equal(result.receipt.finalAlias, "NEW_DEPLOYMENT");
});

/* ---------------------------------------------------------------- */
/* Older-commit rollback target (workflow input rollback_target_sha) */
/* ---------------------------------------------------------------- */

const MIGRATIONS_BETWEEN = "20261211103000_policy_consent_copy_email 20261212100000_user_email_change_request_verified_by_required";
const olderEnvironment = (overrides = {}) => aliasEnvironment({
  ROLLBACK_TARGET_SHA: ROLLBACK.sha, ROLLBACK_DEPLOYMENT_ID: ROLLBACK.id, ROLLBACK_DEPLOYMENT_HOST: ROLLBACK.host, ROLLBACK_MIGRATIONS: MIGRATIONS_BETWEEN, ...overrides,
});

test("the rollback target is the previous deployment by default and the older commit's build when one was asked for", () => {
  assert.deepEqual(rollbackPlan(aliasEnvironment()), { mode: "PREVIOUS_DEPLOYMENT", targetSha: null, deploymentId: OLD.id, host: null });
  assert.deepEqual(rollbackPlan(olderEnvironment()), { mode: "OLDER_COMMIT", targetSha: ROLLBACK.sha, deploymentId: ROLLBACK.id, host: ROLLBACK.host });
  assert.deepEqual(parseMigrationList(MIGRATIONS_BETWEEN), MIGRATIONS_BETWEEN.split(" "));
  assert.deepEqual(parseMigrationList(""), []);
  for (const bad of ["../x", "20261211103000_a 20261211103000_a", "20261211103000_a\n20261212000000_b", "drop table"]) {
    assert.throws(() => parseMigrationList(bad), /REHEARSAL_ROLLBACK_MIGRATIONS_INVALID/u, bad);
  }
});

test("alias-drill rolls back to the older commit's deployment, smokes old code on the new schema and ends on the new deployment", async () => {
  const { state, deps } = fakeAliasWorld();
  const env = olderEnvironment();
  const result = await runAliasDrill(env, deps);
  assert.equal(result.code, 0, result.lines.join("\n"));
  assert.deepEqual(state.assigned, [ROLLBACK.id, NEW.id], "the previous deployment is never used in this mode");
  assert.equal(state.alias, NEW.id);
  assert.equal(fs.existsSync(rollbackMarkerPath(env)), false);
  assert.equal(result.receipt.rollbackMode, "OLDER_COMMIT");
  assert.deepEqual(result.receipt.rollbackTarget, { deploymentId: ROLLBACK.id, host: ROLLBACK.host, sha: ROLLBACK.sha });
  assert.deepEqual(result.receipt.previous, { deploymentId: OLD.id });
  assert.equal(result.receipt.previousSameCommit, false);
  assert.deepEqual(result.receipt.migrationsBetween, MIGRATIONS_BETWEEN.split(" "));
  for (const line of ["REHEARSAL_ROLLBACK_MODE OLDER_COMMIT", `REHEARSAL_ALIAS_ROLLBACK_TARGET ${ROLLBACK.id} ${ROLLBACK.sha}`, "REHEARSAL_ROLLBACK_MIGRATIONS_BETWEEN 2", "REHEARSAL_ROLLBACK_PASS", "REHEARSAL_ALIAS_DRILL_PASS"]) {
    assert.ok(result.lines.includes(line), line);
  }
  const summary = aliasSummary(result.receipt);
  assert.match(summary, /指定的較舊 master commit/u);
  assert.match(summary, /兩個 commit 之間的 migration：2 條/u);
  assert.match(summary, /20261212100000_user_email_change_request_verified_by_required/u);
});

test("alias-drill in older-commit mode refuses before moving anything when the target build is missing or does not match", async () => {
  const cases = [
    [olderEnvironment({ ROLLBACK_DEPLOYMENT_ID: "" }), {}, "REHEARSAL_ROLLBACK_TARGET_NOT_BUILT"],
    [olderEnvironment({ ROLLBACK_DEPLOYMENT_HOST: "celebrate-deal-rollback.vercel.app" }), {}, "REHEARSAL_ROLLBACK_TARGET_NOT_BUILT"],
    [olderEnvironment({ ROLLBACK_DEPLOYMENT_ID: NEW.id }), {}, "REHEARSAL_ROLLBACK_TARGET_NOT_BUILT"],
    [olderEnvironment({ ROLLBACK_TARGET_SHA: "master" }), {}, "REHEARSAL_ROLLBACK_TARGET_INVALID"],
    [olderEnvironment({ ROLLBACK_TARGET_SHA: NEW.sha }), {}, "REHEARSAL_ROLLBACK_TARGET_INVALID"],
    [olderEnvironment({ ROLLBACK_MIGRATIONS: "x;y" }), {}, "REHEARSAL_ROLLBACK_MIGRATIONS_INVALID"],
    // The deployment id handed over must really be a build of the target commit, from its staging-deploy branch.
    [olderEnvironment({ ROLLBACK_TARGET_SHA: OTHER.sha }), {}, "REHEARSAL_DEPLOYMENT_NOT_STAGING STAGING_DEPLOY_SOURCE_MISMATCH"],
    [olderEnvironment({ ROLLBACK_DEPLOYMENT_HOST: OTHER.host }), {}, "REHEARSAL_DEPLOYMENT_NOT_STAGING"],
    [olderEnvironment(), { previousOverrides: { target: "production" } }, "REHEARSAL_DEPLOYMENT_NOT_STAGING STAGING_DEPLOY_GUARD_PRODUCTION_TARGET"],
    [olderEnvironment(), { notOnMaster: new Set([ROLLBACK.sha]) }, "REHEARSAL_ROLLBACK_TARGET_NOT_ON_PROTECTED_MASTER SOURCE_NOT_ON_PROTECTED_MASTER"],
  ];
  for (const [env, world, code] of cases) {
    const { state, deps } = fakeAliasWorld(world);
    const result = await runAliasDrill(env, deps);
    assert.equal(result.code, 1, code);
    assert.ok(result.lines.includes(code), `${code}: ${result.lines.join(" | ")}`);
    assert.deepEqual(state.assigned, [], code);
    assert.equal(fs.existsSync(rollbackMarkerPath(env)), false, code);
    assert.equal(result.receipt.finalAlias, "UNCHANGED");
  }
});

test("alias-drill moves the alias forward again when old code fails its smoke on the new schema", async () => {
  const { state, deps } = fakeAliasWorld({ unhealthy: new Set([ROLLBACK.id]) });
  const result = await runAliasDrill(olderEnvironment(), deps);
  assert.equal(result.code, 1);
  assert.ok(result.lines.some((line) => line.startsWith("REHEARSAL_ALIAS_ATTESTATION_FAILED")));
  assert.ok(result.lines.includes("REHEARSAL_ALIAS_RESTORED_TO_NEW"));
  assert.deepEqual(state.assigned, [ROLLBACK.id, NEW.id]);
  assert.equal(state.alias, NEW.id);
  assert.equal(result.receipt.finalAlias, "NEW_DEPLOYMENT");
});

test("alias-restore covers the older-commit path: it moves only from the older build, only with the drill's marker", async () => {
  // A drill cancelled after it moved the alias to the older build.
  const stuck = fakeAliasWorld({ aliasStart: ROLLBACK.id });
  const env = olderEnvironment();
  fs.writeFileSync(rollbackMarkerPath(env), `${ROLLBACK.id}\n`);
  const restored = await runAliasRestore(env, stuck.deps);
  assert.equal(restored.receipt.result, "RESTORED_TO_NEW", restored.lines.join(" | "));
  assert.equal(restored.receipt.rollbackMode, "OLDER_COMMIT");
  assert.deepEqual(stuck.state.assigned, [NEW.id]);
  assert.equal(stuck.state.alias, NEW.id);
  assert.equal(fs.existsSync(rollbackMarkerPath(env)), false);

  // The drill failing half-way and the always() step picking it up, end to end.
  const failing = fakeAliasWorld({ rejectAssign: new Set([NEW.id]) });
  const halfway = olderEnvironment();
  const drilled = await runAliasDrill(halfway, failing.deps);
  assert.equal(drilled.receipt.finalAlias, "UNKNOWN");
  assert.equal(failing.state.alias, ROLLBACK.id);
  assert.equal(fs.readFileSync(rollbackMarkerPath(halfway), "utf8").trim(), ROLLBACK.id);
  const healthy = fakeAliasWorld({ aliasStart: ROLLBACK.id });
  assert.equal((await runAliasRestore(halfway, healthy.deps)).receipt.result, "RESTORED_TO_NEW");
  assert.equal(healthy.state.alias, NEW.id);

  for (const [aliasStart, marker, result] of [
    // The pre-run deployment is not this mode's rollback target: someone else put it there.
    [OLD.id, `${ROLLBACK.id}\n`, "OTHER_DEPLOYMENT"],
    // On the older build without the marker (a person rolled back by hand): keep it.
    [ROLLBACK.id, null, "PREVIOUS_NOT_BY_DRILL"],
    // A marker naming the previous deployment does not count in this mode.
    [ROLLBACK.id, `${OLD.id}\n`, "PREVIOUS_NOT_BY_DRILL"],
  ]) {
    const world = fakeAliasWorld({ aliasStart });
    const other = olderEnvironment();
    if (marker) fs.writeFileSync(rollbackMarkerPath(other), marker);
    const kept = await runAliasRestore(other, world.deps);
    assert.equal(kept.receipt.result, result, `${aliasStart} ${marker}`);
    assert.deepEqual(world.state.assigned, []);
  }

  // The older commit was never built: the drill cannot have moved anything.
  const idle = fakeAliasWorld({ aliasStart: OLD.id });
  const skipped = await runAliasRestore(olderEnvironment({ ROLLBACK_DEPLOYMENT_ID: "" }), idle.deps);
  assert.equal(skipped.receipt.result, "NOT_NEEDED");
  assert.equal(idle.state.fetches, 0);
});

test("rollback-check is a no-op without a target and otherwise reports the check's result", () => {
  const untouched = { git: () => { throw new Error("git must not run"); } };
  const none = runRollbackCheck({ SOURCE_SHA: NEW.sha, ROLLBACK_TARGET_SHA: "" }, untouched);
  assert.equal(none.code, 0);
  assert.equal(none.receipt.result, "NOT_REQUESTED");
  assert.deepEqual(none.outputs, { target_sha: "", migrations: "", migration_count: "0" });
  assert.match(rollbackCheckSummary(none.receipt), /沒有填 `rollback_target_sha`/u);

  const refused = runRollbackCheck({ SOURCE_SHA: NEW.sha, ROLLBACK_TARGET_SHA: "refs/pull/1/head" }, untouched);
  assert.equal(refused.code, 1);
  assert.equal(refused.receipt.failure, "REHEARSAL_ROLLBACK_TARGET_INVALID not-40-hex");
  assert.match(rollbackCheckSummary(refused.receipt), /FAILED[\s\S]*檢查沒有完成/u);

  // The git check itself (with a fake git answering like a repository) feeds the receipt and the outputs.
  const listed = rollbackCheckSummary({
    result: "FAILED", failure: "REHEARSAL_ROLLBACK_SCHEMA_INCOMPATIBLE", sourceSha: NEW.sha, targetSha: ROLLBACK.sha,
    migrations: [
      { name: "20261211103000_policy_consent_copy_email", status: "NOT_FLAGGED", findings: [], reason: null, requiresTargetMigration: null },
      { name: "20261212100000_user_email_change_request_verified_by_required", status: "BLOCKED_REQUIRES", findings: [], reason: "needs A9-02", requiresTargetMigration: "20261210101000_user_email_change_request_verified_by" },
      { name: "20261213000000_drop_legacy", status: "BLOCKED_UNREVIEWED", findings: ["DROP_COLUMN"], reason: null, requiresTargetMigration: null },
    ],
  });
  assert.match(listed, /兩者之間新增的 migration：3 條/u);
  // Not "no destructive statement": the detection is best effort (review MAJOR-1 (d)).
  assert.match(listed, /`20261211103000_policy_consent_copy_email`：未登記，自動偵測沒有命中/u);
  assert.doesNotMatch(listed, /沒有破壞性語句/u);
  assert.match(listed, /回滾目標太舊，缺少它需要的 migration；需要回滾目標已有 `20261210101000_user_email_change_request_verified_by`；登記說明：needs A9-02/u);
  assert.match(listed, /尚未審查登記；語句：DROP_COLUMN/u);
  assert.deepEqual(refused.outputs, { target_sha: "", migrations: "", migration_count: "0" });
});

test("rollback-build validates its input before any network call", async () => {
  let fetches = 0;
  const deps = { fetchImpl: async () => { fetches += 1; throw new Error("no network in this test"); }, sleep: async () => {}, now: () => 0 };
  const base = { SOURCE_SHA: NEW.sha, ROLLBACK_TARGET_SHA: ROLLBACK.sha, VERCEL_STAGING_DEPLOY_TOKEN: "synthetic-vercel-token", GITHUB_TOKEN: "synthetic-github-token" };
  for (const [env, code] of [
    [{ ...base, ROLLBACK_TARGET_SHA: "" }, "REHEARSAL_ROLLBACK_TARGET_INVALID"],
    [{ ...base, ROLLBACK_TARGET_SHA: "master" }, "REHEARSAL_ROLLBACK_TARGET_INVALID"],
    [{ ...base, ROLLBACK_TARGET_SHA: NEW.sha }, "REHEARSAL_ROLLBACK_TARGET_INVALID"],
    [{ ...base, SOURCE_SHA: "" }, "REHEARSAL_SOURCE_SHA_INVALID"],
    [{ ...base, VERCEL_STAGING_DEPLOY_TOKEN: "" }, "BLOCKED_DEPLOY_TOKEN_MISSING"],
    [{ ...base, GITHUB_TOKEN: "" }, "REHEARSAL_GITHUB_TOKEN_MISSING"],
  ]) {
    const result = await runRollbackBuild(env, deps);
    assert.equal(result.code, 1, code);
    assert.deepEqual(result.lines, [`REHEARSAL_ROLLBACK_BUILD_FAILED ${code}`]);
    assert.deepEqual(result.outputs, { rollback_deployment_id: "", rollback_deployment_host: "" });
  }
  assert.equal(fetches, 0);
  // With valid input the first call is the staging-deploy ref read; a failure there is a fixed code, no token in it.
  const failed = await runRollbackBuild(base, deps);
  assert.equal(failed.code, 1);
  assert.match(failed.lines[0], /^REHEARSAL_ROLLBACK_BUILD_FAILED /u);
  assert.ok(!JSON.stringify(failed).includes("synthetic-"));
});
