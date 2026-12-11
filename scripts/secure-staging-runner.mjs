import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseProductionRecipient, retainEncryptedBackup, validateStagingRecipient } from "./staging-retained-backup.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TASK = "wp2-readonly-restore";
const GITHUB_API_ORIGIN = "https://api.github.com";
const GITHUB_REPOSITORY = "Forty-s-AI-Company/CelebrateDeal";
const GITHUB_ENVIRONMENT = "Preview – celebrate-deal-staging";
// GitHub caps per_page at 100; with the page limit below this covers 1000 records per sha.
const GITHUB_DEPLOYMENT_PAGE_SIZE = 100;
// Newest first. Enough to see past GitHub's leading `inactive` marker(s) to the status Vercel posted.
const GITHUB_STATUS_PAGE_SIZE = 10;
// Total GitHub reads: deployment list pages plus statuses reads of Vercel-created candidates.
const GITHUB_READ_BUDGET = 20;
// Hard stop on list pages, independent of the read budget, so pagination can never run unbounded.
const GITHUB_DEPLOYMENT_PAGE_LIMIT = 10;
// Actions jobs bound to the staging environment used to record a GitHub deployment for the same
// sha (creator is a user or github-actions[bot], status URL points at the Actions run); they now set
// `deployment: false`, but older records remain and a regression would bring them back.
// Only the record created by Vercel's GitHub integration binds the Preview host to the sha.
const VERCEL_DEPLOYMENT_CREATOR = "vercel[bot]";
const GITHUB_DEPLOYMENT_PAGINATION_ERROR = "GITHUB_DEPLOYMENT_PAGINATION_INVALID";
const POSTGRES_IMAGE = "postgres:17-alpine";
// Pin the backup gate to the exact RC source whose migration blobs are audited.
export const BACKUP_SOURCE_SHA = "9193326824b8b6bf774bdfa28e4783a1a1b8f304";
const SAFE_SHA = /^[a-f0-9]{40}$/u;
const SAFE_HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const SAFE_MIGRATION = /^\d{12,14}_[a-z0-9_]+$/u;
const SAFE_TABLE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const RECEIPT_NAME = "wp2-readonly-restore-receipt.json";
const PRODUCTION_RECIPIENT = parseProductionRecipient(fs.readFileSync(path.join(ROOT, "ops", "backup", "keys", "production-backup.agepub"), "utf8"));

export const REQUIRED_SECRET_KEYS = Object.freeze(["STAGING_DATABASE_URL", "GITHUB_TOKEN"]);
export const REQUIRED_CONFIG_KEYS = Object.freeze(["NEXT_PUBLIC_SUPABASE_URL", "CELEBRATEDEAL_SOURCE_SHA", "CELEBRATEDEAL_DEPLOYMENT_HOST", "RUNNER_TEMP", "STAGING_BACKUP_AGE_RECIPIENT"]);
const RECEIPT_KEYS = Object.freeze(["schemaVersion", "task", "sourceCommit", "result", "executedAtUtc", "lineage", "database", "migration", "backup", "restore", "retention", "network", "safety", "sideEffects", "failureCategory"]);
// Retained receipts produced before the alias change carry the old lineage shape (Preview
// health probe, no aliasAttestation key). They remain valid for backup recovery.
const RETAINED_LINEAGE_KEYS = Object.freeze(["deploymentReads", "deploymentMatched", "sourceMatched", "preview", "ready", "healthStatus", "noRedirect", "deploymentDigest"]);
const RECEIPT_NESTED_KEYS = Object.freeze({
  lineage: ["deploymentReads", "deploymentMatched", "sourceMatched", "preview", "ready", "healthStatus", "noRedirect", "deploymentDigest", "aliasAttestation"],
  database: ["connectionAttempts", "firstTransactionReadOnly", "identityMatched", "readQueries", "disconnected"],
  migration: ["expectedCount", "appliedCount", "unresolvedFailedCount", "rollbackEntryCount", "completedCounterpartCount", "exactChecksumCount", "formatVarianceCount", "unknownMismatchCount", "status"],
  backup: ["attempts", "result", "byteBucket", "digest"],
  restore: ["attempts", "result", "migrationCount", "schemaMatched", "extensionsMatched", "aggregateMatched", "isolated"],
  retention: ["status", "archiveDigest", "recipientDigest", "recoverability", "migrationAuthorization"],
  network: ["policy", "githubDeployments", "stagingPreview", "supabaseStaging", "arbitraryOutbound"],
  safety: ["sanitized", "envFilesRead", "envEnumerated", "secretValuesPrinted", "secretValuesPersisted", "rawOutputPersisted", "rawDumpPersisted", "rawDatabaseRowsPersisted", "customerDataPersisted"],
  sideEffects: ["databaseWrites", "migrationWrites", "backupWrites", "isolatedRestoreWrites", "deployments", "aliasMutations", "productionOperations"],
});

function exactKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join("\0") === [...keys].sort().join("\0");
}

function hasValue(source, key) {
  return typeof source[key] === "string" && source[key].length > 0;
}

