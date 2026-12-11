// A12-01: Production deploy and app rollback for the fixed Production Vercel
// project `celebrate-deal`. Run only from .github/workflows/production-deploy.yml
// and .github/workflows/production-rollback.yml (manual, protected master, the
// `production` GitHub environment with owner-configured required reviewers).
// Runbook: docs/runbooks/production-deploy-rollback.md.
//
// Commands:
//   preflight   The requested commit is on protected master and contains #485
//               (CSRF key split, REQUIRED_ANCESTOR_SHA): an older build must never
//               be deployed or rolled back to.
//   create-ref  refs/heads/production-deploy/<sha8> at that exact commit.
//   deploy      POST /v13/deployments for the Production project with
//               target=production and autoAssignCustomDomains=false (Vercel's
//               `--skip-domain`), so Vercel itself never points a domain at it.
//               Waits for READY, proves the deployment got no alias on its own,
//               then (ALIAS_MODE=switch) records the deployment the fixed
//               Production alias serves now (summary and receipt, before anything
//               moves; it must itself be a releasable deployment at or after the
//               rollback floor, or nothing is built), moves the alias, smokes it,
//               and moves the alias back to that previous deployment when the
//               smoke fails. ALIAS_MODE=skip records what the alias serves (when
//               it exists) and stops after READY (cutover S7: nothing public).
//   rollback    Points the fixed alias at ROLLBACK_TARGET (a deployment id, or
//               `previous`: the newest eligible Production deployment created
//               before the one the alias serves now) and smokes it. Re-running with
//               the same deployment id is safe: an alias already there is only
//               smoked. App only; the database never moves back.
//
// Rollback floor (PRODUCTION_ROLLBACK_NOT_BEFORE, owner-set `production`
// environment variable, UTC ISO 8601): deployments created before it carry
// Production values that are no longer trusted (the keys before cutover S8, a
// database before a restore) and are never served again: not as a rollback
// target, not as `previous`, not as the deployment a failed switch moves back
// to. Rollback and switch refuse to run while it is unset.
//
// Never staging, never a Preview: every request is built from fixed constants and
// the Production project id the owner set (VERCEL_PRODUCTION_PROJECT_ID), which
// must also be what Vercel answers for the project name `celebrate-deal`. Every
// Vercel answer is re-checked before it is polled, aliased or rolled back to.
// The workflows never publish the alias for the first time: when the alias does
// not exist yet (cutover before S11) deploy/rollback in switch mode stop.
//
// Only Node built-ins and the repository's staging release helpers are imported
// (no npm package next to the token). Every printed line is a fixed code, a
// commit sha, a Vercel deployment id or host; never a token or a raw response.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// secure-staging-runner.mjs is imported, never edited: its git blob is pinned by
// APPROVED_BACKUP_BLOBS (scripts/staging-backup-recovery-source.mjs).
import { verifyShaOnProtectedMaster } from "./secure-staging-runner.mjs";
import {
  GITHUB_REPOSITORY,
  GITHUB_REPOSITORY_ID,
  VERCEL_API_ORIGIN,
  VERCEL_PRODUCTION_PROJECT,
  VERCEL_SCOPE,
  VERCEL_STAGING_PROJECT_ID,
  assignAlias,
  cancelDeployment,
  githubHeaders,
  pollUntil,
  vercelFailureDetail,
  vercelHeaders,
  vercelReadWithRetry,
} from "./staging-auto-deploy.mjs";

/** Fixed Production hostname (cutover runbook S11). Changing it needs a reviewed PR. */
export const PRODUCTION_ALIAS_HOST = "celebratedeal.carry-digital-nomad.in.net";
/** PR #485 (CSRF key split). Every deployed or rolled-back-to commit must contain it. */
export const REQUIRED_ANCESTOR_SHA = "b5ccee8c03b075c8fa0f534566d84576c9f57de1";
/** The 2026-07-24 build with the old keys (cutover runbook invariant 1): never served again. */
export const FORBIDDEN_DEPLOYMENT_IDS = Object.freeze(["dpl_no9wQ7yn22bPjia7PKThhPoEWM3h"]);
export const DEPLOY_REF_PREFIX = "production-deploy/";
export const DEPLOY_TOKEN_SECRET = "VERCEL_PRODUCTION_DEPLOY_TOKEN";
export const PROJECT_ID_VARIABLE = "VERCEL_PRODUCTION_PROJECT_ID";
/** Owner-set UTC time: deployments created before it are never served again (see the header). */
export const ROLLBACK_FLOOR_VARIABLE = "PRODUCTION_ROLLBACK_NOT_BEFORE";
export const VERCEL_CREATE_DEPLOYMENT_URL = `${VERCEL_API_ORIGIN}/v13/deployments?slug=${VERCEL_SCOPE}`;
export const RECEIPT_DIRECTORY = "production-release";
export const DEPLOY_RECEIPT_NAME = "production-deploy-receipt.json";
export const ROLLBACK_RECEIPT_NAME = "production-rollback-receipt.json";
export const DEPLOY_RECEIPT_SCHEMA = "celebratedeal-production-deploy/v1";
export const ROLLBACK_RECEIPT_SCHEMA = "celebratedeal-production-rollback/v1";
export const ALIAS_MODES = Object.freeze(["skip", "switch"]);
/** How many older deployments `previous` inspects before giving up. */
export const MAX_PREVIOUS_CANDIDATES = 20;

const GITHUB_API_ORIGIN = "https://api.github.com";
const SAFE_SHA = /^[0-9a-f]{40}$/u;
const DEPLOY_REF = /^production-deploy\/[0-9a-f]{8}$/u;
const DEPLOYMENT_ID = /^dpl_[A-Za-z0-9]{1,64}$/u;
const PROJECT_ID = /^prj_[A-Za-z0-9]{1,64}$/u;
// celebrate-deal-<hash>-<team>.vercel.app; never the staging project's hosts.
const PRODUCTION_DEPLOYMENT_HOST = /^celebrate-deal-(?!staging-)[a-z0-9](?:[a-z0-9-]{0,200}[a-z0-9])?\.vercel\.app$/u;
const FIXED_CODE = /^[A-Z][A-Z0-9_]{2,80}$/u;
const FORBIDDEN_ARGS = /^--(?:prod|production|target|preview)(?:=.*)?$/u;
const FLOOR_FORMAT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
/** Sent with every smoke request so a Cloudflare rule or log can tell the probe apart. */
export const SMOKE_USER_AGENT = "celebratedeal-production-smoke/1";
const COMMANDS = new Set(["preflight", "create-ref", "deploy", "rollback"]);
const REQUEST_KEYS = ["autoAssignCustomDomains", "gitSource", "name", "project", "target"];
const GIT_SOURCE_KEYS = ["ref", "repoId", "sha", "type"];
const CANCEL_ON = /^PRODUCTION_DEPLOY_(?:GUARD_|RESPONSE_INVALID$|SOURCE_MISMATCH$)/u;

