import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BETA_PLAN, BETA_PLAN_CODE } from "@/lib/beta-plan";
import { applyBetaPlan, endBetaPlan } from "@/lib/beta-plan-admin";
import { runBillingCycleJob } from "@/lib/billing-cycle-job";
import { getDb } from "@/lib/db";
import { admitLiveViewer } from "@/lib/live-quota-admission";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { StreamQuotaExceededError } from "@/lib/stream-quota";
import { recordStreamUsageLedgerEntry } from "@/lib/stream-usage";
import { countVendorsWithoutPlan, loadVendorPlanOverviews } from "@/lib/vendor-plan-overview";

// O-22 / A21-05 on the disposable PostgreSQL database: applying and ending the
// closed-beta plan, against the real playback check, payment webhook and
// monthly settlement. Every vendor, plan and payment is synthetic; the only
// provider is the local demo provider (no money moves).
const db = getDb();
const vendorIds: string[] = [];
const planIds: string[] = [];
const actor = { actorUserId: "synthetic-platform-admin", ipAddress: "203.0.113.7", userAgent: "synthetic-agent" };
const MINUTE = 60_000;

async function removeUnusedBetaPlan() {
  await db.billingPlan.deleteMany({ where: { code: BETA_PLAN_CODE, subscriptions: { none: {} } } });
}

beforeEach(async () => {
  vi.stubEnv("CSRF_SECRET", "beta-plan-disposable-secret-longer-than-thirty-two-bytes");
  await removeUnusedBetaPlan();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  const vendors = vendorIds.splice(0);
  await db.webhookEvent.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.auditLog.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.vendor.deleteMany({ where: { id: { in: vendors } } });
  await db.billingPlan.deleteMany({ where: { id: { in: planIds.splice(0) } } });
  await removeUnusedBetaPlan();
});

afterAll(async () => { await db.$disconnect(); });

async function createVendor(label = "beta") {
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `封測 ${label}`, slug: `a2105-${label}-${suffix}`, email: `a2105-${suffix}@example.test` } });
  vendorIds.push(vendor.id);
  return vendor;
}

async function createPaidPlan() {
  const suffix = randomUUID();
  const plan = await db.billingPlan.create({
    data: { name: "付費方案", code: `a2105-paid-${suffix}`, monthlyPriceCents: 598_000, includedStreamMinutes: 300_000, includedStorageMinutes: 9, includedCredits: 8_000 },
  });
  planIds.push(plan.id);
  return plan;
}

/** A plan checkout as platform-plan-checkout.ts stores it, still waiting for its payment. */
async function pendingPlanCheckout(vendorId: string) {
  const plan = await createPaidPlan();
  const subscription = await db.vendorSubscription.create({ data: { vendorId, planId: plan.id, paymentMode: "platform", status: "pending_payment" } });
  const orderNumber = `PLAN-${randomUUID()}`;
  await db.paymentTransaction.create({
    data: {
      vendorId, providerName: "demo", orderNumber, paymentMode: "platform", purpose: "platform_subscription", status: "pending", currency: "TWD",
      grossAmountCents: plan.monthlyPriceCents, netAmountCents: plan.monthlyPriceCents,
      metadata: { billingPurpose: "platform_subscription_checkout", platformSubscriptionId: subscription.id, billingPlanId: plan.id },
    },
  });
  const pay = () => processPaymentWebhook(PaymentWebhookPayload.parse({
    provider: "demo", eventId: `evt-${randomUUID()}`, eventType: "paid", vendorId, orderNumber, grossAmountCents: plan.monthlyPriceCents, currency: "TWD",
  }));
  return { plan, subscription, pay };
}

/**
 * The real database, but `hold` runs right after a transaction has read the
 * vendor's active plans and before it writes. The overlap is then certain
 * instead of a matter of timing, so a weaker isolation level always shows.
 */
