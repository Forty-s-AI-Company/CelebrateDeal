import { describe, expect, it, vi } from "vitest";
import { EMAIL_SEQUENCE_START_CUTOFF_MS } from "@/lib/delayed-step-runs";
import { LEARNER_NOTIFICATION_JOB_LIMITS } from "@/lib/learner-notification-job";
import {
  dailyLimitClass,
  dailyLimitDeferredCode,
  dailyLimitDeferredWhere,
  dailyLimitReleasedCode,
  dailyLimitReleaseTime,
  dailyLimitSkippedTodayWhere,
  dailyLimitThreshold,
  dailyUsageWhere,
  EMAIL_DAILY_LIMIT_DEFERRED_CODE,
  EMAIL_DAILY_LIMIT_EXPIRING_TRIGGERS,
  EMAIL_DAILY_LIMIT_MARKETING_TRIGGERS,
  EMAIL_DAILY_LIMIT_PER_VENDOR_DEFAULT,
  EMAIL_DAILY_LIMIT_SKIPPED_CODE,
  EMAIL_DAILY_LIMIT_TRANSACTIONAL_TRIGGERS,
  EMAIL_DELIVERY_BATCH_LIMIT_DEFAULT,
  EMAIL_DELIVERY_DISPATCH_MIN_WINDOW_MS,
  EMAIL_DELIVERY_DISPATCH_ROUTE_BUDGET_MS,
  EMAIL_DELIVERY_FOLLOWING_PASSES_RESERVE_MS,
  EMAIL_PROVIDER_CALL_MAX_MS,
  emailDailyLimitPolicy,
  emailDeliveryBatchLimit,
  emailDeliveryDispatchDeadline,
  failureBeforeDailyLimitDeferral,
  isDailyLimitDeferredCode,
  parseDailyLimitReleasedCode,
  underlyingDeliveryErrorCode,
  loadEmailDailyUsage,
  parseEmailDailyLimitEnforced,
  parseEmailDailyLimitPerVendor,
  parseEmailDeliveryBatchLimit,
  taipeiDayWindow,
} from "@/lib/email-delivery-limits";

describe("email delivery limit settings", () => {
  it("keeps the pre-B10 batch of 20 and accepts only whole numbers in range", () => {
    expect(EMAIL_DELIVERY_BATCH_LIMIT_DEFAULT).toBe(20);
    expect(parseEmailDeliveryBatchLimit(undefined)).toEqual({ valid: true, value: 20 });
    expect(parseEmailDeliveryBatchLimit("  ")).toEqual({ valid: true, value: 20 });
    expect(parseEmailDeliveryBatchLimit("120")).toEqual({ valid: true, value: 120 });
    expect(parseEmailDeliveryBatchLimit(" 500 ")).toEqual({ valid: true, value: 500 });
    for (const invalid of ["0", "501", "-5", "1.5", "1e2", "abc", "20 mails"]) {
      expect(parseEmailDeliveryBatchLimit(invalid)).toEqual({ valid: false, value: 20 });
    }
    expect(emailDeliveryBatchLimit({ EMAIL_DELIVERY_BATCH_LIMIT: "80" } as unknown as NodeJS.ProcessEnv)).toBe(80);
    expect(emailDeliveryBatchLimit({ EMAIL_DELIVERY_BATCH_LIMIT: "nope" } as unknown as NodeJS.ProcessEnv)).toBe(20);
  });

  it("counts only by default; a typo never enforces the daily limit", () => {
    expect(parseEmailDailyLimitPerVendor(undefined)).toEqual({ valid: true, value: EMAIL_DAILY_LIMIT_PER_VENDOR_DEFAULT });
    expect(parseEmailDailyLimitPerVendor("300")).toEqual({ valid: true, value: 300 });
    expect(parseEmailDailyLimitPerVendor("0")).toEqual({ valid: false, value: EMAIL_DAILY_LIMIT_PER_VENDOR_DEFAULT });
    expect(parseEmailDailyLimitEnforced(undefined)).toEqual({ valid: true, enforced: false });
    expect(parseEmailDailyLimitEnforced("false")).toEqual({ valid: true, enforced: false });
    expect(parseEmailDailyLimitEnforced(" TRUE ")).toEqual({ valid: true, enforced: true });
    expect(parseEmailDailyLimitEnforced("yes")).toEqual({ valid: false, enforced: false });
    expect(emailDailyLimitPolicy({} as unknown as NodeJS.ProcessEnv)).toEqual({ limit: EMAIL_DAILY_LIMIT_PER_VENDOR_DEFAULT, enforced: false });
    expect(emailDailyLimitPolicy({
      EMAIL_DAILY_LIMIT_PER_VENDOR: "250",
      EMAIL_DAILY_LIMIT_ENFORCED: "true",
    } as unknown as NodeJS.ProcessEnv)).toEqual({ limit: 250, enforced: true });
  });
});

