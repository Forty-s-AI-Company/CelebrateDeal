import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  DEPLOY_RECEIPT_NAME,
  PRODUCTION_ALIAS_HOST,
  RECEIPT_DIRECTORY,
  REQUIRED_ANCESTOR_SHA,
  VERCEL_CREATE_DEPLOYMENT_URL,
  assertCommandLine,
  assertProductionDeployment,
  assertProductionOnlyDeploymentRequest,
  buildProductionDeploymentRequest,
  countPublicAliases,
  deploySummary,
  fileReport,
  parseProjectId,
  productionDeployRef,
  rollbackSummary,
  runCreateRef,
  runDeploy,
  runPreflight,
  runRollback,
} from "./production-deploy.mjs";
import { GITHUB_REPOSITORY_ID, VERCEL_STAGING_PROJECT_ID } from "./staging-auto-deploy.mjs";

// Builtins only: the workflows run this file before the token is in the environment, without npm ci.
const PROJECT_ID = "prj_ProductionFixture0001";
const PRE_FIX_SHA = "1111111111111111111111111111111111111111";
const OLDER_SHA = "2222222222222222222222222222222222222222";
const OLD_SHA = "3333333333333333333333333333333333333333";
const SHA = "4444444444444444444444444444444444444444";
const SIDE_SHA = "5555555555555555555555555555555555555555";
// Linear protected master history, oldest first; the last entry is master's tip.
const HISTORY = [PRE_FIX_SHA, REQUIRED_ANCESTOR_SHA, OLDER_SHA, OLD_SHA, SHA];
const NEW_ID = "dpl_NewProductionDeploy1";
const OLD_ID = "dpl_OldProductionDeploy1";
const OLDER_ID = "dpl_OlderProductionDepl1";
const MANUAL_ID = "dpl_ManualCliDeployment1";
const FORBIDDEN_ID = "dpl_no9wQ7yn22bPjia7PKThhPoEWM3h";
const host = (id) => `celebrate-deal-${id.slice(4, 13).toLowerCase()}-a25814740s-projects.vercel.app`;
const VERCEL_TOKEN = "vercel-production-test-token";
const GITHUB_TOKEN = "github-test-token-value";
const SLUG = "slug=a25814740s-projects";

const json = (status, body, headers = {}) => new Response(body === undefined ? null : JSON.stringify(body), {
  status, headers: { "content-type": "application/json", ...headers },
});
const codeOf = (code) => (error) => error?.code === code;

function productionDeployment(id, sha, overrides = {}) {
  return {
    id,
    name: "celebrate-deal",
    projectId: PROJECT_ID,
    url: host(id),
    target: "production",
    readyState: "READY",
    createdAt: { [OLDER_ID]: 1_000, [MANUAL_ID]: 1_500, [OLD_ID]: 2_000, [NEW_ID]: 3_000 }[id] ?? 500,
    meta: { githubCommitSha: sha, githubCommitRef: `production-deploy/${sha.slice(0, 8)}` },
    ...overrides,
  };
}

