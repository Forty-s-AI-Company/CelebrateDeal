import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  enqueueLineNotification: vi.fn(),
  buildAutomationLineMessage: vi.fn((input) => ({ type: "text", text: input.message })),
  stableLineIdempotencyKey: vi.fn((parts: Array<string | number>) => parts.join(":")),
  getDb: vi.fn(),
  scheduleImmediateEmailDispatch: vi.fn(),
  captureOperationalError: vi.fn(),
}));

// The real isExplicitLocalE2eRuntime (#673 MINOR-1 reads it); only the canonical URL is fixed.
vi.mock("@/lib/app-url", async (original) => ({ ...(await original<typeof import("@/lib/app-url")>()), getCanonicalAppUrl: () => "https://app.example.test" }));
vi.mock("@/lib/db", () => ({ getDb: mocks.getDb }));
vi.mock("@/lib/email-delivery-immediate", () => ({ scheduleImmediateEmailDispatch: mocks.scheduleImmediateEmailDispatch }));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.captureOperationalError }));
vi.mock("@/lib/line-notification", () => ({
  enqueueLineNotification: mocks.enqueueLineNotification,
  buildAutomationLineMessage: mocks.buildAutomationLineMessage,
  stableLineIdempotencyKey: mocks.stableLineIdempotencyKey,
}));

import { createHmac } from "node:crypto";
import { DERIVED_KEY_ROTATIONS, legacyDerivedKeyUseCount, resetLegacyDerivedKeyUseCounts, signWithRotation } from "@/lib/derived-key-rotation";
import { hashInteractionBearer } from "@/lib/live-interaction";
import { deriveSensitiveDataKey } from "@/lib/sensitive-data";
import { revealEmailDeliveryPayload, verifyEmailUnsubscribeToken } from "@/lib/email-delivery-pii";
import { AUTOMATION_BUTTON_URL_ERROR_MESSAGE, AUTOMATION_RECIPES, AUTOMATION_TRIGGERS, AVAILABLE_AUTOMATION_RECIPES, AVAILABLE_AUTOMATION_TRIGGERS, automationExecutionNotes, isAvailableAutomationTrigger, automationConditionMatches, isSafeNewAutomationButtonUrl, automationCustomerKeyHash, dispatchAutomationEvent as dispatchAutomationEventOnDb, DEFERRABLE_AUTOMATION_TRIGGERS, deferrableAutomationEventId, deferrableExecutionIdempotencyKey, isDeferrableAutomationTrigger, DELAYED_STEP_AUTOMATION_TRIGGERS, automationTriggerSupportsDelayedSteps, delayedStepSubjectType, dryRunAutomationRule, renderAutomationEmailBody, availableAutomationTriggersForVendor, automationReplayOpen, formNoShowWebinarUrl, isAutomationTriggerAvailableForVendor, isAutomationRuleRunnableForVendor, automationTriggerBetaFeature, watchProgressRulePercent, watchDurationRuleMinutes, isWatchDurationMinutes, WATCH_DURATION_MINUTE_OPTIONS, WATCH_DURATION_DETECTION_NOTE, maskAutomationTarget, materializeAutomationRecipe, parseAutomationRule } from "@/lib/automation-workflow";

/**
 * A2-08: the execution claim of a request-path trigger runs in its own short
 * transaction (lock_timeout). These mocks have no transaction: it runs the
 * callback on the mock itself, so every write still lands on the same spies.
 */
function withClaimTransaction<T>(db: T): T {
  const target = db as Record<string, unknown>;
  if (!target || typeof target !== "object" || "$transaction" in target) return db;
  const tx = new Proxy(target, { get: (object, key) => (key === "$queryRaw" ? vi.fn().mockResolvedValue([]) : object[key as string]) });
  Object.assign(target, { $transaction: vi.fn(async (fn: (client: unknown) => unknown) => fn(tx)) });
  return db;
}

const dispatchAutomationEvent: typeof dispatchAutomationEventOnDb = (db, ...rest) => dispatchAutomationEventOnDb(withClaimTransaction(db), ...rest);

// The legacy voucher bearer key stops at 2027-01-01 00:00 Taiwan time
// (derived-key-purposes.ts). Tests that need it either side of that instant pin
// Date, so they do not depend on the day they run.
const LAST_INSTANT_OF_LEGACY_VOUCHER_KEY = new Date("2026-12-31T15:59:59.999Z");
const LEGACY_VOUCHER_KEY_RETIRED = new Date("2026-12-31T16:00:00.000Z");

function pinClock(now: Date) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
}

const event = {
  vendorId: "vendor-1",
  eventId: "event-1",
  trigger: "payment_paid" as const,
  subjectType: "buyer_order" as const,
  subjectId: "order-1",
  subjectKeyHash: "customer-hash",
  orderAmountCents: 12_000,
  currency: "TWD",
};

