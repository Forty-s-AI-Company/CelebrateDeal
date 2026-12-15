import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import yaml from "js-yaml";

import { DEPLOY_TOKEN_SECRET, PROJECT_ID_VARIABLE, RECEIPT_DIRECTORY, ROLLBACK_FLOOR_VARIABLE } from "./production-deploy.mjs";
import { ALLOWED_ACTORS_VARIABLE } from "./production-dispatch-guard.mjs";

// A12-01: locks the shape of the Production deploy and rollback workflows.
const read = (name) => fs.readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
const deploySource = read("production-deploy.yml");
const rollbackSource = read("production-rollback.yml");
const deployWorkflow = yaml.load(deploySource);
const rollbackWorkflow = yaml.load(rollbackSource);
const migrateWorkflow = yaml.load(read("production-migrate.yml"));
const { authorize, preflight, "migration-check": migrationCheck, "create-ref": createRef, deploy } = deployWorkflow.jobs;
const { authorize: rollbackAuthorize, rollback } = rollbackWorkflow.jobs;
// N-1 (c): allowed account + typed phrase, details in scripts/production-dispatch-guard.test.mjs.
const DEPLOY_GUARD = "node scripts/production-dispatch-guard.mjs deploy";
const ROLLBACK_GUARD = "node scripts/production-dispatch-guard.mjs rollback";
const PROTECTED = "github.ref == 'refs/heads/master' && github.ref_protected";
const TARGET_SHA = "${{ needs.preflight.outputs.sha }}";
const secretNames = (value) => [...new Set([...JSON.stringify(value).matchAll(/secrets\.(\w+)/gu)].map((match) => match[1]))];
const variableNames = (value) => [...new Set([...JSON.stringify(value).matchAll(/vars\.(\w+)/gu)].map((match) => match[1]))];
const runs = (job) => job.steps.filter((step) => step.run).map((step) => step.run);
const allJobs = () => [...Object.entries(deployWorkflow.jobs), ...Object.entries(rollbackWorkflow.jobs).map(([id, job]) => [`rollback:${id}`, job])];

test("manual dispatch only, from protected master, one release at a time", () => {
  for (const workflow of [deployWorkflow, rollbackWorkflow]) {
    assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
    assert.deepEqual(workflow.permissions, {});
    assert.deepEqual(workflow.concurrency, { group: "production-release", "cancel-in-progress": false });
  }
  assert.notEqual(deployWorkflow.concurrency.group, migrateWorkflow.concurrency.group, "a release never cancels a waiting migration");
  const inputs = deployWorkflow.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(inputs), ["sha", "alias_mode", "confirm"]);
  assert.equal(inputs.sha.required, true);
  assert.equal(inputs.sha.type, "string");
  assert.equal(inputs.alias_mode.type, "choice");
  assert.deepEqual(inputs.alias_mode.options, ["skip", "switch"]);
  assert.equal(inputs.alias_mode.default, "skip", "nothing public changes unless switch is chosen");
  assert.deepEqual(Object.keys(rollbackWorkflow.on.workflow_dispatch.inputs), ["target", "confirm"]);
  assert.equal(rollbackWorkflow.on.workflow_dispatch.inputs.target.required, true);
  for (const workflow of [deployWorkflow, rollbackWorkflow]) assert.equal(workflow.on.workflow_dispatch.inputs.confirm.required, true);

  assert.deepEqual(Object.keys(deployWorkflow.jobs), ["authorize", "preflight", "migration-check", "create-ref", "deploy"]);
  assert.deepEqual(Object.keys(rollbackWorkflow.jobs), ["authorize", "rollback"]);
  const entry = `\${{ github.repository == 'Forty-s-AI-Company/CelebrateDeal' && ${PROTECTED} }}`;
  for (const job of [authorize, rollbackAuthorize, preflight, rollback]) assert.equal(job.if, entry);
  // Jobs that hold a Production secret check protected master themselves.
  for (const job of [migrationCheck, deploy]) assert.equal(job.if, `\${{ ${PROTECTED} && needs.preflight.outputs.sha != '' }}`);
  for (const job of [authorize, rollbackAuthorize]) assert.equal(job.needs, undefined);
  assert.equal(preflight.needs, "authorize");
  assert.equal(rollback.needs, "authorize");
  assert.deepEqual(migrationCheck.needs, ["authorize", "preflight"]);
  assert.deepEqual(createRef.needs, ["authorize", "preflight", "migration-check"], "nothing is created before the migration check (and its approval)");
  assert.deepEqual(deploy.needs, ["authorize", "preflight", "migration-check", "create-ref"], "migration before code");
  assert.equal(createRef.if, undefined, "runs only after every earlier job succeeded");
  for (const [id, job] of allJobs()) assert.match(job["runs-on"], /^ubuntu-(?:latest|24\.04)$/u, id);
});

