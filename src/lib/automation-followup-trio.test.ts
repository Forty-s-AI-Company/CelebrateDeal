import { describe, expect, it, vi } from "vitest";
import {
  automationConditionMatches,
  automationConditionStopsOnPurchase,
  isAutomationRuleRunnableForVendor,
  parseAutomationRule,
  type AutomationEvent,
} from "@/lib/automation-workflow";
import { automationConditionStopsOnPurchase as predicateFromLeafModule } from "@/lib/automation-stop-on-purchase";
import {
  applyFollowupTrio,
  followupTrioRuleId,
  loadFollowupTrioState,
  parseFollowupTrioEmails,
} from "@/lib/automation-followup-trio";
import {
  FOLLOWUP_TRIO_DEFAULT_EMAILS,
  FOLLOWUP_TRIO_KINDS,
  followupTrioEmailFieldName,
} from "@/lib/automation-followup-trio-content";

const watchEvent = (overrides: Partial<AutomationEvent> = {}): AutomationEvent => ({
  vendorId: "vendor-1",
  eventId: "event-1",
  trigger: "viewer_watch_progress",
  subjectType: "viewer_session",
  subjectId: "session-1",
  subjectKeyHash: "hash",
  watchPercent: 80,
  ...overrides,
});

describe("stopOnPurchase watch conditions (WO-B5)", () => {
  it("parses only `stopOnPurchase: true` on the two watch conditions", () => {
    const parse = (condition: unknown) => parseAutomationRule({ id: "r", condition, actions: [{ type: "add_customer_tag", tag: "t" }] });
    expect(parse({ type: "watch_percent_gte", percent: 50, stopOnPurchase: true })?.condition).toEqual({ type: "watch_percent_gte", percent: 50, stopOnPurchase: true });
    expect(parse({ type: "watch_minutes_gte", minutes: 15, stopOnPurchase: true })).not.toBeNull();
    expect(parse({ type: "watch_percent_gte", percent: 50, stopOnPurchase: false })).toBeNull();
    expect(parse({ type: "watch_percent_gte", percent: 50, stopOnPurchase: "yes" })).toBeNull();
    expect(parse({ type: "order_amount_gte", amountCents: 100, stopOnPurchase: true })).toBeNull();
    expect(parse({ type: "always", stopOnPurchase: true })).toBeNull();
  });

  it("keeps the rule runnable for a vendor holding the grant", () => {
    const vendor = { betaFeatureGrants: ["automation_watch_progress"] };
    expect(isAutomationRuleRunnableForVendor({ trigger: "viewer_watch_progress", condition: { type: "watch_percent_gte", percent: 50, stopOnPurchase: true } }, vendor)).toBe(true);
  });

  it("matches only a known non-purchaser and fails closed when the purchase state is unknown", () => {
    const condition = { type: "watch_percent_gte", percent: 50, stopOnPurchase: true } as const;
    expect(automationConditionMatches(condition, watchEvent({ hasPurchased: false }))).toBe(true);
    expect(automationConditionMatches(condition, watchEvent({ hasPurchased: true }))).toBe(false);
    expect(automationConditionMatches(condition, watchEvent())).toBe(false);
    expect(automationConditionMatches(condition, watchEvent({ hasPurchased: false, watchPercent: 49 }))).toBe(false);
    const minutes = { type: "watch_minutes_gte", minutes: 10, stopOnPurchase: true } as const;
    const durationEvent = watchEvent({ trigger: "webinar_attended_duration_gte", watchPercent: undefined, watchSecondsTotal: 600 });
    expect(automationConditionMatches(minutes, { ...durationEvent, hasPurchased: false })).toBe(true);
    expect(automationConditionMatches(minutes, { ...durationEvent, hasPurchased: true })).toBe(false);
  });

  it("leaves a condition without stopOnPurchase unchanged by the purchase state", () => {
    const condition = { type: "watch_percent_gte", percent: 50 } as const;
    expect(automationConditionMatches(condition, watchEvent())).toBe(true);
    expect(automationConditionMatches(condition, watchEvent({ hasPurchased: true }))).toBe(true);
  });

  it("recognizes a stop-on-purchase condition from raw JSON, in both modules", () => {
    for (const predicate of [automationConditionStopsOnPurchase, predicateFromLeafModule]) {
      expect(predicate({ type: "watch_percent_gte", percent: 50, stopOnPurchase: true })).toBe(true);
      expect(predicate({ type: "watch_minutes_gte", minutes: 5, stopOnPurchase: true })).toBe(true);
      expect(predicate({ type: "watch_percent_gte", percent: 50 })).toBe(false);
      expect(predicate({ type: "watch_percent_gte", percent: 50, stopOnPurchase: "true" })).toBe(false);
      expect(predicate({ type: "order_amount_gte", amountCents: 100, stopOnPurchase: true })).toBe(false);
      expect(predicate(null)).toBe(false);
      expect(predicate([])).toBe(false);
      expect(predicate("watch_percent_gte")).toBe(false);
    }
  });
});