/** A fake GitHub + Vercel + Production alias world; `options` changes one behaviour per test. */
function fakeWorld(options = {}) {
  const calls = [];
  const records = [];
  let polls = 0;
  const state = { alias: options.aliasMissing ? null : (options.aliasStart ?? OLD_ID) };
  const deployments = {
    [OLD_ID]: productionDeployment(OLD_ID, OLD_SHA),
    [OLDER_ID]: productionDeployment(OLDER_ID, OLDER_SHA),
    [MANUAL_ID]: productionDeployment(MANUAL_ID, OLDER_SHA, { meta: { githubCommitSha: OLDER_SHA, githubCommitRef: "master" } }),
    [FORBIDDEN_ID]: productionDeployment(FORBIDDEN_ID, PRE_FIX_SHA),
    ...options.deployments,
  };
  const compare = (base, head) => {
    const history = options.history ?? HISTORY;
    const target = head === "master" ? history.at(-1) : head;
    const [b, h] = [history.indexOf(base), history.indexOf(target)];
    if (b === -1 || h === -1) return json(200, { status: "diverged", merge_base_commit: { sha: PRE_FIX_SHA } });
    if (b === h) return json(200, { status: "identical", merge_base_commit: { sha: base } });
    return b < h
      ? json(200, { status: "ahead", merge_base_commit: { sha: base } })
      : json(200, { status: "behind", merge_base_commit: { sha: target } });
  };
  const github = (url) => {
    const match = /\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40}|master)$/u.exec(url);
    if (match) return compare(match[1], match[2]);
    if (url.endsWith(`/git/ref/heads/production-deploy/${SHA.slice(0, 8)}`)) return options.refMissing ? json(404, {}) : json(200, { object: { sha: SHA } });
    throw new Error(`unexpected GitHub call ${url}`);
  };
  const vercel = (url, method, init) => {
    if (url === `https://api.vercel.com/v9/projects/celebrate-deal?${SLUG}`) return json(200, { id: options.projectAnswer ?? PROJECT_ID, name: "celebrate-deal" });
    if (url === `https://api.vercel.com/v4/aliases/${PRODUCTION_ALIAS_HOST}?${SLUG}`) {
      if (options.aliasMovedDuringBuild && polls >= 3) state.alias = OLDER_ID;
      return state.alias === null ? json(404, { error: { code: "not_found" } })
        : json(200, { alias: PRODUCTION_ALIAS_HOST, deploymentId: state.alias, projectId: PROJECT_ID, redirect: null, deletedAt: null });
    }
    if (url === VERCEL_CREATE_DEPLOYMENT_URL && method === "POST") {
      return json(200, productionDeployment(NEW_ID, SHA, { readyState: "QUEUED", ...options.createOverride }));
    }
    if (url === `https://api.vercel.com/v13/deployments/${NEW_ID}?${SLUG}`) {
      polls += 1;
      return json(200, productionDeployment(NEW_ID, SHA, { readyState: polls < 3 ? "BUILDING" : (options.finalState ?? "READY"), ...(polls >= 2 ? options.pollOverride : {}) }));
    }
    const deploymentRead = /^https:\/\/api\.vercel\.com\/v13\/deployments\/(dpl_[A-Za-z0-9]+)\?/u.exec(url);
    if (deploymentRead && method === "GET") return deployments[deploymentRead[1]] ? json(200, deployments[deploymentRead[1]]) : json(404, {});
    if (url === `https://api.vercel.com/v2/deployments/${NEW_ID}/aliases?${SLUG}` && method === "GET") {
      const generated = [{ alias: "celebrate-deal-git-production-deploy-44444444-a25814740s-projects.vercel.app" }];
      return json(200, { aliases: options.autoAssigned ? [...generated, { alias: "celebrate-deal.vercel.app" }] : generated });
    }
    const aliasPost = /^https:\/\/api\.vercel\.com\/v2\/deployments\/(dpl_[A-Za-z0-9]+)\/aliases\?/u.exec(url);
    if (aliasPost && method === "POST") {
      assert.deepEqual(JSON.parse(init.body), { alias: PRODUCTION_ALIAS_HOST });
      if (options.assignStatus) return json(options.assignStatus, { error: { code: "forbidden" } });
      state.alias = aliasPost[1];
      return json(200, { alias: PRODUCTION_ALIAS_HOST, uid: "alias-uid" });
    }
    if (url.includes("/cancel?") && method === "PATCH") return json(200, {});
    if (url.startsWith("https://api.vercel.com/v6/deployments?")) {
      const query = new URL(url).searchParams;
      assert.equal(query.get("projectId"), PROJECT_ID);
      assert.equal(query.get("target"), "production");
      return json(200, { deployments: [MANUAL_ID, OLDER_ID, FORBIDDEN_ID, OLD_ID].map((id) => ({ uid: id, created: deployments[id].createdAt })) });
    }
    throw new Error(`unexpected Vercel call ${method} ${url}`);
  };
  const site = (url) => {
    if (url === `https://${PRODUCTION_ALIAS_HOST}/api/health`) {
      const healthy = options.healthy ? options.healthy(state.alias) : true;
      const deployment = options.identity ? options.identity(state.alias) : { commitSha: null, deploymentId: null, vercelUrl: null };
      return json(healthy ? 200 : 503, { ok: healthy, database: healthy ? "ok" : "failed", deployment });
    }
    if (url === `https://${PRODUCTION_ALIAS_HOST}/login`) return new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    throw new Error(`unexpected call ${url}`);
  };
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    calls.push({ url, method, init });
    if (url.startsWith("https://api.github.com/repos/Forty-s-AI-Company/CelebrateDeal/")) {
      assert.equal(init.headers.Authorization, `Bearer ${GITHUB_TOKEN}`);
      return github(url);
    }
    if (url.startsWith("https://api.vercel.com/")) {
      assert.equal(init.headers.Authorization, `Bearer ${VERCEL_TOKEN}`);
      return vercel(url, method, init);
    }
    assert.equal(init.headers?.Authorization, undefined, "the public alias never gets a token");
    return site(url);
  };
  let clock = 10_000;
  return {
    calls,
    records,
    state,
    deps: { fetchImpl, sleep: async (ms) => { clock += ms; }, now: () => clock },
    report: { record: (patch) => records.push({ patch, callsSoFar: calls.length }) },
    aliasPosts: () => calls.filter((c) => c.method === "POST" && /\/v2\/deployments\/.+\/aliases\?/u.test(c.url)).map((c) => /deployments\/(dpl_[A-Za-z0-9]+)\//u.exec(c.url)[1]),
    created: () => calls.some((c) => c.url === VERCEL_CREATE_DEPLOYMENT_URL),
    cancelled: () => calls.some((c) => c.url.includes("/cancel?")),
  };
}

