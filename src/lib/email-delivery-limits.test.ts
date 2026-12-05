import { describe, expect, it, vi } from "vitest";
import {
  dailyLimitDeferredWhere,
  dailyUsageWhere,
  EMAIL_DAILY_LIMIT_DEFERRED_CODE,
  EMAIL_DAILY_LIMIT_PER_VENDOR_DEFAULT,
  EMAIL_DELIVERY_BATCH_LIMIT_DEFAULT,
  EMAIL_DELIVERY_DISPATCH_MIN_WINDOW_MS,
  EMAIL_DELIVERY_DISPATCH_ROUTE_BUDGET_MS,
  emailDailyLimitPolicy,
  emailDeliveryBatchLimit,
  emailDeliveryDispatchDeadline,
  isDailyLimitDeferrable,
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

  it("never defers sign-in, verification, sequence or delayed automation mail", () => {
    for (const trigger of ["form_submission_verification", "student_portal_magic_link", "sequence_email", "automation_step"]) {
      expect(isDailyLimitDeferrable(trigger)).toBe(false);
    }
    for (const trigger of ["registration_confirmed", "live_reminder", "post_live_followup", "automation", "fixed_session_cancelled"]) {
      expect(isDailyLimitDeferrable(trigger)).toBe(true);
    }
  });
});

describe("dispatch time budget", () => {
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
        { status: "sent", sentAt: { gte: new Date("2026-08-09T16:00:00.000Z"), lt: new Date("2026-08-10T16:00:00.000Z") } },
        { status: "sending" },
      ],
    });
    expect(dailyLimitDeferredWhere("vendor-a")).toEqual({
      vendorId: "vendor-a",
      status: { in: ["queued", "failed"] },
      lastErrorCode: EMAIL_DAILY_LIMIT_DEFERRED_CODE,
    });
  });

  it("loads the merchant's usage with the current policy", async () => {
    const now = new Date("2026-08-10T03:00:00.000Z");
    const count = vi.fn().mockResolvedValueOnce(42).mockResolvedValueOnce(3);
    await expect(loadEmailDailyUsage({ emailDelivery: { count } } as never, "vendor-a", now, { limit: 100, enforced: true }))
      .resolves.toEqual({ usedToday: 42, limit: 100, enforced: true, deferred: 3 });
    expect(count).toHaveBeenNthCalledWith(1, { where: dailyUsageWhere("vendor-a", now) });
    expect(count).toHaveBeenNthCalledWith(2, { where: dailyLimitDeferredWhere("vendor-a") });
  });
});