describe("smart automation workflow engine", () => {
  it("fails closed for an unscoped watch event before querying rules", async () => {
    const db = { automationRule: { findMany: vi.fn() } };
    await expect(dispatchAutomationEvent(db as never, { ...event, trigger: "viewer_watch_progress" })).resolves.toEqual([{ ruleId: "__scope__", status: "missing_live_scope" }]);
    expect(db.automationRule.findMany).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("CSRF_SECRET", "automation-workflow-test-secret-longer-than-32-bytes");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test");
    mocks.enqueueLineNotification.mockResolvedValue({ status: "queued", deliveryId: "delivery-1" });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("validates condition/action contracts and evaluates trigger-specific thresholds", () => {
    expect(AUTOMATION_TRIGGERS).toEqual(expect.arrayContaining(["form_registered", "consultation_booked", "consultation_no_show", "form_no_show", "webinar_attended_duration_gte"]));
    expect(parseAutomationRule({ id: "rule-1", condition: { type: "order_amount_gte", amountCents: 10_000 }, actions: [] })).toBeNull();
    expect(parseAutomationRule({
      id: "rule-1",
      condition: { type: "watch_seconds_gte", seconds: 300 },
      actions: [{ type: "add_customer_tag", tag: "高互動" }],
    })).not.toBeNull();
    expect(parseAutomationRule({
      id: "rule-1",
      condition: { type: "always" },
      actions: [{ type: "issue_repurchase_voucher", productId: "p1", discountType: "percentage", discountValue: 100, expiresInDays: 7 }],
    })).toBeNull();
    expect(automationConditionMatches({ type: "order_amount_gte", amountCents: 10_000 }, event)).toBe(true);
    expect(automationConditionMatches({ type: "watch_seconds_gte", seconds: 60 }, event)).toBe(false);
  });

  it("rejects phishing-looking LINE button URLs for new rules but keeps stored rules sendable", () => {
    for (const url of ["https://brand.example@evil.example", "https://user:pass@evil.example/", "https://:@evil.example", "https:///evil.example", "https:evil.example", "http://evil.example", "javascript:alert(1)"]) {
      expect(isSafeNewAutomationButtonUrl(url)).toBe(false);
    }
    for (const url of [null, undefined, "", "{{voucher_url}}", "{{consultation_url}}", "{{webinar_url}}", "https://shop.example/offer"]) {
      expect(isSafeNewAutomationButtonUrl(url)).toBe(true);
    }
    // A rule saved before the create-time check still parses at send time.
    expect(parseAutomationRule({
      id: "legacy-rule",
      condition: { type: "always" },
      actions: [{ type: "line_push", message: "舊規則", buttonLabel: "查看", buttonUrl: "https://brand.example@shop.example/offer" }],
    })).not.toBeNull();
    expect(AUTOMATION_BUTTON_URL_ERROR_MESSAGE).toContain("HTTPS");
  });

  it("materializes all four recipes and evaluates dry-runs without side effects", () => {
    expect(AUTOMATION_RECIPES).toHaveLength(4);
    expect(materializeAutomationRecipe("high_intent_chaser", "product-1")).toMatchObject({ trigger: "webinar_attended_duration_gte" });
    expect(materializeAutomationRecipe("vip_auto_tiering", "product-1")).toMatchObject({ condition: { amountCents: 3_000_000 } });
    expect(materializeAutomationRecipe("consultation_confirmer")).toMatchObject({ trigger: "consultation_booked" });
    expect(materializeAutomationRecipe("no_show_reactivation")).toMatchObject({ trigger: "form_no_show" });
    expect(dryRunAutomationRule({ condition: { type: "watch_seconds_gte_and_not_purchased", seconds: 1_800 }, actions: [{ type: "add_customer_tag", tag: "高意向" }] }, { ...event, trigger: "webinar_attended_duration_gte", watchSecondsTotal: 1_800, hasPurchased: false })).toMatchObject({ status: "would_dispatch", conditionMatched: true });
    expect(maskAutomationTarget("customer@example.com")).toBe("c***@example.com");
    expect(maskAutomationTarget("abcdefgh12345678")).toBe("abcd…5678");
    expect(automationCustomerKeyHash("vendor-1", " Buyer@Example.com ")).toBe(automationCustomerKeyHash("vendor-1", "buyer@example.com"));
    expect(automationCustomerKeyHash("vendor-2", "buyer@example.com")).not.toBe(automationCustomerKeyHash("vendor-1", "buyer@example.com"));
  });

  it("keeps vendor-wide rules for every event and admits a scoped rule only for its trusted funnel page", async () => {
    const db = { automationRule: { findMany: vi.fn().mockResolvedValue([]) } };

    await dispatchAutomationEvent(db as never, { ...event, trigger: "form_registered", subjectType: "buyer_registration", subjectId: "registration-1" });
    expect(db.automationRule.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ OR: [{ funnelPageId: null }] }),
    }));

    await dispatchAutomationEvent(db as never, { ...event, trigger: "form_registered", subjectType: "buyer_registration", subjectId: "registration-1", funnelPageId: "page-1" });
    expect(db.automationRule.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ OR: [{ funnelPageId: null }, { funnelPageId: "page-1" }] }),
    }));
  });

  it("limits the rules to those unchanged since an instant only when asked (the payment_paid catch-up)", async () => {
    const db = { automationRule: { findMany: vi.fn().mockResolvedValue([]) } };
    await dispatchAutomationEvent(db as never, event);
    expect(db.automationRule.findMany.mock.lastCall?.[0].where).not.toHaveProperty("updatedAt");
    const since = new Date("2026-11-17T00:00:00.000Z");
    await dispatchAutomationEvent(db as never, event, { rulesUnchangedSince: since });
    expect(db.automationRule.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ vendorId: event.vendorId, trigger: "payment_paid", isActive: true, updatedAt: { lte: since } }),
    }));
    expect(db.automationRule.findMany.mock.lastCall?.[0].where).not.toHaveProperty("id");
    await dispatchAutomationEvent(db as never, event, { onlyRuleIds: ["rule-2"] });
    expect(db.automationRule.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ vendorId: event.vendorId, isActive: true, id: { in: ["rule-2"] } }),
    }));
  });

  it("runs tag, voucher and LINE actions once and keeps bearer values out of logs", async () => {
    const update = vi.fn().mockResolvedValue({});
    const db = {
      automationRule: { findMany: vi.fn().mockResolvedValue([{
        id: "rule-1",
        createdAt: new Date(),
        condition: { type: "order_amount_gte", amountCents: 10_000 },
        actions: [
          { type: "add_customer_tag", tag: "VIP" },
          { type: "issue_repurchase_voucher", productId: "product-1", discountType: "fixed", discountValue: 1_000, expiresInDays: 7 },
          { type: "line_push", message: "謝謝購買，優惠券：{{voucher_url}}", buttonLabel: "立即使用", buttonUrl: "{{voucher_url}}" },
        ],
      }]) },
      automationExecutionLog: { create: vi.fn().mockResolvedValue({ id: "log-1" }), update },
      customerTagAssignment: { upsert: vi.fn().mockResolvedValue({}) },
      automationVoucherGrant: { create: vi.fn().mockResolvedValue({}) },
      product: { findFirst: vi.fn().mockResolvedValue({ id: "product-1", currency: "TWD" }) },
      lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };

    await expect(dispatchAutomationEvent(db as never, event)).resolves.toEqual([{ ruleId: "rule-1", status: "completed" }]);
    expect(db.customerTagAssignment.upsert).toHaveBeenCalledTimes(1);
    expect(db.automationVoucherGrant.create).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueLineNotification).toHaveBeenCalledWith(db, expect.objectContaining({ trigger: "automation" }));
    const completion = update.mock.calls.at(-1)?.[0].data;
    expect(completion.status).toBe("completed");
    expect(JSON.stringify(completion)).not.toContain("token=");
  });

  // A2-09: a LINE message that can never be sent is skipped with a fixed
  // reason, never thrown, so the rule completes and the actions after it run.
  describe("LINE actions that can never be sent", () => {
    function lineRule(actions: unknown[]) {
      const update = vi.fn().mockResolvedValue({});
      const db = {
        automationRule: { findMany: vi.fn().mockResolvedValue([{ id: "rule-line", condition: { type: "always" }, actions }]) },
        automationExecutionLog: { create: vi.fn().mockResolvedValue({ id: "log-line" }), update },
        customerTagAssignment: { upsert: vi.fn().mockResolvedValue({}) },
        automationVoucherGrant: { create: vi.fn().mockResolvedValue({}) },
        product: { findFirst: vi.fn().mockResolvedValue(null) },
        lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
      };
      return { db, results: () => update.mock.calls.at(-1)?.[0].data.actionResults as unknown[], completion: () => update.mock.calls.at(-1)?.[0].data };
    }
    const TAG_AFTER = { type: "add_customer_tag", tag: "之後" };

    it.each([
      ["an http booking link as the button", { consultationUrl: "http://meet.example.test/room" }, { message: "加入諮詢", buttonLabel: "進入", buttonUrl: "{{consultation_url}}" }, "line_button_url_not_https"],
      ["a message that is only a link the event lacks", {}, { message: "{{voucher_url}}" }, "line_message_empty"],
    ] as const)("skips a LINE push with %s and runs the next action", async (_label, extra, push, reason) => {
      const { db, results, completion } = lineRule([{ type: "line_push", ...push }, TAG_AFTER]);
      await expect(dispatchAutomationEvent(db as never, { ...event, ...extra })).resolves.toEqual([{ ruleId: "rule-line", status: "completed" }]);
      expect(mocks.enqueueLineNotification).not.toHaveBeenCalled();
      expect(db.customerTagAssignment.upsert).toHaveBeenCalledTimes(1);
      expect(results()).toEqual([{ type: "line_push", status: "skipped", reason }, { type: "add_customer_tag", status: "tagged", tag: "之後" }]);
      expect(completion()).not.toHaveProperty("errorCode");
      expect(JSON.stringify(results())).not.toContain("meet.example.test");
    });

    it.each([
      ["account_unavailable", "line_account_unavailable"],
      ["recipient_not_linked", "line_recipient_not_linked"],
    ] as const)("records the outbox's not_linked (%s) as skipped / %s", async (outboxReason, reason) => {
      mocks.enqueueLineNotification.mockResolvedValue({ status: "not_linked", reason: outboxReason });
      const { db, results } = lineRule([{ type: "line_push", message: "你好" }, TAG_AFTER]);
      await expect(dispatchAutomationEvent(db as never, event)).resolves.toEqual([{ ruleId: "rule-line", status: "completed" }]);
      expect(results()).toEqual([{ type: "line_push", status: "skipped", reason }, { type: "add_customer_tag", status: "tagged", tag: "之後" }]);
    });

    // #673 review MINOR-1: only production warns, once per skip, about a non-HTTPS button.
    const httpButton = [{ type: "line_push", message: "加入諮詢", buttonLabel: "進入", buttonUrl: "{{consultation_url}}" }, TAG_AFTER];
    const httpBooking = { consultationUrl: "http://meet.example.test/room" };

    it("warns once in production about a non-HTTPS LINE button, with the reason code only", async () => {
      vi.stubEnv("NODE_ENV", "production");
      const { db } = lineRule(httpButton);
      await expect(dispatchAutomationEvent(db as never, { ...event, ...httpBooking })).resolves.toEqual([{ ruleId: "rule-line", status: "completed" }]);
      expect(mocks.captureOperationalError).toHaveBeenCalledTimes(1);
      expect(mocks.captureOperationalError).toHaveBeenCalledWith(
        expect.any(Error),
        { source: "automation_line", operation: "line_button_url_not_https" },
        { level: "warning", fingerprint: ["line_button_url_not_https"] },
      );
      expect(JSON.stringify(mocks.captureOperationalError.mock.calls)).not.toMatch(/meet\.example|vendor-1|order-1|rule-line|log-line/u);
    });

    it.each([
      ["outside production (test)", {}],
      ["outside production (development)", { NODE_ENV: "development" }],
      ["in the explicit local e2e production runtime", { NODE_ENV: "production", E2E_TEST_MODE: "true", E2E_BASE_URL: "http://127.0.0.1:3100", NEXT_PUBLIC_APP_URL: "http://127.0.0.1:3100" }],
    ] as const)("does not warn about a non-HTTPS LINE button %s", async (_label, env) => {
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      const { db, results } = lineRule(httpButton);
      await expect(dispatchAutomationEvent(db as never, { ...event, ...httpBooking })).resolves.toEqual([{ ruleId: "rule-line", status: "completed" }]);
      expect(results()).toContainEqual({ type: "line_push", status: "skipped", reason: "line_button_url_not_https" });
      expect(mocks.captureOperationalError).not.toHaveBeenCalled();
    });

    it("does not warn in production about the other LINE skip reasons", async () => {
      vi.stubEnv("NODE_ENV", "production");
      for (const reason of ["account_unavailable", "recipient_not_linked"] as const) {
        mocks.enqueueLineNotification.mockResolvedValueOnce({ status: "not_linked", reason });
        const { db } = lineRule([{ type: "line_push", message: "你好" }]);
        await dispatchAutomationEvent(db as never, event);
      }
      const { db, results } = lineRule([{ type: "line_push", message: "{{voucher_url}}" }]);
      await dispatchAutomationEvent(db as never, event);
      expect(results()).toEqual([{ type: "line_push", status: "skipped", reason: "line_message_empty" }]);
      expect(mocks.captureOperationalError).not.toHaveBeenCalled();
    });

    it("keeps a transient LINE outbox failure a failed execution that the same event reclaims", async () => {
      mocks.enqueueLineNotification.mockRejectedValue(new Error("synthetic dropped connection"));
      const { db, results, completion } = lineRule([{ type: "line_push", message: "你好" }, TAG_AFTER]);
      await expect(dispatchAutomationEvent(db as never, event)).resolves.toEqual([{ ruleId: "rule-line", status: "failed" }]);
      expect(completion()).toMatchObject({ status: "failed", errorCode: "action_failed" });
      expect(results()).toEqual([]);
      expect(db.customerTagAssignment.upsert).not.toHaveBeenCalled();
    });
  });

  // Owner decision 2026-11-15: a voucher's fixed-text LINE notification follows
  // its lineNotification flag; an action stored without the flag keeps sending.
  it.each([
    ["on", { lineNotification: true }, 1],
    ["missing (stored before the flag)", {}, 1],
    ["off", { lineNotification: false }, 0],
  ] as const)("sends the voucher's fixed-text LINE notification when its flag is %s", async (_label, flag, sent) => {
    const update = vi.fn().mockResolvedValue({});
    const db = {
      automationRule: { findMany: vi.fn().mockResolvedValue([{
        id: "rule-voucher",
        condition: { type: "always" },
        actions: [{ type: "issue_repurchase_voucher", productId: "product-1", discountType: "fixed", discountValue: 1_000, expiresInDays: 7, ...flag }],
      }]) },
      automationExecutionLog: { create: vi.fn().mockResolvedValue({ id: "log-voucher" }), update },
      customerTagAssignment: {},
      automationVoucherGrant: { create: vi.fn().mockResolvedValue({}) },
      product: { findFirst: vi.fn().mockResolvedValue({ id: "product-1", currency: "TWD" }) },
      lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };
    await expect(dispatchAutomationEvent(db as never, { ...event, trigger: "payment_paid" })).resolves.toEqual([{ ruleId: "rule-voucher", status: "completed" }]);
    expect(db.automationVoucherGrant.create).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueLineNotification).toHaveBeenCalledTimes(sent);
    if (sent) {
      expect(mocks.enqueueLineNotification).toHaveBeenCalledWith(db, expect.objectContaining({
        idempotencyKey: "automation-voucher:log-voucher",
        messages: [expect.objectContaining({ text: "感謝支持，您的專屬回購折價券已經準備好了。" })],
      }));
    }
    const results = update.mock.calls.at(-1)?.[0].data.actionResults as Array<{ type: string; source?: string }>;
    expect(results.filter((result) => result.source === "voucher_delivery")).toHaveLength(sent);
  });

  it("sends the fixed-text LINE notification only for a voucher whose flag is on when a rule issues two", async () => {
    const db = {
      automationRule: { findMany: vi.fn().mockResolvedValue([{
        id: "rule-two",
        condition: { type: "always" },
        actions: [
          { type: "issue_repurchase_voucher", productId: "product-1", discountType: "fixed", discountValue: 1_000, expiresInDays: 7, lineNotification: true },
          { type: "issue_repurchase_voucher", productId: "product-1", discountType: "fixed", discountValue: 2_000, expiresInDays: 7, lineNotification: false },
        ],
      }]) },
      automationExecutionLog: { create: vi.fn().mockResolvedValue({ id: "log-two" }), update: vi.fn().mockResolvedValue({}) },
      customerTagAssignment: {},
      automationVoucherGrant: { create: vi.fn().mockResolvedValue({}) },
      product: { findFirst: vi.fn().mockResolvedValue({ id: "product-1", currency: "TWD" }) },
      lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };
    await dispatchAutomationEvent(db as never, event);
    expect(mocks.enqueueLineNotification).toHaveBeenCalledTimes(1);
    // The button links to the first voucher (index 0), not the silent one.
    const grantIds = db.automationVoucherGrant.create.mock.calls.map((call) => call[0].data.id as string);
    const buttonUrl = new URL(String(mocks.buildAutomationLineMessage.mock.calls.at(-1)?.[0].buttonUrl));
    const token = buttonUrl.searchParams.get("token") ?? "";
    expect(db.automationVoucherGrant.create.mock.calls[0]?.[0].data.claimTokenHash).toBe(hashInteractionBearer(token));
    expect(grantIds).toHaveLength(2);
  });

  it("parses a voucher with or without its LINE notification flag and refuses a non-boolean one", () => {
    const voucher = { type: "issue_repurchase_voucher", productId: "p1", discountType: "fixed", discountValue: 100, expiresInDays: 7 };
    expect(parseAutomationRule({ id: "r", condition: { type: "always" }, actions: [voucher] })?.actions).toEqual([voucher]);
    expect(parseAutomationRule({ id: "r", condition: { type: "always" }, actions: [{ ...voucher, lineNotification: false }] })?.actions).toEqual([{ ...voucher, lineNotification: false }]);
    expect(parseAutomationRule({ id: "r", condition: { type: "always" }, actions: [{ ...voucher, lineNotification: "yes" }] })).toBeNull();
  });

  it("queues an encrypted email action without writing recipient PII to execution logs", async () => {
    const update = vi.fn().mockResolvedValue({});
    const db = {
      automationRule: { findMany: vi.fn().mockResolvedValue([{ id: "rule-email", condition: { type: "always" }, actions: [{ type: "send_email_notification", template: "webinar_replay" }] }]) },
      automationExecutionLog: { create: vi.fn().mockResolvedValue({ id: "log-email" }), update },
      vendor: { findUnique: vi.fn().mockResolvedValue(null) },
      emailDelivery: { create: vi.fn().mockResolvedValue({ id: "email-1" }) },
      emailSuppression: { findUnique: vi.fn().mockResolvedValue(null) },
      blacklist: { findFirst: vi.fn().mockResolvedValue(null) },
      customerTagAssignment: {}, automationVoucherGrant: {}, product: {}, lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };
    const emailEvent = { ...event, trigger: "form_no_show" as const, recipientEmail: "buyer@example.test", webinarUrl: "https://app.example.test/replay", consultationUrl: "https://app.example.test/book" };
    await expect(dispatchAutomationEvent(db as never, emailEvent)).resolves.toEqual([{ ruleId: "rule-email", status: "completed" }]);
    const delivery = db.emailDelivery.create.mock.calls[0]?.[0].data;
    expect(delivery.recipientMaskedEmail).toBe("b***@example.test");
    expect(JSON.stringify(delivery)).not.toContain("buyer@example.test");
    // The queued notification is sent after the response instead of waiting for the job.
    expect(mocks.scheduleImmediateEmailDispatch).toHaveBeenCalledExactlyOnceWith([delivery.id]);
    expect(JSON.stringify(update.mock.calls.at(-1)?.[0].data)).not.toContain("buyer@example.test");
  });

  function emailRuleDb(input: { suppression?: { resubscribedAt: Date | null } | null; blacklisted?: boolean; actions?: unknown[] }) {
    return {
      automationRule: { findMany: vi.fn().mockResolvedValue([{ id: "rule-email", condition: { type: "always" }, actions: input.actions ?? [{ type: "send_email_notification", template: "consultation_confirmation" }] }]) },
      automationExecutionLog: { create: vi.fn().mockResolvedValue({ id: "log-email" }), update: vi.fn().mockResolvedValue({}) },
      vendor: { findUnique: vi.fn().mockResolvedValue(null) },
      emailDelivery: { create: vi.fn().mockResolvedValue({}) },
      emailSuppression: { findUnique: vi.fn().mockResolvedValue(input.suppression ?? null) },
      blacklist: { findFirst: vi.fn().mockResolvedValue(input.blacklisted ? { id: "blacklist-1" } : null) },
      customerTagAssignment: { upsert: vi.fn().mockResolvedValue({}) },
      automationVoucherGrant: {}, product: {}, lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };
  }
  const bookedEvent = { ...event, trigger: "consultation_booked" as const, subjectType: "buyer_registration" as const, subjectId: "booking-1", recipientEmail: " Buyer@Example.test ", consultationUrl: "https://meet.example.test/room" };

  it("adds this delivery's signed unsubscribe link and checks only this vendor's lists before queueing", async () => {
    const db = emailRuleDb({});
    await expect(dispatchAutomationEvent(db as never, bookedEvent)).resolves.toEqual([{ ruleId: "rule-email", status: "completed" }]);
    const delivery = db.emailDelivery.create.mock.calls[0]?.[0].data;
    expect(delivery).toMatchObject({ vendorId: "vendor-1", trigger: "automation", status: "queued" });
    const payload = revealEmailDeliveryPayload(delivery.payloadEncryptedEnvelope, { vendorId: "vendor-1", deliveryId: delivery.id });
    const link = payload.body.match(/退訂：(\S+)/u)?.[1];
    expect(link).toMatch(/^https:\/\/app\.example\.test\/unsubscribe\?token=/u);
    // The token names this very delivery, so the unsubscribe route records it
    // for the delivery's vendor only (src/app/api/email/unsubscribe/route.ts).
    expect(verifyEmailUnsubscribeToken(new URL(link!).searchParams.get("token")!)).toBe(delivery.id);
    expect(payload.body).toContain("https://meet.example.test/room");
    expect(db.emailSuppression.findUnique).toHaveBeenCalledWith({
      where: { vendorId_recipientHash: { vendorId: "vendor-1", recipientHash: delivery.recipientHash } },
      select: { resubscribedAt: true },
    });
    expect(db.blacklist.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { vendorId: "vendor-1", identifierType: "email", identifier: "buyer@example.test", isActive: true, unblockedAt: null },
    }));
    expect(mocks.scheduleImmediateEmailDispatch).toHaveBeenCalledExactlyOnceWith([delivery.id]);
  });

  it.each([
    ["an unsubscribed", { suppression: { resubscribedAt: null } }, "recipient_suppressed", "收件人已退訂"],
    ["a blacklisted", { blacklisted: true }, "recipient_blacklisted", "黑名單"],
  ] as const)("skips the e-mail to %s recipient without failing or retrying the execution", async (_label, lists, reason, note) => {
    const db = emailRuleDb({ ...lists, actions: [{ type: "send_email_notification", template: "consultation_confirmation" }, { type: "add_customer_tag", tag: "諮詢學員" }] });
    await expect(dispatchAutomationEvent(db as never, bookedEvent)).resolves.toEqual([{ ruleId: "rule-email", status: "completed" }]);
    expect(db.emailDelivery.create).not.toHaveBeenCalled();
    // The other actions of the rule still run.
    expect(db.customerTagAssignment.upsert).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleImmediateEmailDispatch).toHaveBeenCalledExactlyOnceWith([]);
    const completion = db.automationExecutionLog.update.mock.calls.at(-1)?.[0].data;
    expect(completion).toMatchObject({ status: "completed", conditionMatched: true });
    expect(completion.errorCode).toBeUndefined();
    expect(completion.actionResults).toContainEqual({ type: "send_email_notification", status: "skipped", reason, template: "consultation_confirmation" });
    expect(automationExecutionNotes(completion.actionResults)).toEqual([expect.stringContaining(note)]);
  });

  it("queues again for a recipient who resubscribed", async () => {
    const db = emailRuleDb({ suppression: { resubscribedAt: new Date("2026-11-01T00:00:00.000Z") } });
    await expect(dispatchAutomationEvent(db as never, bookedEvent)).resolves.toEqual([{ ruleId: "rule-email", status: "completed" }]);
    expect(db.emailDelivery.create).toHaveBeenCalledTimes(1);
  });

  it("fails only the e-mail action when no unsubscribe link can be built, runs the rest and records a reclaimable failure", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    const db = emailRuleDb({ actions: [{ type: "send_email_notification", template: "consultation_confirmation" }, { type: "add_customer_tag", tag: "諮詢學員" }] });
    await expect(dispatchAutomationEvent(db as never, bookedEvent)).resolves.toEqual([{ ruleId: "rule-email", status: "failed" }]);
    // Never queued without its link; the tag still runs.
    expect(db.emailDelivery.create).not.toHaveBeenCalled();
    expect(db.customerTagAssignment.upsert).toHaveBeenCalledTimes(1);
    expect(mocks.captureOperationalError).toHaveBeenCalledOnce();
    const finished = db.automationExecutionLog.update.mock.calls.at(-1)?.[0].data;
    expect(finished).toMatchObject({ status: "failed", errorCode: "unsubscribe_url_unavailable", conditionMatched: true });
    expect(finished.actionResults).toEqual([
      { type: "send_email_notification", status: "failed", reason: "unsubscribe_url_unavailable", template: "consultation_confirmation" },
      { type: "add_customer_tag", status: "tagged", tag: "諮詢學員" },
    ]);
    expect(automationExecutionNotes(finished.actionResults)).toEqual(["Email 未寄出：系統暫時無法產生退訂連結"]);
  });

  it("checks the recipient lists before the unsubscribe link, so a blocked recipient is a skip even without a link", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    const db = emailRuleDb({ blacklisted: true });
    await expect(dispatchAutomationEvent(db as never, bookedEvent)).resolves.toEqual([{ ruleId: "rule-email", status: "completed" }]);
    expect(mocks.captureOperationalError).not.toHaveBeenCalled();
    expect(db.automationExecutionLog.update.mock.calls.at(-1)?.[0].data.actionResults).toEqual([
      { type: "send_email_notification", status: "skipped", reason: "recipient_blacklisted", template: "consultation_confirmation" },
    ]);
  });

  function twoTagRules() {
    return {
      automationRule: {
        findMany: vi.fn().mockResolvedValue([
          { id: "rule-gone", condition: { type: "always" }, actions: [{ type: "add_customer_tag", tag: "一" }] },
          { id: "rule-next", condition: { type: "always" }, actions: [{ type: "add_customer_tag", tag: "二" }] },
        ]),
        findFirst: vi.fn().mockResolvedValue(null),
      },
      automationExecutionLog: { create: vi.fn(), update: vi.fn().mockResolvedValue({}), findUnique: vi.fn(), updateMany: vi.fn() },
      customerTagAssignment: { upsert: vi.fn().mockResolvedValue({}) },
      automationVoucherGrant: {}, product: {}, lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {}, emailDelivery: {}, emailSuppression: {}, blacklist: {},
    };
  }
  const prismaError = (code: string) => new Prisma.PrismaClientKnownRequestError(code, { code, clientVersion: Prisma.prismaVersion.client });

  it("skips a rule deleted before its execution log was written and still runs the event's other rules", async () => {
    const db = twoTagRules();
    db.automationExecutionLog.create.mockRejectedValueOnce(prismaError("P2003")).mockResolvedValueOnce({ id: "log-next" });
    await expect(dispatchAutomationEvent(db as never, event)).resolves.toEqual([
      { ruleId: "rule-gone", status: "rule_deleted" },
      { ruleId: "rule-next", status: "completed" },
    ]);
    expect(db.automationRule.findFirst).toHaveBeenCalledWith({ where: { id: "rule-gone", vendorId: "vendor-1" }, select: { id: true } });
    expect(db.customerTagAssignment.upsert).toHaveBeenCalledTimes(1);
  });

  it("keeps throwing a foreign-key error that is not about a deleted rule", async () => {
    const db = twoTagRules();
    db.automationRule.findFirst.mockResolvedValue({ id: "rule-gone" });
    db.automationExecutionLog.create.mockRejectedValueOnce(prismaError("P2003"));
    await expect(dispatchAutomationEvent(db as never, event)).rejects.toMatchObject({ code: "P2003" });
  });

  it("treats a log row that vanished mid-execution as a deleted rule, without breaking the event", async () => {
    const db = twoTagRules();
    db.automationExecutionLog.create.mockResolvedValueOnce({ id: "log-gone" }).mockResolvedValueOnce({ id: "log-next" });
    // The tag write loses its parent log (P2003), then both outcome writes find no row (P2025).
    db.customerTagAssignment.upsert.mockRejectedValueOnce(prismaError("P2003"));
    db.automationExecutionLog.update.mockRejectedValueOnce(prismaError("P2025")).mockResolvedValueOnce({});
    await expect(dispatchAutomationEvent(db as never, event)).resolves.toEqual([
      { ruleId: "rule-gone", status: "rule_deleted" },
      { ruleId: "rule-next", status: "completed" },
    ]);

    // A completion write that finds no row is the same case.
    const later = twoTagRules();
    later.automationExecutionLog.create.mockResolvedValueOnce({ id: "log-gone" }).mockResolvedValueOnce({ id: "log-next" });
    later.automationExecutionLog.update.mockRejectedValueOnce(prismaError("P2025")).mockResolvedValueOnce({});
    await expect(dispatchAutomationEvent(later as never, event)).resolves.toEqual([
      { ruleId: "rule-gone", status: "rule_deleted" },
      { ruleId: "rule-next", status: "completed" },
    ]);

    // Any other outcome-write error still surfaces.
    const broken = twoTagRules();
    broken.automationExecutionLog.create.mockResolvedValueOnce({ id: "log-1" });
    broken.automationExecutionLog.update.mockRejectedValueOnce(new Error("connection lost")).mockRejectedValueOnce(new Error("connection lost"));
    await expect(dispatchAutomationEvent(broken as never, event)).rejects.toThrow("connection lost");
  });

  it("offers only triggers with a production caller, and only their recipes", () => {
    // F-4 PR 3: payment_paid has its caller (the payment webhook) again;
    // Q-11: form_no_show, viewer_watch_progress and webinar_attended_duration_gte have the e-mail job's passes.
    expect([...AVAILABLE_AUTOMATION_TRIGGERS]).toEqual(["form_registered", "form_no_show", "viewer_watch_progress", "webinar_attended_duration_gte", "consultation_booked", "consultation_no_show", "payment_paid"]);
    expect([...AUTOMATION_TRIGGERS].sort()).toEqual([...AVAILABLE_AUTOMATION_TRIGGERS].sort());
    expect(isAvailableAutomationTrigger("unknown")).toBe(false);
    // 「高意向追單漏斗」 stays out: its trigger runs now, but not its old watch-seconds and "not purchased" condition.
    expect(AVAILABLE_AUTOMATION_RECIPES.map((recipe) => recipe.id)).toEqual(["consultation_confirmer", "vip_auto_tiering", "no_show_reactivation"]);
    // Q-09: every available trigger takes delayed steps; payment_paid's run points at the order.
    expect([...DELAYED_STEP_AUTOMATION_TRIGGERS]).toEqual(["form_registered", "form_no_show", "viewer_watch_progress", "webinar_attended_duration_gte", "consultation_booked", "consultation_no_show", "payment_paid"]);
    expect(automationTriggerSupportsDelayedSteps("payment_paid")).toBe(true);
    expect(delayedStepSubjectType("payment_paid")).toBe("buyer_order");
    for (const trigger of ["form_registered", "form_no_show", "viewer_watch_progress", "webinar_attended_duration_gte", "consultation_booked", "consultation_no_show"]) {
      expect(delayedStepSubjectType(trigger)).toBe("buyer_registration");
    }
    expect(automationExecutionNotes(null)).toEqual([]);
    expect(automationExecutionNotes([{ type: "send_email_notification", status: "skipped", reason: "other" }, "junk", { type: "line_push", status: "skipped", reason: "recipient_blacklisted" }])).toEqual([]);
    // A delayed step's log keeps { actions, results } (F-4 review m2) and may skip an unconfirmed address (M2).
    expect(automationExecutionNotes({ actions: [], results: [{ type: "send_email_notification", status: "skipped", reason: "recipient_unverified" }] })).toEqual(["Email 未寄出：收件人的 Email 尚未在本商家完成驗證"]);
    expect(automationExecutionNotes({ actions: [], results: "junk" })).toEqual([]);
    // A2-09: a skipped LINE action says why (fixed codes only); other LINE results add nothing.
    expect(automationExecutionNotes({ actions: [], results: [
      { type: "line_push", status: "skipped", reason: "line_button_url_not_https", source: "voucher_delivery" },
      { type: "line_push", status: "skipped", reason: "line_message_empty" },
      { type: "line_push", status: "skipped", reason: "line_account_unavailable" },
      { type: "line_push", status: "skipped", reason: "line_recipient_not_linked" },
      { type: "line_push", status: "skipped", reason: "line_recipient_not_linked" },
      { type: "line_push", status: "queued" },
      { type: "line_push", status: "skipped", reason: "constructor" },
    ] })).toEqual([
      "LINE 未發送：按鈕連結不是 HTTPS 網址（例如預約的會議連結）",
      "LINE 未發送：訊息填入連結後沒有內容",
      "LINE 未發送：商家尚未連結 LINE 官方帳號",
      "LINE 未發送：收件人尚未綁定 LINE",
    ]);
  });

  it("hands every email queued by one event to a single post-response hook, even when a later rule fails", async () => {
    const update = vi.fn().mockResolvedValue({});
    const db = {
      automationRule: { findMany: vi.fn().mockResolvedValue([
        { id: "rule-email-1", condition: { type: "always" }, actions: [{ type: "send_email_notification", template: "webinar_replay" }, { type: "send_email_notification", template: "class_reminder" }] },
        { id: "rule-email-2", condition: { type: "always" }, actions: [{ type: "send_email_notification", template: "repurchase_followup" }] },
        { id: "rule-email-3", condition: { type: "always" }, actions: [{ type: "send_email_notification", template: "consultation_confirmation" }] },
      ]) },
      automationExecutionLog: { create: vi.fn().mockResolvedValueOnce({ id: "log-1" }).mockResolvedValueOnce({ id: "log-2" }).mockResolvedValueOnce({ id: "log-3" }), update },
      vendor: { findUnique: vi.fn().mockResolvedValue(null) },
      emailDelivery: { create: vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("synthetic write failure")) },
      emailSuppression: { findUnique: vi.fn().mockResolvedValue(null) },
      blacklist: { findFirst: vi.fn().mockResolvedValue(null) },
      customerTagAssignment: {}, automationVoucherGrant: {}, product: {}, lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };
    const emailEvent = { ...event, trigger: "form_no_show" as const, recipientEmail: "buyer@example.test", webinarUrl: "https://app.example.test/replay", consultationUrl: "https://app.example.test/book" };

    await expect(dispatchAutomationEvent(db as never, emailEvent)).resolves.toEqual([
      { ruleId: "rule-email-1", status: "completed" },
      { ruleId: "rule-email-2", status: "completed" },
      { ruleId: "rule-email-3", status: "failed" },
    ]);
    const queuedIds = db.emailDelivery.create.mock.calls.slice(0, 3).map(([args]) => (args as { data: { id: string } }).data.id);
    expect(new Set(queuedIds).size).toBe(3);
    expect(mocks.scheduleImmediateEmailDispatch).toHaveBeenCalledExactlyOnceWith(queuedIds);
  });

  it("leaves out an e-mail line whose link the event does not have", () => {
    const body = "精華回放：{{webinar_url}}\n預約 1 對 1 諮詢：{{consultation_url}}";
    // Q-11: a no-show has no booking, so the consultation line is dropped instead of ending empty.
    expect(renderAutomationEmailBody(body, { webinarUrl: "https://app.example.test/live/launch" })).toBe("精華回放：https://app.example.test/live/launch");
    expect(renderAutomationEmailBody(body, { webinarUrl: "https://w.example.test", consultationUrl: "https://c.example.test" })).toBe("精華回放：https://w.example.test\n預約 1 對 1 諮詢：https://c.example.test");
    expect(renderAutomationEmailBody(body, {})).toBe("");
    expect(renderAutomationEmailBody("沒有連結的一行\n{{voucher_url}}", { voucherUrl: "" })).toBe("沒有連結的一行");
  });

  function emailDb() {
    return {
      automationRule: { findMany: vi.fn() },
      automationExecutionLog: { create: vi.fn().mockResolvedValue({ id: "log-1", createdAt: new Date() }), update: vi.fn().mockResolvedValue({}) },
      vendor: { findUnique: vi.fn().mockResolvedValue(null) },
      emailDelivery: { create: vi.fn().mockResolvedValue({}) },
      emailSuppression: { findUnique: vi.fn().mockResolvedValue(null) },
      blacklist: { findFirst: vi.fn().mockResolvedValue(null) },
      customerTagAssignment: { upsert: vi.fn().mockResolvedValue({}) },
      automationVoucherGrant: {}, product: {}, lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };
  }
  const recorded = (db: ReturnType<typeof emailDb>) => (db.automationExecutionLog.update.mock.calls[0]?.[0] as { data: { status: string; actionResults: unknown } }).data;

  it("never queues an e-mail whose every line needed a missing link: skipped as no_content, for any trigger (review m-6)", async () => {
    const db = emailDb();
    db.automationRule.findMany.mockResolvedValue([{ id: "rule-1", condition: { type: "always" }, actions: [{ type: "send_email_notification", template: "webinar_replay" }, { type: "add_customer_tag", tag: "x" }] }]);
    await expect(dispatchAutomationEvent(db as never, { ...event, trigger: "form_registered", subjectType: "buyer_registration", subjectId: "reg-1", recipientEmail: "lead@example.test" }))
      .resolves.toEqual([{ ruleId: "rule-1", status: "completed" }]);
    expect(db.emailDelivery.create).not.toHaveBeenCalled();
    expect(recorded(db)).toMatchObject({ status: "completed", actionResults: expect.arrayContaining([{ type: "send_email_notification", status: "skipped", reason: "no_content", template: "webinar_replay" }]) });
    expect(automationExecutionNotes([{ type: "send_email_notification", status: "skipped", reason: "no_content" }])).toEqual(["Email 未寄出：這封信沒有可寄送的內容（缺少需要的連結）"]);
  });

  it("skips a no-show replay e-mail without an open replay, before reading the recipient lists (review m-5)", async () => {
    const db = emailDb();
    db.automationRule.findMany.mockResolvedValue([{ id: "rule-1", condition: { type: "always" }, actions: [{ type: "send_email_notification", template: "webinar_replay" }] }]);
    await dispatchAutomationEvent(db as never, { ...event, trigger: "form_no_show", eventId: "form-no-show:reg-1:live-1", subjectType: "buyer_registration", subjectId: "reg-1", recipientEmail: "lead@example.test" });
    expect(recorded(db)).toMatchObject({ status: "completed", actionResults: [{ type: "send_email_notification", status: "skipped", reason: "replay_unavailable", template: "webinar_replay" }] });
    expect(db.emailSuppression.findUnique).not.toHaveBeenCalled();
    expect(db.emailDelivery.create).not.toHaveBeenCalled();
    expect(automationExecutionNotes([{ type: "send_email_notification", status: "skipped", reason: "replay_unavailable" }])).toEqual(["Email 未寄出：這場直播目前沒有開放回放"]);
  });

  it("opens form_no_show only to a vendor holding the closed-beta grant (review M-1)", () => {
    expect(isAutomationTriggerAvailableForVendor("form_no_show", { betaFeatureGrants: [] })).toBe(false);
    expect(isAutomationTriggerAvailableForVendor("form_no_show", null)).toBe(false);
    expect(isAutomationTriggerAvailableForVendor("form_no_show", { betaFeatureGrants: ["automation_form_no_show"] })).toBe(true);
    expect(isAutomationTriggerAvailableForVendor("form_registered", null)).toBe(true);
    expect(isAutomationTriggerAvailableForVendor("viewer_watch_progress", { betaFeatureGrants: ["automation_form_no_show"] })).toBe(false);
    expect(availableAutomationTriggersForVendor({ betaFeatureGrants: [] })).toEqual(["form_registered", "consultation_booked", "consultation_no_show", "payment_paid"]);
    expect(availableAutomationTriggersForVendor({ betaFeatureGrants: ["automation_form_no_show"] })).toContain("form_no_show");
  });

  it("opens viewer_watch_progress only to a vendor holding its own closed-beta grant, and only with a percentage condition (Q-11)", () => {
    expect(isAutomationTriggerAvailableForVendor("viewer_watch_progress", null)).toBe(false);
    expect(isAutomationTriggerAvailableForVendor("viewer_watch_progress", { betaFeatureGrants: ["automation_form_no_show", "automation_delayed_steps"] })).toBe(false);
    expect(isAutomationTriggerAvailableForVendor("viewer_watch_progress", { betaFeatureGrants: ["automation_watch_progress"] })).toBe(true);
    expect(isAutomationTriggerAvailableForVendor("form_no_show", { betaFeatureGrants: ["automation_watch_progress"] })).toBe(false);
    expect(availableAutomationTriggersForVendor({ betaFeatureGrants: ["automation_watch_progress"] })).toEqual(["form_registered", "viewer_watch_progress", "consultation_booked", "consultation_no_show", "payment_paid"]);
    expect(automationTriggerBetaFeature("viewer_watch_progress")).toBe("automation_watch_progress");
    expect(automationTriggerBetaFeature("form_no_show")).toBe("automation_form_no_show");
    expect(automationTriggerBetaFeature("payment_paid")).toBeNull();
    expect(automationTriggerBetaFeature("webinar_attended_duration_gte")).toBe("automation_watch_duration");
    const vendor = { betaFeatureGrants: ["automation_watch_progress"] };
    expect(isAutomationRuleRunnableForVendor({ trigger: "viewer_watch_progress", condition: { type: "watch_percent_gte", percent: 50 } }, vendor)).toBe(true);
    // Saved while the trigger was hidden: the old watch-seconds condition never runs.
    expect(isAutomationRuleRunnableForVendor({ trigger: "viewer_watch_progress", condition: { type: "watch_seconds_gte", seconds: 600 } }, vendor)).toBe(false);
    expect(isAutomationRuleRunnableForVendor({ trigger: "viewer_watch_progress", condition: { type: "watch_percent_gte", percent: 50 } }, null)).toBe(false);
    expect(isAutomationRuleRunnableForVendor({ trigger: "payment_paid", condition: { type: "order_amount_gte", amountCents: 1 } }, null)).toBe(true);
    for (const percent of [0, 101, 50.5, -1]) expect(watchProgressRulePercent({ type: "watch_percent_gte", percent })).toBeNull();
    expect(watchProgressRulePercent({ type: "watch_percent_gte", percent: 100 })).toBe(100);
  });

  it("matches a watch-percent condition only on viewer_watch_progress with the server-computed percent", () => {
    const condition = { type: "watch_percent_gte", percent: 50 } as const;
    const watch = { ...event, trigger: "viewer_watch_progress" as const, liveId: "live-1" };
    expect(automationConditionMatches(condition, { ...watch, watchPercent: 50 })).toBe(true);
    expect(automationConditionMatches(condition, { ...watch, watchPercent: 49 })).toBe(false);
    expect(automationConditionMatches(condition, { ...watch })).toBe(false);
    // Watch seconds alone never satisfy a percentage.
    expect(automationConditionMatches(condition, { ...watch, watchSecondsTotal: 86_400 })).toBe(false);
    expect(automationConditionMatches(condition, { ...watch, trigger: "webinar_attended_duration_gte", watchPercent: 100 })).toBe(false);
  });

  it("links a no-show to the viewer page only while its replay is open", () => {
    const now = new Date("2026-11-17T12:00:00.000Z");
    const live = { vendorId: "vendor-1", slug: "launch", replayEnabled: true, replayAvailableUntil: null, sessionReplayWindowHours: 2, video: { vendorId: "vendor-1", durationSec: 600, sourceType: "url", status: "ready", cloudflareReadyToStream: false, cloudflareLiveInputUid: null, liveInputStatus: null } };
    expect(formNoShowWebinarUrl(live, null, now)).toBe("https://app.example.test/live/launch");
    expect(formNoShowWebinarUrl({ ...live, replayEnabled: false }, null, now)).toBeUndefined();
    expect(automationReplayOpen({ ...live, replayAvailableUntil: now }, null, now)).toBe(false);
    // A fixed session: its own window after the session ended (start + 10 min + 2 h).
    expect(automationReplayOpen(live, { startAt: new Date(now.getTime() - 2 * 3_600_000) }, now)).toBe(true);
    expect(automationReplayOpen(live, { startAt: new Date(now.getTime() - 3 * 3_600_000) }, now)).toBe(false);
    // NIT-1: no video, another vendor's video, or one not ready to play: no replay.
    expect(automationReplayOpen({ ...live, video: null }, null, now)).toBe(false);
    expect(automationReplayOpen({ ...live, video: { ...live.video, vendorId: "vendor-2" } }, null, now)).toBe(false);
    expect(automationReplayOpen({ ...live, video: { ...live.video, status: "processing" } }, null, now)).toBe(false);
  });

  it("keys a no-show execution by its session, so another session of the same registration runs again", async () => {
    const create = vi.fn().mockResolvedValue({ id: "log-1", createdAt: new Date() });
    const db = {
      automationRule: { findMany: vi.fn().mockResolvedValue([{ id: "rule-1", condition: { type: "always" }, actions: [{ type: "add_customer_tag", tag: "缺席" }] }]) },
      automationExecutionLog: { create, update: vi.fn().mockResolvedValue({}) },
      customerTagAssignment: { upsert: vi.fn().mockResolvedValue({}) },
      emailDelivery: {}, automationVoucherGrant: {}, product: {}, lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };
    const noShow = { ...event, trigger: "form_no_show" as const, subjectId: "registration-1" };
    await dispatchAutomationEvent(db as never, { ...noShow, eventId: "form-no-show:registration-1:live-1000" });
    await dispatchAutomationEvent(db as never, { ...noShow, eventId: "form-no-show:registration-1:live-2000" });
    await dispatchAutomationEvent(db as never, { ...noShow, eventId: "form-no-show:registration-1:live-1000" });
    const keys = create.mock.calls.map(([args]) => (args as { data: { idempotencyKey: string } }).data.idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[2]).toBe(keys[0]);
    // Other triggers keep their subject-bound key: the event id does not matter there.
    await dispatchAutomationEvent(db as never, { ...event, trigger: "form_registered", subjectId: "registration-1", eventId: "a" });
    await dispatchAutomationEvent(db as never, { ...event, trigger: "form_registered", subjectId: "registration-1", eventId: "b" });
    const registeredKeys = create.mock.calls.slice(3).map(([args]) => (args as { data: { idempotencyKey: string } }).data.idempotencyKey);
    expect(registeredKeys[0]).toBe(registeredKeys[1]);
  });

  it("uses the execution log unique key as a strict replay guard", async () => {
    const conflict = new Prisma.PrismaClientKnownRequestError("duplicate", {
      code: "P2002",
      clientVersion: Prisma.prismaVersion.client,
    });
    const db = {
      automationRule: { findMany: vi.fn().mockResolvedValue([{
        id: "rule-1", createdAt: new Date(), condition: { type: "always" },
        actions: [{ type: "add_customer_tag", tag: "VIP" }],
      }]) },
      automationExecutionLog: {
        create: vi.fn().mockRejectedValue(conflict),
        findUnique: vi.fn().mockResolvedValue({ id: "log-1", status: "completed", startedAt: new Date() }),
        update: vi.fn(),
        updateMany: vi.fn(),
      },
      customerTagAssignment: { upsert: vi.fn() },
      automationVoucherGrant: {}, product: {}, lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };
    await expect(dispatchAutomationEvent(db as never, event)).resolves.toEqual([{ ruleId: "rule-1", status: "duplicate" }]);
    expect(db.customerTagAssignment.upsert).not.toHaveBeenCalled();
  });

  it("deduplicates different provider event ids for the same paid order", async () => {
    const conflict = new Prisma.PrismaClientKnownRequestError("duplicate", {
      code: "P2002",
      clientVersion: Prisma.prismaVersion.client,
    });
    const db = {
      automationRule: { findMany: vi.fn().mockResolvedValue([{
        id: "rule-1", version: 1, createdAt: new Date(), condition: { type: "always" },
        actions: [{ type: "add_customer_tag", tag: "buyer" }],
      }]) },
      automationExecutionLog: {
        create: vi.fn().mockResolvedValueOnce({ id: "log-1" }).mockRejectedValueOnce(conflict),
        findUnique: vi.fn().mockResolvedValue({ id: "log-1", status: "completed", startedAt: new Date() }),
        update: vi.fn().mockResolvedValue({}),
        updateMany: vi.fn(),
      },
      customerTagAssignment: { upsert: vi.fn().mockResolvedValue({}) },
      automationVoucherGrant: {}, product: {}, lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };

    await expect(dispatchAutomationEvent(db as never, event))
      .resolves.toEqual([{ ruleId: "rule-1", status: "completed" }]);
    await expect(dispatchAutomationEvent(db as never, { ...event, eventId: "provider-event-2" }))
      .resolves.toEqual([{ ruleId: "rule-1", status: "duplicate" }]);

    const firstKey = db.automationExecutionLog.create.mock.calls[0]?.[0].data.idempotencyKey;
    const secondKey = db.automationExecutionLog.create.mock.calls[1]?.[0].data.idempotencyKey;
    expect(firstKey).toBe(secondKey);
    expect(db.customerTagAssignment.upsert).toHaveBeenCalledTimes(1);
  });

  it("keys a watch-progress execution on its registration and threshold, and never names the Live on the log (Q-11)", async () => {
    const conflict = new Prisma.PrismaClientKnownRequestError("duplicate", { code: "P2002", clientVersion: Prisma.prismaVersion.client });
    const db = {
      automationRule: { findMany: vi.fn().mockResolvedValue([{ id: "rule-watch", version: 1, createdAt: new Date(), condition: { type: "watch_percent_gte", percent: 50 }, actions: [{ type: "add_customer_tag", tag: "看一半" }] }]) },
      automationExecutionLog: {
        create: vi.fn().mockResolvedValueOnce({ id: "log-1" }).mockRejectedValueOnce(conflict).mockResolvedValueOnce({ id: "log-2" }),
        findUnique: vi.fn().mockResolvedValue({ id: "log-1", status: "completed", startedAt: new Date(), conditionMatched: true }),
        update: vi.fn().mockResolvedValue({}),
        updateMany: vi.fn(),
      },
      customerTagAssignment: { upsert: vi.fn().mockResolvedValue({}) },
      automationVoucherGrant: {}, product: {}, lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };
    const watch = { ...event, trigger: "viewer_watch_progress" as const, liveId: "live-a", subjectType: "buyer_registration" as const, subjectId: "registration-1", watchPercent: 60 };
    await expect(dispatchAutomationEvent(db as never, { ...watch, eventId: "watch-progress:registration-1:50" })).resolves.toEqual([{ ruleId: "rule-watch", status: "completed" }]);
    // The same registration and threshold again (another device, a rerun): same key, a duplicate.
    await expect(dispatchAutomationEvent(db as never, { ...watch, eventId: "watch-progress:registration-1:50", watchPercent: 90 })).resolves.toEqual([{ ruleId: "rule-watch", status: "duplicate" }]);
    // Another registration is its own execution.
    await expect(dispatchAutomationEvent(db as never, { ...watch, eventId: "watch-progress:registration-2:50", subjectId: "registration-2" })).resolves.toEqual([{ ruleId: "rule-watch", status: "completed" }]);
    const created = db.automationExecutionLog.create.mock.calls.map((call) => call[0].data);
    expect(created[0].idempotencyKey).toBe(created[1].idempotencyKey);
    expect(created[2].idempotencyKey).not.toBe(created[0].idempotencyKey);
    // AutomationExecutionLog.liveId is ON DELETE RESTRICT: never set, so the Live stays deletable.
    for (const data of created) expect(data.liveId).toBeUndefined();
    // Below the threshold: skipped without a log (judged again on the next pass).
    db.automationExecutionLog.create.mockClear();
    await expect(dispatchAutomationEvent(db as never, { ...watch, eventId: "watch-progress:registration-3:50", subjectId: "registration-3", watchPercent: 49 })).resolves.toEqual([{ ruleId: "rule-watch", status: "skipped" }]);
    expect(db.automationExecutionLog.create).not.toHaveBeenCalled();
  });

  it("runs a watch-duration rule only once per registration and threshold, whatever the watch time read (Q-11)", async () => {
    const conflict = new Prisma.PrismaClientKnownRequestError("duplicate", {
      code: "P2002",
      clientVersion: Prisma.prismaVersion.client,
    });
    const db = {
      automationRule: { findMany: vi.fn().mockResolvedValue([{
        id: "rule-watch", version: 3, createdAt: new Date(), condition: { type: "watch_minutes_gte", minutes: 1 },
        actions: [{ type: "add_customer_tag", tag: "看播滿一分鐘" }],
      }]) },
      automationExecutionLog: {
        create: vi.fn().mockResolvedValueOnce({ id: "log-watch" }).mockRejectedValueOnce(conflict),
        findUnique: vi.fn().mockResolvedValue({ id: "log-watch", status: "completed", startedAt: new Date() }),
        update: vi.fn().mockResolvedValue({}),
        updateMany: vi.fn(),
      },
      customerTagAssignment: { upsert: vi.fn().mockResolvedValue({}) },
      automationVoucherGrant: {}, product: {}, lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };
    const watchEvent = {
      ...event,
      // Built only by the watch pass from server records: `watch-duration:{registration}:{minutes}`.
      eventId: "watch-duration:registration-1:1",
      liveId: "live-a",
      trigger: "webinar_attended_duration_gte" as const,
      subjectType: "buyer_registration" as const,
      subjectId: "registration-1",
      watchSecondsTotal: 60,
    };

    await expect(dispatchAutomationEvent(db as never, watchEvent)).resolves.toEqual([{ ruleId: "rule-watch", status: "completed" }]);
    // The same registration and threshold again (more watch time, another device, a rerun): same key, a duplicate.
    await expect(dispatchAutomationEvent(db as never, { ...watchEvent, watchSecondsTotal: 90 }))
      .resolves.toEqual([{ ruleId: "rule-watch", status: "duplicate" }]);
    expect(db.customerTagAssignment.upsert).toHaveBeenCalledTimes(1);
    const keys = db.automationExecutionLog.create.mock.calls.map((call) => (call[0] as { data: { idempotencyKey: string; liveId?: string } }).data);
    expect(keys[0]!.idempotencyKey).toBe(keys[1]!.idempotencyKey);
    // AutomationExecutionLog.liveId is ON DELETE RESTRICT: never set, so the Live stays deletable.
    for (const data of keys) expect(data.liveId).toBeUndefined();
  });

  it("keys a watch-duration execution on its event id, not on the viewer (no legacy viewer-level key, Q-11)", async () => {
    const create = vi.fn().mockResolvedValueOnce({ id: "log-1" }).mockResolvedValueOnce({ id: "log-2" }).mockResolvedValueOnce({ id: "log-3" });
    const db = {
      automationRule: { findMany: vi.fn().mockResolvedValue([{ id: "rule-watch", version: 1, createdAt: new Date(), condition: { type: "watch_minutes_gte", minutes: 15 }, actions: [{ type: "add_customer_tag", tag: "看滿15分" }] }]) },
      automationExecutionLog: { create, findUnique: vi.fn(), update: vi.fn().mockResolvedValue({}), updateMany: vi.fn() },
      customerTagAssignment: { upsert: vi.fn().mockResolvedValue({}) },
      automationVoucherGrant: {}, product: {}, lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };
    const watch = { ...event, trigger: "webinar_attended_duration_gte" as const, liveId: "live-a", subjectType: "buyer_registration" as const, subjectKeyHash: "same-person", watchSecondsTotal: 15 * 60 };
    // Two registrations of the same person (same subjectKeyHash, same Live) are two events.
    await dispatchAutomationEvent(db as never, { ...watch, eventId: "watch-duration:registration-1:15", subjectId: "registration-1" });
    await dispatchAutomationEvent(db as never, { ...watch, eventId: "watch-duration:registration-2:15", subjectId: "registration-2" });
    // A watch-progress event of the same registration never shares a key with it.
    db.automationRule.findMany.mockResolvedValueOnce([{ id: "rule-watch", version: 1, createdAt: new Date(), condition: { type: "watch_percent_gte", percent: 15 }, actions: [{ type: "add_customer_tag", tag: "看滿15%" }] }]);
    await dispatchAutomationEvent(db as never, { ...watch, trigger: "viewer_watch_progress", eventId: "watch-progress:registration-1:15", subjectId: "registration-1", watchPercent: 20 });
    const keys = create.mock.calls.map((call) => (call[0] as { data: { idempotencyKey: string } }).data.idempotencyKey);
    expect(new Set(keys).size).toBe(3);
  });

  it("opens webinar_attended_duration_gte only to a vendor holding its own closed-beta grant, and only with a minutes condition (Q-11)", () => {
    expect(isAutomationTriggerAvailableForVendor("webinar_attended_duration_gte", null)).toBe(false);
    expect(isAutomationTriggerAvailableForVendor("webinar_attended_duration_gte", { betaFeatureGrants: ["automation_watch_progress", "automation_delayed_steps"] })).toBe(false);
    expect(isAutomationTriggerAvailableForVendor("webinar_attended_duration_gte", { betaFeatureGrants: ["automation_watch_duration"] })).toBe(true);
    expect(isAutomationTriggerAvailableForVendor("viewer_watch_progress", { betaFeatureGrants: ["automation_watch_duration"] })).toBe(false);
    expect(availableAutomationTriggersForVendor({ betaFeatureGrants: ["automation_watch_duration"] })).toEqual(["form_registered", "webinar_attended_duration_gte", "consultation_booked", "consultation_no_show", "payment_paid"]);
    const vendor = { betaFeatureGrants: ["automation_watch_duration"] };
    expect(isAutomationRuleRunnableForVendor({ trigger: "webinar_attended_duration_gte", condition: { type: "watch_minutes_gte", minutes: 15 } }, vendor)).toBe(true);
    // Saved while the trigger was hidden: the old watch-seconds conditions never run.
    expect(isAutomationRuleRunnableForVendor({ trigger: "webinar_attended_duration_gte", condition: { type: "watch_seconds_gte", seconds: 900 } }, vendor)).toBe(false);
    expect(isAutomationRuleRunnableForVendor({ trigger: "webinar_attended_duration_gte", condition: { type: "watch_seconds_gte_and_not_purchased", seconds: 1_800 } }, vendor)).toBe(false);
    // A percentage on this trigger, or minutes on the percentage trigger, never run either.
    expect(isAutomationRuleRunnableForVendor({ trigger: "webinar_attended_duration_gte", condition: { type: "watch_percent_gte", percent: 50 } }, vendor)).toBe(false);
    expect(isAutomationRuleRunnableForVendor({ trigger: "viewer_watch_progress", condition: { type: "watch_minutes_gte", minutes: 15 } }, { betaFeatureGrants: ["automation_watch_progress"] })).toBe(false);
    expect(isAutomationRuleRunnableForVendor({ trigger: "webinar_attended_duration_gte", condition: { type: "watch_minutes_gte", minutes: 15 } }, null)).toBe(false);
    for (const minutes of [0, 1_441, 15.5, -1]) expect(watchDurationRuleMinutes({ type: "watch_minutes_gte", minutes })).toBeNull();
    expect(watchDurationRuleMinutes({ type: "watch_minutes_gte", minutes: 1_440 })).toBe(1_440);
    expect(watchDurationRuleMinutes({ type: "watch_seconds_gte", seconds: 900 })).toBeNull();
    expect(WATCH_DURATION_MINUTE_OPTIONS.every((minutes) => isWatchDurationMinutes(minutes))).toBe(true);
    expect(WATCH_DURATION_DETECTION_NOTE).toContain("同一筆報名在不同場次的觀看時間會累加");
  });

  it("matches a watch-minutes condition only on webinar_attended_duration_gte with the server-counted seconds", () => {
    const condition = { type: "watch_minutes_gte", minutes: 15 } as const;
    const watch = { ...event, trigger: "webinar_attended_duration_gte" as const, liveId: "live-1" };
    expect(automationConditionMatches(condition, { ...watch, watchSecondsTotal: 900 })).toBe(true);
    expect(automationConditionMatches(condition, { ...watch, watchSecondsTotal: 899 })).toBe(false);
    expect(automationConditionMatches(condition, { ...watch })).toBe(false);
    // A percentage alone never satisfies minutes, and the other watch trigger never matches.
    expect(automationConditionMatches(condition, { ...watch, watchPercent: 100 })).toBe(false);
    expect(automationConditionMatches(condition, { ...watch, trigger: "viewer_watch_progress", watchSecondsTotal: 86_400 })).toBe(false);
  });

  it("reclaims a failed execution and safely resumes after a voucher was already issued", async () => {
    const conflict = new Prisma.PrismaClientKnownRequestError("duplicate", {
      code: "P2002",
      clientVersion: Prisma.prismaVersion.client,
    });
    const update = vi.fn().mockResolvedValue({});
    const db = {
      automationRule: { findMany: vi.fn().mockResolvedValue([{
        id: "rule-1", version: 1, createdAt: new Date(), condition: { type: "always" },
        actions: [
          { type: "issue_repurchase_voucher", productId: "product-1", discountType: "fixed", discountValue: 1_000, expiresInDays: 7 },
          { type: "line_push", message: "使用 {{voucher_url}}", buttonLabel: "立即使用", buttonUrl: "{{voucher_url}}" },
        ],
      }]) },
      automationExecutionLog: {
        create: vi.fn()
          .mockResolvedValueOnce({ id: "log-1" })
          .mockRejectedValueOnce(conflict),
        findUnique: vi.fn().mockResolvedValue({ id: "log-1", status: "failed", startedAt: new Date() }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update,
      },
      automationVoucherGrant: {
        create: vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(conflict),
        // The retry reads back the row the first attempt stored.
        findUnique: vi.fn(async () => ({
          vendorId: event.vendorId,
          claimTokenHash: db.automationVoucherGrant.create.mock.calls[0]?.[0].data.claimTokenHash,
          createdAt: new Date(),
        })),
      },
      product: { findFirst: vi.fn().mockResolvedValue({ id: "product-1", currency: "TWD" }) },
      customerTagAssignment: {}, lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };
    mocks.enqueueLineNotification.mockRejectedValueOnce(new Error("temporary")).mockResolvedValueOnce({ status: "queued" });

    await expect(dispatchAutomationEvent(db as never, event)).resolves.toEqual([{ ruleId: "rule-1", status: "failed" }]);
    await expect(dispatchAutomationEvent(db as never, event)).resolves.toEqual([{ ruleId: "rule-1", status: "completed" }]);
    expect(db.automationVoucherGrant.create).toHaveBeenCalledTimes(2);
    expect(db.automationVoucherGrant.findUnique).toHaveBeenCalledWith({
      where: { id: db.automationVoucherGrant.create.mock.calls[0]?.[0].data.id },
      select: { vendorId: true, claimTokenHash: true, createdAt: true },
    });
    expect(mocks.enqueueLineNotification).toHaveBeenCalledTimes(2);
    const firstText = mocks.enqueueLineNotification.mock.calls[0]?.[1].messages[0].text as string;
    const retryText = mocks.enqueueLineNotification.mock.calls[1]?.[1].messages[0].text as string;
    expect(retryText).toContain("token=");
    expect(retryText).toBe(firstText);
    expect(update.mock.calls.at(-1)?.[0].data.status).toBe("completed");
  });

  it("reclaims any failed execution on the live path, but only a listed, never-reclaimed failure when the catch-up narrows it (compare-and-write)", async () => {
    const conflict = new Prisma.PrismaClientKnownRequestError("duplicate", { code: "P2002", clientVersion: Prisma.prismaVersion.client });
    const createdAtRef = { modelName: "AutomationExecutionLog", name: "createdAt" };
    const db = {
      automationRule: { findMany: vi.fn().mockResolvedValue([{ id: "rule-1", version: 1, condition: { type: "always" }, actions: [{ type: "add_customer_tag", tag: "已付款" }] }]) },
      automationExecutionLog: {
        fields: { createdAt: createdAtRef },
        create: vi.fn().mockRejectedValue(conflict),
        findUnique: vi.fn().mockResolvedValue({ id: "log-1", status: "failed", startedAt: new Date(), createdAt: new Date() }),
        // Another pass already reclaimed it: the conditional write matches nothing.
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        update: vi.fn(),
      },
      customerTagAssignment: { upsert: vi.fn() },
    };
    await expect(dispatchAutomationEvent(db as never, event)).resolves.toEqual([{ ruleId: "rule-1", status: "duplicate" }]);
    expect(db.automationExecutionLog.updateMany.mock.lastCall?.[0].where.OR[0]).toEqual({ status: "failed" });

    await expect(dispatchAutomationEvent(db as never, event, { failedReclaim: { errorCodes: ["action_failed"] } }))
      .resolves.toEqual([{ ruleId: "rule-1", status: "duplicate" }]);
    const where = db.automationExecutionLog.updateMany.mock.lastCall?.[0].where;
    expect(where).toMatchObject({ id: "log-1", vendorId: event.vendorId });
    expect(where.OR[0]).toEqual({ status: "failed", errorCode: { in: ["action_failed"] }, startedAt: { equals: createdAtRef } });
    expect(where.OR[1]).toMatchObject({ status: "running" });
    expect(db.customerTagAssignment.upsert).not.toHaveBeenCalled();
  });

  it.each([
    { label: "on", flag: { lineNotification: true }, sent: 1 },
    { label: "missing", flag: {}, sent: 1 },
    { label: "off", flag: { lineNotification: false }, sent: 0 },
  ])("on a reclaimed execution whose voucher was already issued, a voucher-only rule's LINE notification is $sent time(s) when the flag is $label", async ({ flag, sent }) => {
    const conflict = new Prisma.PrismaClientKnownRequestError("duplicate", {
      code: "P2002",
      clientVersion: Prisma.prismaVersion.client,
    });
    const update = vi.fn().mockResolvedValue({});
    const db = {
      automationRule: { findMany: vi.fn().mockResolvedValue([{
        id: "rule-voucher-only", version: 1, createdAt: new Date(), condition: { type: "always" },
        actions: [{ type: "issue_repurchase_voucher", productId: "product-1", discountType: "fixed", discountValue: 1_000, expiresInDays: 7, ...flag }],
      }]) },
      automationExecutionLog: {
        // The first claim collides with an earlier failed attempt, so the run reclaims it.
        create: vi.fn().mockRejectedValueOnce(conflict),
        findUnique: vi.fn().mockResolvedValue({ id: "log-reclaim", status: "failed", startedAt: new Date() }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update,
      },
      automationVoucherGrant: {
        // The voucher was issued by the earlier attempt: create collides, the row is read back.
        create: vi.fn().mockRejectedValueOnce(conflict),
        findUnique: vi.fn().mockResolvedValue({
          vendorId: event.vendorId,
          // The bearer the earlier attempt stored for this execution log's first action.
          claimTokenHash: hashInteractionBearer(signWithRotation(DERIVED_KEY_ROTATIONS.automationVoucherBearer, "log-reclaim:0")),
          createdAt: new Date(),
        }),
      },
      product: { findFirst: vi.fn().mockResolvedValue({ id: "product-1", currency: "TWD" }) },
      customerTagAssignment: {}, lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };
    mocks.enqueueLineNotification.mockResolvedValue({ status: "queued" });

    await expect(dispatchAutomationEvent(db as never, event)).resolves.toEqual([{ ruleId: "rule-voucher-only", status: "completed" }]);
    expect(db.automationVoucherGrant.create).toHaveBeenCalledTimes(1);
    expect(db.automationVoucherGrant.findUnique).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueLineNotification).toHaveBeenCalledTimes(sent);
    if (sent) {
      expect(mocks.enqueueLineNotification).toHaveBeenCalledWith(db, expect.objectContaining({
        trigger: "automation",
        idempotencyKey: "automation-voucher:log-reclaim",
        messages: [expect.objectContaining({ text: "感謝支持，您的專屬回購折價券已經準備好了。" })],
      }));
    }
  });

  function legacyVoucherGrantRetry() {
    const conflict = new Prisma.PrismaClientKnownRequestError("duplicate", {
      code: "P2002",
      clientVersion: Prisma.prismaVersion.client,
    });
    resetLegacyDerivedKeyUseCounts();
    const legacyBearer = createHmac("sha256", deriveSensitiveDataKey("automation-voucher-bearer-v1"))
      .update("log-legacy:0")
      .digest("base64url");
    const db = {
      automationRule: { findMany: vi.fn().mockResolvedValue([{
        id: "rule-1", version: 1, createdAt: new Date(), condition: { type: "always" },
        actions: [
          { type: "issue_repurchase_voucher", productId: "product-1", discountType: "fixed", discountValue: 1_000, expiresInDays: 7 },
          { type: "line_push", message: "使用 {{voucher_url}}", buttonLabel: "立即使用", buttonUrl: "{{voucher_url}}" },
        ],
      }]) },
      automationExecutionLog: {
        create: vi.fn().mockResolvedValueOnce({ id: "log-legacy" }),
        update: vi.fn().mockResolvedValue({}),
      },
      automationVoucherGrant: {
        create: vi.fn().mockRejectedValueOnce(conflict),
        findUnique: vi.fn().mockResolvedValue({
          vendorId: event.vendorId, claimTokenHash: hashInteractionBearer(legacyBearer), createdAt: new Date("2026-10-20T00:00:00.000Z"),
        }),
      },
      product: { findFirst: vi.fn().mockResolvedValue({ id: "product-1", currency: "TWD" }) },
      customerTagAssignment: {}, lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };
    return { db, legacyBearer };
  }

  it("rebuilds the link of a grant issued under the legacy voucher key on retry", async () => {
    pinClock(LAST_INSTANT_OF_LEGACY_VOUCHER_KEY);
    const { db, legacyBearer } = legacyVoucherGrantRetry();
    mocks.enqueueLineNotification.mockResolvedValueOnce({ status: "queued" });

    await expect(dispatchAutomationEvent(db as never, event)).resolves.toEqual([{ ruleId: "rule-1", status: "completed" }]);
    const text = mocks.enqueueLineNotification.mock.calls.at(-1)?.[1].messages[0].text as string;
    expect(text).toContain(`token=${legacyBearer}`);
    expect(legacyDerivedKeyUseCount("automation-voucher-bearer")).toBe(1);
    // New grants are never created with the legacy key.
    expect(db.automationVoucherGrant.create.mock.calls[0]?.[0].data.claimTokenHash).not.toBe(hashInteractionBearer(legacyBearer));
  });

  it("no longer rebuilds a legacy-key grant link once the legacy voucher key is retired", async () => {
    pinClock(LEGACY_VOUCHER_KEY_RETIRED);
    const { db } = legacyVoucherGrantRetry();

    await expect(dispatchAutomationEvent(db as never, event)).resolves.toEqual([{ ruleId: "rule-1", status: "failed" }]);
    expect(mocks.enqueueLineNotification).not.toHaveBeenCalled();
    expect(db.automationExecutionLog.update.mock.calls.at(-1)?.[0].data).toMatchObject({ status: "failed", errorCode: "action_failed" });
    expect(legacyDerivedKeyUseCount("automation-voucher-bearer")).toBe(0);
  });

  it("does not hand out another tenant's voucher link when the conflicting row belongs elsewhere", async () => {
    pinClock(LAST_INSTANT_OF_LEGACY_VOUCHER_KEY);
    const conflict = new Prisma.PrismaClientKnownRequestError("duplicate", {
      code: "P2002",
      clientVersion: Prisma.prismaVersion.client,
    });
    const legacyBearer = createHmac("sha256", deriveSensitiveDataKey("automation-voucher-bearer-v1"))
      .update("log-other:0")
      .digest("base64url");
    const db = {
      automationRule: { findMany: vi.fn().mockResolvedValue([{
        id: "rule-1", version: 1, createdAt: new Date(), condition: { type: "always" },
        actions: [
          { type: "issue_repurchase_voucher", productId: "product-1", discountType: "fixed", discountValue: 1_000, expiresInDays: 7 },
          { type: "line_push", message: "使用 {{voucher_url}}", buttonLabel: "立即使用", buttonUrl: "{{voucher_url}}" },
        ],
      }]) },
      automationExecutionLog: {
        create: vi.fn().mockResolvedValueOnce({ id: "log-other" }),
        update: vi.fn().mockResolvedValue({}),
      },
      automationVoucherGrant: {
        create: vi.fn().mockRejectedValueOnce(conflict),
        findUnique: vi.fn().mockResolvedValue({
          vendorId: "vendor-2", claimTokenHash: hashInteractionBearer(legacyBearer), createdAt: new Date("2026-10-20T00:00:00.000Z"),
        }),
      },
      product: { findFirst: vi.fn().mockResolvedValue({ id: "product-1", currency: "TWD" }) },
      customerTagAssignment: {}, lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };

    // No accepted bearer for this row: the execution fails instead of sending a link.
    await expect(dispatchAutomationEvent(db as never, event)).resolves.toEqual([{ ruleId: "rule-1", status: "failed" }]);
    expect(mocks.enqueueLineNotification).not.toHaveBeenCalled();
  });

  it.each([
    ["created after the rotation", new Date("2026-10-27T00:00:00.000Z")],
  ])("fails explicitly instead of sending a broken link for a legacy-key grant %s", async (_label, createdAt) => {
    pinClock(LAST_INSTANT_OF_LEGACY_VOUCHER_KEY);
    const conflict = new Prisma.PrismaClientKnownRequestError("duplicate", {
      code: "P2002",
      clientVersion: Prisma.prismaVersion.client,
    });
    resetLegacyDerivedKeyUseCounts();
    const legacyBearer = createHmac("sha256", deriveSensitiveDataKey("automation-voucher-bearer-v1"))
      .update("log-late:0")
      .digest("base64url");
    const update = vi.fn().mockResolvedValue({});
    const db = {
      automationRule: { findMany: vi.fn().mockResolvedValue([{
        id: "rule-1", version: 1, createdAt: new Date(), condition: { type: "always" },
        actions: [
          { type: "issue_repurchase_voucher", productId: "product-1", discountType: "fixed", discountValue: 1_000, expiresInDays: 7 },
          { type: "line_push", message: "使用 {{voucher_url}}", buttonLabel: "立即使用", buttonUrl: "{{voucher_url}}" },
        ],
      }]) },
      automationExecutionLog: { create: vi.fn().mockResolvedValueOnce({ id: "log-late" }), update },
      automationVoucherGrant: {
        create: vi.fn().mockRejectedValueOnce(conflict),
        findUnique: vi.fn().mockResolvedValue({ vendorId: event.vendorId, claimTokenHash: hashInteractionBearer(legacyBearer), createdAt }),
      },
      product: { findFirst: vi.fn().mockResolvedValue({ id: "product-1", currency: "TWD" }) },
      customerTagAssignment: {}, lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };

    await expect(dispatchAutomationEvent(db as never, event)).resolves.toEqual([{ ruleId: "rule-1", status: "failed" }]);
    expect(mocks.enqueueLineNotification).not.toHaveBeenCalled();
    expect(update.mock.calls.at(-1)?.[0].data).toMatchObject({ status: "failed", errorCode: "action_failed" });
    expect(legacyDerivedKeyUseCount("automation-voucher-bearer")).toBe(0);
  });

  it("reuses the LINE outbox key when a watch execution is reclaimed by a later watch pass", async () => {
    const conflict = new Prisma.PrismaClientKnownRequestError("duplicate", {
      code: "P2002",
      clientVersion: Prisma.prismaVersion.client,
    });
    const deliveryKeys = new Set<string>();
    mocks.enqueueLineNotification.mockImplementation(async (_db, input) => {
      const duplicate = deliveryKeys.has(input.idempotencyKey);
      deliveryKeys.add(input.idempotencyKey);
      return { status: duplicate ? "duplicate" : "queued" };
    });
    const db = {
      automationRule: { findMany: vi.fn().mockResolvedValue([{
        id: "rule-watch", version: 1, createdAt: new Date(), condition: { type: "watch_minutes_gte", minutes: 1 },
        actions: [{ type: "line_push", message: "感謝觀看" }],
      }]) },
      automationExecutionLog: {
        create: vi.fn().mockResolvedValueOnce({ id: "log-watch" }).mockRejectedValueOnce(conflict),
        findUnique: vi.fn().mockResolvedValue({ id: "log-watch", status: "failed", startedAt: new Date() }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update: vi.fn()
          .mockRejectedValueOnce(new Error("completion write failed"))
          .mockResolvedValueOnce({})
          .mockResolvedValueOnce({}),
      },
      automationVoucherGrant: {}, product: {}, customerTagAssignment: {},
      lineOfficialAccount: {}, lineUserIdentity: {}, lineDelivery: {},
    };
    const firstHeartbeat = {
      ...event,
      eventId: "watch-duration:registration-1:1",
      liveId: "live-a",
      trigger: "webinar_attended_duration_gte" as const,
      subjectType: "buyer_registration" as const,
      subjectId: "registration-1",
      watchSecondsTotal: 60,
    };

    await expect(dispatchAutomationEvent(db as never, firstHeartbeat)).resolves.toEqual([{ ruleId: "rule-watch", status: "failed" }]);
    // The next watch pass finds the same event (same registration and threshold) and reclaims it.
    await expect(dispatchAutomationEvent(db as never, { ...firstHeartbeat, watchSecondsTotal: 90 }))
      .resolves.toEqual([{ ruleId: "rule-watch", status: "completed" }]);
    expect(mocks.enqueueLineNotification).toHaveBeenCalledTimes(2);
    expect(deliveryKeys).toHaveLength(1);
    expect(mocks.enqueueLineNotification.mock.calls[0]?.[1].idempotencyKey)
      .toBe(mocks.enqueueLineNotification.mock.calls[1]?.[1].idempotencyKey);
  });
});

