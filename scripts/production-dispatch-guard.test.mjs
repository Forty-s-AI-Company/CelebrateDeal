import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

import {
  ALLOWED_ACTORS_VARIABLE, CONFIRMATIONS, GUARDED_WORKFLOWS, MIGRATE_MODES, checkDispatch, confirmationFor, isAllowedActor, parseAllowedActors,
} from "./production-dispatch-guard.mjs";

// N-1 (c), owner 2026-12-16: only listed accounts start the Production deploy,
// rollback, migrate and backup workflows; deploy, rollback and migrate
// mode=deploy also need a typed phrase.
const SCRIPT = fileURLToPath(new URL("./production-dispatch-guard.mjs", import.meta.url));
const read = (file) => fs.readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
const dispatch = (overrides = {}) => ({
  [ALLOWED_ACTORS_VARIABLE]: "owner-login",
  TRIGGERING_ACTOR: "owner-login",
  INITIAL_ACTOR: "owner-login",
  EVENT_NAME: "workflow_dispatch",
  RUN_ATTEMPT: "1",
  ...overrides,
});
// The env that passes every phrase check of a kind (migrate: mode=deploy).
const passing = (kind) => ({
  ...(kind === "migrate" ? { MIGRATE_MODE: "deploy" } : {}),
  ...(CONFIRMATIONS[kind] ? { DISPATCH_CONFIRM: CONFIRMATIONS[kind] } : {}),
});
const MANUAL_KINDS = ["deploy", "rollback", "migrate"];

test("the confirmation phrases are fixed and differ per workflow", () => {
  assert.deepEqual(CONFIRMATIONS, { deploy: "部署正式站", rollback: "回滾正式站", migrate: "套用正式站資料庫變更" });
  assert.equal(ALLOWED_ACTORS_VARIABLE, "PRODUCTION_DEPLOY_ALLOWED_ACTORS");
  assert.deepEqual(Object.keys(GUARDED_WORKFLOWS), ["deploy", "rollback", "migrate", "backup"]);
  assert.deepEqual(GUARDED_WORKFLOWS.migrate, { file: "production-migrate.yml", events: ["workflow_dispatch"] });
  assert.deepEqual(MIGRATE_MODES, ["status", "deploy"]);
});

test("the allowlist fails closed: unset, blank or malformed refuses everyone", () => {
  for (const raw of [undefined, "", "   ", ",", " , ,"]) assert.deepEqual(parseAllowedActors(raw), { ok: false, code: "PRODUCTION_DISPATCH_ACTORS_NOT_SET" }, String(raw));
  for (const raw of ["*", "owner-login,*", "owner login", "owner-login;other", "-owner", "owner-", "owner--login", "a".repeat(40), "owner-login,@other", "bot[bot]"]) {
    assert.deepEqual(parseAllowedActors(raw), { ok: false, code: "PRODUCTION_DISPATCH_ACTORS_INVALID" }, raw);
  }
  assert.deepEqual(parseAllowedActors(" owner-login , Other2 ,"), { ok: true, actors: ["owner-login", "Other2"] });
  assert.deepEqual(parseAllowedActors("a".repeat(39)), { ok: true, actors: ["a".repeat(39)] });

  for (const kind of Object.keys(GUARDED_WORKFLOWS)) {
    const unset = checkDispatch(kind, dispatch({ [ALLOWED_ACTORS_VARIABLE]: undefined, ...passing(kind) }));
    assert.equal(unset.ok, false);
    assert.equal(unset.code, "PRODUCTION_DISPATCH_ACTORS_NOT_SET");
    assert.match(unset.message, /PRODUCTION_DEPLOY_ALLOWED_ACTORS/u, "the message names the variable to set");
    assert.match(unset.message, /尚未設定/u);
    assert.equal(checkDispatch(kind, dispatch({ [ALLOWED_ACTORS_VARIABLE]: "*", ...passing(kind) })).code, "PRODUCTION_DISPATCH_ACTORS_INVALID");
    assert.deepEqual(checkDispatch(kind, dispatch(passing(kind))), { ok: true, code: "PRODUCTION_DISPATCH_ALLOWED" }, kind);
  }
});

