import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { validateBrowserSmokeBinding, verifyStagingAliasBinding } from "./staging-browser-smoke.mjs";
import { verifyMvpPayUniLineage } from "./mvp-payuni-sandbox-e2e.mjs";
import { validNewStreamUpload } from "./staging-stream-resource-smoke.mjs";

/**
 * A13-02: staging-only check of A8-09 permanent video deletion against the real Cloudflare Stream
 * account. Creates ONE synthetic one-second video through the app's smoke upload endpoint, lets the
 * app archive and permanently delete it (the merchant code path), then records how Cloudflare answers
 * for that same uid. Only this run's video is ever deleted: the app refuses any video that is not the
 * smoke vendor's, not this smoke's title/run id, older than two hours, or whose stored uid differs from
 * the uid recorded here at creation. The receipt holds status codes, Cloudflare error codes and
 * PASS/FAIL only — never a token, uid, video id, title or URL.
 */
const ORIGIN = "https://celebrate-deal-staging.carry-digital-nomad.in.net";
const UPLOAD_ENDPOINT = `${ORIGIN}/api/admin/ops/cloudflare/direct-upload`;
const DELETE_ENDPOINT = `${ORIGIN}/api/admin/ops/cloudflare/video-delete-smoke`;
export const DELETE_SMOKE_TITLE_PREFIX = "Staging Synthetic Delete Smoke ";
const UID = /^[a-f0-9]{32}$/u;
const VIDEO_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const FIXTURE_HASH = "e1a9583558dff635ef945db4c2d1dd03e443bbef651a929a96f8491f9d8beb42";
/** Cloudflare Stream "video not found"; the app treats only a 404 with this code as already deleted. */
export const STREAM_NOT_FOUND_CODE = 10003;
const MAIN_BUDGET_MS = 240_000;
const CLEANUP_BUDGET_MS = 75_000;
const READY_READS = 18;
const DELETE_SMOKE_CALLS = 3;
/** Fixed categories for a refused delete smoke call (the endpoint's `error` field); anything else is OTHER. */
const DELETE_SMOKE_REJECTIONS = Object.freeze({ __proto__: null, not_found: "VIDEO_NOT_FOUND",
  not_smoke_video: "NOT_THIS_RUNS_VIDEO", not_configured: "STREAM_NOT_CONFIGURED", Unauthorized: "UNAUTHORIZED" });

const BODY_KINDS = new Set(["json", "empty", "non_json"]);
const RESULT_KINDS = new Set(["absent", "null", "object", "array", "other"]);
const INTERPRETATIONS = new Set(["deleted", "not_found", "error"]);

/** Copy only the fixed fields of one provider-response summary; anything unexpected becomes null. */
export function sanitizeProbe(value, { interpreted = true } = {}) {
  if (value && typeof value === "object" && value.network === true && Object.keys(value).length === 1) return { network: true };
  if (!value || typeof value !== "object") return null;
  const { httpStatus, bodyKind, success, errorCodes, resultKind, interpretedAs } = value;
  if (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599) return null;
  if (!BODY_KINDS.has(bodyKind) || !RESULT_KINDS.has(resultKind)) return null;
  if (success !== null && typeof success !== "boolean") return null;
  if (!Array.isArray(errorCodes) || errorCodes.length > 5
    || !errorCodes.every((code) => Number.isInteger(code) && code >= 0 && code <= 99_999)) return null;
  const probe = { httpStatus, bodyKind, success, errorCodes: [...errorCodes], resultKind };
  if (!interpreted) return probe;
  if (!INTERPRETATIONS.has(interpretedAs)) return null;
  return { ...probe, interpretedAs };
}

const DELETION_OUTCOMES = new Set(["deleted", "failed"]);
const PROVIDERS = new Set(["deleted", "not_found", "skipped", "shared"]);
const FAILURE_REASONS = new Set(["not_found", "not_archived", "title_mismatch", "referenced", "state_conflict", "provider_failed", "in_progress"]);
const PROVIDER_CODES = new Set(["configuration", "network", "provider_rejected", "invalid_response", "unknown"]);
const DB_STATUSES = new Set(["processing", "ready", "error", "archived", "deleting", "deleted", "missing"]);

