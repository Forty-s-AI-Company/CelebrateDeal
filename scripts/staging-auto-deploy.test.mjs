import assert from "node:assert/strict";
import test from "node:test";
import { STAGING_ALIAS_HOST } from "./secure-staging-runner.mjs";
import {
  assertCommandLine,
  assertStagingDeployment,
  assertStagingOnlyDeploymentRequest,
  buildStagingDeploymentRequest,
  buildStagingPreview,
  GITHUB_REPOSITORY_ID,
  KEEP_DEPLOY_REFS,
  runCreateRef,
  runDeploy,
  runPreflight,
  runPrune,
  selectDeployRefsToPrune,
  stagingDeployRef,
  VERCEL_CREATE_DEPLOYMENT_URL,
  VERCEL_STAGING_PROJECT_ID,
} from "./staging-auto-deploy.mjs";
import { runRollbackBuild } from "./staging-release-rehearsal.mjs";

// Builtins only: the workflow runs this file before any secret is in the environment, without npm ci.
const SHA = "884bddebceaeff66800ab796577eec913bdb134d";
const OTHER_SHA = "99826a2c0000000000000000000000000000beef";
const ALIAS_OLD_SHA = "b5dfdf140000000000000000000000000000cafe";
const HOST = "celebrate-deal-staging-lq6v8og2z-a25814740s-projects.vercel.app";
const DEPLOYMENT_ID = "dpl_2dxEuAedqTc8hzRYLLgsSRpPvPko";
const OLD_DEPLOYMENT_ID = "dpl_OldAliasDeployment1";
const VERCEL_TOKEN = "vercel-test-token-value";
const GITHUB_TOKEN = "github-test-token-value";

const json = (status, body, headers = {}) => new Response(body === undefined ? null : JSON.stringify(body), {
  status, headers: { "content-type": "application/json", ...headers },
});

function stagingDeployment(overrides = {}) {
  return {
    id: DEPLOYMENT_ID,
    name: "celebrate-deal-staging",
    projectId: VERCEL_STAGING_PROJECT_ID,
    url: HOST,
    target: null,
    readyState: "READY",
    meta: { githubCommitSha: SHA, githubCommitRef: "staging-deploy/884bddeb" },
    ...overrides,
  };
}

function validRequest() {
  return {
    url: VERCEL_CREATE_DEPLOYMENT_URL,
    body: {
      name: "celebrate-deal-staging",
      project: VERCEL_STAGING_PROJECT_ID,
      gitSource: { type: "github", repoId: GITHUB_REPOSITORY_ID, ref: "staging-deploy/884bddeb", sha: SHA },
    },
  };
}

const codeOf = (code) => (error) => error?.code === code;

test("the deploy ref is staging-deploy/<first 8 hex of the sha> and refuses anything else", () => {
  assert.equal(stagingDeployRef(SHA), "staging-deploy/884bddeb");
  assert.throws(() => stagingDeployRef("master"), codeOf("STAGING_DEPLOY_SHA_INVALID"));
  assert.throws(() => stagingDeployRef(SHA.toUpperCase()), codeOf("STAGING_DEPLOY_SHA_INVALID"));
  assert.throws(() => stagingDeployRef(undefined), codeOf("STAGING_DEPLOY_SHA_INVALID"));
});

test("the request is the verified manual body with the staging project id, a staging-deploy ref and no target", () => {
  const { url, body } = buildStagingDeploymentRequest(SHA);
  assert.equal(url, "https://api.vercel.com/v13/deployments?slug=a25814740s-projects");
  assert.deepEqual(body, validRequest().body);
  assert.equal(body.project, "prj_3d4ib8cXrF3f3HsqdSwfabpBWvZn");
  assert.equal(Object.hasOwn(body, "target"), false);
});