const READY_POLL_MS = 15_000;
const READY_TIMEOUT_MS = 40 * 60_000;
const VERCEL_READ_TIMEOUT_MS = 2 * 60_000;
const SMOKE_POLL_MS = 10_000;
const SMOKE_TIMEOUT_MS = 3 * 60_000;
const SMOKE_PAGE = "/login";
const HEALTH_MAX_BYTES = 4096;
// The list's `created` and the deployment's `createdAt` may differ by milliseconds;
// the list filter is that much looser and eligibleDeployment makes the final call.
const FLOOR_LIST_TOLERANCE_MS = 5_000;

export class ProductionReleaseError extends Error {
  constructor(code, detail = "") {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

const fail = (code, detail) => { throw new ProductionReleaseError(code, detail); };
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sortedKeys = (value) => Object.keys(value ?? {}).sort();
const sameKeys = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value)
  && JSON.stringify(sortedKeys(value)) === JSON.stringify([...keys].sort());
/** A fixed code from any error this script or the shared helpers throw; never a message. */
export const fixedCode = (error) => {
  const code = String(error?.code ?? error?.message ?? "");
  return FIXED_CODE.test(code) ? code : "PRODUCTION_UNEXPECTED_ERROR";
};
const seconds = (ms) => Math.round(ms / 100) / 10;

function requireValue(value, code) {
  if (typeof value !== "string" || value.length === 0) fail(code);
  return value;
}

export function productionDeployRef(sha) {
  if (typeof sha !== "string" || !SAFE_SHA.test(sha)) fail("PRODUCTION_SOURCE_SHA_INVALID");
  return `${DEPLOY_REF_PREFIX}${sha.slice(0, 8)}`;
}

/** The CLI takes exactly one known command; target flags and any other argument are refused. */
export function assertCommandLine(args) {
  const list = Array.isArray(args) ? args.map(String) : [];
  if (list.some((arg) => FORBIDDEN_ARGS.test(arg))) fail("PRODUCTION_RELEASE_FLAG_REFUSED");
  if (list.length !== 1 || !COMMANDS.has(list[0])) fail("PRODUCTION_RELEASE_COMMAND_INVALID");
  return list[0];
}

/** The owner-set project id: a Vercel project id that is not the staging project's. */
export function parseProjectId(value) {
  if (typeof value !== "string" || value.length === 0) fail("BLOCKED_PRODUCTION_PROJECT_ID_MISSING");
  if (value === VERCEL_STAGING_PROJECT_ID) fail("PRODUCTION_RELEASE_GUARD_STAGING_PROJECT");
  if (!PROJECT_ID.test(value)) fail("PRODUCTION_PROJECT_ID_INVALID");
  return value;
}

/** The rollback floor in epoch ms: a past UTC ISO 8601 time; missing blocks, anything else is invalid. */
export function parseRollbackFloor(value, now) {
  if (typeof value !== "string" || value.length === 0) fail("BLOCKED_PRODUCTION_ROLLBACK_FLOOR_MISSING");
  const ms = FLOOR_FORMAT.test(value) ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms) || ms > now) fail("PRODUCTION_ROLLBACK_FLOOR_INVALID");
  return ms;
}

const isoOrNull = (ms) => (Number.isFinite(ms) && ms !== null ? new Date(ms).toISOString() : null);

/** Refuses anything but a domain-less Production deployment of the Production project from a production-deploy/* ref. */
export function assertProductionOnlyDeploymentRequest({ url, body } = {}, projectId) {
  if (url !== VERCEL_CREATE_DEPLOYMENT_URL) fail("PRODUCTION_DEPLOY_GUARD_URL");
  if (body === null || typeof body !== "object" || Array.isArray(body)) fail("PRODUCTION_DEPLOY_GUARD_BODY");
  if (body.project === VERCEL_STAGING_PROJECT_ID || body.name === "celebrate-deal-staging") fail("PRODUCTION_DEPLOY_GUARD_STAGING_PROJECT");
  if (body.name !== VERCEL_PRODUCTION_PROJECT || body.project !== parseProjectId(projectId)) fail("PRODUCTION_DEPLOY_GUARD_PROJECT");
  if (body.target !== "production") fail("PRODUCTION_DEPLOY_GUARD_TARGET");
  if (body.autoAssignCustomDomains !== false) fail("PRODUCTION_DEPLOY_GUARD_DOMAIN_ASSIGNMENT");
  if (!sameKeys(body, REQUEST_KEYS)) fail("PRODUCTION_DEPLOY_GUARD_BODY");
  const source = body.gitSource;
  if (!sameKeys(source, GIT_SOURCE_KEYS)) fail("PRODUCTION_DEPLOY_GUARD_GIT_SOURCE");
  if (source.type !== "github" || source.repoId !== GITHUB_REPOSITORY_ID) fail("PRODUCTION_DEPLOY_GUARD_GIT_SOURCE");
  if (typeof source.ref !== "string" || !DEPLOY_REF.test(source.ref) || source.ref !== productionDeployRef(source.sha)) fail("PRODUCTION_DEPLOY_GUARD_REF");
  return true;
}

export function buildProductionDeploymentRequest(sha, projectId) {
  const url = VERCEL_CREATE_DEPLOYMENT_URL;
  const body = {
    name: VERCEL_PRODUCTION_PROJECT,
    project: projectId,
    target: "production",
    autoAssignCustomDomains: false,
    gitSource: { type: "github", repoId: GITHUB_REPOSITORY_ID, ref: productionDeployRef(sha), sha },
  };
  assertProductionOnlyDeploymentRequest({ url, body }, projectId);
  return { url, body };
}

/**
 * Checks a Vercel deployment object: a Production deployment of the Production
 * project built from production-deploy/<sha8> at `sha` (or, with sha null, at
 * the commit Vercel reports). Returns { id, host, sha, createdAt }.
 */
function assertProductionProjectDeployment(deployment, projectId) {
  if (deployment === null || typeof deployment !== "object") fail("PRODUCTION_DEPLOY_RESPONSE_INVALID");
  if (!DEPLOYMENT_ID.test(String(deployment.id ?? ""))) fail("PRODUCTION_DEPLOY_RESPONSE_INVALID");
  if (FORBIDDEN_DEPLOYMENT_IDS.includes(deployment.id)) fail("PRODUCTION_DEPLOY_GUARD_FORBIDDEN_BUILD");
  if (deployment.target !== "production") fail("PRODUCTION_DEPLOY_GUARD_TARGET");
  const deploymentProjectId = deployment.projectId ?? deployment.project?.id;
  if (deploymentProjectId === VERCEL_STAGING_PROJECT_ID) fail("PRODUCTION_DEPLOY_GUARD_STAGING_PROJECT");
  if (deployment.name !== VERCEL_PRODUCTION_PROJECT || deploymentProjectId !== projectId) fail("PRODUCTION_DEPLOY_GUARD_PROJECT");
  if (deployment.project?.name !== undefined && deployment.project.name !== VERCEL_PRODUCTION_PROJECT) fail("PRODUCTION_DEPLOY_GUARD_PROJECT");
  if (!PRODUCTION_DEPLOYMENT_HOST.test(String(deployment.url ?? ""))) fail("PRODUCTION_DEPLOY_RESPONSE_INVALID");
}

