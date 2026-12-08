import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import yaml from "js-yaml";

import { PRISMA_TIMEOUT_MS } from "./staging-migrate.mjs";

const source = fs.readFileSync(new URL("../.github/workflows/staging-auto-deploy.yml", import.meta.url), "utf8");
const workflow = yaml.load(source);
const { preflight, "create-ref": createRef, migrate, deploy, prune } = workflow.jobs;
const manualMigrate = yaml.load(fs.readFileSync(new URL("../.github/workflows/staging-migrate.yml", import.meta.url), "utf8"));
// Dedicated environment holding only VERCEL_STAGING_DEPLOY_TOKEN; its branch policy allows master only.
const DEPLOY_ENVIRONMENT = { name: "staging-auto-deploy", deployment: false };
// The environment holding STAGING_DATABASE_URL, shared with the manual staging-migrate.yml.
const MIGRATE_ENVIRONMENT = { name: "Preview – celebrate-deal-staging", deployment: false };
const MIGRATE_STEP_RUN = "node scripts/staging-migrate.mjs deploy";
const TARGET_SHA = "${{ needs.preflight.outputs.sha }}";
const secretNames = (value) => [...JSON.stringify(value).matchAll(/secrets\.(\w+)/gu)].map((match) => match[1]);

test("runs on master pushes and manual dispatch only, one deploy at a time", () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), ["push", "workflow_dispatch"]);
  assert.deepEqual(workflow.on.push, { branches: ["master"] });
  assert.equal(workflow.on.workflow_dispatch, null);
  assert.deepEqual(workflow.concurrency, { group: "staging-auto-deploy", "cancel-in-progress": false });
  assert.equal(preflight.if, "${{ github.repository == 'Forty-s-AI-Company/CelebrateDeal' && github.ref == 'refs/heads/master' && github.ref_protected }}");
  assert.deepEqual(Object.keys(workflow.jobs), ["preflight", "create-ref", "migrate", "deploy", "prune"]);
  assert.equal(createRef.needs, "preflight");
  assert.equal(createRef.if, "${{ needs.preflight.outputs.sha != '' }}");
  assert.deepEqual(preflight.outputs, { sha: "${{ steps.preflight.outputs.sha }}" });
  assert.deepEqual(migrate.needs, ["preflight", "create-ref"]);
  // The job holding the staging DB secret checks protected master itself, not only through preflight.
  assert.equal(migrate.if, "${{ github.ref == 'refs/heads/master' && github.ref_protected && needs.preflight.outputs.sha != '' }}");
  assert.deepEqual(deploy.needs, ["preflight", "create-ref", "migrate"]);
  assert.equal(deploy.if, undefined, "deploy only runs after create-ref and migrate succeeded");
});

test("every job runs on a fresh GitHub-hosted runner", () => {
  // A self-hosted runner could keep the staging DB secret or the Vercel token on disk between jobs.
  for (const [id, job] of Object.entries(workflow.jobs)) assert.equal(job["runs-on"], "ubuntu-latest", id);
});

test("the Vercel token and the staging DB secret live in different environments and jobs", () => {
  // Merging the two environments would hand both secrets to every job that names either one.
  assert.notDeepEqual(DEPLOY_ENVIRONMENT.name, MIGRATE_ENVIRONMENT.name);
  assert.equal(migrate.environment.name, MIGRATE_ENVIRONMENT.name);
  for (const job of [preflight, deploy]) assert.equal(job.environment.name, DEPLOY_ENVIRONMENT.name);
  assert.ok(!secretNames(migrate).includes("VERCEL_STAGING_DEPLOY_TOKEN"));
  for (const job of [preflight, deploy]) assert.ok(!secretNames(job).includes("STAGING_DATABASE_URL"));
});

test("permissions are least privilege and contents: write never shares a job with the Vercel token", () => {
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(preflight.permissions, { contents: "read" });
  assert.deepEqual(createRef.permissions, { contents: "write" });
  assert.deepEqual(migrate.permissions, { contents: "read" });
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
  assert.deepEqual([...new Set(secretNames(workflow))].sort(), ["STAGING_DATABASE_URL", "VERCEL_STAGING_DEPLOY_TOKEN"]);
  assert.deepEqual(secretNames(preflight), ["VERCEL_STAGING_DEPLOY_TOKEN"]);
  assert.deepEqual(secretNames(deploy), ["VERCEL_STAGING_DEPLOY_TOKEN"]);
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
  // The migration chain applied must be the one deploy ships, even when preflight picked a newer tip.
  const checkout = migrate.steps.find((step) => /actions\/checkout@/u.test(step.uses ?? ""));
  assert.equal(checkout.with.ref, TARGET_SHA);
});