test("the guard refuses production in every form", () => {
  const variants = [
    [(r) => { r.body.target = "production"; }, "STAGING_DEPLOY_GUARD_PRODUCTION_TARGET"],
    [(r) => { r.body.target = "preview"; }, "STAGING_DEPLOY_GUARD_TARGET"],
    [(r) => { r.body.name = "celebrate-deal"; r.body.project = "celebrate-deal"; }, "STAGING_DEPLOY_GUARD_PRODUCTION_PROJECT"],
    [(r) => { r.body.project = "celebrate-deal"; }, "STAGING_DEPLOY_GUARD_PRODUCTION_PROJECT"],
    [(r) => { r.body.project = "celebrate-deal-staging"; }, "STAGING_DEPLOY_GUARD_PROJECT"],
    [(r) => { r.body.project = "prj_other"; }, "STAGING_DEPLOY_GUARD_PROJECT"],
    [(r) => { r.body.gitSource.ref = "master"; }, "STAGING_DEPLOY_GUARD_REF"],
    [(r) => { r.body.gitSource.ref = "refs/heads/master"; }, "STAGING_DEPLOY_GUARD_REF"],
    [(r) => { r.body.gitSource.ref = "staging-deploy/99826a2c"; }, "STAGING_DEPLOY_GUARD_REF"],
    [(r) => { r.body.gitSource.ref = "staging-deploy/884bddeb-x"; }, "STAGING_DEPLOY_GUARD_REF"],
    [(r) => { r.body.gitSource.repoId = 1; }, "STAGING_DEPLOY_GUARD_GIT_SOURCE"],
    [(r) => { r.body.gitSource.type = "gitlab"; }, "STAGING_DEPLOY_GUARD_GIT_SOURCE"],
    [(r) => { r.body.gitSource.extra = true; }, "STAGING_DEPLOY_GUARD_GIT_SOURCE"],
    [(r) => { r.body.projectSettings = {}; }, "STAGING_DEPLOY_GUARD_BODY"],
    [(r) => { r.url = `${VERCEL_CREATE_DEPLOYMENT_URL}&forceNew=1`; }, "STAGING_DEPLOY_GUARD_URL"],
    [(r) => { r.url = "https://api.vercel.com/v13/deployments?slug=other-team"; }, "STAGING_DEPLOY_GUARD_URL"],
  ];
  assert.equal(assertStagingOnlyDeploymentRequest(validRequest()), true);
  for (const [mutate, code] of variants) {
    const request = validRequest();
    mutate(request);
    assert.throws(() => assertStagingOnlyDeploymentRequest(request), codeOf(code), code);
  }
});

test("the command line takes exactly one known command and refuses production flags", () => {
  for (const command of ["preflight", "create-ref", "deploy", "prune"]) assert.equal(assertCommandLine([command]), command);
  for (const flag of ["--prod", "--production", "--target=production", "--target"]) {
    assert.throws(() => assertCommandLine(["deploy", flag]), codeOf("STAGING_DEPLOY_GUARD_PRODUCTION_FLAG"), flag);
    assert.throws(() => assertCommandLine([flag, "deploy"]), codeOf("STAGING_DEPLOY_GUARD_PRODUCTION_FLAG"), flag);
  }
  for (const args of [[], ["deploy", "extra"], ["promote"], ["deploy", "deploy"]]) {
    assert.throws(() => assertCommandLine(args), codeOf("STAGING_DEPLOY_COMMAND_INVALID"), JSON.stringify(args));
  }
});

test("a Vercel answer is accepted only for a Preview of the staging project at the exact sha", () => {
  assert.deepEqual(assertStagingDeployment(stagingDeployment(), SHA), { id: DEPLOYMENT_ID, host: HOST });
  assert.deepEqual(assertStagingDeployment(stagingDeployment({ projectId: undefined, project: { id: VERCEL_STAGING_PROJECT_ID, name: "celebrate-deal-staging" } }), SHA), { id: DEPLOYMENT_ID, host: HOST });
  assert.deepEqual(assertStagingDeployment(stagingDeployment({ meta: undefined, gitSource: { sha: SHA } }), SHA), { id: DEPLOYMENT_ID, host: HOST });
  const refusals = [
    [{ target: "production" }, "STAGING_DEPLOY_GUARD_PRODUCTION_TARGET"],
    [{ target: "staging" }, "STAGING_DEPLOY_GUARD_TARGET"],
    [{ name: "celebrate-deal" }, "STAGING_DEPLOY_GUARD_PROJECT"],
    [{ projectId: "prj_other" }, "STAGING_DEPLOY_GUARD_PROJECT"],
    [{ projectId: undefined }, "STAGING_DEPLOY_GUARD_PROJECT"],
    [{ url: "celebrate-deal-abc.vercel.app" }, "STAGING_DEPLOY_RESPONSE_INVALID"],
    [{ url: "evil.example.com" }, "STAGING_DEPLOY_RESPONSE_INVALID"],
    [{ id: "not-a-deployment" }, "STAGING_DEPLOY_RESPONSE_INVALID"],
    [{ meta: { githubCommitSha: OTHER_SHA } }, "STAGING_DEPLOY_SOURCE_MISMATCH"],
    [{ meta: {} }, "STAGING_DEPLOY_SOURCE_MISMATCH"],
    [{ meta: undefined }, "STAGING_DEPLOY_SOURCE_MISMATCH"],
    [{ meta: { githubCommitSha: SHA }, gitSource: { sha: OTHER_SHA } }, "STAGING_DEPLOY_SOURCE_MISMATCH"],
    [{ meta: { githubCommitSha: SHA, githubCommitRef: "master" } }, "STAGING_DEPLOY_GUARD_REF"],
  ];
  for (const [override, code] of refusals) {
    assert.throws(() => assertStagingDeployment(stagingDeployment(override), SHA), codeOf(code), JSON.stringify(override));
  }
});

