import fs from "node:fs";
import { describe, expect, it } from "vitest";
import {
  describeEmailDeliveryError,
  describeEmailDeliveryReason,
  EMAIL_DELIVERY_DESCRIBED_CODES,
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
  "recipient_verification_limit",
  "recipient_blacklisted",
  "config_superseded",
  "config_not_deliverable",
  "cutover_superseded",
  "reconciliation_cancelled",
  "verification_superseded",
  "schedule_superseded",
  "lifecycle_superseded",
  "session_cancelled",
  "session_changed",
  "sequence_superseded",
  "sequence_recipient_purchased",
  "automation_recipient_purchased",
  "automation_step_superseded",
  "daily_limit_deferred",
  "daily_limit_skipped",
  // A22-02: the monthly limit of the vendor's plan.
  "monthly_limit_deferred",
  "monthly_limit_resumed",
  "monthly_limit_expired",
  // WO-D4: written by the e-mail provider webhook (src/lib/email-provider-events.ts).
  "provider_delivery_delayed",
  "provider_bounced_temporary",
  "provider_bounced_permanent",
  "provider_complained",
  // A9-05: the provider could not send it, or skipped an address on its own list.
  "provider_failed",
  "provider_suppressed",
];

/** Normal outcomes: nothing went wrong, so they are not shown as red errors (review m3). */
const NORMAL_OUTCOMES = [
  "recipient_suppressed",
  "recipient_blacklisted",
  "config_superseded",
  "config_not_deliverable",
  "cutover_superseded",
  "reconciliation_cancelled",
  "verification_superseded",
  "schedule_superseded",
  "lifecycle_superseded",
  "session_cancelled",
  "session_changed",
  "sequence_superseded",
  "sequence_recipient_purchased",
  "automation_recipient_purchased",
  "automation_step_superseded",
];

