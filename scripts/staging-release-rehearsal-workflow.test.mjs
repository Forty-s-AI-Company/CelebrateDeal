import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import yaml from "js-yaml";

import { deployStepOutputs } from "./staging-auto-deploy.mjs";
import { PRISMA_TIMEOUT_MS } from "./staging-migrate.mjs";

const read = (name) => fs.readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
const workflow = yaml.load(read("staging-release-rehearsal.yml"));
const productionBackup = yaml.load(read("production-backup.yml"));
const autoDeploy = yaml.load(read("staging-auto-deploy.yml"));
const {
  preflight, "rollback-check": rollbackCheck, "rollback-ref": rollbackRef, "rollback-build": rollbackBuild,
  "backup-restore": backup, migrate, "create-ref": createRef, deploy, "alias-drill": drill,
} = workflow.jobs;
const STAGING_DB_ENVIRONMENT = { name: "Preview – celebrate-deal-staging", deployment: false };
const DEPLOY_ENVIRONMENT = { name: "staging-auto-deploy", deployment: false };
const PROTECTED = "github.ref == 'refs/heads/master' && github.ref_protected";
const TARGET_SHA = "${{ needs.preflight.outputs.sha }}";
const ROLLBACK_TARGET = "${{ needs.rollback-check.outputs.target_sha }}";
const secretNames = (value) => [...JSON.stringify(value).matchAll(/secrets\.(\w+)/gu)].map((match) => match[1]);
const runs = (job) => job.steps.filter((step) => step.run).map((step) => step.run);

test("manual dispatch on protected master only, serialized with the staging auto deploy", () => {
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  // One optional input: an older master commit to roll back to. The deploy target stays the fixed staging project.
  assert.deepEqual(workflow.on.workflow_dispatch, {
    inputs: {
      rollback_target_sha: {
        description: workflow.on.workflow_dispatch.inputs.rollback_target_sha.description,
        required: false,
        default: "",
        type: "string",
      },
    },
  });
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(workflow.concurrency, autoDeploy.concurrency);
  assert.deepEqual(Object.keys(workflow.jobs), ["preflight", "rollback-check", "rollback-ref", "rollback-build", "backup-restore", "migrate", "create-ref", "deploy", "alias-drill"]);
  assert.equal(preflight.if, `\${{ github.repository == 'Forty-s-AI-Company/CelebrateDeal' && ${PROTECTED} }}`);
  // Jobs holding the staging database secret, and the rollback check, check protected master themselves.
  for (const job of [rollbackCheck, backup, migrate]) assert.equal(job.if, `\${{ ${PROTECTED} && needs.preflight.outputs.sha != '' }}`);
  assert.equal(rollbackCheck.needs, "preflight");
  // The older commit's branch and Preview come before the backup and the migration (review
  // MINOR-2): an unacceptable target or a failed build stops the run with staging untouched.
  assert.deepEqual(rollbackRef.needs, ["preflight", "rollback-check"]);
  assert.deepEqual(rollbackBuild.needs, ["preflight", "rollback-check", "rollback-ref"]);
  assert.deepEqual(backup.needs, ["preflight", "rollback-check", "rollback-build"], "an unacceptable or unbuildable rollback target stops the run before the backup");
  assert.deepEqual(migrate.needs, ["preflight", "backup-restore"], "no migration without a verified backup first");
  assert.deepEqual(createRef.needs, ["preflight", "migrate"]);
  assert.deepEqual(deploy.needs, ["preflight", "create-ref", "migrate"], "migration before code, like Production");
  assert.deepEqual(drill.needs, ["preflight", "deploy", "rollback-check", "rollback-build"]);
  for (const job of [rollbackRef, rollbackBuild, createRef, deploy, drill]) assert.equal(job.if, undefined, "runs only after every earlier job succeeded");
  // Without a rollback target every step of the two rollback jobs is skipped and the jobs succeed,
  // so the run continues exactly as before.
  for (const job of [rollbackRef, rollbackBuild]) {
    for (const step of job.steps) assert.equal(step.if, "${{ needs.rollback-check.outputs.target_sha != '' }}", step.name);
  }
  // The input is read in exactly one place: the rollback check's env. Later jobs take its checked output.
  const inputUses = [...JSON.stringify(workflow.jobs).matchAll(/inputs\.(\w+)/gu)].map((match) => match[1]);
  assert.deepEqual(inputUses, ["rollback_target_sha"]);
  const check = rollbackCheck.steps.find((step) => step.id === "check");
  assert.deepEqual(check.env, { SOURCE_SHA: TARGET_SHA, ROLLBACK_TARGET_SHA: "${{ inputs.rollback_target_sha }}" });
  assert.equal(check.run, "node scripts/staging-release-rehearsal.mjs rollback-check");
  for (const [id, job] of Object.entries(workflow.jobs)) assert.match(job["runs-on"], /^ubuntu-(?:latest|24\.04)$/u, id);
});