const deployEnv = (overrides = {}) => ({
  SOURCE_SHA: SHA, ALIAS_MODE: "switch", GITHUB_TOKEN, VERCEL_PRODUCTION_DEPLOY_TOKEN: VERCEL_TOKEN, VERCEL_PRODUCTION_PROJECT_ID: PROJECT_ID, ...overrides,
});
const rollbackEnv = (target, overrides = {}) => ({
  ROLLBACK_TARGET: target, GITHUB_TOKEN, VERCEL_PRODUCTION_DEPLOY_TOKEN: VERCEL_TOKEN, VERCEL_PRODUCTION_PROJECT_ID: PROJECT_ID, ...overrides,
});
const merged = (world) => world.records.reduce((all, { patch }) => ({ ...all, ...patch }), {});

test("the deploy ref, command line and project id accept only the fixed shapes", () => {
  assert.equal(productionDeployRef(SHA), "production-deploy/44444444");
  assert.throws(() => productionDeployRef("master"), codeOf("PRODUCTION_SOURCE_SHA_INVALID"));
  assert.throws(() => productionDeployRef("ABCDEF".padEnd(40, "0")), codeOf("PRODUCTION_SOURCE_SHA_INVALID"));
  for (const command of ["preflight", "create-ref", "deploy", "rollback"]) assert.equal(assertCommandLine([command]), command);
  assert.throws(() => assertCommandLine(["deploy", "--prod"]), codeOf("PRODUCTION_RELEASE_FLAG_REFUSED"));
  assert.throws(() => assertCommandLine(["--target=preview"]), codeOf("PRODUCTION_RELEASE_FLAG_REFUSED"));
  assert.throws(() => assertCommandLine(["deploy", "extra"]), codeOf("PRODUCTION_RELEASE_COMMAND_INVALID"));
  assert.throws(() => assertCommandLine([]), codeOf("PRODUCTION_RELEASE_COMMAND_INVALID"));
  assert.equal(parseProjectId(PROJECT_ID), PROJECT_ID);
  assert.throws(() => parseProjectId(""), codeOf("BLOCKED_PRODUCTION_PROJECT_ID_MISSING"));
  assert.throws(() => parseProjectId(VERCEL_STAGING_PROJECT_ID), codeOf("PRODUCTION_RELEASE_GUARD_STAGING_PROJECT"));
  assert.throws(() => parseProjectId("celebrate-deal"), codeOf("PRODUCTION_PROJECT_ID_INVALID"));
});