/** Parse the delete smoke endpoint answer into fixed categories; null when the shape is unexpected. */
export function sanitizeDeleteSmokeResponse(body) {
  if (!body || typeof body !== "object" || body.ok !== true) return null;
  if (body.archive !== "archived" && body.archive !== "unchanged") return null;
  const deletion = body.deletion;
  if (!deletion || !DELETION_OUTCOMES.has(deletion.outcome)) return null;
  const appDeletion = deletion.outcome === "deleted"
    ? (PROVIDERS.has(deletion.provider) && typeof deletion.alreadyDeleted === "boolean"
      ? { outcome: "deleted", provider: deletion.provider, alreadyDeleted: deletion.alreadyDeleted, providerCode: null, providerStatus: null }
      : null)
    : (FAILURE_REASONS.has(deletion.reason)
      && (deletion.providerCode === null || PROVIDER_CODES.has(deletion.providerCode))
      && (deletion.providerStatus === null || (Number.isInteger(deletion.providerStatus) && deletion.providerStatus >= 100 && deletion.providerStatus <= 599))
      ? { outcome: "failed", reason: deletion.reason, providerCode: deletion.providerCode, providerStatus: deletion.providerStatus }
      : null);
  if (!appDeletion) return null;
  const firstDelete = body.firstDelete === null ? null : sanitizeProbe(body.firstDelete);
  if (body.firstDelete !== null && !firstDelete) return null;
  const db = body.db;
  if (!db || !DB_STATUSES.has(db.status)
    || ![db.readyCleared, db.retryRowsCleared, db.uidRetained].every((flag) => typeof flag === "boolean")) return null;
  const probesSkipped = body.probesSkipped ?? null;
  if (probesSkipped !== null && probesSkipped !== "shared_uid") return null;
  if (probesSkipped !== null && body.probes !== null) return null;
  let probes = null;
  if (body.probes !== null) {
    const repeatDelete = sanitizeProbe(body.probes?.repeatDelete);
    const read = sanitizeProbe(body.probes?.read, { interpreted: false });
    const wrongAccountDelete = sanitizeProbe(body.probes?.wrongAccountDelete);
    if (!repeatDelete || !read || !wrongAccountDelete) return null;
    probes = { repeatDelete, read, wrongAccountDelete };
  }
  return {
    archive: body.archive,
    appDeletion,
    firstDelete,
    dbState: { status: db.status, readyCleared: db.readyCleared, retryRowsCleared: db.retryRowsCleared, uidRetained: db.uidRetained },
    probes,
    probesSkipped,
  };
}

/**
 * PASS needs all five: the app path deleted the file on Cloudflare; the real success response parsed as
 * "deleted"; the DB row is `deleted` with readiness cleared, no retry row and the uid kept for audit; a
 * repeat DELETE of the same uid answers 404 with 10003 (what the app treats as already deleted); and a
 * DELETE under a non-existent account id is NOT treated as deleted.
 */
export function evaluateDeleteSmoke(first, latest) {
  const checks = {
    appPathDeleted: first?.appDeletion.outcome === "deleted" && first.appDeletion.provider === "deleted"
      && first.appDeletion.alreadyDeleted === false,
    successResponseParsed: Boolean(first?.firstDelete && !first.firstDelete.network
      && first.firstDelete.httpStatus >= 200 && first.firstDelete.httpStatus <= 299
      && first.firstDelete.interpretedAs === "deleted" && first.firstDelete.success !== false),
    dbStateDeleted: latest?.dbState.status === "deleted" && latest.dbState.readyCleared
      && latest.dbState.retryRowsCleared && latest.dbState.uidRetained,
    deletedUidAnswers10003: Boolean(latest?.probes && !latest.probes.repeatDelete.network
      && latest.probes.repeatDelete.httpStatus === 404
      && latest.probes.repeatDelete.errorCodes.includes(STREAM_NOT_FOUND_CODE)
      && latest.probes.repeatDelete.interpretedAs === "not_found"),
    wrongAccountNotTreatedAsDeleted: Boolean(latest?.probes && !latest.probes.wrongAccountDelete.network
      && latest.probes.wrongAccountDelete.interpretedAs === "error"),
  };
  const reasons = {
    appPathDeleted: "APP_DELETE_NOT_CONFIRMED",
    successResponseParsed: "SUCCESS_RESPONSE_MISMATCH",
    dbStateDeleted: "DB_STATE_MISMATCH",
    deletedUidAnswers10003: "NOT_FOUND_CODE_MISMATCH",
    wrongAccountNotTreatedAsDeleted: "WRONG_ACCOUNT_TREATED_AS_DELETED",
  };
  const failed = Object.keys(checks).find((key) => !checks[key]);
  // The app refused to touch a uid another row still uses: no Cloudflare evidence exists for this run.
  if (failed && latest?.probesSkipped === "shared_uid") return { checks, pass: false, reason: "PROBES_SKIPPED_SHARED_UID" };
  return { checks, pass: !failed, reason: failed ? reasons[failed] : "ALL_CHECKS_PASSED" };
}