describe("follow-up trio rule ids", () => {
  it("are stable per vendor and kind, and differ across vendors and kinds", () => {
    const first = FOLLOWUP_TRIO_KINDS.map((kind) => followupTrioRuleId("vendor-a", kind));
    expect(FOLLOWUP_TRIO_KINDS.map((kind) => followupTrioRuleId("vendor-a", kind))).toEqual(first);
    expect(new Set(first).size).toBe(3);
    for (const id of first) expect(id).toMatch(/^aft_[0-9a-f]{32}$/);
    const other = FOLLOWUP_TRIO_KINDS.map((kind) => followupTrioRuleId("vendor-b", kind));
    expect(other.some((id) => first.includes(id))).toBe(false);
  });
});

describe("parseFollowupTrioEmails", () => {
  it("accepts the default texts and falls back to them when nothing is sent", () => {
    expect(parseFollowupTrioEmails({})).toEqual({ ok: true, emails: FOLLOWUP_TRIO_DEFAULT_EMAILS });
    expect(parseFollowupTrioEmails(FOLLOWUP_TRIO_DEFAULT_EMAILS)).toEqual({ ok: true, emails: FOLLOWUP_TRIO_DEFAULT_EMAILS });
  });

  it("keeps an edited text", () => {
    const result = parseFollowupTrioEmails({ purchased: { subject: "謝謝你", body: "{{vendor_name}} 會再寄上課資訊。" } });
    expect(result).toEqual({ ok: true, emails: { ...FOLLOWUP_TRIO_DEFAULT_EMAILS, purchased: { subject: "謝謝你", body: "{{vendor_name}} 會再寄上課資訊。" } } });
  });

  it("rejects a link, a variable the trigger does not supply, and an empty body, by kind", () => {
    expect(parseFollowupTrioEmails({ watched_not_bought: { subject: "嗨", body: "請看 https://evil.example" } })).toEqual({ ok: false, invalid: ["watched_not_bought"] });
    expect(parseFollowupTrioEmails({ purchased: { subject: "嗨 {{name}}", body: "謝謝" } })).toEqual({ ok: false, invalid: ["purchased"] });
    expect(parseFollowupTrioEmails({ purchased: { subject: "嗨", body: "" } })).toEqual({ ok: false, invalid: ["purchased"] });
    expect(parseFollowupTrioEmails({
      watched_not_bought: { subject: "第一行\n第二行", body: "內容" },
      purchased: { subject: "嗨", body: "www.example.com" },
    })).toEqual({ ok: false, invalid: ["watched_not_bought", "purchased"] });
  });

  it("names its form fields by kind and part", () => {
    expect(followupTrioEmailFieldName("purchased", "body")).toBe("purchased_body");
  });
});

describe("loadFollowupTrioState", () => {
  it("reads only the session vendor's three rule ids and reports the grants each rule lacks", async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: followupTrioRuleId("vendor-1", "purchased"), isActive: true }]);
    const states = await loadFollowupTrioState({ automationRule: { findMany } } as never, { id: "vendor-1", betaFeatureGrants: ["automation_watch_progress"] });
    expect(findMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", id: { in: FOLLOWUP_TRIO_KINDS.map((kind) => followupTrioRuleId("vendor-1", kind)) } },
      select: { id: true, isActive: true },
    });
    expect(states).toEqual([
      { kind: "no_show", status: "not_created", available: false, missingFeatures: ["未出席追蹤"] },
      { kind: "watched_not_bought", status: "not_created", available: false, missingFeatures: ["延遲寄送"] },
      { kind: "purchased", status: "active", available: true, missingFeatures: [] },
    ]);
  });
});

describe("applyFollowupTrio without grants", () => {
  it("writes nothing for a rule whose closed-beta grant is missing", async () => {
    const createMany = vi.fn().mockResolvedValue({ count: 1 });
    const stepCreate = vi.fn();
    const tx = { automationRule: { createMany }, automationRuleStep: { create: stepCreate } };
    const db = { automationRule: { findFirst: vi.fn() }, $transaction: vi.fn((callback: (client: typeof tx) => unknown) => callback(tx)) };
    const result = await applyFollowupTrio(db as never, { vendor: { id: "vendor-1", betaFeatureGrants: [] }, emails: FOLLOWUP_TRIO_DEFAULT_EMAILS });
    expect(result.outcomes).toEqual([
      { kind: "no_show", outcome: "needs_platform" },
      { kind: "watched_not_bought", outcome: "needs_platform" },
      { kind: "purchased", outcome: "created" },
    ]);
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany.mock.calls[0][0]).toMatchObject({
      data: [{ id: followupTrioRuleId("vendor-1", "purchased"), vendorId: "vendor-1", trigger: "payment_paid", isActive: false }],
      skipDuplicates: true,
    });
    expect(stepCreate).not.toHaveBeenCalled();
  });
});
