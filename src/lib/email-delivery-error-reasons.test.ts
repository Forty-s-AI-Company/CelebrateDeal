import { describe, expect, it } from "vitest";
import {
  describeEmailDeliveryError,
  EMAIL_DELIVERY_UNKNOWN_ERROR_REASON,
  isDailyLimitDeferral,
} from "@/lib/email-delivery-error-reasons";

const KNOWN_CODES = [
  "configuration",
  "network",
  "provider_rejected",
  "invalid_response",
  "internal",
  "stale_delivery_lease",
  "recipient_suppressed",
  "recipient_blacklisted",
  "config_superseded",
  "config_not_deliverable",
  "cutover_superseded",
  "reconciliation_cancelled",
  "verification_superseded",
  "schedule_superseded",
  "lifecycle_superseded",
  "sequence_superseded",
  "sequence_recipient_purchased",
  "automation_step_superseded",
  "daily_limit_deferred",
];

describe("describeEmailDeliveryError", () => {
  it("returns nothing when there is no error", () => {
    expect(describeEmailDeliveryError(null)).toBeNull();
    expect(describeEmailDeliveryError(undefined)).toBeNull();
    expect(describeEmailDeliveryError("")).toBeNull();
  });

  it("explains every code the delivery pipeline writes in plain words, without the code or a provider name", () => {
    for (const code of KNOWN_CODES) {
      const reason = describeEmailDeliveryError(code);
      expect(reason, code).toBeTruthy();
      expect(reason).not.toBe(EMAIL_DELIVERY_UNKNOWN_ERROR_REASON);
      expect(reason).not.toContain(code);
      expect(reason).not.toMatch(/resend/iu);
      expect(reason).not.toMatch(/[a-z]+_[a-z]+/u);
    }
    expect(describeEmailDeliveryError("network")).toBe("寄送服務連線暫時失敗，系統會自動重試。");
  });

  it("asks the merchant to contact support for an unknown code instead of showing it", () => {
    expect(describeEmailDeliveryError("resend_quota_exceeded")).toBe("寄送服務回報錯誤，請聯絡客服。");
    expect(describeEmailDeliveryError("toString")).toBe(EMAIL_DELIVERY_UNKNOWN_ERROR_REASON);
    expect(describeEmailDeliveryError("__proto__")).toBe(EMAIL_DELIVERY_UNKNOWN_ERROR_REASON);
  });

  it("describes a daily-limit deferral as a next-day send, not a failure", () => {
    expect(isDailyLimitDeferral("daily_limit_deferred")).toBe(true);
    expect(isDailyLimitDeferral("network")).toBe(false);
    expect(isDailyLimitDeferral(null)).toBe(false);
    expect(describeEmailDeliveryError("daily_limit_deferred")).toContain("明天");
    expect(describeEmailDeliveryError("daily_limit_deferred")).toContain("不算寄送失敗");
  });
});