test("actors match whole logins only, never a substring or prefix", () => {
  const actors = ["owner-login", "Second"];
  assert.equal(isAllowedActor(actors, "owner-login"), true);
  assert.equal(isAllowedActor(actors, "OWNER-LOGIN"), true, "GitHub logins are case-insensitive");
  assert.equal(isAllowedActor(actors, "second"), true);
  for (const actor of ["owner", "login", "owner-login2", "xowner-login", "owner-login,Second", "Second ", "", undefined, "owner-login[bot]", "github-actions[bot]"]) {
    assert.equal(isAllowedActor(actors, actor), false, String(actor));
  }
  const refused = checkDispatch("deploy", dispatch({ [ALLOWED_ACTORS_VARIABLE]: "owner-login-admin,other", ...passing("deploy") }));
  assert.equal(refused.code, "PRODUCTION_DISPATCH_ACTOR_NOT_ALLOWED", "a listed login that merely contains the actor does not match");
  assert.match(refused.message, /帳號 owner-login不在 PRODUCTION_DEPLOY_ALLOWED_ACTORS 名單裡/u);
  const injected = checkDispatch("deploy", dispatch({ TRIGGERING_ACTOR: "x::warning::y", ...passing("deploy") }));
  assert.equal(injected.code, "PRODUCTION_DISPATCH_ACTOR_NOT_ALLOWED");
  assert.doesNotMatch(injected.message, /::/u, "an unexpected actor value is never echoed into a workflow command");
  const injectedInitiator = checkDispatch("deploy", dispatch({ INITIAL_ACTOR: "x::warning::y", ...passing("deploy") }));
  assert.equal(injectedInitiator.code, "PRODUCTION_DISPATCH_ACTOR_NOT_ALLOWED");
  assert.doesNotMatch(injectedInitiator.message, /::/u);
});

test("manual dispatches: both the dispatching user and the one who started this attempt must be listed", () => {
  for (const kind of [...MANUAL_KINDS, "backup"]) {
    // A listed account re-running a run someone else dispatched.
    const laundered = checkDispatch(kind, dispatch({ INITIAL_ACTOR: "someone-else", RUN_ATTEMPT: "2", ...passing(kind) }));
    assert.equal(laundered.code, "PRODUCTION_DISPATCH_ACTOR_NOT_ALLOWED", kind);
    assert.match(laundered.message, /第一次發起這個 run 的帳號 someone-else不在/u);
    assert.equal(checkDispatch(kind, dispatch({ INITIAL_ACTOR: undefined, ...passing(kind) })).code, "PRODUCTION_DISPATCH_ACTOR_NOT_ALLOWED", `${kind}: github.actor is required`);
    // Someone else re-running a listed account's dispatch.
    const rerun = checkDispatch(kind, dispatch({ TRIGGERING_ACTOR: "someone-else", RUN_ATTEMPT: "2", ...passing(kind) }));
    assert.equal(rerun.code, "PRODUCTION_DISPATCH_ACTOR_NOT_ALLOWED", kind);
    assert.match(rerun.message, /按下執行或重跑的帳號 someone-else不在/u);
    assert.deepEqual(checkDispatch(kind, dispatch({ [ALLOWED_ACTORS_VARIABLE]: "owner-login,second", INITIAL_ACTOR: "Second", RUN_ATTEMPT: "2", ...passing(kind) })), { ok: true, code: "PRODUCTION_DISPATCH_ALLOWED" }, `${kind}: two listed accounts`);
  }
});

test("deploy and rollback need their own exact phrase", () => {
  for (const kind of ["deploy", "rollback"]) {
    assert.deepEqual(checkDispatch(kind, dispatch({ DISPATCH_CONFIRM: CONFIRMATIONS[kind] })), { ok: true, code: "PRODUCTION_DISPATCH_ALLOWED" });
    const others = Object.values(CONFIRMATIONS).filter((phrase) => phrase !== CONFIRMATIONS[kind]);
    for (const typed of [undefined, "", ...others, ` ${CONFIRMATIONS[kind]}`, `${CONFIRMATIONS[kind]} `, `${CONFIRMATIONS[kind]}\n`, CONFIRMATIONS[kind].slice(1), "yes", kind]) {
      const result = checkDispatch(kind, dispatch({ DISPATCH_CONFIRM: typed }));
      assert.equal(result.code, "PRODUCTION_DISPATCH_CONFIRM_MISMATCH", JSON.stringify(typed));
      assert.ok(result.message.includes(`「${CONFIRMATIONS[kind]}」`));
    }
  }
  // An allowed actor is required before the phrase is even looked at.
  assert.equal(checkDispatch("deploy", dispatch({ TRIGGERING_ACTOR: "someone-else", DISPATCH_CONFIRM: CONFIRMATIONS.deploy })).code, "PRODUCTION_DISPATCH_ACTOR_NOT_ALLOWED");
});

