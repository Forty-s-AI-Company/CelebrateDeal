import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  captureOperationalError: vi.fn(),
}));

vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.captureOperationalError }));

import {
  checkRateLimit,
  FAIL_CLOSED_RATE_LIMIT_SCOPES,
  getRateLimitProviderStatus,
  inMemoryRateLimitBucketCountForTests,
  MEMORY_BUCKET_CAPACITY,
  RATE_LIMIT_ALERT_INTERVAL_MS,
  rateLimitScope,
  resetInMemoryRateLimitForTests,
  UPSTASH_FAILURE_COOLDOWN_MS,
  UPSTASH_REQUEST_TIMEOUT_MS,
} from "@/lib/rate-limit";

const upstashRestUrlEnvKey = ["UPSTASH", "REDIS", "REST", "URL"].join("_");
const upstashRestCredentialEnvKey = ["UPSTASH", "REDIS", "REST", "TO" + "KEN"].join("_");
const upstashCredential = ["unit", "credential"].join("-");
const syntheticIp = "203.0.113.10";
const syntheticEmail = "buyer.synthetic@example.test";

function request(ip = syntheticIp) {
  return new Request("https://app.example.test/api/test", {
    headers: { "x-forwarded-for": ip },
  });
}

function configureUpstash() {
  vi.stubEnv("RATE_LIMIT_PROVIDER", "upstash_redis");
  vi.stubEnv(upstashRestUrlEnvKey, "https://upstash.example.test");
  vi.stubEnv(upstashRestCredentialEnvKey, upstashCredential);
}

function upstashResult(count: number, ttlMs = 60_000) {
  return new Response(JSON.stringify({ result: [count, ttlMs] }), { status: 200 });
}

function failingFetch() {
  return vi.fn(async (): Promise<Response> => {
    throw new Error("network unavailable");
  });
}

beforeEach(() => {
  mocks.captureOperationalError.mockReset();
});