describe("daily limit classes (review M1)", () => {
  it("never holds transactional mail; unknown triggers count as transactional", () => {
    for (const trigger of [...EMAIL_DAILY_LIMIT_TRANSACTIONAL_TRIGGERS, "some_future_trigger"]) {
      expect(dailyLimitClass(trigger)).toBe("transactional");
      expect(dailyLimitThreshold("transactional", 10)).toBe(Number.POSITIVE_INFINITY);
    }
    // Payment receipts, registration confirmations, fixed-session notices,
    // consultation and other immediate automation replies, sign-in and verification.
    for (const trigger of ["order_paid", "registration_confirmed", "fixed_session_cancelled", "automation", "student_portal_magic_link", "form_submission_verification"]) {
      expect(dailyLimitClass(trigger)).toBe("transactional");
    }
  });

  it("ends reminders at the limit and holds marketing mail first, at 80 %", () => {
    expect([...EMAIL_DAILY_LIMIT_EXPIRING_TRIGGERS]).toEqual(["live_reminder", "before_live", "during_live"]);
    for (const trigger of EMAIL_DAILY_LIMIT_EXPIRING_TRIGGERS) expect(dailyLimitClass(trigger)).toBe("expiring");
    for (const trigger of ["sequence_email", "automation_step", "post_live_followup"]) {
      expect(EMAIL_DAILY_LIMIT_MARKETING_TRIGGERS).toContain(trigger);
      expect(dailyLimitClass(trigger)).toBe("marketing");
    }
    expect(dailyLimitThreshold("expiring", 100)).toBe(100);
    expect(dailyLimitThreshold("marketing", 100)).toBe(80);
    expect(dailyLimitThreshold("marketing", 1)).toBe(1);
    // No trigger is in two classes.
    const listed = [...EMAIL_DAILY_LIMIT_TRANSACTIONAL_TRIGGERS, ...EMAIL_DAILY_LIMIT_EXPIRING_TRIGGERS, ...EMAIL_DAILY_LIMIT_MARKETING_TRIGGERS];
    expect(new Set(listed).size).toBe(listed.length);
  });

  it("keeps an earlier failure reason after the deferral marker (review m4)", () => {
    expect(dailyLimitDeferredCode(null)).toBe(EMAIL_DAILY_LIMIT_DEFERRED_CODE);
    expect(dailyLimitDeferredCode("network")).toBe("daily_limit_deferred:network");
    // Deferred again: the marker is not stacked.
    expect(dailyLimitDeferredCode("daily_limit_deferred:network")).toBe("daily_limit_deferred:network");
    expect(dailyLimitDeferredCode(EMAIL_DAILY_LIMIT_DEFERRED_CODE)).toBe(EMAIL_DAILY_LIMIT_DEFERRED_CODE);
    expect(failureBeforeDailyLimitDeferral("daily_limit_deferred:network")).toBe("network");
    expect(failureBeforeDailyLimitDeferral(EMAIL_DAILY_LIMIT_DEFERRED_CODE)).toBeNull();
    expect(failureBeforeDailyLimitDeferral("network")).toBeNull();
    expect(isDailyLimitDeferredCode("daily_limit_deferred:internal")).toBe(true);
    expect(isDailyLimitDeferredCode("daily_limit_deferredx")).toBe(false);
    expect(isDailyLimitDeferredCode(EMAIL_DAILY_LIMIT_SKIPPED_CODE)).toBe(false);
    expect(isDailyLimitDeferredCode(null)).toBe(false);
  });

  it("carries a release time through later attempts (review R-m1)", () => {
    const releasedAt = new Date("2026-12-06T16:00:00.000Z");
    expect(dailyLimitReleasedCode(releasedAt)).toBe(`daily_limit_released:${releasedAt.getTime()}`);
    expect(dailyLimitReleasedCode(releasedAt, "network")).toBe(`daily_limit_released:${releasedAt.getTime()}:network`);
    expect(parseDailyLimitReleasedCode(dailyLimitReleasedCode(releasedAt, "network"))).toEqual({ releasedAt, failureCode: "network" });
    expect(parseDailyLimitReleasedCode(dailyLimitReleasedCode(releasedAt))).toEqual({ releasedAt, failureCode: null });
    for (const other of [null, "network", "daily_limit_released", "daily_limit_released:abc", "daily_limit_deferred"]) {
      expect(parseDailyLimitReleasedCode(other), String(other)).toBeNull();
    }
    const nextAttemptAt = new Date("2026-12-07T16:00:00.000Z");
    // Deferred: released at its next attempt; released: the carried time; otherwise never held.
    expect(dailyLimitReleaseTime("daily_limit_deferred:network", nextAttemptAt)).toEqual(nextAttemptAt);
    expect(dailyLimitReleaseTime(dailyLimitReleasedCode(releasedAt, "network"), nextAttemptAt)).toEqual(releasedAt);
    expect(dailyLimitReleaseTime("network", nextAttemptAt)).toBeNull();
    expect(underlyingDeliveryErrorCode(dailyLimitReleasedCode(releasedAt, "provider_rejected"))).toBe("provider_rejected");
    expect(underlyingDeliveryErrorCode(dailyLimitReleasedCode(releasedAt))).toBeNull();
    expect(underlyingDeliveryErrorCode(`daily_limit_deferred:${dailyLimitReleasedCode(releasedAt, "network")}`)).toBe("network");
    expect(underlyingDeliveryErrorCode("internal")).toBe("internal");
    // Not a deferral marker: released mail is fresh mail again.
    expect(isDailyLimitDeferredCode(dailyLimitReleasedCode(releasedAt))).toBe(false);
  });
});