test("migrate: mode=deploy needs its exact phrase, mode=status needs none, any other mode is refused", () => {
  assert.deepEqual(confirmationFor("migrate", { MIGRATE_MODE: "deploy" }), { ok: true, expected: "套用正式站資料庫變更" });
  assert.deepEqual(confirmationFor("migrate", { MIGRATE_MODE: "status" }), { ok: true, expected: undefined });
  for (const typed of [undefined, "", "anything", CONFIRMATIONS.deploy]) {
    assert.deepEqual(checkDispatch("migrate", dispatch({ MIGRATE_MODE: "status", DISPATCH_CONFIRM: typed })), { ok: true, code: "PRODUCTION_DISPATCH_ALLOWED" }, `status ${typed}`);
  }
  for (const typed of [undefined, "", CONFIRMATIONS.deploy, CONFIRMATIONS.rollback, ` ${CONFIRMATIONS.migrate}`, `${CONFIRMATIONS.migrate} `, "套用正式站 migration", "deploy"]) {
    const result = checkDispatch("migrate", dispatch({ MIGRATE_MODE: "deploy", DISPATCH_CONFIRM: typed }));
    assert.equal(result.code, "PRODUCTION_DISPATCH_CONFIRM_MISMATCH", JSON.stringify(typed));
    assert.match(result.message, /^mode=deploy 時，確認欄位 confirm 必須完全等於「套用正式站資料庫變更」/u);
  }
  for (const mode of [undefined, "", "reset", "Deploy", "deploy ", "resolve"]) {
    assert.equal(checkDispatch("migrate", dispatch({ MIGRATE_MODE: mode, DISPATCH_CONFIRM: CONFIRMATIONS.migrate })).code, "PRODUCTION_DISPATCH_MODE_INVALID", String(mode));
  }
  // The read-only status still needs a listed account.
  assert.equal(checkDispatch("migrate", dispatch({ MIGRATE_MODE: "status", TRIGGERING_ACTOR: "someone-else" })).code, "PRODUCTION_DISPATCH_ACTOR_NOT_ALLOWED");
  assert.equal(checkDispatch("migrate", dispatch({ MIGRATE_MODE: "status", [ALLOWED_ACTORS_VARIABLE]: "" })).code, "PRODUCTION_DISPATCH_ACTORS_NOT_SET");
});

test("deploy, rollback and migrate refuse any trigger but a manual dispatch", () => {
  for (const kind of MANUAL_KINDS) {
    for (const event of ["schedule", "push", "workflow_run", "", undefined]) {
      assert.equal(checkDispatch(kind, dispatch({ EVENT_NAME: event, ...passing(kind) })).code, "PRODUCTION_DISPATCH_EVENT_REFUSED", `${kind} ${event}`);
    }
  }
  assert.equal(checkDispatch("backup", dispatch({ EVENT_NAME: "push" })).code, "PRODUCTION_DISPATCH_EVENT_REFUSED");
  assert.equal(checkDispatch("constructor", dispatch()).code, "PRODUCTION_DISPATCH_KIND_INVALID");
  assert.equal(checkDispatch("staging", dispatch()).code, "PRODUCTION_DISPATCH_KIND_INVALID");
});