function preflightFetch(head, { onMaster = true } = {}) {
  return async (url) => {
    const target = String(url);
    if (target.endsWith("/git/ref/heads/master")) return json(200, { object: { sha: head } });
    if (target.endsWith(`/compare/${head}...master`)) {
      return json(200, onMaster ? { status: "identical", merge_base_commit: { sha: head } } : { status: "diverged", merge_base_commit: { sha: OTHER_SHA } });
    }
    throw new Error(`unexpected ${target}`);
  };
}

test("preflight is BLOCKED without the deploy token and otherwise picks master's current tip", async () => {
  await assert.rejects(runPreflight({ SOURCE_SHA: SHA, HAS_DEPLOY_TOKEN: "false", GITHUB_TOKEN }, { fetchImpl: preflightFetch(SHA) }), codeOf("BLOCKED_DEPLOY_TOKEN_MISSING"));
  await assert.rejects(runPreflight({ SOURCE_SHA: SHA, HAS_DEPLOY_TOKEN: "", GITHUB_TOKEN }, { fetchImpl: preflightFetch(SHA) }), codeOf("BLOCKED_DEPLOY_TOKEN_MISSING"));
  assert.deepEqual(await runPreflight({ SOURCE_SHA: SHA, HAS_DEPLOY_TOKEN: "true", GITHUB_TOKEN }, { fetchImpl: preflightFetch(SHA) }),
    { sha: SHA, ref: "staging-deploy/884bddeb", advanced: false });
  // Master already moved on: deploy the newer tip instead of skipping.
  assert.deepEqual(await runPreflight({ SOURCE_SHA: SHA, HAS_DEPLOY_TOKEN: "true", GITHUB_TOKEN }, { fetchImpl: preflightFetch(OTHER_SHA) }),
    { sha: OTHER_SHA, ref: "staging-deploy/99826a2c", advanced: true });
  await assert.rejects(runPreflight({ SOURCE_SHA: SHA, HAS_DEPLOY_TOKEN: "true", GITHUB_TOKEN }, { fetchImpl: preflightFetch(SHA, { onMaster: false }) }),
    codeOf("STAGING_DEPLOY_NOT_ON_PROTECTED_MASTER"));
});

test("create-ref creates only refs/heads/staging-deploy/<sha8> and reuses it only at the same commit", async () => {
  const calls = [];
  const created = await runCreateRef({ SOURCE_SHA: SHA, GITHUB_TOKEN }, {
    fetchImpl: async (url, init) => { calls.push({ url: String(url), init }); return json(201, {}); },
  });
  assert.deepEqual(created, { ref: "staging-deploy/884bddeb", created: true });
  assert.equal(calls[0].url, "https://api.github.com/repos/Forty-s-AI-Company/CelebrateDeal/git/refs");
  assert.deepEqual(JSON.parse(calls[0].init.body), { ref: "refs/heads/staging-deploy/884bddeb", sha: SHA });

  const existing = (sha) => async (url, init) => (init?.method === "POST" ? json(422, { message: "Reference already exists" }) : json(200, { object: { sha } }));
  assert.deepEqual(await runCreateRef({ SOURCE_SHA: SHA, GITHUB_TOKEN }, { fetchImpl: existing(SHA) }), { ref: "staging-deploy/884bddeb", created: false });
  await assert.rejects(runCreateRef({ SOURCE_SHA: SHA, GITHUB_TOKEN }, { fetchImpl: existing(OTHER_SHA) }), codeOf("STAGING_DEPLOY_REF_CONFLICT"));
  await assert.rejects(runCreateRef({ SOURCE_SHA: SHA, GITHUB_TOKEN }, { fetchImpl: async () => json(403, {}) }), codeOf("STAGING_DEPLOY_REF_CREATE_FAILED"));
});