function hashBuffer(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function digest(label, value) {
  return `sha256:${crypto.createHash("sha256").update(`secure-staging/v2/${label}/${String(value)}`, "utf8").digest("hex")}`;
}

function baseEnvironment(source = process.env) {
  return Object.fromEntries(["PATH", "HOME", "USERPROFILE", "TMP", "TEMP", "RUNNER_TEMP", "SystemRoot", "ComSpec", "PATHEXT"].filter((key) => hasValue(source, key)).map((key) => [key, source[key]]));
}

function run(command, args, { env = baseEnvironment(), encoding = "utf8", input, cwd = ROOT, maxBuffer = 4 * 1024 * 1024 } = {}) {
  const child = spawnSync(command, args, { cwd, env, encoding, input, shell: false, windowsHide: true, timeout: 120_000, maxBuffer });
  return { code: child.status ?? 1, stdout: child.stdout ?? (encoding ? "" : Buffer.alloc(0)), stderr: child.stderr ?? (encoding ? "" : Buffer.alloc(0)) };
}

export function validateInvocation(task, source = process.env) {
  if (task !== TASK) return { ok: false, reason: "TASK_NOT_ALLOWLISTED" };
  if (![...REQUIRED_SECRET_KEYS, ...REQUIRED_CONFIG_KEYS].every((key) => hasValue(source, key))) return { ok: false, reason: "REQUIRED_BINDING_MISSING" };
  if (source.CELEBRATEDEAL_SOURCE_SHA !== BACKUP_SOURCE_SHA) return { ok: false, reason: "SOURCE_SHA_INVALID" };
  const recipientFailure = validateStagingRecipient(source.STAGING_BACKUP_AGE_RECIPIENT, PRODUCTION_RECIPIENT);
  if (recipientFailure) return { ok: false, reason: recipientFailure };
  if (!SAFE_HOST.test(source.CELEBRATEDEAL_DEPLOYMENT_HOST) || !source.CELEBRATEDEAL_DEPLOYMENT_HOST.endsWith(".vercel.app")) return { ok: false, reason: "DEPLOYMENT_HOST_INVALID" };
  try {
    const database = new URL(source.STAGING_DATABASE_URL);
    const supabase = new URL(source.NEXT_PUBLIC_SUPABASE_URL);
    const projectRef = supabase.hostname.match(/^([a-z0-9-]+)\.supabase\.co$/u)?.[1];
    const direct = projectRef && database.hostname === `db.${projectRef}.supabase.co` && database.username === "postgres";
    const pooler = projectRef && database.hostname.endsWith(".pooler.supabase.com") && database.username.endsWith(`.${projectRef}`);
    const port = database.port || "5432";
    if (!/^postgres(?:ql)?:$/u.test(database.protocol) || supabase.protocol !== "https:" || database.pathname !== "/postgres" || !/^\d{2,5}$/u.test(port) || (!direct && !pooler)) return { ok: false, reason: "STAGING_DATABASE_IDENTITY_INVALID" };
  } catch {
    return { ok: false, reason: "STAGING_BINDING_PARSE_FAILED" };
  }
  return { ok: true, reason: null };
}

export function createInitialReceipt(sourceCommit = "unknown") {
  return {
    schemaVersion: "celebratedeal-secure-staging-wp2/v2",
    task: TASK,
    sourceCommit: SAFE_SHA.test(sourceCommit) ? sourceCommit : "unknown",
    result: "BLOCKED",
    executedAtUtc: new Date().toISOString(),
    // WP2 sends no application request, so neither the firewalled Preview host nor the alias is probed.
    lineage: { deploymentReads: 0, deploymentMatched: false, sourceMatched: false, preview: false, ready: false, healthStatus: null, noRedirect: false, deploymentDigest: null, aliasAttestation: "not_applicable" },
    database: { connectionAttempts: 0, firstTransactionReadOnly: false, identityMatched: false, readQueries: 0, disconnected: false },
    migration: { expectedCount: 0, appliedCount: 0, unresolvedFailedCount: 0, rollbackEntryCount: 0, completedCounterpartCount: 0, exactChecksumCount: 0, formatVarianceCount: 0, unknownMismatchCount: 0, status: "NOT_RUN" },
    backup: { attempts: 0, result: "NOT_RUN", byteBucket: "not_run", digest: null },
    restore: { attempts: 0, result: "NOT_RUN", migrationCount: 0, schemaMatched: false, extensionsMatched: false, aggregateMatched: false, isolated: true },
    retention: { status: "NOT_RUN", archiveDigest: null, recipientDigest: null, recoverability: "NOT_PROVEN", migrationAuthorization: "BLOCKED" },
    // WP2 reaches no application host (Preview or alias); only GitHub and the staging database.
    network: { policy: "fixed-host-egress", githubDeployments: true, stagingPreview: false, supabaseStaging: true, arbitraryOutbound: false },
    safety: { sanitized: true, envFilesRead: false, envEnumerated: false, secretValuesPrinted: false, secretValuesPersisted: false, rawOutputPersisted: false, rawDumpPersisted: false, rawDatabaseRowsPersisted: false, customerDataPersisted: false },
    sideEffects: { databaseWrites: 0, migrationWrites: 0, backupWrites: 0, isolatedRestoreWrites: 0, deployments: 0, aliasMutations: 0, productionOperations: 0 },
    failureCategory: null,
  };
}

export function validateReceipt(receipt, { pinnedMigrationTreeSha = null } = {}) {
  const errors = [];
  if (!exactKeys(receipt, RECEIPT_KEYS)) errors.push("SCHEMA_KEYS");
  const retainedLineage = exactKeys(receipt?.lineage, RETAINED_LINEAGE_KEYS);
  for (const [key, keys] of Object.entries(RECEIPT_NESTED_KEYS)) {
    if (key === "lineage" && retainedLineage) continue;
    if (!exactKeys(receipt?.[key], keys)) errors.push(`SCHEMA_${key.toUpperCase()}`);
  }
  if (!retainedLineage && receipt?.lineage?.aliasAttestation !== "not_applicable") errors.push("LINEAGE_ALIAS_ATTESTATION");
  if (receipt?.schemaVersion !== "celebratedeal-secure-staging-wp2/v2" || receipt?.task !== TASK) errors.push("SCHEMA");
  if (!SAFE_SHA.test(receipt?.sourceCommit ?? "")) errors.push("SOURCE");
  if (!["PASS", "FAILED", "BLOCKED"].includes(receipt?.result)) errors.push("RESULT");
  if (Number.isNaN(Date.parse(receipt?.executedAtUtc ?? ""))) errors.push("EXECUTED_AT");
  if (receipt?.failureCategory !== null && !/^[A-Z0-9_]+$/u.test(receipt?.failureCategory ?? "")) errors.push("FAILURE_CATEGORY");
  if (receipt?.safety?.sanitized !== true || Object.entries(receipt?.safety ?? {}).some(([key, value]) => key !== "sanitized" && value !== false)) errors.push("SENSITIVE_PERSISTENCE");
  const effects = receipt?.sideEffects ?? {};
  if (effects.databaseWrites !== 0 || effects.migrationWrites !== 0 || effects.deployments !== 0 || effects.aliasMutations !== 0 || effects.productionOperations !== 0) errors.push("FORBIDDEN_SIDE_EFFECTS");
  if (!Number.isInteger(effects.backupWrites) || effects.backupWrites < 0 || effects.backupWrites > 1 || !Number.isInteger(effects.isolatedRestoreWrites) || effects.isolatedRestoreWrites < 0 || effects.isolatedRestoreWrites > 1) errors.push("SIDE_EFFECT_BUDGET");
  if (receipt?.network?.arbitraryOutbound !== false || receipt?.network?.policy !== "fixed-host-egress") errors.push("NETWORK_POLICY");
  if (receipt?.retention?.recoverability !== "NOT_PROVEN" || receipt?.retention?.migrationAuthorization !== "BLOCKED") errors.push("RECOVERY_NOT_PROVEN");
  const serialized = JSON.stringify(receipt);
  if (/(?:postgres(?:ql)?:\/\/|https?:\/\/|Bearer\s+|BEGIN\s+(?:RSA|OPENSSH|EC)\s+PRIVATE\s+KEY|set-cookie|ocbugvgojrunvenozsbx)/iu.test(serialized)) errors.push("FORBIDDEN_TEXT");
  if (receipt?.result === "PASS") {
    const migration = receipt.migration ?? {};
    // The validator independently loads the exact source manifest. A missing
    // commit or an untrusted migration tree must fail the receipt closed.
    let manifestCount = 0;
    try { manifestCount = sourceInventory(BACKUP_SOURCE_SHA, spawnSync, pinnedMigrationTreeSha).size; } catch { errors.push("SOURCE_MANIFEST_UNVERIFIED"); }
    // Retained receipts proved Preview health; current receipts prove lineage only and must not claim a probe.
    const lineageProbe = retainedLineage
      ? receipt.lineage?.healthStatus === 200 && receipt.lineage?.noRedirect === true
      : receipt.lineage?.aliasAttestation === "not_applicable" && receipt.lineage?.healthStatus === null && receipt.lineage?.noRedirect === false;
    const complete = receipt.lineage?.deploymentMatched === true && receipt.lineage?.sourceMatched === true && receipt.lineage?.preview === true && receipt.lineage?.ready === true && lineageProbe
      && receipt.database?.firstTransactionReadOnly === true && receipt.database?.identityMatched === true && receipt.database?.disconnected === true
      && receipt.sourceCommit === BACKUP_SOURCE_SHA && manifestCount > 0 && migration.expectedCount === manifestCount
      && migration.appliedCount > 0 && migration.appliedCount <= migration.expectedCount
      && migration.unresolvedFailedCount === 0 && migration.completedCounterpartCount === migration.rollbackEntryCount
      && migration.unknownMismatchCount === 0 && migration.exactChecksumCount + migration.formatVarianceCount === migration.appliedCount
      && migration.status === (migration.appliedCount < migration.expectedCount ? "BACKUP_READY_MIGRATIONS_PENDING" : (migration.formatVarianceCount === 0 ? "UP_TO_DATE" : "UP_TO_DATE_FORMAT_VARIANCE"))
      && receipt.backup?.attempts === 1 && receipt.backup?.result === "PASS" && /^sha256:[a-f0-9]{64}$/u.test(receipt.backup?.digest ?? "")
      && receipt.restore?.attempts === 1 && receipt.restore?.result === "PASS" && receipt.restore?.migrationCount === migration.appliedCount && receipt.restore?.schemaMatched === true && receipt.restore?.extensionsMatched === true && receipt.restore?.aggregateMatched === true && receipt.restore?.isolated === true
      && receipt.retention?.status === "ENCRYPTED" && /^sha256:[a-f0-9]{64}$/u.test(receipt.retention?.archiveDigest ?? "") && /^sha256:[a-f0-9]{64}$/u.test(receipt.retention?.recipientDigest ?? "")
      && effects.backupWrites === 1 && effects.isolatedRestoreWrites === 1;
    if (!complete) errors.push("PASS_GATE_INCOMPLETE");
  }
  return { ok: errors.length === 0, errors };
}

function normalizeDeploymentStatusHost(value) {
  if (typeof value !== "string" || value.length === 0) return "";
  try {
    const statusUrl = new URL(value);
    return statusUrl.protocol === "https:"
      && !statusUrl.port
      && !statusUrl.username
      && !statusUrl.password
      && statusUrl.pathname === "/"
      && statusUrl.search === ""
      && statusUrl.hash === ""
      ? statusUrl.hostname.toLowerCase()
      : "";
  } catch {
    return "";
  }
}

function deploymentStatusHost(status) {
  const statusHosts = [status?.environment_url, status?.target_url]
    .filter((value) => typeof value === "string" && value.length > 0)
    .map(normalizeDeploymentStatusHost);
  const uniqueStatusHosts = [...new Set(statusHosts)];
  return uniqueStatusHosts.length === 1 && uniqueStatusHosts[0] ? uniqueStatusHosts[0] : "";
}

function invalidDeploymentPagination() {
  throw new Error(GITHUB_DEPLOYMENT_PAGINATION_ERROR);
}

function linkedDeploymentPage(rawUrl) {
  if (rawUrl.trim() !== rawUrl) invalidDeploymentPagination();
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    invalidDeploymentPagination();
  }
  if (url.origin !== GITHUB_API_ORIGIN || url.pathname !== `/repos/${GITHUB_REPOSITORY}/deployments` || url.username || url.password || url.hash) invalidDeploymentPagination();
  const pageValues = url.searchParams.getAll("page");
  if (pageValues.length > 1 || (pageValues[0] !== undefined && !/^[1-9]\d*$/u.test(pageValues[0]))) invalidDeploymentPagination();
  const page = pageValues[0] === undefined ? 1 : Number(pageValues[0]);
  if (!Number.isSafeInteger(page) || page < 1) invalidDeploymentPagination();
  return page;
}