test("pending migrations are applied before deploy with the manual staging-migrate guard, environment and secret", () => {
  const manual = manualMigrate.jobs.migrate;
  assert.deepEqual(migrate.environment, MIGRATE_ENVIRONMENT);
  assert.deepEqual(manual.environment, MIGRATE_ENVIRONMENT);
  // Same concurrency group as every workflow that writes the staging schema, so no two of their
  // jobs run at the same time. It does not order multi-step remediations, and a newer pending job
  // in the group cancels an older pending one (docs/launch/staging-auto-deploy.md).
  assert.deepEqual(migrate.concurrency, manualMigrate.concurrency);
  assert.deepEqual(migrate.concurrency, { group: "fixed-staging-migration-apply", "cancel-in-progress": false });
  // Above status + deploy at PRISMA_TIMEOUT_MS each plus setup, as in the manual workflow, so the
  // script's own timeout fires before GitHub kills the job mid-migration.
  assert.equal(migrate["timeout-minutes"], manual["timeout-minutes"]);
  assert.ok(migrate["timeout-minutes"] >= (2 * PRISMA_TIMEOUT_MS) / 60_000 + 5);
  const setupNode = (job) => job.steps.find((step) => /actions\/setup-node@/u.test(step.uses ?? ""));
  assert.deepEqual(setupNode(migrate), setupNode(manual));

  // Same commands as the manual workflow, in the same order; only the mode is fixed to deploy.
  const runs = (job) => job.steps.filter((step) => step.run).map((step) => step.run);
  assert.deepEqual(runs(manual), [
    "npm ci --ignore-scripts",
    "node node_modules/@prisma/engines/scripts/postinstall.js",
    "node --test scripts/staging-migrate.test.mjs",
    'node scripts/staging-migrate.mjs "$MIGRATE_MODE"',
  ]);
  assert.deepEqual(runs(migrate), [...runs(manual).slice(0, -1), MIGRATE_STEP_RUN]);

  // Only the last step references the database secret, after install, engine preload and guard
  // tests. This is not an isolation boundary: code run earlier in the same job (the Prisma engine
  // postinstall, test imports) shares the runner and could tamper with that step, so the trust
  // root is package-lock.json plus dependency review, exactly as for the manual workflow.
  const secretSteps = migrate.steps.filter((step) => secretNames(step).length > 0);
  assert.equal(secretSteps.length, 1);
  assert.equal(secretSteps[0], migrate.steps.at(-1));
  assert.equal(secretSteps[0].run, MIGRATE_STEP_RUN);
  assert.deepEqual(secretSteps[0].env, { STAGING_DATABASE_URL: "${{ secrets.STAGING_DATABASE_URL }}" });
  assert.deepEqual(secretNames(migrate), ["STAGING_DATABASE_URL"]);
  assert.equal(migrate.env, undefined);
  assert.equal(migrate.outputs, undefined, "nothing from the migrate job reaches later jobs");
});

test("a failed or diverged migration stops the run before deploy", () => {
  // staging-migrate.mjs exits non-zero on divergence, P3009, a status error or a failed apply
  // (scripts/staging-migrate.test.mjs); nothing here may turn that red step green.
  assert.doesNotMatch(source, /continue-on-error/u);
  for (const step of migrate.steps) assert.equal(step.if, undefined, step.name);
  assert.ok(deploy.needs.includes("migrate"));
  // The default success() condition skips deploy when migrate failed, was cancelled or skipped.
  assert.equal(deploy.if, undefined);
  // The database URL is only ever an env value, never interpolated into a shell command.
  for (const job of Object.values(workflow.jobs)) {
    for (const step of job.steps) assert.doesNotMatch(step.run ?? "", /secrets\.|STAGING_DATABASE_URL/u, step.name);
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
  // Only the migrate job installs, from the lockfile and without lifecycle scripts.
  assert.equal(source.match(/npm (?:ci|install)/gu)?.length, 1);
  assert.doesNotMatch(source, /npx |prisma (?:migrate|db)|migrate (?:reset|resolve|dev)|db push|--accept-data-loss/u);
  for (const [id, job] of Object.entries(workflow.jobs)) {
    for (const run of job.steps.filter((step) => step.run).map((step) => step.run)) {
      const allowed = id === "migrate"
        ? /^(?:npm ci --ignore-scripts|node node_modules\/@prisma\/engines\/scripts\/postinstall\.js|node --test scripts\/staging-migrate\.test\.mjs|node scripts\/staging-migrate\.mjs deploy)$/u
        : /^node (?:--test scripts\/staging-auto-deploy\.test\.mjs|scripts\/staging-auto-deploy\.mjs (?:preflight|create-ref|deploy|prune))$/u;
      assert.match(run, allowed, `${id}: ${run}`);
    }
  }
});

test("every job checks out without persisted credentials and pins actions to SHAs", () => {
  for (const job of Object.values(workflow.jobs)) {
    const checkout = job.steps.find((step) => /actions\/checkout@/u.test(step.uses ?? ""));
    assert.equal(checkout.with["persist-credentials"], false);
    // Scripts come from the pushed master commit; migrate needs the exact commit deploy ships.
    if (job === migrate) assert.equal(checkout.with.ref, TARGET_SHA);
    else assert.equal(checkout.with.ref, undefined, "always the pushed master commit");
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
