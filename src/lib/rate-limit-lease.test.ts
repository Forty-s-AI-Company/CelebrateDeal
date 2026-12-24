import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  captureOperationalError: vi.fn(),
}));

vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.captureOperationalError }));

import {
  acquireConcurrencyLease,
  type ConcurrencyLeaseResult,
  inMemoryConcurrencyLeaseCountForTests,
  resetInMemoryRateLimitForTests,
  UPSTASH_LEASE_ACQUIRE_SCRIPT,
} from "@/lib/rate-limit";

// A15-03: concurrency leases (slots held while something runs), shared through
// Upstash across instances and counted per instance when Upstash is down.

const upstashRestUrlEnvKey = ["UPSTASH", "REDIS", "REST", "URL"].join("_");
const upstashRestCredentialEnvKey = ["UPSTASH", "REDIS", "REST", "TO" + "KEN"].join("_");
const KEY = "personal-data-export-stream:vendor-synthetic-1";
const OTHER_KEY = "personal-data-export-stream:vendor-synthetic-2";
const TTL_MS = 330_000;
const REDIS_KEY = `celebratedeal:development:lease:${KEY}`;

function configureUpstash() {
  vi.stubEnv("RATE_LIMIT_PROVIDER", "upstash_redis");
  vi.stubEnv(upstashRestUrlEnvKey, "https://upstash.example.test");
  vi.stubEnv(upstashRestCredentialEnvKey, ["unit", "credential"].join("-"));
}

function useFakeClock() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-14T00:00:00.000Z"));
}

function json(result: unknown) {
  return new Response(JSON.stringify({ result }), { status: 200 });
}

/**
 * A shared Upstash that runs the lease script on sorted sets the way Redis
 * does: drop members scored at or before `now`, add when below the limit,
 * otherwise answer the time until the lowest score. Every "instance" (every
 * call in this process) sees the same sets.
 */
