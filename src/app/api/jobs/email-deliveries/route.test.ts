import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  processDueLearnerNotifications: vi.fn(),
  processDueEmailDeliveries: vi.fn(),
  processDuePostLiveFollowups: vi.fn(),
  processLiveReminderReconciliationJobs: vi.fn(),
  processDueLiveNotifications: vi.fn(),
  processLegacyReminderCutovers: vi.fn(),
  materializeLineNotifications: vi.fn(),
  processDueLineDeliveries: vi.fn(),
  captureOperationalError: vi.fn(),
  sweepExpiredRegistrationRetryDrafts: vi.fn(),
  releaseExpiredFixedSessionSeats: vi.fn(),
  queueFixedSessionCancellationNotices: vi.fn(),
  backfillEmailSequenceEnrollments: vi.fn(),
  processDueDelayedStepRuns: vi.fn(),
  startPendingAutomationRuns: vi.fn(),
  processDueSequenceEmailDeliveries: vi.fn(),
  onConfigurationError: vi.fn(),
  runFormNoShowAutomation: vi.fn(),
  runWatchProgressAutomation: vi.fn(),
  runDeferredAutomationDispatches: vi.fn(),
  retryPolicyConsentCopies: vi.fn(),
}));
vi.mock("@/lib/policy-consent-copy", () => ({ retryPolicyConsentCopies: mocks.retryPolicyConsentCopies }));
vi.mock("@/lib/delayed-step-runs", () => ({
  backfillEmailSequenceEnrollments: mocks.backfillEmailSequenceEnrollments,
  processDueDelayedStepRuns: mocks.processDueDelayedStepRuns,
  EMAIL_SEQUENCE_START_CUTOFF_MS: 60_000,
  EMAIL_SEQUENCE_DEADLINE_MS: 100_000,
  onceConfigurationReporter: () => mocks.onConfigurationError,
}));
// F-4: the route runs the worker with the automation processor; the same mock
// stands for the worker round.
// Q-13: the owed delayed-step runs, created before the worker.
vi.mock("@/lib/automation-delayed-steps", () => ({ runDelayedStepWorker: mocks.processDueDelayedStepRuns, startPendingAutomationRuns: mocks.startPendingAutomationRuns }));
// Q-11: the no-show pass; its deadline helper stays real.
vi.mock("@/lib/form-no-show-automation", async (original) => ({
  ...await original<typeof import("@/lib/form-no-show-automation")>(),
  runFormNoShowAutomation: mocks.runFormNoShowAutomation,
}));
// Q-11 viewer_watch_progress: the watch-progress pass; its deadline helper stays real.
vi.mock("@/lib/watch-progress-automation", async (original) => ({
  ...await original<typeof import("@/lib/watch-progress-automation")>(),
  runWatchProgressAutomation: mocks.runWatchProgressAutomation,
}));
// A2-08: the deferred automation dispatch pass; its deadline helper stays real.
vi.mock("@/lib/automation-deferred-dispatch", async (original) => ({
  ...await original<typeof import("@/lib/automation-deferred-dispatch")>(),
  runDeferredAutomationDispatches: mocks.runDeferredAutomationDispatches,
}));
vi.mock("@/lib/live-fixed-sessions-store", () => ({ releaseExpiredFixedSessionSeats: mocks.releaseExpiredFixedSessionSeats }));
vi.mock("@/lib/live-fixed-session-notices", () => ({ queueFixedSessionCancellationNotices: mocks.queueFixedSessionCancellationNotices }));
vi.mock("@/lib/db", () => ({ getDb: () => ({}) }));
vi.mock("@/lib/registration-form-retry", () => ({ sweepExpiredRegistrationRetryDrafts: mocks.sweepExpiredRegistrationRetryDrafts }));

vi.mock("@/lib/learner-notification-job", () => ({ processDueLearnerNotifications: mocks.processDueLearnerNotifications }));
vi.mock("@/lib/email-delivery", () => ({
  processDueEmailDeliveries: mocks.processDueEmailDeliveries,
  processDuePostLiveFollowups: mocks.processDuePostLiveFollowups,
  processDueSequenceEmailDeliveries: mocks.processDueSequenceEmailDeliveries,
}));
vi.mock("@/lib/live-reminder-reconciliation", () => ({
  processLiveReminderReconciliationJobs: mocks.processLiveReminderReconciliationJobs,
}));
vi.mock("@/lib/live-notification-delivery", () => ({
  processDueLiveNotifications: mocks.processDueLiveNotifications,
  processLegacyReminderCutovers: mocks.processLegacyReminderCutovers,
}));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.captureOperationalError }));
vi.mock("@/lib/line-notification-materializer", () => ({ materializeLineNotifications: mocks.materializeLineNotifications }));
vi.mock("@/lib/line-notification", () => ({ processDueLineDeliveries: mocks.processDueLineDeliveries }));

