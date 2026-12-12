import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import yaml from "js-yaml";
import {
  evaluateDeleteSmoke,
  runStagingStreamDeleteSmoke,
  sanitizeDeleteSmokeResponse,
  sanitizeProbe,
} from "./staging-stream-delete-smoke.mjs";

const uid = "a".repeat(32);
const uploadURL = `https://upload.videodelivery.net/${uid}`;
const env = { CELEBRATEDEAL_SOURCE_SHA: "b".repeat(40), CELEBRATEDEAL_DEPLOYMENT_HOST: "staging-fixture.vercel.app",
  GITHUB_TOKEN: "synthetic-github", VERCEL_TOKEN: "synthetic-vercel", OPS_SMOKE_SECRET: "synthetic-ops-smoke-secret-0123456789abcdef" };
const created = { ok: true, helper: "admin_ops_cloudflare_direct_upload", videoId: "synthetic_video_1",
  upload: { uid, uploadURL }, playbackUrl: `https://videodelivery.net/${uid}/manifest/video.m3u8` };
const UPLOAD = "https://celebrate-deal-staging.carry-digital-nomad.in.net/api/admin/ops/cloudflare/direct-upload";
const DELETE = "https://celebrate-deal-staging.carry-digital-nomad.in.net/api/admin/ops/cloudflare/video-delete-smoke";

const shape = (httpStatus, errorCodes = [], extra = {}) => ({ httpStatus, bodyKind: "json", success: httpStatus < 300,
  errorCodes, resultKind: "absent", ...extra });
function deleteAnswer(overrides = {}) {
  return {
    ok: true, archive: "archived",
    deletion: { outcome: "deleted", provider: "deleted", alreadyDeleted: false },
    firstDelete: { ...shape(200, [], { resultKind: "null" }), interpretedAs: "deleted" },
    db: { status: "deleted", readyCleared: true, retryRowsCleared: true, uidRetained: true },
    probes: {
      repeatDelete: { ...shape(404, [10003]), interpretedAs: "not_found" },
      read: shape(404, [10003]),
      wrongAccountDelete: { ...shape(403, [9109]), interpretedAs: "error" },
    },
    ...overrides,
  };
}

/** Routes the runner's requests by URL; `deleteAnswers` are served in order to the delete endpoint. */
function harness({ deleteAnswers = [deleteAnswer()], createResponse, statusAnswer, uploadOk = true, ...overrides } = {}) {
  const calls = [];
  let deleteIndex = 0;
  const dependencies = {
    verifyLineage: async () => true, verifyAlias: async () => true, sleep: async () => {},
    fetch: async (url, options) => {
      calls.push({ url: String(url), options });
      if (url === UPLOAD && options.method === "POST") return createResponse ? createResponse() : Response.json(created);
      if (url === uploadURL) return new Response("", { status: uploadOk ? 200 : 400 });
      if (String(url).startsWith(`${UPLOAD}?videoId=`)) return Response.json(statusAnswer ?? { ok: true, video: { readyToStream: true, durationSec: 1 } });
      if (url === DELETE) {
        const answer = deleteAnswers[Math.min(deleteIndex++, deleteAnswers.length - 1)];
        return typeof answer === "function" ? answer() : Response.json(answer);
      }
      throw new Error(`unexpected ${url}`);
    },
    ...overrides,
  };
  return { calls, dependencies };
}

const deleteCalls = (calls) => calls.filter((call) => call.url === DELETE);