function vercelStatus(state = "success", host = HOST) {
  return { state, environment_url: `https://${host}`, target_url: `https://${host}`, creator: { login: "vercel[bot]", type: "Bot" } };
}

/** A fake GitHub + Vercel + alias world; `options` changes one behaviour per test. */
function fakeWorld(options = {}) {
  const calls = [];
  let readPolls = 0;
  let masterReads = 0;
  let aliasAssigned = false;
  const failures = { ...options.transient };
  const transient = (key) => {
    if (!failures[key]?.length) return null;
    const next = failures[key].shift();
    if (next === "throw") throw new TypeError("fetch failed");
    return json(next, { error: { code: "internal_server_error" } });
  };
  const masterHeads = options.masterHeads ?? [SHA];
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    calls.push({ url, method, init });
    if (url.startsWith("https://api.github.com/")) {
      assert.equal(init.headers.Authorization, `Bearer ${GITHUB_TOKEN}`);
      if (url.endsWith("/git/ref/heads/master")) {
        const head = masterHeads[Math.min(masterReads, masterHeads.length - 1)];
        masterReads += 1;
        return json(200, { object: { sha: head } });
      }
      if (url.endsWith("/git/ref/heads/staging-deploy/884bddeb")) return options.refMissing ? json(404, {}) : json(200, { object: { sha: SHA } });
      if (url.includes("/deployments?")) {
        return json(200, options.noLineage ? [] : [{ id: 77, sha: SHA, ref: SHA, environment: "Preview – celebrate-deal-staging", production_environment: false, creator: { login: "vercel[bot]", type: "Bot" } }]);
      }
      if (url.includes("/deployments/77/statuses")) return json(200, [vercelStatus()]);
      if (url.endsWith(`/compare/${SHA}...master`)) return json(200, { status: "identical", merge_base_commit: { sha: SHA } });
      if (url.endsWith(`/compare/${options.aliasSha ?? ALIAS_OLD_SHA}...${SHA}`)) {
        return json(200, options.aliasCompare ?? { status: "ahead", merge_base_commit: { sha: options.aliasSha ?? ALIAS_OLD_SHA } });
      }
      throw new Error(`unexpected GitHub call ${url}`);
    }
    if (url.startsWith("https://api.vercel.com/")) {
      assert.equal(init.headers.Authorization, `Bearer ${VERCEL_TOKEN}`);
      if (url === VERCEL_CREATE_DEPLOYMENT_URL && method === "POST") {
        if (options.createStatus) return json(options.createStatus, { error: { code: "rate_limited", message: "secret-ish provider text" } });
        return json(200, stagingDeployment({ readyState: "QUEUED", ...options.createOverride }));
      }
      if (url === `https://api.vercel.com/v12/deployments/${DEPLOYMENT_ID}/cancel?slug=a25814740s-projects` && method === "PATCH") {
        return options.cancelStatus ? json(options.cancelStatus, {}) : json(200, { id: DEPLOYMENT_ID, readyState: "CANCELED" });
      }
      if (url === `https://api.vercel.com/v13/deployments/${DEPLOYMENT_ID}?slug=a25814740s-projects`) {
        const failure = transient("read");
        if (failure) return failure;
        readPolls += 1;
        const state = options.finalState ?? "READY";
        return json(200, stagingDeployment({ readyState: readPolls < 3 ? "BUILDING" : state, ...(readPolls >= 2 ? options.pollOverride : {}) }));
      }
      if (url === `https://api.vercel.com/v13/deployments/${OLD_DEPLOYMENT_ID}?slug=a25814740s-projects`) {
        return json(200, stagingDeployment({ id: OLD_DEPLOYMENT_ID, meta: options.aliasMeta ?? { githubCommitSha: options.aliasSha ?? ALIAS_OLD_SHA } }));
      }
      if (url === `https://api.vercel.com/v2/deployments/${DEPLOYMENT_ID}/aliases?slug=a25814740s-projects` && method === "POST") {
        assert.deepEqual(JSON.parse(init.body), { alias: STAGING_ALIAS_HOST });
        aliasAssigned = true;
        return json(200, { uid: "alias-uid", alias: STAGING_ALIAS_HOST, created: "2026-12-03T00:00:00.000Z" });
      }
      if (url === `https://api.vercel.com/v4/aliases/${STAGING_ALIAS_HOST}?slug=a25814740s-projects`) {
        const failure = transient("alias");
        if (failure) return failure;
        const deploymentId = aliasAssigned ? (options.aliasDeploymentId ?? DEPLOYMENT_ID) : OLD_DEPLOYMENT_ID;
        return json(200, { alias: STAGING_ALIAS_HOST, deploymentId, projectId: VERCEL_STAGING_PROJECT_ID, redirect: null, deletedAt: null });
      }
      throw new Error(`unexpected Vercel call ${method} ${url}`);
    }
    if (url === `https://${STAGING_ALIAS_HOST}/api/health`) {
      assert.equal(init.headers?.Authorization, undefined);
      const commitSha = aliasAssigned && !options.aliasServesOld ? SHA : OTHER_SHA;
      return json(200, { ok: true, database: "ok", deployment: { commitSha, deploymentId: DEPLOYMENT_ID, vercelUrl: HOST } });
    }
    throw new Error(`unexpected call ${url}`);
  };
  let clock = 0;
  return {
    calls,
    deps: { fetchImpl, sleep: async (ms) => { clock += ms; }, now: () => clock },
    get aliasAssigned() { return aliasAssigned; },
    get cancelled() { return calls.some((c) => c.url.includes("/cancel?")); },
  };
}