import { GET, POST } from "./route";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.processDueLearnerNotifications.mockResolvedValue({ results: [], backlog: null });
  vi.stubEnv("JOB_SECRET", "g7-07-job-secret");
  vi.stubEnv("CRON_SECRET", "g7-21-cron-secret");
  mocks.processLiveReminderReconciliationJobs.mockResolvedValue([]);
  mocks.processDuePostLiveFollowups.mockResolvedValue([]);
  mocks.processDueEmailDeliveries.mockResolvedValue([]);
  mocks.processDueLiveNotifications.mockResolvedValue([]);
  mocks.processLegacyReminderCutovers.mockResolvedValue([]);
  mocks.materializeLineNotifications.mockResolvedValue([]);
  mocks.processDueLineDeliveries.mockResolvedValue([]);
  mocks.sweepExpiredRegistrationRetryDrafts.mockResolvedValue(3);
  mocks.releaseExpiredFixedSessionSeats.mockResolvedValue(2);
  mocks.queueFixedSessionCancellationNotices.mockResolvedValue(["private-notice-1"]);
  mocks.backfillEmailSequenceEnrollments.mockResolvedValue([]);
  mocks.processDueDelayedStepRuns.mockResolvedValue([]);
  mocks.startPendingAutomationRuns.mockResolvedValue([]);
  mocks.processDueSequenceEmailDeliveries.mockResolvedValue([]);
  mocks.retryPolicyConsentCopies.mockResolvedValue({ skipped: false, examined: 3, sent: 1, failed: 1, exhausted: 1 });
  mocks.runFormNoShowAutomation.mockResolvedValue({ vendors: 1, candidates: 3, examined: 2, completed: 2, skipped: 0, failed: 1, duplicate: 0, errors: 0 });
  mocks.runDeferredAutomationDispatches.mockResolvedValue({ expired: 1, results: [{ status: "dispatched" }, { status: "settled" }, { status: "deferred" }, { status: "dispatched" }, { status: "failed" }, { status: "running_elsewhere" }] });
  mocks.runWatchProgressAutomation.mockResolvedValue({ vendors: 1, candidates: 4, examined: 4, completed: 3, skipped: 0, failed: 0, duplicate: 1, duplicatePerson: 2, errors: 0, scanCutShort: false, backlogNearLookback: false });
});

afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

function request(secret?: string, method = "POST") {
  return new Request("https://app.example.test/api/jobs/email-deliveries", {
    method,
    headers: secret ? { authorization: `Bearer ${secret}` } : undefined,
  });
}