test("PASS: one new video, deleted through the app path, with 10003 for the deleted uid and no secrets in the receipt", async () => {
  const { calls, dependencies } = harness();
  const receipt = await runStagingStreamDeleteSmoke(env, dependencies);
  assert.equal(receipt.result, "PASS");
  assert.equal(receipt.reason, "ALL_CHECKS_PASSED");
  assert.equal(receipt.cleanup, "DONE");
  assert.equal(receipt.ready, true);
  assert.deepEqual(receipt.evidenceSource, { appDeletion: "delete_call", probes: "delete_call" });
  assert.equal(receipt.deleteSmokeRejection, null);
  assert.equal(receipt.cleanupHttpStatus, null);
  assert.deepEqual(receipt.repeatDelete, { ...shape(404, [10003]), interpretedAs: "not_found" });
  assert.equal(receipt.wrongAccountDelete.interpretedAs, "error");
  assert.deepEqual(receipt.sideEffects, { createAttempts: 1, uploadAttempts: 1, statusReads: 1, deleteSmokeCalls: 1,
    cleanupCalls: 0, existingResourceReads: 0, listings: 0, payments: 0, refunds: 0 });
  const createBody = JSON.parse(calls[0].options.body);
  assert.deepEqual(Object.keys(createBody).sort(), ["maxDurationSeconds", "title"]);
  assert.match(createBody.title, /^Staging Synthetic Delete Smoke [a-f0-9-]{36}$/u);
  // The delete request names only this run's video and the uid recorded at creation.
  const deleteBody = JSON.parse(deleteCalls(calls)[0].options.body);
  assert.deepEqual(deleteBody, { videoId: "synthetic_video_1", expectedUid: uid });
  assert.equal(deleteCalls(calls)[0].options.headers.Authorization, `Bearer ${env.OPS_SMOKE_SECRET}`);
  assert.equal(calls.find((call) => call.url === uploadURL).options.headers, undefined);
  for (const call of calls) assert.equal(call.options.redirect, "manual");
  const serialized = JSON.stringify(receipt);
  for (const secret of [env.OPS_SMOKE_SECRET, env.GITHUB_TOKEN, env.VERCEL_TOKEN, uid, uploadURL, created.videoId, "Staging Synthetic Delete Smoke"]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
});

test("binding failures and the scheduler secret prevent every request", async () => {
  const jobOnly = { ...env, JOB_SECRET: "synthetic-job-secret-0123456789abcdef" };
  delete jobOnly.OPS_SMOKE_SECRET;
  for (const [candidate, override] of [[jobOnly, {}], [{ ...env, CELEBRATEDEAL_BROWSER_SURFACE: "immutable_preview" }, {}],
    [env, { verifyLineage: async () => false }], [env, { verifyAlias: async () => false }]]) {
    const { calls, dependencies } = harness(override);
    const receipt = await runStagingStreamDeleteSmoke(candidate, dependencies);
    assert.equal(receipt.result, "BLOCKED");
    assert.equal(calls.length, 0);
    assert.equal(receipt.cleanup, "NOT_NEEDED");
  }
});

test("FAIL when the deleted uid does not answer 404 + 10003 (the A8-09 assumption) — evidence kept, nothing else deleted", async () => {
  const other404 = deleteAnswer({ probes: { ...deleteAnswer().probes, repeatDelete: { ...shape(404, [10005]), interpretedAs: "error" } } });
  const { calls, dependencies } = harness({ deleteAnswers: [other404] });
  const receipt = await runStagingStreamDeleteSmoke(env, dependencies);
  assert.equal(receipt.result, "FAIL");
  assert.equal(receipt.reason, "NOT_FOUND_CODE_MISMATCH");
  assert.deepEqual(receipt.repeatDelete.errorCodes, [10005]);
  assert.equal(receipt.checks.appPathDeleted, true);
  assert.equal(receipt.cleanup, "DONE");
  assert.equal(deleteCalls(calls).length, 1);
});

test("a repeat DELETE that still answers 200 is re-probed (bounded) until Cloudflare reports 404", async () => {
  const stillThere = deleteAnswer({ probes: { ...deleteAnswer().probes, repeatDelete: { ...shape(200), interpretedAs: "deleted" } } });
  const settled = deleteAnswer({ archive: "unchanged", deletion: { outcome: "deleted", provider: "skipped", alreadyDeleted: true }, firstDelete: null });
  const { calls, dependencies } = harness({ deleteAnswers: [stillThere, settled] });
  const receipt = await runStagingStreamDeleteSmoke(env, dependencies);
  assert.equal(receipt.result, "PASS");
  // The first answer carries the app-path evidence; the later one the probes.
  assert.equal(receipt.appDeletion.alreadyDeleted, false);
  assert.equal(receipt.firstDelete.interpretedAs, "deleted");
  assert.equal(deleteCalls(calls).length, 2);

  const never = harness({ deleteAnswers: [stillThere] });
  const capped = await runStagingStreamDeleteSmoke(env, never.dependencies);
  assert.equal(capped.result, "FAIL");
  assert.equal(capped.reason, "NOT_FOUND_CODE_MISMATCH");
  assert.equal(deleteCalls(never.calls).length, 3);
});

test("FAIL when a wrong-account 404 would be treated as deleted", async () => {
  const bad = deleteAnswer({ probes: { ...deleteAnswer().probes, wrongAccountDelete: { ...shape(404, [10003]), interpretedAs: "not_found" } } });
  const receipt = await runStagingStreamDeleteSmoke(env, harness({ deleteAnswers: [bad] }).dependencies);
  assert.equal(receipt.reason, "WRONG_ACCOUNT_TREATED_AS_DELETED");
});

test("FAIL when the success body is not parsed as deleted or the DB row is wrong", async () => {
  const badSuccess = deleteAnswer({ firstDelete: { ...shape(200, [], { success: false }), interpretedAs: "error" } });
  assert.equal((await runStagingStreamDeleteSmoke(env, harness({ deleteAnswers: [badSuccess] }).dependencies)).reason, "SUCCESS_RESPONSE_MISMATCH");
  const badDb = deleteAnswer({ db: { status: "deleted", readyCleared: false, retryRowsCleared: true, uidRetained: true } });
  assert.equal((await runStagingStreamDeleteSmoke(env, harness({ deleteAnswers: [badDb] }).dependencies)).reason, "DB_STATE_MISMATCH");
});

test("a failed app delete is cleaned up through the same endpoint and reported", async () => {
  const failed = deleteAnswer({ deletion: { outcome: "failed", reason: "provider_failed", providerCode: "provider_rejected", providerStatus: 500 },
    firstDelete: { ...shape(500, [10000]), interpretedAs: "error" },
    db: { status: "deleting", readyCleared: true, retryRowsCleared: false, uidRetained: true }, probes: null });
  const cleaned = deleteAnswer({ archive: "unchanged" });
  const { calls, dependencies } = harness({ deleteAnswers: [failed, cleaned] });
  const receipt = await runStagingStreamDeleteSmoke(env, dependencies);
  assert.equal(receipt.result, "FAIL");
  assert.equal(receipt.reason, "APP_DELETE_NOT_CONFIRMED");
  assert.deepEqual(receipt.appDeletion, { outcome: "failed", reason: "provider_failed", providerCode: "provider_rejected", providerStatus: 500 });
  assert.equal(receipt.cleanup, "DONE");
  assert.deepEqual(receipt.evidenceSource, { appDeletion: "delete_call", probes: "cleanup_call" });
  assert.equal(receipt.sideEffects.cleanupCalls, 1);
  assert.equal(deleteCalls(calls).length, 2);

  const stuck = harness({ deleteAnswers: [failed] });
  const pending = await runStagingStreamDeleteSmoke(env, stuck.dependencies);
  assert.equal(pending.cleanup, "PENDING_RETRY_JOB");
});

test("upload failure or not-ready still removes the run's own video", async () => {
  const uploadFailed = harness({ uploadOk: false });
  const receipt = await runStagingStreamDeleteSmoke(env, uploadFailed.dependencies);
  assert.equal(receipt.reason, "UPLOAD_REJECTED");
  assert.equal(receipt.cleanup, "DONE");
  assert.deepEqual(JSON.parse(deleteCalls(uploadFailed.calls)[0].options.body), { videoId: "synthetic_video_1", expectedUid: uid });

  const notReady = harness({ statusAnswer: { ok: true, video: { readyToStream: false } } });
  const slow = await runStagingStreamDeleteSmoke(env, notReady.dependencies);
  assert.equal(slow.ready, false);
  assert.equal(slow.result, "PASS");
  assert.equal(slow.sideEffects.statusReads, 18);
});

test("ambiguous or rejected creation is never retried; a 5xx leaves the resource unidentifiable", async () => {
  let attempts = 0;
  const thrown = harness({ fetch: async () => { attempts++; throw new Error("sensitive-provider-data"); } });
  const receipt = await runStagingStreamDeleteSmoke(env, thrown.dependencies);
  assert.equal(attempts, 1);
  assert.equal(receipt.reason, "CREATE_OUTCOME_UNKNOWN");
  assert.equal(receipt.cleanup, "NOT_IDENTIFIABLE");
  assert.equal(JSON.stringify(receipt).includes("sensitive"), false);

  for (const [status, cleanup] of [[400, "NOT_NEEDED"], [502, "NOT_IDENTIFIABLE"]]) {
    const { calls, dependencies } = harness({ createResponse: () => Response.json({ ok: false }, { status }) });
    const rejected = await runStagingStreamDeleteSmoke(env, dependencies);
    assert.equal(rejected.reason, "CREATE_REJECTED");
    assert.equal(rejected.cleanup, cleanup);
    assert.equal(calls.length, 1);
  }
});

test("a create answer with a foreign upload host is not uploaded to, but its own video is still cleaned up", async () => {
  const spoofed = { ...created, upload: { uid, uploadURL: "https://attacker.test/" + uid } };
  const { calls, dependencies } = harness({ createResponse: () => Response.json(spoofed) });
  const receipt = await runStagingStreamDeleteSmoke(env, dependencies);
  assert.equal(receipt.reason, "CREATE_RESPONSE_REJECTED");
  assert.equal(calls.some((call) => call.url.startsWith("https://attacker.test")), false);
  assert.equal(receipt.cleanup, "DONE");
});

test("an unexpected delete endpoint answer is rejected without copying its fields", async () => {
  const leaky = { ...deleteAnswer(), probes: { ...deleteAnswer().probes, repeatDelete: { ...shape(404, [10003]), interpretedAs: "not_found", message: "uid aaaa" } } };
  const { dependencies } = harness({ deleteAnswers: [() => Response.json({ ...leaky, firstDelete: { httpStatus: "200" } }), deleteAnswer()] });
  const receipt = await runStagingStreamDeleteSmoke(env, dependencies);
  assert.equal(receipt.reason, "DELETE_SMOKE_REJECTED");
  assert.equal(JSON.stringify(receipt).includes("uid aaaa"), false);
  // The cleanup call still removed the run's own video.
  assert.equal(receipt.cleanup, "DONE");
});

test("a shared uid skips the probes and the run fails with that reason (no Cloudflare evidence)", async () => {
  const shared = deleteAnswer({ deletion: { outcome: "deleted", provider: "shared", alreadyDeleted: false },
    firstDelete: null, probes: null, probesSkipped: "shared_uid" });
  const { calls, dependencies } = harness({ deleteAnswers: [shared] });
  const receipt = await runStagingStreamDeleteSmoke(env, dependencies);
  assert.equal(receipt.result, "FAIL");
  assert.equal(receipt.reason, "PROBES_SKIPPED_SHARED_UID");
  assert.equal(receipt.probesSkipped, "shared_uid");
  assert.equal(receipt.repeatDelete, null);
  assert.equal(receipt.cleanup, "DONE");
  assert.equal(deleteCalls(calls).length, 1);
});

test("when the first delete call times out, the cleanup call's evidence is kept but the run stays FAIL", async () => {
  const { dependencies } = harness({ deleteAnswers: [() => new Response("", { status: 504 }), deleteAnswer()] });
  const receipt = await runStagingStreamDeleteSmoke(env, dependencies);
  assert.equal(receipt.result, "FAIL");
  assert.equal(receipt.reason, "DELETE_SMOKE_REJECTED");
  assert.equal(receipt.cleanup, "DONE");
  assert.deepEqual(receipt.repeatDelete, { ...shape(404, [10003]), interpretedAs: "not_found" });
  assert.equal(receipt.dbState.status, "deleted");
  assert.equal(receipt.appDeletion.provider, "deleted");
  // NIT-7: the receipt says these fields came from the cleanup call, and keeps the delete call's own status.
  assert.deepEqual(receipt.evidenceSource, { appDeletion: "cleanup_call", probes: "cleanup_call" });
  assert.equal(receipt.deleteSmokeHttpStatus, 504);
  assert.equal(receipt.deleteSmokeRejection, "OTHER");
  assert.equal(receipt.cleanupHttpStatus, 200);
  assert.equal(receipt.cleanupRejection, null);
});

test("a refused delete call says whether the deployment is not staging or the video is gone", async () => {
  for (const [response, rejection] of [
    [() => new Response(JSON.stringify({ error: "Not found" }), { status: 404 }), "RUNTIME_NOT_STAGING"],
    [() => Response.json({ ok: false, error: "not_found" }, { status: 409 }), "VIDEO_NOT_FOUND"],
    [() => Response.json({ ok: false, error: "not_smoke_video" }, { status: 409 }), "NOT_THIS_RUNS_VIDEO"],
    [() => Response.json({ ok: false, error: "not_configured" }, { status: 503 }), "STREAM_NOT_CONFIGURED"],
    [() => Response.json({ ok: false, error: "constructor" }, { status: 409 }), "OTHER"],
  ]) {
    const { dependencies } = harness({ deleteAnswers: [response] });
    const receipt = await runStagingStreamDeleteSmoke(env, dependencies);
    assert.equal(receipt.reason, "DELETE_SMOKE_REJECTED");
    assert.equal(receipt.deleteSmokeRejection, rejection);
    assert.equal(receipt.cleanupRejection, rejection);
    assert.equal(receipt.cleanup, "FAILED");
    assert.deepEqual(receipt.evidenceSource, { appDeletion: null, probes: null });
  }
});

test("sanitizers keep only fixed fields and bounded codes", () => {
  assert.equal(sanitizeDeleteSmokeResponse({ ...deleteAnswer(), probesSkipped: "other" }), null);
  assert.equal(sanitizeDeleteSmokeResponse({ ...deleteAnswer(), probesSkipped: "shared_uid" }), null);
  assert.equal(sanitizeDeleteSmokeResponse({ ...deleteAnswer(), probes: null, probesSkipped: "shared_uid" }).probesSkipped, "shared_uid");
  assert.deepEqual(sanitizeProbe({ httpStatus: 404, bodyKind: "json", success: false, errorCodes: [10003], resultKind: "absent", interpretedAs: "not_found", extra: "x" }),
    { httpStatus: 404, bodyKind: "json", success: false, errorCodes: [10003], resultKind: "absent", interpretedAs: "not_found" });
  assert.deepEqual(sanitizeProbe({ network: true }), { network: true });
  for (const bad of [null, { network: true, extra: 1 }, { ...shape(404, ["10003"]), interpretedAs: "not_found" },
    { ...shape(404, [1, 2, 3, 4, 5, 6]), interpretedAs: "error" }, { ...shape(99), interpretedAs: "error" },
    { ...shape(404), bodyKind: "html", interpretedAs: "error" }, { ...shape(404), interpretedAs: "gone" }]) {
    assert.equal(sanitizeProbe(bad), null);
  }
  assert.equal(sanitizeDeleteSmokeResponse({ ...deleteAnswer(), ok: false }), null);
  assert.equal(sanitizeDeleteSmokeResponse({ ...deleteAnswer(), db: { ...deleteAnswer().db, status: "gone" } }), null);
  assert.equal(sanitizeDeleteSmokeResponse(deleteAnswer()).probes.read.interpretedAs, undefined);
});

test("evaluation requires every check", () => {
  const good = sanitizeDeleteSmokeResponse(deleteAnswer());
  assert.equal(evaluateDeleteSmoke(good, good).pass, true);
  assert.equal(evaluateDeleteSmoke(null, null).pass, false);
  const networkRepeat = sanitizeDeleteSmokeResponse(deleteAnswer({ probes: { ...deleteAnswer().probes, repeatDelete: { network: true } } }));
  assert.equal(evaluateDeleteSmoke(good, networkRepeat).reason, "NOT_FOUND_CODE_MISMATCH");
});

test("workflow keeps the protected-master gate, least privilege and no Cloudflare credential in the runner", async () => {
  const source = await readFile(new URL("../.github/workflows/staging-stream-delete-smoke.yml", import.meta.url), "utf8");
  const workflow = yaml.load(source);
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.deepEqual(workflow.permissions, { contents: "read", deployments: "read" });
  const job = workflow.jobs["stream-delete-smoke"];
  assert.equal(job.if, "${{ github.ref == 'refs/heads/master' && github.ref_protected }}");
  assert.deepEqual(job.environment, { name: "Preview – celebrate-deal-staging", deployment: false });
  assert.doesNotMatch(source, /CLOUDFLARE_|pull_request|workflow_call|toJSON\(secrets\)/u);
  const secretSteps = job.steps.filter((step) => JSON.stringify(step).includes("secrets."));
  assert.deepEqual(secretSteps.map((step) => step.name), [
    "Verify fixed staging alias before owner secret injection",
    "Create, delete through the app and probe one synthetic Stream video",
  ]);
  const install = job.steps.findIndex((step) => /npm ci --ignore-scripts/u.test(step.run ?? ""));
  const contract = job.steps.findIndex((step) => step.run === "node --test scripts/staging-stream-delete-smoke.test.mjs");
  const firstSecret = job.steps.findIndex((step) => JSON.stringify(step).includes("secrets."));
  assert.ok(install >= 0 && install < contract && contract < firstSecret);
  assert.equal(job.steps.find((step) => step.name.startsWith("Checkout")).with["persist-credentials"], false);
});
