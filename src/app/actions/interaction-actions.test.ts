import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assertSecurity: vi.fn(),
  authContext: vi.fn(),
  findLive: vi.fn(),
  createRun: vi.fn(),
  findRun: vi.fn(),
  updateRun: vi.fn(),
  updateResponse: vi.fn(),
  findResponses: vi.fn(),
  findPayments: vi.fn(),
  transaction: vi.fn(),
  audit: vi.fn(),
  findQuestion: vi.fn(),
  updateQuestions: vi.fn(),
  updateQuestion: vi.fn(),
  captureOperationalError: vi.fn(),
  drawLock: vi.fn(),
}));

vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: mocks.assertSecurity }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", () => ({
  requireVendorManager: vi.fn(),
  requireVendorManagerContext: mocks.authContext,
}));
vi.mock("@/lib/monitoring", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/monitoring")>()),
  captureOperationalError: mocks.captureOperationalError,
}));
vi.mock("@/lib/audit", () => ({ auditSnapshot: (value: unknown) => value, writeAuditLog: mocks.audit }));
vi.mock("@/lib/sensitive-data", () => ({
  deriveSensitiveDataKey: vi.fn(() => Buffer.alloc(32, 7)),
  encryptSensitiveValue: vi.fn(() => "v1.test.envelope"),
}));
vi.mock("@/lib/db", () => ({ getDb: () => ({
  live: { findFirst: mocks.findLive },
  liveInteractionRun: { create: mocks.createRun, findFirst: mocks.findRun, findMany: vi.fn(), updateMany: mocks.updateRun },
  liveInteractionResponse: { findFirst: mocks.findResponses, findMany: mocks.findResponses, updateMany: mocks.updateResponse },
  paymentTransaction: { findMany: mocks.findPayments },
  liveQuestion: { findFirst: mocks.findQuestion, updateMany: mocks.updateQuestions, update: mocks.updateQuestion },
  $transaction: mocks.transaction,
}) }));

import { hashLuckyDrawClaimCode } from "@/lib/live-interaction";
import { drawLiveInteractionWinnerAction, endLiveInteractionAction, moderateLiveQuestionAction, startLiveInteractionAction, verifyLuckyDrawWinnerClaimAction } from "./interaction-actions";

function startForm(eventType: string) {
  const form = new FormData();
  for (const [key, value] of Object.entries({
    liveId: "live-1", eventType, title: "直播互動", durationSec: "60",
    slogan: "週年快樂", question: "你選哪個？", options: "A\nB",
    maxClaims: "100", discountType: "percentage", discountValue: "10",
  })) form.set(key, value);
  return form;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authContext.mockResolvedValue({
    vendor: { id: "vendor-1" },
    auth: { user: { id: "user-1" }, member: { id: "member-1", role: "owner" } },
  });
  mocks.findLive.mockResolvedValue({ id: "live-1", products: [] });
  mocks.createRun.mockImplementation(async ({ data }) => ({ id: "run-1", ...data }));
  mocks.updateRun.mockResolvedValue({ count: 1 });
  mocks.updateResponse.mockResolvedValue({ count: 1 });
  mocks.findResponses.mockResolvedValue([]);
  mocks.findPayments.mockResolvedValue([]);
  mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({
    liveInteractionRun: { findFirst: mocks.findRun, findMany: vi.fn().mockResolvedValue([]), updateMany: mocks.updateRun },
    liveInteractionResponse: { findFirst: mocks.findResponses, findMany: mocks.findResponses, updateMany: mocks.updateResponse },
    paymentTransaction: { findMany: mocks.findPayments },
    $executeRaw: mocks.drawLock,
    liveQuestion: { findFirst: mocks.findQuestion, updateMany: mocks.updateQuestions, update: mocks.updateQuestion },
  }));
  mocks.findQuestion.mockResolvedValue({ id: "q-1", liveId: "live-1", status: "pending" });
  mocks.updateQuestions.mockResolvedValue({ count: 1 });
  mocks.updateQuestion.mockResolvedValue({ id: "q-1", liveId: "live-1" });
});