test("the request is a domain-less Production deployment of the Production project from production-deploy/<sha8>", () => {
  const { url, body } = buildProductionDeploymentRequest(SHA, PROJECT_ID);
  assert.equal(url, "https://api.vercel.com/v13/deployments?slug=a25814740s-projects");
  assert.deepEqual(body, {
    name: "celebrate-deal",
    project: PROJECT_ID,
    target: "production",
    autoAssignCustomDomains: false,
    gitSource: { type: "github", repoId: GITHUB_REPOSITORY_ID, ref: "production-deploy/44444444", sha: SHA },
  });
  const refuse = (patch, code, request = { url, body: { ...body, ...patch } }) => assert.throws(() => assertProductionOnlyDeploymentRequest(request, PROJECT_ID), codeOf(code));
  refuse({ project: VERCEL_STAGING_PROJECT_ID }, "PRODUCTION_DEPLOY_GUARD_STAGING_PROJECT");
  refuse({ name: "celebrate-deal-staging" }, "PRODUCTION_DEPLOY_GUARD_STAGING_PROJECT");
  refuse({ project: "prj_SomeOtherProject" }, "PRODUCTION_DEPLOY_GUARD_PROJECT");
  refuse({ target: undefined }, "PRODUCTION_DEPLOY_GUARD_TARGET");
  refuse({ target: "preview" }, "PRODUCTION_DEPLOY_GUARD_TARGET");
  refuse({ autoAssignCustomDomains: true }, "PRODUCTION_DEPLOY_GUARD_DOMAIN_ASSIGNMENT");
  refuse({ alias: [PRODUCTION_ALIAS_HOST] }, "PRODUCTION_DEPLOY_GUARD_BODY");
  refuse({ gitSource: { ...body.gitSource, ref: "master" } }, "PRODUCTION_DEPLOY_GUARD_REF");
  refuse({ gitSource: { ...body.gitSource, ref: "production-deploy/33333333" } }, "PRODUCTION_DEPLOY_GUARD_REF");
  refuse({ gitSource: { ...body.gitSource, repoId: 1 } }, "PRODUCTION_DEPLOY_GUARD_GIT_SOURCE");
  refuse({}, "PRODUCTION_DEPLOY_GUARD_URL", { url: "https://api.vercel.com/v13/deployments", body });
});

test("only Vercel's generated deployment and branch URLs may be on a fresh deployment", () => {
  const generated = (prefix) => ({ alias: `${prefix}-a25814740s-projects.vercel.app` });
  assert.equal(countPublicAliases([generated("celebrate-deal-git-production-deploy-44444444"), generated("celebrate-deal-abc123def")]), 0);
  assert.equal(countPublicAliases([{ alias: "celebrate-deal.vercel.app" }]), 1);
  assert.equal(countPublicAliases([{ alias: PRODUCTION_ALIAS_HOST }]), 1);
  assert.equal(countPublicAliases([{ alias: "celebrate-deal-abc-other-scope.vercel.app" }]), 1);
  assert.equal(countPublicAliases([{ alias: "celebrate-deal-abc-a25814740s-projects.vercel.app.evil.example" }]), 1);
  assert.equal(countPublicAliases([{ uid: "no-alias-field" }, null]), 2, "unknown entries count as public");
});

test("a Vercel answer is accepted only for a Production deployment of this project at the exact sha", () => {
  const good = productionDeployment(NEW_ID, SHA);
  assert.deepEqual(assertProductionDeployment(good, PROJECT_ID, SHA), { id: NEW_ID, host: host(NEW_ID), sha: SHA, createdAt: 3_000 });
  assert.equal(assertProductionDeployment(good, PROJECT_ID).sha, SHA, "without a sha the commit Vercel reports is used");
  const refuse = (overrides, code, sha = SHA) => assert.throws(() => assertProductionDeployment({ ...good, ...overrides }, PROJECT_ID, sha), codeOf(code));
  refuse({ target: null }, "PRODUCTION_DEPLOY_GUARD_TARGET");
  refuse({ projectId: VERCEL_STAGING_PROJECT_ID }, "PRODUCTION_DEPLOY_GUARD_STAGING_PROJECT");
  refuse({ name: "celebrate-deal-staging" }, "PRODUCTION_DEPLOY_GUARD_PROJECT");
  refuse({ url: "celebrate-deal-staging-abc-a25814740s-projects.vercel.app" }, "PRODUCTION_DEPLOY_RESPONSE_INVALID");
  refuse({ url: "evil.example.com" }, "PRODUCTION_DEPLOY_RESPONSE_INVALID");
  refuse({}, "PRODUCTION_DEPLOY_SOURCE_MISMATCH", OLD_SHA);
  refuse({ meta: {} }, "PRODUCTION_DEPLOY_SOURCE_MISMATCH");
  refuse({ meta: { githubCommitSha: SHA, githubCommitRef: "master" } }, "PRODUCTION_DEPLOY_GUARD_REF");
  refuse({ id: FORBIDDEN_ID }, "PRODUCTION_DEPLOY_GUARD_FORBIDDEN_BUILD");
});