export function assertProductionDeployment(deployment, projectId, sha = null) {
  assertProductionProjectDeployment(deployment, projectId);
  const commitShas = [deployment.meta?.githubCommitSha, deployment.gitSource?.sha].filter((value) => value !== undefined);
  const commit = sha ?? commitShas[0];
  if (!SAFE_SHA.test(String(commit ?? "")) || commitShas.length === 0 || commitShas.some((value) => value !== commit)) {
    fail("PRODUCTION_DEPLOY_SOURCE_MISMATCH");
  }
  const commitRef = deployment.meta?.githubCommitRef ?? deployment.gitSource?.ref;
  if (commitRef !== productionDeployRef(commit)) fail("PRODUCTION_DEPLOY_GUARD_REF");
  const createdAt = Number(deployment.createdAt ?? deployment.created ?? Number.NaN);
  return { id: deployment.id, host: deployment.url, sha: commit, createdAt: Number.isFinite(createdAt) ? createdAt : null };
}

/* ------------------------------------------------------------------ */
/* GitHub                                                               */
/* ------------------------------------------------------------------ */

async function githubGet(token, pathname, fetchImpl, code) {
  let response;
  try {
    response = await fetchImpl(`${GITHUB_API_ORIGIN}/repos/${GITHUB_REPOSITORY}${pathname}`, {
      headers: githubHeaders(token), redirect: "manual", signal: AbortSignal.timeout(15_000),
    });
  } catch {
    fail(code, "status=EXCEPTION");
  }
  return response;
}

/** "forward" when head equals or descends from base, "behind" when base descends from head, else fails. */
export async function commitDirection(base, head, token, fetchImpl) {
  if (base === head) return "forward";
  const response = await githubGet(token, `/compare/${base}...${head}`, fetchImpl, "PRODUCTION_COMPARE_FAILED");
  if (response.status !== 200) fail("PRODUCTION_COMPARE_FAILED", `status=${response.status}`);
  const body = await response.json();
  if (body?.status === "ahead" && body.merge_base_commit?.sha === base) return "forward";
  if (body?.status === "behind" && body.merge_base_commit?.sha === head) return "behind";
  return "diverged";
}

/** On protected master and containing #485; the same rule for deploy targets and rollback targets. */
export async function assertReleasableCommit(sha, token, fetchImpl) {
  if (!SAFE_SHA.test(String(sha ?? ""))) fail("PRODUCTION_SOURCE_SHA_INVALID");
  try {
    await verifyShaOnProtectedMaster(sha, token, fetchImpl);
  } catch (error) {
    fail("PRODUCTION_SOURCE_NOT_ON_PROTECTED_MASTER", fixedCode(error));
  }
  if (await commitDirection(REQUIRED_ANCESTOR_SHA, sha, token, fetchImpl) !== "forward") fail("PRODUCTION_SOURCE_MISSING_REQUIRED_FIX");
  return true;
}

async function readDeployRef(token, ref, fetchImpl) {
  const response = await githubGet(token, `/git/ref/heads/${ref}`, fetchImpl, "PRODUCTION_DEPLOY_REF_READ_FAILED");
  if (response.status === 404) return null;
  if (response.status !== 200) fail("PRODUCTION_DEPLOY_REF_READ_FAILED", `status=${response.status}`);
  const body = await response.json();
  return typeof body?.object?.sha === "string" ? body.object.sha : "";
}

export async function runPreflight(env, { fetchImpl = fetch } = {}) {
  const sha = String(env.SOURCE_SHA ?? "").trim();
  productionDeployRef(sha);
  const token = requireValue(env.GITHUB_TOKEN, "PRODUCTION_GITHUB_TOKEN_MISSING");
  await assertReleasableCommit(sha, token, fetchImpl);
  return { sha, ref: productionDeployRef(sha) };
}