function paginationLinkEntries(linkHeader) {
  const entries = linkHeader.trim().split(/,\s*(?=<)/u).map((entry) => entry.trim());
  if (entries.some((entry) => entry.length === 0)) invalidDeploymentPagination();
  return entries;
}

function paginationRelations(entry) {
  const link = entry.match(/^<([^<>]+)>(.*)$/u);
  if (!link) invalidDeploymentPagination();
  const suffix = link[2].trim();
  if (!suffix.startsWith(";")) invalidDeploymentPagination();
  const parameters = suffix.slice(1).split(";").map((parameter) => parameter.trim());
  if (parameters.some((parameter) => parameter.length === 0)) invalidDeploymentPagination();
  const relationParameters = parameters.filter((parameter) => /^rel\s*=/iu.test(parameter));
  if (relationParameters.length !== 1) invalidDeploymentPagination();
  const relation = relationParameters[0].match(/^rel\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s,]+))$/iu);
  if (!relation) invalidDeploymentPagination();
  const relationValue = relation.slice(1).find((value) => typeof value === "string" && value.length > 0);
  const relationNames = relationValue?.split(/\s+/u).map((value) => value.toLowerCase()) ?? [];
  const allowedRelations = new Set(["first", "prev", "next", "last"]);
  if (relationNames.length === 0 || relationNames.some((name) => !allowedRelations.has(name))) invalidDeploymentPagination();
  for (const parameter of parameters) {
    if (parameter === relationParameters[0]) continue;
    if (!/^[A-Za-z][A-Za-z0-9!#$&^_.+-]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s,]+)$/u.test(parameter)) invalidDeploymentPagination();
  }
  return { page: linkedDeploymentPage(link[1]), relationNames };
}

function nextDeploymentPage(response, itemCount, currentPage) {
  const linkHeader = typeof response.headers?.get === "function" ? response.headers.get("link") : null;
  if (linkHeader === null || linkHeader === undefined || linkHeader.length === 0) return itemCount >= GITHUB_DEPLOYMENT_PAGE_SIZE ? currentPage + 1 : null;

  const relations = new Map();
  for (const entry of paginationLinkEntries(linkHeader)) {
    const parsed = paginationRelations(entry);
    for (const relationName of parsed.relationNames) {
      if (relations.has(relationName)) invalidDeploymentPagination();
      relations.set(relationName, parsed.page);
    }
  }
  if (relations.has("first") && relations.get("first") !== 1) invalidDeploymentPagination();
  if (relations.has("prev") && relations.get("prev") !== currentPage - 1) invalidDeploymentPagination();
  if (relations.has("next") && relations.get("next") !== currentPage + 1) invalidDeploymentPagination();
  if (relations.has("last") && relations.get("last") < currentPage) invalidDeploymentPagination();
  if (relations.has("next")) {
    if (relations.has("last") && relations.get("last") < relations.get("next")) invalidDeploymentPagination();
    return relations.get("next");
  }
  // GitHub omits next/last on the final page and sends only first/prev there; a terminal page
  // must therefore either name itself as last or carry the exact prev link checked above.
  if (relations.has("last")) {
    if (relations.get("last") !== currentPage) invalidDeploymentPagination();
  } else if (!relations.has("prev")) {
    invalidDeploymentPagination();
  }
  return null;
}

// One identity rule for the deployment record and for the status whose URL is trusted: anyone
// with `deployments: write` can add a status to Vercel's record, so a status creator is checked
// exactly like the deployment creator (observed 2026-11-26: Vercel's success, failure and inactive
// statuses all carry creator { login: "vercel[bot]", type: "Bot" }).
function isCreatedByVercelBot(item) {
  return item?.creator?.login === VERCEL_DEPLOYMENT_CREATOR && item?.creator?.type === "Bot";
}

const UNTRUSTED_STATUS_CREATOR_ERROR = "GITHUB_DEPLOYMENT_STATUS_CREATOR_UNTRUSTED";

/**
 * A deployment's effective status: the newest status created by vercel[bot] that is not `inactive`.
 *
 * A newer Vercel deploy does not mark an older Vercel record inactive (observed 2026-11-24/25:
 * records keep `success` across later Vercel deploys, as if Vercel posts with auto_inactive off). The
 * `inactive` marker comes from GitHub when any other deployment in the same environment reaches
 * `success`, which was every Actions job bound to the staging environment until those jobs set
 * `deployment: false`. `inactive` therefore says "something newer exists in this environment",
 * not "this build is gone"; Vercel deployments are immutable. Only leading `inactive` entries are
 * skipped: whatever Vercel posted before them must itself be `success` with the exact host.
 *
 * Statuses not created by vercel[bot] never decide readiness or the host; they are skipped. A
 * leading `inactive` marker counts whoever created it, because it only ever adds the stricter
 * newer-record check in verifyDeployment. A `success` by anyone else that names a different host
 * than Vercel's own effective success (any host at all while Vercel has none) is an attempt to
 * steer the run, so it is reported and the caller fails closed. GitHub lists statuses newest first
 * and only the first page is read: a Vercel success pushed off that page is not found (fails closed).
 */
function effectiveDeploymentStatus(statuses) {
  const list = Array.isArray(statuses) ? statuses : [];
  let effective = null;
  let inactiveMarked = false;
  for (const status of list) {
    if (status?.state === "inactive") {
      inactiveMarked = true;
      continue;
    }
    if (!isCreatedByVercelBot(status)) continue;
    effective = status;
    break;
  }
  const trustedHost = effective?.state === "success" ? deploymentStatusHost(effective) : "";
  const untrustedSuccessConflict = list.some((status) => !isCreatedByVercelBot(status)
    && status?.state === "success"
    && deploymentStatusHost(status) !== trustedHost);
  return { effective, inactiveMarked, untrustedSuccessConflict };
}

export async function verifyDeployment(source, fetchImpl = fetch) {
  const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${source.GITHUB_TOKEN}`, "X-GitHub-Api-Version": "2022-11-28" };
  let page = 1;
  let reads = 0;
  let listPages = 0;
  let environmentCandidateCount = 0;
  let candidateCount = 0;
  const seenCandidateIds = new Set();
  const matchedCandidates = [];
  // Effective-success host of every Vercel record for this sha ("" when it never reached success).
  const vercelCandidateHosts = new Map();

  while (true) {
    if (reads >= GITHUB_READ_BUDGET) throw new Error("GITHUB_DEPLOYMENT_READ_BUDGET_EXHAUSTED");
    if (listPages >= GITHUB_DEPLOYMENT_PAGE_LIMIT) throw new Error("GITHUB_DEPLOYMENT_PAGE_LIMIT_EXHAUSTED");
    const endpoint = new URL(`/repos/${GITHUB_REPOSITORY}/deployments`, GITHUB_API_ORIGIN);
    endpoint.searchParams.set("sha", source.CELEBRATEDEAL_SOURCE_SHA);
    // Vercel's records carry the full commit sha as ref; Actions jobs record ref "master". Filtering
    // on ref keeps those Actions records out of the listing; the creator filter below stays as backup.
    endpoint.searchParams.set("ref", source.CELEBRATEDEAL_SOURCE_SHA);
    endpoint.searchParams.set("environment", GITHUB_ENVIRONMENT);
    endpoint.searchParams.set("per_page", String(GITHUB_DEPLOYMENT_PAGE_SIZE));
    endpoint.searchParams.set("page", String(page));
    const response = await fetchImpl(endpoint, { headers, redirect: "manual", signal: AbortSignal.timeout(15_000) });
    reads += 1;
    listPages += 1;
    if (response.status !== 200 || response.headers.has("location")) throw new Error("GITHUB_DEPLOYMENT_READ_FAILED");
    const deployments = await response.json();
    const pageDeployments = Array.isArray(deployments) ? deployments : [];
    const environmentCandidates = pageDeployments.filter((item) => item?.sha === source.CELEBRATEDEAL_SOURCE_SHA && item?.environment === GITHUB_ENVIRONMENT && item?.production_environment === false && Number.isSafeInteger(item?.id));
    environmentCandidateCount += environmentCandidates.length;
    // Records created by Actions jobs are skipped without a statuses read, so they never spend the budget.
    // A record created while paging shifts older ones onto the next page, so the same deployment
    // can be listed twice. Each id is read and counted once; a repeat is not a second match.
    const candidates = environmentCandidates.filter((item) => isCreatedByVercelBot(item) && !seenCandidateIds.has(item.id));
    for (const candidate of candidates) seenCandidateIds.add(candidate.id);
    candidateCount += candidates.length;
    const nextPage = nextDeploymentPage(response, pageDeployments.length, page);

    for (const candidate of candidates) {
      if (reads >= GITHUB_READ_BUDGET) throw new Error("GITHUB_DEPLOYMENT_READ_BUDGET_EXHAUSTED");
      const statusEndpoint = new URL(`/repos/${GITHUB_REPOSITORY}/deployments/${candidate.id}/statuses`, GITHUB_API_ORIGIN);
      statusEndpoint.searchParams.set("per_page", String(GITHUB_STATUS_PAGE_SIZE));
      const statusResponse = await fetchImpl(statusEndpoint, { headers, redirect: "manual", signal: AbortSignal.timeout(15_000) });
      reads += 1;
      if (statusResponse.status !== 200 || statusResponse.headers.has("location")) throw new Error("GITHUB_DEPLOYMENT_STATUS_READ_FAILED");
      const statuses = await statusResponse.json();
      const { effective, inactiveMarked, untrustedSuccessConflict } = effectiveDeploymentStatus(statuses);
      if (untrustedSuccessConflict) throw new Error(UNTRUSTED_STATUS_CREATOR_ERROR);
      const host = effective?.state === "success" ? deploymentStatusHost(effective) : "";
      vercelCandidateHosts.set(candidate.id, host);
      const deploymentMatched = host === source.CELEBRATEDEAL_DEPLOYMENT_HOST;
      const sourceMatched = candidate.sha === source.CELEBRATEDEAL_SOURCE_SHA;
      const preview = candidate.production_environment === false;
      const ready = effective?.state === "success";
      if (deploymentMatched && sourceMatched && preview && ready && host.endsWith(".vercel.app") && SAFE_HOST.test(host)) {
        matchedCandidates.push({ id: candidate.id, host, inactiveMarked });
      }
    }

    if (nextPage === null) break;
    if (reads >= GITHUB_READ_BUDGET) throw new Error("GITHUB_DEPLOYMENT_READ_BUDGET_EXHAUSTED");
    page = nextPage;
  }

  if (candidateCount === 0 && environmentCandidateCount > 0) throw new Error("GITHUB_DEPLOYMENT_NO_VERCEL_CANDIDATE");
  if (candidateCount === 0) throw new Error("GITHUB_DEPLOYMENT_AMBIGUOUS");
  if (matchedCandidates.length > 1) throw new Error("GITHUB_DEPLOYMENT_AMBIGUOUS");
  if (matchedCandidates.length === 0) throw new Error("GITHUB_DEPLOYMENT_LINEAGE_MISMATCH");
  const [{ id: deploymentId, host, inactiveMarked }] = matchedCandidates;
  // A record that GitHub marked inactive is accepted only while no newer Vercel record for this
  // sha points anywhere else (a redeploy to another host, or one still building or failed).
  if (inactiveMarked) {
    for (const [id, otherHost] of vercelCandidateHosts) {
      if (id > deploymentId && otherHost !== host) throw new Error("GITHUB_DEPLOYMENT_LINEAGE_MISMATCH");
    }
  }
  return { host, deploymentMatched: true, sourceMatched: true, preview: true, ready: true, deploymentDigest: digest("deployment", deploymentId), reads };
}

// Vercel's firewall answers every direct probe of a *.vercel.app Preview host with
// 403 (X-Vercel-Mitigated: deny). The protected runners therefore operate only on the
// fixed staging alias, after that alias proves it is serving the lineage-verified deployment.
export const STAGING_ALIAS_HOST = "celebrate-deal-staging.carry-digital-nomad.in.net";
const ALIAS_ATTESTATION_PATH = "/api/health";
const ALIAS_ATTESTATION_MAX_BYTES = 4096;
const SAFE_VERCEL_DEPLOYMENT_ID = /^dpl_[A-Za-z0-9]{1,64}$/u;
export const PROTECTED_MASTER_FAILURES = Object.freeze([
  "SOURCE_NOT_ON_PROTECTED_MASTER",
  "PROTECTED_MASTER_CHECK_FAILED",
]);

/**
 * Alias self-attestation only stops an honest but unreviewed deployment; a deployment's own
 * code can forge its identity. Every path that accepts the attestation therefore first
 * requires the SHA to be protected master itself or one of its ancestors (GitHub compare
 * API, read-only token; no branch-name check, so merge-queue commits pass).
 */
export async function verifyShaOnProtectedMaster(sourceSha, token, fetchImpl = fetch) {
  if (!SAFE_SHA.test(typeof sourceSha === "string" ? sourceSha : "") || typeof token !== "string" || token.length === 0) {
    throw new Error("PROTECTED_MASTER_CHECK_FAILED");
  }
  let response;
  try {
    response = await fetchImpl(`${GITHUB_API_ORIGIN}/repos/${GITHUB_REPOSITORY}/compare/${sourceSha}...master`, {
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("PROTECTED_MASTER_CHECK_FAILED");
  }
  if (response?.status !== 200 || response.headers?.has?.("location")) throw new Error("PROTECTED_MASTER_CHECK_FAILED");
  let body;
  try { body = await response.json(); } catch { throw new Error("PROTECTED_MASTER_CHECK_FAILED"); }
  if (body?.merge_base_commit?.sha !== sourceSha || (body.status !== "identical" && body.status !== "ahead")) {
    throw new Error("SOURCE_NOT_ON_PROTECTED_MASTER");
  }
  return true;
}

export const ALIAS_ATTESTATION_FAILURES = Object.freeze([
  "ALIAS_ATTESTATION_INPUT_INVALID",
  "ALIAS_ATTESTATION_UNREACHABLE",
  "ALIAS_ATTESTATION_REDIRECTED",
  "ALIAS_ATTESTATION_HTTP_REJECTED",
  "ALIAS_ATTESTATION_RESPONSE_INVALID",
  "ALIAS_ATTESTATION_FIELDS_MISSING",
  "ALIAS_ATTESTATION_SHA_MISMATCH",
  "ALIAS_ATTESTATION_HOST_MISMATCH",
  "ALIAS_ATTESTATION_FAILED",
]);

/** Reads a small JSON object from /api/health (content type, declared and actual size are bounded). */
export async function readBoundedAttestationBody(response) {
  const contentType = response.headers?.get?.("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") throw new Error("ALIAS_ATTESTATION_RESPONSE_INVALID");
  const declaredLength = response.headers?.get?.("content-length");
  if (declaredLength !== null && declaredLength !== undefined
    && (!/^\d{1,10}$/u.test(declaredLength) || Number(declaredLength) > ALIAS_ATTESTATION_MAX_BYTES)) {
    await response.body?.cancel?.().catch(() => undefined);
    throw new Error("ALIAS_ATTESTATION_RESPONSE_INVALID");
  }
  const reader = response.body?.getReader?.();
  if (!reader) throw new Error("ALIAS_ATTESTATION_RESPONSE_INVALID");
  const chunks = [];
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > ALIAS_ATTESTATION_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("ALIAS_ATTESTATION_RESPONSE_INVALID");
      }
      chunks.push(Buffer.from(value));
    }
  } catch {
    throw new Error("ALIAS_ATTESTATION_RESPONSE_INVALID");
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    const body = JSON.parse(text);
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
    return body;
  } catch {
    throw new Error("ALIAS_ATTESTATION_RESPONSE_INVALID");
  }
}

/**
 * Proves that the fixed staging alias is serving the exact deployment that the GitHub
 * lineage gate bound to `sourceSha`. The trust chain is:
 *   GitHub deployment record (vercel[bot]) binds sourceSha <-> previewHost;
 *   Vercel resolves the alias and the deployment it routes to produces this response;
 *   VERCEL_GIT_COMMIT_SHA and VERCEL_URL inside that response are injected by Vercel.
 * Both the SHA and the Preview host must match. Every other outcome throws a fixed code.
 */
export async function verifyAliasAttestation({ sourceSha, previewHost } = {}, fetchImpl = fetch) {
  const expectedSha = typeof sourceSha === "string" ? sourceSha : "";
  const expectedHost = typeof previewHost === "string" ? previewHost : "";
  if (!SAFE_SHA.test(expectedSha) || !SAFE_HOST.test(expectedHost) || !expectedHost.endsWith(".vercel.app")) {
    throw new Error("ALIAS_ATTESTATION_INPUT_INVALID");
  }
  let response;
  try {
    response = await fetchImpl(`https://${STAGING_ALIAS_HOST}${ALIAS_ATTESTATION_PATH}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("ALIAS_ATTESTATION_UNREACHABLE");
  }
  if (!response || !Number.isInteger(response.status)) throw new Error("ALIAS_ATTESTATION_UNREACHABLE");
  if (response.redirected === true || response.headers?.has?.("location") || (response.status >= 300 && response.status < 400)) {
    throw new Error("ALIAS_ATTESTATION_REDIRECTED");
  }
  if (response.status !== 200) throw new Error("ALIAS_ATTESTATION_HTTP_REJECTED");
  const body = await readBoundedAttestationBody(response);
  const identity = body.deployment;
  if (body.ok !== true || body.database !== "ok"
    || !exactKeys(identity, ["commitSha", "deploymentId", "vercelUrl"])
    || typeof identity.commitSha !== "string"
    || typeof identity.vercelUrl !== "string"
    // GitHub's record carries no Vercel deployment id, so the id is shape-checked only.
    || (identity.deploymentId !== null && (typeof identity.deploymentId !== "string" || !SAFE_VERCEL_DEPLOYMENT_ID.test(identity.deploymentId)))) {
    throw new Error("ALIAS_ATTESTATION_FIELDS_MISSING");
  }
  if (identity.commitSha !== expectedSha) throw new Error("ALIAS_ATTESTATION_SHA_MISMATCH");
  if (identity.vercelUrl.toLowerCase() !== expectedHost) throw new Error("ALIAS_ATTESTATION_HOST_MISMATCH");
  return {
    host: STAGING_ALIAS_HOST,
    healthStatus: 200,
    noRedirect: true,
    commitShaMatched: true,
    vercelUrlMatched: true,
  };
}

