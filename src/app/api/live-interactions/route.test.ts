import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findEvent: vi.fn(),
  upsertRun: vi.fn(),
  findRun: vi.fn(),
  findTransactionRun: vi.fn(),
  findRunWithResponses: vi.fn(),
  findManualRuns: vi.fn(),
  activeViewer: vi.fn(),
  countResponses: vi.fn(),
  findResponse: vi.fn(),
  groupResponses: vi.fn(),
  createResponse: vi.fn(),
  findRegistration: vi.fn(),
  verifyRegistrationSession: vi.fn(),
  findPaidTransaction: vi.fn(),
  findLive: vi.fn(),
  findSpotlight: vi.fn(),
  countQuestions: vi.fn(),
  createQuestion: vi.fn(),
  consumeAccountRateLimit: vi.fn(),
  refundAccountRateLimit: vi.fn(),
  findResponseByRegistration: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ getDb: () => ({
  interactionEvent: { findFirst: mocks.findEvent },
  liveInteractionRun: {
    upsert: mocks.upsertRun,
    findFirst: mocks.findRun,
    findUnique: mocks.findRunWithResponses,
    findMany: mocks.findManualRuns,
  },
  liveInteractionResponse: { count: mocks.countResponses, findUnique: mocks.findResponse, groupBy: mocks.groupResponses, create: mocks.createResponse },
  formSubmission: { findFirst: mocks.findRegistration },
  live: { findFirst: mocks.findLive },
  liveQuestion: { findFirst: mocks.findSpotlight, count: mocks.countQuestions, create: mocks.createQuestion },
  $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({
    liveInteractionRun: { findFirst: mocks.findTransactionRun },
    formSubmission: { findFirst: mocks.findRegistration },
    paymentTransaction: { findFirst: mocks.findPaidTransaction },
    $executeRaw: vi.fn(async () => 1),
    liveQuestion: { count: mocks.countQuestions, create: mocks.createQuestion },
    liveInteractionResponse: { count: mocks.countResponses, create: mocks.createResponse, findFirst: mocks.findResponseByRegistration },
  }),
}) }));
vi.mock("@/lib/live-quota-admission", async (original) => ({
  ...await original<typeof import("@/lib/live-quota-admission")>(),
  liveViewerTokenFromRequest: () => "A".repeat(43),
  hasActiveLiveViewerSession: mocks.activeViewer,
}));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/account-rate-limit", () => ({ consumeAccountRateLimit: mocks.consumeAccountRateLimit, refundAccountRateLimit: mocks.refundAccountRateLimit }));
vi.mock("@/lib/form-submission-chat-session", () => ({
  FORM_SUBMISSION_CHAT_SESSION_COOKIE: "celebratedeal_form_submission_chat_session",
  verifyFormSubmissionChatSessionToken: mocks.verifyRegistrationSession,
}));
vi.mock("@/lib/sensitive-data", async (original) => ({
  ...await original<typeof import("@/lib/sensitive-data")>(),
  decryptSensitiveValue: vi.fn(() => "CD-WIN-ABCD-1234"),
}));

import { GET, POST } from "./route";
import { createLiveViewerPass, liveViewerPassCookieName } from "@/lib/live-viewer-pass";
import { liveViewerSessionCookieName } from "@/lib/live-quota-admission";

function passCookie(overrides: Partial<Parameters<typeof createLiveViewerPass>[0]> = {}) {
  const pass = createLiveViewerPass({
    vendorId: "vendor-1",
    liveId: "live-1",
    viewerSessionId: "session-1",
    admissionToken: "A".repeat(43),
    sessionExpiresAt: new Date(Date.now() + 90_000),
    ...overrides,
  });
  return `${liveViewerPassCookieName("live-1")}=${encodeURIComponent(pass)}`;
}

