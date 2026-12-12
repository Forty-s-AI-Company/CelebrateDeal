import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  STAGING_ALIAS_HOST,
  verifyAliasAttestation,
  verifyDeployment,
  verifyShaOnProtectedMaster,
} from "./secure-staging-runner.mjs";

// Deploys protected master to the fixed staging Vercel project after every merge and points the
// fixed staging alias at it (.github/workflows/staging-auto-deploy.yml). The repository is private
// on GitHub Team, so the merge queue (gh-readonly-queue/* branches, which Vercel's Git integration
// used to deploy) no longer runs and vercel.json keeps Git deploys of master off.
//
// The deployment is a Vercel Preview of the `celebrate-deal-staging` project built from a
// `staging-deploy/<sha8>` branch that points at the exact master commit. Using the branch (never
// `master`) keeps it a Preview: master is that project's production branch. Vercel's GitHub app
// then records the deployment as vercel[bot] in "Preview – celebrate-deal-staging" with the full
// sha as ref, which is the record the secure staging lineage gate already accepts.
//
// Production can never be the target: the request is built from fixed constants, re-checked by
// assertStagingOnlyDeploymentRequest before it is sent, and every Vercel answer is re-checked by
// assertStagingDeployment before it is polled or aliased (a deployment that fails that check is
// cancelled). The alias only ever moves forward: the deploy is skipped when master has moved on,
// and the alias is left alone unless its current commit is an ancestor of (or equal to) this one.
// Output is fixed codes, the deployment id and its host; no token and no raw provider response.

export const GITHUB_REPOSITORY = "Forty-s-AI-Company/CelebrateDeal";
export const GITHUB_REPOSITORY_ID = 1293210288;
export const VERCEL_SCOPE = "a25814740s-projects";
export const VERCEL_STAGING_PROJECT = "celebrate-deal-staging";
export const VERCEL_STAGING_PROJECT_ID = "prj_3d4ib8cXrF3f3HsqdSwfabpBWvZn";
// Never a valid target for this script; named so the guard can say why it refused.
export const VERCEL_PRODUCTION_PROJECT = "celebrate-deal";
export const DEPLOY_REF_PREFIX = "staging-deploy/";
export const DEPLOY_TOKEN_SECRET = "VERCEL_STAGING_DEPLOY_TOKEN";
export const DEPLOY_ENVIRONMENT = "staging-auto-deploy";
// Branches kept after a run: the newest by master history. Older ones are deleted; their Vercel
// deployments and GitHub deployment records stay, since both are keyed by sha, not by branch.
export const KEEP_DEPLOY_REFS = 10;
export const MAX_PRUNE_PER_RUN = 25;

const GITHUB_API_ORIGIN = "https://api.github.com";
export const VERCEL_API_ORIGIN = "https://api.vercel.com";
export const VERCEL_CREATE_DEPLOYMENT_URL = `${VERCEL_API_ORIGIN}/v13/deployments?slug=${VERCEL_SCOPE}`;
const SAFE_SHA = /^[0-9a-f]{40}$/u;
const DEPLOY_REF = /^staging-deploy\/[0-9a-f]{8}$/u;
const DEPLOY_REF_FULL = /^refs\/heads\/staging-deploy\/([0-9a-f]{8})$/u;
const DEPLOYMENT_ID = /^dpl_[A-Za-z0-9]{1,64}$/u;
const STAGING_PREVIEW_HOST = /^celebrate-deal-staging-[a-z0-9](?:[a-z0-9-]{0,200}[a-z0-9])?\.vercel\.app$/u;
const VERCEL_ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/u;
const FORBIDDEN_ARGS = /^--(?:prod|production|target)(?:=.*)?$/u;
const REQUEST_KEYS = ["gitSource", "name", "project"];
const GIT_SOURCE_KEYS = ["ref", "repoId", "sha", "type"];
const COMMANDS = new Set(["preflight", "create-ref", "deploy", "prune"]);
// A Vercel answer that fails one of these checks is cancelled before anything else happens.
const CANCEL_ON = /^(?:STAGING_DEPLOY_GUARD_|STAGING_DEPLOY_RESPONSE_INVALID$|STAGING_DEPLOY_SOURCE_MISMATCH$)/u;

const READY_POLL_MS = 15_000;
const READY_TIMEOUT_MS = 40 * 60_000;
const VERCEL_READ_TIMEOUT_MS = 2 * 60_000;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 60_000;
const LINEAGE_POLL_MS = 15_000;
const LINEAGE_TIMEOUT_MS = 5 * 60_000;
const ATTESTATION_POLL_MS = 10_000;
const ATTESTATION_TIMEOUT_MS = 3 * 60_000;