test("every job holding a Production secret is in the `production` environment, which the workflow cannot bypass", () => {
  for (const job of [migrationCheck, deploy, rollback]) assert.equal(job.environment, "production");
  for (const job of [authorize, rollbackAuthorize, preflight, createRef]) {
    assert.equal(job.environment, undefined);
    assert.deepEqual(secretNames(job), []);
  }
  assert.deepEqual(variableNames(preflight), []);
  for (const job of [authorize, rollbackAuthorize, createRef]) assert.deepEqual(variableNames(job), [ALLOWED_ACTORS_VARIABLE]);
  assert.deepEqual(secretNames(migrationCheck), ["PRODUCTION_DATABASE_URL"]);
  assert.deepEqual(variableNames(migrationCheck), [ALLOWED_ACTORS_VARIABLE]);
  // The database secret and the Vercel token never share a job.
  for (const job of [deploy, rollback]) {
    assert.deepEqual(secretNames(job), [DEPLOY_TOKEN_SECRET]);
    assert.deepEqual(variableNames(job), [ALLOWED_ACTORS_VARIABLE, PROJECT_ID_VARIABLE, ROLLBACK_FLOOR_VARIABLE]);
  }
  for (const source of [deploySource, rollbackSource]) {
    assert.doesNotMatch(source, /pull_request|schedule:|workflow_call|workflow_run|secrets:\s*inherit|toJSON\((?:secrets|vars)\)|continue-on-error|deployment:\s*false/iu);
    assert.doesNotMatch(source, /STAGING_|celebrate-deal-staging|staging-auto-deploy\.mjs|vercel deploy|--prod\b|migrate (?:deploy|reset)|db push/u);
  }
});

test("least-privilege token per job", () => {
  assert.deepEqual(authorize.permissions, { contents: "read" });
  assert.deepEqual(rollbackAuthorize.permissions, { contents: "read" });
  assert.deepEqual(preflight.permissions, { contents: "read" });
  assert.deepEqual(migrationCheck.permissions, { contents: "read" });
  assert.deepEqual(createRef.permissions, { contents: "write" });
  assert.deepEqual(deploy.permissions, { contents: "read" });
  assert.deepEqual(rollback.permissions, { contents: "read" });
});