const deployEnv = { SOURCE_SHA: SHA, VERCEL_STAGING_DEPLOY_TOKEN: VERCEL_TOKEN, GITHUB_TOKEN };
const vercelCalls = (world) => world.calls.filter((c) => c.url.startsWith("https://api.vercel.com/"));

test("deploy waits for READY, proves lineage, checks the alias only moves forward, then proves the alias serves it", async () => {
  const world = fakeWorld();
  const result = await runDeploy(deployEnv, world.deps);
  assert.deepEqual(result, {
    sha: SHA, ref: "staging-deploy/884bddeb", deploymentId: DEPLOYMENT_ID, deploymentHost: HOST, alias: STAGING_ALIAS_HOST, previousAliasDeploymentId: OLD_DEPLOYMENT_ID,
  });
  const index = (predicate) => world.calls.findIndex(predicate);
  const lastIndex = (predicate) => world.calls.findLastIndex(predicate);
  const create = index((c) => c.url === VERCEL_CREATE_DEPLOYMENT_URL);
  const lineage = index((c) => c.url.includes("/deployments/77/statuses"));
  const master = index((c) => c.url.endsWith(`/compare/${SHA}...master`));
  const headRecheck = lastIndex((c) => c.url.endsWith("/git/ref/heads/master"));
  const forward = index((c) => c.url.endsWith(`/compare/${ALIAS_OLD_SHA}...${SHA}`));
  const aliasPost = index((c) => c.url.includes("/aliases?") && c.method === "POST");
  const health = index((c) => c.url.endsWith("/api/health"));
  assert.ok(index((c) => c.url.endsWith("/git/ref/heads/master")) < create, "master is checked before anything is built");
  assert.ok(create < lineage && lineage < master && master < headRecheck && headRecheck < forward && forward < aliasPost && aliasPost < health);
  assert.deepEqual(JSON.parse(world.calls[create].init.body), validRequest().body);
  assert.equal(world.cancelled, false);
  for (const call of world.calls) {
    if (!call.url.startsWith("https://api.vercel.com/")) assert.doesNotMatch(JSON.stringify(call.init.headers ?? {}), new RegExp(VERCEL_TOKEN, "u"));
  }
});

test("a re-run after master moved on builds nothing and leaves the alias alone", async () => {
  const world = fakeWorld({ masterHeads: [OTHER_SHA] });
  assert.deepEqual(await runDeploy(deployEnv, world.deps), { sha: SHA, ref: "staging-deploy/884bddeb", skipped: "MASTER_ADVANCED_BEFORE_DEPLOY" });
  assert.deepEqual(vercelCalls(world), []);
});