afterEach(() => {
  resetInMemoryRateLimitForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("rate limit providers", () => {
  it("throttles with the in-memory provider", async () => {
    vi.stubEnv("RATE_LIMIT_PROVIDER", "memory");

    expect(await checkRateLimit(request(), "unit", 1, 60_000)).toBeNull();
    const limited = await checkRateLimit(request(), "unit", 1, 60_000);

    expect(limited?.status).toBe(429);
    expect(limited?.headers.get("Retry-After")).toBe("60");
    expect(mocks.captureOperationalError).not.toHaveBeenCalled();
  });

  it("uses Upstash Redis REST script with a short timeout when configured", async () => {
    configureUpstash();
    const timeoutSignal = new AbortController().signal;
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeoutSignal);
    const fetchMock = vi.fn(async () => upstashResult(2, 45_000));
    vi.stubGlobal("fetch", fetchMock);

    const limited = await checkRateLimit(request(), "checkout", 1, 60_000);

    expect(limited?.status).toBe(429);
    expect(limited?.headers.get("Retry-After")).toBe("45");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init?.method).toBe("POST");
    expect(init?.signal).toBe(timeoutSignal);
    expect(JSON.parse(String(init?.body))[0]).toBe("EVAL");
    expect(UPSTASH_REQUEST_TIMEOUT_MS).toBeLessThanOrEqual(1_000);
    expect(timeoutSpy).toHaveBeenCalledWith(UPSTASH_REQUEST_TIMEOUT_MS);
    expect(mocks.captureOperationalError).not.toHaveBeenCalled();
  });

  it.each([
    ["REST URL", upstashRestUrlEnvKey],
    ["REST credential", upstashRestCredentialEnvKey],
  ])("fails closed and alerts without the Upstash %s (a configuration error, not an outage)", async (_label, missingKey) => {
    configureUpstash();
    vi.stubEnv(missingKey, "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const unavailable = await checkRateLimit(request(), "checkout", 1, 60_000);

    expect(unavailable?.status).toBe(503);
    expect(unavailable?.headers.get("Retry-After")).toBe("30");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.captureOperationalError).toHaveBeenCalledExactlyOnceWith(
      expect.any(Error),
      expect.objectContaining({ source: "rate_limit", provider: "upstash_redis", status: "misconfigured", operation: "checkout" }),
      expect.objectContaining({ fingerprint: ["rate-limit-provider-unavailable"] }),
    );
  });

  it("falls back to the per-instance memory limiter when the Upstash request fails, and still blocks past the limit", async () => {
    configureUpstash();
    const fetchMock = failingFetch();
    vi.stubGlobal("fetch", fetchMock);

    expect(await checkRateLimit(request(), "checkout", 2, 60_000)).toBeNull();
    expect(await checkRateLimit(request(), "checkout", 2, 60_000)).toBeNull();
    const limited = await checkRateLimit(request(), "checkout", 2, 60_000);

    expect(limited?.status).toBe(429);
    expect(limited?.headers.get("Retry-After")).toBe("60");
    // Another source keeps its own fallback bucket.
    expect(await checkRateLimit(request("203.0.113.11"), "checkout", 2, 60_000)).toBeNull();
  });

  it.each([
    ["an HTTP failure", () => new Response(JSON.stringify({ result: [1, 60_000] }), { status: 500 })],
    ["an error payload", () => new Response(JSON.stringify({ error: "rate limiter failed" }), { status: 200 })],
    ["malformed JSON", () => new Response("{", { status: 200 })],
    ["a malformed result type", () => new Response(JSON.stringify({ result: "invalid" }), { status: 200 })],
    ["a malformed result tuple", () => new Response(JSON.stringify({ result: [1] }), { status: 200 })],
    ["non-numeric result values", () => new Response(JSON.stringify({ result: ["invalid", 60_000] }), { status: 200 })],
  ])("falls back to memory when Upstash returns %s", async (_label, responseFactory) => {
    configureUpstash();
    const fetchMock = vi.fn(async () => responseFactory());
    vi.stubGlobal("fetch", fetchMock);

    expect(await checkRateLimit(request(), "checkout", 1, 60_000)).toBeNull();
    expect((await checkRateLimit(request(), "checkout", 1, 60_000))?.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: "memory_fallback", operation: "checkout" }),
      expect.anything(),
    );
  });

  it("falls back to memory when Upstash does not answer within the timeout", async () => {
    configureUpstash();
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    }));
    vi.stubGlobal("fetch", fetchMock);

    const startedAt = performance.now();
    expect(await checkRateLimit(request(), "registration-source", 1, 60_000)).toBeNull();
    const elapsed = performance.now() - startedAt;

    expect(elapsed).toBeGreaterThanOrEqual(UPSTASH_REQUEST_TIMEOUT_MS - 50);
    expect(elapsed).toBeLessThan(UPSTASH_REQUEST_TIMEOUT_MS + 1_000);
    // During the cooldown the next request does not wait for Upstash again.
    const limited = await checkRateLimit(request(), "registration-source", 1, 60_000);
    expect(limited?.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.captureOperationalError).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ status: "memory_fallback", operation: "registration-source" }),
      expect.anything(),
    );
  });

  it("skips Upstash during the cooldown and returns to it once it answers again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"));
    configureUpstash();
    let healthy = false;
    const fetchMock = vi.fn(async () => {
      if (!healthy) throw new Error("network unavailable");
      return upstashResult(7, 30_000);
    });
    vi.stubGlobal("fetch", fetchMock);

    expect(await checkRateLimit(request(), "live-chat-write", 5, 60_000)).toBeNull();
    vi.advanceTimersByTime(UPSTASH_FAILURE_COOLDOWN_MS - 1);
    expect(await checkRateLimit(request(), "live-chat-write", 5, 60_000)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    healthy = true;
    vi.advanceTimersByTime(1);
    // Upstash answers again: its count (7 > 5) decides, not the memory bucket (3).
    const limited = await checkRateLimit(request(), "live-chat-write", 5, 60_000);
    expect(limited?.status).toBe(429);
    expect(limited?.headers.get("Retry-After")).toBe("30");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockImplementation(async () => upstashResult(1));
    expect(await checkRateLimit(request(), "live-chat-write", 5, 60_000)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("alerts at most once per interval per instance and reports how many alerts it held back, without personal data", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"));
    configureUpstash();
    vi.stubGlobal("fetch", failingFetch());

    for (let index = 0; index < 5; index += 1) {
      await checkRateLimit(request(), `login-source-email:${syntheticEmail}`, 100, 60_000);
    }
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(1);
    expect(mocks.captureOperationalError).toHaveBeenLastCalledWith(
      expect.any(Error),
      { source: "rate_limit", provider: "upstash_redis", status: "memory_fallback", operation: "login-source-email", suppressedEvents: 0 },
      { fingerprint: ["rate-limit-provider-unavailable"], level: "error" },
    );

    vi.advanceTimersByTime(RATE_LIMIT_ALERT_INTERVAL_MS - 1);
    await checkRateLimit(request(), "login-source", 100, 60_000);
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    await checkRateLimit(request(), "login-source", 100, 60_000);
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(2);
    expect(mocks.captureOperationalError).toHaveBeenLastCalledWith(
      expect.any(Error),
      expect.objectContaining({ status: "memory_fallback", operation: "login-source", suppressedEvents: 5 }),
      expect.anything(),
    );

    const reported = JSON.stringify(mocks.captureOperationalError.mock.calls.map((call) => call.slice(1)));
    expect(reported).not.toContain(syntheticEmail);
    expect(reported).not.toContain(syntheticIp);
    expect(reported).not.toContain(upstashCredential);
  });

  it.each([...FAIL_CLOSED_RATE_LIMIT_SCOPES])("keeps the high-risk scope %s fail-closed while Upstash is unavailable", async (scope) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"));
    configureUpstash();
    const fetchMock = failingFetch();
    vi.stubGlobal("fetch", fetchMock);
    const key = `${scope}:user-synthetic`;

    const unavailable = await checkRateLimit(request(), key, 5, 60_000);
    expect(unavailable?.status).toBe(503);
    expect(unavailable?.headers.get("Retry-After")).toBe("30");
    // Still refused during the cooldown, without another Upstash call.
    expect((await checkRateLimit(request(), key, 5, 60_000))?.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.captureOperationalError).toHaveBeenCalledExactlyOnceWith(
      expect.any(Error),
      expect.objectContaining({ status: "fail_closed", operation: scope }),
      expect.anything(),
    );
    expect(inMemoryRateLimitBucketCountForTests()).toBe(0);

    // A low-risk scope on the same instance keeps working on the fallback.
    expect(await checkRateLimit(request(), "checkout", 5, 60_000)).toBeNull();

    // Back on Upstash after the cooldown.
    vi.advanceTimersByTime(UPSTASH_FAILURE_COOLDOWN_MS);
    fetchMock.mockImplementation(async () => upstashResult(1));
    expect(await checkRateLimit(request(), key, 5, 60_000)).toBeNull();
  });

  it("names only fail-closed scopes that a caller actually uses", () => {
    const sourceRoot = path.join(process.cwd(), "src");
    const sources = readdirSync(sourceRoot, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.(ts|tsx)$/.test(file) && !/\.test\.tsx?$/.test(file) && !file.endsWith(path.join("lib", "rate-limit.ts")))
      .map((file) => readFileSync(path.join(sourceRoot, file), "utf8"))
      .filter((source) => source.includes("checkRateLimit("));
    for (const scope of FAIL_CLOSED_RATE_LIMIT_SCOPES) {
      const used = sources.some((source) => source.includes(`"${scope}"`) || source.includes(`\`${scope}:`));
      expect(used, scope).toBe(true);
    }
  });

  it("derives the alert scope from the key prefix only", () => {
    expect(rateLimitScope(`login-source-email:${syntheticEmail}`)).toBe("login-source-email");
    expect(rateLimitScope("checkout")).toBe("checkout");
  });

  it("keeps the in-memory buckets under the capacity when every window is live", async () => {
    vi.stubEnv("RATE_LIMIT_PROVIDER", "memory");

    for (let index = 0; index < MEMORY_BUCKET_CAPACITY + 50; index += 1) {
      await checkRateLimit(request(), "unit", 1, 60_000, { clientIp: `client-${index}` });
    }
    expect(inMemoryRateLimitBucketCountForTests()).toBeLessThanOrEqual(MEMORY_BUCKET_CAPACITY);
    // The newest window survived the eviction and still counts.
    const last = `client-${MEMORY_BUCKET_CAPACITY + 49}`;
    expect((await checkRateLimit(request(), "unit", 1, 60_000, { clientIp: last }))?.status).toBe(429);
  });

  it("sweeps expired windows before evicting live ones when the memory limiter is full", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"));
    vi.stubEnv("RATE_LIMIT_PROVIDER", "memory");

    for (let index = 0; index < MEMORY_BUCKET_CAPACITY - 1; index += 1) {
      await checkRateLimit(request(), "unit", 1, 1_000, { clientIp: `short-${index}` });
    }
    await checkRateLimit(request(), "unit", 1, 60_000, { clientIp: "long-lived" });
    expect(inMemoryRateLimitBucketCountForTests()).toBe(MEMORY_BUCKET_CAPACITY);

    vi.advanceTimersByTime(1_000);
    expect(await checkRateLimit(request(), "unit", 1, 60_000, { clientIp: "client-new" })).toBeNull();
    expect(inMemoryRateLimitBucketCountForTests()).toBe(2);
    // The live window was not evicted: it still blocks.
    expect((await checkRateLimit(request(), "unit", 1, 60_000, { clientIp: "long-lived" }))?.status).toBe(429);
  });

  it("counts a very long key in a bounded bucket", async () => {
    vi.stubEnv("RATE_LIMIT_PROVIDER", "memory");
    const longKey = `login-source-email:${"a".repeat(5_000)}@example.test`;

    expect(await checkRateLimit(request(), longKey, 1, 60_000)).toBeNull();
    expect((await checkRateLimit(request(), longKey, 1, 60_000))?.status).toBe(429);
    expect(inMemoryRateLimitBucketCountForTests()).toBe(1);
  });

  it("allows an Upstash result within the limit", async () => {
    configureUpstash();
    const fetchMock = vi.fn(async () => upstashResult(1));
    vi.stubGlobal("fetch", fetchMock);

    expect(await checkRateLimit(request(), "checkout", 1, 60_000)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("delegates Cloudflare WAF enforcement without an app fetch", async () => {
    vi.stubEnv("RATE_LIMIT_PROVIDER", "cloudflare_waf");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    expect(await checkRateLimit(request(), "checkout", 1, 60_000)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports provider status for memory, Upstash, and Cloudflare WAF", () => {
    vi.stubEnv("RATE_LIMIT_PROVIDER", "memory");
    expect(getRateLimitProviderStatus()).toEqual({
      provider: "memory",
      durable: false,
      externalRequired: false,
      configured: true,
    });

    configureUpstash();
    expect(getRateLimitProviderStatus()).toEqual({
      provider: "upstash_redis",
      durable: true,
      externalRequired: true,
      configured: true,
    });

    vi.stubEnv(upstashRestUrlEnvKey, "");
    expect(getRateLimitProviderStatus()).toEqual({
      provider: "upstash_redis",
      durable: true,
      externalRequired: true,
      configured: false,
    });

    vi.stubEnv(upstashRestUrlEnvKey, "https://upstash.example.test");
    vi.stubEnv(upstashRestCredentialEnvKey, "");
    expect(getRateLimitProviderStatus()).toEqual({
      provider: "upstash_redis",
      durable: true,
      externalRequired: true,
      configured: false,
    });

    vi.stubEnv("RATE_LIMIT_PROVIDER", "cloudflare_waf");
    expect(getRateLimitProviderStatus()).toEqual({
      provider: "cloudflare_waf",
      durable: true,
      externalRequired: true,
      configured: true,
    });
  });
});
