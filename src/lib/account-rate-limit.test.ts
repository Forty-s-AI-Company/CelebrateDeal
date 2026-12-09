import { describe, expect, it } from "vitest";
import { ACCOUNT_EMAIL_CODE_DAILY_FAILURE_LIMIT, ACCOUNT_EMAIL_CODE_FAILURE_WINDOW_MS } from "@/lib/account-email-code-failures";
import {
  ACCOUNT_EMAIL_CODE_LIMIT_SCOPES,
  ACCOUNT_LOCKS,
  ACCOUNT_RATE_LIMITS,
  refundAccountRateLimit,
  REFUNDABLE_ACCOUNT_RATE_LIMIT_SCOPES,
  STALE_BUCKET_MS,
  type RefundableAccountRateLimitScope,
} from "@/lib/account-rate-limit";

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
    // A10-02: the 24-hour layer is a sliding window over its own rows, not a bucket.
    expect(ACCOUNT_RATE_LIMITS).not.toHaveProperty("account_email_code_failures_daily");
    expect(ACCOUNT_EMAIL_CODE_DAILY_FAILURE_LIMIT).toBe(20);
    expect(ACCOUNT_EMAIL_CODE_FAILURE_WINDOW_MS).toBe(24 * 60 * 60_000);
    expect(ACCOUNT_EMAIL_CODE_LIMIT_SCOPES).toEqual(["account_email_code_failures", "account_email_code_lock", "account_email_code_daily_lock"]);
    expect(ACCOUNT_LOCKS.account_email_code_lock.durationMs).toBe(60 * 60_000);
    expect(ACCOUNT_LOCKS.account_email_code_daily_lock.durationMs).toBe(STALE_BUCKET_MS);
  });
});

describe("refundAccountRateLimit (A7-06 recheck NIT-1)", () => {
  it("only refunds the lucky-draw entry scopes", () => {
    expect(REFUNDABLE_ACCOUNT_RATE_LIMIT_SCOPES).toEqual(["live_draw_entry_source", "live_draw_entry_ip"]);
  });

  it("rejects a security scope even when a cast gets it past the type, before touching the database", async () => {
    const db = {
      $queryRaw: () => Promise.reject(new Error("must not be called")),
      $executeRaw: () => Promise.reject(new Error("must not be called")),
    } as unknown as Parameters<typeof refundAccountRateLimit>[2];
    for (const scope of ["account_email_code_failures", "mfa_verification_failures", "login_account", "account_email_code_lock"]) {
      await expect(refundAccountRateLimit(scope as RefundableAccountRateLimitScope, "subject", db)).rejects.toThrow(/not refundable/u);
    }
    await expect(refundAccountRateLimit("live_draw_entry_ip", "", db)).rejects.toThrow(/subject is required/u);
  });
});