test("never Production: no production environment, no PRODUCTION secret, staging environments only", () => {
  // Parsed workflow, so the header comment (which names what is excluded) is not scanned.
  assert.doesNotMatch(JSON.stringify(workflow), /PRODUCTION_|--prod\b|vercel deploy|migrate reset|db push|--accept-data-loss|continue-on-error/u);
  assert.deepEqual([...new Set(secretNames(workflow))].sort(), ["STAGING_DATABASE_URL", "VERCEL_STAGING_DEPLOY_TOKEN"]);
  for (const job of [backup, migrate]) assert.deepEqual(job.environment, STAGING_DB_ENVIRONMENT);
  for (const job of [preflight, rollbackBuild, deploy, drill]) assert.deepEqual(job.environment, DEPLOY_ENVIRONMENT);
  assert.equal(createRef.environment, undefined);
  assert.equal(rollbackRef.environment, undefined);
  assert.equal(rollbackCheck.environment, undefined);
  assert.deepEqual(secretNames(rollbackCheck), [], "the rollback check reads git history only");
  // The database secret and the Vercel token never share a job.
  for (const job of [backup, migrate]) assert.deepEqual([...new Set(secretNames(job))], ["STAGING_DATABASE_URL"]);
  for (const job of [rollbackBuild, deploy, drill]) assert.deepEqual([...new Set(secretNames(job))], ["VERCEL_STAGING_DEPLOY_TOKEN"]);
  assert.deepEqual(secretNames(createRef), []);
  assert.deepEqual(secretNames(rollbackRef), []);
});

test("least-privilege token per job", () => {
  assert.deepEqual(preflight.permissions, { contents: "read" });
  assert.deepEqual(rollbackCheck.permissions, { contents: "read" });
  assert.deepEqual(backup.permissions, { contents: "read" });
  assert.deepEqual(migrate.permissions, { contents: "read" });
  assert.deepEqual(createRef.permissions, { contents: "write" });
  assert.deepEqual(rollbackRef.permissions, { contents: "write" });
  assert.deepEqual(rollbackBuild.permissions, { contents: "read", deployments: "read" });
  assert.deepEqual(deploy.permissions, { contents: "read", deployments: "read" });
  assert.deepEqual(drill.permissions, { contents: "read" });
});