/** Lineage gate, protected-master gate, then alias self-attestation; returns the alias as the only operation host. */
export async function verifyDeploymentThroughAlias(source, fetchImpl = fetch) {
  const lineage = await verifyDeployment(source, fetchImpl);
  await verifyShaOnProtectedMaster(source.CELEBRATEDEAL_SOURCE_SHA, source.GITHUB_TOKEN, fetchImpl);
  const alias = await verifyAliasAttestation({ sourceSha: source.CELEBRATEDEAL_SOURCE_SHA, previewHost: lineage.host }, fetchImpl);
  return { ...lineage, operationHost: alias.host, alias };
}

export function verifyTrustedMigrationTree(sourceCommit, spawnImpl = spawnSync, pinnedMigrationTreeSha = null) {
  const execute = (args, encoding = "utf8") => {
    const child = spawnImpl("git", args, { cwd: ROOT, env: baseEnvironment(), encoding, shell: false, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    return { code: child.status ?? 1, stdout: child.stdout ?? (encoding ? "" : Buffer.alloc(0)) };
  };
  if (execute(["cat-file", "-e", `${sourceCommit}^{commit}`]).code !== 0) throw new Error("SOURCE_COMMIT_UNAVAILABLE");
  if (pinnedMigrationTreeSha !== null) {
    if (sourceCommit !== BACKUP_SOURCE_SHA || !SAFE_SHA.test(pinnedMigrationTreeSha)) throw new Error("PINNED_SOURCE_INVALID");
    const sourceTree = execute(["rev-parse", `${sourceCommit}:prisma/migrations`]);
    if (sourceTree.code !== 0 || String(sourceTree.stdout).trim() !== pinnedMigrationTreeSha) throw new Error("PINNED_SOURCE_TREE_MISMATCH");
    return { mode: "pinned-recovery" };
  }
  if (execute(["merge-base", "--is-ancestor", sourceCommit, "HEAD"]).code === 0) return { mode: "ancestor" };

  // Squash merges intentionally remove feature-branch ancestry. In that case the
  // protected runner may trust only an exact migration-tree match with HEAD; the
  // deployment itself is still independently pinned to the requested source SHA.
  const sourceTree = execute(["rev-parse", `${sourceCommit}:prisma/migrations`]);
  const trustedTree = execute(["rev-parse", "HEAD:prisma/migrations"]);
  const sourceTreeSha = String(sourceTree.stdout).trim();
  const trustedTreeSha = String(trustedTree.stdout).trim();
  if (sourceTree.code !== 0 || trustedTree.code !== 0 || !SAFE_SHA.test(sourceTreeSha) || !SAFE_SHA.test(trustedTreeSha)) {
    throw new Error("SOURCE_MIGRATION_TREE_UNAVAILABLE");
  }
  if (sourceTreeSha !== trustedTreeSha) throw new Error("SOURCE_MIGRATION_TREE_UNTRUSTED");
  return { mode: "squash-equivalent" };
}

export function sourceInventory(sourceCommit, spawnImpl = spawnSync, pinnedMigrationTreeSha = null) {
  const execute = (args, encoding = "utf8") => {
    const child = spawnImpl("git", args, { cwd: ROOT, env: baseEnvironment(), encoding, shell: false, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    return { code: child.status ?? 1, stdout: child.stdout ?? (encoding ? "" : Buffer.alloc(0)) };
  };
  verifyTrustedMigrationTree(sourceCommit, spawnImpl, pinnedMigrationTreeSha);
  const listed = execute(["ls-tree", "-r", "--name-only", sourceCommit, "--", "prisma/migrations"]);
  if (listed.code !== 0) throw new Error("SOURCE_MIGRATION_INVENTORY_FAILED");
  const files = String(listed.stdout).split(/\r?\n/u).filter((item) => item.endsWith("/migration.sql"));
  if (sourceCommit !== BACKUP_SOURCE_SHA || files.length === 0) throw new Error("SOURCE_MIGRATION_COUNT_INVALID");
  const inventory = new Map();
  for (const file of files) {
    const name = file.split("/").at(-2) ?? "";
    if (!SAFE_MIGRATION.test(name) || inventory.has(name)) throw new Error("SOURCE_MIGRATION_NAME_INVALID");
    const shown = execute(["show", `${sourceCommit}:${file}`], null);
    if (shown.code !== 0 || !Buffer.isBuffer(shown.stdout) || shown.stdout.length === 0) throw new Error("SOURCE_MIGRATION_BLOB_FAILED");
    const exact = hashBuffer(shown.stdout);
    const withoutFinalLf = hashBuffer(shown.stdout.at(-1) === 10 ? shown.stdout.subarray(0, -1) : shown.stdout);
    const crlf = hashBuffer(Buffer.from(shown.stdout.toString("utf8").replace(/(?<!\r)\n/gu, "\r\n"), "utf8"));
    inventory.set(name, { exact, alternatives: new Set([withoutFinalLf, crlf]) });
  }
  return inventory;
}

function databaseEnvironment(source) {
  const value = new URL(source.STAGING_DATABASE_URL);
  return {
    ...baseEnvironment(source),
    PGHOST: value.hostname,
    PGPORT: value.port || "5432",
    PGDATABASE: value.pathname.slice(1),
    PGUSER: decodeURIComponent(value.username),
    PGPASSWORD: decodeURIComponent(value.password),
    PGSSLMODE: "require",
  };
}

function sourcePostgres(pgEnvironment, tool, args, { mount } = {}) {
  const dockerArgs = ["run", "--rm", "--network", "host", "--volume", "/etc/hosts:/etc/hosts:ro"];
  if (mount) dockerArgs.push("-v", `${mount}:/out`);
  for (const key of ["PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "PGSSLMODE"]) dockerArgs.push("-e", key);
  dockerArgs.push(POSTGRES_IMAGE, tool, ...args);
  return run("docker", dockerArgs, { env: pgEnvironment, maxBuffer: 16 * 1024 * 1024 });
}

export function readOnlySql(sql) {
  const statement = String(sql).trim().replace(/;+$/u, "");
  if (!/^SELECT\b/iu.test(statement) || /\b(?:INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COPY)\b/iu.test(statement)) {
    throw new Error("SOURCE_QUERY_NOT_READ_ONLY");
  }
  return `BEGIN READ ONLY; ${statement}; COMMIT;`;
}

function sourcePsql(pgEnvironment, sql) {
  return sourcePostgres(pgEnvironment, "psql", ["-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-F", "|", "-c", readOnlySql(sql)]);
}

export function classifyPostgresFailure(stderr) {
  const message = String(stderr ?? "");
  if (/password authentication failed|tenant or user not found|invalid (?:user|password)|authentication failed/iu.test(message)) return "DATABASE_AUTHENTICATION_FAILED";
  if (/could not translate host name|name or service not known|temporary failure in name resolution/iu.test(message)) return "DATABASE_DNS_FAILED";
  if (/connection refused|timeout expired|connection timed out|network is unreachable|no route to host|could not connect to server/iu.test(message)) return "DATABASE_NETWORK_FAILED";
  if (/certificate|ssl error|tls/iu.test(message)) return "DATABASE_TLS_FAILED";
  if (/unsupported (?:startup|config) parameter|pgoptions/iu.test(message)) return "DATABASE_POOLER_STARTUP_REJECTED";
  if (/permission denied|must be (?:owner|superuser)/iu.test(message)) return "DATABASE_PERMISSION_DENIED";
  if (/syntax error|read only|transaction/iu.test(message)) return "DATABASE_READONLY_QUERY_REJECTED";
  return "DATABASE_CONNECTION_OR_QUERY_FAILED";
}

export function classifyRestoreFailure(stderr) {
  const message = String(stderr ?? "");
  if (/role [^\r\n]+ does not exist/iu.test(message)) return "ISOLATED_RESTORE_ROLE_DEPENDENCY";
  if (/schema [^\r\n]+ does not exist/iu.test(message)) return "ISOLATED_RESTORE_SCHEMA_DEPENDENCY";
  if (/auth\.(?:uid|jwt)\b/iu.test(message)) return "ISOLATED_RESTORE_AUTH_FUNCTION_DEPENDENCY";
  if (/uuid_generate_v4|uuid-ossp/iu.test(message)) return "ISOLATED_RESTORE_UUID_OSSP_DEPENDENCY";
  if (/(?:gen_random_uuid|gen_random_bytes|digest|hmac|crypt|gen_salt)\s*\(/iu.test(message)) return "ISOLATED_RESTORE_PGCRYPTO_DEPENDENCY";
  if (/(?:gin_trgm_ops|gist_trgm_ops|similarity|word_similarity|strict_word_similarity)\b/iu.test(message)) return "ISOLATED_RESTORE_PG_TRGM_DEPENDENCY";
  if (/\bvector(?:_l[12]_ops|_ip_ops|_cosine_ops)?\b/iu.test(message)) return "ISOLATED_RESTORE_VECTOR_DEPENDENCY";
  if (/(?:function|procedure|operator|type)\s+public\./iu.test(message)) return "ISOLATED_RESTORE_PUBLIC_OBJECT_DEPENDENCY";
  if (/(?:function|procedure|operator|type) [^\r\n]+ does not exist/iu.test(message)) return "ISOLATED_RESTORE_OBJECT_DEPENDENCY";
  if (/extension [^\r\n]+ (?:is not available|does not exist)|could not open extension control file/iu.test(message)) return "ISOLATED_RESTORE_EXTENSION_UNAVAILABLE";
  if (/unsupported version|archive version|input file appears to be a text format dump/iu.test(message)) return "ISOLATED_RESTORE_ARCHIVE_INCOMPATIBLE";
  if (/already exists|duplicate key value violates unique constraint/iu.test(message)) return "ISOLATED_RESTORE_TARGET_CONFLICT";
  if (/permission denied|must be (?:owner|superuser)/iu.test(message)) return "ISOLATED_RESTORE_PERMISSION_DENIED";
  if (/no space left on device|could not write|disk full/iu.test(message)) return "ISOLATED_RESTORE_STORAGE_FAILED";
  if (/connection refused|server closed the connection|terminating connection|could not connect to server/iu.test(message)) return "ISOLATED_RESTORE_DATABASE_UNAVAILABLE";
  return "ISOLATED_RESTORE_COMMAND_FAILED";
}

export function isolatedRestoreArgs(containerId) {
  if (!/^[a-f0-9]{64}$/u.test(String(containerId))) throw new Error("ISOLATED_CONTAINER_ID_INVALID");
  return ["exec", containerId, "pg_restore", "--username=postgres", "--no-owner", "--no-privileges", "--exit-on-error", "--single-transaction", "--use-list=/tmp/staging-public.list", "--dbname=celebratedeal_restore", "/tmp/staging-public.dump"];
}

export function isolatedReadinessArgs(containerId) {
  if (!/^[a-f0-9]{64}$/u.test(String(containerId))) throw new Error("ISOLATED_CONTAINER_ID_INVALID");
  return ["exec", containerId, "psql", "-U", "postgres", "-d", "celebratedeal_restore", "-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-c", "SELECT 1;"];
}

export function parseExtensionPlacements(output) {
  const rows = String(output).split(/\r?\n/u).filter(Boolean).map((line) => line.split("|"));
  if (rows.some((row) => row.length !== 2)) throw new Error("SOURCE_EXTENSION_INVENTORY_INVALID");
  const placements = Object.fromEntries(rows);
  if (Object.keys(placements).sort().join(",") !== "pg_trgm,pgcrypto") throw new Error("SOURCE_EXTENSION_INVENTORY_INVALID");
  if (!Object.values(placements).every((schema) => schema === "public" || schema === "extensions")) throw new Error("SOURCE_EXTENSION_SCHEMA_UNSUPPORTED");
  return placements;
}

export function filteredRestoreList(output) {
  const lines = String(output).split(/\r?\n/u);
  const publicSchemaEntries = lines.filter((line) => /\bSCHEMA\s+-\s+public\b/u.test(line));
  if (publicSchemaEntries.length !== 1) throw new Error("ISOLATED_PUBLIC_SCHEMA_TOC_INVALID");
  return `${lines.filter((line) => !/\bSCHEMA\s+-\s+public\b/u.test(line)).join("\n")}\n`;
}

function targetPsql(containerId, sql) {
  return run("docker", ["exec", containerId, "psql", "-U", "postgres", "-d", "celebratedeal_restore", "-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-F", "|", "-c", sql]);
}

function parseSnapshot(metaOutput, tableOutput) {
  const meta = String(metaOutput).trim().split("|");
  if (meta.length !== 4 || meta.slice(0, 3).some((value) => !/^\d+$/u.test(value))) throw new Error("SNAPSHOT_METADATA_INVALID");
  const pairs = String(tableOutput).split(/\r?\n/u).filter(Boolean);
  if (pairs.some((item) => !/^[A-Za-z_][A-Za-z0-9_]*\|\d+$/u.test(item))) throw new Error("SNAPSHOT_AGGREGATE_INVALID");
  return { migrationCount: Number(meta[0]), tableCount: Number(meta[1]), columnCount: Number(meta[2]), extensionDigest: hashBuffer(Buffer.from(meta[3], "utf8")), aggregateDigest: hashBuffer(Buffer.from(pairs.sort().join("\n"), "utf8")) };
}

function snapshot(query) {
  const metaSql = "SELECT (SELECT count(*) FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL)::text,(SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE')::text,(SELECT count(*) FROM information_schema.columns WHERE table_schema='public')::text,COALESCE((SELECT string_agg(extension.extname || ':' || namespace.nspname,',' ORDER BY extension.extname) FROM pg_extension extension INNER JOIN pg_namespace namespace ON namespace.oid=extension.extnamespace WHERE extension.extname IN ('pgcrypto','pg_trgm')),'');";
  const meta = query(metaSql);
  if (meta.code !== 0) throw new Error("SNAPSHOT_METADATA_FAILED");
  const tables = query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name;");
  if (tables.code !== 0) throw new Error("SNAPSHOT_TABLE_INVENTORY_FAILED");
  const names = String(tables.stdout).split(/\r?\n/u).filter(Boolean);
  if (names.length === 0 || names.some((name) => !SAFE_TABLE.test(name))) throw new Error("SNAPSHOT_TABLE_NAME_INVALID");
  const aggregateSql = names.map((name) => `SELECT '${name}'::text AS table_name,count(*)::text AS row_count FROM public."${name}"`).join(" UNION ALL ") + " ORDER BY table_name;";
  const aggregates = query(aggregateSql);
  if (aggregates.code !== 0) throw new Error("SNAPSHOT_AGGREGATE_FAILED");
  return parseSnapshot(meta.stdout, aggregates.stdout);
}

function byteBucket(size) {
  if (!Number.isSafeInteger(size) || size <= 0) return "invalid";
  if (size < 1024 * 1024) return "lt_1mib";
  if (size < 10 * 1024 * 1024) return "1_to_10mib";
  if (size < 100 * 1024 * 1024) return "10_to_100mib";
  return "gte_100mib";
}

function safeFailure(error) {
  return typeof error?.message === "string" && /^[A-Z0-9_]+$/u.test(error.message) ? error.message : "NORMALIZED_RUNNER_FAILURE";
}

function ownedContainer(containerId, runId) {
  const inspected = run("docker", ["inspect", "--format", "{{index .Config.Labels \"celebratedeal.wp2-run\"}}", containerId]);
  return inspected.code === 0 && String(inspected.stdout).trim() === runId;
}

export async function runSecureTask(task, source = process.env, dependencies = {}) {
  const receipt = createInitialReceipt(source.CELEBRATEDEAL_SOURCE_SHA);
  const invocation = validateInvocation(task, source);
  if (!invocation.ok) { receipt.failureCategory = invocation.reason; return receipt; }
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const runId = crypto.randomBytes(8).toString("hex");
  let tempRoot = null;
  let containerId = null;
  let pgEnvironment = null;
  try {
    const deployment = await verifyDeployment(source, fetchImpl);
    const lineageFields = {
      deploymentMatched: deployment.deploymentMatched,
      sourceMatched: deployment.sourceMatched,
      preview: deployment.preview,
      ready: deployment.ready,
      deploymentDigest: deployment.deploymentDigest,
    };
    // WP2 is lineage-only. It sends no application request, the Preview host is firewalled,
    // and its pinned RC is not in current master history, so alias self-attestation
    // (which requires a protected-master SHA) does not apply. The Preview probe is skipped:
    // healthStatus stays null and aliasAttestation stays "not_applicable".
    receipt.lineage = { ...receipt.lineage, ...lineageFields, deploymentReads: deployment.reads };

    const inventory = sourceInventory(source.CELEBRATEDEAL_SOURCE_SHA, dependencies.spawnSyncImpl ?? spawnSync);
    pgEnvironment = databaseEnvironment(source);
    delete process.env.STAGING_DATABASE_URL;
    delete process.env.GITHUB_TOKEN;

    receipt.database.connectionAttempts = 1;
    const first = sourcePsql(pgEnvironment, "SELECT (current_setting('transaction_read_only')='on')::text,(current_database()='postgres')::text,EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='auth')::text,(to_regclass('public._prisma_migrations') IS NOT NULL)::text");
    receipt.database.readQueries += 1;
    if (first.code !== 0) throw new Error(classifyPostgresFailure(first.stderr));
    const identityLine = String(first.stdout).split(/\r?\n/u).find((line) => /^(?:true|false)\|/u.test(line));
    const identity = identityLine?.split("|") ?? [];
    receipt.database.firstTransactionReadOnly = identity[0] === "true";
    receipt.database.identityMatched = identity.length === 4 && identity.every((value) => value === "true");
    if (!receipt.database.firstTransactionReadOnly || !receipt.database.identityMatched) throw new Error("DATABASE_IDENTITY_MISMATCH");

    const migrations = sourcePsql(pgEnvironment, "SELECT migration_name,checksum,(finished_at IS NOT NULL)::text,(rolled_back_at IS NOT NULL)::text FROM public._prisma_migrations ORDER BY migration_name,started_at;");
    receipt.database.readQueries += 1;
    if (migrations.code !== 0) throw new Error("MIGRATION_HISTORY_READ_FAILED");
    const rows = String(migrations.stdout).split(/\r?\n/u).filter(Boolean).map((line) => {
      const parts = line.split("|");
      if (parts.length !== 4 || !SAFE_MIGRATION.test(parts[0]) || !/^[a-f0-9]{64}$/u.test(parts[1])) throw new Error("MIGRATION_HISTORY_INVALID");
      return { name: parts[0], checksum: parts[1], finished: parts[2] === "true", rolledBack: parts[3] === "true" };
    });
    const active = rows.filter((row) => row.finished && !row.rolledBack);
    const rolledBack = rows.filter((row) => row.rolledBack);
    const unresolved = rows.filter((row) => !row.finished && !row.rolledBack);
    if (new Set(active.map((row) => row.name)).size !== active.length) throw new Error("MIGRATION_HISTORY_DUPLICATE");
    let exactChecksumCount = 0;
    let formatVarianceCount = 0;
    let unknownMismatchCount = 0;
    for (const row of active) {
      const expected = inventory.get(row.name);
      if (expected?.exact === row.checksum) exactChecksumCount += 1;
      else if (expected?.alternatives.has(row.checksum)) formatVarianceCount += 1;
      else unknownMismatchCount += 1;
    }
    const completedCounterpartCount = rolledBack.filter((row) => active.some((candidate) => candidate.name === row.name && candidate.checksum === row.checksum)).length;
    const historyVerified = active.length > 0 && active.length <= inventory.size && unresolved.length === 0 && completedCounterpartCount === rolledBack.length && unknownMismatchCount === 0;
    const status = !historyVerified ? "HISTORY_DIVERGED" : active.length < inventory.size ? "BACKUP_READY_MIGRATIONS_PENDING" : formatVarianceCount === 0 ? "UP_TO_DATE" : "UP_TO_DATE_FORMAT_VARIANCE";
    receipt.migration = { expectedCount: inventory.size, appliedCount: active.length, unresolvedFailedCount: unresolved.length, rollbackEntryCount: rolledBack.length, completedCounterpartCount, exactChecksumCount, formatVarianceCount, unknownMismatchCount, status };
    if (!historyVerified) throw new Error("MIGRATION_HISTORY_DIVERGED");

    const sourceExtensions = sourcePsql(pgEnvironment, "SELECT extension.extname,namespace.nspname FROM pg_extension extension INNER JOIN pg_namespace namespace ON namespace.oid=extension.extnamespace WHERE extension.extname IN ('pgcrypto','pg_trgm') ORDER BY extension.extname;");
    receipt.database.readQueries += 1;
    if (sourceExtensions.code !== 0) throw new Error("SOURCE_EXTENSION_INVENTORY_FAILED");
    const extensionPlacements = parseExtensionPlacements(sourceExtensions.stdout);

    const sourceSnapshot = snapshot((sql) => { receipt.database.readQueries += 1; return sourcePsql(pgEnvironment, sql); });
    if (sourceSnapshot.migrationCount !== active.length) throw new Error("SOURCE_SNAPSHOT_MIGRATION_DRIFT");
    const runnerTemp = await fsp.realpath(source.RUNNER_TEMP);
    tempRoot = await fsp.mkdtemp(path.join(runnerTemp, "celebratedeal-wp2-"));
    await fsp.writeFile(path.join(tempRoot, ".owner"), runId, { encoding: "utf8", flag: "wx" });
    const dumpPath = path.join(tempRoot, "staging-public.dump");
    receipt.backup.attempts = 1;
    receipt.sideEffects.backupWrites = 1;
    const dumped = sourcePostgres(pgEnvironment, "pg_dump", ["--format=custom", "--no-owner", "--no-privileges", "--schema=public", "--file=/out/staging-public.dump"], { mount: tempRoot });
    if (dumped.code !== 0 || !fs.existsSync(dumpPath)) throw new Error("STAGING_BACKUP_FAILED");
    const dump = await fsp.readFile(dumpPath);
    receipt.backup = { attempts: 1, result: dump.length > 0 ? "PASS" : "FAILED", byteBucket: byteBucket(dump.length), digest: `sha256:${hashBuffer(dump)}` };
    if (receipt.backup.result !== "PASS") throw new Error("STAGING_BACKUP_EMPTY");

    const containerName = `celebratedeal-wp2-${runId}`;
    const started = run("docker", ["run", "-d", "--pull=never", "--network", "none", "--name", containerName, "--label", `celebratedeal.wp2-run=${runId}`, "-e", "POSTGRES_HOST_AUTH_METHOD=trust", "-e", "POSTGRES_DB=celebratedeal_restore", "--tmpfs", "/var/lib/postgresql/data", POSTGRES_IMAGE]);
    if (started.code !== 0 || !/^[a-f0-9]{64}$/u.test(String(started.stdout).trim())) throw new Error("ISOLATED_CONTAINER_CREATE_FAILED");
    containerId = String(started.stdout).trim();
    let ready = false;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const probe = run("docker", isolatedReadinessArgs(containerId));
      if (probe.code === 0) { ready = true; break; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
    if (!ready) throw new Error("ISOLATED_POSTGRES_NOT_READY");
    const copied = run("docker", ["cp", dumpPath, `${containerId}:/tmp/staging-public.dump`]);
    if (copied.code !== 0) throw new Error("ISOLATED_DUMP_COPY_FAILED");
    const listed = run("docker", ["exec", containerId, "pg_restore", "--list", "/tmp/staging-public.dump"]);
    if (listed.code !== 0) throw new Error("ISOLATED_DUMP_LIST_FAILED");
    const restoreList = filteredRestoreList(listed.stdout);
    const extensionSql = ["pgcrypto", "pg_trgm"].map((name) => `CREATE EXTENSION ${name} WITH SCHEMA ${extensionPlacements[name]};`).join(" ");
    const prepared = targetPsql(containerId, `DROP SCHEMA public CASCADE; CREATE SCHEMA public; CREATE SCHEMA IF NOT EXISTS extensions; ${extensionSql}`);
    if (prepared.code !== 0) throw new Error("ISOLATED_TARGET_PREPARE_FAILED");
    const restoreListWritten = run("docker", ["exec", "-i", containerId, "tee", "/tmp/staging-public.list"], { input: restoreList });
    if (restoreListWritten.code !== 0) throw new Error("ISOLATED_RESTORE_LIST_WRITE_FAILED");
    receipt.restore.attempts = 1;
    receipt.sideEffects.isolatedRestoreWrites = 1;
    const restored = run("docker", isolatedRestoreArgs(containerId));
    if (restored.code !== 0) throw new Error(classifyRestoreFailure(restored.stderr));
    const targetSnapshot = snapshot((sql) => targetPsql(containerId, sql));
    receipt.restore = { attempts: 1, result: "PASS", migrationCount: targetSnapshot.migrationCount, schemaMatched: sourceSnapshot.tableCount === targetSnapshot.tableCount && sourceSnapshot.columnCount === targetSnapshot.columnCount, extensionsMatched: sourceSnapshot.extensionDigest === targetSnapshot.extensionDigest, aggregateMatched: sourceSnapshot.aggregateDigest === targetSnapshot.aggregateDigest, isolated: true };
    if (receipt.restore.migrationCount !== active.length || !receipt.restore.schemaMatched || !receipt.restore.extensionsMatched || !receipt.restore.aggregateMatched) throw new Error("ISOLATED_RESTORE_MISMATCH");
    const retained = await retainEncryptedBackup({ dumpPath, runnerTemp, recipient: source.STAGING_BACKUP_AGE_RECIPIENT, spawnImpl: dependencies.ageSpawnImpl ?? spawnSync });
    receipt.retention = { status: "ENCRYPTED", archiveDigest: retained.archiveDigest, recipientDigest: retained.recipientDigest, recoverability: "NOT_PROVEN", migrationAuthorization: "BLOCKED" };
    receipt.database.disconnected = true;
    receipt.result = "PASS";
  } catch (error) {
    receipt.result = receipt.result === "FAILED" ? "FAILED" : "BLOCKED";
    receipt.failureCategory = receipt.failureCategory ?? safeFailure(error);
  } finally {
    if (pgEnvironment) {
      for (const key of Object.keys(pgEnvironment)) pgEnvironment[key] = "";
      pgEnvironment = null;
      receipt.database.disconnected = true;
    }
    if (containerId) {
      if (ownedContainer(containerId, runId)) run("docker", ["rm", "-f", containerId]);
      else { receipt.result = "BLOCKED"; receipt.failureCategory = "ISOLATED_CLEANUP_OWNERSHIP_FAILED"; }
    }
    if (tempRoot) {
      const runnerTemp = await fsp.realpath(source.RUNNER_TEMP).catch(() => null);
      const owner = await fsp.readFile(path.join(tempRoot, ".owner"), "utf8").catch(() => "");
      const relative = runnerTemp ? path.relative(runnerTemp, tempRoot) : "..";
      if (owner === runId && !relative.startsWith("..") && !path.isAbsolute(relative)) await fsp.rm(tempRoot, { recursive: true, force: true });
      else { receipt.result = "BLOCKED"; receipt.failureCategory = "TEMP_CLEANUP_OWNERSHIP_FAILED"; }
    }
  }
  const validation = validateReceipt(receipt);
  if (!validation.ok) { receipt.result = "BLOCKED"; receipt.failureCategory = "RECEIPT_VALIDATION_FAILED"; }
  return receipt;
}

async function main() {
  const task = process.argv[2] ?? "";
  const receipt = await runSecureTask(task);
  const runnerTemp = await fsp.realpath(process.env.RUNNER_TEMP ?? os.tmpdir());
  const outputDirectory = path.join(runnerTemp, "celebratedeal-secure-receipts");
  await fsp.mkdir(outputDirectory, { recursive: true });
  const outputPath = path.join(outputDirectory, RECEIPT_NAME);
  await fsp.writeFile(outputPath, `${JSON.stringify(receipt)}\n`, { encoding: "utf8", flag: "wx" });
  process.stdout.write(`${JSON.stringify({ task: receipt.task, result: receipt.result, sourceCommit: receipt.sourceCommit, receipt: RECEIPT_NAME })}\n`);
  if (receipt.result !== "PASS") process.exitCode = 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

export const CONTRACT = Object.freeze({ task: TASK, githubApiOrigin: GITHUB_API_ORIGIN, githubEnvironment: GITHUB_ENVIRONMENT, postgresImage: POSTGRES_IMAGE, receiptName: RECEIPT_NAME });
