// N-1 (c), owner decision 2026-12-16: who may start the Production deploy,
// rollback, migrate and backup workflows, and (deploy, rollback, migrate
// mode=deploy) a typed confirmation.
//
// GitHub Team + a private repository cannot put required reviewers on the
// `production` environment, so nothing asks for an approval before these
// workflows touch Production. This guard is the replacement the owner chose:
//
//   - The account that started this attempt (`github.triggering_actor`; on a
//     re-run it is whoever clicked re-run) must be listed in the repository
//     variable PRODUCTION_DEPLOY_ALLOWED_ACTORS (comma-separated GitHub logins).
//     For a manual dispatch and its re-runs, the user who dispatched the first
//     attempt (`github.actor`, which a re-run keeps along with the inputs) must
//     be listed too, so an allowed account re-running someone else's dispatch
//     does not launder it. Unset, empty or malformed list: every run is refused
//     (fail closed).
//   - deploy, rollback and migrate with mode=deploy: the `confirm` input must
//     equal a fixed phrase exactly (no trimming, no case folding). migrate with
//     mode=status (read-only) needs no phrase.
//
// It stops mistakes and other collaborators only. Anyone signed in as a listed
// account (including an AI agent using the owner's `gh` login) passes; AI agents
// must never dispatch these workflows without the owner's explicit approval.
//
// Scheduled backups: GitHub sets `actor`/`triggering_actor` of a scheduled run to
// the user who last changed the cron line, changed the default branch or
// re-enabled the workflow (docs: "Events that trigger workflows" > schedule), not
// to anyone who chose to run it now. The first attempt of a `schedule` run is
// therefore not checked against the list (the owner's
// PRODUCTION_BACKUP_SCHEDULE_ENABLED variable already gates it, and only a merged
// change on protected master can alter the schedule). Every re-run (run_attempt
// > 1) is a person's click, so its triggering_actor must be listed: re-running
// a scheduled run is not a way around the list. Its `actor` is still the cron
// editor, so only triggering_actor is checked there.
//
// Every guarded job runs this as its first command (before npm ci, secrets or
// the `production` environment's steps), because "Re-run failed jobs" and
// "Re-run job" skip jobs that already succeeded, including the first guard job.
//
// Node built-ins only; inputs arrive as env, never interpolated into a shell.
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ALLOWED_ACTORS_VARIABLE = "PRODUCTION_DEPLOY_ALLOWED_ACTORS";
// migrate: only when MIGRATE_MODE is deploy (see confirmationFor).
export const CONFIRMATIONS = Object.freeze({ deploy: "部署正式站", rollback: "回滾正式站", migrate: "套用正式站資料庫變更" });
export const MIGRATE_MODES = Object.freeze(["status", "deploy"]);
export const GUARDED_WORKFLOWS = Object.freeze({
  deploy: Object.freeze({ file: "production-deploy.yml", events: Object.freeze(["workflow_dispatch"]) }),
  rollback: Object.freeze({ file: "production-rollback.yml", events: Object.freeze(["workflow_dispatch"]) }),
  migrate: Object.freeze({ file: "production-migrate.yml", events: Object.freeze(["workflow_dispatch"]) }),
  backup: Object.freeze({ file: "production-backup.yml", events: Object.freeze(["workflow_dispatch", "schedule"]) }),
});

// GitHub user login: 1-39 characters, letters, digits and single inner hyphens.
const LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/u;
// What may be echoed back in a message: a login, or an app's `name[bot]`.
const PRINTABLE_ACTOR = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\[bot\])?$/u;

/**
 * Parses the comma-separated allowlist. Blank items (a trailing comma, spaces)
 * are ignored; any other item that is not a GitHub login rejects the whole list,
 * so a typo or a wildcard never widens it.
 * @returns {{ ok: true, actors: string[] } | { ok: false, code: string }}
 */
export function parseAllowedActors(raw) {
  if (typeof raw !== "string") return { ok: false, code: "PRODUCTION_DISPATCH_ACTORS_NOT_SET" };
  const items = raw.split(",").map((item) => item.trim()).filter((item) => item !== "");
  if (items.length === 0) return { ok: false, code: "PRODUCTION_DISPATCH_ACTORS_NOT_SET" };
  if (!items.every((item) => LOGIN_PATTERN.test(item))) return { ok: false, code: "PRODUCTION_DISPATCH_ACTORS_INVALID" };
  return { ok: true, actors: items };
}

/** Exact login match: whole items only, never a substring. Logins are case-insensitive on GitHub. */
export function isAllowedActor(actors, actor) {
  if (typeof actor !== "string" || !LOGIN_PATTERN.test(actor)) return false;
  const wanted = actor.toLowerCase();
  return actors.some((allowed) => allowed.toLowerCase() === wanted);
}

/**
 * The phrase this run must carry, or undefined when none is needed.
 * @returns {{ ok: true, expected: string | undefined } | { ok: false }}
 */
export function confirmationFor(kind, env) {
  if (kind !== "migrate") return { ok: true, expected: Object.hasOwn(CONFIRMATIONS, kind) ? CONFIRMATIONS[kind] : undefined };
  if (!MIGRATE_MODES.includes(env.MIGRATE_MODE)) return { ok: false };
  return { ok: true, expected: env.MIGRATE_MODE === "deploy" ? CONFIRMATIONS.migrate : undefined };
}