export class StagingDeployError extends Error {
  constructor(code, detail = "") {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

const fail = (code, detail) => { throw new StagingDeployError(code, detail); };
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sortedKeys = (value) => Object.keys(value ?? {}).sort();
const sameKeys = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value)
  && JSON.stringify(sortedKeys(value)) === JSON.stringify([...keys].sort());
const fixedCode = (error) => String(error?.code ?? error?.message ?? "").replace(/[^A-Z0-9_]/gu, "");

export function stagingDeployRef(sha) {
  if (typeof sha !== "string" || !SAFE_SHA.test(sha)) fail("STAGING_DEPLOY_SHA_INVALID");
  return `${DEPLOY_REF_PREFIX}${sha.slice(0, 8)}`;
}

/** The CLI takes exactly one known command; production flags and any other argument are refused. */
export function assertCommandLine(args) {
  const list = Array.isArray(args) ? args.map(String) : [];
  if (list.some((arg) => FORBIDDEN_ARGS.test(arg))) fail("STAGING_DEPLOY_GUARD_PRODUCTION_FLAG");
  if (list.length !== 1 || !COMMANDS.has(list[0])) fail("STAGING_DEPLOY_COMMAND_INVALID");
  return list[0];
}

/** Refuses anything other than a Preview of the staging project from a staging-deploy/* branch. */
export function assertStagingOnlyDeploymentRequest({ url, body } = {}) {
  if (url !== VERCEL_CREATE_DEPLOYMENT_URL) fail("STAGING_DEPLOY_GUARD_URL");
  if (body === null || typeof body !== "object" || Array.isArray(body)) fail("STAGING_DEPLOY_GUARD_BODY");
  if (Object.hasOwn(body, "target")) {
    fail(body.target === "production" ? "STAGING_DEPLOY_GUARD_PRODUCTION_TARGET" : "STAGING_DEPLOY_GUARD_TARGET");
  }
  if (body.name === VERCEL_PRODUCTION_PROJECT || body.project === VERCEL_PRODUCTION_PROJECT) fail("STAGING_DEPLOY_GUARD_PRODUCTION_PROJECT");
  if (body.name !== VERCEL_STAGING_PROJECT || body.project !== VERCEL_STAGING_PROJECT_ID) fail("STAGING_DEPLOY_GUARD_PROJECT");
  if (!sameKeys(body, REQUEST_KEYS)) fail("STAGING_DEPLOY_GUARD_BODY");
  const source = body.gitSource;
  if (!sameKeys(source, GIT_SOURCE_KEYS)) fail("STAGING_DEPLOY_GUARD_GIT_SOURCE");
  if (source.type !== "github" || source.repoId !== GITHUB_REPOSITORY_ID) fail("STAGING_DEPLOY_GUARD_GIT_SOURCE");
  if (typeof source.ref !== "string" || !DEPLOY_REF.test(source.ref)) fail("STAGING_DEPLOY_GUARD_REF");
  if (source.ref !== stagingDeployRef(source.sha)) fail("STAGING_DEPLOY_GUARD_REF");
  return true;
}

export function buildStagingDeploymentRequest(sha) {
  const url = VERCEL_CREATE_DEPLOYMENT_URL;
  const body = {
    name: VERCEL_STAGING_PROJECT,
    project: VERCEL_STAGING_PROJECT_ID,
    gitSource: { type: "github", repoId: GITHUB_REPOSITORY_ID, ref: stagingDeployRef(sha), sha },
  };
  assertStagingOnlyDeploymentRequest({ url, body });
  return { url, body };
}

/** Checks a Vercel deployment object before the script polls, prints or aliases it. */
export function assertStagingDeployment(deployment, sha) {
  if (deployment === null || typeof deployment !== "object") fail("STAGING_DEPLOY_RESPONSE_INVALID");
  if (deployment.target === "production") fail("STAGING_DEPLOY_GUARD_PRODUCTION_TARGET");
  if (deployment.target !== null && deployment.target !== undefined) fail("STAGING_DEPLOY_GUARD_TARGET");
  if (!DEPLOYMENT_ID.test(String(deployment.id ?? ""))) fail("STAGING_DEPLOY_RESPONSE_INVALID");
  if (deployment.name !== VERCEL_STAGING_PROJECT) fail("STAGING_DEPLOY_GUARD_PROJECT");
  const projectId = deployment.projectId ?? deployment.project?.id;
  if (projectId !== VERCEL_STAGING_PROJECT_ID) fail("STAGING_DEPLOY_GUARD_PROJECT");
  if (deployment.project?.name !== undefined && deployment.project.name !== VERCEL_STAGING_PROJECT) fail("STAGING_DEPLOY_GUARD_PROJECT");
  if (!STAGING_PREVIEW_HOST.test(String(deployment.url ?? ""))) fail("STAGING_DEPLOY_RESPONSE_INVALID");
  const commitShas = [deployment.meta?.githubCommitSha, deployment.gitSource?.sha].filter((value) => value !== undefined);
  if (commitShas.length === 0) fail("STAGING_DEPLOY_SOURCE_MISMATCH");
  if (commitShas.some((value) => value !== sha)) fail("STAGING_DEPLOY_SOURCE_MISMATCH");
  const commitRef = deployment.meta?.githubCommitRef ?? deployment.gitSource?.ref;
  if (commitRef !== undefined && commitRef !== stagingDeployRef(sha)) fail("STAGING_DEPLOY_GUARD_REF");
  return { id: deployment.id, host: deployment.url };
}

export function githubHeaders(token) {
  return { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" };
}

export function vercelHeaders(token) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

export async function vercelFailureDetail(response) {
  let code = "";
  try {
    const body = await response.json();
    if (VERCEL_ERROR_CODE.test(String(body?.error?.code ?? ""))) code = ` code=${body.error.code}`;
  } catch { /* fixed detail only */ }
  return `status=${response.status}${code}`;
}

function requireToken(value, code) {
  if (typeof value !== "string" || value.length === 0) fail(code);
  return value;
}

const transientStatus = (status) => status === 429 || status >= 500;

/**
 * Idempotent Vercel reads only: retries 429, 5xx and network/timeout exceptions with doubling
 * backoff until `deadline`. Returns the last response (which may still be 429/5xx) or throws
 * `exceptionCode` when the last attempt itself threw.
 */
export async function vercelReadWithRetry(url, token, { fetchImpl, sleep, now, deadline, exceptionCode }) {
  let delay = RETRY_BASE_MS;
  while (true) {
    let response = null;
    try {
      response = await fetchImpl(url, { headers: vercelHeaders(token), redirect: "manual", signal: AbortSignal.timeout(15_000) });
    } catch {
      response = null;
    }
    if (response && !transientStatus(response.status)) return response;
    if (now() + delay > deadline) {
      if (response) return response;
      fail(exceptionCode);
    }
    await sleep(delay);
    delay = Math.min(delay * 2, RETRY_MAX_MS);
  }
}

async function readMasterHead(token, fetchImpl) {
  const response = await fetchImpl(`${GITHUB_API_ORIGIN}/repos/${GITHUB_REPOSITORY}/git/ref/heads/master`, {
    headers: githubHeaders(token), redirect: "manual", signal: AbortSignal.timeout(15_000),
  });
  if (response.status !== 200) fail("STAGING_DEPLOY_MASTER_READ_FAILED", `status=${response.status}`);
  const body = await response.json();
  const head = body?.object?.sha;
  if (!SAFE_SHA.test(String(head ?? ""))) fail("STAGING_DEPLOY_MASTER_READ_FAILED");
  return head;
}

async function readDeployRef(token, ref, fetchImpl) {
  const response = await fetchImpl(`${GITHUB_API_ORIGIN}/repos/${GITHUB_REPOSITORY}/git/ref/heads/${ref}`, {
    headers: githubHeaders(token), redirect: "manual", signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 404) return null;
  if (response.status !== 200) fail("STAGING_DEPLOY_REF_READ_FAILED", `status=${response.status}`);
  const body = await response.json();
  return typeof body?.object?.sha === "string" ? body.object.sha : "";
}

/**
 * Stops with BLOCKED when the deploy token secret is missing. Otherwise picks master's tip at this
 * moment (not necessarily the pushed commit: when master already moved on, the newest commit is
 * deployed) and proves it is on protected master. Later jobs deploy exactly that sha.
 */
export async function runPreflight(env, { fetchImpl = fetch } = {}) {
  if (env.HAS_DEPLOY_TOKEN !== "true") fail("BLOCKED_DEPLOY_TOKEN_MISSING");
  const token = requireToken(env.GITHUB_TOKEN, "STAGING_DEPLOY_GITHUB_TOKEN_MISSING");
  const head = await readMasterHead(token, fetchImpl);
  try {
    await verifyShaOnProtectedMaster(head, token, fetchImpl);
  } catch (error) {
    fail("STAGING_DEPLOY_NOT_ON_PROTECTED_MASTER", fixedCode(error));
  }
  return { sha: head, ref: stagingDeployRef(head), advanced: head !== env.SOURCE_SHA };
}

/** Creates refs/heads/staging-deploy/<sha8> at the exact sha; an existing ref must already match. */
export async function runCreateRef(env, { fetchImpl = fetch } = {}) {
  const sha = env.SOURCE_SHA;
  const ref = stagingDeployRef(sha);
  const token = requireToken(env.GITHUB_TOKEN, "STAGING_DEPLOY_GITHUB_TOKEN_MISSING");
  const response = await fetchImpl(`${GITHUB_API_ORIGIN}/repos/${GITHUB_REPOSITORY}/git/refs`, {
    method: "POST",
    headers: { ...githubHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify({ ref: `refs/heads/${ref}`, sha }),
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 201) return { ref, created: true };
  if (response.status !== 422) fail("STAGING_DEPLOY_REF_CREATE_FAILED", `status=${response.status}`);
  // 422: the ref already exists (a re-run). It is reused only when it points at the same commit.
  const existing = await readDeployRef(token, ref, fetchImpl);
  if (existing !== sha) fail("STAGING_DEPLOY_REF_CONFLICT");
  return { ref, created: false };
}

export async function pollUntil(task, { timeoutMs, intervalMs, sleep, now }) {
  const deadline = now() + timeoutMs;
  while (true) {
    try {
      return await task();
    } catch (error) {
      if (now() + intervalMs > deadline) throw error;
    }
    await sleep(intervalMs);
  }
}

/** Best effort; a failed cancel is reported as a fixed code next to the original refusal. */
export async function cancelDeployment(token, id, fetchImpl) {
  if (!DEPLOYMENT_ID.test(String(id ?? ""))) return "cancel=SKIPPED_NO_ID";
  try {
    const response = await fetchImpl(`${VERCEL_API_ORIGIN}/v12/deployments/${id}/cancel?slug=${VERCEL_SCOPE}`, {
      method: "PATCH", headers: vercelHeaders(token), redirect: "manual", signal: AbortSignal.timeout(15_000),
    });
    return response.status === 200 ? "cancel=OK" : `cancel=FAILED status=${response.status}`;
  } catch {
    return "cancel=FAILED_EXCEPTION";
  }
}

async function guardedOrCancel(token, candidateId, check, fetchImpl) {
  try {
    return check();
  } catch (error) {
    if (error instanceof StagingDeployError && CANCEL_ON.test(error.code)) {
      const cancelled = await cancelDeployment(token, candidateId, fetchImpl);
      fail(error.code, [error.detail, cancelled].filter(Boolean).join(" "));
    }
    throw error;
  }
}

async function createDeployment(token, sha, fetchImpl) {
  const { url, body } = buildStagingDeploymentRequest(sha);
  const response = await fetchImpl(url, {
    method: "POST", headers: vercelHeaders(token), body: JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(30_000),
  });
  if (response.status !== 200 && response.status !== 201) fail("VERCEL_DEPLOY_CREATE_REJECTED", await vercelFailureDetail(response));
  const deployment = await response.json();
  return guardedOrCancel(token, deployment?.id, () => assertStagingDeployment(deployment, sha), fetchImpl);
}

async function waitForReady(token, sha, created, { fetchImpl, sleep, now }) {
  const deadline = now() + READY_TIMEOUT_MS;
  const url = `${VERCEL_API_ORIGIN}/v13/deployments/${created.id}?slug=${VERCEL_SCOPE}`;
  while (true) {
    const response = await vercelReadWithRetry(url, token, { fetchImpl, sleep, now, deadline, exceptionCode: "VERCEL_DEPLOY_READ_FAILED" });
    if (response.status !== 200) fail("VERCEL_DEPLOY_READ_FAILED", await vercelFailureDetail(response));
    const deployment = await response.json();
    const checked = await guardedOrCancel(token, created.id, () => {
      const result = assertStagingDeployment(deployment, sha);
      if (result.id !== created.id || result.host !== created.host) fail("STAGING_DEPLOY_RESPONSE_INVALID");
      return result;
    }, fetchImpl);
    if (deployment.readyState === "READY") return checked;
    if (deployment.readyState === "ERROR" || deployment.readyState === "CANCELED") fail("VERCEL_DEPLOY_NOT_READY", `readyState=${deployment.readyState}`);
    if (now() + READY_POLL_MS > deadline) fail("VERCEL_DEPLOY_READY_TIMEOUT");
    await sleep(READY_POLL_MS);
  }
}

/**
 * The fixed host and the project it must belong to. Staging callers use the default; the
 * Production release script (scripts/production-deploy.mjs) passes its own binding.
 */
export const STAGING_ALIAS_BINDING = Object.freeze({ host: STAGING_ALIAS_HOST, projectId: VERCEL_STAGING_PROJECT_ID });

async function readAliasRecord(token, deps, binding = STAGING_ALIAS_BINDING) {
  const response = await vercelReadWithRetry(`${VERCEL_API_ORIGIN}/v4/aliases/${binding.host}?slug=${VERCEL_SCOPE}`, token, {
    ...deps, deadline: deps.now() + VERCEL_READ_TIMEOUT_MS, exceptionCode: "VERCEL_ALIAS_READ_FAILED",
  });
  if (response.status !== 200) fail("VERCEL_ALIAS_READ_FAILED", await vercelFailureDetail(response));
  return response.json();
}

/**
 * Where the alias points now, as a commit sha. Fails closed when the alias, its deployment or the
 * deployment's commit cannot be read: without that the alias could be moved backwards.
 */
export async function readAliasCommit(token, deps) {
  const alias = await readAliasRecord(token, deps);
  if (alias?.alias !== STAGING_ALIAS_HOST || alias.projectId !== VERCEL_STAGING_PROJECT_ID || alias.redirect || alias.deletedAt
    || !DEPLOYMENT_ID.test(String(alias.deploymentId ?? ""))) fail("STAGING_ALIAS_CURRENT_UNKNOWN");
  const response = await vercelReadWithRetry(`${VERCEL_API_ORIGIN}/v13/deployments/${alias.deploymentId}?slug=${VERCEL_SCOPE}`, token, {
    ...deps, deadline: deps.now() + VERCEL_READ_TIMEOUT_MS, exceptionCode: "STAGING_ALIAS_CURRENT_UNKNOWN",
  });
  if (response.status !== 200) fail("STAGING_ALIAS_CURRENT_UNKNOWN", await vercelFailureDetail(response));
  const deployment = await response.json();
  const commitSha = deployment?.meta?.githubCommitSha ?? deployment?.gitSource?.sha;
  if (!SAFE_SHA.test(String(commitSha ?? ""))) fail("STAGING_ALIAS_CURRENT_UNKNOWN");
  return { deploymentId: alias.deploymentId, sha: commitSha };
}

/** "forward" when `sha` equals or descends from the alias's commit, "behind" when the alias is newer. */
async function aliasDirection(currentSha, sha, githubToken, fetchImpl) {
  if (currentSha === sha) return "forward";
  const response = await fetchImpl(`${GITHUB_API_ORIGIN}/repos/${GITHUB_REPOSITORY}/compare/${currentSha}...${sha}`, {
    headers: githubHeaders(githubToken), redirect: "manual", signal: AbortSignal.timeout(15_000),
  });
  if (response.status !== 200) fail("STAGING_ALIAS_COMPARE_FAILED", `status=${response.status}`);
  const body = await response.json();
  if (body?.status === "ahead" && body.merge_base_commit?.sha === currentSha) return "forward";
  if (body?.status === "behind" && body.merge_base_commit?.sha === sha) return "behind";
  fail("STAGING_ALIAS_NOT_ANCESTOR", `status=${String(body?.status ?? "").replace(/[^a-z]/gu, "")}`);
}

export async function assignAlias(token, deployment, deps, binding = STAGING_ALIAS_BINDING) {
  const response = await deps.fetchImpl(`${VERCEL_API_ORIGIN}/v2/deployments/${deployment.id}/aliases?slug=${VERCEL_SCOPE}`, {
    method: "POST", headers: vercelHeaders(token), body: JSON.stringify({ alias: binding.host }), redirect: "manual", signal: AbortSignal.timeout(30_000),
  });
  if (response.status !== 200 && response.status !== 201) fail("VERCEL_ALIAS_ASSIGN_REJECTED", await vercelFailureDetail(response));
  const body = await response.json();
  if (body?.alias !== binding.host) fail("VERCEL_ALIAS_ASSIGN_INVALID");
  const alias = await readAliasRecord(token, deps, binding);
  if (alias?.alias !== binding.host || alias.deploymentId !== deployment.id || alias.projectId !== binding.projectId
    || alias.redirect || alias.deletedAt) fail("VERCEL_ALIAS_BINDING_MISMATCH");
  return { alias: binding.host, deploymentId: deployment.id };
}

/**
 * Builds a staging Preview of `sha` from its existing staging-deploy/<sha8> branch, waits for READY
 * and proves lineage (the vercel[bot] GitHub record binds sha to the host and the sha is protected
 * master or one of its ancestors). Never touches the alias. runDeploy uses it for master's tip; the
 * release rehearsal (scripts/staging-release-rehearsal.mjs rollback-build) uses it for an older
 * master commit it rolls the alias back to.
 */
export async function buildStagingPreview(sha, { vercelToken, githubToken }, { fetchImpl = fetch, sleep = realSleep, now = Date.now } = {}) {
  const ref = stagingDeployRef(sha);
  requireToken(vercelToken, "BLOCKED_DEPLOY_TOKEN_MISSING");
  requireToken(githubToken, "STAGING_DEPLOY_GITHUB_TOKEN_MISSING");
  const deps = { fetchImpl, sleep, now };
  if (await readDeployRef(githubToken, ref, fetchImpl) !== sha) fail("STAGING_DEPLOY_REF_MISSING");

  const created = await createDeployment(vercelToken, sha, fetchImpl);
  const ready = await waitForReady(vercelToken, sha, created, deps);

  const lineageSource = { GITHUB_TOKEN: githubToken, CELEBRATEDEAL_SOURCE_SHA: sha, CELEBRATEDEAL_DEPLOYMENT_HOST: ready.host };
  try {
    await pollUntil(() => verifyDeployment(lineageSource, fetchImpl), { timeoutMs: LINEAGE_TIMEOUT_MS, intervalMs: LINEAGE_POLL_MS, sleep, now });
  } catch (error) {
    fail("STAGING_DEPLOY_LINEAGE_UNVERIFIED", fixedCode(error));
  }
  try {
    await verifyShaOnProtectedMaster(sha, githubToken, fetchImpl);
  } catch (error) {
    fail("STAGING_DEPLOY_NOT_ON_PROTECTED_MASTER", fixedCode(error));
  }
  return { sha, ref, deploymentId: ready.id, deploymentHost: ready.host };
}

/**
 * Deploy, wait for READY, prove lineage (buildStagingPreview), then move the alias forward only,
 * then prove the alias serves this deployment. Returns `skipped` (nothing deployed) or
 * `aliasSkipped` (deployed, alias untouched) when master or the alias has already moved past this sha.
 */
export async function runDeploy(env, { fetchImpl = fetch, sleep = realSleep, now = Date.now } = {}) {
  const sha = env.SOURCE_SHA;
  const ref = stagingDeployRef(sha);
  const vercelToken = requireToken(env[DEPLOY_TOKEN_SECRET], "BLOCKED_DEPLOY_TOKEN_MISSING");
  const githubToken = requireToken(env.GITHUB_TOKEN, "STAGING_DEPLOY_GITHUB_TOKEN_MISSING");
  const deps = { fetchImpl, sleep, now };

  // "Re-run failed jobs" reruns only this job with the old sha: once master moved on, the newer
  // run owns the deploy and this one must not build or alias anything.
  if (await readMasterHead(githubToken, fetchImpl) !== sha) return { sha, ref, skipped: "MASTER_ADVANCED_BEFORE_DEPLOY" };
  const deployed = await buildStagingPreview(sha, { vercelToken, githubToken }, deps);
  const ready = { id: deployed.deploymentId, host: deployed.deploymentHost };

  // The build takes minutes; master may have moved on meanwhile. Re-check right before the alias.
  if (await readMasterHead(githubToken, fetchImpl) !== sha) return { ...deployed, aliasSkipped: "MASTER_ADVANCED_BEFORE_ALIAS" };
  const current = await readAliasCommit(vercelToken, deps);
  if (await aliasDirection(current.sha, sha, githubToken, fetchImpl) === "behind") {
    return { ...deployed, aliasSkipped: "ALIAS_ALREADY_NEWER", aliasCurrentDeploymentId: current.deploymentId };
  }

  const alias = await assignAlias(vercelToken, ready, deps);
  try {
    await pollUntil(() => verifyAliasAttestation({ sourceSha: sha, previewHost: ready.host }, fetchImpl), {
      timeoutMs: ATTESTATION_TIMEOUT_MS, intervalMs: ATTESTATION_POLL_MS, sleep, now,
    });
  } catch (error) {
    fail("STAGING_ALIAS_ATTESTATION_FAILED", fixedCode(error));
  }
  return { ...deployed, alias: alias.alias, previousAliasDeploymentId: current.deploymentId };
}

/** Refs this workflow creates: the name is the first 8 hex of the commit it points at. */
export function ownDeployRefs(refs) {
  const ours = [];
  for (const item of Array.isArray(refs) ? refs : []) {
    const match = DEPLOY_REF_FULL.exec(String(item?.ref ?? ""));
    const sha = item?.object?.sha;
    if (!match || item?.object?.type !== "commit" || !SAFE_SHA.test(String(sha ?? "")) || !sha.startsWith(match[1])) continue;
    ours.push({ ref: item.ref, sha });
  }
  return ours;
}

/**
 * Chooses which of this workflow's staging-deploy/<sha8> branches to delete, keeping the newest
 * KEEP_DEPLOY_REFS by master history and always the current one. Refs of any other shape are left alone.
 */
export function selectDeployRefsToPrune(refs, recentMasterShas, currentSha, keep = KEEP_DEPLOY_REFS) {
  const order = new Map(recentMasterShas.map((sha, index) => [sha, index]));
  const ours = ownDeployRefs(refs).map((item) => ({ ...item, rank: order.has(item.sha) ? order.get(item.sha) : Number.MAX_SAFE_INTEGER }));
  ours.sort((a, b) => a.rank - b.rank || a.ref.localeCompare(b.ref));
  const kept = new Set(ours.slice(0, keep).map((item) => item.ref));
  if (SAFE_SHA.test(String(currentSha ?? ""))) kept.add(`refs/heads/${stagingDeployRef(currentSha)}`);
  return ours.filter((item) => !kept.has(item.ref)).map((item) => item.ref).slice(0, MAX_PRUNE_PER_RUN);
}

async function listDeployRefs(token, fetchImpl) {
  const refs = [];
  for (let page = 1; page <= 10; page += 1) {
    const response = await fetchImpl(`${GITHUB_API_ORIGIN}/repos/${GITHUB_REPOSITORY}/git/matching-refs/heads/${DEPLOY_REF_PREFIX}?per_page=100&page=${page}`, {
      headers: githubHeaders(token), redirect: "manual", signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== 200) fail("STAGING_DEPLOY_REF_LIST_FAILED", `status=${response.status}`);
    const body = await response.json();
    const items = Array.isArray(body) ? body : [];
    refs.push(...items);
    if (items.length < 100) break;
  }
  return refs;
}

async function listRecentMasterShas(token, fetchImpl) {
  const response = await fetchImpl(`${GITHUB_API_ORIGIN}/repos/${GITHUB_REPOSITORY}/commits?sha=master&per_page=100`, {
    headers: githubHeaders(token), redirect: "manual", signal: AbortSignal.timeout(15_000),
  });
  if (response.status !== 200) fail("STAGING_DEPLOY_MASTER_READ_FAILED", `status=${response.status}`);
  const body = await response.json();
  return (Array.isArray(body) ? body : []).map((commit) => commit?.sha).filter((sha) => SAFE_SHA.test(String(sha ?? "")));
}

export async function runPrune(env, { fetchImpl = fetch } = {}) {
  const token = requireToken(env.GITHUB_TOKEN, "STAGING_DEPLOY_GITHUB_TOKEN_MISSING");
  const refs = await listDeployRefs(token, fetchImpl);
  const recent = await listRecentMasterShas(token, fetchImpl);
  const doomed = selectDeployRefsToPrune(refs, recent, env.SOURCE_SHA);
  const deleted = [];
  for (const ref of doomed) {
    if (!DEPLOY_REF_FULL.test(ref)) fail("STAGING_DEPLOY_PRUNE_GUARD");
    const response = await fetchImpl(`${GITHUB_API_ORIGIN}/repos/${GITHUB_REPOSITORY}/git/${ref}`, {
      method: "DELETE", headers: githubHeaders(token), redirect: "manual", signal: AbortSignal.timeout(15_000),
    });
    // 422: already gone (another run deleted it first).
    if (response.status !== 204 && response.status !== 422) fail("STAGING_DEPLOY_REF_DELETE_FAILED", `status=${response.status}`);
    deleted.push(ref.replace(/^refs\/heads\//u, ""));
  }
  return { kept: ownDeployRefs(refs).length - deleted.length, deleted };
}

/**
 * Step outputs of a deploy that moved the alias, read by staging-release-rehearsal.yml (rollback
 * drill). Every value already passed the deployment id / Preview host checks of runDeploy.
 */
export function deployStepOutputs(result) {
  return [
    `deployment_id=${result.deploymentId}`,
    `deployment_host=${result.deploymentHost}`,
    `previous_deployment_id=${result.previousAliasDeploymentId}`,
    "",
  ].join("\n");
}

function appendFile(file, text) {
  if (typeof file === "string" && file.length > 0) fs.appendFileSync(file, text);
}

const BLOCKED_SUMMARY = [
  "## 測試站自動部署：BLOCKED",
  "",
  `GitHub environment \`${DEPLOY_ENVIRONMENT}\` 沒有 \`${DEPLOY_TOKEN_SECRET}\` secret，所以這次合併沒有部署測試站，也沒有建立 \`staging-deploy/*\` 分支。`,
  "",
  "owner 要做的事：",
  "1. Vercel → Account Settings → Tokens → Create，Scope 選 `a25814740s-projects`，設定到期日。",
  `2. GitHub → Settings → Environments → \`${DEPLOY_ENVIRONMENT}\` → Add environment secret，名稱 \`${DEPLOY_TOKEN_SECRET}\`。`,
  "3. Actions → Staging auto deploy → Run workflow（branch 選 master），部署目前的 master。",
  "",
].join("\n");

const SKIP_TEXT = {
  MASTER_ADVANCED_BEFORE_DEPLOY: "master 已經前進，這次不部署；較新的那次執行會部署最新的 master。",
  MASTER_ADVANCED_BEFORE_ALIAS: "部署完成時 master 已經前進，固定網址不切換；較新的那次執行會切到最新的 master。",
  ALIAS_ALREADY_NEWER: "固定網址目前指向比這次更新的 commit，不切換（alias 只往前移）。",
};

async function main() {
  const env = process.env;
  try {
    const command = assertCommandLine(process.argv.slice(2));
    if (command === "preflight") {
      const result = await runPreflight(env);
      appendFile(env.GITHUB_OUTPUT, `sha=${result.sha}\n`);
      if (result.advanced) {
        console.log(`::notice title=Deploying newer master::${env.SOURCE_SHA} is no longer master's tip; deploying ${result.sha} instead.`);
      }
      console.log(`STAGING_DEPLOY_PREFLIGHT_OK sha=${result.sha} ref=${result.ref}`);
      return;
    }
    if (command === "create-ref") {
      const result = await runCreateRef(env);
      console.log(`STAGING_DEPLOY_REF_READY ref=${result.ref} created=${result.created}`);
      return;
    }
    if (command === "deploy") {
      const result = await runDeploy(env);
      const skip = result.skipped ?? result.aliasSkipped;
      if (skip) {
        console.log(`::notice title=Staging alias not moved::${skip}`);
        const deployedLine = result.deploymentId ? `- 部署：\`${result.deploymentId}\` https://${result.deploymentHost}（固定網址未指向它）\n` : "";
        appendFile(env.GITHUB_STEP_SUMMARY, `## 測試站自動部署：略過切換\n\n\`${skip}\`：${SKIP_TEXT[skip]}\n\n- commit：\`${result.sha}\`\n${deployedLine}`);
        return;
      }
      console.log(`STAGING_DEPLOY_DONE deployment=${result.deploymentId} url=https://${result.deploymentHost} alias=https://${result.alias} previous=${result.previousAliasDeploymentId}`);
      appendFile(env.GITHUB_OUTPUT, deployStepOutputs(result));
      appendFile(env.GITHUB_STEP_SUMMARY, [
        "## 測試站自動部署：完成",
        "",
        `- commit：\`${result.sha}\`（分支 \`${result.ref}\`）`,
        `- 部署：\`${result.deploymentId}\` https://${result.deploymentHost}`,
        `- 固定網址：https://${result.alias}（已確認 /api/health 回報同一個 commit 與部署）`,
        `- 切換前固定網址指向：\`${result.previousAliasDeploymentId}\`（需要回滾時用）`,
        "",
        "瀏覽器 smoke：",
        "```",
        `gh workflow run staging-browser-smoke.yml --ref master -f source_sha=${result.sha} -f deployment_host=${result.deploymentHost} -f surface=fixed_alias`,
        "```",
        "",
      ].join("\n"));
      return;
    }
    const result = await runPrune(env);
    console.log(`STAGING_DEPLOY_PRUNE_DONE deleted=${result.deleted.length} kept=${result.kept}`);
    for (const ref of result.deleted) console.log(`deleted ${ref}`);
  } catch (error) {
    const code = error instanceof StagingDeployError ? error.code : "STAGING_DEPLOY_UNEXPECTED_ERROR";
    const detail = error instanceof StagingDeployError && error.detail ? ` (${error.detail})` : "";
    if (code === "BLOCKED_DEPLOY_TOKEN_MISSING") {
      console.log(`::error title=BLOCKED: ${DEPLOY_TOKEN_SECRET} missing::The staging deploy token secret is not set in the "${DEPLOY_ENVIRONMENT}" environment. Nothing was deployed. See the run summary and docs/launch/staging-auto-deploy.md.`);
      appendFile(env.GITHUB_STEP_SUMMARY, BLOCKED_SUMMARY);
    } else {
      console.log(`::error title=Staging deploy failed::${code}${detail}`);
      appendFile(env.GITHUB_STEP_SUMMARY, `## 測試站自動部署：失敗\n\n\`${code}${detail}\`\n`);
    }
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