test("preflight accepts only a protected master commit that contains #485", async () => {
  const world = fakeWorld();
  assert.deepEqual(await runPreflight({ SOURCE_SHA: SHA, GITHUB_TOKEN }, world.deps), { sha: SHA, ref: "production-deploy/44444444" });
  await assert.rejects(runPreflight({ SOURCE_SHA: PRE_FIX_SHA, GITHUB_TOKEN }, fakeWorld().deps), codeOf("PRODUCTION_SOURCE_MISSING_REQUIRED_FIX"));
  await assert.rejects(runPreflight({ SOURCE_SHA: SIDE_SHA, GITHUB_TOKEN }, fakeWorld().deps), codeOf("PRODUCTION_SOURCE_NOT_ON_PROTECTED_MASTER"));
  await assert.rejects(runPreflight({ SOURCE_SHA: "abc", GITHUB_TOKEN }, fakeWorld().deps), codeOf("PRODUCTION_SOURCE_SHA_INVALID"));
  await assert.rejects(runPreflight({ SOURCE_SHA: SHA }, fakeWorld().deps), codeOf("PRODUCTION_GITHUB_TOKEN_MISSING"));
});

test("create-ref creates only refs/heads/production-deploy/<sha8> and reuses it only at the same commit", async () => {
  const calls = [];
  const created = await runCreateRef({ SOURCE_SHA: SHA, GITHUB_TOKEN }, {
    fetchImpl: async (url, init) => { calls.push({ url: String(url), init }); return json(201, {}); },
  });
  assert.deepEqual(created, { ref: "production-deploy/44444444", created: true });
  assert.equal(calls[0].url, "https://api.github.com/repos/Forty-s-AI-Company/CelebrateDeal/git/refs");
  assert.deepEqual(JSON.parse(calls[0].init.body), { ref: "refs/heads/production-deploy/44444444", sha: SHA });
  const existing = (sha) => async (url, init) => (init?.method === "POST" ? json(422, {}) : json(200, { object: { sha } }));
  assert.deepEqual(await runCreateRef({ SOURCE_SHA: SHA, GITHUB_TOKEN }, { fetchImpl: existing(SHA) }), { ref: "production-deploy/44444444", created: false });
  await assert.rejects(runCreateRef({ SOURCE_SHA: SHA, GITHUB_TOKEN }, { fetchImpl: existing(OLD_SHA) }), codeOf("PRODUCTION_DEPLOY_REF_CONFLICT"));
  await assert.rejects(runCreateRef({ SOURCE_SHA: SHA, GITHUB_TOKEN }, { fetchImpl: async () => json(403, {}) }), codeOf("PRODUCTION_DEPLOY_REF_CREATE_FAILED"));
});

test("deploy (switch) records the previous deployment before building, then moves the alias and smokes it", async () => {
  const world = fakeWorld();
  const outcome = await runDeploy(deployEnv(), world.deps, world.report);
  assert.deepEqual(outcome, { result: "DEPLOYED_ALIAS_SWITCHED", finalAlias: "NEW_DEPLOYMENT" });
  assert.equal(world.state.alias, NEW_ID);
  assert.deepEqual(world.aliasPosts(), [NEW_ID]);
  const receipt = merged(world);
  assert.deepEqual(receipt.previous, { deploymentId: OLD_ID, sha: OLD_SHA, host: host(OLD_ID) });
  assert.deepEqual(receipt.deployment, { deploymentId: NEW_ID, host: host(NEW_ID), readyState: "READY" });
  assert.deepEqual(receipt.smoke, { identity: "NOT_REPORTED" });

  const index = (predicate) => world.calls.findIndex(predicate);
  const create = index((c) => c.url === VERCEL_CREATE_DEPLOYMENT_URL);
  const previousRecord = world.records.find(({ patch }) => patch.previous);
  assert.ok(previousRecord.callsSoFar <= create, "the previous deployment id is on disk before anything is built");
  const fix = index((c) => c.url.endsWith(`/compare/${REQUIRED_ANCESTOR_SHA}...${SHA}`));
  const forward = index((c) => c.url.endsWith(`/compare/${OLD_SHA}...${SHA}`));
  const ownAliases = index((c) => c.url.includes(`/v2/deployments/${NEW_ID}/aliases`) && c.method === "GET");
  const move = index((c) => c.method === "POST" && c.url.includes("/aliases?"));
  const health = index((c) => c.url.endsWith("/api/health"));
  const login = index((c) => c.url.endsWith("/login"));
  assert.ok(fix < forward && forward < create && create < ownAliases && ownAliases < move && move < health && health < login);
  assert.deepEqual(JSON.parse(world.calls[create].init.body), buildProductionDeploymentRequest(SHA, PROJECT_ID).body);
  assert.equal(world.cancelled(), false);
  for (const call of world.calls) {
    if (!call.url.startsWith("https://api.vercel.com/")) assert.doesNotMatch(JSON.stringify(call.init.headers ?? {}), new RegExp(VERCEL_TOKEN, "u"));
  }
});