describe("A2-08 request-path claim under a merchant save", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("CSRF_SECRET", "automation-workflow-test-secret-longer-than-32-bytes");
  });
  afterEach(() => vi.unstubAllEnvs());

  const lockWaitGivenUp = () => new Prisma.PrismaClientKnownRequestError("canceling statement due to lock timeout", {
    code: "P2010", clientVersion: Prisma.prismaVersion.client, meta: { code: "55P03" },
  });

  /**
   * Rules whose claim transaction gives up on the rule row (or fails with
   * `claimError`); every statement run inside a transaction is recorded.
   */
  function heldRuleDb(options: { recordFails?: boolean; claimError?: () => unknown; rules?: string[] } = {}) {
    const statements: string[] = [];
    const deferredRows = { createMany: options.recordFails ? vi.fn().mockRejectedValue(new Error("synthetic outage")) : vi.fn().mockResolvedValue({ count: 1 }) };
    const claimError = options.claimError ?? lockWaitGivenUp;
    const tx = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => { statements.push(strings.join("?")); return []; }),
      automationExecutionLog: { create: vi.fn().mockRejectedValue(claimError()) },
      automationDeferredDispatch: deferredRows,
    };
    return {
      statements,
      tx,
      automationRule: { findMany: vi.fn().mockResolvedValue((options.rules ?? ["rule-1"]).map((id) => ({ id, condition: { type: "always" }, actions: [{ type: "add_customer_tag", tag: "VIP" }] }))) },
      automationExecutionLog: { create: vi.fn(), update: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
      automationDeferredDispatch: deferredRows,
      customerTagAssignment: { upsert: vi.fn() },
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown, transactionOptions: unknown) => {
        expect(transactionOptions).toEqual({ maxWait: 5_000, timeout: 10_000 });
        return fn(tx);
      }),
    };
  }

  const registration = {
    vendorId: "vendor-1",
    eventId: "form-registered:submission-1",
    trigger: "form_registered" as const,
    subjectType: "buyer_registration" as const,
    subjectId: "submission-1",
    subjectKeyHash: "customer-hash",
    recipientEmail: "lead@example.test",
  };

  it("lists exactly the triggers a request fires; the job-run triggers keep waiting", () => {
    expect([...DEFERRABLE_AUTOMATION_TRIGGERS].sort()).toEqual(["consultation_booked", "consultation_no_show", "form_registered", "payment_paid"]);
    expect(AVAILABLE_AUTOMATION_TRIGGERS.filter((trigger) => !isDeferrableAutomationTrigger(trigger)).sort())
      .toEqual(["form_no_show", "viewer_watch_progress", "webinar_attended_duration_gte"]);
    expect(DEFERRABLE_AUTOMATION_TRIGGERS.map((trigger) => deferrableAutomationEventId(trigger, "s-1"))).toEqual([
      "form-registered:s-1", "consultation-booked:s-1", "consultation-no-show:s-1", "payment-paid:s-1",
    ]);
  });

  it("bounds the claim's lock wait, runs nothing and records the rule for the job when the wait is given up", async () => {
    const db = heldRuleDb();
    await expect(dispatchAutomationEventOnDb(db as never, registration)).resolves.toEqual([{ ruleId: "rule-1", status: "deferred" }]);
    // One statement for both limits (#671 review MINOR-1), then the record's own short lock_timeout (NIT).
    expect(db.statements).toEqual([
      "SELECT pg_catalog.set_config('lock_timeout', '2s', true), pg_catalog.set_config('statement_timeout', '3s', true)",
      "SELECT pg_catalog.set_config('lock_timeout', '2s', true)",
    ]);
    expect(db.automationExecutionLog.create).not.toHaveBeenCalled();
    expect(db.customerTagAssignment.upsert).not.toHaveBeenCalled();
    expect(db.automationDeferredDispatch.createMany).toHaveBeenCalledWith({
      data: [{ vendorId: "vendor-1", ruleId: "rule-1", trigger: "form_registered", subjectId: "submission-1" }],
      skipDuplicates: true,
    });
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), { source: "automation_dispatch", operation: "claim_deferred" }, { level: "warning" });
  });

  it("does not report a deferral again when the row already exists (the job deferring its own row)", async () => {
    const db = heldRuleDb();
    db.automationDeferredDispatch.createMany.mockResolvedValue({ count: 0 });
    await expect(dispatchAutomationEventOnDb(db as never, registration)).resolves.toEqual([{ ruleId: "rule-1", status: "deferred" }]);
    expect(mocks.captureOperationalError).not.toHaveBeenCalled();
  });

  it.each([
    ["P2028", "Transaction API error: Unable to start a transaction in the given time."],
    ["P2024", "Timed out fetching a new connection from the connection pool."],
  ])("defers a claim whose transaction could not start (%s) and runs the event's next rule (#671 review MINOR-1)", async (code, message) => {
    const unavailable = () => new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: Prisma.prismaVersion.client });
    const db = heldRuleDb({ rules: ["rule-1", "rule-2"] });
    // The first claim cannot start its transaction; the second one gets its log.
    db.$transaction
      .mockImplementationOnce(async () => { throw unavailable(); })
      .mockImplementationOnce(async (fn: (client: typeof db.tx) => unknown) => fn(db.tx))
      .mockImplementationOnce(async (fn: (client: typeof db.tx) => unknown) => fn({
        ...db.tx,
        automationExecutionLog: { create: vi.fn().mockResolvedValue({ id: "log-2", createdAt: new Date() }) },
      }));
    db.automationExecutionLog.update.mockResolvedValue({});
    db.customerTagAssignment.upsert.mockResolvedValue({});
    await expect(dispatchAutomationEventOnDb(db as never, registration)).resolves.toEqual([
      { ruleId: "rule-1", status: "deferred" },
      { ruleId: "rule-2", status: "completed" },
    ]);
    expect(db.automationDeferredDispatch.createMany).toHaveBeenCalledWith({
      data: [{ vendorId: "vendor-1", ruleId: "rule-1", trigger: "form_registered", subjectId: "submission-1" }],
      skipDuplicates: true,
    });
    expect(db.customerTagAssignment.upsert).toHaveBeenCalledTimes(1);
  });

  it("keeps throwing any other claim error (nothing is deferred on it)", async () => {
    const other = heldRuleDb({ claimError: () => new Error("synthetic disk full") });
    await expect(dispatchAutomationEventOnDb(other as never, registration)).rejects.toThrow("synthetic disk full");
    expect(other.automationDeferredDispatch.createMany).not.toHaveBeenCalled();
  });

  it("builds the same idempotency key the claim stores for a deferrable trigger", async () => {
    const db = heldRuleDb();
    db.tx.automationExecutionLog.create.mockResolvedValue({ id: "log-1", createdAt: new Date() });
    db.automationExecutionLog.update.mockResolvedValue({});
    db.customerTagAssignment.upsert.mockResolvedValue({});
    db.automationRule.findMany.mockResolvedValue([{ id: "rule-1", version: 4, condition: { type: "always" }, actions: [{ type: "add_customer_tag", tag: "VIP" }] }]);
    await dispatchAutomationEventOnDb(db as never, registration);
    const stored = db.tx.automationExecutionLog.create.mock.calls[0]?.[0].data.idempotencyKey;
    expect(stored).toBe(deferrableExecutionIdempotencyKey({ vendorId: "vendor-1", ruleId: "rule-1", ruleVersion: 4, trigger: "form_registered", subjectId: "submission-1" }));
  });

  it("reports a deferral it could not record, without failing the event", async () => {
    const db = heldRuleDb({ recordFails: true });
    await expect(dispatchAutomationEventOnDb(db as never, registration)).resolves.toEqual([{ ruleId: "rule-1", status: "deferred_unrecorded" }]);
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), { source: "automation_dispatch", operation: "claim_defer_failed" }, undefined);
  });

  it("keeps a job-run trigger's claim outside any bounded transaction (it waits for the save as before)", async () => {
    const db = heldRuleDb();
    db.automationExecutionLog.create.mockResolvedValue({ id: "log-1", createdAt: new Date() });
    db.automationExecutionLog.update.mockResolvedValue({});
    db.customerTagAssignment.upsert.mockResolvedValue({});
    const noShow = { ...registration, trigger: "form_no_show" as const, eventId: "form-no-show:submission-1:1" };
    await expect(dispatchAutomationEventOnDb(db as never, noShow)).resolves.toEqual([{ ruleId: "rule-1", status: "completed" }]);
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.automationDeferredDispatch.createMany).not.toHaveBeenCalled();
  });
});