test("secrets and inputs reach steps only as env, after the guard tests, and never next to npm packages and the token", () => {
  for (const [id, job] of allJobs()) {
    for (const step of job.steps) {
      assert.doesNotMatch(step.run ?? "", /\$\{\{/u, `${id}: ${step.name}`);
      assert.equal(step["continue-on-error"], undefined, `${id}: ${step.name}`);
    }
    const firstSecret = job.steps.findIndex((step) => secretNames(step).length > 0);
    if (firstSecret === -1) continue;
    const guard = job.steps.findIndex((step) => /node --test /u.test(step.run ?? ""));
    assert.ok(guard !== -1 && guard < firstSecret, `${id}: guard tests run before the secret`);
    for (const step of job.steps.filter((candidate) => secretNames(candidate).length > 0 || variableNames(candidate).length > 0)) {
      assert.ok(step.env && !step.with, `${id}: ${step.name}`);
    }
  }
  for (const job of [deploy, rollback]) {
    assert.equal(job.steps.some((step) => /\bnpm\b|\bnpx\b/u.test(step.run ?? "")), false, "no npm package next to the deploy token");
    const node = job.steps.find((step) => step.uses?.startsWith("actions/setup-node@"));
    assert.equal(node.with["package-manager-cache"], false);
    assert.equal(node.with.cache, undefined);
  }
  const inputUses = (source) => [...new Set([...source.matchAll(/\$\{\{\s*inputs\.(\w+)\s*\}\}/gu)].map((match) => match[1]))].sort();
  assert.deepEqual(inputUses(deploySource), ["alias_mode", "confirm", "sha"]);
  assert.deepEqual(inputUses(rollbackSource), ["confirm", "target"]);
  assert.deepEqual(preflight.steps.find((step) => step.id === "preflight").env, { GITHUB_TOKEN: "${{ github.token }}", SOURCE_SHA: "${{ inputs.sha }}" });
});

test("the migration check runs master's guards against the exact commit's migrations and stops unless it is up to date", () => {
  const [tooling, target] = migrationCheck.steps;
  assert.equal(tooling.with.ref, undefined, "scripts, Prisma CLI and guards come from the dispatched protected master");
  assert.deepEqual(target.with, { ref: TARGET_SHA, path: ".release-target", "sparse-checkout": "prisma", "persist-credentials": false });
  assert.equal(runs(migrationCheck).length, 6);
  assert.deepEqual(runs(migrationCheck).slice(0, 4), [
    DEPLOY_GUARD,
    "npm ci --ignore-scripts",
    "node node_modules/@prisma/engines/scripts/postinstall.js",
    "node --test scripts/staging-migrate.test.mjs scripts/production-migrate.test.mjs",
  ]);
  const swap = migrationCheck.steps.at(-2);
  assert.equal(secretNames(swap).length, 0);
  assert.match(swap.run, /^set -euo pipefail\n/u);
  assert.match(swap.run, /cp -R \.release-target\/prisma\/migrations prisma\/migrations\n/u);
  assert.match(swap.run, /cp \.release-target\/prisma\/schema\.prisma prisma\/schema\.prisma\n/u);
  assert.match(swap.run, /rm -rf \.release-target\n/u, "nothing else of the target commit stays in the workspace");
  assert.doesNotMatch(swap.run, /scripts|node_modules|package|prisma\.config/u, "only migrations and schema move");
  const check = migrationCheck.steps.at(-1);
  assert.deepEqual(check.env, { PRODUCTION_DATABASE_URL: "${{ secrets.PRODUCTION_DATABASE_URL }}" });
  assert.match(check.run, /^set -euo pipefail\n/u);
  assert.match(check.run, /output="\$\(node scripts\/production-migrate\.mjs status\)" \|\| code=\$\?/u);
  assert.match(check.run, /test "\$code" -eq 0/u);
  assert.match(check.run, /grep --quiet --line-regexp 'Database schema is up to date!' <<<"\$output"/u);
  assert.match(check.run, /exit 1/u);
  // status only: never deploy, resolve or a backup id from here.
  assert.doesNotMatch(check.run, /production-migrate\.mjs (?:deploy|resolve)|BACKUP_RUN_ID|\btee\b|>\s*"?\$RUNNER_TEMP/u);
});

test("create-ref, deploy and rollback run the protected master release script with fixed commands", () => {
  assert.deepEqual(runs(authorize), [DEPLOY_GUARD]);
  assert.deepEqual(runs(rollbackAuthorize), [ROLLBACK_GUARD]);
  assert.deepEqual(runs(preflight), ["node --test scripts/production-deploy.test.mjs", "node scripts/production-deploy.mjs preflight"]);
  assert.deepEqual(runs(createRef), [DEPLOY_GUARD, "node scripts/production-deploy.mjs create-ref"]);
  assert.deepEqual(createRef.steps.at(-1).env, { GITHUB_TOKEN: "${{ github.token }}", SOURCE_SHA: TARGET_SHA });
  assert.deepEqual(runs(deploy), [DEPLOY_GUARD, "node --test scripts/production-deploy.test.mjs", "node scripts/production-deploy.mjs deploy"]);
  assert.deepEqual(runs(rollback), [ROLLBACK_GUARD, "node --test scripts/production-deploy.test.mjs", "node scripts/production-deploy.mjs rollback"]);
  const deployStep = deploy.steps.find((step) => step.run === "node scripts/production-deploy.mjs deploy");
  assert.deepEqual(deployStep.env, {
    GITHUB_TOKEN: "${{ github.token }}",
    SOURCE_SHA: TARGET_SHA,
    ALIAS_MODE: "${{ inputs.alias_mode }}",
    [DEPLOY_TOKEN_SECRET]: `\${{ secrets.${DEPLOY_TOKEN_SECRET} }}`,
    [PROJECT_ID_VARIABLE]: `\${{ vars.${PROJECT_ID_VARIABLE} }}`,
    [ROLLBACK_FLOOR_VARIABLE]: `\${{ vars.${ROLLBACK_FLOOR_VARIABLE} }}`,
  });
  const rollbackStep = rollback.steps.find((step) => step.run === "node scripts/production-deploy.mjs rollback");
  assert.deepEqual(rollbackStep.env, {
    GITHUB_TOKEN: "${{ github.token }}",
    ROLLBACK_TARGET: "${{ inputs.target }}",
    [DEPLOY_TOKEN_SECRET]: `\${{ secrets.${DEPLOY_TOKEN_SECRET} }}`,
    [PROJECT_ID_VARIABLE]: `\${{ vars.${PROJECT_ID_VARIABLE} }}`,
    [ROLLBACK_FLOOR_VARIABLE]: `\${{ vars.${ROLLBACK_FLOOR_VARIABLE} }}`,
  });
  for (const [job, step] of [[deploy, deployStep], [rollback, rollbackStep]]) {
    assert.ok(step["timeout-minutes"] > 0 && step["timeout-minutes"] + 5 <= job["timeout-minutes"], "the receipt upload still runs after a step timeout");
  }
});

test("production-deploy/* branches never trigger a Vercel Git deployment on their own", () => {
  const config = JSON.parse(fs.readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
  assert.equal(config.git?.deploymentEnabled?.["production-deploy/**"], false);
  assert.equal(config.git?.deploymentEnabled?.master, false);
  assert.equal(config.git?.deploymentEnabled?.["staging-deploy/**"], undefined, "staging deploy refs are unchanged");
});

test("actions are pinned, checkout keeps no credentials and receipts are uploaded always()", () => {
  for (const [id, job] of allJobs()) {
    for (const step of job.steps.filter((candidate) => candidate.uses)) assert.match(step.uses, /@[0-9a-f]{40}$/u, `${id}: ${step.name}`);
    for (const step of job.steps.filter((candidate) => /actions\/checkout@/u.test(candidate.uses ?? ""))) {
      assert.equal(step.with["persist-credentials"], false, id);
      if (step.with.path !== ".release-target") assert.equal(step.with.ref, undefined, `${id} runs the protected master scripts that were dispatched`);
    }
  }
  for (const job of [deploy, rollback]) {
    const upload = job.steps.at(-1);
    assert.match(upload.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/u);
    assert.equal(upload.if, "${{ always() }}", "a failed, timed-out or cancelled run still keeps its receipt");
    assert.equal(upload.with.path, `\${{ runner.temp }}/${RECEIPT_DIRECTORY}/`);
  }
  assert.equal(deploy.steps.at(-1).with.name, "production-deploy-${{ github.run_id }}");
  assert.equal(rollback.steps.at(-1).with.name, "production-rollback-${{ github.run_id }}");
});