describe("dispatch time budget (review M2)", () => {
  it("leaves the later passes their time before the sequence work's start cutoff", () => {
    // Budget + the last provider call it may start + the LINE, learner
    // notification, repair and purge passes = the sequence start cutoff.
    expect(EMAIL_DELIVERY_DISPATCH_ROUTE_BUDGET_MS + EMAIL_PROVIDER_CALL_MAX_MS + EMAIL_DELIVERY_FOLLOWING_PASSES_RESERVE_MS)
      .toBe(EMAIL_SEQUENCE_START_CUTOFF_MS);
    // Learner notifications stop at their own deadline, inside the reserve.
    expect(LEARNER_NOTIFICATION_JOB_LIMITS.deadlineMs).toBeLessThan(EMAIL_DELIVERY_FOLLOWING_PASSES_RESERVE_MS);
    // The batch limit is not part of the sum: any EMAIL_DELIVERY_BATCH_LIMIT ends at the same deadline.
    const startedAt = 5_000_000;
    expect(emailDeliveryDispatchDeadline(startedAt, startedAt + 1_000)).toBe(startedAt + EMAIL_DELIVERY_DISPATCH_ROUTE_BUDGET_MS);
  });

  it("ends the pass at the route budget, but always leaves the minimum window", () => {
    const startedAt = 1_000_000;
    expect(emailDeliveryDispatchDeadline(startedAt, startedAt + 2_000)).toBe(startedAt + EMAIL_DELIVERY_DISPATCH_ROUTE_BUDGET_MS);
    expect(emailDeliveryDispatchDeadline(startedAt, startedAt + 60_000)).toBe(startedAt + 60_000 + EMAIL_DELIVERY_DISPATCH_MIN_WINDOW_MS);
    // Worst case stays far inside the route's maxDuration (300 s) plus one 10 s provider call.
    expect(emailDeliveryDispatchDeadline(startedAt, startedAt + 60_000) + 10_000 - startedAt).toBeLessThan(300_000);
  });
});