test("master moving on during the build leaves the alias alone", async () => {
  // Fresh at the start (preflight and first deploy read), then master advances before the alias.
  const world = fakeWorld({ masterHeads: [SHA, OTHER_SHA] });
  const result = await runDeploy(deployEnv, world.deps);
  assert.equal(result.aliasSkipped, "MASTER_ADVANCED_BEFORE_ALIAS");
  assert.equal(result.deploymentId, DEPLOYMENT_ID);
  assert.equal(world.aliasAssigned, false);
  assert.equal(world.calls.some((c) => c.url.includes("/v4/aliases/")), false);
});

test("the alias never moves backwards or sideways", async () => {
  const newer = fakeWorld({ aliasCompare: { status: "behind", merge_base_commit: { sha: SHA } } });
  const result = await runDeploy(deployEnv, newer.deps);
  assert.equal(result.aliasSkipped, "ALIAS_ALREADY_NEWER");
  assert.equal(result.aliasCurrentDeploymentId, OLD_DEPLOYMENT_ID);
  assert.equal(newer.aliasAssigned, false);

  for (const [options, code] of [
    [{ aliasCompare: { status: "diverged", merge_base_commit: { sha: OTHER_SHA } } }, "STAGING_ALIAS_NOT_ANCESTOR"],
    [{ aliasCompare: { status: "ahead", merge_base_commit: { sha: OTHER_SHA } } }, "STAGING_ALIAS_NOT_ANCESTOR"],
    [{ aliasMeta: {} }, "STAGING_ALIAS_CURRENT_UNKNOWN"],
  ]) {
    const world = fakeWorld(options);
    await assert.rejects(runDeploy(deployEnv, world.deps), codeOf(code), code);
    assert.equal(world.aliasAssigned, false, code);
  }

  // The alias already serving another deployment of the same commit is not a step backwards.
  const same = fakeWorld({ aliasSha: SHA });
  assert.equal((await runDeploy(deployEnv, same.deps)).alias, STAGING_ALIAS_HOST);
});

test("buildStagingPreview builds and proves lineage without reading master's tip or touching the alias", async () => {
  // The release rehearsal builds an older master commit with it before rolling the alias back to it.
  const world = fakeWorld({ masterHeads: [OTHER_SHA] });
  const tokens = { vercelToken: VERCEL_TOKEN, githubToken: GITHUB_TOKEN };
  assert.deepEqual(await buildStagingPreview(SHA, tokens, world.deps), {
    sha: SHA, ref: "staging-deploy/884bddeb", deploymentId: DEPLOYMENT_ID, deploymentHost: HOST,
  });
  assert.ok(world.calls.some((c) => c.url.includes("/deployments/77/statuses")), "lineage proved");
  assert.ok(world.calls.some((c) => c.url.endsWith(`/compare/${SHA}...master`)), "protected master proved");
  assert.equal(world.calls.some((c) => c.url.endsWith("/git/ref/heads/master")), false);
  assert.equal(world.calls.some((c) => c.url.includes("/aliases") || c.url.endsWith("/api/health")), false);
  assert.equal(world.aliasAssigned, false);

  const missing = fakeWorld({ refMissing: true });
  await assert.rejects(buildStagingPreview(SHA, tokens, missing.deps), codeOf("STAGING_DEPLOY_REF_MISSING"));
  await assert.rejects(buildStagingPreview(SHA, { ...tokens, vercelToken: "" }, missing.deps), codeOf("BLOCKED_DEPLOY_TOKEN_MISSING"));
  await assert.rejects(buildStagingPreview("main", tokens, missing.deps), codeOf("STAGING_DEPLOY_SHA_INVALID"));
  assert.deepEqual(vercelCalls(missing), []);
  const noLineage = fakeWorld({ noLineage: true });
  await assert.rejects(buildStagingPreview(SHA, tokens, noLineage.deps), codeOf("STAGING_DEPLOY_LINEAGE_UNVERIFIED"));
});