test("secrets and inputs reach steps only as env, after the guard tests", () => {
  for (const [id, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps) assert.doesNotMatch(step.run ?? "", /\$\{\{/u, `${id}: ${step.name}`);
    const firstSecret = job.steps.findIndex((step) => secretNames(step).length > 0);
    if (firstSecret === -1) continue;
    const guard = job.steps.findIndex((step) => /node --test /u.test(step.run ?? ""));
    // deploy runs staging-auto-deploy.mjs and rollback-build runs staging-release-rehearsal.mjs,
    // whose tests preflight (which both need) already ran.
    if (id === "deploy" || id === "rollback-build") assert.ok(preflight.steps.some((step) => /scripts\/staging-auto-deploy\.test\.mjs scripts\/staging-release-rehearsal\.test\.mjs/u.test(step.run ?? "")));
    else assert.ok(guard !== -1 && guard < firstSecret, `${id}: guard tests run before the secret`);
    for (const step of job.steps.slice(firstSecret)) {
      if (secretNames(step).length > 0) assert.ok(step.env && !step.with, `${id}: ${step.name}`);
    }
  }
});

test("backup-restore uses the Production backup's pinned image and age release", () => {
  const preload = (job) => job.steps.find((step) => /^Preload pinned PostgreSQL client and age/u.test(step.name));
  const ours = preload(backup);
  const theirs = preload(productionBackup.jobs.backup);
  assert.deepEqual(ours.env, theirs.env);
  assert.equal(ours.run, theirs.run);
  assert.deepEqual(runs(backup), [ours.run, "node --test scripts/staging-release-rehearsal.test.mjs", "node scripts/staging-release-rehearsal.mjs backup-restore"]);
  const secretStep = backup.steps.find((step) => secretNames(step).length > 0);
  assert.deepEqual(secretStep.env, { STAGING_DATABASE_URL: "${{ secrets.STAGING_DATABASE_URL }}" });
  assert.equal(backup.steps.some((step) => /npm (?:ci|install)/u.test(step.run ?? "")), false, "no npm package next to the secret");
});

test("migrate runs status, deploy and status with the staging migrate script and its group", () => {
  assert.deepEqual(migrate.concurrency, { group: "fixed-staging-migration-apply", "cancel-in-progress": false });
  assert.ok(migrate["timeout-minutes"] >= (4 * PRISMA_TIMEOUT_MS) / 60_000 + 5);
  assert.equal(migrate.steps[0].with.ref, TARGET_SHA);
  assert.deepEqual(runs(migrate).slice(0, 5), [
    "npm ci --ignore-scripts",
    "node node_modules/@prisma/engines/scripts/postinstall.js",
    "node --test scripts/staging-migrate.test.mjs",
    "node scripts/staging-migrate.mjs status",
    "node scripts/staging-migrate.mjs deploy",
  ]);
  const after = migrate.steps.at(-1);
  assert.match(after.run, /^set -euo pipefail\n/u);
  assert.match(after.run, /output="\$\(node scripts\/staging-migrate\.mjs status\)" \|\| code=\$\?/u);
  assert.match(after.run, /grep --quiet --line-regexp 'Database schema is up to date!' <<<"\$output"/u);
  // The status output begins with ::add-mask:: lines; it must not be written to a file.
  assert.doesNotMatch(after.run, /\btee\b|>\s*"?\$RUNNER_TEMP/u);
  for (const step of migrate.steps.filter((candidate) => secretNames(candidate).length > 0)) {
    assert.deepEqual(step.env, { STAGING_DATABASE_URL: "${{ secrets.STAGING_DATABASE_URL }}" });
  }
});

test("create-ref and deploy are the staging auto deploy steps; rollback-ref and rollback-build make the older target", () => {
  const sameStep = (ours, theirs) => {
    assert.equal(ours.run, theirs.run);
    assert.deepEqual(ours.env, theirs.env);
  };
  sameStep(createRef.steps.at(-1), autoDeploy.jobs["create-ref"].steps.at(-1));
  sameStep(deploy.steps.at(-1), autoDeploy.jobs.deploy.steps.at(-1));
  assert.equal(deploy.steps.at(-1).id, "deploy");
  assert.deepEqual(deploy.outputs, {
    deployment_id: "${{ steps.deploy.outputs.deployment_id }}",
    deployment_host: "${{ steps.deploy.outputs.deployment_host }}",
    previous_deployment_id: "${{ steps.deploy.outputs.previous_deployment_id }}",
  });
  // The keys staging-auto-deploy.mjs writes to GITHUB_OUTPUT are the ones this job exposes.
  const written = deployStepOutputs({ deploymentId: "dpl_New123", deploymentHost: "celebrate-deal-staging-new.vercel.app", previousAliasDeploymentId: "dpl_Old456" });
  assert.deepEqual(written.trimEnd().split("\n").map((line) => line.split("=", 1)[0]), Object.keys(deploy.outputs));
  assert.equal(deploy["timeout-minutes"], autoDeploy.jobs.deploy["timeout-minutes"]);
  assert.equal(deploy.steps.some((step) => step.id === "rollback-build"), false);
  assert.equal(createRef.steps.some((step) => step.if), false);

  // The older rollback target: its branch is made by the same create-ref command, and it is built
  // before the backup, the migration and this run's deploy, only when rollback-check passed a target on.
  const targetRef = rollbackRef.steps.at(-1);
  assert.equal(targetRef.run, autoDeploy.jobs["create-ref"].steps.at(-1).run);
  assert.equal(targetRef.if, "${{ needs.rollback-check.outputs.target_sha != '' }}");
  assert.deepEqual(targetRef.env, { GITHUB_TOKEN: "${{ github.token }}", SOURCE_SHA: ROLLBACK_TARGET });
  const build = rollbackBuild.steps.at(-1);
  assert.equal(build.id, "rollback-build");
  assert.equal(build.if, "${{ needs.rollback-check.outputs.target_sha != '' }}");
  assert.equal(build.run, "node scripts/staging-release-rehearsal.mjs rollback-build");
  assert.deepEqual(build.env, {
    GITHUB_TOKEN: "${{ github.token }}",
    SOURCE_SHA: TARGET_SHA,
    ROLLBACK_TARGET_SHA: ROLLBACK_TARGET,
    VERCEL_STAGING_DEPLOY_TOKEN: "${{ secrets.VERCEL_STAGING_DEPLOY_TOKEN }}",
  });
  assert.ok(rollbackBuild["timeout-minutes"] > build["timeout-minutes"], "the step timeout cuts the build before the job timeout");
  assert.deepEqual(rollbackBuild.outputs, {
    rollback_deployment_id: "${{ steps.rollback-build.outputs.rollback_deployment_id }}",
    rollback_deployment_host: "${{ steps.rollback-build.outputs.rollback_deployment_host }}",
  });
  assert.deepEqual(rollbackCheck.outputs, {
    target_sha: "${{ steps.check.outputs.target_sha }}",
    migrations: "${{ steps.check.outputs.migrations }}",
    migration_count: "${{ steps.check.outputs.migration_count }}",
  });
  // Full history, so the ancestry and the migrations between the two commits can be read locally.
  assert.equal(rollbackCheck.steps[0].with["fetch-depth"], 0);
  const guard = rollbackCheck.steps.findIndex((step) => /node --test /u.test(step.run ?? ""));
  assert.match(rollbackCheck.steps[guard].run, /scripts\/staging-rollback-compat\.test\.mjs/u);
  assert.ok(guard < rollbackCheck.steps.findIndex((step) => step.id === "check"));
  const check = preflight.steps.find((step) => step.id === "preflight");
  sameStep(check, autoDeploy.jobs.preflight.steps.find((step) => step.id === "preflight"));
});

test("alias-drill gets the deploy outputs and the token only as env", () => {
  const step = drill.steps.find((candidate) => secretNames(candidate).length > 0);
  assert.equal(step.run, "node scripts/staging-release-rehearsal.mjs alias-drill");
  assert.deepEqual(step.env, {
    GITHUB_TOKEN: "${{ github.token }}",
    SOURCE_SHA: TARGET_SHA,
    NEW_DEPLOYMENT_ID: "${{ needs.deploy.outputs.deployment_id }}",
    NEW_DEPLOYMENT_HOST: "${{ needs.deploy.outputs.deployment_host }}",
    PREVIOUS_DEPLOYMENT_ID: "${{ needs.deploy.outputs.previous_deployment_id }}",
    ROLLBACK_TARGET_SHA: ROLLBACK_TARGET,
    ROLLBACK_DEPLOYMENT_ID: "${{ needs.rollback-build.outputs.rollback_deployment_id }}",
    ROLLBACK_DEPLOYMENT_HOST: "${{ needs.rollback-build.outputs.rollback_deployment_host }}",
    ROLLBACK_MIGRATIONS: "${{ needs.rollback-check.outputs.migrations }}",
    VERCEL_STAGING_DEPLOY_TOKEN: "${{ secrets.VERCEL_STAGING_DEPLOY_TOKEN }}",
  });
});

test("alias-drill is cut by its own timeout and an always() step puts the alias back on the new deployment", () => {
  const drillIndex = drill.steps.findIndex((step) => step.run === "node scripts/staging-release-rehearsal.mjs alias-drill");
  const restoreIndex = drill.steps.findIndex((step) => step.run === "node scripts/staging-release-rehearsal.mjs alias-restore");
  assert.ok(drillIndex !== -1 && restoreIndex === drillIndex + 1, "restore runs right after the drill");
  const drillStep = drill.steps[drillIndex];
  const restoreStep = drill.steps[restoreIndex];
  assert.equal(drillStep["timeout-minutes"], 15);
  const guards = drill.steps.findIndex((step) => step.id === "guards");
  assert.ok(guards !== -1 && guards < drillIndex && /node --test /u.test(drill.steps[guards].run));
  assert.equal(restoreStep.if, "${{ always() && steps.guards.outcome == 'success' && needs.deploy.outputs.deployment_id != '' }}");
  assert.ok(restoreStep["timeout-minutes"] > 0);
  // The job outlives a timed-out drill step plus the whole restore step and setup.
  assert.ok(drill["timeout-minutes"] >= drillStep["timeout-minutes"] + restoreStep["timeout-minutes"] + 5);
  const { GITHUB_TOKEN, ...restoreEnv } = drillStep.env;
  assert.equal(GITHUB_TOKEN, "${{ github.token }}");
  assert.deepEqual(restoreStep.env, restoreEnv);
  assert.match(drill.steps.at(-1).uses, /actions\/upload-artifact@/u);
  assert.equal(drill.steps.length, restoreIndex + 2, "the receipt upload is the last step");
});

test("actions are pinned, checkout keeps no credentials and receipts hold no data", () => {
  for (const [id, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps.filter((candidate) => candidate.uses)) assert.match(step.uses, /@[0-9a-f]{40}$/u, `${id}: ${step.name}`);
    for (const step of job.steps.filter((candidate) => /actions\/checkout@/u.test(candidate.uses ?? ""))) {
      assert.equal(step.with["persist-credentials"], false, id);
      if (id !== "migrate") assert.equal(step.with.ref, undefined, `${id} runs the protected master scripts that were dispatched`);
    }
  }
  const uploads = [rollbackCheck, backup, drill].flatMap((job) => job.steps.filter((step) => /actions\/upload-artifact@/u.test(step.uses ?? "")));
  assert.equal(uploads.length, 3);
  for (const upload of uploads) {
    assert.equal(upload.with.path, "${{ runner.temp }}/staging-release-rehearsal/");
    assert.equal(upload.if, "${{ always() }}", "a failed, timed-out or cancelled run still keeps its receipt");
  }
});