test("backup: manual runs and every re-run are checked; only a scheduled first attempt is not", () => {
  assert.deepEqual(checkDispatch("backup", dispatch()), { ok: true, code: "PRODUCTION_DISPATCH_ALLOWED" }, "no phrase for a backup");
  assert.equal(checkDispatch("backup", dispatch({ TRIGGERING_ACTOR: "someone-else" })).code, "PRODUCTION_DISPATCH_ACTOR_NOT_ALLOWED");
  assert.equal(checkDispatch("backup", dispatch({ [ALLOWED_ACTORS_VARIABLE]: "" })).code, "PRODUCTION_DISPATCH_ACTORS_NOT_SET");

  // GitHub names whoever last edited the cron line as the actor of a scheduled run.
  const scheduled = { EVENT_NAME: "schedule", TRIGGERING_ACTOR: "last-cron-editor", INITIAL_ACTOR: "last-cron-editor", [ALLOWED_ACTORS_VARIABLE]: "" };
  assert.deepEqual(checkDispatch("backup", dispatch(scheduled)), { ok: true, code: "PRODUCTION_DISPATCH_SCHEDULED" });
  assert.equal(checkDispatch("backup", dispatch({ ...scheduled, RUN_ATTEMPT: "2" })).code, "PRODUCTION_DISPATCH_ACTORS_NOT_SET", "a re-run of a scheduled run is a person's click");
  assert.equal(checkDispatch("backup", dispatch({ ...scheduled, RUN_ATTEMPT: "2", [ALLOWED_ACTORS_VARIABLE]: "owner-login" })).code, "PRODUCTION_DISPATCH_ACTOR_NOT_ALLOWED");
  // The scheduled run's actor stays the cron editor: only the re-runner is checked.
  assert.deepEqual(checkDispatch("backup", dispatch({ ...scheduled, RUN_ATTEMPT: "3", TRIGGERING_ACTOR: "owner-login", [ALLOWED_ACTORS_VARIABLE]: "owner-login" })), { ok: true, code: "PRODUCTION_DISPATCH_ALLOWED" });
  for (const attempt of [undefined, "", "0", "01", "1 ", "x"]) {
    assert.equal(checkDispatch("backup", dispatch({ ...scheduled, RUN_ATTEMPT: attempt })).code, "PRODUCTION_DISPATCH_ATTEMPT_INVALID", String(attempt));
  }
});

test("the command line prints a fixed code and exits non-zero on refusal", () => {
  const run = (args, env) => spawnSync(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env }, encoding: "utf8" });
  const ok = run(["deploy"], dispatch(passing("deploy")));
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(ok.stdout, "PRODUCTION_DISPATCH_ALLOWED workflow=deploy\n");
  const migrate = run(["migrate"], dispatch({ MIGRATE_MODE: "deploy", DISPATCH_CONFIRM: "" }));
  assert.equal(migrate.status, 1);
  assert.match(migrate.stdout, /^::error title=PRODUCTION_DISPATCH_CONFIRM_MISMATCH::/u);
  const refused = run(["rollback"], dispatch({ [ALLOWED_ACTORS_VARIABLE]: "", ...passing("rollback") }));
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /^::error title=PRODUCTION_DISPATCH_ACTORS_NOT_SET::.*PRODUCTION_DEPLOY_ALLOWED_ACTORS/u);
  assert.equal(run([], dispatch()).status, 1);
  assert.equal(run(["deploy", "extra"], dispatch(passing("deploy"))).status, 1);
});

// Structure: the guard is the first command of every guarded job, and the first
// job of deploy, rollback and migrate holds no environment and no secret.
const GUARD_ENV = (kind) => ({
  [ALLOWED_ACTORS_VARIABLE]: `\${{ vars.${ALLOWED_ACTORS_VARIABLE} }}`,
  TRIGGERING_ACTOR: "${{ github.triggering_actor }}",
  INITIAL_ACTOR: "${{ github.actor }}",
  EVENT_NAME: "${{ github.event_name }}",
  RUN_ATTEMPT: "${{ github.run_attempt }}",
  ...(kind === "migrate" ? { MIGRATE_MODE: "${{ inputs.mode }}" } : {}),
  ...(kind === "backup" ? {} : { DISPATCH_CONFIRM: "${{ inputs.confirm }}" }),
});
const isGuard = (kind) => (step) => step.run === `node scripts/production-dispatch-guard.mjs ${kind}`;
const ENTRY = "${{ github.repository == 'Forty-s-AI-Company/CelebrateDeal' && github.ref == 'refs/heads/master' && github.ref_protected }}";

