import { Prisma } from "@prisma/client";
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

describe("loadFollowupTrioState", () => {
  it("reads only the session vendor's trio rules and payment_paid rules, and reports grants, a deleted step and other payment rules", async () => {
    const trioIds = FOLLOWUP_TRIO_KINDS.map((kind) => followupTrioRuleId("vendor-1", kind));
    const findMany = vi.fn().mockResolvedValue([
      { id: followupTrioRuleId("vendor-1", "watched_not_bought"), isActive: false, trigger: "viewer_watch_progress", _count: { steps: 0 } },
      { id: followupTrioRuleId("vendor-1", "purchased"), isActive: true, trigger: "payment_paid", _count: { steps: 0 } },
      { id: "merchant-thanks", isActive: true, trigger: "payment_paid", _count: { steps: 0 } },
    ]);
    const states = await loadFollowupTrioState({ automationRule: { findMany } } as never, { id: "vendor-1", betaFeatureGrants: ["automation_watch_progress"] });
    expect(findMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", OR: [{ id: { in: trioIds } }, { trigger: "payment_paid" }] },
      select: { id: true, isActive: true, trigger: true, _count: { select: { steps: true } } },
    });
    expect(states).toEqual([
      { kind: "no_show", status: "not_created", available: false, missingFeatures: ["未出席追蹤"] },
      { kind: "watched_not_bought", status: "inactive", available: false, missingFeatures: ["延遲寄送"], stepMissing: true },
      { kind: "purchased", status: "active", available: true, missingFeatures: [], otherPaymentRules: 1 },
    ]);
  });
});

describe("applyFollowupTrio in one transaction", () => {
  const actor = { actorId: "user-1", actorLabel: "owner", ipAddress: null, userAgent: null };

  function fakeDb(otherPaymentRules = 0) {
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(0),
      automationRule: { createMany: vi.fn().mockResolvedValue({ count: 1 }), count: vi.fn().mockResolvedValue(otherPaymentRules), findFirst: vi.fn().mockResolvedValue(null) },
      automationRuleStep: { create: vi.fn() },
      auditLog: { create: vi.fn() },
    };
    const db = { $transaction: vi.fn((callback: (client: typeof tx) => unknown) => callback(tx)) };
    return { db, tx };
  }

  it("writes nothing for a rule whose closed-beta grant is missing, and audits each rule it creates inside the transaction", async () => {
    const { db, tx } = fakeDb();
    const result = await applyFollowupTrio(db as never, { vendor: { id: "vendor-1", betaFeatureGrants: [] }, emails: FOLLOWUP_TRIO_DEFAULT_EMAILS, actor });
    expect(result).toEqual({ status: "applied", outcomes: [
      { kind: "no_show", outcome: "needs_platform" },
      { kind: "watched_not_bought", outcome: "needs_platform" },
      { kind: "purchased", outcome: "created" },
    ] });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    // Re-review N-1: the lock wait is bounded before any rule is read or written.
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect((tx.$executeRaw.mock.calls[0][0] as TemplateStringsArray).join("")).toBe("SET LOCAL lock_timeout = '5s'");
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.automationRule.createMany.mock.invocationCallOrder[0]);
    expect(tx.automationRule.createMany).toHaveBeenCalledTimes(1);
    expect(tx.automationRule.createMany.mock.calls[0][0]).toMatchObject({
      data: [{ id: followupTrioRuleId("vendor-1", "purchased"), vendorId: "vendor-1", trigger: "payment_paid", isActive: false }],
      skipDuplicates: true,
    });
    expect(tx.automationRuleStep.create).not.toHaveBeenCalled();
    expect(tx.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      vendorId: "vendor-1", actorId: "user-1", action: "create_automation_followup_trio", targetId: followupTrioRuleId("vendor-1", "purchased"),
    }) });
  });

  it("skips 已購買 by default when the vendor has other payment_paid rules, and creates it when asked", async () => {
    const skipped = fakeDb(2);
    await expect(applyFollowupTrio(skipped.db as never, { vendor: { id: "vendor-1", betaFeatureGrants: [] }, emails: FOLLOWUP_TRIO_DEFAULT_EMAILS, actor }))
      .resolves.toMatchObject({ outcomes: [{ kind: "no_show" }, { kind: "watched_not_bought" }, { kind: "purchased", outcome: "skipped" }] });
    expect(skipped.tx.automationRule.createMany).not.toHaveBeenCalled();
    expect(skipped.tx.automationRule.count).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", trigger: "payment_paid", id: { not: followupTrioRuleId("vendor-1", "purchased") } },
    });

    const asked = fakeDb(2);
    await expect(applyFollowupTrio(asked.db as never, { vendor: { id: "vendor-1", betaFeatureGrants: [] }, emails: FOLLOWUP_TRIO_DEFAULT_EMAILS, actor, purchased: "create" }))
      .resolves.toMatchObject({ outcomes: [{ kind: "no_show" }, { kind: "watched_not_bought" }, { kind: "purchased", outcome: "created" }] });
    expect(asked.tx.automationRule.count).not.toHaveBeenCalled();

    const refused = fakeDb(0);
    await expect(applyFollowupTrio(refused.db as never, { vendor: { id: "vendor-1", betaFeatureGrants: [] }, emails: FOLLOWUP_TRIO_DEFAULT_EMAILS, actor, purchased: "skip" }))
      .resolves.toMatchObject({ outcomes: [{ kind: "no_show" }, { kind: "watched_not_bought" }, { kind: "purchased", outcome: "skipped" }] });
    expect(refused.tx.automationRule.createMany).not.toHaveBeenCalled();
  });

  it("answers busy, instead of failing, when a rule stays locked past the lock timeout (re-review N-1)", async () => {
    const lockTimeout = new Prisma.PrismaClientKnownRequestError("Transaction already closed", { code: "P2028", clientVersion: "test" });
    const db = { $transaction: vi.fn().mockRejectedValue(lockTimeout) };
    await expect(applyFollowupTrio(db as never, { vendor: { id: "vendor-1", betaFeatureGrants: [] }, emails: FOLLOWUP_TRIO_DEFAULT_EMAILS, actor }))
      .resolves.toEqual({ status: "busy" });
    const other = { $transaction: vi.fn().mockRejectedValue(new Error("boom")) };
    await expect(applyFollowupTrio(other as never, { vendor: { id: "vendor-1", betaFeatureGrants: [] }, emails: FOLLOWUP_TRIO_DEFAULT_EMAILS, actor }))
      .rejects.toThrow("boom");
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