describe("POST /api/jobs/email-deliveries", () => {
  it("rejects missing or invalid job authentication", async () => {
    for (const secret of [undefined, "wrong-secret"]) {
      const response = await POST(request(secret));
      expect(response.status).toBe(401);
    }
    expect(mocks.processDueLearnerNotifications).not.toHaveBeenCalled();
    expect(mocks.processDueEmailDeliveries).not.toHaveBeenCalled();
    expect(mocks.processDuePostLiveFollowups).not.toHaveBeenCalled();
    expect(mocks.processLiveReminderReconciliationJobs).not.toHaveBeenCalled();
    expect(mocks.processDueLiveNotifications).not.toHaveBeenCalled();
    expect(mocks.processLegacyReminderCutovers).not.toHaveBeenCalled();
  });

  it("reports reactivated, not_scheduled and not_configured follow-up and notification outcomes instead of unknown", async () => {
    mocks.processDuePostLiveFollowups.mockResolvedValue([
      { status: "reactivated" },
      { status: "not_scheduled" },
      { status: "not_configured" },
      { status: "already_sent" },
      { status: "unexpected" },
    ]);
    mocks.processDueLiveNotifications
      .mockResolvedValueOnce([{ status: "reactivated" }, { status: "unexpected" }])
      .mockResolvedValueOnce([]);
    const body = await (await POST(request("g7-07-job-secret"))).json();

    expect(body.followups).toBe(5);
    expect(body.followupResults).toEqual([
      { status: "reactivated" },
      { status: "not_scheduled" },
      { status: "not_configured" },
      { status: "already_sent" },
      { status: "unknown" },
    ]);
    expect(body.liveNotificationResults).toEqual([{ status: "reactivated" }, { status: "unknown" }]);
  });

  it("A10-07: a failing copy retry pass is reported and leaves the round's response intact", async () => {
    mocks.retryPolicyConsentCopies.mockRejectedValue(new Error("synthetic copy failure"));
    const response = await POST(request("g7-07-job-secret"));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.policyConsentCopies).toBeNull();
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), { source: "email_delivery_job", operation: "policy_consent_copies", status: "failed" });
  });

  it("returns only bounded status evidence without delivery identifiers", async () => {
    mocks.processDueEmailDeliveries.mockResolvedValue([
      { deliveryId: "private-delivery-1", status: "sent" },
      { deliveryId: "private-delivery-2", status: "unexpected" },
    ]);
    mocks.processLiveReminderReconciliationJobs.mockResolvedValue([
      { jobId: "private-job-1", status: "completed" },
      { jobId: "private-job-2", status: "unexpected" },
    ]);
    mocks.processDuePostLiveFollowups.mockResolvedValue([
      { deliveryId: "private-followup-1", status: "queued" },
      { deliveryId: "private-followup-2", status: "unexpected" },
    ]);
    mocks.processLegacyReminderCutovers.mockResolvedValue([
      { liveId: "private-live-1", status: "cutover" },
      { liveId: "private-live-2", status: "unexpected" },
    ]);
    mocks.processDueLiveNotifications
      .mockResolvedValueOnce([
        { deliveryId: "private-live-notification-1", status: "queued" },
        { deliveryId: "private-live-notification-2", status: "unexpected" },
      ])
      .mockResolvedValueOnce([{ deliveryId: "private-future-repair", status: "duplicate" }]);
    const response = await POST(request("g7-07-job-secret"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({
      ok: true,
      cutovers: 2,
      cutoverResults: [{ status: "cutover" }, { status: "unknown" }],
      liveNotifications: 3,
      liveNotificationResults: [{ status: "queued" }, { status: "unknown" }, { status: "duplicate" }],
      followups: 2,
      followupConflicts: 0,
      followupResults: [{ status: "queued" }, { status: "unknown" }],
      sequenceSkipped: false,
      sequenceEnrollments: 0,
      automationPendingRunsStarted: 0,
      sequenceSteps: 0,
      sequenceStepResults: [],
      sequenceDispatched: 0,
      sequenceDispatchResults: [],
      reconciled: 2,
      reconciliationResults: [{ status: "completed" }, { status: "unknown" }],
      processed: 2,
      results: [{ status: "sent" }, { status: "unknown" }],
      learnerNotificationsProcessed: 0,
      learnerNotificationResults: [],
      learnerNotificationBacklog: null,
      lineMaterialized: 0,
      lineProcessed: 0,
      lineResults: [],
      registrationRetryDraftsPurged: 3,
      fixedSessionSeatsReleased: 2,
      fixedSessionCancellationNotices: 1,
      formNoShow: { candidates: 3, examined: 2, completed: 2, failed: 1, errors: 0 },
      watchProgress: { candidates: 4, examined: 4, completed: 3, duplicatePerson: 2, failed: 0, errors: 0 },
      automationDeferred: { expired: 1, dispatched: 2, settled: 1, deferred: 1, failed: 1, runningElsewhere: 1 },
      policyConsentCopies: { skipped: false, examined: 3, sent: 1, failed: 1, exhausted: 1 },
    });
    expect(JSON.stringify(body)).not.toContain("private-notice");
    // A10-07: the copy retries run last, with their own deadline inside the round.
    expect(mocks.retryPolicyConsentCopies).toHaveBeenCalledWith({ deadline: expect.any(Number) });
    expect(mocks.processDueSequenceEmailDeliveries.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.retryPolicyConsentCopies.mock.invocationCallOrder[0]!);
    // Seats and notices are handled before this round's dispatch sends anything.
    expect(mocks.releaseExpiredFixedSessionSeats.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.processDueEmailDeliveries.mock.invocationCallOrder[0]!);
    expect(mocks.queueFixedSessionCancellationNotices.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.processDueEmailDeliveries.mock.invocationCallOrder[0]!);
    expect(JSON.stringify(body)).not.toContain("private-delivery");
    expect(JSON.stringify(body)).not.toContain("private-job");
    expect(JSON.stringify(body)).not.toContain("private-followup");
    expect(JSON.stringify(body)).not.toContain("private-live");
    expect(mocks.processLegacyReminderCutovers.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.processDueLiveNotifications.mock.invocationCallOrder[0]);
    expect(mocks.processDueLiveNotifications.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.processDuePostLiveFollowups.mock.invocationCallOrder[0]);
    expect(mocks.processDuePostLiveFollowups.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.runFormNoShowAutomation.mock.invocationCallOrder[0]!);
    // Q-11: the no-show e-mails it queues go out with this round's dispatch.
    expect(mocks.runFormNoShowAutomation.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.processDueEmailDeliveries.mock.invocationCallOrder[0]!);
    expect(mocks.runFormNoShowAutomation).toHaveBeenCalledWith({ deadlineMs: expect.any(Number) });
    expect(mocks.runFormNoShowAutomation.mock.calls[0]![0].deadlineMs).toBeLessThanOrEqual(30_000);
    // Q-11 viewer_watch_progress: after the no-show pass, before this round's dispatch, with its own deadline.
    expect(mocks.runFormNoShowAutomation.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.runWatchProgressAutomation.mock.invocationCallOrder[0]!);
    expect(mocks.runWatchProgressAutomation.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.processDueEmailDeliveries.mock.invocationCallOrder[0]!);
    expect(mocks.runWatchProgressAutomation).toHaveBeenCalledWith({ deadlineMs: expect.any(Number) });
    expect(mocks.runWatchProgressAutomation.mock.calls[0]![0].deadlineMs).toBeLessThanOrEqual(15_000);
    expect(mocks.processDuePostLiveFollowups.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.processLiveReminderReconciliationJobs.mock.invocationCallOrder[0]);
    expect(mocks.processLiveReminderReconciliationJobs.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.processDueEmailDeliveries.mock.invocationCallOrder[0]);
    expect(mocks.processDueEmailDeliveries.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.processDueLiveNotifications.mock.invocationCallOrder[1]);
    expect(mocks.processDueLiveNotifications).toHaveBeenNthCalledWith(1, { includeFuture: false, writeBudget: 100 });
    expect(mocks.processDueLiveNotifications).toHaveBeenNthCalledWith(2, { includeFuture: true, writeBudget: 100 });
  });

  it("fails closed without leaking processing errors", async () => {
    const error = new Error("provider-secret-response");
    mocks.processLegacyReminderCutovers.mockRejectedValue(error);
    const response = await POST(request("g7-07-job-secret"));
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toEqual({ ok: false, processed: 0, results: [] });
    expect(JSON.stringify(body)).not.toContain("provider-secret-response");
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(error, {
      source: "email_delivery_job",
      operation: "process_due",
      status: "failed",
    });
  });

  it("does not let a failing time-bound dispatch abort LINE, learner notifications or the sequence work (WO-B10 review m1)", async () => {
    const error = new Error("dispatch-private-detail");
    mocks.processDueEmailDeliveries.mockRejectedValue(error);
    const response = await POST(request("g7-07-job-secret"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, processed: 0, results: [], sequenceSkipped: false });
    expect(mocks.processDueLineDeliveries).toHaveBeenCalledOnce();
    expect(mocks.processDueLearnerNotifications).toHaveBeenCalledOnce();
    expect(mocks.processDueSequenceEmailDeliveries).toHaveBeenCalledOnce();
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(error, { source: "email_delivery_job", operation: "time_bound_dispatch", status: "failed" });
    expect(JSON.stringify(body)).not.toContain("private-detail");
  });

  it("does not let bounded future repair failure block already due dispatch", async () => {
    mocks.processDueLiveNotifications
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("future-private-detail"));
    mocks.processDueEmailDeliveries.mockResolvedValue([{ deliveryId: "private-due", status: "sent" }]);
    const response = await POST(request("g7-07-job-secret"));
    expect(response.status).toBe(200);
    expect(mocks.processDueEmailDeliveries).toHaveBeenCalledOnce();
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), {
      source: "email_delivery_job",
      operation: "future_repair",
      status: "failed",
    });
  });

  it("does not let a failing first due-notification pass abort the rest of the round", async () => {
    mocks.processDueLiveNotifications
      .mockRejectedValueOnce(new Error("serialization-private-detail"))
      .mockResolvedValueOnce([]);
    mocks.processDueEmailDeliveries.mockResolvedValue([{ deliveryId: "private-due", status: "sent" }]);
    const response = await POST(request("g7-07-job-secret"));
    expect(response.status).toBe(200);
    expect(mocks.processDueEmailDeliveries).toHaveBeenCalledOnce();
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), {
      source: "email_delivery_job",
      operation: "due_live_notifications",
      status: "failed",
    });
    expect(JSON.stringify(await response.json())).not.toContain("serialization-private-detail");
  });

  it("reports isolated post-live follow-up conflicts as a count without failing the job", async () => {
    mocks.processDuePostLiveFollowups.mockResolvedValue([{ status: "queued" }, { status: "conflict" }, { status: "queued" }]);
    const response = await POST(request("g7-07-job-secret"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      followups: 3,
      followupConflicts: 1,
      followupResults: [{ status: "queued" }, { status: "conflict" }, { status: "queued" }],
    });
    expect(mocks.processDueEmailDeliveries).toHaveBeenCalledOnce();
  });

  it("does not let a failing post-live follow-up pass abort the rest of the round", async () => {
    mocks.processDuePostLiveFollowups.mockRejectedValueOnce(new Error("followup-private-detail"));
    mocks.processDueEmailDeliveries.mockResolvedValue([{ deliveryId: "private-due", status: "sent" }]);
    const response = await POST(request("g7-07-job-secret"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, followups: 0, followupResults: [], processed: 1, results: [{ status: "sent" }] });
    expect(mocks.processDueEmailDeliveries).toHaveBeenCalledOnce();
    expect(mocks.processDueLineDeliveries).toHaveBeenCalledOnce();
    expect(mocks.processDueLearnerNotifications).toHaveBeenCalledOnce();
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), {
      source: "email_delivery_job",
      operation: "post_live_followups",
      status: "failed",
    });
    expect(JSON.stringify(body)).not.toContain("followup-private-detail");
  });

  it("does not let a failing no-show pass abort the rest of the round (Q-11)", async () => {
    mocks.runFormNoShowAutomation.mockRejectedValueOnce(new Error("no-show-private-detail"));
    mocks.processDueEmailDeliveries.mockResolvedValue([{ deliveryId: "private-due", status: "sent" }]);
    const response = await POST(request("g7-07-job-secret"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, formNoShow: null, processed: 1, results: [{ status: "sent" }] });
    expect(mocks.processDueLineDeliveries).toHaveBeenCalledOnce();
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), {
      source: "email_delivery_job",
      operation: "form_no_show",
      status: "failed",
    });
    expect(JSON.stringify(body)).not.toContain("no-show-private-detail");
  });

  it("does not let a failing watch-progress pass abort the rest of the round (Q-11)", async () => {
    mocks.runWatchProgressAutomation.mockRejectedValueOnce(new Error("watch-private-detail"));
    mocks.processDueEmailDeliveries.mockResolvedValue([{ deliveryId: "private-due", status: "sent" }]);
    const response = await POST(request("g7-07-job-secret"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, watchProgress: null, processed: 1, results: [{ status: "sent" }] });
    expect(mocks.processDueLineDeliveries).toHaveBeenCalledOnce();
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), {
      source: "email_delivery_job",
      operation: "watch_progress",
      status: "failed",
    });
    expect(JSON.stringify(body)).not.toContain("watch-private-detail");
  });

  it("does not let a failing deferred-dispatch pass abort the rest of the round, and runs it before this round's dispatch (A2-08)", async () => {
    mocks.runDeferredAutomationDispatches.mockRejectedValueOnce(new Error("deferred-private-detail"));
    mocks.processDueEmailDeliveries.mockResolvedValue([{ deliveryId: "private-due", status: "sent" }]);
    const response = await POST(request("g7-07-job-secret"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, automationDeferred: null, processed: 1, results: [{ status: "sent" }] });
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), {
      source: "email_delivery_job",
      operation: "automation_deferred_dispatch",
      status: "failed",
    });
    expect(JSON.stringify(body)).not.toContain("deferred-private-detail");
    // After the watch pass, before the dispatch that sends the e-mails it queued.
    expect(mocks.runWatchProgressAutomation.mock.invocationCallOrder[0]).toBeLessThan(mocks.runDeferredAutomationDispatches.mock.invocationCallOrder[0]!);
    expect(mocks.runDeferredAutomationDispatches.mock.invocationCallOrder[0]).toBeLessThan(mocks.processDueEmailDeliveries.mock.invocationCallOrder[0]!);
    const options = mocks.runDeferredAutomationDispatches.mock.calls[0]?.[0] as { deadlineMs: number };
    expect(options.deadlineMs).toBeGreaterThan(0);
    expect(options.deadlineMs).toBeLessThanOrEqual(10_000);
  });

  it("skips the no-show pass once the round has run past its start cutoff (Q-11)", async () => {
    const realNow = Date.now();
    let calls = 0;
    // The round starts at realNow; every later read is 61 s on.
    vi.spyOn(Date, "now").mockImplementation(() => (calls++ === 0 ? realNow : realNow + 61_000));
    try {
      const response = await POST(request("g7-07-job-secret"));
      expect(response.status).toBe(200);
      const late = await response.json();
      expect(late.formNoShow).toBeNull();
      expect(mocks.runFormNoShowAutomation).not.toHaveBeenCalled();
      expect(late.watchProgress).toBeNull();
      expect(mocks.runWatchProgressAutomation).not.toHaveBeenCalled();
      expect(late.automationDeferred).toBeNull();
      expect(mocks.runDeferredAutomationDispatches).not.toHaveBeenCalled();
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });
});