describe("describeEmailDeliveryError", () => {
  it("returns nothing when there is no error", () => {
    expect(describeEmailDeliveryError(null)).toBeNull();
    expect(describeEmailDeliveryError(undefined)).toBeNull();
    expect(describeEmailDeliveryError("")).toBeNull();
    expect(describeEmailDeliveryReason(null)).toBeNull();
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
    expect([...EMAIL_DELIVERY_DESCRIBED_CODES].sort()).toEqual([...KNOWN_CODES].sort());
  });

  it("covers every code written to EmailDelivery.lastErrorCode in the code base", () => {
    // Literal codes in the files that write EmailDelivery rows, plus the codes
    // that reach lastErrorCode through a variable (provider failures, the
    // fixed-session reasons, the superseded-code helpers, the daily limit).
    const files = [
      "src/lib/email-delivery.ts",
      "src/lib/live-notification-delivery.ts",
      "src/lib/live-notification-rules.ts",
      "src/lib/live-reminder-reconciliation.ts",
      "src/app/api/email/unsubscribe/route.ts",
    ];
    // Written by the same files to other tables (reconciliation jobs).
    const otherTables = new Set(["stale_lease_recovered"]);
    const written = new Set<string>();
    for (const file of files) {
      for (const match of fs.readFileSync(file, "utf8").matchAll(/lastErrorCode: "([a-z_]+)"/gu)) {
        if (!otherTables.has(match[1]!)) written.add(match[1]!);
      }
    }
    const viaVariables = [
      "configuration", "network", "provider_rejected", "invalid_response", "internal",
      "recipient_blacklisted", "verification_superseded", "sequence_superseded", "automation_step_superseded",
      "sequence_recipient_purchased", "automation_recipient_purchased", "session_cancelled", "session_changed", "daily_limit_deferred", "daily_limit_skipped",
      "monthly_limit_deferred", "monthly_limit_expired",
      // WO-D4: the provider webhook writes these through constants.
      "provider_delivery_delayed", "provider_bounced_temporary", "provider_bounced_permanent", "provider_complained",
      "provider_failed", "provider_suppressed",
      // A7-02: the per-mailbox cap on registration verification e-mails.
      "recipient_verification_limit",
    ];
    for (const code of [...written, ...viaVariables]) {
      expect(EMAIL_DELIVERY_DESCRIBED_CODES, code).toContain(code);
    }
    expect(written.size).toBeGreaterThan(5);
  });

  it("covers every exported *_SUPERSEDED_CODE constant in src/lib (review R-m5)", () => {
    // New stop reasons (for example B5's automation_recipient_purchased) are
    // exported constants that reach lastErrorCode through a variable.
    const constants = new Set<string>();
    for (const name of fs.readdirSync("src/lib")) {
      if (!name.endsWith(".ts") || name.includes(".test.")) continue;
      for (const match of fs.readFileSync(`src/lib/${name}`, "utf8").matchAll(/export const [A-Z_]+_SUPERSEDED_CODE = "([a-z_]+)"/gu)) {
        constants.add(match[1]!);
      }
    }
    expect(constants).toContain("sequence_recipient_purchased");
    expect(constants).toContain("automation_recipient_purchased");
    for (const code of constants) expect(EMAIL_DELIVERY_DESCRIBED_CODES, code).toContain(code);
  });

  it("asks the merchant to contact support for an unknown code instead of showing it", () => {
    expect(describeEmailDeliveryError("resend_quota_exceeded")).toBe("寄送服務回報錯誤，請聯絡客服。");
    expect(describeEmailDeliveryError("toString")).toBe(EMAIL_DELIVERY_UNKNOWN_ERROR_REASON);
    expect(describeEmailDeliveryError("__proto__")).toBe(EMAIL_DELIVERY_UNKNOWN_ERROR_REASON);
    expect(describeEmailDeliveryReason("resend_quota_exceeded")?.tone).toBe("error");
  });

  it("shows normal outcomes in a neutral tone, not as errors (review m3)", () => {
    for (const code of NORMAL_OUTCOMES) expect(describeEmailDeliveryReason(code)?.tone, code).toBe("neutral");
    for (const code of ["network", "provider_rejected", "internal", "configuration"]) {
      expect(describeEmailDeliveryReason(code)?.tone, code).toBe("error");
    }
    expect(describeEmailDeliveryError("session_cancelled")).toBe("場次已取消，舊提醒不會寄送。");
    expect(describeEmailDeliveryError("session_changed")).toBe("學員已改報其他場次，舊提醒不會寄送。");
  });

  it("describes a daily-limit deferral as a later send, not a failure", () => {
    expect(isDailyLimitDeferral("daily_limit_deferred")).toBe(true);
    expect(isDailyLimitDeferral("daily_limit_deferred:network")).toBe(true);
    expect(isDailyLimitDeferral("network")).toBe(false);
    expect(isDailyLimitDeferral(null)).toBe(false);
    const reason = describeEmailDeliveryReason("daily_limit_deferred");
    expect(reason?.tone).toBe("info");
    expect(reason?.text).toContain("預計處理");
    expect(reason?.text).toContain("不算寄送失敗");
    expect(reason?.earlier).toBeUndefined();
  });

  it("keeps the earlier failure reason of a deferred delivery (review m4)", () => {
    const reason = describeEmailDeliveryReason("daily_limit_deferred:network");
    expect(reason?.tone).toBe("info");
    expect(reason?.earlier).toEqual({ text: "寄送服務連線暫時失敗，系統會自動重試。", tone: "error" });
    // An unknown earlier code is never shown raw.
    expect(describeEmailDeliveryReason("daily_limit_deferred:resend_quota")?.earlier?.text).toBe(EMAIL_DELIVERY_UNKNOWN_ERROR_REASON);
  });

  it("shows only the failure a released delayed-step e-mail carries after its release marker (review R-m1)", () => {
    const releasedAt = new Date("2026-12-06T16:00:00.000Z").getTime();
    expect(describeEmailDeliveryReason(`daily_limit_released:${releasedAt}`)).toBeNull();
    expect(describeEmailDeliveryReason(`daily_limit_released:${releasedAt}:network`)).toEqual({ text: "寄送服務連線暫時失敗，系統會自動重試。", tone: "error" });
    expect(describeEmailDeliveryError(`daily_limit_released:${releasedAt}:stale_delivery_lease`)).toBe("先前的寄送工作中斷，系統已回收並準備重試。");
    // Deferred again after a failed retry: the earlier failure, never the marker.
    expect(describeEmailDeliveryReason(`daily_limit_deferred:daily_limit_released:${releasedAt}:network`)?.earlier?.text).toBe("寄送服務連線暫時失敗，系統會自動重試。");
  });

  it("explains mail the plan's monthly limit holds or ended, never the markers (A22-02)", () => {
    const held = describeEmailDeliveryReason("monthly_limit_deferred:1773111600000");
    expect(held).toEqual({ text: "本月寄信量已達方案上限，這封行銷信暫停寄送；下個月或改用較高的方案後會自動寄出，暫停超過 7 天就不再寄。", tone: "info" });
    expect(describeEmailDeliveryReason("monthly_limit_deferred:1773111600000:network")).toEqual({
      ...held,
      earlier: { text: "寄送服務連線暫時失敗，系統會自動重試。", tone: "error" },
    });
    expect(describeEmailDeliveryReason("monthly_limit_expired")).toEqual({ text: "本月寄信量已達方案上限，這封行銷信暫停超過 7 天，不會再寄出。", tone: "warning" });
    expect(describeEmailDeliveryReason("monthly_limit_released:1773198000000:1773111600000")).toBeNull();
    // Recheck NIT-N3: let go and waiting its turn, with no requeue button: say so, and keep an earlier failure apart.
    const resumed = { text: "本月寄信量已有空間，這封行銷信已解除暫停，正在排隊，會自動寄出。", tone: "info" };
    expect(describeEmailDeliveryReason("monthly_limit_resumed:1773111600000")).toEqual(resumed);
    expect(describeEmailDeliveryReason("monthly_limit_resumed:1773111600000:network")).toEqual({ ...resumed, earlier: { text: "寄送服務連線暫時失敗，系統會自動重試。", tone: "error" } });
    expect(describeEmailDeliveryReason("monthly_limit_released:1773198000000:1773111600000:network")?.text).toContain("連線暫時失敗");
    // Moved on by the daily limit: the daily explanation, and no earlier failure while there is none.
    const daily = describeEmailDeliveryReason("daily_limit_deferred:monthly_limit_deferred:1773111600000");
    expect(daily?.text).toContain("今天的寄信量已達每日上限");
    expect(daily?.earlier).toBeUndefined();
  });

  it("explains a delayed automation step stopped by a purchase as a normal outcome (B5)", () => {
    expect(describeEmailDeliveryReason("automation_recipient_purchased")).toEqual({
      text: "收件者報名後已在你這裡買了商品，這條自動化規則設定了「購買即停止」，所以這封和之後的延遲步驟都不會寄送。",
      tone: "neutral",
    });
  });

  it("says a reminder was not sent because of the daily limit, not that it was replaced (review M1)", () => {
    const reason = describeEmailDeliveryReason("daily_limit_skipped");
    expect(reason?.tone).toBe("warning");
    expect(reason?.text).toContain("因每日上限未寄出");
    expect(reason?.text).not.toContain("取代");
  });
});