function pausedAfterRead(hold: () => Promise<unknown>): Pick<typeof db, "$transaction"> {
  const run = (operation: (tx: Prisma.TransactionClient) => Promise<unknown>, options?: object) => db.$transaction((tx) => operation(new Proxy(tx, {
    get(target, property) {
      if (property !== "vendorSubscription") return Reflect.get(target, property);
      return new Proxy(target.vendorSubscription, {
        get(delegate, method) {
          if (method !== "findMany") return Reflect.get(delegate, method);
          return async (args: Prisma.VendorSubscriptionFindManyArgs) => {
            const rows = await delegate.findMany(args);
            await hold();
            return rows;
          };
        },
      });
    },
  })), options);
  return { $transaction: run } as unknown as Pick<typeof db, "$transaction">;
}

/** Releases everyone once `size` callers have arrived; later callers (retries) pass straight through. */
function barrier(size: number) {
  let arrived = 0;
  let release!: () => void;
  const open = new Promise<void>((resolve) => { release = resolve; });
  return () => {
    arrived += 1;
    if (arrived >= size) release();
    return open;
  };
}

/** Runs `operation` at the first call only, so a retried transaction does not repeat it. */
function once(operation: () => Promise<unknown>) {
  let started: Promise<unknown> | undefined;
  return () => (started ??= operation());
}

function subscriptions(vendorId: string) {
  return db.vendorSubscription.findMany({ where: { vendorId }, orderBy: { createdAt: "asc" }, include: { plan: { select: { code: true } } } });
}

function usageLimit(vendorId: string) {
  return db.vendorUsageLimit.findUnique({ where: { vendorId } });
}

function audits(vendorId: string) {
  return db.auditLog.findMany({ where: { vendorId, action: { in: ["apply_beta_plan", "end_beta_plan"] } }, orderBy: { createdAt: "asc" } });
}

/** A publish-ready VOD Live playing now, so the real admission and heartbeat run against it. */
async function playingLive(vendorId: string) {
  const key = randomUUID().slice(0, 12);
  const form = await db.registrationForm.create({
    data: {
      vendorId, name: "報名表", slug: `a2105-form-${key}`, headline: "報名",
      fields: [{ key: "name", label: "姓名", type: "text", required: true }, { key: "email", label: "Email", type: "email", required: true }],
    },
  });
  const video = await db.video.create({
    data: { vendorId, title: "預錄影片", sourceType: "url", videoUrl: "https://media.example.test/a2105.m3u8", durationSec: 3_600, status: "ready" },
  });
  const template = await db.messageTemplate.create({
    data: { vendorId, name: "報名成功", channel: "email", trigger: "registration_confirmed", subject: "報名成功 {{live_title}}", body: "{{name}} {{live_url}}\n{{unsubscribe_url}}", isActive: true },
  });
  return db.live.create({
    data: {
      vendorId, formId: form.id, videoId: video.id, messageTemplateId: template.id, title: "封測直播", slug: `a2105-live-${key}`,
      scheduledAt: new Date(Date.now() - 10 * MINUTE), status: "scheduled", streamMode: "vod",
      quotaPolicy: { version: 1, affiliateMode: "enabled", maxConcurrentViewers: 100 },
    },
  });
}

function currentMonthKey() {
  return new Date().toISOString().slice(0, 7);
}

async function setMonthlyUsage(vendorId: string, watchSeconds: number) {
  const monthKey = currentMonthKey();
  await db.streamUsageMonthlyCounter.upsert({
    where: { vendorId_monthKey: { vendorId, monthKey } },
    create: { vendorId, monthKey, watchSeconds },
    update: { watchSeconds },
  });
}

