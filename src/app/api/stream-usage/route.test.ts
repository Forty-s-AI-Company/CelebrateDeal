import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  getDb: vi.fn(),
  hasActiveLiveViewerSession: vi.fn(),
  liveViewerTokenFromRequest: vi.fn(),
  prepareStreamUsageHeartbeat: vi.fn(),
  recordPreparedStreamUsage: vi.fn(),
  StreamUsageValidationError: class StreamUsageValidationError extends Error {
    code: string;

    constructor(code: string) {
      super(code);
      this.code = code;
    }
  },
}));

vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock("@/lib/db", () => ({ getDb: mocks.getDb }));
vi.mock("@/lib/live-quota-admission", () => ({
  hasActiveLiveViewerSession: mocks.hasActiveLiveViewerSession,
  liveViewerTokenFromRequest: mocks.liveViewerTokenFromRequest,
}));
vi.mock("@/lib/stream-usage", () => ({
  prepareStreamUsageHeartbeat: mocks.prepareStreamUsageHeartbeat,
  recordPreparedStreamUsage: mocks.recordPreparedStreamUsage,
  StreamUsageValidationError: mocks.StreamUsageValidationError,
  STREAM_USAGE_MAX_HEARTBEAT_SECONDS: 60,
}));

import { StreamQuotaExceededError } from "@/lib/stream-quota";
import { POST } from "./route";

const payload = {
  vendorId: "vendor-1",
  liveId: "live-1",
  sourcePageSlug: "partner-page",
  eventId: "00000000-0000-4000-8000-000000000001",
  watchSeconds: 60,
};

const prepared = { kind: "record" as const };

function request(body: unknown = payload, headers: Record<string, string> = {}) {
  return new Request("https://app.example.test/api/stream-usage", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://app.example.test",
      "x-celebratedeal-client": "web",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.getDb.mockReturnValue({});
  mocks.liveViewerTokenFromRequest.mockReturnValue("A".repeat(43));
  mocks.hasActiveLiveViewerSession.mockResolvedValue(true);
  mocks.prepareStreamUsageHeartbeat.mockResolvedValue(prepared);
  mocks.recordPreparedStreamUsage.mockResolvedValue({ duplicate: false, entryId: "usage-1", source: "TEAM_FUNNEL_PAGE" });
});

