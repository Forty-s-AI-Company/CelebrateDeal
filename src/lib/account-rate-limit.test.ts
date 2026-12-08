import { describe, expect, it } from "vitest";
import { ACCOUNT_LOCKS, ACCOUNT_RATE_LIMITS, STALE_BUCKET_MS } from "@/lib/account-rate-limit";

describe("account rate limit tables", () => {
  // A8-06 recheck NIT-C: a lock row is never touched while it holds, so its
  // `updatedAt` is the lock time. The idle sweep deletes rows untouched for
  // STALE_BUCKET_MS; a longer lock would be deleted, and so lifted, early.
  it.each(Object.entries(ACCOUNT_LOCKS))("lock %s lasts no longer than the idle-bucket sweep age", (_scope, { durationMs }) => {
    expect(durationMs).toBeGreaterThan(0);
    expect(durationMs).toBeLessThanOrEqual(STALE_BUCKET_MS);
  });

  // A counter idle for the sweep age has also left its window, so the sweep
  // never resets a count that is still running.
  it.each(Object.entries(ACCOUNT_RATE_LIMITS))("window of %s is no longer than the idle-bucket sweep age", (_scope, { windowMs }) => {
    expect(windowMs).toBeLessThanOrEqual(STALE_BUCKET_MS);
  });

  it("keeps the A8-06 e-mail code layers as documented", () => {
    expect(ACCOUNT_RATE_LIMITS.account_email_code_failures).toEqual({ limit: 10, windowMs: 15 * 60_000 });
    expect(ACCOUNT_RATE_LIMITS.account_email_code_failures_daily).toEqual({ limit: 20, windowMs: 24 * 60 * 60_000 });
    expect(ACCOUNT_LOCKS.account_email_code_lock.durationMs).toBe(60 * 60_000);
    expect(ACCOUNT_LOCKS.account_email_code_daily_lock.durationMs).toBe(STALE_BUCKET_MS);
  });
});