describe("applying the closed-beta plan (PostgreSQL, O-22)", () => {
  it("creates the free, unsold plan with Growth's quota, the subscription, the limits and one audit row, for that vendor only", async () => {
    const vendor = await createVendor();
    const other = await createVendor("other");
    const now = new Date("2026-12-20T03:00:00.000Z");

    await expect(applyBetaPlan(db, { vendorId: vendor.id, now, ...actor })).resolves.toEqual({ status: "applied", vendorId: vendor.id });

    const plan = await db.billingPlan.findUniqueOrThrow({ where: { code: BETA_PLAN_CODE } });
    expect(plan).toMatchObject(BETA_PLAN);
    expect(plan).toMatchObject({ isActive: false, monthlyPriceCents: 0, includedStreamMinutes: 90_000, includedStorageMinutes: 3_000, includedCredits: 20_000, includedEvents: 80, includedAffiliates: 30 });
    const [subscription, ...more] = await subscriptions(vendor.id);
    expect(more).toEqual([]);
    expect(subscription).toMatchObject({ planId: plan.id, status: "active", paymentMode: "platform", billingCycleDay: 5, startedAt: now, endedAt: null });
    expect(await usageLimit(vendor.id)).toMatchObject({
      billingPlanId: plan.id, entitlementStatus: "active", streamMinutesLimit: 90_000, storageMinutesLimit: 3_000, creditsLimit: 20_000,
      streamMinutesUsed: 0, resetAt: new Date("2027-01-01T00:00:00.000Z"),
    });
    const [audit, ...moreAudits] = await audits(vendor.id);
    expect(moreAudits).toEqual([]);
    expect(audit).toMatchObject({
      actorId: actor.actorUserId, actorLabel: "platform_admin", action: "apply_beta_plan", targetType: "VendorSubscription", targetId: subscription!.id,
      ipAddress: actor.ipAddress, userAgent: actor.userAgent,
      before: { subscription: null, usageLimit: null },
      after: { plan: { code: BETA_PLAN_CODE }, usageLimit: { streamMinutesLimit: 90_000 } },
    });

    expect(await subscriptions(other.id)).toEqual([]);
    expect(await usageLimit(other.id)).toBeNull();
    expect(await audits(other.id)).toEqual([]);
  });

  it("does nothing the second time", async () => {
    const vendor = await createVendor();
    await applyBetaPlan(db, { vendorId: vendor.id, ...actor });
    const before = [await subscriptions(vendor.id), await usageLimit(vendor.id)];

    await expect(applyBetaPlan(db, { vendorId: vendor.id, ...actor })).resolves.toEqual({ status: "already_applied", vendorId: vendor.id });

    expect([await subscriptions(vendor.id), await usageLimit(vendor.id)]).toEqual(before);
    expect(await audits(vendor.id)).toHaveLength(1);
  });

  it("leaves one plan when several administrators apply it at the same time", async () => {
    const vendor = await createVendor();
    const results = await Promise.all(Array.from({ length: 4 }, () => applyBetaPlan(db, { vendorId: vendor.id, ...actor })));

    expect(results.filter((result) => result.status === "applied")).toHaveLength(1);
    expect(results.filter((result) => result.status !== "applied").every((result) => ["already_applied", "busy"].includes(result.status))).toBe(true);
    expect(await subscriptions(vendor.id)).toHaveLength(1);
    expect(await db.vendorUsageLimit.count({ where: { vendorId: vendor.id } })).toBe(1);
    expect(await audits(vendor.id)).toHaveLength(1);
  });

  it("never leaves two active plans when two applications have both read \"no plan\"", async () => {
    // Plan and limit rows exist already, so no unique key can hide a lost
    // isolation level: only Serializable stops the second application.
    await db.billingPlan.create({ data: { ...BETA_PLAN } });
    for (let round = 0; round < 5; round += 1) {
      const vendor = await createVendor("overlap");
      await db.vendorUsageLimit.create({ data: { vendorId: vendor.id, resetAt: new Date("2026-12-31T00:00:00.000Z") } });
      const paused = pausedAfterRead(barrier(2));
      const results = await Promise.all([1, 2].map(() => applyBetaPlan(paused, { vendorId: vendor.id, ...actor })));
      expect(results.map((result) => result.status).sort()).toEqual(["already_applied", "applied"]);
      expect((await subscriptions(vendor.id)).map((row) => row.status)).toEqual(["active"]);
      expect(await audits(vendor.id)).toHaveLength(1);
    }
  });

  it("creates the plan row once when two vendors get it first at the same time", async () => {
    const [first, second] = [await createVendor("first"), await createVendor("second")];
    const results = await Promise.all([first, second].map((vendor) => applyBetaPlan(db, { vendorId: vendor.id, ...actor })));
    expect(results.map((result) => result.status)).toEqual(["applied", "applied"]);
    expect(await db.billingPlan.count({ where: { code: BETA_PLAN_CODE } })).toBe(1);
  });

  it("uses an existing plan row as it is, and refuses one that charges, is on sale or has no limit", async () => {
    const row = await db.billingPlan.create({ data: { ...BETA_PLAN, name: "封測方案（調整過）", includedStreamMinutes: 60_000 } });
    const vendor = await createVendor();
    await expect(applyBetaPlan(db, { vendorId: vendor.id, ...actor })).resolves.toMatchObject({ status: "applied" });
    expect(await usageLimit(vendor.id)).toMatchObject({ streamMinutesLimit: 60_000 });
    expect(await db.billingPlan.findUniqueOrThrow({ where: { id: row.id } })).toEqual(row);

    const refused = await createVendor("refused");
    const charges = [
      "monthlyPriceCents", "overageCreditCostCents", "overflowWatchHourPriceCents", "overflowEventUnitPriceCents", "overflowAffiliateUnitPriceCents",
      "overflowStorageMinutePriceCents", "paymentServiceFeeCents", "transactionFeeRateBps", "affiliateManagementFeeCents",
    ].map((field) => ({ [field]: 1 }));
    for (const data of [...charges, { isActive: true }, { includedStreamMinutes: 0 }]) {
      await db.billingPlan.update({ where: { id: row.id }, data: { ...BETA_PLAN, ...data } });
      await expect(applyBetaPlan(db, { vendorId: refused.id, ...actor })).resolves.toEqual({ status: "plan_invalid", vendorId: refused.id });
    }
    expect(await subscriptions(refused.id)).toEqual([]);
    expect(await usageLimit(refused.id)).toBeNull();
  });

  it("refuses a vendor with another active plan and changes nothing", async () => {
    const vendor = await createVendor();
    const { plan, pay } = await pendingPlanCheckout(vendor.id);
    await pay();
    const before = [await subscriptions(vendor.id), await usageLimit(vendor.id)];

    await expect(applyBetaPlan(db, { vendorId: vendor.id, ...actor })).resolves.toEqual({ status: "other_plan_active", vendorId: vendor.id });

    expect([await subscriptions(vendor.id), await usageLimit(vendor.id)]).toEqual(before);
    expect(await usageLimit(vendor.id)).toMatchObject({ billingPlanId: plan.id, streamMinutesLimit: 300_000 });
    expect(await audits(vendor.id)).toEqual([]);
  });

  it("gives a vendor whose refunded plan stopped playback its playback back", async () => {
    const vendor = await createVendor();
    const live = await playingLive(vendor.id);
    const { plan, subscription, pay } = await pendingPlanCheckout(vendor.id);
    await pay();
    // What a full refund leaves behind (platform-subscription-refund.ts).
    await db.vendorSubscription.update({ where: { id: subscription.id }, data: { status: "payment_refunded", endedAt: new Date() } });
    await db.vendorUsageLimit.update({ where: { vendorId: vendor.id }, data: { entitlementStatus: "revoked" } });
    const admit = () => admitLiveViewer(db, { vendorId: vendor.id, liveId: live.id });
    await expect(admit()).rejects.toThrow();

    await expect(applyBetaPlan(db, { vendorId: vendor.id, ...actor })).resolves.toMatchObject({ status: "applied" });

    expect(await usageLimit(vendor.id)).toMatchObject({ entitlementStatus: "active", streamMinutesLimit: 90_000 });
    expect((await subscriptions(vendor.id)).map((row) => [row.plan.code, row.status])).toEqual([[plan.code, "payment_refunded"], [BETA_PLAN_CODE, "active"]]);
    await expect(admit()).resolves.toMatchObject({ sessionId: expect.any(String) });
  });

  it("refuses an unknown or malformed vendor id", async () => {
    await expect(applyBetaPlan(db, { vendorId: "no-such-vendor", ...actor })).resolves.toEqual({ status: "not_found" });
    await expect(applyBetaPlan(db, { vendorId: "../x", ...actor })).resolves.toEqual({ status: "invalid" });
    await expect(endBetaPlan(db, { vendorId: "no-such-vendor", reason: "合成", ...actor })).resolves.toEqual({ status: "not_found" });
  });

  it("leaves a pending plan checkout alone, and its later payment replaces the beta plan", async () => {
    const vendor = await createVendor();
    const { plan, subscription, pay } = await pendingPlanCheckout(vendor.id);

    await expect(applyBetaPlan(db, { vendorId: vendor.id, ...actor })).resolves.toMatchObject({ status: "applied" });
    expect(await db.vendorSubscription.findUniqueOrThrow({ where: { id: subscription.id } })).toMatchObject({ status: "pending_payment", endedAt: null });

    await pay();

    const rows = await subscriptions(vendor.id);
    expect(rows.map((row) => [row.plan.code, row.status])).toEqual([[plan.code, "active"], [BETA_PLAN_CODE, "ended"]]);
    expect(await usageLimit(vendor.id)).toMatchObject({ billingPlanId: plan.id, streamMinutesLimit: 300_000, storageMinutesLimit: 9, creditsLimit: 8_000 });
    await expect(endBetaPlan(db, { vendorId: vendor.id, reason: "合成", ...actor })).resolves.toEqual({ status: "not_applied", vendorId: vendor.id });
    expect(await usageLimit(vendor.id)).toMatchObject({ streamMinutesLimit: 300_000 });
  });

  it("ends with the paid plan alone when the payment arrives at the same moment", async () => {
    for (let round = 0; round < 3; round += 1) {
      const vendor = await createVendor("race");
      const { plan, pay } = await pendingPlanCheckout(vendor.id);
      const [applied] = await Promise.all([applyBetaPlan(db, { vendorId: vendor.id, ...actor }), pay()]);
      expect(["applied", "other_plan_active", "busy"]).toContain(applied.status);
      const active = (await subscriptions(vendor.id)).filter((row) => row.status === "active");
      expect(active.map((row) => row.plan.code)).toEqual([plan.code]);
      expect(await usageLimit(vendor.id)).toMatchObject({ billingPlanId: plan.id, streamMinutesLimit: 300_000 });
    }
  });

  it("yields to a payment that commits after the application or the ending read the plans", async () => {
    await db.billingPlan.create({ data: { ...BETA_PLAN } });
    const applying = await createVendor("paid-while-applying");
    const first = await pendingPlanCheckout(applying.id);
    await expect(applyBetaPlan(pausedAfterRead(once(first.pay)), { vendorId: applying.id, ...actor }))
      .resolves.toEqual({ status: "other_plan_active", vendorId: applying.id });
    expect((await subscriptions(applying.id)).map((row) => [row.plan.code, row.status])).toEqual([[first.plan.code, "active"]]);
    expect(await usageLimit(applying.id)).toMatchObject({ billingPlanId: first.plan.id, streamMinutesLimit: 300_000 });

    const ending = await createVendor("paid-while-ending");
    const second = await pendingPlanCheckout(ending.id);
    await applyBetaPlan(db, { vendorId: ending.id, ...actor });
    await expect(endBetaPlan(pausedAfterRead(once(second.pay)), { vendorId: ending.id, reason: "合成", ...actor }))
      .resolves.toEqual({ status: "not_applied", vendorId: ending.id });
    expect((await subscriptions(ending.id)).filter((row) => row.status === "active").map((row) => row.plan.code)).toEqual([second.plan.code]);
    expect(await usageLimit(ending.id)).toMatchObject({ billingPlanId: second.plan.id, streamMinutesLimit: 300_000 });
  });

  it("keeps this month's counted minutes, but does not revive minutes whose period already ended", async () => {
    const [current, expired] = [await createVendor("current"), await createVendor("expired")];
    const now = new Date("2026-12-20T03:00:00.000Z");
    await db.vendorUsageLimit.create({ data: { vendorId: current.id, streamMinutesUsed: 700, storageMinutesUsed: 5, creditsUsed: 6, resetAt: new Date("2026-12-31T00:00:00.000Z") } });
    await db.vendorUsageLimit.create({ data: { vendorId: expired.id, streamMinutesUsed: 89_999, storageMinutesUsed: 5, creditsUsed: 6, resetAt: new Date("2026-12-01T00:00:00.000Z") } });
    for (const vendor of [current, expired]) await applyBetaPlan(db, { vendorId: vendor.id, now, ...actor });
    expect(await usageLimit(current.id)).toMatchObject({ streamMinutesUsed: 700, storageMinutesUsed: 5, creditsUsed: 6, resetAt: new Date("2027-01-01T00:00:00.000Z") });
    expect(await usageLimit(expired.id)).toMatchObject({ streamMinutesUsed: 0, storageMinutesUsed: 5, creditsUsed: 6 });
  });
});