export async function runStagingStreamDeleteSmoke(env = process.env, dependencies = {}) {
  const receipt = {
    schemaVersion: "celebratedeal-staging-stream-delete/v1",
    sourceSha: /^[a-f0-9]{40}$/u.test(env.CELEBRATEDEAL_SOURCE_SHA ?? "") ? env.CELEBRATEDEAL_SOURCE_SHA : null,
    result: "BLOCKED", reason: "INVALID_BINDING", lineage: "UNVERIFIED", aliasBinding: "UNVERIFIED",
    operationScope: "OWN_NEW_RESOURCE_ONLY", fixtureSha256: FIXTURE_HASH, resourceReceiptDigest: null,
    ready: false, deleteSmokeHttpStatus: null, deleteSmokeRejection: null,
    // Which delete-smoke call produced the app-path and probe fields: "delete_call", "cleanup_call" or null.
    evidenceSource: { appDeletion: null, probes: null },
    archive: null, appDeletion: null, firstDelete: null, dbState: null,
    repeatDelete: null, read: null, wrongAccountDelete: null, probesSkipped: null,
    checks: { appPathDeleted: false, successResponseParsed: false, dbStateDeleted: false,
      deletedUidAnswers10003: false, wrongAccountNotTreatedAsDeleted: false },
    cleanup: "NOT_NEEDED", cleanupHttpStatus: null, cleanupRejection: null,
    sideEffects: { createAttempts: 0, uploadAttempts: 0, statusReads: 0, deleteSmokeCalls: 0, cleanupCalls: 0,
      existingResourceReads: 0, listings: 0, payments: 0, refunds: 0 },
  };
  // F-016: only the smoke bearer, only the fixed staging alias.
  if (!validateBrowserSmokeBinding(env, "OPS_SMOKE_SECRET") || (env.CELEBRATEDEAL_BROWSER_SURFACE ?? "fixed_alias") !== "fixed_alias") return receipt;
  const fetchImpl = dependencies.fetch ?? fetch;
  const sleep = dependencies.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = dependencies.now ?? Date.now;
  const request = (url, options, deadline) => {
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error("deadline");
    return fetchImpl(url, { ...options, redirect: "manual", signal: AbortSignal.timeout(Math.min(70_000, remaining)) });
  };
  const authHeaders = { Authorization: `Bearer ${env.OPS_SMOKE_SECRET}`, "Content-Type": "application/json",
    "x-celebratedeal-source-sha": env.CELEBRATEDEAL_SOURCE_SHA };
  let deadline = Infinity;
  /** The only video this run may ask the app to delete: recorded from this run's own create response. */
  let owned = null;
  let first = null;
  let latest = null;

  /** `phase` keeps the delete call's status/rejection separate from the cleanup call's. */
  const callDeleteSmoke = async (callDeadline, phase = "delete") => {
    const response = await request(DELETE_ENDPOINT, { method: "POST", headers: authHeaders,
      body: JSON.stringify({ videoId: owned.videoId, expectedUid: owned.uid }) }, callDeadline);
    let rejection = null;
    if (response.status !== 200) {
      // 404 = the deployment is not the staging binding (no body reason); 409/503 carry a fixed reason.
      const body = response.status === 404 ? null : await response.json().catch(() => null);
      if (response.status === 404) await response.body?.cancel();
      rejection = response.status === 404 ? "RUNTIME_NOT_STAGING" : DELETE_SMOKE_REJECTIONS[body?.error] ?? "OTHER";
    }
    if (phase === "cleanup") {
      receipt.cleanupHttpStatus = response.status;
      receipt.cleanupRejection = rejection;
    } else {
      receipt.deleteSmokeHttpStatus = response.status;
      receipt.deleteSmokeRejection = rejection;
    }
    if (rejection) return null;
    return sanitizeDeleteSmokeResponse(await response.json().catch(() => null));
  };

  try {
    const fixture = await readFile(new URL("./fixtures/staging-stream-one-second.mp4", import.meta.url));
    if (fixture.length !== 1854 || createHash("sha256").update(fixture).digest("hex") !== FIXTURE_HASH) {
      receipt.reason = "FIXTURE_REJECTED"; return receipt;
    }
    if (!await (dependencies.verifyLineage ?? verifyMvpPayUniLineage)(env)) {
      receipt.reason = "LINEAGE_REJECTED"; return receipt;
    }
    receipt.lineage = "VERIFIED";
    if (!await (dependencies.verifyAlias ?? verifyStagingAliasBinding)(env)) {
      receipt.reason = "ALIAS_REJECTED"; return receipt;
    }
    receipt.aliasBinding = "VERIFIED";
    receipt.result = "FAIL";
    deadline = now() + MAIN_BUDGET_MS;

    // 1) One new synthetic video. Never an existing videoId; the deployment binds the smoke vendor.
    const title = `${DELETE_SMOKE_TITLE_PREFIX}${randomUUID()}`;
    receipt.reason = "CREATE_OUTCOME_UNKNOWN";
    receipt.cleanup = "NOT_IDENTIFIABLE";
    receipt.sideEffects.createAttempts++;
    const created = await request(UPLOAD_ENDPOINT, { method: "POST", headers: authHeaders,
      body: JSON.stringify({ title, maxDurationSeconds: 2 }) }, deadline);
    if (created.status !== 200) {
      await created.body?.cancel();
      receipt.reason = "CREATE_REJECTED";
      // A 4xx is refused before the provider call; a 5xx may have created an upload we cannot name.
      if (created.status < 500) receipt.cleanup = "NOT_NEEDED";
      return receipt;
    }
    const body = await created.json().catch(() => null);
    const uid = body?.upload?.uid;
    if (typeof body?.videoId === "string" && VIDEO_ID.test(body.videoId) && typeof uid === "string" && UID.test(uid)) {
      owned = { videoId: body.videoId, uid };
      receipt.cleanup = "PENDING";
    }
    if (!owned || body?.ok !== true || body.helper !== "admin_ops_cloudflare_direct_upload"
      || !validNewStreamUpload(body?.upload?.uploadURL, uid)
      || body.playbackUrl !== `https://videodelivery.net/${uid}/manifest/video.m3u8`) {
      receipt.reason = "CREATE_RESPONSE_REJECTED"; return receipt;
    }
    receipt.resourceReceiptDigest = createHash("sha256").update(`${owned.videoId}:${owned.uid}:${title}`).digest("hex");

    // 2) Upload the fixed one-second fixture straight to Cloudflare (no owner credential sent there).
    const form = new FormData();
    form.set("file", new Blob([fixture], { type: "video/mp4" }), `${title.replaceAll(" ", "-")}.mp4`);
    receipt.reason = "UPLOAD_OUTCOME_UNKNOWN";
    receipt.sideEffects.uploadAttempts++;
    const uploaded = await request(body.upload.uploadURL, { method: "POST", body: form }, deadline);
    await uploaded.body?.cancel();
    if (!uploaded.ok) { receipt.reason = "UPLOAD_REJECTED"; return receipt; }

    // 3) Wait (bounded) for ready so the delete covers a fully processed video; continue either way.
    receipt.reason = "READY_OUTCOME_UNKNOWN";
    for (let attempt = 0; attempt < READY_READS && deadline - now() > 90_000; attempt++) {
      receipt.sideEffects.statusReads++;
      const status = await request(`${UPLOAD_ENDPOINT}?videoId=${encodeURIComponent(owned.videoId)}`, { headers: authHeaders }, deadline);
      if (status.status !== 200) { await status.body?.cancel(); break; }
      const state = await status.json().catch(() => null);
      if (state?.ok === true && state.video?.readyToStream === true) { receipt.ready = true; break; }
      await sleep(5000);
    }

    // 4) App path: archive + permanent delete, then probes of the same uid. A repeat DELETE right after
    // a successful delete may still answer 200 while Cloudflare settles, so re-probe (bounded).
    receipt.reason = "DELETE_SMOKE_OUTCOME_UNKNOWN";
    for (let attempt = 0; attempt < DELETE_SMOKE_CALLS; attempt++) {
      if (attempt > 0) {
        if (deadline - now() < 40_000) break;
        await sleep(10_000);
      }
      receipt.sideEffects.deleteSmokeCalls++;
      let answer;
      try {
        answer = await callDeleteSmoke(deadline);
      } catch (error) {
        // A failed re-probe keeps the evidence already collected; a failed first call stays unknown.
        if (!first) throw error;
        break;
      }
      if (!answer) { receipt.reason = "DELETE_SMOKE_REJECTED"; break; }
      if (!first) {
        first = answer;
        receipt.evidenceSource.appDeletion = "delete_call";
      }
      latest = answer;
      receipt.evidenceSource.probes = answer.probes ? "delete_call" : null;
      if (answer.dbState.status !== "deleted" || !answer.probes) break;
      if (!answer.probes.repeatDelete.network && answer.probes.repeatDelete.httpStatus === 404) break;
    }
    if (first) {
      const evaluation = evaluateDeleteSmoke(first, latest);
      receipt.checks = evaluation.checks;
      receipt.result = evaluation.pass ? "PASS" : "FAIL";
      receipt.reason = evaluation.reason;
    }
  } catch {
    if (now() >= deadline) receipt.reason = "DEADLINE_EXCEEDED";
    // Keep the phase's outcome unknown; create/upload are never retried after an ambiguous response.
  } finally {
    if (owned) {
      if (latest?.dbState.status === "deleted") {
        receipt.cleanup = "DONE";
      } else {
        // Remove this run's own video through the same app path; never anything else.
        receipt.cleanup = "FAILED";
        try {
          receipt.sideEffects.cleanupCalls++;
          const answer = await callDeleteSmoke(now() + CLEANUP_BUDGET_MS, "cleanup");
          if (answer?.dbState.status === "deleted") receipt.cleanup = "DONE";
          else if (answer?.dbState.status === "deleting") receipt.cleanup = "PENDING_RETRY_JOB";
          // Keep what the cleanup call observed as evidence, labelled as such; the result stays as already
          // decided (never PASS here).
          if (answer) {
            if (!first) {
              first = answer;
              receipt.evidenceSource.appDeletion = "cleanup_call";
            }
            latest = answer;
            receipt.evidenceSource.probes = answer.probes ? "cleanup_call" : null;
          }
        } catch {
          // Stay FAILED: the operator removes the synthetic video by its digest (runbook).
        }
      }
    }
    if (first) {
      receipt.archive = first.archive;
      receipt.appDeletion = first.appDeletion;
      receipt.firstDelete = first.firstDelete;
    }
    if (latest) {
      receipt.dbState = latest.dbState;
      receipt.repeatDelete = latest.probes?.repeatDelete ?? null;
      receipt.read = latest.probes?.read ?? null;
      receipt.wrongAccountDelete = latest.probes?.wrongAccountDelete ?? null;
      receipt.probesSkipped = latest.probesSkipped;
    }
  }
  return receipt;
}

async function main() {
  const receipt = await runStagingStreamDeleteSmoke();
  const text = `${JSON.stringify(receipt)}\n`;
  if (process.env.RUNNER_TEMP) await writeFile(`${process.env.RUNNER_TEMP}/celebratedeal-staging-stream-delete.json`, text, { mode: 0o600 });
  process.stdout.write(text);
  process.exitCode = receipt.result === "PASS" ? 0 : 2;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