/**
 * @param {string} kind deploy | rollback | migrate | backup
 * @param {Record<string, string | undefined>} env
 * @returns {{ ok: true, code: string } | { ok: false, code: string, message: string }}
 */
export function checkDispatch(kind, env) {
  const workflow = Object.hasOwn(GUARDED_WORKFLOWS, kind) ? GUARDED_WORKFLOWS[kind] : undefined;
  if (!workflow) return refuse("PRODUCTION_DISPATCH_KIND_INVALID", "防護腳本的參數不對（只接受 deploy、rollback、migrate、backup）。");

  const event = env.EVENT_NAME;
  if (!workflow.events.includes(event)) {
    return refuse("PRODUCTION_DISPATCH_EVENT_REFUSED", `這個 workflow 只能用 ${workflow.events.join("、")} 觸發。`);
  }
  const attempt = env.RUN_ATTEMPT ?? "";
  if (!/^[1-9][0-9]{0,5}$/u.test(attempt)) return refuse("PRODUCTION_DISPATCH_ATTEMPT_INVALID", "讀不到這次 run 的重跑次數（run_attempt），停止。");

  // A scheduled backup's first attempt was not started by a person (see header).
  const scheduledFirstAttempt = event === "schedule" && attempt === "1";
  if (!confirmationFor(kind, env).ok) return refuse("PRODUCTION_DISPATCH_MODE_INVALID", `mode 只能是 ${MIGRATE_MODES.join(" 或 ")}。`);
  if (!scheduledFirstAttempt) {
    const parsed = parseAllowedActors(env[ALLOWED_ACTORS_VARIABLE]);
    if (!parsed.ok && parsed.code === "PRODUCTION_DISPATCH_ACTORS_NOT_SET") {
      return refuse(parsed.code, `尚未設定 repository variable ${ALLOWED_ACTORS_VARIABLE}，所以一律拒絕。請 owner 到 GitHub → Settings → Secrets and variables → Actions → Variables 新增它，值填允許觸發正式站 workflow 的 GitHub 帳號名稱（多個用逗號分隔）。見 docs/runbooks/production-deploy-rollback.md 第 2 節。`);
    }
    if (!parsed.ok) {
      return refuse(parsed.code, `repository variable ${ALLOWED_ACTORS_VARIABLE} 的格式不對，所以一律拒絕。值只能是 GitHub 帳號名稱，用逗號分隔，例如 owner-login 或 owner-login,another-login。`);
    }
    const actor = env.TRIGGERING_ACTOR ?? "";
    if (!isAllowedActor(parsed.actors, actor)) {
      const who = PRINTABLE_ACTOR.test(actor) ? `帳號 ${actor}` : "這個帳號";
      return refuse("PRODUCTION_DISPATCH_ACTOR_NOT_ALLOWED", `按下執行或重跑的${who}不在 ${ALLOWED_ACTORS_VARIABLE} 名單裡，不能觸發或重跑這個正式站 workflow。什麼都沒有變動。`);
    }
    // A manual dispatch keeps its first user (github.actor) and inputs on every re-run.
    if (event === "workflow_dispatch") {
      const initiator = env.INITIAL_ACTOR ?? "";
      if (!isAllowedActor(parsed.actors, initiator)) {
        const who = PRINTABLE_ACTOR.test(initiator) ? `帳號 ${initiator}` : "帳號";
        return refuse("PRODUCTION_DISPATCH_ACTOR_NOT_ALLOWED", `第一次發起這個 run 的${who}不在 ${ALLOWED_ACTORS_VARIABLE} 名單裡；名單上的帳號也不能重跑別人發起的 run。什麼都沒有變動，請由名單上的帳號重新 Run workflow。`);
      }
    }
  }

  const { expected } = confirmationFor(kind, env);
  if (expected !== undefined && env.DISPATCH_CONFIRM !== expected) {
    const when = kind === "migrate" ? "mode=deploy 時，" : "";
    return refuse("PRODUCTION_DISPATCH_CONFIRM_MISMATCH", `${when}確認欄位 confirm 必須完全等於「${expected}」，前後不能有空白或其他字。什麼都沒有變動，請重新 Run workflow。`);
  }
  return { ok: true, code: scheduledFirstAttempt ? "PRODUCTION_DISPATCH_SCHEDULED" : "PRODUCTION_DISPATCH_ALLOWED" };
}

function refuse(code, message) {
  return { ok: false, code, message };
}

function main() {
  const kind = process.argv[2];
  if (process.argv.length !== 3) {
    console.log("::error title=PRODUCTION_DISPATCH_KIND_INVALID::用法：node scripts/production-dispatch-guard.mjs deploy|rollback|migrate|backup");
    process.exitCode = 1;
    return;
  }
  const result = checkDispatch(kind, process.env);
  if (result.ok) {
    console.log(`${result.code} workflow=${kind}`);
    return;
  }
  console.log(`::error title=${result.code}::${result.message}`);
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