describe("Live Studio advanced interaction actions", () => {
  it("starts a normalized manual poll for a tenant-owned live broadcast", async () => {
    const result = await startLiveInteractionAction({ status: "idle", message: "" }, startForm("poll"));
    expect(result).toMatchObject({ status: "success", runId: "run-1" });
    expect(mocks.findLive).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "live-1", vendorId: "vendor-1", status: "live" } }));
    expect(mocks.createRun).toHaveBeenCalledWith({ data: expect.objectContaining({
      source: "manual", eventType: "poll", createdByMemberId: "member-1",
      configuration: expect.objectContaining({ kind: "poll", question: "你選哪個？" }),
    }) });
  });

  it("fails closed when Studio tries to start an interaction outside a live broadcast", async () => {
    mocks.findLive.mockResolvedValueOnce(null);
    const result = await startLiveInteractionAction({ status: "idle", message: "" }, startForm("lucky_draw"));
    expect(result).toMatchObject({ status: "error" });
    expect(mocks.createRun).not.toHaveBeenCalled();
  });

  it("ends only a tenant-owned active poll", async () => {
    const form = new FormData();
    form.set("runId", "poll-1");
    const result = await endLiveInteractionAction({ status: "idle", message: "" }, form);
    expect(result).toMatchObject({ status: "success", runId: "poll-1" });
    expect(mocks.updateRun).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "poll-1", vendorId: "vendor-1", status: "active", eventType: "poll" },
      data: expect.objectContaining({ status: "closed", endsAt: expect.any(Date) }),
    }));
  });

  it("spotlights a tenant-owned pending question and retires an earlier spotlight", async () => {
    const form = new FormData();
    form.set("questionId", "q-1");
    form.set("status", "spotlight");
    const result = await moderateLiveQuestionAction({ status: "idle", message: "" }, form);
    expect(result).toMatchObject({ status: "success" });
    expect(mocks.findQuestion).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "q-1", vendorId: "vendor-1" } }));
    expect(mocks.updateQuestions).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ vendorId: "vendor-1", liveId: "live-1", status: "spotlight" }) }));
    expect(mocks.updateQuestion).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "spotlight", spotlightedAt: expect.any(Date) }) }));
  });

  it("draws the only eligible response exactly once", async () => {
    mocks.findRun.mockResolvedValueOnce({
      id: "run-1",
      liveId: "live-1",
      configuration: { kind: "lucky_draw", excludePreviousWinners: false },
      responses: [{ id: "response-1", participantHash: "hash-1", formSubmissionId: null }],
    });
    const form = new FormData();
    form.set("runId", "run-1");
    const result = await drawLiveInteractionWinnerAction({ status: "idle", message: "" }, form);
    expect(result).toMatchObject({ status: "success", runId: "run-1" });
    // A15-02: draws of one vendor's Live take turns on a transaction-scoped lock, taken after the
    // vendor-bound run read (it supplies liveId) and before any write. The order against the
    // earlier-winners read is checked in the A10-03 previous-winner test below.
    // A16-05: a transaction-local lock_timeout, set in its own statement before the lock is requested.
    expect(mocks.drawLock).toHaveBeenCalledTimes(2);
    const [timeoutSql, ...timeoutValues] = mocks.drawLock.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    expect(timeoutSql.join("?")).toBe("SELECT pg_catalog.set_config('lock_timeout', ?, true)");
    expect(timeoutValues).toEqual(["3s"]);
    const [lockSql, ...lockValues] = mocks.drawLock.mock.calls[1] as [TemplateStringsArray, ...unknown[]];
    expect(lockSql.join("?")).toBe("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))");
    expect(lockValues).toEqual(["live-lucky-draw:vendor-1:live-1"]);
    expect(mocks.findRun.mock.invocationCallOrder[0]).toBeLessThan(mocks.drawLock.mock.invocationCallOrder[0]!);
    expect(mocks.drawLock.mock.invocationCallOrder[1]).toBeLessThan(mocks.updateRun.mock.invocationCallOrder[0]!);
    expect(mocks.updateRun).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "run-1", vendorId: "vendor-1", winnerResponseId: null },
      data: expect.objectContaining({ winnerResponseId: "response-1", status: "closed" }),
    }));
    expect(mocks.updateResponse).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "response-1", claimTokenHash: null }),
      data: expect.objectContaining({ claimTokenHash: expect.any(String), winnerClaimCodeEncryptedEnvelope: "v1.test.envelope" }),
    }));
  });

  describe("two rounds drawn at the same moment (A10-03 review NIT-4)", () => {
    const serializationFailure = () => new Prisma.PrismaClientKnownRequestError(
      "Transaction failed due to a write conflict or a deadlock. Please retry your transaction",
      { code: "P2034", clientVersion: Prisma.prismaVersion.client },
    );
    const drawRun = (id: string) => ({
      id,
      liveId: "live-1",
      configuration: { kind: "lucky_draw", excludePreviousWinners: false },
      responses: [{ id: `${id}-response`, participantHash: `${id}-hash`, formSubmissionId: null }],
    });
    const drawForm = () => {
      const form = new FormData();
      form.set("runId", "run-1");
      return form;
    };
    const runTransaction = (callback: (tx: unknown) => Promise<unknown>) => callback({
      liveInteractionRun: { findFirst: mocks.findRun, findMany: vi.fn().mockResolvedValue([]), updateMany: mocks.updateRun },
      liveInteractionResponse: { findFirst: mocks.findResponses, findMany: mocks.findResponses, updateMany: mocks.updateResponse },
      paymentTransaction: { findMany: mocks.findPayments },
      $executeRaw: mocks.drawLock,
    });

    it("re-runs the whole draw after a serialization failure and reports only the committed attempt", async () => {
      mocks.findRun.mockResolvedValueOnce(drawRun("run-1")).mockResolvedValueOnce(drawRun("run-1"));
      // First attempt: every statement runs, then PostgreSQL aborts it (nothing is committed).
      mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => {
        await runTransaction(callback);
        throw serializationFailure();
      });

      const result = await drawLiveInteractionWinnerAction({ status: "idle", message: "" }, drawForm());

      expect(result).toMatchObject({ status: "success", runId: "run-1" });
      expect(mocks.transaction).toHaveBeenCalledTimes(2);
      for (const call of mocks.transaction.mock.calls) {
        // A16-05: the timeout is written out and stays above the draw's 3 s lock_timeout.
        expect(call[1]).toMatchObject({ isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 5_000 });
      }
      // Each attempt re-reads the run with the same vendor binding and an undrawn winner.
      expect(mocks.findRun).toHaveBeenCalledTimes(2);
      for (const call of mocks.findRun.mock.calls) {
        expect(call[0]).toMatchObject({ where: { id: "run-1", vendorId: "vendor-1", eventType: "lucky_draw", winnerResponseId: null } });
      }
      expect(mocks.audit).toHaveBeenCalledTimes(1);
      expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "live_interaction_winner_drawn", targetId: "run-1" }));
    });

    it("asks to try again after three serialization failures, without an audit entry", async () => {
      mocks.transaction.mockRejectedValue(serializationFailure());

      const result = await drawLiveInteractionWinnerAction({ status: "idle", message: "" }, drawForm());

      expect(result).toEqual({ status: "error", message: "目前有其他操作正在處理這場直播的抽獎，請稍等幾秒再按一次「隨機抽出得獎者」。" });
      expect(mocks.transaction).toHaveBeenCalledTimes(3);
      expect(mocks.audit).not.toHaveBeenCalled();
      expect(mocks.captureOperationalError).toHaveBeenCalledWith(
        expect.objectContaining({ code: "P2034" }),
        { source: "live_lucky_draw", operation: "draw", status: "conflict" },
      );
    });

    it("answers \"already drawn\" when the retry finds the run drawn by the other window", async () => {
      mocks.transaction.mockRejectedValueOnce(serializationFailure());
      mocks.findRun.mockResolvedValueOnce(null);

      const result = await drawLiveInteractionWinnerAction({ status: "idle", message: "" }, drawForm());

      expect(result).toEqual({ status: "error", message: "抽獎場次不存在或已經抽過獎。" });
      expect(mocks.transaction).toHaveBeenCalledTimes(2);
      expect(mocks.updateRun).not.toHaveBeenCalled();
      expect(mocks.audit).not.toHaveBeenCalled();
    });

    it.each([
      ["P2028", "Transaction API error: Transaction already closed: A query cannot be executed on an expired transaction. The timeout for this transaction was 5000 ms"],
      ["P2024", "Timed out fetching a new connection from the connection pool."],
    ])("answers the busy message without a retry or audit when the queued draw hits %s (A15-02 review MINOR-1)", async (code, message) => {
      mocks.transaction.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: Prisma.prismaVersion.client }));

      const result = await drawLiveInteractionWinnerAction({ status: "idle", message: "" }, drawForm());

      expect(result).toEqual({ status: "error", message: "目前有其他操作正在處理這場直播的抽獎，請稍等幾秒再按一次「隨機抽出得獎者」。" });
      // Not re-run: the draw holding the lock may still be running.
      expect(mocks.transaction).toHaveBeenCalledTimes(1);
      expect(mocks.audit).not.toHaveBeenCalled();
      expect(mocks.captureOperationalError).toHaveBeenCalledWith(
        expect.objectContaining({ code }),
        { source: "live_lucky_draw", operation: "draw", status: "db_busy" },
      );
    });

    const rawQueryError = (sqlState: string, message: string) => new Prisma.PrismaClientKnownRequestError(
      `Raw query failed. Code: \`${sqlState}\`. Message: \`ERROR: ${message}\``,
      { code: "P2010", clientVersion: Prisma.prismaVersion.client, meta: { code: sqlState, message } },
    );

    it.each([
      ["the draw lock (raw query, P2010)", rawQueryError("55P03", "canceling statement due to lock timeout")],
      // A16-05 review NIT-2: an ORM write waiting on a row lock surfaces without a code.
      ["a row lock of a write (ORM query)", new Prisma.PrismaClientUnknownRequestError(
        "Error occurred during query execution: ConnectorError(... \"canceling statement due to lock timeout\" ...)",
        { clientVersion: Prisma.prismaVersion.client },
      )],
    ])("answers the busy message without a retry or audit when the draw gives up waiting on %s (55P03, A16-05)", async (_label, error) => {
      mocks.transaction.mockRejectedValueOnce(error);

      const result = await drawLiveInteractionWinnerAction({ status: "idle", message: "" }, drawForm());

      expect(result).toEqual({ status: "error", message: "目前有其他操作正在處理這場直播的抽獎，請稍等幾秒再按一次「隨機抽出得獎者」。" });
      expect(mocks.transaction).toHaveBeenCalledTimes(1);
      expect(mocks.audit).not.toHaveBeenCalled();
      expect(mocks.captureOperationalError).toHaveBeenCalledOnce();
      expect(mocks.captureOperationalError).toHaveBeenCalledWith(
        error,
        { source: "live_lucky_draw", operation: "draw", status: "lock_timeout" },
      );
    });

    it.each([
      // PostgreSQL can report a lock_timeout as a cancel, but so does a statement_timeout or pg_cancel_backend.
      ["canceling statement due to user request"],
      ["canceling statement due to statement timeout"],
    ])("answers busy for a cancelled statement (57014: %s) but reports it apart from a lock timeout, as a warning (A16-05 review MINOR-1)", async (message) => {
      const error = rawQueryError("57014", message);
      mocks.transaction.mockRejectedValueOnce(error);

      const result = await drawLiveInteractionWinnerAction({ status: "idle", message: "" }, drawForm());

      expect(result).toEqual({ status: "error", message: "目前有其他操作正在處理這場直播的抽獎，請稍等幾秒再按一次「隨機抽出得獎者」。" });
      expect(mocks.transaction).toHaveBeenCalledTimes(1);
      expect(mocks.audit).not.toHaveBeenCalled();
      expect(mocks.captureOperationalError).toHaveBeenCalledOnce();
      expect(mocks.captureOperationalError).toHaveBeenCalledWith(
        error,
        { source: "live_lucky_draw", operation: "draw", status: "lock_wait_cancelled" },
        { level: "warning" },
      );
    });

    it("still answers the busy message when monitoring itself fails on a busy database", async () => {
      mocks.transaction.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("expired transaction", { code: "P2028", clientVersion: Prisma.prismaVersion.client }));
      mocks.captureOperationalError.mockImplementationOnce(() => { throw new Error("monitoring down"); });

      await expect(drawLiveInteractionWinnerAction({ status: "idle", message: "" }, drawForm())).resolves.toMatchObject({ status: "error" });
    });

    it("does not retry other errors", async () => {
      mocks.transaction.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: Prisma.prismaVersion.client }));

      await expect(drawLiveInteractionWinnerAction({ status: "idle", message: "" }, drawForm())).rejects.toMatchObject({ code: "P2002" });
      expect(mocks.transaction).toHaveBeenCalledTimes(1);
      expect(mocks.audit).not.toHaveBeenCalled();
    });
  });

  it("revalidates purchased eligibility at draw time and excludes unpaid entries", async () => {
    mocks.findRun.mockResolvedValueOnce({
      id: "run-1",
      liveId: "live-1",
      configuration: { kind: "lucky_draw", eligibility: "purchased", excludePreviousWinners: false },
      responses: [
        { id: "unpaid-response", participantHash: "hash-1", formSubmissionId: "submission-unpaid" },
        { id: "paid-response", participantHash: "hash-2", formSubmissionId: "submission-paid" },
      ],
    });
    mocks.findPayments.mockResolvedValueOnce([{ metadata: { formSubmissionId: "submission-paid" } }]);
    const form = new FormData();
    form.set("runId", "run-1");

    await expect(drawLiveInteractionWinnerAction({ status: "idle", message: "" }, form)).resolves.toMatchObject({ status: "success" });
    expect(mocks.updateRun).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ winnerResponseId: "paid-response" }),
    }));
    expect(mocks.findPayments).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ vendorId: "vendor-1", status: "paid" }),
    }));
  });

  it("preserves purchased filtering while excluding previous winners", async () => {
    mocks.findRun.mockResolvedValueOnce({
      id: "run-1",
      liveId: "live-1",
      configuration: { kind: "lucky_draw", eligibility: "purchased", excludePreviousWinners: true },
      responses: [
        { id: "unpaid-response", participantHash: "hash-unpaid", formSubmissionId: "submission-unpaid" },
        { id: "previous-response", participantHash: "hash-previous", formSubmissionId: "submission-previous" },
        { id: "eligible-response", participantHash: "hash-eligible", formSubmissionId: "submission-eligible" },
      ],
    });
    mocks.findPayments.mockResolvedValueOnce([
      { metadata: { formSubmissionId: "submission-previous" } },
      { metadata: { formSubmissionId: "submission-eligible" } },
    ]);
    const findPreviousRuns = vi.fn().mockResolvedValueOnce([{ winnerResponseId: "old-winner-response" }]);
    const findPreviousResponses = vi.fn().mockResolvedValueOnce([{ participantHash: "hash-previous" }]).mockResolvedValueOnce([]);
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      liveInteractionRun: { findFirst: mocks.findRun, findMany: findPreviousRuns, updateMany: mocks.updateRun },
      liveInteractionResponse: { findFirst: mocks.findResponses, findMany: findPreviousResponses, updateMany: mocks.updateResponse },
      paymentTransaction: { findMany: mocks.findPayments },
      $executeRaw: mocks.drawLock,
    }));
    const form = new FormData();
    form.set("runId", "run-1");

    await expect(drawLiveInteractionWinnerAction({ status: "idle", message: "" }, form)).resolves.toMatchObject({ status: "success" });
    expect(mocks.updateRun).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ winnerResponseId: "eligible-response" }),
    }));
  });

  it("excludes a registered previous winner who re-entered with a new admission token (A10-03)", async () => {
    mocks.findRun.mockResolvedValueOnce({
      id: "run-2",
      liveId: "live-1",
      configuration: { kind: "lucky_draw", eligibility: "slogan", excludePreviousWinners: true },
      responses: [
        // Same registration as the earlier winner, new token after clearing cookies.
        { id: "rejoined-winner", participantHash: "hash-new-token", formSubmissionId: "submission-winner" },
        // Anonymous entries: a null registration never matches a winner's null registration.
        { id: "anonymous-entry", participantHash: "hash-anonymous", formSubmissionId: null },
      ],
    });
    const findPreviousRuns = vi.fn().mockResolvedValueOnce([{ winnerResponseId: "old-winner-response" }]);
    const findPreviousResponses = vi.fn().mockResolvedValueOnce([
      { participantHash: "hash-old-token", formSubmissionId: "submission-winner" },
      { participantHash: "hash-anonymous-winner", formSubmissionId: null },
    ]).mockResolvedValueOnce([]);
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      liveInteractionRun: { findFirst: mocks.findRun, findMany: findPreviousRuns, updateMany: mocks.updateRun },
      liveInteractionResponse: { findFirst: mocks.findResponses, findMany: findPreviousResponses, updateMany: mocks.updateResponse },
      paymentTransaction: { findMany: mocks.findPayments },
      $executeRaw: mocks.drawLock,
    }));
    const form = new FormData();
    form.set("runId", "run-2");

    await expect(drawLiveInteractionWinnerAction({ status: "idle", message: "" }, form)).resolves.toMatchObject({ status: "success" });
    expect(mocks.updateRun).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ winnerResponseId: "anonymous-entry" }),
    }));
    // A15-02 (review NIT-3): the draw lock is held before the earlier winners are read.
    expect(mocks.drawLock).toHaveBeenCalledTimes(2);
    expect(mocks.drawLock.mock.calls[1]?.slice(1)).toEqual(["live-lucky-draw:vendor-1:live-1"]);
    expect(mocks.drawLock.mock.invocationCallOrder[1]).toBeLessThan(findPreviousRuns.mock.invocationCallOrder[0]!);
    // Both reads stay inside this vendor and this Live.
    expect(findPreviousRuns).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ vendorId: "vendor-1", liveId: "live-1", eventType: "lucky_draw" }),
    }));
    expect(findPreviousResponses).toHaveBeenCalledWith(expect.objectContaining({
      where: { vendorId: "vendor-1", liveId: "live-1", id: { in: ["old-winner-response"] } },
    }));
    // The winners' tokens are also looked up for registrations they entered with (review NIT-2).
    expect(findPreviousResponses).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        vendorId: "vendor-1",
        liveId: "live-1",
        participantHash: { in: ["hash-old-token", "hash-anonymous-winner"] },
        formSubmissionId: { not: null },
      },
    }));
  });

  it("excludes the registration an anonymous winner later entered with under the same token (review NIT-2)", async () => {
    mocks.findRun.mockResolvedValueOnce({
      id: "run-4",
      liveId: "live-1",
      configuration: { kind: "lucky_draw", excludePreviousWinners: true },
      responses: [
        // A new token (the old one lapsed) but the registration linked to the winning token.
        { id: "linked-registration", participantHash: "hash-third-token", formSubmissionId: "submission-linked" },
        { id: "other-viewer", participantHash: "hash-other", formSubmissionId: "submission-other" },
      ],
    });
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      liveInteractionRun: { findFirst: mocks.findRun, findMany: vi.fn().mockResolvedValueOnce([{ winnerResponseId: "anonymous-win" }]), updateMany: mocks.updateRun },
      liveInteractionResponse: {
        findFirst: mocks.findResponses,
        findMany: vi.fn()
          .mockResolvedValueOnce([{ participantHash: "hash-anonymous-winner", formSubmissionId: null }])
          .mockResolvedValueOnce([{ participantHash: "hash-anonymous-winner", formSubmissionId: "submission-linked" }]),
        updateMany: mocks.updateResponse,
      },
      paymentTransaction: { findMany: mocks.findPayments },
      $executeRaw: mocks.drawLock,
    }));
    const form = new FormData();
    form.set("runId", "run-4");

    await expect(drawLiveInteractionWinnerAction({ status: "idle", message: "" }, form)).resolves.toMatchObject({ status: "success" });
    expect(mocks.updateRun).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ winnerResponseId: "other-viewer" }),
    }));
  });

  it("reports no eligible entry when every entry is a previous winner by token or registration", async () => {
    mocks.findRun.mockResolvedValueOnce({
      id: "run-3",
      liveId: "live-1",
      configuration: { kind: "lucky_draw", excludePreviousWinners: true },
      responses: [
        { id: "same-token", participantHash: "hash-winner", formSubmissionId: null },
        { id: "same-registration", participantHash: "hash-other", formSubmissionId: "submission-winner" },
      ],
    });
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      liveInteractionRun: { findFirst: mocks.findRun, findMany: vi.fn().mockResolvedValueOnce([{ winnerResponseId: "w1" }, { winnerResponseId: "w2" }]), updateMany: mocks.updateRun },
      liveInteractionResponse: {
        findFirst: mocks.findResponses,
        findMany: vi.fn().mockResolvedValueOnce([
          { participantHash: "hash-winner", formSubmissionId: null },
          { participantHash: "hash-elsewhere", formSubmissionId: "submission-winner" },
        ]).mockResolvedValueOnce([]),
        updateMany: mocks.updateResponse,
      },
      paymentTransaction: { findMany: mocks.findPayments },
      $executeRaw: mocks.drawLock,
    }));
    const form = new FormData();
    form.set("runId", "run-3");

    await expect(drawLiveInteractionWinnerAction({ status: "idle", message: "" }, form)).resolves.toMatchObject({ status: "error" });
    expect(mocks.updateRun).not.toHaveBeenCalled();
  });

  it("starts a flash sale interaction for a live product", async () => {
    mocks.findLive.mockResolvedValueOnce({
      id: "live-1",
      products: [{ productId: "prod-1" }],
    });
    const form = new FormData();
    form.set("liveId", "live-1");
    form.set("eventType", "flash_sale");
    form.set("title", "限時下殺");
    form.set("durationSec", "300");
    form.set("productId", "prod-1");
    form.set("salePriceCents", "990");
    form.set("originalPriceCents", "2980");
    form.set("stockLimit", "30");
    form.set("announcementText", "限時 3 折搶購！");

    const result = await startLiveInteractionAction({ status: "idle", message: "" }, form);
    expect(result).toMatchObject({ status: "success", runId: "run-1" });
    expect(mocks.createRun).toHaveBeenCalledWith({
      data: expect.objectContaining({
        eventType: "flash_sale",
        configuration: expect.objectContaining({
          kind: "flash_sale",
          productId: "prod-1",
          salePriceCents: 99000,
        }),
      }),
    });
  });

  it("verifies the winner code and atomically redeems it once without auditing the secret", async () => {
    const claimCode = "CD-WIN-ABCD-1234";
    mocks.findRun.mockResolvedValueOnce({ id: "run-1", winnerResponseId: "response-1" });
    mocks.findResponses.mockResolvedValueOnce({ id: "response-1", claimTokenHash: hashLuckyDrawClaimCode(claimCode), winnerClaimedAt: null });
    const form = new FormData();
    form.set("runId", "run-1");
    form.set("claimCode", claimCode);
    await expect(verifyLuckyDrawWinnerClaimAction({ status: "idle", message: "" }, form)).resolves.toMatchObject({ status: "success" });
    expect(mocks.updateResponse).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ vendorId: "vendor-1", winnerClaimedAt: null, claimTokenHash: hashLuckyDrawClaimCode(claimCode) }),
    }));
    expect(mocks.audit).toHaveBeenCalledWith(expect.not.objectContaining({ after: expect.objectContaining({ claimCode }) }));
  });

  it("rejects an invalid, replayed, or cross-tenant redemption without a write", async () => {
    const claimCode = "CD-WIN-ABCD-1234";
    mocks.findRun.mockResolvedValueOnce({ id: "run-1", winnerResponseId: "response-1" });
    mocks.findResponses.mockResolvedValueOnce({ id: "response-1", claimTokenHash: hashLuckyDrawClaimCode("CD-WIN-ABCD-1235"), winnerClaimedAt: null });
    const invalid = new FormData(); invalid.set("runId", "run-1"); invalid.set("claimCode", claimCode);
    await expect(verifyLuckyDrawWinnerClaimAction({ status: "idle", message: "" }, invalid)).resolves.toMatchObject({ status: "error", message: "核銷碼不正確。" });
    expect(mocks.updateResponse).not.toHaveBeenCalled();

    mocks.findRun.mockResolvedValueOnce({ id: "run-1", winnerResponseId: "response-1" });
    mocks.findResponses.mockResolvedValueOnce({ id: "response-1", claimTokenHash: hashLuckyDrawClaimCode(claimCode), winnerClaimedAt: new Date() });
    const replay = new FormData(); replay.set("runId", "run-1"); replay.set("claimCode", claimCode);
    await expect(verifyLuckyDrawWinnerClaimAction({ status: "idle", message: "" }, replay)).resolves.toMatchObject({ status: "error", message: "此獎項已完成核銷。" });
    expect(mocks.updateResponse).not.toHaveBeenCalled();

    mocks.findRun.mockResolvedValueOnce(null);
    const foreign = new FormData(); foreign.set("runId", "foreign-run"); foreign.set("claimCode", claimCode);
    await expect(verifyLuckyDrawWinnerClaimAction({ status: "idle", message: "" }, foreign)).resolves.toMatchObject({ status: "error", message: "抽獎場次或得獎資料不存在。" });
    expect(mocks.updateResponse).not.toHaveBeenCalled();
  });
});
