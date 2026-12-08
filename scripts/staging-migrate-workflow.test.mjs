import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import yaml from "js-yaml";

import { PRISMA_TIMEOUT_MS, RESOLVE_CONFIRM_PREFIX, RESOLVE_MODE } from "./staging-migrate.mjs";

const source = fs.readFileSync(new URL("../.github/workflows/staging-migrate.yml", import.meta.url), "utf8");
const workflow = yaml.load(source);
const job = workflow.jobs.migrate;
const secretNames = (value) => [...JSON.stringify(value).matchAll(/secrets\.(\w+)/gu)].map((match) => match[1]);

test("manual dispatch only, protected master only, shared staging migration group", () => {
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.deepEqual(Object.keys(workflow.jobs), ["migrate"]);
  assert.equal(job.if, "${{ github.ref == 'refs/heads/master' && github.ref_protected }}");
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(job.permissions, undefined);
  assert.deepEqual(job.environment, { name: "Preview – celebrate-deal-staging", deployment: false });
  assert.deepEqual(workflow.concurrency, { group: "fixed-staging-migration-apply", "cancel-in-progress": false });
  assert.equal(job["runs-on"], "ubuntu-latest");
  assert.ok(job["timeout-minutes"] >= (2 * PRISMA_TIMEOUT_MS) / 60_000 + 5);
});

test("resolve-rolled-back is a choice with free-text migration and confirm inputs passed only as env", () => {
  const { mode, migration, confirm } = workflow.on.workflow_dispatch.inputs;
  assert.equal(mode.type, "choice");
  assert.deepEqual(mode.options, ["status", "deploy", RESOLVE_MODE]);
  assert.equal(RESOLVE_MODE, "resolve-rolled-back");
  assert.equal(RESOLVE_CONFIRM_PREFIX, "resolve-");
  for (const input of [migration, confirm]) {
    assert.equal(input.type, "string");
    assert.equal(input.required, false);
    assert.equal(input.default, "");
  }
  for (const step of job.steps) assert.doesNotMatch(step.run ?? "", /\$\{\{/u, "inputs and secrets never reach a shell command");
});

test("only the last step references STAGING_DATABASE_URL, after install, engine preload and guard tests", () => {
  const secretSteps = job.steps.filter((step) => secretNames(step).length > 0);
  assert.equal(secretSteps.length, 1);
  const [step] = secretSteps;
  assert.equal(step, job.steps.at(-1));
  assert.equal(step.run, 'node scripts/staging-migrate.mjs "$MIGRATE_MODE"');
  assert.deepEqual(step.env, {
    STAGING_DATABASE_URL: "${{ secrets.STAGING_DATABASE_URL }}",
    MIGRATE_MODE: "${{ inputs.mode }}",
    MIGRATE_MIGRATION_NAME: "${{ inputs.migration }}",
    MIGRATE_CONFIRM: "${{ inputs.confirm }}",
  });
  assert.deepEqual(secretNames(workflow), ["STAGING_DATABASE_URL"]);
  const runs = job.steps.filter((candidate) => candidate.run).map((candidate) => candidate.run);
  assert.deepEqual(runs.slice(0, -1), [
    "npm ci --ignore-scripts",
    "node node_modules/@prisma/engines/scripts/postinstall.js",
    "node --test scripts/staging-migrate.test.mjs",
  ]);
  assert.doesNotMatch(source, /continue-on-error|npx |migrate reset|db push|--accept-data-loss|secrets\[|toJSON\(\s*secrets/u);
});

test("actions are pinned and checkout keeps no credentials", () => {
  for (const step of job.steps.filter((candidate) => candidate.uses)) assert.match(step.uses, /@[0-9a-f]{40}$/u);
  const checkout = job.steps.find((step) => /actions\/checkout@/u.test(step.uses ?? ""));
  assert.equal(checkout.with["persist-credentials"], false);
  assert.equal(checkout.with.ref, undefined, "always the protected master commit that was dispatched");
});
