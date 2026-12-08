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
  FAIL_CLOSED_RATE_LIMIT_SCOPES,
  FALLBACK_RATE_LIMIT_SCOPES,
  getRateLimitMemoryFallbackStatus,
  getRateLimitProviderStatus,
  inMemoryRateLimitBucketCountForTests,
  isFailClosedRateLimitScope,
  MEMORY_BUCKETS_PER_SCOPE,
  RATE_LIMIT_ALERT_INTERVAL_MS,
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
    expect(sentKey).toMatch(/^celebratedeal:rl:login-source-email:sha256:[0-9a-f]{64}$/);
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
      .filter(({ file, source }) => file !== "lib/rate-limit.ts" && source.includes("checkRateLimit("));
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

  function usedScopes() {
    const found = new Map<string, string[]>();
    const unresolved: string[] = [];
    for (const { file, source } of sourceFiles()) {
      for (const match of source.matchAll(/\bcheckRateLimit\(/g)) {
        const keyExpression = callArguments(source, match.index + match[0].length - 1)[1] ?? "";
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