describe("the beta plan's minutes are enforced (PostgreSQL)", () => {
  it("stops admission and heartbeats at 90,000 minutes only while the plan is applied", async () => {
    const vendor = await createVendor();
    const live = await playingLive(vendor.id);
    const admit = () => admitLiveViewer(db, { vendorId: vendor.id, liveId: live.id });
    const watch = () => recordStreamUsageLedgerEntry({ vendorId: vendor.id, liveId: live.id, eventId: randomUUID(), watchSeconds: 30 });
    await setMonthlyUsage(vendor.id, 90_000 * 60);

    // Without a plan nothing stops it: the gap this work order closes.
    await expect(admit()).resolves.toMatchObject({ sessionId: expect.any(String) });
    await expect(watch()).resolves.toMatchObject({ duplicate: false });
    expect((await loadVendorPlanOverviews(db, [vendor.id])).get(vendor.id)).toEqual({ plan: null, revoked: false, streamMinutesLimit: null, streamMinutesUsed: 90_001 });

    await applyBetaPlan(db, { vendorId: vendor.id, ...actor });
    // Applying did not reset the month's usage.
    expect((await loadVendorPlanOverviews(db, [vendor.id])).get(vendor.id)).toEqual({
      plan: { name: BETA_PLAN.name, code: BETA_PLAN_CODE }, revoked: false, streamMinutesLimit: 90_000, streamMinutesUsed: 90_001,
    });
    await expect(admit()).rejects.toBeInstanceOf(StreamQuotaExceededError);
    await expect(watch()).rejects.toBeInstanceOf(StreamQuotaExceededError);

    await setMonthlyUsage(vendor.id, 90_000 * 60 - 60);
    await expect(admit()).resolves.toMatchObject({ sessionId: expect.any(String) });
    await expect(watch()).resolves.toMatchObject({ duplicate: false });

    await setMonthlyUsage(vendor.id, 90_000 * 60);
    await expect(admit()).rejects.toBeInstanceOf(StreamQuotaExceededError);
    await endBetaPlan(db, { vendorId: vendor.id, reason: "合成：封測結束", ...actor });
    await expect(admit()).resolves.toMatchObject({ sessionId: expect.any(String) });
  });

  it("counts vendors without an active plan, leaving suspended ones out", async () => {
    const before = await countVendorsWithoutPlan(db);
    const vendor = await createVendor();
    const suspended = await createVendor("suspended");
    await db.vendor.update({ where: { id: suspended.id }, data: { suspendedAt: new Date(), suspendedReason: "合成" } });
    expect(await countVendorsWithoutPlan(db)).toBe(before + 1);
    await applyBetaPlan(db, { vendorId: vendor.id, ...actor });
    expect(await countVendorsWithoutPlan(db)).toBe(before);
    await endBetaPlan(db, { vendorId: vendor.id, reason: "合成", ...actor });
    expect(await countVendorsWithoutPlan(db)).toBe(before + 1);
  });
});