describe("F-3 email sequence work in the job", () => {
  afterEach(() => vi.useRealTimers());

  it("runs backfill, worker and sequence dispatch last, after every other pass, with one deadline, and reports bounded statuses", async () => {
    mocks.backfillEmailSequenceEnrollments.mockResolvedValue([{ status: "enrolled" }, { status: "duplicate" }, { status: "enrolled" }]);
    mocks.processDueDelayedStepRuns.mockResolvedValue([
      { runId: "private-run-1", status: "queued" },
      { runId: "private-run-2", status: "waiting_previous" },
      { runId: "private-run-3", status: "unexpected" },
    ]);
    mocks.startPendingAutomationRuns.mockResolvedValue([{ status: "started" }, { status: "deferred" }, { status: "started" }, { status: "not_needed" }]);
    mocks.processDueSequenceEmailDeliveries.mockResolvedValue([{ deliveryId: "private-seq-1", status: "sent" }, { deliveryId: "private-seq-2", status: "weird" }]);
    const before = Date.now();
    const response = await POST(request("g7-07-job-secret"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      sequenceSkipped: false,
      sequenceEnrollments: 2,
      automationPendingRunsStarted: 2,
      sequenceSteps: 3,
      sequenceStepResults: [{ status: "queued" }, { status: "waiting_previous" }, { status: "unknown" }],
      sequenceDispatched: 2,
      sequenceDispatchResults: [{ status: "sent" }, { status: "unknown" }],
    });
    expect(JSON.stringify(body)).not.toContain("private-");
    const order = (mock: { mock: { invocationCallOrder: number[] } }) => mock.mock.invocationCallOrder[0]!;
    // Every other pass of the round comes first.
    const lastOther = Math.max(...[
      mocks.processDueEmailDeliveries, mocks.processDueLineDeliveries, mocks.processDueLearnerNotifications,
      mocks.sweepExpiredRegistrationRetryDrafts, mocks.processLiveReminderReconciliationJobs,
    ].map(order), mocks.processDueLiveNotifications.mock.invocationCallOrder[1]!);
    expect(order(mocks.backfillEmailSequenceEnrollments)).toBeGreaterThan(lastOther);
    // Q-13: owed runs after the back-fill and before the worker, so a step already due runs this round.
    expect(order(mocks.startPendingAutomationRuns)).toBeGreaterThan(order(mocks.backfillEmailSequenceEnrollments));
    expect(order(mocks.processDueDelayedStepRuns)).toBeGreaterThan(order(mocks.startPendingAutomationRuns));
    expect(order(mocks.processDueSequenceEmailDeliveries)).toBeGreaterThan(order(mocks.processDueDelayedStepRuns));
    // One deadline, 100 s after the round started (inside the runner's 120 s), and one configuration reporter.
    const deadline = (mocks.processDueDelayedStepRuns.mock.calls[0]![0] as { deadline: number }).deadline;
    expect(deadline).toBeGreaterThanOrEqual(before + 100_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 100_000);
    expect(mocks.processDueDelayedStepRuns).toHaveBeenCalledWith({ deadline, onConfigurationError: mocks.onConfigurationError });
    expect(mocks.backfillEmailSequenceEnrollments).toHaveBeenCalledWith({ deadline, onConfigurationError: mocks.onConfigurationError });
    expect(mocks.processDueSequenceEmailDeliveries).toHaveBeenCalledWith({ deadline });
    expect(mocks.startPendingAutomationRuns).toHaveBeenCalledWith({ deadline });
  });

  it("skips the sequence work, and says so to monitoring, when the round already ran past 60 seconds", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2026-11-13T00:00:00.000Z").getTime();
    vi.setSystemTime(start);
    mocks.sweepExpiredRegistrationRetryDrafts.mockImplementationOnce(async () => {
      vi.setSystemTime(start + 61_000);
      return 0;
    });
    const body = await (await POST(request("g7-07-job-secret"))).json();
    expect(body).toMatchObject({ ok: true, sequenceSkipped: true, sequenceSteps: 0, sequenceDispatched: 0 });
    expect(mocks.backfillEmailSequenceEnrollments).not.toHaveBeenCalled();
    expect(mocks.processDueDelayedStepRuns).not.toHaveBeenCalled();
    expect(mocks.startPendingAutomationRuns).not.toHaveBeenCalled();
    expect(mocks.processDueSequenceEmailDeliveries).not.toHaveBeenCalled();
    expect(mocks.processDueEmailDeliveries).toHaveBeenCalledOnce();
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), {
      source: "email_delivery_job",
      operation: "email_sequences_skipped",
      status: "skipped",
    });
  });

  it("still runs the sequence work at exactly the 60-second cutoff", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2026-11-13T00:00:00.000Z").getTime();
    vi.setSystemTime(start);
    mocks.sweepExpiredRegistrationRetryDrafts.mockImplementationOnce(async () => {
      vi.setSystemTime(start + 60_000);
      return 0;
    });
    const body = await (await POST(request("g7-07-job-secret"))).json();
    expect(body.sequenceSkipped).toBe(false);
    expect(mocks.processDueDelayedStepRuns).toHaveBeenCalledWith(expect.objectContaining({ deadline: start + 100_000 }));
  });

  it("keeps the response and the other passes when any sequence part fails", async () => {
    mocks.backfillEmailSequenceEnrollments.mockRejectedValueOnce(new Error("backfill-private-detail"));
    mocks.startPendingAutomationRuns.mockRejectedValueOnce(new Error("pending-private-detail"));
    mocks.processDueDelayedStepRuns.mockRejectedValueOnce(new Error("sequence-private-detail"));
    mocks.processDueSequenceEmailDeliveries.mockRejectedValueOnce(new Error("dispatch-private-detail"));
    mocks.processDueEmailDeliveries.mockResolvedValue([{ deliveryId: "private-due", status: "sent" }]);
    const response = await POST(request("g7-07-job-secret"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, sequenceEnrollments: 0, automationPendingRunsStarted: 0, sequenceSteps: 0, sequenceDispatched: 0, processed: 1, results: [{ status: "sent" }] });
    expect(mocks.processDueLineDeliveries).toHaveBeenCalledOnce();
    expect(mocks.processDueLearnerNotifications).toHaveBeenCalledOnce();
    for (const operation of ["email_sequence_backfill", "automation_pending_runs", "delayed_step_runs", "sequence_email_dispatch"]) {
      expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), { source: "email_delivery_job", operation, status: "failed" });
    }
    expect(JSON.stringify(body)).not.toContain("private-detail");
  });

  it("runs the worker and dispatch after a failed backfill in the same round", async () => {
    mocks.backfillEmailSequenceEnrollments.mockRejectedValueOnce(new Error("backfill outage"));
    mocks.processDueDelayedStepRuns.mockResolvedValue([{ runId: "run", status: "queued" }]);
    const body = await (await POST(request("g7-07-job-secret"))).json();
    expect(body.sequenceStepResults).toEqual([{ status: "queued" }]);
    expect(mocks.processDueSequenceEmailDeliveries).toHaveBeenCalledOnce();
  });
});