function request(body: unknown) {
  return new Request("https://app.example.test/api/live-interactions", {
    method: "POST",
    headers: { origin: "https://app.example.test", "content-type": "application/json", "x-celebratedeal-client": "web" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.verifyRegistrationSession.mockReset().mockReturnValue({ submissionId: "submission-1" });
  mocks.findTransactionRun.mockReset().mockResolvedValue({ id: "run-1" });
  mocks.activeViewer.mockResolvedValue(true);
  mocks.upsertRun.mockResolvedValue({ id: "run-1" });
  mocks.countResponses.mockResolvedValue(1);
  mocks.findResponse.mockResolvedValue(null);
  mocks.findResponseByRegistration.mockReset().mockResolvedValue(null);
  mocks.consumeAccountRateLimit.mockReset().mockResolvedValue({ allowed: true, count: 1, retryAfterSeconds: 1 });
  mocks.refundAccountRateLimit.mockReset().mockResolvedValue(undefined);
  mocks.groupResponses.mockResolvedValue([{ value: "option-1", _count: { _all: 1 } }]);
  mocks.createResponse.mockResolvedValue({ id: "response-1" });
  mocks.findRegistration.mockResolvedValue({ id: "submission-1" });
  mocks.findPaidTransaction.mockResolvedValue({ id: "payment-1" });
  mocks.findLive.mockResolvedValue({ id: "live-1" });
  mocks.findSpotlight.mockResolvedValue(null);
  mocks.countQuestions.mockResolvedValue(0);
  mocks.createQuestion.mockResolvedValue({ id: "question-1", status: "pending" });
  mocks.findRunWithResponses.mockResolvedValue({
    id: "run-1", eventType: "poll", title: "你選哪個？", status: "active",
    startsAt: new Date("2026-09-06T00:00:00.000Z"), endsAt: new Date("2026-09-06T00:01:00.000Z"),
    configuration: { kind: "poll", durationSec: 60, question: "你選哪個？", options: [{ id: "option-1", label: "A" }, { id: "option-2", label: "B" }] },
    winnerResponseId: null,
  });
});

afterEach(() => vi.unstubAllEnvs());

describe("live interaction public contract", () => {
  it("returns a retryable conflict when concurrent questions cannot serialize", async () => {
    mocks.countQuestions.mockRejectedValueOnce({ code: "P2034" });
    const response = await POST(request({ action: "ask_question", vendorId: "vendor-1", liveId: "live-1", body: "Question" }));
    expect(response.status).toBe(409);
    expect(mocks.createQuestion).not.toHaveBeenCalled();
  });

  it("answers a busy connection pool (P2028) on a question as a retryable 503, not a 500 (A13-09)", async () => {
    mocks.countQuestions.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("synthetic", { code: "P2028", clientVersion: "synthetic" }));
    const response = await POST(request({ action: "ask_question", vendorId: "vendor-1", liveId: "live-1", body: "Question" }));
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("1");
    expect(await response.json()).toEqual({ error: "Interaction busy, retry", code: "busy", retryable: true });
    expect(mocks.createQuestion).not.toHaveBeenCalled();
  });

  it("keeps a question from a lost viewer session at 401, never a retryable busy answer (A14-01)", async () => {
    mocks.activeViewer.mockResolvedValueOnce(false);
    const response = await POST(request({ action: "ask_question", vendorId: "vendor-1", liveId: "live-1", body: "Question" }));
    expect(response.status).toBe(401);
    expect(response.headers.get("Retry-After")).toBeNull();
    expect(await response.json()).not.toHaveProperty("retryable");
    expect(mocks.createQuestion).not.toHaveBeenCalled();
  });

  it("keeps voucher cookies Secure behind an internal HTTP production proxy", async () => {
    vi.stubEnv("NODE_ENV", "production");
    mocks.findRun.mockResolvedValue({ id: "run-voucher", vendorId: "vendor-1", liveId: "live-1", eventType: "flash_voucher", status: "active", endsAt: new Date(Date.now() + 60_000), configuration: { kind: "flash_voucher", durationSec: 60, maxClaims: 2, discountType: "fixed", discountValue: 100, productId: null } });
    mocks.countResponses.mockResolvedValue(0);
    const response = await POST(new Request("http://app.example.test/api/live-interactions", {
      method: "POST", headers: { origin: "http://app.example.test", "content-type": "application/json", "x-celebratedeal-client": "web" },
      body: JSON.stringify({ action: "respond", vendorId: "vendor-1", liveId: "live-1", runId: "run-voucher", value: "claim" }),
    }));
    expect(response.status).toBe(200);
    const cookie = response.cookies.get("celebratedeal_flash_voucher");
    // Inspect flags only; never include the generated bearer in assertions or reports.
    expect(cookie?.secure).toBe(true);
    expect(cookie?.httpOnly).toBe(true);
  });

  it.each(["celebratedeal_form_submission=submission-1", "celebratedeal_form_submission_chat_session=invalid"])("rejects purchased entry without a valid signed identity: %s", async (cookie) => {
    mocks.verifyRegistrationSession.mockReturnValue(null);
    mocks.findRun.mockResolvedValue({ id: "run-purchased", vendorId: "vendor-1", liveId: "live-1", eventType: "lucky_draw", status: "active", endsAt: new Date(Date.now() + 60_000), configuration: { kind: "lucky_draw", durationSec: 60, slogan: "", eligibility: "purchased" } });
    const response = await POST(new Request("https://app.example.test/api/live-interactions", {
      method: "POST", headers: { origin: "https://app.example.test", "content-type": "application/json", "x-celebratedeal-client": "web", cookie },
      body: JSON.stringify({ action: "respond", vendorId: "vendor-1", liveId: "live-1", runId: "run-purchased", value: "entry" }),
    }));
    expect(response.status).toBe(403);
    expect(mocks.findRegistration).not.toHaveBeenCalled();
    expect(mocks.findPaidTransaction).not.toHaveBeenCalled();
    expect(mocks.createResponse).not.toHaveBeenCalled();
  });

  it.each(["changed", "serialization"])("rejects a response when the transactional run check encounters %s", async (failure) => {
    const updatedAt = new Date();
    mocks.findRun.mockResolvedValue({
      id: "run-poll", vendorId: "vendor-1", liveId: "live-1", eventType: "poll", status: "active", updatedAt,
      endsAt: new Date(Date.now() + 60_000),
      configuration: { kind: "poll", durationSec: 60, question: "Pick", options: [{ id: "option-1", label: "A" }, { id: "option-2", label: "B" }] },
    });
    if (failure === "changed") mocks.findTransactionRun.mockResolvedValue(null);
    else mocks.findTransactionRun.mockRejectedValue({ code: "P2034" });
    const response = await POST(request({ action: "respond", vendorId: "vendor-1", liveId: "live-1", runId: "run-poll", value: "option-1" }));
    // A changed run is final (409). A serialization conflict is retried three times, then
    // reported as busy (503, retryable) and never as "already responded".
    expect(response.status).toBe(failure === "changed" ? 409 : 503);
    if (failure === "serialization") {
      expect(mocks.findTransactionRun).toHaveBeenCalledTimes(3);
      expect(await response.json()).toEqual({ error: "Interaction busy, retry", code: "busy", retryable: true });
      expect(response.headers.get("Retry-After")).toBe("1");
    }
    expect(mocks.createResponse).not.toHaveBeenCalled();
    expect(mocks.findTransactionRun).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "run-poll", vendorId: "vendor-1", liveId: "live-1", updatedAt, status: "active", startsAt: { lte: expect.any(Date) }, endsAt: { gt: expect.any(Date) } }) }));
  });

  it("opens only a published event bound to the admitted live and returns aggregate poll results", async () => {
    const playbackStartedAt = new Date(Date.now() - 40_000);
    mocks.findEvent.mockResolvedValue({
      id: "event-1", eventType: "poll", triggerSec: 30, title: "你選哪個？", productId: null,
      metadata: { question: "你選哪個？", options: ["A", "B"], durationSec: 60 },
      script: { lives: [{
        streamMode: "live", scheduledAt: playbackStartedAt, status: "live",
        startedAt: playbackStartedAt, endedAt: null, replayAvailableUntil: null,
        replayEnabled: true, video: { durationSec: 3600 },
      }] },
    });
    const response = await POST(request({ action: "open", vendorId: "vendor-1", liveId: "live-1", eventId: "event-1" }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ run: {
      id: "run-1",
      responseCount: 1,
      pollResults: [
        { id: "option-1", votes: 1, percentage: 100 },
        { id: "option-2", votes: 0, percentage: 0 },
      ],
    } });
    expect(mocks.findEvent).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      script: expect.objectContaining({ vendorId: "vendor-1", status: "published", lives: { some: { id: "live-1", vendorId: "vendor-1" } } }),
    }) }));
  });

  it("fails closed before reading an event when the viewer session is not active", async () => {
    mocks.activeViewer.mockResolvedValueOnce(false);
    const response = await POST(request({ action: "open", vendorId: "vendor-1", liveId: "live-1", eventId: "event-1" }));
    expect(response.status).toBe(401);
    expect(mocks.findEvent).not.toHaveBeenCalled();
  });

  it("does not create a scheduled run before its server-side trigger time", async () => {
    mocks.findEvent.mockResolvedValue({
      id: "event-early", eventType: "poll", triggerSec: 3_600, title: "還沒開始", productId: null,
      metadata: { question: "還沒開始", options: ["A", "B"], durationSec: 60 },
      script: { lives: [{
        streamMode: "live", scheduledAt: new Date(), status: "live",
        startedAt: new Date(), endedAt: null, replayAvailableUntil: null,
        replayEnabled: true, video: { durationSec: 7_200 },
      }] },
    });

    const response = await POST(request({
      action: "open", vendorId: "vendor-1", liveId: "live-1", eventId: "event-early",
    }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "Interaction is outside its scheduled window" });
    expect(mocks.upsertRun).not.toHaveBeenCalled();
  });

  it("does not reopen a scheduled run after its configured duration", async () => {
    const playbackStartedAt = new Date(Date.now() - 120_000);
    mocks.findEvent.mockResolvedValue({
      id: "event-late", eventType: "poll", triggerSec: 30, title: "已結束", productId: null,
      metadata: { question: "已結束", options: ["A", "B"], durationSec: 60 },
      script: { lives: [{
        streamMode: "live", scheduledAt: playbackStartedAt, status: "live",
        startedAt: playbackStartedAt, endedAt: null, replayAvailableUntil: null,
        replayEnabled: true, video: { durationSec: 7_200 },
      }] },
    });

    const response = await POST(request({
      action: "open", vendorId: "vendor-1", liveId: "live-1", eventId: "event-late",
    }));

    expect(response.status).toBe(409);
    expect(mocks.upsertRun).not.toHaveBeenCalled();
  });

  it("never opens a shared scheduled run for an active evergreen live, even inside the scheduledAt window", async () => {
    const scheduledAt = new Date(Date.now() - 40_000);
    const evergreenLive = {
      streamMode: "vod", scheduledAt, status: "live",
      startedAt: null, endedAt: null, replayAvailableUntil: null,
      replayEnabled: false, video: { durationSec: 3_600 },
      isEvergreen: true, evergreenScheduleMode: "just_in_time", evergreenIntervalMinutes: 15,
      evergreenDailyTimes: [], evergreenSessionStartAt: null,
    };
    mocks.findEvent.mockResolvedValue({
      id: "event-evergreen", eventType: "poll", triggerSec: 30, title: "共用投票", productId: null,
      metadata: { question: "共用投票", options: ["A", "B"], durationSec: 60 },
      script: { lives: [evergreenLive] },
    });

    const response = await POST(request({ action: "open", vendorId: "vendor-1", liveId: "live-1", eventId: "event-evergreen" }));

    expect(response.status).toBe(409);
    expect(mocks.upsertRun).not.toHaveBeenCalled();
    expect(mocks.findEvent).toHaveBeenCalledWith(expect.objectContaining({ include: { script: { select: { lives: expect.objectContaining({
      select: expect.objectContaining({ isEvergreen: true, evergreenScheduleMode: true, evergreenDailyTimes: true, evergreenSessionStartAt: true, video: { select: { durationSec: true } } }),
    }) } } } }));

    // The same VOD without evergreen keeps the shared scheduledAt run.
    mocks.findEvent.mockResolvedValue({
      id: "event-evergreen", eventType: "poll", triggerSec: 30, title: "共用投票", productId: null,
      metadata: { question: "共用投票", options: ["A", "B"], durationSec: 60 },
      script: { lives: [{ ...evergreenLive, isEvergreen: false }] },
    });
    expect((await POST(request({ action: "open", vendorId: "vendor-1", liveId: "live-1", eventId: "event-evergreen" }))).status).toBe(200);
    expect(mocks.upsertRun).toHaveBeenCalledTimes(1);
  });

  it("records a purchased-only entry only after verified registration and paid live-product purchase checks", async () => {
    mocks.findRun.mockResolvedValue({
      id: "run-purchased", vendorId: "vendor-1", liveId: "live-1", eventType: "lucky_draw", status: "active",
      endsAt: new Date(Date.now() + 60_000),
      configuration: { kind: "lucky_draw", durationSec: 60, slogan: "", eligibility: "purchased" },
    });
    const response = await POST(new Request("https://app.example.test/api/live-interactions", {
      method: "POST",
      headers: {
        origin: "https://app.example.test", "content-type": "application/json", "x-celebratedeal-client": "web",
        cookie: "celebratedeal_form_submission_chat_session=synthetic-signed-session",
      },
      body: JSON.stringify({ action: "respond", vendorId: "vendor-1", liveId: "live-1", runId: "run-purchased", value: "entry" }),
    }));
    expect(response.status).toBe(200);
    expect(mocks.findRegistration).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      id: "submission-1", liveId: "live-1", verificationStatus: "VERIFIED",
    }) }));
    expect(mocks.findPaidTransaction).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      vendorId: "vendor-1", status: "paid", metadata: { path: ["formSubmissionId"], equals: "submission-1" },
    }) }));
    expect(mocks.createResponse).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      formSubmissionId: "submission-1", participantHash: expect.any(String),
    }) }));
  });

  it("accepts a bounded multi-select poll response and aggregates every selected option", async () => {
    mocks.findRun.mockResolvedValue({
      id: "run-poll", vendorId: "vendor-1", liveId: "live-1", eventType: "poll", status: "active",
      endsAt: new Date(Date.now() + 60_000),
      configuration: { kind: "poll", durationSec: 60, question: "複選", selectionMode: "multiple", maxSelections: 2, options: [{ id: "option-1", label: "A" }, { id: "option-2", label: "B" }] },
    });
    mocks.groupResponses.mockResolvedValue([{ value: '["option-1","option-2"]', _count: { _all: 1 } }]);
    const response = await POST(request({ action: "respond", vendorId: "vendor-1", liveId: "live-1", runId: "run-poll", value: ["option-1", "option-2"] }));
    expect(response.status).toBe(200);
    expect(mocks.createResponse).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ value: '["option-1","option-2"]' }) }));
    await expect(response.json()).resolves.toMatchObject({ run: { pollResults: [
      { id: "option-1", votes: 1, percentage: 50 },
      { id: "option-2", votes: 1, percentage: 50 },
    ] } });
  });

  it("rejects duplicate or excessive poll selections", async () => {
    mocks.findRun.mockResolvedValue({
      id: "run-poll", vendorId: "vendor-1", liveId: "live-1", eventType: "poll", status: "active",
      endsAt: new Date(Date.now() + 60_000),
      configuration: { kind: "poll", durationSec: 60, question: "複選", selectionMode: "multiple", maxSelections: 2, options: [{ id: "option-1", label: "A" }, { id: "option-2", label: "B" }] },
    });
    const response = await POST(request({ action: "respond", vendorId: "vendor-1", liveId: "live-1", runId: "run-poll", value: ["option-1", "option-1"] }));
    expect(response.status).toBe(400);
    expect(mocks.createResponse).not.toHaveBeenCalled();
  });

  it("rejects purchased-only draw registration when no paid, live-bound purchase exists", async () => {
    mocks.findRun.mockResolvedValue({
      id: "run-purchased", vendorId: "vendor-1", liveId: "live-1", eventType: "lucky_draw", status: "active",
      endsAt: new Date(Date.now() + 60_000),
      configuration: { kind: "lucky_draw", durationSec: 60, slogan: "", eligibility: "purchased" },
    });
    mocks.findPaidTransaction.mockResolvedValueOnce(null);
    const response = await POST(new Request("https://app.example.test/api/live-interactions", {
      method: "POST",
      headers: {
        origin: "https://app.example.test", "content-type": "application/json", "x-celebratedeal-client": "web",
        cookie: "celebratedeal_form_submission_chat_session=synthetic-signed-session",
      },
      body: JSON.stringify({ action: "respond", vendorId: "vendor-1", liveId: "live-1", runId: "run-purchased", value: "entry" }),
    }));
    expect(response.status).toBe(403);
    expect(mocks.createResponse).not.toHaveBeenCalled();
  });

  it("projects a redemption code only to the response that won the draw", async () => {
    mocks.findManualRuns.mockResolvedValue([{ id: "run-winner" }]);
    mocks.findRunWithResponses.mockResolvedValue({
      id: "run-winner", vendorId: "vendor-1", eventType: "lucky_draw", title: "抽獎", status: "closed",
      startsAt: new Date("2026-09-06T00:00:00.000Z"), endsAt: new Date("2026-09-06T00:01:00.000Z"),
      updatedAt: new Date("2026-09-06T00:01:00.000Z"),
      configuration: { kind: "lucky_draw", durationSec: 60, slogan: "口號" }, winnerResponseId: "winner-response",
    });
    mocks.findResponse
      .mockResolvedValueOnce({ id: "other-response", value: "口號" })
      .mockResolvedValueOnce({ id: "winner-response", displayName: "中獎者", winnerClaimCodeEncryptedEnvelope: "v1.envelope" });
    const nonWinner = await GET(new Request("https://app.example.test/api/live-interactions?vendorId=vendor-1&liveId=live-1", {
      headers: { cookie: `${liveViewerSessionCookieName("live-1")}=${"A".repeat(43)}` },
    }));
    await expect(nonWinner.json()).resolves.toMatchObject({ runs: [{ winnerIsViewer: false, winnerClaimCode: null }] });

    mocks.findResponse
      .mockResolvedValueOnce({ id: "winner-response", value: "口號" })
      .mockResolvedValueOnce({ id: "winner-response", displayName: "中獎者", winnerClaimCodeEncryptedEnvelope: "v1.envelope" });
    const winner = await GET(new Request("https://app.example.test/api/live-interactions?vendorId=vendor-1&liveId=live-1", {
      headers: { cookie: `${liveViewerSessionCookieName("live-1")}=${"A".repeat(43)}` },
    }));
    await expect(winner.json()).resolves.toMatchObject({ runs: [{ winnerIsViewer: true, winnerClaimCode: "CD-WIN-ABCD-1234" }] });
  });

  it("accepts an anonymous bounded question for an admitted live viewer", async () => {
    const response = await POST(request({ action: "ask_question", vendorId: "vendor-1", liveId: "live-1", body: "可以示範一次嗎？" }));
    expect(response.status).toBe(201);
    expect(mocks.createQuestion).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      vendorId: "vendor-1", liveId: "live-1", participantHash: expect.any(String), displayName: null, body: "可以示範一次嗎?",
    }) }));
  });

  it("rate limits repeated questions by participant within the same tenant live", async () => {
    mocks.countQuestions.mockResolvedValueOnce(3);
    const response = await POST(request({ action: "ask_question", vendorId: "vendor-1", liveId: "live-1", body: "第四題" }));
    expect(response.status).toBe(429);
    expect(mocks.createQuestion).not.toHaveBeenCalled();
  });

  it("lets the 2-second state poll verify a signed pass instead of reading the viewer session", async () => {
    vi.stubEnv("CSRF_SECRET", "live-interactions-test-secret-longer-than-32-bytes");
    mocks.findManualRuns.mockResolvedValue([]);
    const response = await GET(new Request("https://app.example.test/api/live-interactions?vendorId=vendor-1&liveId=live-1", {
      headers: { cookie: passCookie() },
    }));
    expect(response.status).toBe(200);
    expect(mocks.activeViewer).not.toHaveBeenCalled();
  });

  it.each([
    ["another live", { liveId: "live-2" }],
    ["another tenant", { vendorId: "vendor-2" }],
    ["another admission cookie", { admissionToken: "B".repeat(43) }],
  ])("falls back to the session row for a pass bound to %s", async (_label, overrides) => {
    vi.stubEnv("CSRF_SECRET", "live-interactions-test-secret-longer-than-32-bytes");
    mocks.activeViewer.mockResolvedValueOnce(false);
    const response = await GET(new Request("https://app.example.test/api/live-interactions?vendorId=vendor-1&liveId=live-1", {
      headers: { cookie: passCookie(overrides) },
    }));
    expect(response.status).toBe(401);
    expect(mocks.activeViewer).toHaveBeenCalledOnce();
  });

  it("keeps the database session check for responses and questions even with a valid pass", async () => {
    vi.stubEnv("CSRF_SECRET", "live-interactions-test-secret-longer-than-32-bytes");
    mocks.activeViewer.mockResolvedValue(false);
    const withPass = (body: unknown) => new Request("https://app.example.test/api/live-interactions", {
      method: "POST",
      headers: { origin: "https://app.example.test", "content-type": "application/json", "x-celebratedeal-client": "web", cookie: passCookie() },
      body: JSON.stringify(body),
    });

    expect((await POST(withPass({ action: "respond", vendorId: "vendor-1", liveId: "live-1", runId: "run-1", value: "option-1" }))).status).toBe(401);
    expect((await POST(withPass({ action: "ask_question", vendorId: "vendor-1", liveId: "live-1", body: "問題" }))).status).toBe(401);
    expect(mocks.activeViewer).toHaveBeenCalledTimes(2);
    expect(mocks.createResponse).not.toHaveBeenCalled();
    expect(mocks.createQuestion).not.toHaveBeenCalled();
  });

  it("projects only the current spotlight question", async () => {
    mocks.findManualRuns.mockResolvedValue([]);
    mocks.findSpotlight.mockResolvedValue({ id: "q-1", body: "精選問題", displayName: null, spotlightedAt: new Date() });
    const response = await GET(new Request("https://app.example.test/api/live-interactions?vendorId=vendor-1&liveId=live-1"));
    await expect(response.json()).resolves.toMatchObject({ runs: [], spotlight: { id: "q-1", body: "精選問題", displayName: null } });
  });
});