test("the release rehearsal's rollback-build hands the drill exactly the built Preview and never touches the alias", async () => {
  // Same fake world: SHA is the older rollback target, OTHER_SHA the commit being rehearsed.
  const world = fakeWorld({ masterHeads: [OTHER_SHA] });
  const env = { SOURCE_SHA: OTHER_SHA, ROLLBACK_TARGET_SHA: SHA, VERCEL_STAGING_DEPLOY_TOKEN: VERCEL_TOKEN, GITHUB_TOKEN };
  const result = await runRollbackBuild(env, world.deps);
  assert.equal(result.code, 0);
  assert.deepEqual(result.outputs, { rollback_deployment_id: DEPLOYMENT_ID, rollback_deployment_host: HOST });
  assert.deepEqual(result.lines, [`REHEARSAL_ROLLBACK_TARGET_BUILT ${DEPLOYMENT_ID} ${HOST} ${SHA}`]);
  assert.equal(world.calls.some((c) => c.url.includes("/aliases") || c.url.endsWith("/api/health")), false);
  assert.equal(world.aliasAssigned, false);
  assert.ok(!JSON.stringify(result).includes(VERCEL_TOKEN) && !JSON.stringify(result).includes(GITHUB_TOKEN));

  // A Preview of another commit (Vercel answered for the wrong source) is never handed to the drill.
  const wrong = fakeWorld({ createOverride: { meta: { githubCommitSha: OTHER_SHA } }, pollOverride: { meta: { githubCommitSha: OTHER_SHA } } });
  const refused = await runRollbackBuild(env, wrong.deps);
  assert.equal(refused.code, 1);
  assert.match(refused.lines[0], /^REHEARSAL_ROLLBACK_BUILD_FAILED /u);
  assert.deepEqual(refused.outputs, { rollback_deployment_id: "", rollback_deployment_host: "" });
  assert.equal(wrong.aliasAssigned, false);
});

test("deploy refuses before creating anything when the token or the deploy ref is missing", async () => {
  const world = fakeWorld({ refMissing: true });
  await assert.rejects(runDeploy({ ...deployEnv, VERCEL_STAGING_DEPLOY_TOKEN: "" }, world.deps), codeOf("BLOCKED_DEPLOY_TOKEN_MISSING"));
  await assert.rejects(runDeploy(deployEnv, world.deps), codeOf("STAGING_DEPLOY_REF_MISSING"));
  assert.deepEqual(vercelCalls(world), []);
});

test("deploy stops without touching the alias when Vercel answers production, fails the build or lineage is missing", async () => {
  for (const [options, code, cancelled] of [
    [{ createOverride: { target: "production" } }, "STAGING_DEPLOY_GUARD_PRODUCTION_TARGET", true],
    [{ createOverride: { name: "celebrate-deal", projectId: "prj_production" } }, "STAGING_DEPLOY_GUARD_PROJECT", true],
    [{ createOverride: { meta: {} } }, "STAGING_DEPLOY_SOURCE_MISMATCH", true],
    [{ pollOverride: { target: "production" } }, "STAGING_DEPLOY_GUARD_PRODUCTION_TARGET", true],
    [{ finalState: "ERROR" }, "VERCEL_DEPLOY_NOT_READY", false],
    [{ createStatus: 429 }, "VERCEL_DEPLOY_CREATE_REJECTED", false],
    [{ noLineage: true }, "STAGING_DEPLOY_LINEAGE_UNVERIFIED", false],
  ]) {
    const world = fakeWorld(options);
    await assert.rejects(runDeploy(deployEnv, world.deps), (error) => {
      assert.equal(error.code, code, JSON.stringify(options));
      assert.doesNotMatch(`${error.message} ${error.detail}`, /secret-ish|vercel-test-token/u);
      if (cancelled) assert.match(error.detail, /cancel=OK/u);
      return true;
    });
    assert.equal(world.aliasAssigned, false, JSON.stringify(options));
    assert.equal(world.cancelled, cancelled, JSON.stringify(options));
  }
});

test("a failed cancel is reported as a fixed code next to the original refusal", async () => {
  const world = fakeWorld({ createOverride: { target: "production" }, cancelStatus: 500 });
  await assert.rejects(runDeploy(deployEnv, world.deps), (error) => {
    assert.equal(error.code, "STAGING_DEPLOY_GUARD_PRODUCTION_TARGET");
    assert.equal(error.detail, "cancel=FAILED status=500");
    return true;
  });
});

test("Vercel reads back off and retry 429, 5xx and network errors before giving up", async () => {
  const world = fakeWorld({ transient: { read: [429, 503, "throw"], alias: ["throw", 502] } });
  const result = await runDeploy(deployEnv, world.deps);
  assert.equal(result.alias, STAGING_ALIAS_HOST);

  // A persistent 5xx stops at the deadline with a fixed code and the alias untouched.
  const down = fakeWorld({ transient: { read: Array.from({ length: 200 }, () => 503) } });
  await assert.rejects(runDeploy(deployEnv, down.deps), (error) => error.code === "VERCEL_DEPLOY_READ_FAILED" && error.detail.startsWith("status=503"));
  assert.equal(down.aliasAssigned, false);
  const unreachable = fakeWorld({ transient: { read: Array.from({ length: 200 }, () => "throw") } });
  await assert.rejects(runDeploy(deployEnv, unreachable.deps), codeOf("VERCEL_DEPLOY_READ_FAILED"));
});