describe("POST /api/stream-usage", () => {
  it("records a server-validated heartbeat and returns only bounded status", async () => {
    const response = await POST(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, duplicate: false });
    expect(mocks.hasActiveLiveViewerSession).toHaveBeenCalledWith({}, {
      vendorId: payload.vendorId,
      liveId: payload.liveId,
      token: "A".repeat(43),
    });
    expect(mocks.prepareStreamUsageHeartbeat).toHaveBeenCalledWith(payload);
    expect(mocks.recordPreparedStreamUsage).toHaveBeenCalledWith(prepared);
  });

  it("starts the heartbeat's reads with the admission check, writing only once admitted (A13-07)", async () => {
    let admit: (value: boolean) => void = () => undefined;
    mocks.hasActiveLiveViewerSession.mockReturnValueOnce(new Promise<boolean>((resolve) => { admit = resolve; }));

    const pending = POST(request());
    await vi.waitFor(() => expect(mocks.prepareStreamUsageHeartbeat).toHaveBeenCalledOnce());
    expect(mocks.recordPreparedStreamUsage).not.toHaveBeenCalled();
    admit(true);

    expect((await pending).status).toBe(200);
    expect(mocks.recordPreparedStreamUsage).toHaveBeenCalledOnce();
  });

  it("answers 403, not the heartbeat's own error, for a viewer without an active session", async () => {
    mocks.hasActiveLiveViewerSession.mockResolvedValue(false);
    mocks.prepareStreamUsageHeartbeat.mockRejectedValueOnce(new mocks.StreamUsageValidationError("live_not_found"));

    const response = await POST(request());

    expect(response.status).toBe(403);
    expect(mocks.recordPreparedStreamUsage).not.toHaveBeenCalled();
  });

  it("answers a refused viewer at once, without waiting for the heartbeat's own reads (review MINOR-1)", async () => {
    mocks.hasActiveLiveViewerSession.mockResolvedValue(false);
    let finishReads: (value: unknown) => void = () => undefined;
    mocks.prepareStreamUsageHeartbeat.mockReturnValueOnce(new Promise((resolve) => { finishReads = resolve; }));

    // The reads never finish before the answer: a 403 that waited for them would time out here.
    const response = await POST(request());

    expect(response.status).toBe(403);
    expect(mocks.recordPreparedStreamUsage).not.toHaveBeenCalled();
    finishReads(prepared);
  });

  it("leaves no unhandled rejection when the reads fail after the session check already failed", async () => {
    mocks.hasActiveLiveViewerSession.mockRejectedValueOnce(new Error("database detail"));
    let failReads: (reason: unknown) => void = () => undefined;
    mocks.prepareStreamUsageHeartbeat.mockReturnValueOnce(new Promise((_resolve, reject) => { failReads = reject; }));

    const response = await POST(request());
    expect(response.status).toBe(500);
    // Rejected after the route already answered; Vitest fails the run on an unhandled rejection.
    failReads(new mocks.StreamUsageValidationError("live_not_found"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.recordPreparedStreamUsage).not.toHaveBeenCalled();
  });

  it("maps an admitted viewer's preparation error like a ledger error", async () => {
    mocks.prepareStreamUsageHeartbeat.mockRejectedValueOnce(new mocks.StreamUsageValidationError("live_not_found"));

    const response = await POST(request());

    expect(response.status).toBe(404);
    expect(mocks.recordPreparedStreamUsage).not.toHaveBeenCalled();
  });

  it("returns a safe 500 when the admission check itself fails, without writing", async () => {
    mocks.hasActiveLiveViewerSession.mockRejectedValueOnce(new Error("database detail"));

    const response = await POST(request());

    expect(response.status).toBe(500);
    expect(mocks.recordPreparedStreamUsage).not.toHaveBeenCalled();
  });

  it("rejects a missing admission cookie before the usage ledger", async () => {
    mocks.liveViewerTokenFromRequest.mockReturnValue(null);

    const response = await POST(request());

    expect(response.status).toBe(403);
    expect(mocks.hasActiveLiveViewerSession).not.toHaveBeenCalled();
    expect(mocks.prepareStreamUsageHeartbeat).not.toHaveBeenCalled();
    expect(mocks.recordPreparedStreamUsage).not.toHaveBeenCalled();
  });

  it.each(["foreign vendor/live session", "expired session"])("rejects %s before the usage ledger", async () => {
    mocks.hasActiveLiveViewerSession.mockResolvedValue(false);

    const response = await POST(request());

    expect(response.status).toBe(403);
    expect(mocks.recordPreparedStreamUsage).not.toHaveBeenCalled();
  });

  it("rejects missing client proof and malformed usage before the ledger", async () => {
    const missingProof = await POST(request(payload, { "x-celebratedeal-client": "mobile" }));
    expect(missingProof.status).toBe(403);

    const malformed = await POST(request({ ...payload, watchSeconds: 61 }));
    expect(malformed.status).toBe(400);
    expect(mocks.prepareStreamUsageHeartbeat).not.toHaveBeenCalled();
    expect(mocks.recordPreparedStreamUsage).not.toHaveBeenCalled();
  });

  it.each([
    ["live_not_found", 404],
    ["source_page_not_found", 404],
    ["event_conflict", 409],
    ["invalid_duration", 400],
    ["invalid_event", 400],
    ["stream_minutes_exhausted", 429],
    ["usage_busy", 503],
  ] as const)("maps %s without exposing internal details", async (code, status) => {
    mocks.recordPreparedStreamUsage.mockRejectedValueOnce(new mocks.StreamUsageValidationError(code));

    const response = await POST(request());

    expect(response.status).toBe(status);
    const body = await response.json();
    expect(body.error).not.toContain(code);
    expect(body).toEqual(expect.objectContaining({ error: expect.any(String) }));
  });

  it("returns a safe 500 for an unexpected ledger failure", async () => {
    mocks.recordPreparedStreamUsage.mockRejectedValueOnce(new Error("database detail"));

    const response = await POST(request());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Unable to record usage" });
  });

  it("answers a busy connection pool (P2028) as a retryable 503, not a 500 (A13-09)", async () => {
    mocks.recordPreparedStreamUsage.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("synthetic", { code: "P2028", clientVersion: "synthetic" }));

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("1");
    await expect(response.json()).resolves.toEqual({ error: "Usage temporarily unavailable", retryable: true });
  });

  it("maps a real vendor quota exhaustion to the stable 429 code instead of a 500", async () => {
    mocks.recordPreparedStreamUsage.mockRejectedValueOnce(new StreamQuotaExceededError());

    const response = await POST(request());

    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      error: "Stream quota exhausted",
      code: "stream_minutes_exhausted",
    });
  });

  it("keeps a busy ledger retryable: 503 without the exhausted code", async () => {
    mocks.recordPreparedStreamUsage.mockRejectedValueOnce(new mocks.StreamUsageValidationError("usage_busy"));

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("1");
    const body = await response.json();
    expect(body).not.toHaveProperty("code");
  });

  it("returns the stable public code needed to stop exhausted browser playback", async () => {
    mocks.recordPreparedStreamUsage.mockRejectedValueOnce(new mocks.StreamUsageValidationError("stream_minutes_exhausted"));

    const response = await POST(request());

    expect(response.status).toBe(429);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual({
      error: "Stream quota exhausted",
      code: "stream_minutes_exhausted",
    });
  });
});