/** Creates refs/heads/production-deploy/<sha8> at the exact sha; an existing ref must already match. */
export async function runCreateRef(env, { fetchImpl = fetch } = {}) {
  const sha = env.SOURCE_SHA;
  const ref = productionDeployRef(sha);
  const token = requireValue(env.GITHUB_TOKEN, "PRODUCTION_GITHUB_TOKEN_MISSING");
  let response;
  try {
    response = await fetchImpl(`${GITHUB_API_ORIGIN}/repos/${GITHUB_REPOSITORY}/git/refs`, {
      method: "POST",
      headers: { ...githubHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({ ref: `refs/heads/${ref}`, sha }),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    fail("PRODUCTION_DEPLOY_REF_CREATE_FAILED", "status=EXCEPTION");
  }
  if (response.status === 201) return { ref, created: true };
  if (response.status !== 422) fail("PRODUCTION_DEPLOY_REF_CREATE_FAILED", `status=${response.status}`);
  if (await readDeployRef(token, ref, fetchImpl) !== sha) fail("PRODUCTION_DEPLOY_REF_CONFLICT");
  return { ref, created: false };
}

/* ------------------------------------------------------------------ */
/* Vercel                                                               */
/* ------------------------------------------------------------------ */

async function vercelRead(token, pathname, deps, code) {
  const response = await vercelReadWithRetry(`${VERCEL_API_ORIGIN}${pathname}`, token, {
    ...deps, deadline: deps.now() + VERCEL_READ_TIMEOUT_MS, exceptionCode: code,
  });
  return response;
}

/** The owner-set project id must be what Vercel answers for the project name `celebrate-deal`. */
export async function resolveProductionProject(token, env, deps) {
  const expected = parseProjectId(env[PROJECT_ID_VARIABLE]);
  const response = await vercelRead(token, `/v9/projects/${VERCEL_PRODUCTION_PROJECT}?slug=${VERCEL_SCOPE}`, deps, "PRODUCTION_PROJECT_READ_FAILED");
  if (response.status !== 200) fail("PRODUCTION_PROJECT_READ_FAILED", await vercelFailureDetail(response));
  const project = await response.json();
  if (project?.name !== VERCEL_PRODUCTION_PROJECT || project.id !== expected) fail("PRODUCTION_PROJECT_ID_MISMATCH");
  return expected;
}

export function aliasBinding(projectId) {
  return { host: PRODUCTION_ALIAS_HOST, projectId };
}

/** The deployment the fixed alias serves now, or null when the alias does not exist (before cutover S11). */
export async function readAliasCurrent(token, projectId, deps) {
  const response = await vercelRead(token, `/v4/aliases/${PRODUCTION_ALIAS_HOST}?slug=${VERCEL_SCOPE}`, deps, "PRODUCTION_ALIAS_READ_FAILED");
  if (response.status === 404) return null;
  if (response.status !== 200) fail("PRODUCTION_ALIAS_READ_FAILED", await vercelFailureDetail(response));
  const alias = await response.json();
  if (alias?.alias !== PRODUCTION_ALIAS_HOST || alias.projectId !== projectId || alias.redirect || alias.deletedAt
    || !DEPLOYMENT_ID.test(String(alias.deploymentId ?? ""))) fail("PRODUCTION_ALIAS_STATE_INVALID");
  return alias.deploymentId;
}

async function readDeployment(token, id, deps) {
  if (!DEPLOYMENT_ID.test(String(id ?? ""))) fail("PRODUCTION_DEPLOYMENT_ID_INVALID");
  const response = await vercelRead(token, `/v13/deployments/${id}?slug=${VERCEL_SCOPE}`, deps, "PRODUCTION_DEPLOYMENT_READ_FAILED");
  if (response.status === 404) fail("PRODUCTION_DEPLOYMENT_NOT_FOUND");
  if (response.status !== 200) fail("PRODUCTION_DEPLOYMENT_READ_FAILED", await vercelFailureDetail(response));
  return response.json();
}

/** Commit and creation time of whatever the alias serves now (may predate this workflow). */
async function describeCurrent(token, id, deps) {
  const deployment = await readDeployment(token, id, deps);
  const sha = deployment?.meta?.githubCommitSha ?? deployment?.gitSource?.sha;
  const createdAt = Number(deployment?.createdAt ?? deployment?.created ?? Number.NaN);
  const host = typeof deployment?.url === "string" && PRODUCTION_DEPLOYMENT_HOST.test(deployment.url) ? deployment.url : null;
  return { id, host, sha: SAFE_SHA.test(String(sha ?? "")) ? sha : null, createdAt: Number.isFinite(createdAt) ? createdAt : null };
}

/**
 * A deployment the alias may serve: READY Production deployment of this project,
 * built by this workflow (production-deploy/<sha8>) from a commit on protected
 * master that contains #485, created at or after the rollback floor, and never
 * the forbidden 07-24 build.
 */
export async function eligibleDeployment(token, id, projectId, githubToken, deps, floor) {
  if (FORBIDDEN_DEPLOYMENT_IDS.includes(id)) fail("PRODUCTION_DEPLOY_GUARD_FORBIDDEN_BUILD");
  const deployment = await readDeployment(token, id, deps);
  let checked;
  try {
    checked = assertProductionDeployment(deployment, projectId);
  } catch (error) {
    fail("PRODUCTION_TARGET_NOT_ELIGIBLE", fixedCode(error));
  }
  if (checked.id !== id) fail("PRODUCTION_TARGET_NOT_ELIGIBLE", "PRODUCTION_DEPLOY_RESPONSE_INVALID");
  if (!Number.isFinite(floor) || checked.createdAt === null || checked.createdAt < floor) fail("PRODUCTION_TARGET_BEFORE_FLOOR");
  if (deployment.readyState !== "READY") fail("PRODUCTION_TARGET_NOT_READY");
  await assertReleasableCommit(checked.sha, githubToken, deps.fetchImpl);
  return checked;
}

async function guardedOrCancel(token, candidateId, check, fetchImpl) {
  try {
    return check();
  } catch (error) {
    if (error instanceof ProductionReleaseError && CANCEL_ON.test(error.code)) {
      const cancelled = await cancelDeployment(token, candidateId, fetchImpl);
      fail(error.code, [error.detail, cancelled].filter(Boolean).join(" "));
    }
    throw error;
  }
}

async function createDeployment(token, sha, projectId, fetchImpl) {
  const { url, body } = buildProductionDeploymentRequest(sha, projectId);
  const response = await fetchImpl(url, {
    method: "POST", headers: vercelHeaders(token), body: JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(30_000),
  });
  if (response.status !== 200 && response.status !== 201) fail("VERCEL_DEPLOY_CREATE_REJECTED", await vercelFailureDetail(response));
  const deployment = await response.json();
  return guardedOrCancel(token, deployment?.id, () => assertProductionDeployment(deployment, projectId, sha), fetchImpl);
}

async function waitForReady(token, sha, projectId, created, deps) {
  const deadline = deps.now() + READY_TIMEOUT_MS;
  const url = `${VERCEL_API_ORIGIN}/v13/deployments/${created.id}?slug=${VERCEL_SCOPE}`;
  while (true) {
    const response = await vercelReadWithRetry(url, token, { ...deps, deadline, exceptionCode: "VERCEL_DEPLOY_READ_FAILED" });
    if (response.status !== 200) fail("VERCEL_DEPLOY_READ_FAILED", await vercelFailureDetail(response));
    const deployment = await response.json();
    const checked = await guardedOrCancel(token, created.id, () => {
      const result = assertProductionDeployment(deployment, projectId, sha);
      if (result.id !== created.id || result.host !== created.host) fail("PRODUCTION_DEPLOY_RESPONSE_INVALID");
      return result;
    }, deps.fetchImpl);
    if (deployment.readyState === "READY") return checked;
    if (deployment.readyState === "ERROR" || deployment.readyState === "CANCELED") fail("VERCEL_DEPLOY_NOT_READY", `readyState=${deployment.readyState}`);
    if (deps.now() + READY_POLL_MS > deadline) fail("VERCEL_DEPLOY_READY_TIMEOUT");
    await deps.sleep(READY_POLL_MS);
  }
}

/**
 * Vercel's own generated URLs for one deployment (`celebrate-deal-<hash>-<scope>`
 * and the branch URL `celebrate-deal-<branch words>-<scope>`) sit behind
 * Deployment Protection. Anything else, such as `celebrate-deal.vercel.app` or a
 * custom domain, is a public Production domain.
 */
const GENERATED_DEPLOYMENT_ALIAS = new RegExp(`^celebrate-deal-[a-z0-9-]+-${VERCEL_SCOPE}\\.vercel\\.app$`, "u");

/** Counts the public domains on a deployment; entries of an unknown shape count as public. */
export function countPublicAliases(aliases) {
  return aliases.filter((entry) => typeof entry?.alias !== "string" || !GENERATED_DEPLOYMENT_ALIAS.test(entry.alias)).length;
}

async function assertNoAutoAssignedAlias(token, id, deps) {
  const response = await vercelRead(token, `/v2/deployments/${id}/aliases?slug=${VERCEL_SCOPE}`, deps, "PRODUCTION_DEPLOY_ALIASES_READ_FAILED");
  if (response.status !== 200) fail("PRODUCTION_DEPLOY_ALIASES_READ_FAILED", await vercelFailureDetail(response));
  const body = await response.json();
  const aliases = Array.isArray(body?.aliases) ? body.aliases : null;
  if (aliases === null) fail("PRODUCTION_DEPLOY_ALIASES_READ_FAILED");
  const publicAliases = countPublicAliases(aliases);
  if (publicAliases > 0) fail("PRODUCTION_DEPLOY_DOMAIN_AUTO_ASSIGNED", `aliases=${publicAliases}`);
}

/* ------------------------------------------------------------------ */
/* Smoke                                                                */
/* ------------------------------------------------------------------ */

async function fetchAlias(pathname, accept, fetchImpl) {
  try {
    return await fetchImpl(`https://${PRODUCTION_ALIAS_HOST}${pathname}`, {
      method: "GET", headers: { Accept: accept, "User-Agent": SMOKE_USER_AGENT }, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return fail("PRODUCTION_SMOKE_UNREACHABLE");
  }
}

/**
 * Cloudflare (orange-cloud proxy, O-7) answered instead of the app: a challenge
 * or a block for the runner. Says nothing about the deployment, so it gets its
 * own code (runbook: Cloudflare in front of the smoke).
 */
export function isEdgeChallenge(response) {
  const headers = response?.headers;
  if (!headers?.get || ![403, 429, 503].includes(response.status)) return false;
  if (headers.get("cf-mitigated")) return true;
  // Behind the orange cloud every response says `server: cloudflare`; Vercel's and the
  // app's own errors also carry Vercel headers, Cloudflare's challenge pages do not.
  if (headers.get("x-vercel-id") || headers.get("x-vercel-error")) return false;
  const type = headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return headers.get("server")?.toLowerCase() === "cloudflare" && type === "text/html";
}

/** /api/health body: JSON object, content type, declared and actual size bounded (same limits as the staging runner). */
export async function readBoundedHealthBody(response) {
  const invalid = () => fail("PRODUCTION_SMOKE_HEALTH_INVALID");
  const type = response.headers?.get?.("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const declared = response.headers?.get?.("content-length");
  const reader = response.body?.getReader?.();
  if (type !== "application/json" || !reader
    || (declared !== null && declared !== undefined && (!/^\d{1,10}$/u.test(declared) || Number(declared) > HEALTH_MAX_BYTES))) {
    await (reader ? reader.cancel() : response.body?.cancel?.())?.catch?.(() => undefined);
    invalid();
  }
  const chunks = [];
  let received = 0;
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      received += part.value.byteLength;
      if (received > HEALTH_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        invalid();
      }
      chunks.push(Buffer.from(part.value));
    }
  } catch {
    invalid();
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { invalid(); }
  if (body === null || typeof body !== "object" || Array.isArray(body)) invalid();
  return body;
}

async function refuseEdgeChallenge(response) {
  if (!isEdgeChallenge(response)) return;
  await response.body?.cancel?.().catch(() => undefined);
  fail("PRODUCTION_SMOKE_EDGE_CHALLENGED", `status=${response.status}`);
}

/**
 * /api/health through the alias: 200 JSON, ok, database ok. Production builds
 * report no deployment identity today (src/app/api/health/route.ts); when a
 * value is reported it must be this deployment's, so a later route change makes
 * the check strict without a script change.
 */
async function healthOnce(expected, fetchImpl) {
  const response = await fetchAlias("/api/health", "application/json", fetchImpl);
  await refuseEdgeChallenge(response);
  if (response.redirected === true || response.headers?.has?.("location") || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel?.().catch(() => undefined);
    fail("PRODUCTION_SMOKE_HEALTH_REDIRECTED");
  }
  if (response.status !== 200) {
    await response.body?.cancel?.().catch(() => undefined);
    fail("PRODUCTION_SMOKE_HEALTH_FAILED", `status=${response.status}`);
  }
  let body;
  try { body = await readBoundedHealthBody(response); } catch { fail("PRODUCTION_SMOKE_HEALTH_INVALID"); }
  if (body.ok !== true || body.database !== "ok") fail("PRODUCTION_SMOKE_HEALTH_DATABASE");
  const identity = body.deployment ?? {};
  const reported = [["commitSha", expected.sha], ["deploymentId", expected.id], ["vercelUrl", expected.host]]
    .filter(([key]) => identity[key] !== null && identity[key] !== undefined);
  for (const [key, value] of reported) {
    if (String(identity[key]).toLowerCase() !== String(value).toLowerCase()) fail("PRODUCTION_SMOKE_IDENTITY_MISMATCH", `field=${key}`);
  }
  return reported.length === 3 ? "VERIFIED" : "NOT_REPORTED";
}

async function loginPage(fetchImpl) {
  const response = await fetchAlias(SMOKE_PAGE, "text/html", fetchImpl);
  await refuseEdgeChallenge(response);
  const type = response.headers?.get?.("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  await response.body?.cancel?.().catch(() => undefined);
  if (response.status !== 200 || type !== "text/html") fail("PRODUCTION_SMOKE_PAGE_FAILED", `status=${response.status}`);
}

/** Polls /api/health for up to 3 minutes, then /login once. Returns the identity verdict. */
export async function smokeAlias(expected, deps) {
  const identity = await pollUntil(() => healthOnce(expected, deps.fetchImpl), {
    timeoutMs: SMOKE_TIMEOUT_MS, intervalMs: SMOKE_POLL_MS, sleep: deps.sleep, now: deps.now,
  });
  await loginPage(deps.fetchImpl);
  return identity;
}

/** Moves the alias and proves the alias record names `target` (Vercel read-back), then smokes. */
async function moveAndSmoke(token, target, projectId, deps) {
  try {
    await assignAlias(token, { id: target.id }, deps, aliasBinding(projectId));
  } catch (error) {
    fail("PRODUCTION_ALIAS_MOVE_FAILED", fixedCode(error));
  }
  return smokeAlias(target, deps);
}

/* ------------------------------------------------------------------ */
/* deploy                                                               */
/* ------------------------------------------------------------------ */

function parseAliasMode(value) {
  if (!ALIAS_MODES.includes(value)) fail("PRODUCTION_ALIAS_MODE_INVALID");
  return value;
}

/** Never moved back to: the 07-24 build, a deployment before the floor or of unknown age. */
export const revertForbidden = (deployment, floor) => FORBIDDEN_DEPLOYMENT_IDS.includes(deployment.id)
  || !Number.isFinite(floor) || deployment.createdAt === null || deployment.createdAt < floor;

/**
 * The deployment the alias serves must be one a failed switch may move back to.
 * When it is not (the 07-24 build, no #485, older than the floor), that is an
 * incident for the owner, not something a deploy run should build on.
 */
async function assertAliasServesReleasable(current, floor, githubToken, fetchImpl) {
  if (FORBIDDEN_DEPLOYMENT_IDS.includes(current.id)) fail("PRODUCTION_ALIAS_SERVES_FORBIDDEN_BUILD", "reason=FORBIDDEN_ID");
  if (revertForbidden(current, floor)) fail("PRODUCTION_ALIAS_SERVES_FORBIDDEN_BUILD", "reason=BEFORE_FLOOR");
  try {
    await assertReleasableCommit(current.sha, githubToken, fetchImpl);
  } catch (error) {
    fail("PRODUCTION_ALIAS_SERVES_FORBIDDEN_BUILD", `reason=${fixedCode(error)}`);
  }
}

/**
 * In switch mode: the alias must exist, serve a deployment a failed switch may
 * move back to, and the new commit must not be older than what it serves.
 */
async function previousForDeploy(tokens, sha, projectId, floor, deps, report) {
  const currentId = await readAliasCurrent(tokens.vercel, projectId, deps);
  if (currentId === null) fail("PRODUCTION_ALIAS_NOT_PUBLISHED");
  const current = await describeCurrent(tokens.vercel, currentId, deps);
  // Recorded before it is judged, under its own key: never offered as a rollback target.
  report.record({ aliasServing: { deploymentId: current.id, sha: current.sha, createdAtUtc: isoOrNull(current.createdAt) } });
  if (current.sha === null) fail("PRODUCTION_ALIAS_CURRENT_UNKNOWN");
  await assertAliasServesReleasable(current, floor, tokens.github, deps.fetchImpl);
  const direction = await commitDirection(current.sha, sha, tokens.github, deps.fetchImpl);
  if (direction === "behind") fail("PRODUCTION_DEPLOY_OLDER_THAN_ALIAS");
  if (direction !== "forward") fail("PRODUCTION_ALIAS_NOT_ANCESTOR");
  return current;
}

/** In skip mode: only records what the alias serves (null before cutover S11); nothing is checked or moved. */
async function aliasBeforeSkip(tokens, projectId, deps) {
  const currentId = await readAliasCurrent(tokens.vercel, projectId, deps);
  return currentId === null ? null : describeCurrent(tokens.vercel, currentId, deps);
}

/** Where the fixed alias points now, as a receipt label; UNKNOWN when it cannot be read. */
async function observeAlias(tokens, projectId, deps, { newId, previousId }) {
  try {
    const now = await readAliasCurrent(tokens.vercel, projectId, deps);
    if (now === null) return "NOT_PUBLISHED";
    if (now === newId) return "NEW_DEPLOYMENT";
    return now === previousId ? "UNCHANGED" : "OTHER_DEPLOYMENT";
  } catch {
    return "UNKNOWN";
  }
}

/** After a failed switch: put the alias back on the deployment it served before, and say whether that worked. */
async function revertAlias(tokens, previous, projectId, deps, floor) {
  // Defence in depth: previousForDeploy already refused these before anything was built.
  if (revertForbidden(previous, floor)) return "REVERT_REFUSED";
  try {
    const now = await readAliasCurrent(tokens.vercel, projectId, deps);
    if (now === previous.id) return "ALIAS_NOT_MOVED";
    await assignAlias(tokens.vercel, { id: previous.id }, deps, aliasBinding(projectId));
    try {
      await pollUntil(() => healthOnce(previous, deps.fetchImpl), {
        timeoutMs: SMOKE_TIMEOUT_MS, intervalMs: SMOKE_POLL_MS, sleep: deps.sleep, now: deps.now,
      });
      return "REVERTED";
    } catch {
      return "REVERTED_SMOKE_FAILED";
    }
  } catch {
    return "REVERT_FAILED";
  }
}

/**
 * deploy. `report.record(patch)` merges into the receipt and rewrites the
 * receipt and summary at once, so the previous deployment id is on disk before
 * the alias moves. Returns the receipt fields of a finished run.
 */
/** The deployment the alias served before this run, written to disk before anything is built. */
async function recordPrevious(tokens, sha, projectId, aliasMode, floor, deps, report) {
  // Read before building: a switch that cannot happen should not cost a Production build.
  const previous = aliasMode === "switch"
    ? await previousForDeploy(tokens, sha, projectId, floor, deps, report)
    : await aliasBeforeSkip(tokens, projectId, deps);
  if (previous === null) report.record({ aliasPublished: false });
  else report.record({ previous: { deploymentId: previous.id, sha: previous.sha, host: previous.host, checked: aliasMode === "switch" } });
  return previous;
}

/** Vercel gave the new deployment a public domain itself: record where the fixed alias ended up, then fail. */
async function assertNoPublicDomain(tokens, ready, previous, projectId, deps, report) {
  try {
    await assertNoAutoAssignedAlias(tokens.vercel, ready.id, deps);
  } catch (error) {
    if (error?.code === "PRODUCTION_DEPLOY_DOMAIN_AUTO_ASSIGNED") {
      const finalAlias = await observeAlias(tokens, projectId, deps, { newId: ready.id, previousId: previous?.id ?? null });
      report.record({ autoAssignedDomains: Number(String(error.detail).replace("aliases=", "")) || null, finalAlias });
    }
    throw error;
  }
}

async function switchAlias(tokens, ready, previous, projectId, floor, deps, report) {
  // Nothing else may have moved the alias while the build ran.
  if (await readAliasCurrent(tokens.vercel, projectId, deps) !== previous.id) fail("PRODUCTION_ALIAS_CHANGED_DURING_DEPLOY");
  const mark = deps.now();
  try {
    const identity = await moveAndSmoke(tokens.vercel, ready, projectId, deps);
    report.record({ smoke: { identity }, timings: { switchAndSmoke: seconds(deps.now() - mark) } });
    return { result: "DEPLOYED_ALIAS_SWITCHED", finalAlias: "NEW_DEPLOYMENT" };
  } catch (error) {
    const reverted = await revertAlias(tokens, previous, projectId, deps, floor);
    const finalAlias = reverted === "REVERT_FAILED" || reverted === "REVERT_REFUSED"
      ? await observeAlias(tokens, projectId, deps, { newId: ready.id, previousId: previous.id })
      : "PREVIOUS_DEPLOYMENT";
    report.record({ finalAlias, revert: reverted });
    return fail(fixedCode(error), [error?.detail, `revert=${reverted}`].filter(Boolean).join(" "));
  }
}

export async function runDeploy(env, deps = {}, report = { record: () => {} }) {
  const d = { fetchImpl: fetch, sleep: realSleep, now: Date.now, ...deps };
  const sha = String(env.SOURCE_SHA ?? "");
  const ref = productionDeployRef(sha);
  const aliasMode = parseAliasMode(env.ALIAS_MODE);
  const tokens = {
    vercel: requireValue(env[DEPLOY_TOKEN_SECRET], "BLOCKED_PRODUCTION_DEPLOY_TOKEN_MISSING"),
    github: requireValue(env.GITHUB_TOKEN, "PRODUCTION_GITHUB_TOKEN_MISSING"),
  };
  // Only a switch can move the alias back to an older deployment; skip (cutover S7/S8) runs before the floor exists.
  const floor = aliasMode === "switch" ? parseRollbackFloor(env[ROLLBACK_FLOOR_VARIABLE], d.now()) : null;
  report.record({ sha, ref, aliasMode });
  const projectId = await resolveProductionProject(tokens.vercel, env, d);
  if (await readDeployRef(tokens.github, ref, d.fetchImpl) !== sha) fail("PRODUCTION_DEPLOY_REF_MISSING");
  await assertReleasableCommit(sha, tokens.github, d.fetchImpl);
  const previous = await recordPrevious(tokens, sha, projectId, aliasMode, floor, d, report);

  const mark = d.now();
  const created = await createDeployment(tokens.vercel, sha, projectId, d.fetchImpl);
  report.record({ deployment: { deploymentId: created.id, host: created.host, readyState: "BUILDING" } });
  const ready = await waitForReady(tokens.vercel, sha, projectId, created, d);
  report.record({ deployment: { createdAtUtc: isoOrNull(ready.createdAt) } });
  await assertNoPublicDomain(tokens, ready, previous, projectId, d, report);
  report.record({ deployment: { deploymentId: ready.id, host: ready.host, readyState: "READY" }, timings: { build: seconds(d.now() - mark) } });
  if (aliasMode === "skip") return { result: "DEPLOYED_ALIAS_SKIPPED", finalAlias: "UNCHANGED" };
  return switchAlias(tokens, ready, previous, projectId, floor, d, report);
}

/* ------------------------------------------------------------------ */
/* rollback                                                             */
/* ------------------------------------------------------------------ */

function parseRollbackTarget(value) {
  const target = String(value ?? "").trim();
  if (target === "previous" || DEPLOYMENT_ID.test(target)) return target;
  return fail("PRODUCTION_ROLLBACK_TARGET_INVALID");
}

async function listOlderDeployments(token, projectId, before, deps) {
  const query = new URLSearchParams({ projectId, target: "production", state: "READY", limit: "100", until: String(before), slug: VERCEL_SCOPE });
  const response = await vercelRead(token, `/v6/deployments?${query}`, deps, "PRODUCTION_DEPLOYMENT_LIST_FAILED");
  if (response.status !== 200) fail("PRODUCTION_DEPLOYMENT_LIST_FAILED", await vercelFailureDetail(response));
  const body = await response.json();
  const items = Array.isArray(body?.deployments) ? body.deployments : [];
  return items
    .map((item) => ({ id: item?.uid ?? item?.id, created: Number(item?.created ?? item?.createdAt) }))
    .filter((item) => DEPLOYMENT_ID.test(String(item.id ?? "")) && Number.isFinite(item.created) && item.created < before)
    .sort((a, b) => b.created - a.created);
}

/** `previous`: the newest eligible deployment created before the one the alias serves now. */
async function resolvePrevious(tokens, current, projectId, floor, deps) {
  if (current.createdAt === null) fail("PRODUCTION_ALIAS_CURRENT_UNKNOWN");
  const older = (await listOlderDeployments(tokens.vercel, projectId, current.createdAt, deps)).filter((item) => item.id !== current.id);
  // Newest first: once one is before the floor, so is every later one.
  const nearOrAfterFloor = older.filter((item) => item.created >= floor - FLOOR_LIST_TOLERANCE_MS);
  const candidates = nearOrAfterFloor.slice(0, MAX_PREVIOUS_CANDIDATES);
  const beforeFloor = older.length - nearOrAfterFloor.length;
  let skipped = 0;
  for (const candidate of candidates) {
    try {
      return { target: await eligibleDeployment(tokens.vercel, candidate.id, projectId, tokens.github, deps, floor), skipped };
    } catch (error) {
      if (!(error instanceof ProductionReleaseError) || !/^PRODUCTION_(?:TARGET_NOT_|TARGET_BEFORE_FLOOR|SOURCE_|DEPLOY_GUARD_FORBIDDEN)/u.test(error.code)) throw error;
      skipped += 1;
    }
  }
  return fail("PRODUCTION_ROLLBACK_NO_PREVIOUS", `skipped=${skipped} beforeFloor=${beforeFloor}`);
}

/**
 * rollback. Moves the alias to the target and smokes it; when the alias is
 * already there it only smokes (safe to re-run with the same deployment id).
 * A failed smoke is reported, not undone: the deployment the alias left was the
 * one being rolled back from.
 */
export async function runRollback(env, deps = {}, report = { record: () => {} }) {
  const d = { fetchImpl: fetch, sleep: realSleep, now: Date.now, ...deps };
  const requested = parseRollbackTarget(env.ROLLBACK_TARGET);
  const tokens = {
    vercel: requireValue(env[DEPLOY_TOKEN_SECRET], "BLOCKED_PRODUCTION_DEPLOY_TOKEN_MISSING"),
    github: requireValue(env.GITHUB_TOKEN, "PRODUCTION_GITHUB_TOKEN_MISSING"),
  };
  const floor = parseRollbackFloor(env[ROLLBACK_FLOOR_VARIABLE], d.now());
  report.record({ requested, notBeforeUtc: isoOrNull(floor) });
  const projectId = await resolveProductionProject(tokens.vercel, env, d);
  const currentId = await readAliasCurrent(tokens.vercel, projectId, d);
  if (currentId === null) fail("PRODUCTION_ALIAS_NOT_PUBLISHED");
  const current = await describeCurrent(tokens.vercel, currentId, d);
  report.record({ aliasBefore: { deploymentId: current.id, sha: current.sha, host: current.host } });

  const resolved = requested === "previous"
    ? await resolvePrevious(tokens, current, projectId, floor, d)
    : { target: await eligibleDeployment(tokens.vercel, requested, projectId, tokens.github, d, floor), skipped: 0 };
  const { target } = resolved;
  report.record({ target: { deploymentId: target.id, host: target.host, sha: target.sha, createdAtUtc: isoOrNull(target.createdAt) }, skippedCandidates: resolved.skipped });

  const mark = d.now();
  const alreadyThere = target.id === current.id;
  try {
    const identity = alreadyThere ? await smokeAlias(target, d) : await moveAndSmoke(tokens.vercel, target, projectId, d);
    report.record({ smoke: { identity }, timings: { switchAndSmoke: seconds(d.now() - mark) } });
    return { result: alreadyThere ? "ALREADY_ON_TARGET" : "ROLLED_BACK", finalAlias: "TARGET" };
  } catch (error) {
    let finalAlias = "UNKNOWN";
    try {
      const now = await readAliasCurrent(tokens.vercel, projectId, d);
      finalAlias = now === target.id ? "TARGET" : now === current.id ? "UNCHANGED" : "OTHER_DEPLOYMENT";
    } catch { /* stays UNKNOWN */ }
    report.record({ finalAlias });
    return fail(fixedCode(error), error?.detail ?? "");
  }
}

/* ------------------------------------------------------------------ */
/* Receipts, summaries, CLI                                             */
/* ------------------------------------------------------------------ */

function mergeReceipt(receipt, patch) {
  for (const [key, value] of Object.entries(patch)) {
    receipt[key] = value && typeof value === "object" && !Array.isArray(value) && receipt[key] && typeof receipt[key] === "object"
      ? { ...receipt[key], ...value }
      : value;
  }
  return receipt;
}

const FINAL_ALIAS_TEXT = {
  UNCHANGED: "沒有變更",
  NEW_DEPLOYMENT: "新部署",
  PREVIOUS_DEPLOYMENT: "已自動切回切換前的部署",
  NOT_PUBLISHED: "固定網址尚未公開（Vercel 找不到它）",
  TARGET: "回滾目標",
  OTHER_DEPLOYMENT: "其他部署（請人工確認）",
  UNKNOWN: "**無法確認**：照 runbook「固定網址狀態不明」處理",
};

const IDENTITY_TEXT = {
  VERIFIED: "`/api/health` 回報的 commit 與部署和預期相同",
  NOT_REPORTED: "正式站 `/api/health` 不回報部署身分；以 Vercel 回讀固定網址指向的部署 ID 為準",
};

function previousText(receipt) {
  const prev = receipt.previous;
  if (prev) return `\`${prev.deploymentId}\`（commit \`${prev.sha ?? "—"}\`）${prev.checked ? "" : "（skip 模式只記錄，沒有檢查能不能回滾）"}`;
  return receipt.aliasPublished === false ? "—（固定網址尚未公開）" : "—（尚未讀到）";
}

function deploymentText(deployment) {
  if (!deployment) return "—";
  const created = deployment.createdAtUtc ? `，建立時間 \`${deployment.createdAtUtc}\`` : "";
  return `\`${deployment.deploymentId}\` https://${deployment.host}（${deployment.readyState}${created}）`;
}

export function deploySummary(receipt) {
  const prev = receipt.previous;
  return [
    "## 正式站部署",
    "",
    `- 結果：**${receipt.result}**${receipt.failure ? `（\`${receipt.failure}\`）` : ""}`,
    `- commit：\`${receipt.sha ?? "—"}\`（分支 \`${receipt.ref ?? "—"}\`）；固定網址模式：\`${receipt.aliasMode ?? "—"}\``,
    `- **切換前固定網址指向（回滾用）**：${previousText(receipt)}`,
    receipt.aliasServing && !prev ? `- 固定網址目前指向（只供查詢，**不是**回滾建議）：\`${receipt.aliasServing.deploymentId}\`（commit \`${receipt.aliasServing.sha ?? "—"}\`，建立時間 \`${receipt.aliasServing.createdAtUtc ?? "—"}\`）` : null,
    `- 新部署：${deploymentText(receipt.deployment)}`,
    receipt.autoAssignedDomains ? `- **Vercel 自己把 ${receipt.autoAssignedDomains} 個公開網域掛到新部署**：照 runbook 3.3 \`PRODUCTION_DEPLOY_DOMAIN_AUTO_ASSIGNED\` 立刻處理` : null,
    `- smoke：${receipt.smoke ? IDENTITY_TEXT[receipt.smoke.identity] ?? receipt.smoke.identity : "—"}`,
    `- 結束時固定網址 https://${PRODUCTION_ALIAS_HOST} 指向：${FINAL_ALIAS_TEXT[receipt.finalAlias] ?? receipt.finalAlias ?? "—"}${receipt.revert ? `（自動切回：\`${receipt.revert}\`）` : ""}`,
    prev?.checked ? `- 需要回滾時：Actions → Production rollback → \`target=${prev.deploymentId}\`` : null,
    "",
  ].filter((line) => line !== null).join("\n");
}

export function rollbackSummary(receipt) {
  return [
    "## 正式站程式回滾",
    "",
    `- 結果：**${receipt.result}**${receipt.failure ? `（\`${receipt.failure}\`）` : ""}`,
    `- 要求的目標：\`${receipt.requested ?? "—"}\`；最早可回滾時間（\`${ROLLBACK_FLOOR_VARIABLE}\`）：\`${receipt.notBeforeUtc ?? "—"}\``,
    `- 回滾前固定網址指向：${receipt.aliasBefore ? `\`${receipt.aliasBefore.deploymentId}\`（commit \`${receipt.aliasBefore.sha ?? "—"}\`）` : "—"}`,
    `- 回滾目標：${receipt.target ? `\`${receipt.target.deploymentId}\`（commit \`${receipt.target.sha}\`）` : "—"}`,
    `- smoke：${receipt.smoke ? IDENTITY_TEXT[receipt.smoke.identity] ?? receipt.smoke.identity : "—"}`,
    `- 結束時固定網址指向：${FINAL_ALIAS_TEXT[receipt.finalAlias] ?? receipt.finalAlias ?? "—"}`,
    receipt.target ? `- 要重跑這次回滾：\`target=${receipt.target.deploymentId}\`（不要再用 \`previous\`，那會再往前一版）` : "",
    "- 資料庫沒有回滾；需要資料庫回到備份時見 runbook，由 owner 處理。",
    "",
  ].join("\n");
}

/** Writes the receipt (overwritten on every record) and the summary block under RUNNER_TEMP. */
export function fileReport(env, name, receipt, summarize) {
  const directory = path.join(env.RUNNER_TEMP || os.tmpdir(), RECEIPT_DIRECTORY);
  const write = () => {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(directory, name), `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  };
  const summary = (text) => {
    if (typeof env.GITHUB_STEP_SUMMARY === "string" && env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, text);
  };
  // Written the moment it is known, before the alias moves: a run cancelled mid-switch still shows it.
  const before = (label, value) => {
    console.log(`${label} ${value.deploymentId} ${value.sha ?? "unknown"}`);
    const hint = value.checked === false ? "skip 模式只記錄，沒有檢查它能不能回滾。" : "需要回滾時用這個部署 ID。";
    summary(`> 固定網址切換前指向 \`${value.deploymentId}\`（commit \`${value.sha ?? "unknown"}\`）。${hint}\n\n`);
  };
  return {
    record(patch) {
      mergeReceipt(receipt, patch);
      write();
      if (patch.previous) before("PRODUCTION_PREVIOUS_DEPLOYMENT", patch.previous);
      if (patch.aliasBefore) before("PRODUCTION_ALIAS_BEFORE", patch.aliasBefore);
    },
    finish(patch) {
      mergeReceipt(receipt, { ...patch, finishedAtUtc: new Date().toISOString() });
      write();
      summary(summarize(receipt));
    },
  };
}

function newReceipt(schemaVersion, env) {
  return {
    schemaVersion,
    result: "FAILED",
    failure: null,
    runId: /^[1-9]\d{0,19}$/u.test(env.GITHUB_RUN_ID ?? "") ? env.GITHUB_RUN_ID : null,
    alias: PRODUCTION_ALIAS_HOST,
    startedAtUtc: new Date().toISOString(),
    finishedAtUtc: null,
    timings: {},
  };
}

function appendOutput(env, text) {
  if (typeof env.GITHUB_OUTPUT === "string" && env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, text);
}

async function runRecorded(env, command) {
  const deploy = command === "deploy";
  const receipt = newReceipt(deploy ? DEPLOY_RECEIPT_SCHEMA : ROLLBACK_RECEIPT_SCHEMA, env);
  const report = fileReport(env, deploy ? DEPLOY_RECEIPT_NAME : ROLLBACK_RECEIPT_NAME, receipt, deploy ? deploySummary : rollbackSummary);
  report.record({});
  try {
    const outcome = deploy ? await runDeploy(env, {}, report) : await runRollback(env, {}, report);
    report.finish(outcome);
    console.log(`PRODUCTION_${deploy ? "DEPLOY" : "ROLLBACK"}_DONE ${outcome.result}`);
    return 0;
  } catch (error) {
    const failure = [fixedCode(error), error?.detail].filter(Boolean).join(" ");
    // Every path that moves the alias records finalAlias itself; a failure before that left it alone.
    report.finish({ result: "FAILED", failure, finalAlias: receipt.finalAlias ?? "UNCHANGED" });
    throw error;
  }
}

async function main() {
  const env = process.env;
  try {
    const command = assertCommandLine(process.argv.slice(2));
    if (command === "preflight") {
      const result = await runPreflight(env);
      appendOutput(env, `sha=${result.sha}\n`);
      console.log(`PRODUCTION_PREFLIGHT_OK sha=${result.sha} ref=${result.ref}`);
      return;
    }
    if (command === "create-ref") {
      const result = await runCreateRef(env);
      console.log(`PRODUCTION_DEPLOY_REF_READY ref=${result.ref} created=${result.created}`);
      return;
    }
    await runRecorded(env, command);
  } catch (error) {
    const code = fixedCode(error);
    const detail = typeof error?.detail === "string" && error.detail ? ` (${error.detail.replace(/[^A-Za-z0-9_=. -]/gu, "")})` : "";
    if (code === "BLOCKED_PRODUCTION_ROLLBACK_FLOOR_MISSING") {
      console.log(`::error title=BLOCKED: ${code}::Set ${ROLLBACK_FLOOR_VARIABLE} (variable, UTC ISO 8601, cutover S8) in the "production" environment before any switch or rollback. Nothing was deployed or moved. See docs/runbooks/production-deploy-rollback.md.`);
    } else if (code.startsWith("BLOCKED_")) {
      console.log(`::error title=BLOCKED: ${code}::Set ${DEPLOY_TOKEN_SECRET} (secret) and ${PROJECT_ID_VARIABLE} (variable) in the "production" environment. Nothing was deployed or moved. See docs/runbooks/production-deploy-rollback.md.`);
    } else {
      console.log(`::error title=Production release failed::${code}${detail}`);
    }
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