describe("anonymous lucky draw allowance (A7-06)", () => {
  function enter(headers: Record<string, string> = {}) {
    mocks.verifyRegistrationSession.mockReturnValue(null);
    mocks.findRun.mockResolvedValue({ id: "run-draw", vendorId: "vendor-1", liveId: "live-1", eventType: "lucky_draw", status: "active", updatedAt: new Date(), endsAt: new Date(Date.now() + 60_000), configuration: { kind: "lucky_draw", durationSec: 60, eligibility: "all_viewers", slogan: "" } });
    return POST(new Request("https://app.example.test/api/live-interactions", {
      method: "POST",
      headers: { origin: "https://app.example.test", "content-type": "application/json", "x-celebratedeal-client": "web", ...headers },
      body: JSON.stringify({ action: "respond", vendorId: "vendor-1", liveId: "live-1", runId: "run-draw", value: "entry" }),
    }));
  }

  it("skips the allowance when no trusted client IP can be resolved", async () => {
    const response = await enter();
    expect(response.status).toBe(200);
    expect(mocks.consumeAccountRateLimit).not.toHaveBeenCalled();
  });

  it("counts a per network + browser bucket and a looser per network bucket, keyed by hashes only", async () => {
    const response = await enter({ "x-forwarded-for": "203.0.113.9", "user-agent": "synthetic-agent" });
    expect(response.status).toBe(200);
    expect(mocks.consumeAccountRateLimit.mock.calls.map(([scope]) => scope)).toEqual(["live_draw_entry_source", "live_draw_entry_ip"]);
    const subjects = mocks.consumeAccountRateLimit.mock.calls.map(([, subject]) => String(subject));
    for (const subject of subjects) {
      expect(subject).toMatch(/^run-draw:[0-9a-f]{64}$/u);
      expect(subject).not.toContain("203.0.113.9");
    }
    expect(subjects[0]).not.toBe(subjects[1]);
    expect(mocks.refundAccountRateLimit).not.toHaveBeenCalled();
  });

  it("refuses with a dedicated code and hands the counts back when the allowance is used up", async () => {
    mocks.consumeAccountRateLimit.mockResolvedValue({ allowed: false, count: 4, retryAfterSeconds: 60 });
    const response = await enter({ "x-forwarded-for": "203.0.113.9" });
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ code: "draw_source_full" });
    expect(mocks.createResponse).not.toHaveBeenCalled();
    expect(mocks.refundAccountRateLimit).toHaveBeenCalledTimes(1);
  });

  it("hands the counts back when the entry itself fails", async () => {
    mocks.createResponse.mockRejectedValue({ code: "P2002" });
    const response = await enter({ "x-forwarded-for": "203.0.113.9" });
    expect(response.status).toBe(409);
    expect(mocks.consumeAccountRateLimit).toHaveBeenCalledTimes(2);
    expect(mocks.refundAccountRateLimit).toHaveBeenCalledTimes(2);
  });

  it("does not count a viewer who already entered", async () => {
    mocks.findResponse.mockResolvedValue({ id: "earlier" });
    mocks.createResponse.mockRejectedValue({ code: "P2002" });
    expect((await enter({ "x-forwarded-for": "203.0.113.9" })).status).toBe(409);
    expect(mocks.consumeAccountRateLimit).not.toHaveBeenCalled();
  });

  it("fails closed and hands counts back when the limiter store is unavailable", async () => {
    mocks.consumeAccountRateLimit.mockResolvedValueOnce({ allowed: true, count: 1, retryAfterSeconds: 1 }).mockRejectedValueOnce(new Error("db down"));
    const response = await enter({ "x-forwarded-for": "203.0.113.9" });
    expect(response.status).toBe(503);
    expect(mocks.createResponse).not.toHaveBeenCalled();
    // Only the count that was actually taken is handed back.
    expect(mocks.refundAccountRateLimit).toHaveBeenCalledTimes(1);
  });
});