for (const kind of Object.keys(GUARDED_WORKFLOWS)) {
  test(`${GUARDED_WORKFLOWS[kind].file}: every job checks the triggering account before anything else`, () => {
    const source = read(GUARDED_WORKFLOWS[kind].file);
    const workflow = yaml.load(source);
    const guardedJobs = Object.keys(workflow.jobs).filter((id) => !(kind === "deploy" && id === "preflight"));
    assert.ok(guardedJobs.length >= 2, "a first guard job plus the jobs that hold secrets");
    assert.doesNotMatch(source, /contains\([^)]*(?:ALLOWED_ACTORS|triggering_actor|github\.actor)/u, "no substring matching in expressions");
    // github.actor and the allowlist are read only by the guard steps.
    const expressions = (pattern) => [...source.matchAll(pattern)].map((match) => match[0]);
    assert.deepEqual(expressions(/\$\{\{[^}]*github\.actor\b[^}]*\}\}/gu), guardedJobs.map(() => "${{ github.actor }}"));
    assert.equal(expressions(/vars\.PRODUCTION_DEPLOY_ALLOWED_ACTORS/gu).length, guardedJobs.length);

    for (const [id, job] of Object.entries(workflow.jobs)) {
      assert.equal(job["continue-on-error"], undefined, id);
      if (!guardedJobs.includes(id)) {
        // deploy's preflight: no environment, no secret, only reads; it runs after authorize.
        assert.equal(job.needs, "authorize");
        assert.equal(job.environment, undefined);
        assert.equal(job.steps.some(isGuard(kind)), false);
        continue;
      }
      const guards = job.steps.filter(isGuard(kind));
      assert.equal(guards.length, 1, `${id} has one guard step`);
      const index = job.steps.indexOf(guards[0]);
      assert.deepEqual(guards[0].env, GUARD_ENV(kind), id);
      assert.equal(guards[0].if, undefined, id);
      assert.equal(guards[0]["continue-on-error"], undefined, id);
      const before = job.steps.slice(0, index);
      assert.ok(before.length <= 3, `${id}: only checkout and setup-node come first`);
      for (const step of before) {
        assert.match(step.uses ?? "", /^actions\/(?:checkout|setup-node)@[0-9a-f]{40}$/u, `${id}: ${step.name}`);
        assert.equal(step.run, undefined);
        assert.doesNotMatch(JSON.stringify(step), /secrets\.|vars\./u, `${id}: ${step.name}`);
      }
      const after = job.steps.slice(index + 1);
      // Nothing runs after a refusal except the always() receipt upload of deploy and rollback.
      for (const step of after) {
        assert.equal(step["continue-on-error"], undefined, `${id}: ${step.name}`);
        if (step.if !== undefined) assert.match(step.uses ?? "", /^actions\/upload-artifact@[0-9a-f]{40}$/u, `${id}: ${step.name}`);
      }
    }

    if (kind === "backup") return;
    const inputs = workflow.on.workflow_dispatch.inputs;
    // migrate: status is read-only and needs no phrase, so the field is optional there.
    assert.deepEqual(inputs.confirm, { description: inputs.confirm.description, required: kind !== "migrate", type: "string" });
    assert.ok(inputs.confirm.description.includes(`「${CONFIRMATIONS[kind]}」`), "the dispatch form shows the exact phrase");
    assert.equal(inputs.confirm.default, undefined, "never pre-filled");

    const [firstId, first] = Object.entries(workflow.jobs)[0];
    assert.equal(firstId, "authorize");
    assert.equal(first.needs, undefined);
    assert.equal(first.environment, undefined, "the first job is outside the production environment");
    assert.deepEqual(first.permissions, { contents: "read" });
    assert.doesNotMatch(JSON.stringify(first), /secrets\./u, "the first job reads no secret");
    assert.equal(first.if, ENTRY);
    assert.equal(first.steps.at(-1).run, `node scripts/production-dispatch-guard.mjs ${kind}`, "the guard is all it runs");
    assert.equal(first.steps.filter((step) => step.run).length, 1);
    for (const [id, job] of Object.entries(workflow.jobs).slice(1)) {
      const needs = [job.needs].flat();
      assert.ok(needs.includes("authorize"), `${id} needs authorize`);
    }
  });
}

test("production-migrate.yml: the guard runs before npm ci and before the Production database secret", () => {
  const workflow = yaml.load(read("production-migrate.yml"));
  assert.deepEqual(Object.keys(workflow.jobs), ["authorize", "migrate"]);
  const { migrate } = workflow.jobs;
  assert.equal(migrate.needs, "authorize");
  assert.equal(migrate.environment, "production");
  const guard = migrate.steps.findIndex(isGuard("migrate"));
  const install = migrate.steps.findIndex((step) => step.run === "npm ci --ignore-scripts");
  const secret = migrate.steps.findIndex((step) => /secrets\./u.test(JSON.stringify(step)));
  assert.ok(guard >= 0 && install > guard && secret > install, `guard ${guard} < npm ci ${install} < secret ${secret}`);
});
