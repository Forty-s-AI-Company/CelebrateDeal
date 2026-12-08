import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runVideoDeletionRetry: vi.fn(),
  captureOperationalError: vi.fn(),
}));

vi.mock("@/lib/video-deletion-retry", () => ({ runVideoDeletionRetry: mocks.runVideoDeletionRetry }));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.captureOperationalError }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ synthetic: true }) }));

import { GET, maxDuration, POST } from "./route";

const jobSecret = "test-fixture-job-secret-0123456789";
const cronSecret = "test-fixture-cron-secret-0123456789";
const url = "https://app.example.test/api/jobs/video-deletion-retry";

const summary = { scanned: 2, attempted: 2, deleted: 1, failed: 1, exhausted: 0, skipped: 0, errors: 0, remaining: false };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("JOB_SECRET", jobSecret);
  vi.stubEnv("CRON_SECRET", cronSecret);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("/api/jobs/video-deletion-retry", () => {
  it("keeps a bounded maxDuration under the scheduler's 120 s wait", () => {
    expect(maxDuration).toBe(60);
  });

  it.each([
    ["POST without a secret", () => POST(new Request(url, { method: "POST" }))],
    ["POST with CRON_SECRET", () => POST(new Request(url, { method: "POST", headers: { authorization: `Bearer ${cronSecret}` } }))],
    ["GET with JOB_SECRET", () => GET(new Request(url, { headers: { authorization: `Bearer ${jobSecret}` } }))],
  ])("rejects %s without retrying anything", async (_label, call) => {
    const response = await call();
    expect(response.status).toBe(401);
    expect(mocks.runVideoDeletionRetry).not.toHaveBeenCalled();
  });

  it.each([
    ["POST with JOB_SECRET", () => POST(new Request(url, { method: "POST", headers: { authorization: `Bearer ${jobSecret}` } }))],
    ["GET with CRON_SECRET", () => GET(new Request(url, { headers: { authorization: `Bearer ${cronSecret}` } }))],
  ])("returns only the run counters for %s", async (_label, call) => {
    mocks.runVideoDeletionRetry.mockResolvedValue(summary);
    const response = await call();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ ok: true, ...summary });
  });

  it("fails closed with a generic 503 when the run throws, even if monitoring also fails", async () => {
    mocks.runVideoDeletionRetry.mockRejectedValue(new Error("database password=secret"));
    mocks.captureOperationalError.mockImplementation(() => { throw new Error("monitoring down"); });
    const response = await POST(new Request(url, { method: "POST", headers: { authorization: `Bearer ${jobSecret}` } }));
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(text).toBe(JSON.stringify({ ok: false, error: "video_deletion_retry_failed" }));
  });
});