describe("GET /api/jobs/email-deliveries", () => {
  it("accepts only the dedicated Vercel cron bearer and processes the due queue", async () => {
    for (const secret of [undefined, "wrong-secret", "g7-07-job-secret"]) {
      const response = await GET(request(secret, "GET"));
      expect(response.status).toBe(401);
    }
    expect(mocks.processDueLearnerNotifications).not.toHaveBeenCalled();
    expect(mocks.processDueEmailDeliveries).not.toHaveBeenCalled();

    const before = Date.now();
    const response = await GET(request("g7-21-cron-secret", "GET"));
    expect(response.status).toBe(200);
    // WO-B10: the time-bound pass gets a deadline inside the round's budget.
    expect(mocks.processDueEmailDeliveries).toHaveBeenCalledExactlyOnceWith({ deadline: expect.any(Number) });
    const { deadline } = mocks.processDueEmailDeliveries.mock.calls[0]![0] as { deadline: number };
    expect(deadline).toBeGreaterThanOrEqual(before + 10_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 25_000);
  });

  it("leaves the sequence work its start even when the dispatch uses its whole budget (WO-B10 review M2)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2026-12-06T00:00:00.000Z").getTime();
    vi.setSystemTime(start);
    // A large EMAIL_DELIVERY_BATCH_LIMIT: the pass runs to its deadline and
    // its last provider call takes the full 10 s.
    mocks.processDueEmailDeliveries.mockImplementationOnce(async ({ deadline }: { deadline: number }) => {
      vi.setSystemTime(deadline + 10_000);
      return [];
    });
    // LINE takes 5 s and learner notifications their whole 20 s deadline.
    mocks.processDueLineDeliveries.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 5_000);
      return [];
    });
    mocks.processDueLearnerNotifications.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 20_000);
      return { results: [], backlog: null };
    });
    const body = await (await GET(request("g7-21-cron-secret", "GET"))).json();
    const { deadline } = mocks.processDueEmailDeliveries.mock.calls[0]![0] as { deadline: number };
    expect(deadline).toBe(start + 25_000);
    expect(body.sequenceSkipped).toBe(false);
    expect(mocks.processDueDelayedStepRuns).toHaveBeenCalledWith(expect.objectContaining({ deadline: start + 100_000 }));
    expect(mocks.processDueSequenceEmailDeliveries).toHaveBeenCalledOnce();
  });

  it("reports a daily-limit skip and a single-row dispatch error as allowed statuses", async () => {
    mocks.processDueEmailDeliveries.mockResolvedValue([
      { deliveryId: "private-skipped", status: "skipped_daily_limit" },
      { deliveryId: "private-error", status: "dispatch_error" },
    ]);
    const body = await (await GET(request("g7-21-cron-secret", "GET"))).json();
    expect(body.results).toEqual([{ status: "skipped_daily_limit" }, { status: "dispatch_error" }]);
    expect(JSON.stringify(body)).not.toContain("private-");
  });

  it("reports what the monthly limit held or ended as allowed statuses, without tenant data (A22-02)", async () => {
    mocks.processDueEmailDeliveries.mockResolvedValue([
      { deliveryId: "private-held", status: "deferred_monthly_limit" },
      { deliveryId: "private-expired", status: "expired_monthly_limit" },
    ]);
    const body = await (await GET(request("g7-21-cron-secret", "GET"))).json();
    expect(body.results).toEqual([{ status: "deferred_monthly_limit" }, { status: "expired_monthly_limit" }]);
    expect(JSON.stringify(body)).not.toContain("private-");
  });

  it("reports a daily-limit deferral as an allowed status, without tenant data", async () => {
    mocks.processDueEmailDeliveries.mockResolvedValue([{ deliveryId: "private-deferred", status: "deferred_daily_limit" }]);
    const response = await GET(request("g7-21-cron-secret", "GET"));
    const body = await response.json();
    expect(body.results).toEqual([{ status: "deferred_daily_limit" }]);
    expect(JSON.stringify(body)).not.toContain("private-deferred");
  });

  it("fails closed when CRON_SECRET is not configured", async () => {
    vi.stubEnv("CRON_SECRET", undefined);
    const response = await GET(request("g7-21-cron-secret", "GET"));

    expect(response.status).toBe(401);
    expect(mocks.processDueLearnerNotifications).not.toHaveBeenCalled();
    expect(mocks.processDueEmailDeliveries).not.toHaveBeenCalled();
  });
});

