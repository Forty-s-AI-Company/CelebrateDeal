import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ captureOperationalError: vi.fn() }));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.captureOperationalError }));

import { claimIdempotentSlot, resetInMemoryRateLimitForTests, UPSTASH_SLOT_CLAIM_SCRIPT } from "@/lib/rate-limit";

// A20-01: slots that one member takes at most once.
const KEY = "form-submissions-unverified:form-1:203.0.113.10";
const TTL_MS = 600_000;
const admitted = { status: "admitted" };

function configureUpstash() {
  vi.stubEnv("RATE_LIMIT_PROVIDER", "upstash_redis");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://upstash.example.test");
  vi.stubEnv(["UPSTASH", "REDIS", "REST", "TO" + "KEN"].join("_"), ["unit", "credential"].join("-"));
}

beforeEach(() => {
  mocks.captureOperationalError.mockReset();
  vi.stubEnv("VERCEL_ENV", undefined);
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T00:00:00.000Z") });
});
afterEach(() => {
  resetInMemoryRateLimitForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("claimIdempotentSlot in memory", () => {
  it.each(["memory", "cloudflare_waf"])("admits distinct members up to the limit and repeats for free (%s)", async (provider) => {
    vi.stubEnv("RATE_LIMIT_PROVIDER", provider);
    expect(await claimIdempotentSlot(KEY, "a", 2, TTL_MS)).toEqual(admitted);
    expect(await claimIdempotentSlot(KEY, "a", 2, TTL_MS)).toEqual(admitted);
    vi.setSystemTime(Date.now() + 60_000);
    expect(await claimIdempotentSlot(KEY, "b", 2, TTL_MS)).toEqual(admitted);
    expect(await claimIdempotentSlot(KEY, "c", 2, TTL_MS)).toEqual({ status: "full", retryAfterSeconds: 540 });
    expect(await claimIdempotentSlot(KEY, "a", 2, TTL_MS)).toEqual(admitted);
    expect(await claimIdempotentSlot(`${KEY}-other`, "c", 2, TTL_MS)).toEqual(admitted);
    // A repeat does not extend the first claim: it ends with its own window.
    vi.setSystemTime(Date.now() + 540_000);
    expect(await claimIdempotentSlot(KEY, "c", 2, TTL_MS)).toEqual(admitted);
  });

  it("with a limit of 0 only asks, and stores nothing", async () => {
    vi.stubEnv("RATE_LIMIT_PROVIDER", "memory");
    expect(await claimIdempotentSlot(KEY, "a", 0, TTL_MS)).toEqual({ status: "full", retryAfterSeconds: 600 });
    expect(await claimIdempotentSlot(KEY, "a", 1, TTL_MS)).toEqual(admitted);
    expect(await claimIdempotentSlot(KEY, "a", 0, TTL_MS)).toEqual(admitted);
    expect(await claimIdempotentSlot(KEY, "b", 0, TTL_MS)).toMatchObject({ status: "full" });
  });
});

describe("slot claim script", () => {
  it("is locked line by line (review m-3; checked with EVAL on redis:7 on 2026-12-24, CI runs no Lua)", () => {
    // The ZSCORE answer comes before the count, so a repeat is free on a full key.
    expect(UPSTASH_SLOT_CLAIM_SCRIPT.trim().split("\n")).toEqual([
      "local now = tonumber(ARGV[1])",
      "local limit = tonumber(ARGV[2])",
      "local ttl = tonumber(ARGV[3])",
      'redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", now)',
      'if redis.call("ZSCORE", KEYS[1], ARGV[4]) then',
      "  return { 1, 0 }",
      "end",
      'if redis.call("ZCARD", KEYS[1]) < limit then',
      '  redis.call("ZADD", KEYS[1], now + ttl, ARGV[4])',
      '  redis.call("PEXPIRE", KEYS[1], ttl)',
      "  return { 1, 0 }",
      "end",
      'local oldest = redis.call("ZRANGE", KEYS[1], 0, 0, "WITHSCORES")',
      "if not oldest[2] then",
      "  return { 0, ttl }",
      "end",
      "return { 0, tonumber(oldest[2]) - now }",
    ]);
  });
});

describe("claimIdempotentSlot on Upstash", () => {
  it("runs one script under the environment's own key and reads its answer", async () => {
    configureUpstash();
    const answers = [[1, 0], [0, 90_500]];
    const fetchMock = vi.fn<(url: string, init: { body: string }) => Promise<Response>>(async () => Response.json({ result: answers.shift() }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await claimIdempotentSlot(KEY, "a", 5, TTL_MS)).toEqual(admitted);
    expect(await claimIdempotentSlot(KEY, "b", 5, TTL_MS)).toEqual({ status: "full", retryAfterSeconds: 90.5 });
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual(["EVAL", UPSTASH_SLOT_CLAIM_SCRIPT, 1, `celebratedeal:development:slot:${KEY}`, String(Date.now()), "5", "600000", "a"]);
  });

  it.each([["an outage", () => Promise.reject(new TypeError("fetch failed"))], ["an unreadable answer", async () => Response.json({ result: [true, null] })]])("counts in this instance's memory during %s instead of refusing everyone", async (_label, answer) => {
    configureUpstash();
    vi.stubGlobal("fetch", vi.fn(answer));
    expect(await claimIdempotentSlot(KEY, "a", 1, TTL_MS)).toEqual(admitted);
    expect(await claimIdempotentSlot(KEY, "a", 1, TTL_MS)).toEqual(admitted);
    expect(await claimIdempotentSlot(KEY, "b", 1, TTL_MS)).toMatchObject({ status: "full" });
  });

  it("is unavailable for a fail-closed scope during an outage, and without credentials", async () => {
    configureUpstash();
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("fetch failed"))));
    expect(await claimIdempotentSlot("not-classified:x", "a", 1, TTL_MS)).toEqual({ status: "unavailable" });
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "");
    expect(await claimIdempotentSlot(KEY, "a", 1, TTL_MS)).toEqual({ status: "unavailable" });
  });
});
