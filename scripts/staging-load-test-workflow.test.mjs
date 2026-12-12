import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import yaml from "js-yaml";

const source = fs.readFileSync(new URL("../.github/workflows/staging-load-test.yml", import.meta.url), "utf8");
const workflow = yaml.load(source);
const jobs = workflow.jobs;
const STAGING_ENVIRONMENT = { name: "Preview – celebrate-deal-staging", deployment: false };
const PROTECTED = /github\.ref == 'refs\/heads\/master' && github\.ref_protected/u;

test("the load test is manual, protected-master only, read-only and never queued twice", () => {
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(workflow.concurrency, { group: "staging-load-test", "cancel-in-progress": false });
  assert.deepEqual(Object.keys(jobs).sort(), ["cleanup", "load", "plan", "prepare", "report"]);
  for (const [id, job] of Object.entries(jobs)) {
    assert.match(job.if, PROTECTED, id);
    assert.equal(job.permissions, undefined, id);
    // A load shard may wait 5 min for the shared start, ramp 5 min and load 10 min; the rest are short.
    assert.ok(job["timeout-minutes"] <= (id === "load" ? 25 : 20), id);
  }
});

test("inputs default to the small first run and reach scripts only through env", () => {
  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, input.default])), {
    viewers: "50", checkouts: "10", registrations: "0", duration_seconds: "180", ramp_seconds: "60", upstash_isolated_confirmed: false,
  });
  for (const job of Object.values(jobs)) {
    for (const step of job.steps) {
      assert.doesNotMatch(step.run ?? "", /\$\{\{/u, `${step.name} interpolates an expression into shell`);
    }
  }
  assert.doesNotMatch(source, /--target local|--port/u);
  assert.equal((source.match(/--target staging/gu) ?? []).length, 3);
});

test("the Upstash isolation confirmation is required, off by default and reaches every scenario check", () => {
  const input = workflow.on.workflow_dispatch.inputs.upstash_isolated_confirmed;
  assert.deepEqual({ required: input.required, type: input.type, default: input.default }, { required: true, type: "boolean", default: false });
  for (const id of ["plan", "load"]) {
    assert.equal(jobs[id].env.LOAD_UPSTASH_ISOLATED_CONFIRMED, "${{ inputs.upstash_isolated_confirmed }}", id);
    const step = jobs[id].steps.find((candidate) => /staging-load-test\.mjs (plan|run)/u.test(candidate.run ?? ""));
    assert.match(step.run, /--upstash-isolated-confirmed "\$LOAD_UPSTASH_ISOLATED_CONFIRMED"/u, id);
  }
});

test("only prepare and cleanup see a secret, and only STAGING_DATABASE_URL after installs", () => {
  const secretJobs = Object.entries(jobs).filter(([, job]) => /secrets\./u.test(JSON.stringify(job))).map(([id]) => id).sort();
  assert.deepEqual(secretJobs, ["cleanup", "prepare"]);
  for (const id of secretJobs) {
    const job = jobs[id];
    assert.deepEqual(job.environment, STAGING_ENVIRONMENT, id);
    const secretSteps = job.steps.filter((step) => /secrets\./u.test(JSON.stringify(step)));
    assert.equal(secretSteps.length, 1, id);
    assert.deepEqual([...JSON.stringify(secretSteps[0]).matchAll(/secrets\.(\w+)/gu)].map((match) => match[1]), ["STAGING_DATABASE_URL"]);
    assert.match(secretSteps[0].run, /staging-load-test-fixture\.ts (create|cleanup) --target staging --run-id "\$LOAD_RUN_ID"/u);
    assert.doesNotMatch(secretSteps[0].run, /npm |npx /u);
    const install = job.steps.findIndex((step) => /npm ci --ignore-scripts/u.test(step.run ?? ""));
    assert.ok(install >= 0 && install < job.steps.indexOf(secretSteps[0]), id);
  }
  for (const id of ["plan", "load", "report"]) assert.equal(jobs[id].environment, undefined, id);
});

test("load shards come from the plan, use no package install and keep running when one fails", () => {
  const { load } = jobs;
  assert.deepEqual(load.needs, ["plan", "prepare"]);
  assert.equal(load.strategy["fail-fast"], false);
  assert.ok(load.strategy["max-parallel"] <= 10);
  assert.equal(load.strategy.matrix.shard, "${{ fromJSON(needs.plan.outputs.shard_indexes) }}");
  assert.equal(load.steps.some((step) => /npm |npx /u.test(step.run ?? "")), false);
  const run = load.steps.find((step) => /staging-load-test\.mjs run/u.test(step.run ?? ""));
  assert.match(run.run, /--target staging/u);
  assert.match(jobs.plan.steps.find((step) => step.id === "plan").run, /staging-load-test\.mjs plan/u);
  assert.ok(jobs.plan.steps.findIndex((step) => /node --test scripts\/staging-load-test\.test\.mjs/u.test(step.run ?? ""))
    < jobs.plan.steps.findIndex((step) => step.id === "plan"));
});

test("cleanup and report run after failures, and the report fails the run unless PASS", () => {
  for (const id of ["cleanup", "report"]) assert.match(jobs[id].if, /^\$\{\{ always\(\) && /u, id);
  assert.deepEqual(jobs.cleanup.needs, ["plan", "prepare", "load"]);
  assert.match(jobs.report.steps.map((step) => step.run ?? "").join("\n"), /GITHUB_STEP_SUMMARY/u);
  assert.match(jobs.report.steps.at(-1).run, /verdict !== "PASS"/u);
});

test("actions are pinned and artifacts are short-lived", () => {
  for (const job of Object.values(jobs)) {
    for (const step of job.steps.filter((candidate) => candidate.uses)) {
      assert.match(step.uses, /@[0-9a-f]{40}$/u);
      if (/checkout@/u.test(step.uses)) assert.equal(step.with["persist-credentials"], false);
      if (/upload-artifact@/u.test(step.uses)) assert.ok(step.with["retention-days"] <= 14);
    }
  }
});