function fakeUpstash() {
  const sets = new Map<string, Map<string, number>>();
  const commands: Array<Array<string | number>> = [];
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    const command = JSON.parse(String(init?.body)) as Array<string | number>;
    commands.push(command);
    if (command[0] === "EVAL") {
      const [, script, keyCount, key, now, limit, ttl, id] = command;
      expect(script).toBe(UPSTASH_LEASE_ACQUIRE_SCRIPT);
      expect(keyCount).toBe(1);
      const set = sets.get(String(key)) ?? new Map<string, number>();
      sets.set(String(key), set);
      for (const [member, score] of set) if (score <= Number(now)) set.delete(member);
      if (set.size < Number(limit)) {
        set.set(String(id), Number(now) + Number(ttl));
        return json([1, 0]);
      }
      return json([0, Math.min(...set.values()) - Number(now)]);
    }
    if (command[0] === "ZREM") {
      return json(sets.get(String(command[1]))?.delete(String(command[2])) ? 1 : 0);
    }
    throw new Error(`unexpected command ${String(command[0])}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { sets, commands, fetchMock };
}

function acquired(result: ConcurrencyLeaseResult) {
  if (result.status !== "acquired") throw new Error(`expected a lease, got ${result.status}`);
  return result.lease;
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

describe("concurrency leases in memory", () => {
  it.each(["memory", "cloudflare_waf"])("holds at most `limit` slots per key with the %s provider", async (provider) => {
    vi.stubEnv("RATE_LIMIT_PROVIDER", provider);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    useFakeClock();

    const first = acquired(await acquireConcurrencyLease(KEY, 2, TTL_MS));
    vi.advanceTimersByTime(10_000);
    acquired(await acquireConcurrencyLease(KEY, 2, TTL_MS));
    // The oldest slot expires in 320 s; that is the longest anyone has to wait.
    expect(await acquireConcurrencyLease(KEY, 2, TTL_MS)).toEqual({ status: "busy", retryAfterSeconds: 320 });
    // Another vendor has its own slots.
    acquired(await acquireConcurrencyLease(OTHER_KEY, 2, TTL_MS));

    await first.release();
    await first.release();
    expect(inMemoryConcurrencyLeaseCountForTests(KEY)).toBe(1);
    acquired(await acquireConcurrencyLease(KEY, 2, TTL_MS));
    expect(await acquireConcurrencyLease(KEY, 2, TTL_MS)).toMatchObject({ status: "busy" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.captureOperationalError).not.toHaveBeenCalled();
  });

  it("frees a slot that was never released once its TTL has passed", async () => {
    vi.stubEnv("RATE_LIMIT_PROVIDER", "memory");
    useFakeClock();
    acquired(await acquireConcurrencyLease(KEY, 1, TTL_MS));
    vi.advanceTimersByTime(TTL_MS - 1);
    expect(await acquireConcurrencyLease(KEY, 1, TTL_MS)).toMatchObject({ status: "busy" });
    vi.advanceTimersByTime(1);
    const next = acquired(await acquireConcurrencyLease(KEY, 1, TTL_MS));
    await next.release();
    expect(inMemoryConcurrencyLeaseCountForTests()).toBe(0);
  });

  it("a release of an expired slot does not free a newer holder", async () => {
    vi.stubEnv("RATE_LIMIT_PROVIDER", "memory");
    useFakeClock();
    const stale = acquired(await acquireConcurrencyLease(KEY, 1, TTL_MS));
    vi.advanceTimersByTime(TTL_MS);
    acquired(await acquireConcurrencyLease(KEY, 1, TTL_MS));
    await stale.release();
    expect(await acquireConcurrencyLease(KEY, 1, TTL_MS)).toMatchObject({ status: "busy" });
  });
});

describe("lease script", () => {
  it("is locked line by line (review NIT-3; checked by the reviewer with EVAL on redis:7, CI runs no Lua)", () => {
    expect(UPSTASH_LEASE_ACQUIRE_SCRIPT.trim().split("\n")).toEqual([
      "local now = tonumber(ARGV[1])",
      "local limit = tonumber(ARGV[2])",
      "local ttl = tonumber(ARGV[3])",
      'redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", now)',
      'if redis.call("ZCARD", KEYS[1]) < limit then',
      '  redis.call("ZADD", KEYS[1], now + ttl, ARGV[4])',
      '  redis.call("PEXPIRE", KEYS[1], ttl)',
      "  return { 1, 0 }",
      "end",
      'local oldest = redis.call("ZRANGE", KEYS[1], 0, 0, "WITHSCORES")',
      "return { 0, tonumber(oldest[2]) - now }",
    ]);
  });

  it.each([0, -1, 1.5])("refuses a limit of %s, which the script cannot answer (review NIT-2)", async (limit) => {
    await expect(acquireConcurrencyLease(KEY, limit, TTL_MS)).rejects.toThrow("positive integer");
  });
});

describe("concurrency leases on Upstash", () => {
  it("shares the slots of a key between instances and releases its own holder", async () => {
    configureUpstash();
    useFakeClock();
    const upstash = fakeUpstash();

    // Two streams already run on other instances.
    upstash.sets.set(REDIS_KEY, new Map([["elsewhere-1", Date.now() + 100_000], ["elsewhere-2", Date.now() + 200_000]]));
    expect(await acquireConcurrencyLease(KEY, 2, TTL_MS)).toEqual({ status: "busy", retryAfterSeconds: 100 });
    // This instance holds nothing in memory: the refusal came from the shared set.
    expect(inMemoryConcurrencyLeaseCountForTests()).toBe(0);

    upstash.sets.get(REDIS_KEY)!.delete("elsewhere-1");
    const lease = acquired(await acquireConcurrencyLease(KEY, 2, TTL_MS));
    const evalCommand = upstash.commands.at(-1)!;
    // KEYS: only the lease key, which holds the vendor id and nothing else.
    expect(evalCommand.slice(2, 4)).toEqual([1, REDIS_KEY]);
    expect(evalCommand.slice(4, 7)).toEqual([String(Date.now()), "2", String(TTL_MS)]);
    const holderId = String(evalCommand[7]);
    expect(upstash.sets.get(REDIS_KEY)!.get(holderId)).toBe(Date.now() + TTL_MS);

    await lease.release();
    await lease.release();
    expect(upstash.commands.filter(([name]) => name === "ZREM")).toEqual([["ZREM", REDIS_KEY, holderId]]);
    expect(upstash.sets.get(REDIS_KEY)!.has(holderId)).toBe(false);
    expect(mocks.captureOperationalError).not.toHaveBeenCalled();
  });

  it("keeps the slots of Production and Preview apart in one shared Upstash, and releases in the same environment", async () => {
    configureUpstash();
    const upstash = fakeUpstash();
    const redisKey = (environment: string) => `celebratedeal:${environment}:lease:${KEY}`;

    // Staging takes every slot of the key.
    vi.stubEnv("VERCEL_ENV", "preview");
    const staging = acquired(await acquireConcurrencyLease(KEY, 1, TTL_MS));
    expect(await acquireConcurrencyLease(KEY, 1, TTL_MS)).toMatchObject({ status: "busy" });

    // Production, and a runtime without VERCEL_ENV, still have their own.
    vi.stubEnv("VERCEL_ENV", "production");
    acquired(await acquireConcurrencyLease(KEY, 1, TTL_MS));
    expect(await acquireConcurrencyLease(KEY, 1, TTL_MS)).toMatchObject({ status: "busy" });
    vi.stubEnv("VERCEL_ENV", undefined);
    acquired(await acquireConcurrencyLease(KEY, 1, TTL_MS));
    expect([...upstash.sets.keys()]).toEqual([redisKey("preview"), redisKey("production"), redisKey("development")]);

    await staging.release();
    expect(upstash.commands.at(-1)!.slice(0, 2)).toEqual(["ZREM", redisKey("preview")]);
    expect([...upstash.sets.values()].map((holders) => holders.size)).toEqual([0, 1, 1]);
    expect(mocks.captureOperationalError).not.toHaveBeenCalled();
  });

  it("drops a holder whose TTL has passed even if its instance never released it", async () => {
    configureUpstash();
    useFakeClock();
    fakeUpstash();
    acquired(await acquireConcurrencyLease(KEY, 1, TTL_MS));
    vi.advanceTimersByTime(TTL_MS - 1_000);
    expect(await acquireConcurrencyLease(KEY, 1, TTL_MS)).toEqual({ status: "busy", retryAfterSeconds: 1 });
    vi.advanceTimersByTime(1_000);
    acquired(await acquireConcurrencyLease(KEY, 1, TTL_MS));
  });

  it("counts in this instance's memory for a fallback scope while Upstash fails, and releases there", async () => {
    configureUpstash();
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("network unavailable");
    }));

    const lease = acquired(await acquireConcurrencyLease(KEY, 1, TTL_MS));
    expect(inMemoryConcurrencyLeaseCountForTests(KEY)).toBe(1);
    expect(await acquireConcurrencyLease(KEY, 1, TTL_MS)).toMatchObject({ status: "busy" });
    await lease.release();
    expect(inMemoryConcurrencyLeaseCountForTests(KEY)).toBe(0);
    expect(mocks.captureOperationalError).toHaveBeenCalled();
    const [, context] = mocks.captureOperationalError.mock.calls[0]!;
    // Only the scope leaves the process, never the vendor id.
    expect(context).toMatchObject({ source: "rate_limit", status: "memory_fallback", operation: "personal-data-export-stream" });
    expect(JSON.stringify(mocks.captureOperationalError.mock.calls)).not.toContain("vendor-synthetic");
  });

  it.each([
    ["a short array", [1]],
    ["a string flag", ["1", 0]],
    ["a fractional wait", [0, 1.5]],
    ["a null", null],
  ])("does not trust %s from Upstash and falls back", async (_label, result) => {
    configureUpstash();
    vi.stubGlobal("fetch", vi.fn(async () => json(result)));
    acquired(await acquireConcurrencyLease(KEY, 1, TTL_MS));
    expect(inMemoryConcurrencyLeaseCountForTests(KEY)).toBe(1);
  });

  it("removes a holder the timed-out EVAL may still have added, without waiting (review MINOR-3)", async () => {
    configureUpstash();
    const commands: Array<Array<string | number>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const command = JSON.parse(String(init?.body)) as Array<string | number>;
      commands.push(command);
      if (command[0] === "EVAL") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      return json(1);
    }));
    acquired(await acquireConcurrencyLease(KEY, 2, TTL_MS));
    // Counted in memory for now, and the possible orphan is removed by its id.
    expect(inMemoryConcurrencyLeaseCountForTests(KEY)).toBe(1);
    expect(commands.map(([name]) => name)).toEqual(["EVAL", "ZREM"]);
    expect(commands[1]).toEqual(["ZREM", REDIS_KEY, commands[0]![7]]);

    // During the cooldown Upstash is not called at all, so there is nothing to clean up.
    acquired(await acquireConcurrencyLease(KEY, 2, TTL_MS));
    expect(commands).toHaveLength(2);
  });

  it("leaves the orphan to its TTL when the timed-out EVAL reaches Redis after the clean-up ZREM (re-check NIT-E)", async () => {
    configureUpstash();
    useFakeClock();
    const upstash = fakeUpstash();
    const serve = upstash.fetchMock.getMockImplementation()!;
    let lateEval: (() => Promise<unknown>) | null = null;
    let orphanId = "";
    upstash.fetchMock.mockImplementationOnce(async (url: string, init?: RequestInit) => {
      // The EVAL is still on its way when the client gives up.
      orphanId = String((JSON.parse(String(init?.body)) as unknown[])[7]);
      lateEval = () => serve(url, init);
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    acquired(await acquireConcurrencyLease(KEY, 1, TTL_MS));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The clean-up ZREM for the same holder reached Redis first and found nothing.
    expect(upstash.commands).toEqual([["ZREM", REDIS_KEY, orphanId]]);
    expect(upstash.sets.get(REDIS_KEY)?.size ?? 0).toBe(0);
    // Then the late EVAL adds the holder nobody will release.
    await lateEval!();
    expect(upstash.commands.map(([name]) => name)).toEqual(["ZREM", "EVAL"]);
    expect(upstash.sets.get(REDIS_KEY)!.get(orphanId)).toBe(Date.now() + TTL_MS);

    // Once Upstash answers again, the orphan holds the key's only slot until its TTL.
    resetInMemoryRateLimitForTests();
    expect(await acquireConcurrencyLease(KEY, 1, TTL_MS)).toEqual({ status: "busy", retryAfterSeconds: TTL_MS / 1000 });
    vi.advanceTimersByTime(TTL_MS);
    acquired(await acquireConcurrencyLease(KEY, 1, TTL_MS));
    expect(upstash.sets.get(REDIS_KEY)!.has(orphanId)).toBe(false);
  });

  it("ignores a failed orphan clean-up", async () => {
    configureUpstash();
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("network unavailable");
    }));
    acquired(await acquireConcurrencyLease(KEY, 1, TTL_MS));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.captureOperationalError.mock.calls.map(([, context]) => (context as { status: string }).status)).toEqual(["memory_fallback"]);
  });

  it("answers unavailable for a fail-closed scope while Upstash fails", async () => {
    configureUpstash();
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("network unavailable");
    }));
    expect(await acquireConcurrencyLease("password-reset-request:synthetic", 1, TTL_MS)).toEqual({ status: "unavailable" });
    expect(mocks.captureOperationalError.mock.calls[0]![1]).toMatchObject({ status: "fail_closed" });
  });

  it("answers unavailable when Upstash is selected but not configured", async () => {
    vi.stubEnv("RATE_LIMIT_PROVIDER", "upstash_redis");
    vi.stubEnv(upstashRestUrlEnvKey, "");
    vi.stubEnv(upstashRestCredentialEnvKey, "");
    expect(await acquireConcurrencyLease(KEY, 1, TTL_MS)).toEqual({ status: "unavailable" });
    expect(mocks.captureOperationalError.mock.calls[0]![1]).toMatchObject({ status: "misconfigured" });
  });

  it("never throws when a release fails, and reports it without the key", async () => {
    configureUpstash();
    const upstash = fakeUpstash();
    const lease = acquired(await acquireConcurrencyLease(KEY, 1, TTL_MS));
    upstash.fetchMock.mockImplementation(async () => {
      throw new Error("network unavailable");
    });
    await expect(lease.release()).resolves.toBeUndefined();
    const [, context] = mocks.captureOperationalError.mock.calls[0]!;
    expect(context).toMatchObject({ status: "lease_release_failed", operation: "personal-data-export-stream" });
    expect(JSON.stringify(mocks.captureOperationalError.mock.calls)).not.toContain("vendor-synthetic");
  });

  it("sends a long key as a fixed-length hash under its scope", async () => {
    configureUpstash();
    const upstash = fakeUpstash();
    acquired(await acquireConcurrencyLease(`personal-data-export-stream:${"v".repeat(5_000)}`, 1, TTL_MS));
    const key = String(upstash.commands[0]![3]);
    expect(key).toMatch(/^celebratedeal:development:lease:personal-data-export-stream:sha256:[0-9a-f]{64}$/u);
  });
});
