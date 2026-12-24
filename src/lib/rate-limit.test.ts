import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  captureOperationalError: vi.fn(),
}));

vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.captureOperationalError }));

import { loginSourceEmailRateLimitKey } from "@/lib/auth-rate-limits";
import { DISCOUNT_CODE_IP_RATE_LIMIT } from "@/lib/discount-code-lookup-throttle";
import {
  checkRateLimit,
  checkRateLimits,
  FAIL_CLOSED_RATE_LIMIT_SCOPES,
  FALLBACK_RATE_LIMIT_SCOPES,
  getRateLimitMemoryFallbackStatus,
  getRateLimitProviderStatus,
  inMemoryRateLimitBucketCountForTests,
  isFailClosedRateLimitScope,
  MEMORY_BUCKETS_PER_SCOPE,
  RATE_LIMIT_ALERT_INTERVAL_MS,
  type RateLimitChecks,
  rateLimitKeyEnvironment,
  rateLimitScope,
  resetInMemoryRateLimitForTests,
  UPSTASH_FAILURE_COOLDOWN_MS,
  UPSTASH_FAILURES_BEFORE_COOLDOWN,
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

/** Rejects like AbortSignal.timeout does, without waiting for it. */
function timingOutFetch() {
  return vi.fn(async (): Promise<Response> => {
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  });
}

function useFakeClock() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"));
}

/** Puts this instance into the Upstash cooldown with one timed-out call. */
async function enterCooldown() {
  vi.stubGlobal("fetch", timingOutFetch());
  await checkRateLimit(request("198.51.100.250"), "analytics", 1_000, 60_000);
  vi.unstubAllGlobals();
}

