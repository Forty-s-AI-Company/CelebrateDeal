import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import yaml from "js-yaml";

const source = fs.readFileSync(new URL("../.github/workflows/staging-auto-deploy.yml", import.meta.url), "utf8");
const workflow = yaml.load(source);
const { preflight, "create-ref": createRef, deploy, prune } = workflow.jobs;
// Dedicated environment holding only VERCEL_STAGING_DEPLOY_TOKEN; its branch policy allows master only.
const DEPLOY_ENVIRONMENT = { name: "staging-auto-deploy", deployment: false };
const TARGET_SHA = "${{ needs.preflight.outputs.sha }}";
const secretNames = (value) => [...JSON.stringify(value).matchAll(/secrets\.(\w+)/gu)].map((match) => match[1]);

test("runs on master pushes and manual dispatch only, one deploy at a time", () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), ["push", "workflow_dispatch"]);
  assert.deepEqual(workflow.on.push, { branches: ["master"] });
  assert.equal(workflow.on.workflow_dispatch, null);
  assert.deepEqual(workflow.concurrency, { group: "staging-auto-deploy", "cancel-in-progress": false });
  assert.equal(preflight.if, "${{ github.repository == 'Forty-s-AI-Company/CelebrateDeal' && github.ref == 'refs/heads/master' && github.ref_protected }}");
  assert.deepEqual(Object.keys(workflow.jobs), ["preflight", "create-ref", "deploy", "prune"]);
  assert.equal(createRef.needs, "preflight");
  assert.equal(createRef.if, "${{ needs.preflight.outputs.sha != '' }}");
  assert.deepEqual(preflight.outputs, { sha: "${{ steps.preflight.outputs.sha }}" });
  assert.deepEqual(deploy.needs, ["preflight", "create-ref"]);
  assert.equal(deploy.if, undefined, "deploy only runs after create-ref succeeded");
});

test("permissions are least privilege and contents: write never shares a job with the Vercel token", () => {
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(preflight.permissions, { contents: "read" });
  assert.deepEqual(createRef.permissions, { contents: "write" });
  assert.deepEqual(deploy.permissions, { contents: "read", deployments: "read" });
  assert.deepEqual(prune.permissions, { contents: "write" });
  for (const job of [createRef, prune]) {
    assert.equal(job.environment, undefined);
    assert.deepEqual(secretNames(job), []);
  }
});

test("the deploy token lives in its own environment and only the deploy step receives its value", () => {
  assert.deepEqual(preflight.environment, DEPLOY_ENVIRONMENT);
  assert.deepEqual(deploy.environment, DEPLOY_ENVIRONMENT);
  const check = preflight.steps.find((step) => step.id === "preflight");
  assert.deepEqual(check.env, {
    GITHUB_TOKEN: "${{ github.token }}",
    SOURCE_SHA: "${{ github.sha }}",
    HAS_DEPLOY_TOKEN: "${{ secrets.VERCEL_STAGING_DEPLOY_TOKEN != '' }}",
  });
  assert.equal(check.run, "node scripts/staging-auto-deploy.mjs preflight");
  const valueSteps = deploy.steps.filter((step) => secretNames(step).length > 0);
  assert.equal(valueSteps.length, 1);
  assert.deepEqual(valueSteps[0].env, {
    GITHUB_TOKEN: "${{ github.token }}",
    SOURCE_SHA: TARGET_SHA,
    VERCEL_STAGING_DEPLOY_TOKEN: "${{ secrets.VERCEL_STAGING_DEPLOY_TOKEN }}",
  });
  assert.equal(valueSteps[0].run, "node scripts/staging-auto-deploy.mjs deploy");
  assert.deepEqual([...new Set(secretNames(workflow))], ["VERCEL_STAGING_DEPLOY_TOKEN"]);
  assert.equal(deploy.env, undefined);
  // No step can reach secrets by a computed name or serialize all of them.
  assert.doesNotMatch(source, /secrets\[|toJSON\(\s*secrets/u);
});

test("every job after preflight works on the sha preflight picked, never on the pushed sha", () => {
  for (const job of [createRef, deploy, prune]) {
    const steps = job.steps.filter((step) => /staging-auto-deploy\.mjs/u.test(step.run ?? ""));
    assert.equal(steps.length, 1);
    assert.equal(steps[0].env.SOURCE_SHA, TARGET_SHA);
  }
});

test("the guard tests run before any secret is evaluated", () => {
  const guard = preflight.steps.findIndex((step) => step.run === "node --test scripts/staging-auto-deploy.test.mjs");
  const check = preflight.steps.findIndex((step) => step.id === "preflight");
  assert.ok(guard >= 0 && guard < check);
});

test("no step can deploy production, use the Vercel CLI or run arbitrary install scripts", () => {
  assert.doesNotMatch(source, /--prod\b|--production\b|target:\s*production|"target"\s*:\s*"production"/u);
  assert.doesNotMatch(source, /\bvercel\s+(?:deploy|alias|promote|--prod)/u);
  assert.doesNotMatch(source, /npm (?:ci|install)|npx /u);
  const runs = Object.values(workflow.jobs).flatMap((job) => job.steps.filter((step) => step.run).map((step) => step.run));
  for (const run of runs) {
    assert.match(run, /^node (?:--test scripts\/staging-auto-deploy\.test\.mjs|scripts\/staging-auto-deploy\.mjs (?:preflight|create-ref|deploy|prune))$/u, run);
  }
});

test("every job checks out without persisted credentials and pins actions to SHAs", () => {
  for (const job of Object.values(workflow.jobs)) {
    const checkout = job.steps.find((step) => /actions\/checkout@/u.test(step.uses ?? ""));
    assert.equal(checkout.with["persist-credentials"], false);
    assert.equal(checkout.with.ref, undefined, "always the pushed master commit");
    for (const step of job.steps.filter((candidate) => candidate.uses)) assert.match(step.uses, /@[0-9a-f]{40}$/u);
    assert.ok(Number.isInteger(job["timeout-minutes"]));
  }
});

test("prune runs after any deploy outcome but only once the branch exists", () => {
  assert.deepEqual(prune.needs, ["preflight", "create-ref", "deploy"]);
  assert.equal(prune.if, "${{ always() && needs.create-ref.result == 'success' }}");
});

test("master still cannot trigger a Vercel Git deployment by itself", () => {
  const config = JSON.parse(fs.readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
  assert.equal(config.git?.deploymentEnabled?.master, false);
});