describe("provider delivery reports (WO-D4)", () => {
  it("tells the merchant a hard bounce or complaint stops further mail, and a soft bounce does not", () => {
    for (const code of ["provider_bounced_permanent", "provider_complained"]) {
      expect(describeEmailDeliveryReason(code)).toMatchObject({ tone: "error" });
      expect(describeEmailDeliveryError(code)).toContain("之後不會再寄到這個地址");
    }
    expect(describeEmailDeliveryReason("provider_bounced_temporary")).toMatchObject({ tone: "warning" });
    expect(describeEmailDeliveryError("provider_bounced_temporary")).toContain("之後的信仍會照常寄出");
    expect(describeEmailDeliveryError("provider_bounced_temporary")).not.toContain("不會再寄");
    expect(describeEmailDeliveryReason("provider_delivery_delayed")).toMatchObject({ tone: "info" });
  });

  it("explains a provider failure or skip in plain words, without promising a stop list or naming the provider (A9-05)", () => {
    for (const code of ["provider_failed", "provider_suppressed"]) {
      expect(describeEmailDeliveryReason(code)).toMatchObject({ tone: "error" });
      const text = describeEmailDeliveryError(code)!;
      expect(text).not.toContain(code);
      expect(text).not.toMatch(/resend/i);
      expect(text).not.toContain("之後不會再寄");
    }
  });

  it("does not call every stopped address an unsubscribe (review m3)", () => {
    const text = describeEmailDeliveryError("recipient_suppressed");
    expect(text).not.toContain("已退訂");
    for (const reason of ["退訂", "退信", "垃圾信"]) expect(text).toContain(reason);
  });
});
