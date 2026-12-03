import assert from "node:assert/strict";
import test from "node:test";
import { STAGING_ALIAS_HOST } from "./secure-staging-runner.mjs";
import {
  assertStagingDeployment,
  assertStagingOnlyDeploymentRequest,
  buildStagingDeploymentRequest,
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

// Builtins only: the workflow runs this file before any secret is in the environment, without npm ci.
const SHA = "884bddebceaeff66800ab796577eec913bdb134d";
const OTHER_SHA = "99826a2c0000000000000000000000000000beef";
const HOST = "celebrate-deal-staging-lq6v8og2z-a25814740s-projects.vercel.app";
const DEPLOYMENT_ID = "dpl_2dxEuAedqTc8hzRYLLgsSRpPvPko";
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
      project: "celebrate-deal-staging",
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

test("the request is exactly the verified manual body: staging project, staging-deploy ref, no target", () => {
  const { url, body } = buildStagingDeploymentRequest(SHA);
  assert.equal(url, "https://api.vercel.com/v13/deployments?slug=a25814740s-projects");
  assert.deepEqual(body, validRequest().body);
  assert.equal(Object.hasOwn(body, "target"), false);
});

test("the guard refuses production in every form", () => {
  const variants = [
    [(r) => { r.body.target = "production"; }, "STAGING_DEPLOY_GUARD_PRODUCTION_TARGET"],
    [(r) => { r.body.target = "preview"; }, "STAGING_DEPLOY_GUARD_TARGET"],
    [(r) => { r.body.name = "celebrate-deal"; r.body.project = "celebrate-deal"; }, "STAGING_DEPLOY_GUARD_PRODUCTION_PROJECT"],
    [(r) => { r.body.project = "celebrate-deal"; }, "STAGING_DEPLOY_GUARD_PRODUCTION_PROJECT"],
    [(r) => { r.body.project = "something-else"; }, "STAGING_DEPLOY_GUARD_PROJECT"],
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
  for (const flag of ["--prod", "--production", "--target=production", "--target"]) {
    assert.throws(() => assertStagingOnlyDeploymentRequest({ ...validRequest(), argv: [flag] }), codeOf("STAGING_DEPLOY_GUARD_PRODUCTION_FLAG"), flag);
    assert.throws(() => buildStagingDeploymentRequest(SHA, [flag]), codeOf("STAGING_DEPLOY_GUARD_PRODUCTION_FLAG"), flag);
  }
});

test("a Vercel answer is accepted only for a Preview of the staging project at the exact sha", () => {
  assert.deepEqual(assertStagingDeployment(stagingDeployment(), SHA), { id: DEPLOYMENT_ID, host: HOST });
  assert.deepEqual(assertStagingDeployment(stagingDeployment({ projectId: undefined, project: { id: VERCEL_STAGING_PROJECT_ID, name: "celebrate-deal-staging" } }), SHA), { id: DEPLOYMENT_ID, host: HOST });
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
    [{ meta: { githubCommitSha: SHA, githubCommitRef: "master" } }, "STAGING_DEPLOY_GUARD_REF"],
  ];
  for (const [override, code] of refusals) {
    assert.throws(() => assertStagingDeployment(stagingDeployment(override), SHA), codeOf(code), JSON.stringify(override));
  }
});

test("preflight is BLOCKED without the deploy token and skips a commit that is no longer master's tip", async () => {
  const fetchImpl = async () => json(200, { object: { sha: SHA } });
  await assert.rejects(runPreflight({ SOURCE_SHA: SHA, HAS_DEPLOY_TOKEN: "false", GITHUB_TOKEN }, { fetchImpl }), codeOf("BLOCKED_DEPLOY_TOKEN_MISSING"));
  await assert.rejects(runPreflight({ SOURCE_SHA: SHA, HAS_DEPLOY_TOKEN: "", GITHUB_TOKEN }, { fetchImpl }), codeOf("BLOCKED_DEPLOY_TOKEN_MISSING"));
  assert.deepEqual(await runPreflight({ SOURCE_SHA: SHA, HAS_DEPLOY_TOKEN: "true", GITHUB_TOKEN }, { fetchImpl }),
    { proceed: true, reason: "READY", sha: SHA, ref: "staging-deploy/884bddeb" });
  const newer = async () => json(200, { object: { sha: OTHER_SHA } });
  assert.equal((await runPreflight({ SOURCE_SHA: SHA, HAS_DEPLOY_TOKEN: "true", GITHUB_TOKEN }, { fetchImpl: newer })).proceed, false);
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
  let aliasAssigned = false;
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    calls.push({ url, method, init });
    if (url.startsWith("https://api.github.com/")) {
      assert.equal(init.headers.Authorization, `Bearer ${GITHUB_TOKEN}`);
      if (url.endsWith("/git/ref/heads/staging-deploy/884bddeb")) return options.refMissing ? json(404, {}) : json(200, { object: { sha: SHA } });
      if (url.includes("/deployments?")) {
        return json(200, options.noLineage ? [] : [{ id: 77, sha: SHA, ref: SHA, environment: "Preview – celebrate-deal-staging", production_environment: false, creator: { login: "vercel[bot]", type: "Bot" } }]);
      }
      if (url.includes("/deployments/77/statuses")) return json(200, [vercelStatus()]);
      if (url.includes(`/compare/${SHA}...master`)) return json(200, { status: "identical", merge_base_commit: { sha: SHA } });
      throw new Error(`unexpected GitHub call ${url}`);
    }
    if (url.startsWith("https://api.vercel.com/")) {
      assert.equal(init.headers.Authorization, `Bearer ${VERCEL_TOKEN}`);
      if (url === VERCEL_CREATE_DEPLOYMENT_URL && method === "POST") {
        if (options.createStatus) return json(options.createStatus, { error: { code: "rate_limited", message: "secret-ish provider text" } });
        return json(200, stagingDeployment({ readyState: "QUEUED", ...options.createOverride }));
      }
      if (url === `https://api.vercel.com/v13/deployments/${DEPLOYMENT_ID}?slug=a25814740s-projects`) {
        readPolls += 1;
        const state = options.finalState ?? "READY";
        return json(200, stagingDeployment({ readyState: readPolls < 3 ? "BUILDING" : state }));
      }
      if (url === `https://api.vercel.com/v2/deployments/${DEPLOYMENT_ID}/aliases?slug=a25814740s-projects` && method === "POST") {
        assert.deepEqual(JSON.parse(init.body), { alias: STAGING_ALIAS_HOST });
        aliasAssigned = true;
        return json(200, { uid: "alias-uid", alias: STAGING_ALIAS_HOST, created: "2026-12-03T00:00:00.000Z" });
      }
      if (url === `https://api.vercel.com/v4/aliases/${STAGING_ALIAS_HOST}?slug=a25814740s-projects`) {
        return json(200, { alias: STAGING_ALIAS_HOST, deploymentId: options.aliasDeploymentId ?? DEPLOYMENT_ID, projectId: VERCEL_STAGING_PROJECT_ID, redirect: null, deletedAt: null });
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
  };
}

const deployEnv = { SOURCE_SHA: SHA, VERCEL_STAGING_DEPLOY_TOKEN: VERCEL_TOKEN, GITHUB_TOKEN };

test("deploy waits for READY, proves lineage before the alias moves, then proves the alias serves it", async () => {
  const world = fakeWorld();
  const result = await runDeploy(deployEnv, world.deps);
  assert.deepEqual(result, { sha: SHA, ref: "staging-deploy/884bddeb", deploymentId: DEPLOYMENT_ID, deploymentHost: HOST, alias: STAGING_ALIAS_HOST });
  const index = (predicate) => world.calls.findIndex(predicate);
  const create = index((c) => c.url === VERCEL_CREATE_DEPLOYMENT_URL);
  const lineage = index((c) => c.url.includes("/deployments/77/statuses"));
  const master = index((c) => c.url.includes("/compare/"));
  const aliasPost = index((c) => c.url.includes("/aliases?") && c.method === "POST");
  const health = index((c) => c.url.endsWith("/api/health"));
  assert.ok(create >= 0 && create < lineage && lineage < master && master < aliasPost && aliasPost < health);
  assert.deepEqual(JSON.parse(world.calls[create].init.body), validRequest().body);
  // No call ever carries the Vercel token to anything but api.vercel.com.
  for (const call of world.calls) {
    if (!call.url.startsWith("https://api.vercel.com/")) assert.doesNotMatch(JSON.stringify(call.init.headers ?? {}), new RegExp(VERCEL_TOKEN, "u"));
  }
});

test("deploy refuses before creating anything when the token or the deploy ref is missing", async () => {
  const world = fakeWorld({ refMissing: true });
  await assert.rejects(runDeploy({ ...deployEnv, VERCEL_STAGING_DEPLOY_TOKEN: "" }, world.deps), codeOf("BLOCKED_DEPLOY_TOKEN_MISSING"));
  await assert.rejects(runDeploy(deployEnv, world.deps), codeOf("STAGING_DEPLOY_REF_MISSING"));
  assert.equal(world.calls.some((c) => c.url.startsWith("https://api.vercel.com/")), false);
});

test("deploy stops without touching the alias when Vercel answers production, fails the build or lineage is missing", async () => {
  for (const [options, code] of [
    [{ createOverride: { target: "production" } }, "STAGING_DEPLOY_GUARD_PRODUCTION_TARGET"],
    [{ createOverride: { name: "celebrate-deal", projectId: "prj_production" } }, "STAGING_DEPLOY_GUARD_PROJECT"],
    [{ finalState: "ERROR" }, "VERCEL_DEPLOY_NOT_READY"],
    [{ createStatus: 429 }, "VERCEL_DEPLOY_CREATE_REJECTED"],
    [{ noLineage: true }, "STAGING_DEPLOY_LINEAGE_UNVERIFIED"],
  ]) {
    const world = fakeWorld(options);
    await assert.rejects(runDeploy(deployEnv, world.deps), (error) => {
      assert.equal(error.code, code, JSON.stringify(options));
      assert.doesNotMatch(`${error.message} ${error.detail}`, /secret-ish|vercel-test-token/u);
      return true;
    });
    assert.equal(world.aliasAssigned, false, JSON.stringify(options));
  }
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
  const keptShas = master.slice(0, KEEP_DEPLOY_REFS);
  for (const sha of keptShas) assert.equal(doomed.includes(`refs/heads/staging-deploy/${sha.slice(0, 8)}`), false);
  assert.equal(doomed.includes(`refs/heads/staging-deploy/${master[25].slice(0, 8)}`), false, "current run's ref is kept");
  assert.ok(doomed.includes(`refs/heads/staging-deploy/${unknown.slice(0, 8)}`), "a ref outside recent master history is pruned");
  assert.equal(doomed.includes("refs/heads/staging-deploy/manual-test"), false);
  assert.equal(doomed.includes("refs/heads/staging-deploy/deadbeef"), false);
  for (const item of doomed) assert.match(item, /^refs\/heads\/staging-deploy\/[0-9a-f]{8}$/u);
  assert.equal(doomed.length, 30 + 1 - KEEP_DEPLOY_REFS - 1);
});

test("prune deletes only through the staging-deploy ref endpoint", async () => {
  const shas = Array.from({ length: 12 }, (_, i) => `${String(i).padStart(2, "0")}${"b".repeat(38)}`);
  const deletes = [];
  const result = await runPrune({ GITHUB_TOKEN, SOURCE_SHA: shas[0] }, {
    fetchImpl: async (url, init = {}) => {
      const target = String(url);
      if (init.method === "DELETE") { deletes.push(target); return new Response(null, { status: 204 }); }
      if (target.includes("/git/matching-refs/heads/staging-deploy/")) return json(200, shas.map((sha) => ({ ref: `refs/heads/staging-deploy/${sha.slice(0, 8)}`, object: { type: "commit", sha } })));
      if (target.includes("/commits?sha=master")) return json(200, shas.map((sha) => ({ sha })));
      throw new Error(`unexpected ${target}`);
    },
  });
  assert.deepEqual(result.deleted, shas.slice(KEEP_DEPLOY_REFS).map((sha) => `staging-deploy/${sha.slice(0, 8)}`));
  for (const target of deletes) assert.match(target, /^https:\/\/api\.github\.com\/repos\/Forty-s-AI-Company\/CelebrateDeal\/git\/refs\/heads\/staging-deploy\/[0-9a-f]{8}$/u);
});