describe("ending the closed-beta plan (PostgreSQL)", () => {
  it("ends the subscription, returns to no limit, keeps used minutes and records the reason, for that vendor only", async () => {
    const [vendor, other] = [await createVendor(), await createVendor("other")];
    for (const target of [vendor, other]) await applyBetaPlan(db, { vendorId: target.id, ...actor });
    await db.vendorUsageLimit.update({ where: { vendorId: vendor.id }, data: { streamMinutesUsed: 321 } });
    const otherBefore = [await subscriptions(other.id), await usageLimit(other.id)];

    await expect(endBetaPlan(db, { vendorId: vendor.id, reason: "  ", ...actor })).resolves.toEqual({ status: "reason_required" });
    await expect(endBetaPlan(db, { vendorId: vendor.id, reason: " 合成：退出封測 ", ...actor })).resolves.toEqual({ status: "ended", vendorId: vendor.id });

    const [subscription] = await subscriptions(vendor.id);
    expect(subscription).toMatchObject({ status: "ended", endedAt: expect.any(Date) });
    expect(await usageLimit(vendor.id)).toMatchObject({ billingPlanId: null, entitlementStatus: "active", streamMinutesLimit: 0, storageMinutesLimit: 0, creditsLimit: 0, streamMinutesUsed: 321 });
    expect((await audits(vendor.id)).map((row) => row.action)).toEqual(["apply_beta_plan", "end_beta_plan"]);
    expect((await audits(vendor.id))[1]).toMatchObject({ targetId: subscription!.id, actorId: actor.actorUserId, after: { status: "ended", reason: "合成：退出封測" } });
    expect([await subscriptions(other.id), await usageLimit(other.id)]).toEqual(otherBefore);

    // Ended once; it can be applied again as a new subscription.
    await expect(endBetaPlan(db, { vendorId: vendor.id, reason: "合成", ...actor })).resolves.toMatchObject({ status: "not_applied" });
    await expect(applyBetaPlan(db, { vendorId: vendor.id, ...actor })).resolves.toMatchObject({ status: "applied" });
    expect((await subscriptions(vendor.id)).map((row) => row.status)).toEqual(["ended", "active"]);
  });
});