test("deploy (switch) checks a reported deployment identity strictly", async () => {
  const identity = (alias) => ({ commitSha: alias === NEW_ID ? SHA : OLD_SHA, deploymentId: alias, vercelUrl: host(alias) });
  const world = fakeWorld({ identity });
  await runDeploy(deployEnv(), world.deps, world.report);
  assert.deepEqual(merged(world).smoke, { identity: "VERIFIED" });
  const lying = fakeWorld({ identity: () => ({ commitSha: OLD_SHA, deploymentId: null, vercelUrl: null }) });
  await assert.rejects(runDeploy(deployEnv(), lying.deps, lying.report), codeOf("PRODUCTION_SMOKE_IDENTITY_MISMATCH"));
  assert.equal(lying.state.alias, OLD_ID, "the alias went back to the previous deployment");
});

test("deploy (skip) builds the deployment and never reads or moves the alias", async () => {
  const world = fakeWorld();
  assert.deepEqual(await runDeploy(deployEnv({ ALIAS_MODE: "skip" }), world.deps, world.report), { result: "DEPLOYED_ALIAS_SKIPPED", finalAlias: "UNCHANGED" });
  assert.equal(world.calls.some((c) => c.url.includes("/v4/aliases/")), false);
  assert.deepEqual(world.aliasPosts(), []);
  assert.equal(world.calls.some((c) => !c.url.startsWith("https://api.")), false, "nothing public is probed");
  // Before the cutover the alias does not exist; skip mode does not care.
  const unpublished = fakeWorld({ aliasMissing: true });
  assert.equal((await runDeploy(deployEnv({ ALIAS_MODE: "skip" }), unpublished.deps)).result, "DEPLOYED_ALIAS_SKIPPED");
});

test("deploy stops before building on missing settings, a wrong project or an alias it may not move", async () => {
  const before = async (env, options, code) => {
    const world = fakeWorld(options);
    await assert.rejects(runDeploy(env, world.deps), codeOf(code));
    assert.equal(world.created(), false, code);
    assert.deepEqual(world.aliasPosts(), [], code);
  };
  await before(deployEnv({ VERCEL_PRODUCTION_DEPLOY_TOKEN: "" }), {}, "BLOCKED_PRODUCTION_DEPLOY_TOKEN_MISSING");
  await before(deployEnv({ VERCEL_PRODUCTION_PROJECT_ID: "" }), {}, "BLOCKED_PRODUCTION_PROJECT_ID_MISSING");
  await before(deployEnv({ ALIAS_MODE: "yes" }), {}, "PRODUCTION_ALIAS_MODE_INVALID");
  await before(deployEnv(), { projectAnswer: "prj_SomeOtherProject" }, "PRODUCTION_PROJECT_ID_MISMATCH");
  await before(deployEnv(), { refMissing: true }, "PRODUCTION_DEPLOY_REF_MISSING");
  await before(deployEnv(), { aliasMissing: true }, "PRODUCTION_ALIAS_NOT_PUBLISHED");
  await before(deployEnv(), { history: [PRE_FIX_SHA, REQUIRED_ANCESTOR_SHA, SHA, OLD_SHA] }, "PRODUCTION_DEPLOY_OLDER_THAN_ALIAS");
  await before(deployEnv(), { history: [PRE_FIX_SHA, REQUIRED_ANCESTOR_SHA, SHA], deployments: { [OLD_ID]: productionDeployment(OLD_ID, SIDE_SHA) } }, "PRODUCTION_ALIAS_NOT_ANCESTOR");
});