beforeEach(() => {
  mocks.captureOperationalError.mockReset();
  // The key's environment segment must not depend on the machine running the tests.
  vi.stubEnv("VERCEL_ENV", undefined);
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

  it("sends a long key to Upstash as a fixed-length hash under its scope", async () => {
    configureUpstash();
    const fetchMock = vi.fn(async () => upstashResult(1));
    vi.stubGlobal("fetch", fetchMock);

    await checkRateLimit(request(), `login-source-email:${"a".repeat(5_000)}`, 5, 60_000);

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const sentKey = JSON.parse(String(init?.body))[3] as string;
    expect(sentKey).toMatch(/^celebratedeal:development:rl:login-source-email:sha256:[0-9a-f]{64}$/);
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
    vi.stubGlobal("fetch", failingFetch());

    expect(await checkRateLimit(request(), "checkout", 2, 60_000)).toBeNull();
    expect(await checkRateLimit(request(), "checkout", 2, 60_000)).toBeNull();
    const limited = await checkRateLimit(request(), "checkout", 2, 60_000);

    expect(limited?.status).toBe(429);
    expect(limited?.headers.get("Retry-After")).toBe("60");
    // Another source keeps its own fallback bucket.
    expect(await checkRateLimit(request("203.0.113.11"), "checkout", 2, 60_000)).toBeNull();
  });

  it("sends a single failed request to the fallback without a cooldown, and cools down after consecutive failures (MINOR-2)", async () => {
    useFakeClock();
    configureUpstash();
    const fetchMock = failingFetch();
    vi.stubGlobal("fetch", fetchMock);

    for (let attempt = 1; attempt < UPSTASH_FAILURES_BEFORE_COOLDOWN; attempt += 1) {
      expect(await checkRateLimit(request(), "checkout", 100, 60_000)).toBeNull();
    }
    // One success in between resets the count of consecutive failures.
    fetchMock.mockImplementationOnce(async () => upstashResult(1));
    expect(await checkRateLimit(request(), "checkout", 100, 60_000)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(UPSTASH_FAILURES_BEFORE_COOLDOWN);

    for (let attempt = 1; attempt <= UPSTASH_FAILURES_BEFORE_COOLDOWN; attempt += 1) {
      await checkRateLimit(request(), "checkout", 100, 60_000);
    }
    const callsBeforeCooldown = fetchMock.mock.calls.length;
    await checkRateLimit(request(), "checkout", 100, 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeCooldown);
  });

  it("does not let a request-specific refusal put the instance into a cooldown", async () => {
    configureUpstash();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: "ERR max requests limit exceeded" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    for (let attempt = 0; attempt < UPSTASH_FAILURES_BEFORE_COOLDOWN + 2; attempt += 1) {
      expect(await checkRateLimit(request(), "checkout", 100, 60_000)).toBeNull();
    }

    expect(fetchMock).toHaveBeenCalledTimes(UPSTASH_FAILURES_BEFORE_COOLDOWN + 2);
    expect(mocks.captureOperationalError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: expect.stringMatching(/^provider_rejected:/) }),
      expect.objectContaining({ status: "memory_fallback", operation: "checkout" }),
      expect.anything(),
    );
    expect(JSON.stringify(mocks.captureOperationalError.mock.calls)).not.toContain("max requests");
  });

  it.each([
    ["an HTTP failure", () => new Response(JSON.stringify({ result: [1, 60_000] }), { status: 500 })],
    ["an error payload with an HTTP error", () => new Response(JSON.stringify({ error: "rate limiter failed" }), { status: 500 })],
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
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: "memory_fallback", operation: "checkout" }),
      expect.anything(),
    );
  });

  it("falls back to memory and cools down at once when Upstash does not answer within the timeout", async () => {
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
    useFakeClock();
    configureUpstash();
    let healthy = false;
    const fetchMock = vi.fn(async () => {
      if (!healthy) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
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

  it("reports whether this instance is on the memory fallback, since when, and clears it when Upstash answers (A8-02 NIT-4)", async () => {
    useFakeClock();
    configureUpstash();
    expect(getRateLimitMemoryFallbackStatus()).toEqual({ active: false, since: null });

    let healthy = false;
    vi.stubGlobal("fetch", vi.fn(async () => {
      if (!healthy) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      return upstashResult(1, 30_000);
    }));

    await checkRateLimit(request(), "live-chat-write", 5, 60_000);
    const since = new Date("2026-12-08T00:00:00.000Z").toISOString();
    expect(getRateLimitMemoryFallbackStatus()).toEqual({ active: true, since });

    // Later fallback requests keep the original start time.
    vi.advanceTimersByTime(UPSTASH_FAILURE_COOLDOWN_MS - 1);
    await checkRateLimit(request(), "live-chat-write", 5, 60_000);
    expect(getRateLimitMemoryFallbackStatus()).toEqual({ active: true, since });

    healthy = true;
    vi.advanceTimersByTime(1);
    await checkRateLimit(request(), "live-chat-write", 5, 60_000);
    expect(getRateLimitMemoryFallbackStatus()).toEqual({ active: false, since: null });
    // Status only: nothing from the provider configuration or error text.
    expect(Object.keys(getRateLimitMemoryFallbackStatus()).sort()).toEqual(["active", "since"]);
  });

  it("lets exactly one request probe Upstash when the cooldown ends; the others stay on the fallback (MINOR-1)", async () => {
    useFakeClock();
    configureUpstash();
    await enterCooldown();
    vi.advanceTimersByTime(UPSTASH_FAILURE_COOLDOWN_MS);

    let answerProbe: (response: Response) => void = () => undefined;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { answerProbe = resolve; }));
    vi.stubGlobal("fetch", fetchMock);

    const probe = checkRateLimit(request(), "live-updates-read", 100, 60_000);
    const others = await Promise.all(Array.from({ length: 20 }, (_, index) => (
      checkRateLimit(request(`198.51.100.${index + 1}`), "live-updates-read", 100, 60_000)
    )));
    expect(others.every((response) => response === null)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    answerProbe(upstashResult(1));
    expect(await probe).toBeNull();

    fetchMock.mockImplementation(async () => upstashResult(1));
    await checkRateLimit(request(), "live-updates-read", 100, 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not end a cooldown when a request that started before it succeeds late (MINOR-1)", async () => {
    useFakeClock();
    configureUpstash();
    let answerSlow: (response: Response) => void = () => undefined;
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { answerSlow = resolve; }))
      .mockImplementationOnce(async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      });
    vi.stubGlobal("fetch", fetchMock);

    const slow = checkRateLimit(request(), "checkout", 100, 60_000);
    await checkRateLimit(request(), "checkout", 100, 60_000);
    answerSlow(upstashResult(1));
    expect(await slow).toBeNull();

    await checkRateLimit(request(), "checkout", 100, 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("alerts at most once per status and interval per instance, reports how many it held back, and carries no personal data", async () => {
    useFakeClock();
    configureUpstash();
    vi.stubGlobal("fetch", timingOutFetch());

    for (let index = 0; index < 5; index += 1) {
      await checkRateLimit(request(), `login-source-email:${syntheticEmail}`, 100, 60_000);
    }
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(1);
    expect(mocks.captureOperationalError).toHaveBeenLastCalledWith(
      expect.any(Error),
      { source: "rate_limit", provider: "upstash_redis", status: "memory_fallback", operation: "login-source-email", suppressedEvents: 0 },
      { fingerprint: ["rate-limit-provider-unavailable"], level: "error" },
    );

    // Another status has its own interval.
    await checkRateLimit(request(), "password-reset-request", 5, 60_000);
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(2);
    expect(mocks.captureOperationalError).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ status: "fail_closed", operation: "password-reset-request" }),
      expect.anything(),
    );

    vi.advanceTimersByTime(RATE_LIMIT_ALERT_INTERVAL_MS - 1);
    await checkRateLimit(request(), "login-source", 100, 60_000);
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(1);
    await checkRateLimit(request(), "login-source", 100, 60_000);
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(3);
    expect(mocks.captureOperationalError).toHaveBeenLastCalledWith(
      expect.any(Error),
      expect.objectContaining({ status: "memory_fallback", operation: "login-source", suppressedEvents: 5 }),
      expect.anything(),
    );

    // The error argument is only classified into a fixed category by
    // captureOperationalError (monitoring.test.ts covers that); the context
    // and options are what this module controls.
    const reported = JSON.stringify(mocks.captureOperationalError.mock.calls.map((call) => call.slice(1)));
    expect(reported).not.toContain(syntheticEmail);
    expect(reported).not.toContain(syntheticIp);
    expect(reported).not.toContain(upstashCredential);
  });

  it("reports and fails closed a key whose prefix is not a plain scope (NIT-1)", async () => {
    useFakeClock();
    configureUpstash();
    vi.stubGlobal("fetch", timingOutFetch());

    const unavailable = await checkRateLimit(request(), syntheticEmail, 5, 60_000);

    expect(unavailable?.status).toBe(503);
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: "fail_closed", operation: "unknown" }),
      expect.anything(),
    );
    expect(JSON.stringify(mocks.captureOperationalError.mock.calls.map((call) => call.slice(1)))).not.toContain(syntheticEmail);
  });

  it.each([...FAIL_CLOSED_RATE_LIMIT_SCOPES])("keeps the high-risk scope %s fail-closed while Upstash is unavailable", async (scope) => {
    useFakeClock();
    configureUpstash();
    const fetchMock = failingFetch();
    vi.stubGlobal("fetch", fetchMock);
    const key = `${scope}:user-synthetic`;

    // A single failure already refuses this request.
    const unavailable = await checkRateLimit(request(), key, 5, 60_000);
    expect(unavailable?.status).toBe(503);
    expect(unavailable?.headers.get("Retry-After")).toBe("30");
    expect(mocks.captureOperationalError).toHaveBeenCalledExactlyOnceWith(
      expect.any(Error),
      expect.objectContaining({ status: "fail_closed", operation: scope }),
      expect.anything(),
    );

    for (let attempt = 1; attempt < UPSTASH_FAILURES_BEFORE_COOLDOWN; attempt += 1) {
      expect((await checkRateLimit(request(), key, 5, 60_000))?.status).toBe(503);
    }
    // Cooling down now: still refused, without another Upstash call.
    expect((await checkRateLimit(request(), key, 5, 60_000))?.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(UPSTASH_FAILURES_BEFORE_COOLDOWN);
    expect(inMemoryRateLimitBucketCountForTests()).toBe(0);

    // A fallback scope on the same instance keeps working.
    expect(await checkRateLimit(request(), "checkout", 5, 60_000)).toBeNull();

    // Back on Upstash after the cooldown.
    vi.advanceTimersByTime(UPSTASH_FAILURE_COOLDOWN_MS);
    fetchMock.mockImplementation(async () => upstashResult(1));
    expect(await checkRateLimit(request(), key, 5, 60_000)).toBeNull();
  });

  it("does not let a flood of new keys in one scope reset counts in another scope or in its own (MAJOR-1)", async () => {
    useFakeClock();
    configureUpstash();
    await enterCooldown();

    // The attacker's own login source is over its limit on the fallback.
    expect(await checkRateLimit(request(), "login-source", 2, 15 * 60_000)).toBeNull();
    expect(await checkRateLimit(request(), "login-source", 2, 15 * 60_000)).toBeNull();
    expect((await checkRateLimit(request(), "login-source", 2, 15 * 60_000))?.status).toBe(429);

    // Then floods one scope with fresh keys (as forged grant ids would).
    const firstGrant = "buyer-support-grant:grant-0";
    expect(await checkRateLimit(request(), firstGrant, 1, 60_000)).toBeNull();
    for (let index = 1; index < MEMORY_BUCKETS_PER_SCOPE + 100; index += 1) {
      await checkRateLimit(request(), `buyer-support-grant:grant-${index}`, 10, 60_000);
    }

    expect(inMemoryRateLimitBucketCountForTests("buyer-support-grant")).toBe(MEMORY_BUCKETS_PER_SCOPE);
    // A new key in the full scope is refused instead of evicting a live count.
    const refused = await checkRateLimit(request(), "buyer-support-grant:grant-new", 10, 60_000);
    expect(refused?.status).toBe(429);
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: "memory_scope_full", operation: "buyer-support-grant" }),
      expect.anything(),
    );
    // Earlier counts survive: the first grant and the login source still block.
    expect((await checkRateLimit(request(), firstGrant, 1, 60_000))?.status).toBe(429);
    expect((await checkRateLimit(request(), "login-source", 2, 15 * 60_000))?.status).toBe(429);
    // Other scopes still take new keys.
    expect(await checkRateLimit(request("198.51.100.77"), "login-source", 2, 15 * 60_000)).toBeNull();
  });

  it("sweeps expired buckets of a full scope before refusing a new key", async () => {
    useFakeClock();
    vi.stubEnv("RATE_LIMIT_PROVIDER", "memory");

    for (let index = 0; index < MEMORY_BUCKETS_PER_SCOPE - 1; index += 1) {
      await checkRateLimit(request(), "unit", 1, 1_000, { clientIp: `short-${index}` });
    }
    await checkRateLimit(request(), "unit", 1, 60_000, { clientIp: "long-lived" });
    expect(inMemoryRateLimitBucketCountForTests("unit")).toBe(MEMORY_BUCKETS_PER_SCOPE);
    expect((await checkRateLimit(request(), "unit", 1, 60_000, { clientIp: "too-early" }))?.status).toBe(429);

    vi.advanceTimersByTime(1_000);
    expect(await checkRateLimit(request(), "unit", 1, 60_000, { clientIp: "client-new" })).toBeNull();
    expect(inMemoryRateLimitBucketCountForTests("unit")).toBe(2);
    // The live window was not dropped: it still blocks.
    expect((await checkRateLimit(request(), "unit", 1, 60_000, { clientIp: "long-lived" }))?.status).toBe(429);
  });

  it("counts a very long key in a bounded bucket", async () => {
    vi.stubEnv("RATE_LIMIT_PROVIDER", "memory");
    const longKey = `login-source-email:${"a".repeat(5_000)}@example.test`;

    expect(await checkRateLimit(request(), longKey, 1, 60_000)).toBeNull();
    expect((await checkRateLimit(request(), longKey, 1, 60_000))?.status).toBe(429);
    expect(inMemoryRateLimitBucketCountForTests()).toBe(1);
  });

  it("derives the alert scope from a fixed key prefix only (NIT-1)", () => {
    expect(rateLimitScope("login-source-email:0123abcd")).toBe("login-source-email");
    expect(rateLimitScope("checkout")).toBe("checkout");
    expect(rateLimitScope(syntheticEmail)).toBe("unknown");
    expect(rateLimitScope(`${syntheticEmail}:x`)).toBe("unknown");
    expect(rateLimitScope("Login-Source:x")).toBe("unknown");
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

/**
 * A14-02: checkRateLimits sends several limits of one request to Upstash in
 * one round trip. It must answer and count exactly like checkRateLimit
 * called for each check in order, stopping at the first refusal.
 */
describe("environment segment of the Upstash keys", () => {
  /** The keys one two-check batch sends to Upstash under this VERCEL_ENV. */
  async function sentKeys(vercelEnv: string | undefined) {
    vi.stubEnv("VERCEL_ENV", vercelEnv);
    configureUpstash();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ result: [1, 60_000, 1, 60_000] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await checkRateLimits(request(), [
      { key: "checkout", limit: 5, windowMs: 60_000, options: { clientIp: syntheticIp } },
      { key: `login-source-email:${"a".repeat(5_000)}`, limit: 5, windowMs: 60_000, options: { clientIp: syntheticIp } },
    ])).toBeNull();
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    return (JSON.parse(String(init.body)) as string[]).slice(3, 5);
  }

  it.each([
    ["production", "production"],
    ["preview", "preview"],
    ["development", "development"],
    [undefined, "development"],
    ["", "development"],
    ["staging", "development"],
    ["Production", "development"],
  ])("maps VERCEL_ENV=%s to %s", (vercelEnv, expected) => {
    vi.stubEnv("VERCEL_ENV", vercelEnv);
    expect(rateLimitKeyEnvironment()).toBe(expected);
  });

  it("gives Production, Preview and everything else different keys for the same identity, short or hashed", async () => {
    const production = await sentKeys("production");
    const preview = await sentKeys("preview");
    const unset = await sentKeys(undefined);

    expect(production[0]).toBe(`celebratedeal:production:rl:checkout:${syntheticIp}`);
    expect(preview[0]).toBe(`celebratedeal:preview:rl:checkout:${syntheticIp}`);
    expect(unset[0]).toBe(`celebratedeal:development:rl:checkout:${syntheticIp}`);
    expect(production[1]).toMatch(/^celebratedeal:production:rl:login-source-email:sha256:[0-9a-f]{64}$/);
    expect(new Set([...production, ...preview, ...unset]).size).toBe(6);
    // Only the environment segment differs.
    expect(preview).toEqual(production.map((key) => key.replace("celebratedeal:production:", "celebratedeal:preview:")));
  });

  it.each(["production", "preview", undefined])("keeps the scope of alerts and memory buckets free of the segment under VERCEL_ENV=%s", async (vercelEnv) => {
    vi.stubEnv("VERCEL_ENV", vercelEnv);
    configureUpstash();
    vi.stubGlobal("fetch", failingFetch());

    expect(await checkRateLimit(request(), "buyer-support-grant:grant-1", 1, 60_000, { clientIp: syntheticIp })).toBeNull();
    expect((await checkRateLimit(request(), "buyer-support-grant:grant-1", 1, 60_000, { clientIp: syntheticIp }))?.status).toBe(429);

    expect(mocks.captureOperationalError.mock.calls[0]![1]).toMatchObject({ status: "memory_fallback", operation: "buyer-support-grant" });
    expect(inMemoryRateLimitBucketCountForTests("buyer-support-grant")).toBe(1);
    expect(inMemoryRateLimitBucketCountForTests()).toBe(1);
  });
});

describe("batched rate limits (checkRateLimits)", () => {
  const renewalChecks: RateLimitChecks = [
    { key: "live-admission-renewal", limit: 12, windowMs: 60_000, options: { clientIp: "viewer-session:0123456789abcdef" } },
    { key: "live-admission-renewal-live:live-1", limit: 480, windowMs: 60_000 },
    { key: "live-admission-renewal-ip", limit: 600, windowMs: 60_000 },
  ];

  function upstashResults(...pairs: Array<[number, number]>) {
    return new Response(JSON.stringify({ result: pairs.flat() }), { status: 200 });
  }

  function sentCommand(fetchMock: ReturnType<typeof vi.fn>, call = 0) {
    const [, init] = fetchMock.mock.calls[call] as unknown as [string, RequestInit];
    return JSON.parse(String(init?.body)) as unknown[];
  }

  /** What the route did before A14-02: one checkRateLimit per check, stopping at the first refusal. */
  async function sequential(req: Request, checks: RateLimitChecks) {
    for (const check of checks) {
      const limited = await checkRateLimit(req, check.key, check.limit, check.windowMs, check.options);
      if (limited) return limited;
    }
    return null;
  }

  const outcome = (response: Response | null) => (response ? [response.status, response.headers.get("Retry-After")] : null);

  it("sends every check in one EVAL with the same Redis keys, limits and windows as one call per check", async () => {
    configureUpstash();
    const timeoutSignal = new AbortController().signal;
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeoutSignal);
    const fetchMock = vi.fn(async () => upstashResults([1, 60_000]));
    vi.stubGlobal("fetch", fetchMock);
    // The pre-A14-02 commands: one EVAL with one key per check.
    for (const check of renewalChecks) await checkRateLimit(request(), check.key, check.limit, check.windowMs, check.options);
    const singles = renewalChecks.map((_check, index) => sentCommand(fetchMock, index));
    for (const single of singles) expect(single).toEqual(["EVAL", expect.any(String), 1, expect.any(String), expect.any(String), "60000"]);

    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => upstashResults([1, 60_000], [1, 60_000], [1, 60_000]));
    expect(await checkRateLimits(request(), renewalChecks)).toBeNull();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init?.signal).toBe(timeoutSignal);
    expect(timeoutSpy).toHaveBeenCalledWith(UPSTASH_REQUEST_TIMEOUT_MS);
    const batch = sentCommand(fetchMock);
    expect(batch).toEqual([
      "EVAL",
      singles[0]![1],
      3,
      // The same keys as one call per check, so both ways share their counts.
      singles[0]![3], singles[1]![3], singles[2]![3],
      "12", "60000", "480", "60000", "600", "60000",
    ]);
    expect(batch[3]).toBe("celebratedeal:development:rl:live-admission-renewal:viewer-session:0123456789abcdef");
    expect(batch[4]).toBe(`celebratedeal:development:rl:live-admission-renewal-live:live-1:${syntheticIp}`);
    expect(batch[5]).toBe(`celebratedeal:development:rl:live-admission-renewal-ip:${syntheticIp}`);
    expect(mocks.captureOperationalError).not.toHaveBeenCalled();
  });

  /**
   * Review M-3: no Lua runtime runs in CI (no dependency or Redis service is
   * added for it). The script was run against redis:7 by the A14-02 reviewer
   * and matched one-call-per-key; here its structure is pinned statement by
   * statement, so moving the `break`, the PEXPIRE or an ARGV index fails.
   */
  describe("the Upstash script", () => {
    async function sentScriptLines() {
      configureUpstash();
      const fetchMock = vi.fn(async () => upstashResults([1, 60_000], [1, 60_000], [1, 60_000]));
      vi.stubGlobal("fetch", fetchMock);
      await checkRateLimits(request(), renewalChecks);
      return String(sentCommand(fetchMock)[1]).split("\n").map((line) => line.trim()).filter(Boolean);
    }

    it("is exactly the reviewed script, statement by statement", async () => {
      expect(await sentScriptLines()).toEqual([
        "local results = {}",
        "for index, key in ipairs(KEYS) do",
        "local current = redis.call(\"INCR\", key)",
        "if current == 1 then",
        "redis.call(\"PEXPIRE\", key, ARGV[index * 2])",
        "end",
        "results[#results + 1] = current",
        "results[#results + 1] = redis.call(\"PTTL\", key)",
        "if index < #KEYS and current > tonumber(ARGV[index * 2 - 1]) then",
        "break",
        "end",
        "end",
        "return results",
      ]);
    });

    it("sets the window only on a key's first count, with that key's own window", async () => {
      const lines = await sentScriptLines();
      const incr = lines.indexOf("local current = redis.call(\"INCR\", key)");
      const pexpire = lines.findIndex((line) => line.includes("PEXPIRE"));
      expect(lines.filter((line) => line.includes("PEXPIRE"))).toHaveLength(1);
      // The only PEXPIRE sits right inside `if current == 1`, after the INCR.
      expect(lines[pexpire - 1]).toBe("if current == 1 then");
      expect(lines[pexpire + 1]).toBe("end");
      expect(pexpire).toBeGreaterThan(incr);
      // ARGV[index * 2] is the key's window: the batch sends (limit, window) pairs.
      expect(lines[pexpire]).toContain("ARGV[index * 2])");
    });

    it("stops after answering the first key over its limit, never comparing the last key", async () => {
      const lines = await sentScriptLines();
      const stop = lines.findIndex((line) => line.startsWith("if index < #KEYS"));
      const pushCount = lines.indexOf("results[#results + 1] = current");
      const pushTtl = lines.indexOf("results[#results + 1] = redis.call(\"PTTL\", key)");
      // The refusing key's count and TTL are answered before the loop stops.
      expect(pushCount).toBeLessThan(stop);
      expect(pushTtl).toBeLessThan(stop);
      // The stop compares the count with this key's limit (ARGV[index * 2 - 1]),
      // strictly greater: a count equal to the limit is allowed, as in JS.
      expect(lines[stop]).toBe("if index < #KEYS and current > tonumber(ARGV[index * 2 - 1]) then");
      expect(lines[stop + 1]).toBe("break");
      // Nothing counts after the stop inside the loop.
      expect(lines.slice(stop + 2, lines.lastIndexOf("end"))).toEqual(["end"]);
      expect(lines.filter((line) => line.includes("INCR"))).toHaveLength(1);
    });
  });

  it.each([
    ["the first", [[13, 41_000]], "41"],
    ["the second", [[3, 60_000], [481, 22_500]], "23"],
    ["the third", [[3, 60_000], [200, 60_000], [601, 9_000]], "9"],
  ] as Array<[string, Array<[number, number]>, string]>)("answers a refusal of %s check with that key's Retry-After", async (_label, pairs, retryAfter) => {
    configureUpstash();
    vi.stubGlobal("fetch", vi.fn(async () => upstashResults(...pairs)));

    const limited = await checkRateLimits(request(), renewalChecks);

    expect(limited?.status).toBe(429);
    expect(limited?.headers.get("Retry-After")).toBe(retryAfter);
    await expect(limited?.json()).resolves.toEqual({ error: "Too many requests" });
    expect(mocks.captureOperationalError).not.toHaveBeenCalled();
  });

  it.each([
    ["stops early on an allowed count", [[1, 60_000], [1, 60_000]]],
    ["answers more keys than it was sent", [[1, 60_000], [1, 60_000], [1, 60_000], [1, 60_000]]],
    ["answers an odd number of values", [[1, 60_000], [1, 60_000], [1, Number.NaN]]],
    ["answers nothing", []],
  ] as Array<[string, Array<[number, number]>]>)("does not trust an Upstash answer that %s, and falls back to memory", async (_label, pairs) => {
    configureUpstash();
    const result = pairs.flat().filter((value) => !Number.isNaN(value));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ result }), { status: 200 })));

    expect(await checkRateLimits(request(), renewalChecks)).toBeNull();
    expect(inMemoryRateLimitBucketCountForTests("live-admission-renewal")).toBe(1);
    expect(inMemoryRateLimitBucketCountForTests("live-admission-renewal-live")).toBe(1);
    expect(inMemoryRateLimitBucketCountForTests("live-admission-renewal-ip")).toBe(1);
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Upstash Redis returned an unexpected rate limit payload." }),
      expect.objectContaining({ status: "memory_fallback", operation: "live-admission-renewal" }),
      expect.anything(),
    );
  });

  // Review M-2: Number() reads these as 0, which would allow the request.
  it.each([
    ["a null count", [null, 60_000]],
    ["a false count", [false, 60_000]],
    ["an empty-string count", ["", 60_000]],
    ["an empty-array count", [[], 60_000]],
    ["a zero count", [0, 60_000]],
    ["a fractional count", [1.5, 60_000]],
    ["a numeric-string count", ["1", 60_000]],
    ["a null TTL", [1, null]],
    ["a false TTL", [1, false]],
    ["an empty-string TTL", [1, ""]],
    ["an empty-array TTL", [1, []]],
    ["a fractional TTL", [1, 1.5]],
  ] as Array<[string, unknown[]]>)("does not trust %s from Upstash: falls back to memory and alerts", async (_label, pair) => {
    configureUpstash();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ result: pair }), { status: 200 })));

    // A one-check call, the path every other caller takes.
    expect(await checkRateLimit(request(), "checkout", 1, 60_000)).toBeNull();
    expect((await checkRateLimit(request(), "checkout", 1, 60_000))?.status).toBe(429);
    expect(inMemoryRateLimitBucketCountForTests("checkout")).toBe(1);
    expect(mocks.captureOperationalError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "Upstash Redis returned an unexpected rate limit payload." }),
      expect.objectContaining({ status: "memory_fallback", operation: "checkout" }),
      expect.anything(),
    );
  });

  it("does not trust a malformed value in a later pair of a batch", async () => {
    configureUpstash();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ result: [1, 60_000, null, null, 1, 60_000] }), { status: 200 })));

    expect(await checkRateLimits(request(), renewalChecks)).toBeNull();
    expect(inMemoryRateLimitBucketCountForTests("live-admission-renewal-live")).toBe(1);
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Upstash Redis returned an unexpected rate limit payload." }),
      expect.objectContaining({ status: "memory_fallback" }),
      expect.anything(),
    );
  });

  describe.each([
    ["the memory provider", () => vi.stubEnv("RATE_LIMIT_PROVIDER", "memory")],
    ["the memory fallback while Upstash fails", () => {
      configureUpstash();
      vi.stubGlobal("fetch", failingFetch());
    }],
  ])("with %s", (_label, configure) => {
    // A refuses once a second; B allows 2 a minute. If B were counted while A
    // refused, round 4 would already be refused by B.
    const checks: RateLimitChecks = [
      { key: "checkout", limit: 1, windowMs: 1_000 },
      { key: "checkout-admission", limit: 2, windowMs: 60_000 },
    ];
    const expected = [null, [429, "1"], [429, "1"], null, [429, "1"], [429, "58"]];

    async function rounds(check: (req: Request, batch: RateLimitChecks) => Promise<Response | null>) {
      const outcomes: unknown[] = [];
      for (const advanceMs of [0, 0, 0, 1_000, 0, 1_000]) {
        vi.advanceTimersByTime(advanceMs);
        outcomes.push(outcome(await check(request(), checks)));
      }
      return outcomes;
    }

    it("answers and counts exactly like one checkRateLimit per check in order, never counting a check after a refusal", async () => {
      useFakeClock();
      configure();
      const batched = await rounds(checkRateLimits);
      resetInMemoryRateLimitForTests();
      vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"));
      const oneByOne = await rounds(sequential);

      expect(batched).toEqual(expected);
      expect(oneByOne).toEqual(expected);
    });
  });

  it("reports the fallback for every check it counts, like one call per check (A8-02 alert throttle)", async () => {
    useFakeClock();
    configureUpstash();
    vi.stubGlobal("fetch", timingOutFetch());

    expect(await checkRateLimits(request(), renewalChecks)).toBeNull();
    expect(getRateLimitMemoryFallbackStatus()).toEqual({ active: true, since: new Date("2026-12-08T00:00:00.000Z").toISOString() });
    expect(mocks.captureOperationalError).toHaveBeenCalledExactlyOnceWith(
      expect.any(Error),
      { source: "rate_limit", provider: "upstash_redis", status: "memory_fallback", operation: "live-admission-renewal", suppressedEvents: 0 },
      { fingerprint: ["rate-limit-provider-unavailable"], level: "error" },
    );

    vi.advanceTimersByTime(RATE_LIMIT_ALERT_INTERVAL_MS);
    await checkRateLimit(request(), "checkout", 5, 60_000);
    expect(mocks.captureOperationalError).toHaveBeenLastCalledWith(
      expect.any(Error),
      expect.objectContaining({ status: "memory_fallback", operation: "checkout", suppressedEvents: 2 }),
      expect.anything(),
    );
  });

  it("keeps a fail-closed scope 503 inside a batch while Upstash is unavailable, and counts nothing after it", async () => {
    useFakeClock();
    configureUpstash();
    vi.stubGlobal("fetch", failingFetch());

    const afterFallback = await checkRateLimits(request(), [
      { key: "checkout", limit: 5, windowMs: 60_000 },
      { key: "password-reset-request:user-synthetic", limit: 5, windowMs: 60_000 },
      { key: "checkout-admission", limit: 5, windowMs: 60_000 },
    ]);
    expect(afterFallback?.status).toBe(503);
    expect(afterFallback?.headers.get("Retry-After")).toBe("30");
    expect(inMemoryRateLimitBucketCountForTests("checkout")).toBe(1);
    expect(inMemoryRateLimitBucketCountForTests("checkout-admission")).toBe(0);
    expect(mocks.captureOperationalError.mock.calls.map(([, context]) => (context as { status: string; operation: string })))
      .toEqual([
        expect.objectContaining({ status: "memory_fallback", operation: "checkout" }),
        expect.objectContaining({ status: "fail_closed", operation: "password-reset-request" }),
      ]);

    const first = await checkRateLimits(request("198.51.100.20"), [
      { key: "password-reset-request:user-synthetic", limit: 5, windowMs: 60_000 },
      { key: "checkout", limit: 5, windowMs: 60_000 },
    ]);
    expect(first?.status).toBe(503);
    expect(inMemoryRateLimitBucketCountForTests("checkout")).toBe(1);
  });

  it("answers 503 without calling Upstash when its credentials are missing, alerting once for the first scope", async () => {
    configureUpstash();
    vi.stubEnv(upstashRestUrlEnvKey, "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const unavailable = await checkRateLimits(request(), renewalChecks);

    expect(unavailable?.status).toBe(503);
    expect(unavailable?.headers.get("Retry-After")).toBe("30");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(inMemoryRateLimitBucketCountForTests()).toBe(0);
    expect(mocks.captureOperationalError).toHaveBeenCalledExactlyOnceWith(
      expect.any(Error),
      expect.objectContaining({ status: "misconfigured", operation: "live-admission-renewal" }),
      expect.anything(),
    );
  });

  it("counts one failed batch as one failed Upstash call towards the cooldown", async () => {
    configureUpstash();
    const fetchMock = failingFetch();
    vi.stubGlobal("fetch", fetchMock);

    for (let attempt = 1; attempt < UPSTASH_FAILURES_BEFORE_COOLDOWN; attempt += 1) {
      expect(await checkRateLimits(request(), renewalChecks)).toBeNull();
    }
    expect(fetchMock).toHaveBeenCalledTimes(UPSTASH_FAILURES_BEFORE_COOLDOWN - 1);
    await checkRateLimits(request(), renewalChecks);
    expect(fetchMock).toHaveBeenCalledTimes(UPSTASH_FAILURES_BEFORE_COOLDOWN);
    // Cooling down: the next batch uses the fallback without calling Upstash.
    expect(await checkRateLimits(request(), renewalChecks)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(UPSTASH_FAILURES_BEFORE_COOLDOWN);
  });

  it("lets one batch probe Upstash when the cooldown ends, and returns to Upstash when it answers", async () => {
    useFakeClock();
    configureUpstash();
    await enterCooldown();
    vi.advanceTimersByTime(UPSTASH_FAILURE_COOLDOWN_MS);
    let answerProbe: (response: Response) => void = () => undefined;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { answerProbe = resolve; }));
    vi.stubGlobal("fetch", fetchMock);

    const probe = checkRateLimits(request(), renewalChecks);
    expect(await checkRateLimits(request("198.51.100.30"), renewalChecks)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    answerProbe(upstashResults([1, 60_000], [1, 60_000], [1, 60_000]));
    expect(await probe).toBeNull();
    expect(getRateLimitMemoryFallbackStatus()).toEqual({ active: false, since: null });
  });

  it("refuses an empty batch (by type, and loudly if a cast slips one through) and counts nothing under Cloudflare WAF", async () => {
    configureUpstash();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    // @ts-expect-error review N-1: an empty batch would silently drop every limit.
    await expect(checkRateLimits(request(), [])).rejects.toThrow("checkRateLimits needs at least one check.");

    vi.stubEnv("RATE_LIMIT_PROVIDER", "cloudflare_waf");
    expect(await checkRateLimits(request(), renewalChecks)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

/**
 * MINOR-3: every scope a caller passes to checkRateLimit must be classified
 * as fail-closed or fallback, so a new scope cannot ship without that
 * decision. The scan is static: it reads the key argument (the second one) of
 * every call in src/ and takes the string literals and template prefixes in it.
 */
describe("rate limit scope classification", () => {
  const SRC = path.join(process.cwd(), "src");
  /** Key expressions that are not literals, resolved here. */
  const RESOLVED_KEY_EXPRESSIONS: Record<string, string> = {
    "DISCOUNT_CODE_IP_RATE_LIMIT.key": DISCOUNT_CODE_IP_RATE_LIMIT.key,
    "loginSourceEmailRateLimitKey(email)": loginSourceEmailRateLimitKey("synthetic@example.test"),
  };

  function sourceFiles() {
    return readdirSync(SRC, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.(ts|tsx)$/.test(file) && !/\.test\.tsx?$/.test(file))
      .map((file) => ({ file: file.split(path.sep).join("/"), source: readFileSync(path.join(SRC, file), "utf8") }))
      .filter(({ file, source }) => file !== "lib/rate-limit.ts" && /\b(?:checkRateLimits?|acquireConcurrencyLease|claimIdempotentSlot)\(/.test(source));
  }

  function skipQuoted(source: string, start: number) {
    const quote = source[start];
    for (let index = start + 1; index < source.length; index += 1) {
      if (source[index] === "\\") index += 1;
      else if (quote === "`" && source.startsWith("${", index)) index = skipBraces(source, index + 1);
      else if (source[index] === quote) return index;
    }
    throw new Error("unterminated string");
  }

  function skipBraces(source: string, open: number) {
    let depth = 0;
    for (let index = open; index < source.length; index += 1) {
      const char = source[index];
      if (char === "\"" || char === "'" || char === "`") index = skipQuoted(source, index);
      else if (char === "{") depth += 1;
      else if (char === "}" && (depth -= 1) === 0) return index;
    }
    throw new Error("unbalanced braces");
  }

  /** Top-level arguments of the call whose "(" is at `open`. */
  function callArguments(source: string, open: number) {
    const args: string[] = [];
    let depth = 0;
    let start = open + 1;
    for (let index = open + 1; index < source.length; index += 1) {
      const char = source[index];
      if (char === "\"" || char === "'" || char === "`") index = skipQuoted(source, index);
      else if ("([{".includes(char)) depth += 1;
      else if (")]}".includes(char)) {
        if (depth === 0) {
          args.push(source.slice(start, index).trim());
          return args;
        }
        depth -= 1;
      } else if (char === "," && depth === 0) {
        args.push(source.slice(start, index).trim());
        start = index + 1;
      }
    }
    throw new Error("unterminated call");
  }

  function scopesOf(keyExpression: string) {
    const resolved = RESOLVED_KEY_EXPRESSIONS[keyExpression];
    if (resolved) return [rateLimitScope(resolved)];
    const scopes: string[] = [];
    for (const match of keyExpression.matchAll(/(===|!==)?\s*"([^"]*)"/g)) {
      if (!match[1]) scopes.push(rateLimitScope(match[2]));
    }
    for (const match of keyExpression.matchAll(/`([^`]*)`/g)) scopes.push(rateLimitScope(match[1].split("${")[0]));
    return scopes;
  }

  /**
   * The `key:` expressions of a checkRateLimits batch (its second argument,
   * an array of { key, limit, windowMs, options } literals).
   */
  function batchKeyExpressions(checksExpression: string) {
    const keys: string[] = [];
    const inner = checksExpression.trim();
    if (!inner.startsWith("[")) return [checksExpression];
    for (const match of inner.matchAll(/(?:^|[{,]\s*)key:\s*/g)) {
      const start = match.index + match[0].length;
      const end = "\"'`".includes(inner[start] ?? "") ? skipQuoted(inner, start) + 1 : inner.slice(start).search(/[,}]/) + start;
      keys.push(inner.slice(start, end).trim());
    }
    return keys.length > 0 ? keys : [checksExpression];
  }

  function usedScopes() {
    const found = new Map<string, string[]>();
    const unresolved: string[] = [];
    for (const { file, source } of sourceFiles()) {
      const keyExpressions = [
        ...[...source.matchAll(/\bcheckRateLimit\(/g)].map((match) => callArguments(source, match.index + match[0].length - 1)[1] ?? ""),
        // A14-02: every check of a batch is one checkRateLimit call.
        ...[...source.matchAll(/\bcheckRateLimits\(/g)].flatMap((match) => (
          batchKeyExpressions(callArguments(source, match.index + match[0].length - 1)[1] ?? "")
        )),
        // A15-03, A20-01: a concurrency lease or slot key follows the same scope rules (first argument).
        ...[...source.matchAll(/\b(?:acquireConcurrencyLease|claimIdempotentSlot)\(/g)].map((match) => callArguments(source, match.index + match[0].length - 1)[0] ?? ""),
      ];
      for (const keyExpression of keyExpressions) {
        const scopes = scopesOf(keyExpression);
        if (scopes.length === 0) unresolved.push(`${file}: ${keyExpression}`);
        for (const scope of scopes) found.set(scope, [...(found.get(scope) ?? []), file]);
      }
    }
    return { found, unresolved };
  }

  it("finds every call and resolves its key", () => {
    const { found, unresolved } = usedScopes();
    expect(unresolved).toEqual([]);
    // Sanity: the scan sees the callers named in the review (about 60 scopes in 50+ files).
    expect(found.size).toBeGreaterThan(50);
    expect(found.has("login-source-email")).toBe(true);
    expect(found.has("checkout-discount-code")).toBe(true);
    expect(found.has("live-chat-write")).toBe(true);
    // A14-02: the keys of a checkRateLimits batch are found too.
    expect(found.get("live-admission-renewal")).toEqual(["app/api/live-admission/route.ts"]);
    expect(found.get("live-admission-renewal-live")).toEqual(["app/api/live-admission/route.ts"]);
    expect(found.get("live-admission-renewal-ip")).toEqual(["app/api/live-admission/route.ts"]);
  });

  it("classifies every scope a caller uses as fail-closed or fallback, never both", () => {
    const { found } = usedScopes();
    const unclassified = [...found.entries()]
      .filter(([scope]) => !FAIL_CLOSED_RATE_LIMIT_SCOPES.has(scope) && !FALLBACK_RATE_LIMIT_SCOPES.has(scope))
      .map(([scope, files]) => `${scope} (${[...new Set(files)].join(", ")})`);
    expect(unclassified).toEqual([]);
    expect([...FAIL_CLOSED_RATE_LIMIT_SCOPES].filter((scope) => FALLBACK_RATE_LIMIT_SCOPES.has(scope))).toEqual([]);
  });

  it("lists no scope that no caller uses", () => {
    const { found } = usedScopes();
    const stale = [...FAIL_CLOSED_RATE_LIMIT_SCOPES, ...FALLBACK_RATE_LIMIT_SCOPES].filter((scope) => !found.has(scope));
    expect(stale).toEqual([]);
  });

  it("fails closed a scope that is in neither list", () => {
    expect(isFailClosedRateLimitScope("not-classified")).toBe(true);
    expect(isFailClosedRateLimitScope("unknown")).toBe(true);
    expect(isFailClosedRateLimitScope("password-reset-confirm")).toBe(true);
    expect(isFailClosedRateLimitScope("login-source")).toBe(false);
  });
});