describe("a month on the beta plan (PostgreSQL)", () => {
  it("settles without any fee, even far above every included amount", async () => {
    const vendor = await createVendor();
    await applyBetaPlan(db, { vendorId: vendor.id, now: new Date("2031-03-10T00:00:00.000Z"), ...actor });
    await db.usageRecord.create({
      data: {
        vendorId: vendor.id, monthKey: "2031-03", recordType: "synthetic", quantity: 1, unit: "month",
        totalWatchMinutes: 500_000, totalEvents: 900, totalAffiliates: 400, totalStorageMinutes: 50_000,
      },
    });

    const result = await runBillingCycleJob(new Date("2031-04-05T00:00:00.000Z"), { vendorIds: [vendor.id] });

    expect(result).toMatchObject({ processed: 1, failed: 0, missingSubscription: 0 });
    const noFees = { monthlyFeeCents: 0, overflowFeeCents: 0, paymentServiceFeeCents: 0, transactionServiceFeeCents: 0, affiliateManagementFeeCents: 0 };
    expect(await db.invoice.findMany({ where: { vendorId: vendor.id } })).toEqual([expect.objectContaining({ monthKey: "2031-03", totalCents: 0, ...noFees })]);
    const settlement = await db.settlement.findUniqueOrThrow({ where: { vendorId_monthKey: { vendorId: vendor.id, monthKey: "2031-03" } } });
    expect(Object.fromEntries(Object.keys(noFees).map((key) => [key, Number(settlement[key as keyof typeof noFees])]))).toEqual(noFees);
    expect(Number(settlement.finalPayoutAmountCents)).toBe(0);
  });

  /** A buyer payment collected by the platform, through the real callback: 3% gateway fee and, like PayUni, no platform fee. */
  async function sale(vendorId: string, grossAmountCents: number, occurredAt: string) {
    const orderNumber = `A2105-${randomUUID()}`;
    await db.paymentTransaction.create({
      data: { vendorId, purpose: "buyer_order", providerName: "demo", orderNumber, paymentMode: "platform", grossAmountCents, netAmountCents: grossAmountCents, currency: "TWD", status: "pending" },
    });
    await processPaymentWebhook(PaymentWebhookPayload.parse({
      provider: "demo", eventId: `evt-${randomUUID()}`, eventType: "paid", vendorId, orderNumber, currency: "TWD", occurredAt,
      grossAmountCents, gatewayFeeCents: grossAmountCents * 0.03,
    }));
  }

  const settlementOf = (vendorId: string, monthKey: string) => db.settlement.findUnique({ where: { vendorId_monthKey: { vendorId, monthKey } } });
  const paidOutWithoutPlanFees = {
    monthlyFeeCents: BigInt(0), overflowFeeCents: BigInt(0), paymentServiceFeeCents: BigInt(0), affiliateManagementFeeCents: BigInt(0),
  };

  it.each([["and stays without a plan", false], ["and is applied again before the job runs", true]])(
    "still pays out the buyers' money of the month it ends in, without a plan invoice, %s", async (_label, reapplied) => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-08-05T04:00:00.000Z") });
      const vendor = await createVendor("ended-mid-month");
      await applyBetaPlan(db, { vendorId: vendor.id, now: new Date("2026-07-02T00:00:00.000Z"), ...actor });
      await sale(vendor.id, 100_000, "2026-07-10T00:00:00.000Z");
      await endBetaPlan(db, { vendorId: vendor.id, reason: "合成：月中結束", now: new Date("2026-07-20T00:00:00.000Z"), ...actor });
      await sale(vendor.id, 50_000, "2026-07-25T00:00:00.000Z");
      if (reapplied) await applyBetaPlan(db, { vendorId: vendor.id, now: new Date("2026-08-04T00:00:00.000Z"), ...actor });

      await expect(runBillingCycleJob(new Date("2026-08-06T00:00:00.000Z"), { vendorIds: [vendor.id] }))
        .resolves.toMatchObject({ processed: 1, settledWithoutPlan: 1, failed: 0, missingSubscription: 0 });

      await expect(settlementOf(vendor.id, "2026-07")).resolves.toMatchObject({
        ...paidOutWithoutPlanFees, grossRevenueCents: BigInt(150_000), finalPayoutAmountCents: BigInt(145_500),
      });
      await expect(db.invoice.count({ where: { vendorId: vendor.id } })).resolves.toBe(0);
    });

  it("still pays out last month when it ends after the month but before the job runs", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-08-05T04:00:00.000Z") });
    const vendor = await createVendor("ended-before-job");
    await applyBetaPlan(db, { vendorId: vendor.id, now: new Date("2026-07-02T00:00:00.000Z"), ...actor });
    await sale(vendor.id, 100_000, "2026-07-10T00:00:00.000Z");
    await endBetaPlan(db, { vendorId: vendor.id, reason: "合成：排程日前結束", now: new Date("2026-08-02T00:00:00.000Z"), ...actor });
    await sale(vendor.id, 50_000, "2026-08-03T00:00:00.000Z");

    // July was the beta plan's whole month: settled with it, a zero invoice.
    await expect(runBillingCycleJob(new Date("2026-08-06T00:00:00.000Z"), { vendorIds: [vendor.id] }))
      .resolves.toMatchObject({ processed: 1, settledWithoutPlan: 0, failed: 0 });
    await expect(settlementOf(vendor.id, "2026-07")).resolves.toMatchObject({ ...paidOutWithoutPlanFees, finalPayoutAmountCents: BigInt(97_000) });
    await expect(db.invoice.findMany({ where: { vendorId: vendor.id } })).resolves.toEqual([expect.objectContaining({ monthKey: "2026-07", totalCents: 0 })]);

    // August has buyers' money but no plan: paid out, and no further invoice.
    vi.setSystemTime(new Date("2026-09-06T00:00:00.000Z"));
    await expect(runBillingCycleJob(new Date("2026-09-06T00:00:00.000Z"), { vendorIds: [vendor.id] }))
      .resolves.toMatchObject({ processed: 1, settledWithoutPlan: 1, failed: 0 });
    await expect(settlementOf(vendor.id, "2026-08")).resolves.toMatchObject({ ...paidOutWithoutPlanFees, finalPayoutAmountCents: BigInt(48_500) });
    await expect(db.invoice.count({ where: { vendorId: vendor.id } })).resolves.toBe(1);
  });
});