test("deploy fails without moving the alias when Vercel assigned a domain itself, the build failed or answered as staging", async () => {
  const auto = fakeWorld({ autoAssigned: true });
  await assert.rejects(runDeploy(deployEnv(), auto.deps), (error) => error.code === "PRODUCTION_DEPLOY_DOMAIN_AUTO_ASSIGNED" && error.detail === "aliases=1");
  assert.deepEqual(auto.aliasPosts(), []);
  const broken = fakeWorld({ finalState: "ERROR" });
  await assert.rejects(runDeploy(deployEnv(), broken.deps), codeOf("VERCEL_DEPLOY_NOT_READY"));
  assert.deepEqual(broken.aliasPosts(), []);
  const staging = fakeWorld({ pollOverride: { projectId: VERCEL_STAGING_PROJECT_ID } });
  await assert.rejects(runDeploy(deployEnv(), staging.deps), (error) => error.code === "PRODUCTION_DEPLOY_GUARD_STAGING_PROJECT" && /cancel=OK/u.test(error.detail));
  assert.ok(staging.cancelled());
  assert.deepEqual(staging.aliasPosts(), []);
  const moved = fakeWorld({ aliasMovedDuringBuild: true });
  await assert.rejects(runDeploy(deployEnv(), moved.deps), codeOf("PRODUCTION_ALIAS_CHANGED_DURING_DEPLOY"));
  assert.deepEqual(moved.aliasPosts(), []);
});

test("deploy moves the alias back to the previous deployment when the new one fails its smoke", async () => {
  const world = fakeWorld({ healthy: (alias) => alias !== NEW_ID });
  await assert.rejects(runDeploy(deployEnv(), world.deps, world.report), (error) => error.code === "PRODUCTION_SMOKE_HEALTH_FAILED" && /revert=REVERTED$/u.test(error.detail));
  assert.deepEqual(world.aliasPosts(), [NEW_ID, OLD_ID]);
  assert.equal(world.state.alias, OLD_ID);
  assert.equal(merged(world).finalAlias, "PREVIOUS_DEPLOYMENT");

  const refused = fakeWorld({ assignStatus: 403 });
  await assert.rejects(runDeploy(deployEnv(), refused.deps, refused.report), (error) => error.code === "PRODUCTION_ALIAS_MOVE_FAILED" && /revert=ALIAS_NOT_MOVED$/u.test(error.detail));
  assert.equal(refused.state.alias, OLD_ID);
});

test("rollback to a deployment id moves the alias and smokes it; re-running only smokes", async () => {
  const world = fakeWorld({ aliasStart: NEW_ID, deployments: { [NEW_ID]: productionDeployment(NEW_ID, SHA) } });
  assert.deepEqual(await runRollback(rollbackEnv(OLD_ID), world.deps, world.report), { result: "ROLLED_BACK", finalAlias: "TARGET" });
  assert.equal(world.state.alias, OLD_ID);
  const receipt = merged(world);
  assert.deepEqual(receipt.aliasBefore, { deploymentId: NEW_ID, sha: SHA, host: host(NEW_ID) });
  assert.deepEqual(receipt.target, { deploymentId: OLD_ID, host: host(OLD_ID), sha: OLD_SHA });
  const aliasBefore = world.records.find(({ patch }) => patch.aliasBefore);
  assert.ok(aliasBefore.callsSoFar < world.calls.findIndex((c) => c.method === "POST"), "the deployment it leaves is recorded before the move");

  const again = fakeWorld({ aliasStart: OLD_ID });
  assert.deepEqual(await runRollback(rollbackEnv(OLD_ID), again.deps), { result: "ALREADY_ON_TARGET", finalAlias: "TARGET" });
  assert.deepEqual(again.aliasPosts(), []);
});

test("rollback to `previous` picks the newest eligible deployment older than the alias's", async () => {
  // OLD_ID serves; MANUAL_ID (ref master) and FORBIDDEN_ID are skipped, OLDER_ID is chosen.
  const world = fakeWorld({ aliasStart: OLD_ID });
  assert.deepEqual(await runRollback(rollbackEnv("previous"), world.deps, world.report), { result: "ROLLED_BACK", finalAlias: "TARGET" });
  assert.equal(world.state.alias, OLDER_ID);
  assert.equal(merged(world).skippedCandidates, 1);
  const none = fakeWorld({ aliasStart: OLDER_ID });
  await assert.rejects(runRollback(rollbackEnv("previous"), none.deps), codeOf("PRODUCTION_ROLLBACK_NO_PREVIOUS"));
  assert.deepEqual(none.aliasPosts(), []);
});