describe("Taiwan calendar day", () => {
  it("starts at 00:00 Taiwan time (16:00 UTC the day before)", () => {
    expect(taipeiDayWindow(new Date("2026-08-10T15:59:59.999Z"))).toEqual({
      start: new Date("2026-08-09T16:00:00.000Z"),
      end: new Date("2026-08-10T16:00:00.000Z"),
    });
    expect(taipeiDayWindow(new Date("2026-08-10T16:00:00.000Z"))).toEqual({
      start: new Date("2026-08-10T16:00:00.000Z"),
      end: new Date("2026-08-11T16:00:00.000Z"),
    });
  });

  it("binds usage and deferral counts to one vendor", () => {
    const now = new Date("2026-08-10T03:00:00.000Z");
    expect(dailyUsageWhere("vendor-a", now)).toEqual({
      vendorId: "vendor-a",
      OR: [
        { status: { in: ["sent", "delivered", "delivery_delayed", "bounced", "complained", "provider_failed", "provider_suppressed"] }, sentAt: { gte: new Date("2026-08-09T16:00:00.000Z"), lt: new Date("2026-08-10T16:00:00.000Z") } },
        { status: "sending" },
      ],
    });
    expect(dailyLimitDeferredWhere("vendor-a")).toEqual({
      vendorId: "vendor-a",
      status: { in: ["queued", "failed"] },
      lastErrorCode: { startsWith: EMAIL_DAILY_LIMIT_DEFERRED_CODE },
    });
    expect(dailyLimitSkippedTodayWhere("vendor-a", now)).toEqual({
      vendorId: "vendor-a",
      status: "suppressed",
      lastErrorCode: EMAIL_DAILY_LIMIT_SKIPPED_CODE,
      updatedAt: { gte: new Date("2026-08-09T16:00:00.000Z"), lt: new Date("2026-08-10T16:00:00.000Z") },
    });
  });

  it("loads the merchant's usage with the current policy", async () => {
    const now = new Date("2026-08-10T03:00:00.000Z");
    const count = vi.fn().mockResolvedValueOnce(42).mockResolvedValueOnce(3).mockResolvedValueOnce(2);
    await expect(loadEmailDailyUsage({ emailDelivery: { count } } as never, "vendor-a", now, { limit: 100, enforced: true }))
      .resolves.toEqual({ usedToday: 42, limit: 100, enforced: true, deferred: 3, skippedToday: 2 });
    expect(count).toHaveBeenNthCalledWith(1, { where: dailyUsageWhere("vendor-a", now) });
    expect(count).toHaveBeenNthCalledWith(2, { where: dailyLimitDeferredWhere("vendor-a") });
    expect(count).toHaveBeenNthCalledWith(3, { where: dailyLimitSkippedTodayWhere("vendor-a", now) });
  });

  it("hides the placeholder limit while the limit is not enforced (review m5)", async () => {
    const count = vi.fn().mockResolvedValue(0);
    await expect(loadEmailDailyUsage({ emailDelivery: { count } } as never, "vendor-a", new Date(), { limit: 1000, enforced: false }))
      .resolves.toMatchObject({ limit: null, enforced: false });
  });
});