it("notification result projection strips identifiers and bounds the output", async () => {
 mocks.processDueLearnerNotifications.mockResolvedValue({results:Array.from({length:25},()=>({status:"indeterminate",recipient:"synthetic-private-recipient",claimToken:"synthetic-private-token"})),backlog:{sources:3,proofs:-1,deliveries:"private" as unknown as number}});
 const response=await POST(request("g7-07-job-secret"));const body=await response.json();
 expect(body.learnerNotificationsProcessed).toBe(25);expect(body.learnerNotificationResults).toHaveLength(20);
 expect(body.learnerNotificationResults.every((result:unknown)=>JSON.stringify(result)==='{"status":"indeterminate"}')).toBe(true);
 expect(JSON.stringify(body)).not.toContain("synthetic-private");
 expect(body.learnerNotificationBacklog).toEqual({sources:3,proofs:null,deliveries:null});
});

it("keeps the job successful and reports no count when the retry-draft purge fails", async () => {
  mocks.sweepExpiredRegistrationRetryDrafts.mockRejectedValueOnce(new Error("synthetic purge outage"));
  const response = await POST(request("g7-07-job-secret"));
  const body = await response.json();
  expect(response.status).toBe(200);
  expect(body.registrationRetryDraftsPurged).toBeNull();
  expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), { source: "email_delivery_job", operation: "registration_retry_purge", status: "failed" });
});