test("deploy fails when the alias record or the alias health does not show the new deployment", async () => {
  await assert.rejects(runDeploy(deployEnv, fakeWorld({ aliasDeploymentId: "dpl_older" }).deps), codeOf("VERCEL_ALIAS_BINDING_MISMATCH"));
  await assert.rejects(runDeploy(deployEnv, fakeWorld({ aliasServesOld: true }).deps), (error) => {
    assert.equal(error.code, "STAGING_ALIAS_ATTESTATION_FAILED");
    assert.equal(error.detail, "ALIAS_ATTESTATION_SHA_MISMATCH");
    return true;
  });
});

test("prune keeps the newest staging-deploy refs by master history and never touches other refs", () => {
  const master = Array.from({ length: 30 }, (_, i) => `${String(i).padStart(2, "0")}${"a".repeat(38)}`);
  const ref = (sha, name = sha.slice(0, 8)) => ({ ref: `refs/heads/staging-deploy/${name}`, object: { type: "commit", sha } });
  const refs = master.map((sha) => ref(sha)).reverse();
  const unknown = "f".repeat(40);
  refs.push(ref(unknown));
  refs.push({ ref: "refs/heads/staging-deploy/manual-test", object: { type: "commit", sha: master[0] } });
  refs.push(ref(master[1], "deadbeef"));
  refs.push({ ref: `refs/heads/staging-deploy/${master[2].slice(0, 8)}`, object: { type: "tag", sha: master[2] } });
  const doomed = selectDeployRefsToPrune(refs, master, master[25]);
  for (const sha of master.slice(0, KEEP_DEPLOY_REFS)) assert.equal(doomed.includes(`refs/heads/staging-deploy/${sha.slice(0, 8)}`), false);
  assert.equal(doomed.includes(`refs/heads/staging-deploy/${master[25].slice(0, 8)}`), false, "current run's ref is kept");
  assert.ok(doomed.includes(`refs/heads/staging-deploy/${unknown.slice(0, 8)}`), "a ref outside recent master history is pruned");
  assert.equal(doomed.includes("refs/heads/staging-deploy/manual-test"), false);
  assert.equal(doomed.includes("refs/heads/staging-deploy/deadbeef"), false);
  for (const item of doomed) assert.match(item, /^refs\/heads\/staging-deploy\/[0-9a-f]{8}$/u);
  assert.equal(doomed.length, 30 + 1 - KEEP_DEPLOY_REFS - 1);
});

test("prune deletes only through the staging-deploy ref endpoint and counts only its own refs as kept", async () => {
  const shas = Array.from({ length: 12 }, (_, i) => `${String(i).padStart(2, "0")}${"b".repeat(38)}`);
  const deletes = [];
  const listed = [
    ...shas.map((sha) => ({ ref: `refs/heads/staging-deploy/${sha.slice(0, 8)}`, object: { type: "commit", sha } })),
    { ref: "refs/heads/staging-deploy/manual-test", object: { type: "commit", sha: shas[0] } },
  ];
  const result = await runPrune({ GITHUB_TOKEN, SOURCE_SHA: shas[0] }, {
    fetchImpl: async (url, init = {}) => {
      const target = String(url);
      if (init.method === "DELETE") { deletes.push(target); return new Response(null, { status: 204 }); }
      if (target.includes("/git/matching-refs/heads/staging-deploy/")) return json(200, listed);
      if (target.includes("/commits?sha=master")) return json(200, shas.map((sha) => ({ sha })));
      throw new Error(`unexpected ${target}`);
    },
  });
  assert.deepEqual(result.deleted, shas.slice(KEEP_DEPLOY_REFS).map((sha) => `staging-deploy/${sha.slice(0, 8)}`));
  assert.equal(result.kept, KEEP_DEPLOY_REFS);
  for (const target of deletes) assert.match(target, /^https:\/\/api\.github\.com\/repos\/Forty-s-AI-Company\/CelebrateDeal\/git\/refs\/heads\/staging-deploy\/[0-9a-f]{8}$/u);
});
