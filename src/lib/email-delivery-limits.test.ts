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
  isLimitDeferredCode,
  limitReleaseAtClaim,
  limitReleasedCode,
  loadEmailMonthlyUsage,
  monthlyLimitDeferredCode,
  monthlyLimitHeldSince,
  MonthlyEmailUsageRound,
  nextMonthlyLimitCheck,
  parseLimitReleasedCode,
  utcMonthWindow,
  isMonthlyLimitHeldCode,
  isMonthlyLimitResumedCode,
  monthlyLimitResumedCode,
  vendorMonthlyEmailLimit,
  vendorsAtMonthlyEmailLimit,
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

describe("monthly e-mail limit of the plan (A22-02)", () => {
  const since = new Date("2026-03-10T03:00:00.000Z");
  const now = new Date("2026-03-12T09:00:00.000Z");
  const held = `monthly_limit_deferred:${since.getTime()}`;

  it("uses UTC months, and looks again at the next UTC day so a new month is never missed", () => {
    expect(utcMonthWindow(new Date("2026-12-31T23:59:59.999Z"))).toEqual({ start: new Date("2026-12-01T00:00:00.000Z"), end: new Date("2027-01-01T00:00:00.000Z") });
    expect(utcMonthWindow(new Date("2027-01-01T00:00:00.000Z"))).toEqual({ start: new Date("2027-01-01T00:00:00.000Z"), end: new Date("2027-02-01T00:00:00.000Z") });
    expect(nextMonthlyLimitCheck(new Date("2026-02-28T16:00:00.000Z"))).toEqual(new Date("2026-03-01T00:00:00.000Z"));
    expect(nextMonthlyLimitCheck(new Date("2026-03-01T00:00:00.000Z"))).toEqual(new Date("2026-03-02T00:00:00.000Z"));
  });

  it("keeps the first hold and the last failure through every marker", () => {
    expect(monthlyLimitDeferredCode(null, since)).toBe(held);
    expect(monthlyLimitDeferredCode("network", since)).toBe(`${held}:network`);
    expect(monthlyLimitDeferredCode(`daily_limit_deferred:daily_limit_released:5:network`, since)).toBe(`${held}:network`);
    for (const code of [held, `daily_limit_deferred:${held}`, `monthly_limit_released:${now.getTime()}:${since.getTime()}`]) {
      expect(monthlyLimitHeldSince(code)).toEqual(since);
      expect(monthlyLimitDeferredCode(code, now)).toBe(held);
      expect(monthlyLimitDeferredCode(`${code}:network`, now)).toBe(`${held}:network`);
      expect(underlyingDeliveryErrorCode(code)).toBeNull();
      expect(underlyingDeliveryErrorCode(`${code}:network`)).toBe("network");
    }
    for (const code of [null, "network", "daily_limit_deferred:network", "monthly_limit_expired", "monthly_limit_deferred"]) expect(monthlyLimitHeldSince(code)).toBeNull();
    expect([held, `daily_limit_deferred:${held}`, "daily_limit_deferred"].map(isLimitDeferredCode)).toEqual([true, true, true]);
    expect([null, "network", "monthly_limit_expired", `monthly_limit_released:1:${since.getTime()}`, "daily_limit_released:1"].map(isLimitDeferredCode)).toEqual([false, false, false, false, false]);
  });

  it("releases mail the monthly limit held at its claim, and mail only the daily limit held when it came due", () => {
    const due = new Date("2026-03-12T00:00:00.000Z");
    expect(limitReleaseAtClaim(held, due, now)).toEqual({ releasedAt: now, heldSince: since });
    expect(limitReleaseAtClaim(`daily_limit_deferred:${held}`, due, now)).toEqual({ releasedAt: now, heldSince: since });
    expect(limitReleaseAtClaim("daily_limit_deferred:network", due, now)).toEqual({ releasedAt: due, heldSince: null });
    expect(limitReleaseAtClaim("network", due, now)).toBeNull();
    // A retry keeps the times of its first release.
    for (const release of [{ releasedAt: due, heldSince: since }, { releasedAt: due, heldSince: null }]) {
      const code = limitReleasedCode(release, "network");
      expect(parseLimitReleasedCode(code)).toEqual(release);
      expect(limitReleaseAtClaim(code, now, now)).toEqual(release);
    }
    expect(limitReleasedCode({ releasedAt: due, heldSince: null }, "network")).toBe(dailyLimitReleasedCode(due, "network"));
  });

  it("adds up the month once per round and vendor, then only counts the last minutes; the plan is read once", async () => {
    const count = vi.fn().mockResolvedValueOnce(9_000).mockResolvedValueOnce(3).mockResolvedValueOnce(4).mockResolvedValueOnce(5).mockResolvedValue(0);
    const findFirst = vi.fn().mockResolvedValue({ plan: { includedEmails: 10_000 } });
    const database = { emailDelivery: { count }, vendorSubscription: { findFirst } } as never;
    const round = new MonthlyEmailUsageRound();
    await expect(round.used(database, "vendor-a", now)).resolves.toBe(9_003);
    await expect(round.used(database, "vendor-a", new Date(now.getTime() + 60_000))).resolves.toBe(9_004);
    const until = new Date("2026-03-12T08:50:00.000Z");
    expect(count.mock.calls.map(([args]) => args.where.sentAt ?? args.where.OR[0].sentAt)).toEqual([
      { gte: new Date("2026-03-01T00:00:00.000Z"), lt: until },
      { gte: until, lt: new Date("2026-04-01T00:00:00.000Z") },
      { gte: until, lt: new Date("2026-04-01T00:00:00.000Z") },
    ]);
    expect(count.mock.calls.every(([args]) => args.where.vendorId === "vendor-a")).toBe(true);
    // A round that runs into a new month starts over.
    await expect(round.used(database, "vendor-a", new Date("2026-04-01T00:00:00.000Z"))).resolves.toBe(5);
    expect(count.mock.calls[3]![0].where.sentAt).toEqual({ gte: new Date("2026-04-01T00:00:00.000Z"), lt: new Date("2026-04-01T00:00:00.000Z") });

    await expect(round.limit(database, "vendor-a")).resolves.toBe(10_000);
    await expect(round.limit(database, "vendor-a")).resolves.toBe(10_000);
    expect(findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { vendorId: "vendor-a", status: "active" },
      orderBy: [{ startedAt: "desc" }, { createdAt: "desc" }],
      select: { plan: { select: { includedEmails: true } } },
    });
  });

  it("reports no limit for a vendor that never had a plan, and the last plan's for one whose plan stopped (review MINOR-3)", async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const database = { emailDelivery: { count: vi.fn().mockResolvedValue(6) }, vendorSubscription: { findFirst } } as never;
    await expect(loadEmailMonthlyUsage(database, "vendor-a", now)).resolves.toEqual({ used: 12, limit: 0 });
    expect(findFirst.mock.calls.map(([args]) => args.where)).toEqual([
      { vendorId: "vendor-a", status: "active" },
      { vendorId: "vendor-a", status: { in: ["ended", "payment_refunded"] } },
    ]);
    findFirst.mockReset().mockResolvedValueOnce(null).mockResolvedValueOnce({ plan: { includedEmails: 10_000 } });
    await expect(vendorMonthlyEmailLimit(database, "vendor-a")).resolves.toBe(10_000);
  });

  it("finds the vendors of a delayed-step round that used their whole month, in two reads (review MAJOR-1)", async () => {
    const findMany = vi.fn().mockResolvedValue([
      { vendorId: "lapsed", status: "ended", plan: { includedEmails: 5 } },
      { vendorId: "full", status: "ended", plan: { includedEmails: 1 } },
      { vendorId: "full", status: "active", plan: { includedEmails: 3 } },
      { vendorId: "room", status: "active", plan: { includedEmails: 10 } },
      { vendorId: "unlimited", status: "active", plan: { includedEmails: 0 } },
    ]);
    const groupBy = vi.fn().mockResolvedValue([
      { vendorId: "full", _count: { _all: 3 } },
      { vendorId: "lapsed", _count: { _all: 5 } },
      { vendorId: "room", _count: { _all: 9 } },
    ]);
    const database = { vendorSubscription: { findMany }, emailDelivery: { groupBy } } as never;
    await expect(vendorsAtMonthlyEmailLimit(database, ["full", "lapsed", "room", "unlimited", "none"], now)).resolves.toEqual(new Set(["full", "lapsed"]));
    expect(findMany.mock.calls[0]![0].where).toEqual({ vendorId: { in: ["full", "lapsed", "room", "unlimited", "none"] }, status: { in: ["active", "ended", "payment_refunded"] } });
    // Only vendors with a limit are counted, in this UTC month.
    expect(groupBy.mock.calls[0]![0].where).toMatchObject({ vendorId: { in: ["full", "room", "lapsed"] } });
    expect(groupBy.mock.calls[0]![0].where.OR[0].sentAt).toEqual({ gte: new Date("2026-03-01T00:00:00.000Z"), lt: new Date("2026-04-01T00:00:00.000Z") });
    await expect(vendorsAtMonthlyEmailLimit(database, [], now)).resolves.toEqual(new Set());
    expect(findMany).toHaveBeenCalledOnce();
  });

  it("tells mail the monthly limit still holds from mail it released", () => {
    for (const code of [held, `${held}:network`, `daily_limit_deferred:${held}`]) expect(isMonthlyLimitHeldCode(code), code).toBe(true);
    for (const code of [null, "daily_limit_deferred", "daily_limit_deferred:network", `monthly_limit_released:1:${since.getTime()}`, `daily_limit_deferred:monthly_limit_released:1:${since.getTime()}`, `monthly_limit_resumed:${since.getTime()}`, `daily_limit_deferred:monthly_limit_resumed:${since.getTime()}`, "monthly_limit_expired"]) {
      expect(isMonthlyLimitHeldCode(code), String(code)).toBe(false);
    }
    // Let go but not claimed: not waiting for the limit, released at its claim, still counted from the first hold.
    const resumed = monthlyLimitResumedCode(`${held}:network`, since);
    expect(resumed).toBe(`monthly_limit_resumed:${since.getTime()}:network`);
    expect([isMonthlyLimitResumedCode(resumed), isLimitDeferredCode(resumed), monthlyLimitHeldSince(resumed), underlyingDeliveryErrorCode(resumed)]).toEqual([true, false, since, "network"]);
    expect(parseLimitReleasedCode(resumed)).toBeNull();
    expect(limitReleaseAtClaim(resumed, now, now)).toEqual({ releasedAt: now, heldSince: since });
    expect(monthlyLimitDeferredCode(resumed, now)).toBe(`${held}:network`);
  });
});