test("rollback refuses the 07-24 build, builds without #485, unready, foreign or unknown targets without moving the alias", async () => {
  const refuse = async (target, options, code) => {
    const world = fakeWorld(options);
    await assert.rejects(runRollback(rollbackEnv(target), world.deps), (error) => error.code === code || error.detail === code);
    assert.deepEqual(world.aliasPosts(), [], code);
  };
  await refuse(FORBIDDEN_ID, {}, "PRODUCTION_DEPLOY_GUARD_FORBIDDEN_BUILD");
  await refuse(MANUAL_ID, {}, "PRODUCTION_DEPLOY_GUARD_REF");
  await refuse(OLDER_ID, { deployments: { [OLDER_ID]: productionDeployment(OLDER_ID, PRE_FIX_SHA) } }, "PRODUCTION_SOURCE_MISSING_REQUIRED_FIX");
  await refuse(OLDER_ID, { deployments: { [OLDER_ID]: productionDeployment(OLDER_ID, OLDER_SHA, { readyState: "ERROR" }) } }, "PRODUCTION_TARGET_NOT_READY");
  await refuse(OLDER_ID, { deployments: { [OLDER_ID]: productionDeployment(OLDER_ID, OLDER_SHA, { projectId: VERCEL_STAGING_PROJECT_ID }) } }, "PRODUCTION_DEPLOY_GUARD_STAGING_PROJECT");
  await refuse("dpl_DoesNotExist00001", {}, "PRODUCTION_DEPLOYMENT_NOT_FOUND");
  await refuse("master", {}, "PRODUCTION_ROLLBACK_TARGET_INVALID");
  await refuse(OLDER_ID, { aliasMissing: true }, "PRODUCTION_ALIAS_NOT_PUBLISHED");
});

test("a rollback whose target fails its smoke says where the alias is and does not move it again", async () => {
  const world = fakeWorld({ healthy: (alias) => alias !== OLDER_ID });
  await assert.rejects(runRollback(rollbackEnv(OLDER_ID), world.deps, world.report), codeOf("PRODUCTION_SMOKE_HEALTH_FAILED"));
  assert.deepEqual(world.aliasPosts(), [OLDER_ID]);
  assert.equal(merged(world).finalAlias, "TARGET");
});

test("the receipt and summary keep the previous deployment id and hold no token", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "production-release-test-"));
  try {
    const summaryFile = path.join(directory, "summary.md");
    const receipt = { schemaVersion: "x", result: "FAILED" };
    const report = fileReport({ RUNNER_TEMP: directory, GITHUB_STEP_SUMMARY: summaryFile }, DEPLOY_RECEIPT_NAME, receipt, deploySummary);
    report.record({ sha: SHA, aliasMode: "switch" });
    report.record({ previous: { deploymentId: OLD_ID, sha: OLD_SHA } });
    let written = JSON.parse(fs.readFileSync(path.join(directory, RECEIPT_DIRECTORY, DEPLOY_RECEIPT_NAME), "utf8"));
    assert.equal(written.previous.deploymentId, OLD_ID, "on disk before the run finishes");
    assert.match(fs.readFileSync(summaryFile, "utf8"), new RegExp(OLD_ID, "u"), "in the summary before the run finishes");
    report.finish({ result: "FAILED", failure: "PRODUCTION_SMOKE_HEALTH_FAILED", finalAlias: "PREVIOUS_DEPLOYMENT", revert: "REVERTED" });
    written = JSON.parse(fs.readFileSync(path.join(directory, RECEIPT_DIRECTORY, DEPLOY_RECEIPT_NAME), "utf8"));
    assert.equal(written.finalAlias, "PREVIOUS_DEPLOYMENT");
    const summary = fs.readFileSync(summaryFile, "utf8");
    assert.match(summary, /Production rollback → `target=dpl_OldProductionDeploy1`/u);
    assert.doesNotMatch(summary + JSON.stringify(written), /token|Bearer|postgres(?:ql)?:\/\//iu);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  const text = rollbackSummary({ result: "ROLLED_BACK", requested: "previous", target: { deploymentId: OLDER_ID, sha: OLDER_SHA }, finalAlias: "TARGET" });
  assert.match(text, /target=dpl_OlderProductionDepl1/u);
  assert.match(text, /資料庫沒有回滾/u);
});
