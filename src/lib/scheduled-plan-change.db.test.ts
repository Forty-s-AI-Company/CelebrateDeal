import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A22-03 on real PostgreSQL: a cheaper plan starts next month. The merchant's
// presses go through the real Server Actions, payments and refunds through the
// real webhook, months through the real billing job. Only the clock, session,
// CSRF, navigation and cache are synthetic; the step-up check itself is real.
const runtime = vi.hoisted(() => ({
  actor: null as null | { vendor: Record<string, unknown>; member: { id: string; role: string }; user: { id: string; mfaFactor: object | null } },
  mfaVerifiedAt: null as Date | null,
  csrfValid: true,
}));
const monitoring = vi.hoisted(() => ({ captureOperationalError: vi.fn() }));
vi.mock("@/lib/monitoring", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/monitoring")>()), captureOperationalError: monitoring.captureOperationalError }));
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()), cookies: vi.fn(async () => ({ get: () => undefined, getAll: () => [] })) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => { throw new Error(`redirect:${url}`); },
  notFound: (): never => { throw new Error("not_found"); },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));
vi.mock("@/lib/csrf", () => ({
  assertServerActionSecurity: vi.fn(async () => { if (!runtime.csrfValid) throw new Error("csrf"); }),
  getCsrfToken: vi.fn(async () => "csrf-synthetic"),
}));
vi.mock("@/lib/app-url", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/app-url")>()), getCanonicalAppUrl: () => "http://localhost:3000" }));
vi.mock("@/lib/payment-providers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payment-providers")>()),
  getPaymentProvider: () => ({ id: "demo", checkoutReadiness: () => "local_only" }),
}));
vi.mock("@/lib/auth", async (importOriginal) => {
  const finance = async () => {
    if (!runtime.actor) throw new Error("redirect:/login");
    return { ...runtime.actor, session: { id: "synthetic", mfaVerifiedAt: runtime.mfaVerifiedAt } };
  };
  return { ...(await importOriginal<typeof import("@/lib/auth")>()), requireVendorFinance: finance, requireVendorOwnerFinance: async () => {
    if (runtime.actor && runtime.actor.member.role !== "owner") throw new Error("redirect:/settings/security?error=owner_required");
    return finance();
  } };
});

import { cancelScheduledPlanAction, scheduleCheaperPlanAction, selectBillingPlanAction } from "@/app/(app)/billing/plans/actions";
import { BETA_PLAN_CODE } from "@/lib/beta-plan";
import { applyBetaPlan } from "@/lib/beta-plan-admin";
import { generateSettlementForVendor } from "@/lib/billing-cycle";
import { runBillingCycleJob } from "@/lib/billing-cycle-job";
import { getDb } from "@/lib/db";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { nextPlanMonthStart, SHOWN_MONTHLY_PRICE_FIELD, SHOWN_START_FIELD } from "@/lib/plan-downgrade";
import { openPlanSupersededPayments } from "@/lib/platform-payment-work-items";
import { applyDuePlanChanges } from "@/lib/scheduled-plan-change";

const db = getDb();
const STARTER = 298_000, GROWTH = 698_000, PRO = 1_280_000;

function setNow(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(iso) });
  runtime.mfaVerifiedAt = new Date(iso);
}

beforeEach(() => { runtime.csrfValid = true; runtime.actor = null; monitoring.captureOperationalError.mockClear(); });
afterEach(() => { vi.useRealTimers(); });

const vendorIds: string[] = [];
const planIds: string[] = [];
// Ledgers are append-only, so the vendors stay in the disposable database. What
// other files share is given back: the closed-beta plan row and the plans on sale.
afterAll(async () => {
  await db.vendorUsageLimit.updateMany({ where: { vendorId: { in: vendorIds } }, data: { billingPlanId: null } });
  await db.vendorSubscription.deleteMany({ where: { vendorId: { in: vendorIds }, plan: { code: BETA_PLAN_CODE } } });
  await db.billingPlan.deleteMany({ where: { code: BETA_PLAN_CODE, subscriptions: { none: {} } } });
  await db.billingPlan.updateMany({ where: { id: { in: planIds } }, data: { isActive: false } });
});

async function plan(name: string, monthlyPriceCents: number, data: { isActive?: boolean; includedStreamMinutes?: number } = {}) {
  const created = await db.billingPlan.create({ data: {
    name, code: `a2203-${randomUUID()}`, monthlyPriceCents, includedStreamMinutes: 18_000, includedStorageMinutes: 1_000, includedCredits: 100, isActive: true, ...data,
  } });
  planIds.push(created.id);
  return created;
}
async function tenant() {
  const key = randomUUID();
  const vendor = await db.vendor.create({ data: { name: "A2203", slug: `a2203-${key}`, email: `a2203-${key}@example.test`, betaFeatureGrants: ["billing"] } });
  vendorIds.push(vendor.id);
  runtime.actor = { vendor, member: { id: `member-${key}`, role: "owner" }, user: { id: `user-${key}`, mfaFactor: { id: "factor" } } };
  return vendor;
}
type Tenant = Awaited<ReturnType<typeof tenant>>;
type Plan = Awaited<ReturnType<typeof plan>>;

/** The rows the plan checkout writes. */
async function checkout(t: Tenant, target: Plan, createdAt: string) {
  const subscription = await db.vendorSubscription.create({ data: { vendorId: t.id, planId: target.id, paymentMode: "platform", status: "pending_payment", startedAt: new Date(createdAt), createdAt: new Date(createdAt) } });
  const payment = await db.paymentTransaction.create({ data: {
    vendorId: t.id, purpose: "platform_subscription", providerName: "demo", orderNumber: `A2203-${randomUUID()}`, paymentMode: "platform",
    grossAmountCents: target.monthlyPriceCents, netAmountCents: target.monthlyPriceCents, currency: "TWD", status: "pending",
    metadata: { billingPurpose: "platform_subscription_checkout", platformSubscriptionId: subscription.id, billingPlanId: target.id },
  } });
  return { subscription, payment };
}
type Checkout = Awaited<ReturnType<typeof checkout>>;
const notify = (t: Tenant, { payment }: Pick<Checkout, "payment">, input: Record<string, unknown>) => processPaymentWebhook(PaymentWebhookPayload.parse({
  provider: "demo", eventId: `a2203-${randomUUID()}`, vendorId: t.id, orderNumber: payment.orderNumber, currency: "TWD", ...input,
}));
const pay = (t: Tenant, bought: Checkout, occurredAt: string) => notify(t, bought, { eventType: "paid", grossAmountCents: bought.payment.grossAmountCents, occurredAt });
async function buy(t: Tenant, target: Plan, paidAt: string) {
  setNow(paidAt);
  const bought = await checkout(t, target, paidAt);
  await pay(t, bought, paidAt);
  return bought;
}

const runJob = (t: Tenant, iso: string) => { setNow(iso); return runBillingCycleJob(new Date(iso), { vendorIds: [t.id] }); };
const invoices = (t: Tenant) => db.invoice.findMany({ where: { vendorId: t.id }, orderBy: { monthKey: "asc" }, select: { monthKey: true, monthlyFeeCents: true, totalCents: true } });
const fee = (monthKey: string, monthlyFeeCents: number) => ({ monthKey, monthlyFeeCents, totalCents: monthlyFeeCents });
const subscriptionOf = (id: string) => db.vendorSubscription.findUniqueOrThrow({ where: { id } });
const limits = (t: Tenant) => db.vendorUsageLimit.findUniqueOrThrow({ where: { vendorId: t.id } });

type ShownDowngrade = { price?: string | null; startsAt?: string };
async function press(run: () => Promise<unknown>) {
  try {
    await run();
    return "returned";
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("redirect:")) return error.message.slice("redirect:".length);
    throw error;
  }
}
/** The merchant confirms the dialog for `target`, as the plan page rendered it now. */
function downgrade(target: Plan, shown: ShownDowngrade = {}) {
  const form = new FormData();
  form.set("planId", target.id);
  if (shown.price !== null) form.set(SHOWN_MONTHLY_PRICE_FIELD, shown.price ?? String(target.monthlyPriceCents));
  form.set(SHOWN_START_FIELD, shown.startsAt ?? nextPlanMonthStart(new Date()).toISOString());
  return press(() => scheduleCheaperPlanAction(form));
}
const cancelDowngrade = () => press(() => cancelScheduledPlanAction(new FormData()));
function choose(target: Plan) {
  const form = new FormData();
  form.set("planId", target.id);
  form.set("shownFirstPaymentCents", String(target.monthlyPriceCents));
  return press(() => selectBillingPlanAction(form));
}
/** The upgrade checkout that `choose` started. */
async function startedCheckout(t: Tenant, target: Plan) {
  const payment = await db.paymentTransaction.findFirstOrThrow({ where: { vendorId: t.id, status: "pending", metadata: { path: ["billingPlanId"], equals: target.id } } });
  return { payment, subscriptionId: (payment.metadata as { platformSubscriptionId: string }).platformSubscriptionId };
}

const start = (t: Tenant, iso: string) => { setNow(iso); return applyDuePlanChanges(db, new Date(iso), { vendorIds: [t.id] }); };
const NOTHING = { applied: 0, notApplied: 0, failed: 0, left: 0 };
const plansOf = (t: Tenant, status: string) => db.vendorSubscription.findMany({ where: { vendorId: t.id, status }, orderBy: { startedAt: "asc" } });
const audits = async (t: Tenant, action: string) => (await db.auditLog.findMany({ where: { vendorId: t.id, action }, orderBy: { createdAt: "asc" } }));
const AUGUST_1 = new Date("2026-08-01T00:00:00.000Z");
/** The alert platform finance gets for money that has to go back. */
const financeAlerted = () => expect(monitoring.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ operation: "plan_superseded_payment" }), expect.anything());

/** Pro since 10 June, now at the end of July. */
async function proMerchant() {
  const t = await tenant();
  const pro = await plan("Team / Pro", PRO, { includedStreamMinutes: 60_000 });
  const growth = await plan("Growth", GROWTH, { includedStreamMinutes: 36_000 });
  const starter = await plan("Starter", STARTER);
  const bought = await buy(t, pro, "2026-06-10T00:00:00.000Z");
  setNow("2026-07-31T09:00:00.000Z");
  return { t, pro, growth, starter, bought };
}

describe("choosing a cheaper plan", { timeout: 60_000 }, () => {
  it("changes nothing until the first of next month, then bills the new plan once", async () => {
    const { t, pro, starter, bought } = await proMerchant();
    await expect(downgrade(starter)).resolves.toBe("/billing/plans");

    const [scheduled] = await plansOf(t, "scheduled");
    expect(scheduled).toMatchObject({ planId: starter.id, startedAt: AUGUST_1, endedAt: null, billingCycleDay: 5, paymentMode: "platform" });
    await expect(plansOf(t, "active")).resolves.toEqual([expect.objectContaining({ id: bought.subscription.id })]);
    await expect(limits(t)).resolves.toMatchObject({ billingPlanId: pro.id, streamMinutesLimit: 60_000 });
    // No payment was started, and the schedule is in the audit log with who did it.
    await expect(db.paymentTransaction.count({ where: { vendorId: t.id } })).resolves.toBe(1);
    await expect(audits(t, "schedule_plan_change")).resolves.toEqual([expect.objectContaining({ actorId: runtime.actor!.member.id, actorLabel: "owner", targetId: scheduled!.id })]);

    await expect(start(t, "2026-07-31T23:59:59.999Z")).resolves.toEqual(NOTHING);
    await expect(start(t, "2026-08-01T00:00:00.000Z")).resolves.toEqual({ ...NOTHING, applied: 1 });
    await expect(start(t, "2026-08-01T00:05:00.000Z")).resolves.toEqual(NOTHING);
    await expect(subscriptionOf(bought.subscription.id)).resolves.toMatchObject({ status: "ended", endedAt: AUGUST_1 });
    await expect(subscriptionOf(scheduled!.id)).resolves.toMatchObject({ status: "active", startedAt: AUGUST_1, endedAt: null });
    await expect(limits(t)).resolves.toMatchObject({ billingPlanId: starter.id, streamMinutesLimit: 18_000, storageMinutesLimit: 1_000, creditsLimit: 100, entitlementStatus: "active" });

    for (const at of ["2026-08-05T01:00:00.000Z", "2026-08-06T01:00:00.000Z", "2026-09-05T01:00:00.000Z", "2026-09-06T01:00:00.000Z"]) await runJob(t, at);
    await expect(invoices(t)).resolves.toEqual([fee("2026-07", PRO), fee("2026-08", STARTER)]);
    await expect(audits(t, "apply_scheduled_plan_change")).resolves.toHaveLength(1);
  });

  it.each([
    ["the billing job of the next month", async (t: Tenant) => { await runJob(t, "2026-09-05T01:00:00.000Z"); }],
    ["finance generating the month by hand", async (t: Tenant) => { setNow("2026-09-05T01:00:00.000Z"); await generateSettlementForVendor(t.id, "2026-08"); }],
  ])("bills the right plan when nothing ran for a whole month before %s", async (_label, settle) => {
    const { t, starter, bought } = await proMerchant();
    await downgrade(starter);
    await settle(t);
    // July itself was never generated here; August is Starter's month and never Pro's.
    await expect(invoices(t)).resolves.toEqual([fee("2026-08", STARTER)]);
    await expect(subscriptionOf(bought.subscription.id)).resolves.toMatchObject({ status: "ended", endedAt: AUGUST_1 });
    await expect(plansOf(t, "active")).resolves.toEqual([expect.objectContaining({ planId: starter.id, startedAt: AUGUST_1 })]);
    await expect(limits(t)).resolves.toMatchObject({ billingPlanId: starter.id });
    setNow("2026-09-06T01:00:00.000Z");
    await generateSettlementForVendor(t.id, "2026-07");
    await expect(invoices(t)).resolves.toEqual([fee("2026-07", PRO), fee("2026-08", STARTER)]);
  });

  it("keeps the month of the current plan's own checkout paid", async () => {
    const t = await tenant();
    const pro = await plan("Team / Pro", PRO);
    const starter = await plan("Starter", STARTER);
    await buy(t, pro, "2026-07-20T00:00:00.000Z");
    await downgrade(starter);
    await runJob(t, "2026-08-06T00:00:00.000Z");
    await runJob(t, "2026-09-06T00:00:00.000Z");
    await expect(invoices(t)).resolves.toEqual([fee("2026-08", STARTER)]);
  });

  it("replaces one scheduled plan with another, and pressing twice schedules once", async () => {
    const { t, growth, starter } = await proMerchant();
    await downgrade(starter);
    await downgrade(growth);
    await Promise.all([downgrade(growth), downgrade(growth)]);
    await expect(plansOf(t, "scheduled")).resolves.toEqual([expect.objectContaining({ planId: growth.id })]);
    await expect(plansOf(t, "schedule_cancelled")).resolves.toEqual([expect.objectContaining({ planId: starter.id })]);
    await start(t, "2026-08-01T00:10:00.000Z");
    await expect(limits(t)).resolves.toMatchObject({ billingPlanId: growth.id });
  });

  it("two simultaneous confirmations leave one scheduled plan", async () => {
    const { t, growth, starter } = await proMerchant();
    const paths = await Promise.all([downgrade(starter), downgrade(growth), downgrade(starter)]);
    expect(paths.every((path) => path === "/billing/plans" || path === "/billing/plans?error=conflict")).toBe(true);
    await expect(plansOf(t, "scheduled")).resolves.toHaveLength(1);
  });

  it("is taken back by 取消更換, or by choosing the current plan again", async () => {
    const { t, pro, starter, bought } = await proMerchant();
    await downgrade(starter);
    await expect(cancelDowngrade()).resolves.toBe("/billing/plans");
    await expect(plansOf(t, "scheduled")).resolves.toEqual([]);
    await expect(audits(t, "cancel_scheduled_plan_change")).resolves.toEqual([expect.objectContaining({ actorId: runtime.actor!.member.id, after: expect.objectContaining({ reason: "kept_current_plan" }) })]);
    // Nothing to take back: no second entry.
    await cancelDowngrade();
    await expect(audits(t, "cancel_scheduled_plan_change")).resolves.toHaveLength(1);

    await downgrade(starter);
    await expect(choose(pro)).resolves.toBe("/billing/plans?status=current");
    await expect(plansOf(t, "scheduled")).resolves.toEqual([]);

    await runJob(t, "2026-08-06T00:00:00.000Z");
    await runJob(t, "2026-09-06T00:00:00.000Z");
    await expect(plansOf(t, "active")).resolves.toEqual([expect.objectContaining({ id: bought.subscription.id })]);
    await expect(invoices(t)).resolves.toEqual([fee("2026-07", PRO), fee("2026-08", PRO)]);
  });

  it("cannot be taken back once its month has begun", async () => {
    const { t, starter } = await proMerchant();
    await downgrade(starter);
    setNow("2026-08-01T00:01:00.000Z");
    // Before the scheduler ran, the page still showed the button: say why nothing was taken back.
    await expect(cancelDowngrade()).resolves.toBe("/billing/plans?status=plan_started");
    await expect(cancelDowngrade()).resolves.toBe("/billing/plans");
    await expect(plansOf(t, "active")).resolves.toEqual([expect.objectContaining({ planId: starter.id, startedAt: AUGUST_1 })]);
    await expect(audits(t, "cancel_scheduled_plan_change")).resolves.toEqual([]);
  });

  it("gives up an older checkout that was never paid; money that still arrives goes to platform finance", async () => {
    const { t, pro, starter } = await proMerchant();
    const business = await plan("Business", PRO + 100_000);
    await choose(business);
    const { payment, subscriptionId } = await startedCheckout(t, business);
    setNow("2026-07-31T10:00:00.000Z");
    await downgrade(starter);
    await expect(subscriptionOf(subscriptionId)).resolves.toMatchObject({ status: "payment_superseded" });
    await notify(t, { payment }, { eventType: "paid", grossAmountCents: business.monthlyPriceCents, occurredAt: "2026-07-31T11:00:00.000Z" });
    await expect(limits(t)).resolves.toMatchObject({ billingPlanId: pro.id });
    await expect(plansOf(t, "scheduled")).resolves.toHaveLength(1);
    await expect(openPlanSupersededPayments(db, t.id)).resolves.toEqual([expect.objectContaining({ id: payment.id })]);
  });
});

describe("what the cheaper plan is compared with", { timeout: 60_000 }, () => {
  it("treats a free plan as cheaper: it starts next month and the month before is still billed", async () => {
    const { t, pro } = await proMerchant();
    const free = await plan("Free", 0);
    // An older page posts it to the checkout.
    await expect(choose(free)).resolves.toBe("/billing/plans?error=confirm_price");
    await expect(downgrade(free)).resolves.toBe("/billing/plans");
    await expect(plansOf(t, "active")).resolves.toEqual([expect.objectContaining({ planId: pro.id })]);
    await runJob(t, "2026-08-06T00:00:00.000Z");
    await runJob(t, "2026-09-06T00:00:00.000Z");
    await expect(plansOf(t, "active")).resolves.toEqual([expect.objectContaining({ planId: free.id, startedAt: AUGUST_1 })]);
    await expect(invoices(t)).resolves.toEqual([fee("2026-07", PRO)]);
  });

  it("starts a normal checkout for the same price, a dearer plan, without a plan, and on the closed-beta plan", async () => {
    const { t, starter } = await proMerchant();
    const samePrice = await plan("Same price", PRO);
    await expect(choose(samePrice)).resolves.toMatch(/status=checkout/u);
    await expect(downgrade(samePrice)).resolves.toBe("/billing/plans?error=confirm_price");
    await expect(plansOf(t, "scheduled")).resolves.toEqual([]);

    const newcomer = await tenant();
    await expect(downgrade(starter)).resolves.toBe("/billing/plans?error=confirm_price");
    await applyBetaPlan(db, { vendorId: newcomer.id, actorUserId: "admin" });
    await expect(downgrade(starter)).resolves.toBe("/billing/plans?error=confirm_price");
    await expect(choose(starter)).resolves.toMatch(/status=checkout/u);
  });

  it("never schedules or charges without the dialog the merchant has seen", async () => {
    const { t, starter } = await proMerchant();
    // A page from before this rule, or from before the current plan changed, posts to the checkout.
    await expect(choose(starter)).resolves.toBe("/billing/plans?error=confirm_price");
    await expect(downgrade(starter, { price: "1" })).resolves.toBe("/billing/plans?error=price_changed");
    await expect(downgrade(starter, { price: null })).resolves.toBe("/billing/plans?error=price_changed");
    await expect(downgrade(starter, { startsAt: "2026-07-01T00:00:00.000Z" })).resolves.toBe("/billing/plans?error=confirm_price");
    await db.billingPlan.update({ where: { id: starter.id }, data: { isActive: false } });
    await expect(downgrade(starter)).resolves.toBe("/billing/plans?error=unavailable");
    await expect(plansOf(t, "scheduled")).resolves.toEqual([]);
    await expect(db.paymentTransaction.count({ where: { vendorId: t.id } })).resolves.toBe(1);
  });

  it("needs the owner, a recent step-up and a valid CSRF token, for both presses", async () => {
    const { t, starter } = await proMerchant();
    const tenantActor = runtime.actor!;
    await downgrade(starter);
    for (const run of [() => downgrade(starter), cancelDowngrade]) {
      runtime.csrfValid = false;
      await expect(run()).rejects.toThrow("csrf");
      runtime.csrfValid = true;
      runtime.mfaVerifiedAt = new Date(Date.now() - 16 * 60_000);
      await expect(run()).resolves.toBe("/mfa/verify?reason=step_up&next=%2Fbilling%2Fplans");
      runtime.mfaVerifiedAt = new Date();
      runtime.actor = { ...tenantActor, member: { ...tenantActor.member, role: "accountant" } };
      await expect(run()).resolves.toMatch(/owner_required/u);
      runtime.actor = tenantActor;
    }
    await expect(plansOf(t, "scheduled")).resolves.toHaveLength(1);

    // Another merchant's press never touches this one.
    await tenant();
    await cancelDowngrade();
    await expect(plansOf(t, "scheduled")).resolves.toHaveLength(1);
  });
});

describe("a scheduled plan never overwrites what happened since", { timeout: 60_000 }, () => {
  it("a paid upgrade cancels it; an unpaid one does not", async () => {
    const { t, starter } = await proMerchant();
    const business = await plan("Business", PRO + 100_000);
    await downgrade(starter);
    await choose(business);
    await expect(plansOf(t, "scheduled")).resolves.toHaveLength(1);
    const { payment, subscriptionId } = await startedCheckout(t, business);
    await notify(t, { payment }, { eventType: "paid", grossAmountCents: business.monthlyPriceCents, occurredAt: "2026-07-31T09:30:00.000Z" });
    await expect(plansOf(t, "schedule_cancelled")).resolves.toHaveLength(1);
    await start(t, "2026-08-01T01:00:00.000Z");
    await expect(plansOf(t, "active")).resolves.toEqual([expect.objectContaining({ id: subscriptionId })]);
    await expect(limits(t)).resolves.toMatchObject({ billingPlanId: business.id });
  });

  it("an upgrade paid before the month began wins although its notice came after the change", async () => {
    const { t, starter } = await proMerchant();
    const business = await plan("Business", PRO + 100_000);
    await downgrade(starter);
    await choose(business);
    const { payment, subscriptionId } = await startedCheckout(t, business);
    await start(t, "2026-08-01T01:00:00.000Z");
    await notify(t, { payment }, { eventType: "paid", grossAmountCents: business.monthlyPriceCents, occurredAt: "2026-07-31T23:00:00.000Z" });
    await expect(plansOf(t, "active")).resolves.toEqual([expect.objectContaining({ id: subscriptionId })]);
    await runJob(t, "2026-08-06T00:00:00.000Z");
    await runJob(t, "2026-09-06T00:00:00.000Z");
    // July was paid at the checkout.
    await expect(invoices(t)).resolves.toEqual([fee("2026-08", business.monthlyPriceCents)]);
  });

  it("an upgrade paid while the change starts leaves exactly one plan, the upgrade", async () => {
    for (let round = 0; round < 4; round += 1) {
      const { t, starter } = await proMerchant();
      const business = await plan("Business", PRO + 100_000);
      await downgrade(starter);
      await choose(business);
      const { payment, subscriptionId } = await startedCheckout(t, business);
      setNow("2026-08-01T00:00:30.000Z");
      const [summary] = await Promise.all([
        applyDuePlanChanges(db, new Date(), { vendorIds: [t.id] }),
        applyDuePlanChanges(db, new Date(), { vendorIds: [t.id] }),
        notify(t, { payment }, { eventType: "paid", grossAmountCents: business.monthlyPriceCents, occurredAt: "2026-08-01T00:00:20.000Z" }),
      ]);
      expect(summary).toMatchObject({ failed: 0 });
      await expect(plansOf(t, "active")).resolves.toEqual([expect.objectContaining({ id: subscriptionId })]);
      await expect(plansOf(t, "scheduled")).resolves.toEqual([]);
      await expect(limits(t)).resolves.toMatchObject({ billingPlanId: business.id });
    }
  });

  it("a full refund of the current plan cancels it, also when the closed-beta plan follows", async () => {
    const { t, starter, bought } = await proMerchant();
    await downgrade(starter);
    await notify(t, bought, { eventType: "refunded", refundAmountCents: PRO });
    await expect(plansOf(t, "schedule_cancelled")).resolves.toHaveLength(1);
    await expect(limits(t)).resolves.toMatchObject({ entitlementStatus: "revoked" });
    await expect(applyBetaPlan(db, { vendorId: t.id, actorUserId: "admin" })).resolves.toMatchObject({ status: "applied" });
    await start(t, "2026-08-02T00:00:00.000Z");
    const beta = await db.billingPlan.findUniqueOrThrow({ where: { code: BETA_PLAN_CODE } });
    await expect(plansOf(t, "active")).resolves.toEqual([expect.objectContaining({ planId: beta.id })]);
    await expect(limits(t)).resolves.toMatchObject({ billingPlanId: beta.id, entitlementStatus: "active" });
  });

  it("does not start without a paid plan, and keeps a partly refunded plan's change", async () => {
    const { t, starter, bought } = await proMerchant();
    await downgrade(starter);
    await notify(t, bought, { eventType: "partially_refunded", refundAmountCents: 1_000 });
    await expect(plansOf(t, "scheduled")).resolves.toHaveLength(1);
    // Any other way the current plan ended, such as a manual correction.
    await db.vendorSubscription.update({ where: { id: bought.subscription.id }, data: { status: "ended", endedAt: new Date() } });
    await expect(start(t, "2026-08-01T00:10:00.000Z")).resolves.toEqual({ ...NOTHING, notApplied: 1 });
    await expect(plansOf(t, "active")).resolves.toEqual([]);
  });

  it("a refund after the change started touches only the old plan, also when the scheduler is late", async () => {
    const { t, starter, bought } = await proMerchant();
    await downgrade(starter);
    setNow("2026-08-03T00:00:00.000Z");
    await notify(t, bought, { eventType: "refunded", refundAmountCents: PRO, occurredAt: "2026-08-03T00:00:00.000Z" });
    await expect(subscriptionOf(bought.subscription.id)).resolves.toMatchObject({ status: "payment_refunded" });
    await expect(plansOf(t, "active")).resolves.toEqual([expect.objectContaining({ planId: starter.id })]);
    await expect(limits(t)).resolves.toMatchObject({ billingPlanId: starter.id, entitlementStatus: "active" });
  });

  it("changes the plan of a suspended merchant without lifting anything", async () => {
    const { t, starter } = await proMerchant();
    await downgrade(starter);
    await db.vendor.update({ where: { id: t.id }, data: { suspendedAt: new Date(), suspendedReason: "synthetic" } });
    await db.vendorUsageLimit.update({ where: { vendorId: t.id }, data: { entitlementStatus: "revoked" } });
    await start(t, "2026-08-01T00:10:00.000Z");
    await expect(plansOf(t, "active")).resolves.toEqual([expect.objectContaining({ planId: starter.id })]);
    await expect(limits(t)).resolves.toMatchObject({ entitlementStatus: "revoked" });
    await expect(db.vendor.findUniqueOrThrow({ where: { id: t.id } })).resolves.toMatchObject({ suspendedAt: expect.any(Date) });
  });
});

describe("the cheaper plan changes before it starts", { timeout: 60_000 }, () => {
  it("bills the price of the month it is used in", async () => {
    const { t, starter } = await proMerchant();
    await downgrade(starter);
    await db.billingPlan.update({ where: { id: starter.id }, data: { monthlyPriceCents: 350_000 } });
    await runJob(t, "2026-08-06T00:00:00.000Z");
    await runJob(t, "2026-09-06T00:00:00.000Z");
    await expect(invoices(t)).resolves.toEqual([fee("2026-07", PRO), fee("2026-08", 350_000)]);
  });

  it("keeps the current plan when it went off sale, and tells the platform", async () => {
    const { t, pro, starter } = await proMerchant();
    await downgrade(starter);
    await db.billingPlan.update({ where: { id: starter.id }, data: { isActive: false } });
    await expect(start(t, "2026-08-01T00:10:00.000Z")).resolves.toEqual({ ...NOTHING, notApplied: 1 });
    await expect(start(t, "2026-08-01T00:15:00.000Z")).resolves.toEqual(NOTHING);
    await expect(plansOf(t, "active")).resolves.toEqual([expect.objectContaining({ planId: pro.id })]);
    await expect(audits(t, "scheduled_plan_change_unavailable")).resolves.toHaveLength(1);
    expect(monitoring.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ source: "scheduled_plan_change", operation: "plan_unavailable" }), expect.anything());
    await runJob(t, "2026-09-06T00:00:00.000Z");
    await expect(invoices(t)).resolves.toEqual([fee("2026-08", PRO)]);
  });
});

describe("the referrer of a merchant that takes a cheaper plan", { timeout: 60_000 }, () => {
  async function referredPro() {
    const t = await tenant();
    const pro = await plan("Team / Pro", PRO);
    const starter = await plan("Starter", STARTER);
    setNow("2026-06-10T00:00:00.000Z");
    const bought = await checkout(t, pro, "2026-06-10T00:00:00.000Z");
    const owner = await db.user.create({ data: { name: "A2203 referrer", email: `a2203-referrer-${randomUUID()}@example.test`, passwordHash: "synthetic" } });
    const code = await db.platformReferralCode.create({ data: { ownerUserId: owner.id, code: `A2203${randomUUID().slice(0, 8).toUpperCase()}`, commissionRateBps: 2_000 } });
    const click = await db.platformReferralClick.create({ data: { referralCodeId: code.id, visitorId: randomUUID(), landingPath: "/billing/plans", expiresAt: new Date("2027-01-01T00:00:00.000Z") } });
    await db.platformReferralAttribution.create({ data: { referralCodeId: code.id, clickId: click.id, subscriptionId: bought.subscription.id, ownerUserId: owner.id, codeSnapshot: code.code, commissionRateBpsSnapshot: 2_000 } });
    await pay(t, bought, "2026-06-10T00:00:00.000Z");
    return { t, starter };
  }
  async function payInvoice(t: Tenant, monthKey: string, at: string) {
    setNow(at);
    const invoice = await db.invoice.findFirstOrThrow({ where: { vendorId: t.id, monthKey } });
    const payment = await db.paymentTransaction.create({ data: {
      vendorId: t.id, purpose: "invoice_payment", providerName: "demo", orderNumber: `A2203-${randomUUID()}`, paymentMode: "platform",
      grossAmountCents: invoice.totalCents, netAmountCents: invoice.totalCents, currency: "TWD", status: "pending", metadata: { billingPurpose: "invoice_payment", invoiceId: invoice.id },
    } });
    await notify(t, { payment }, { eventType: "paid", grossAmountCents: invoice.totalCents, occurredAt: at });
  }
  const commissions = (t: Tenant) => db.platformReferralCommission.findMany({ where: { vendorId: t.id }, orderBy: { serviceMonthKey: "asc" }, select: { kind: true, serviceMonthKey: true, grossAmountCents: true } });

  it("earns on the fee each month really paid, and the change itself refers nobody", async () => {
    const { t, starter } = await referredPro();
    setNow("2026-07-31T09:00:00.000Z");
    await downgrade(starter);
    await expect(db.platformReferralAttribution.count({ where: { subscription: { vendorId: t.id } } })).resolves.toBe(1);
    await runJob(t, "2026-08-06T00:00:00.000Z");
    await payInvoice(t, "2026-07", "2026-08-07T00:00:00.000Z");
    await runJob(t, "2026-09-06T00:00:00.000Z");
    await payInvoice(t, "2026-08", "2026-09-07T00:00:00.000Z");
    await expect(commissions(t)).resolves.toEqual([
      { kind: "first_payment", serviceMonthKey: "2026-06", grossAmountCents: PRO },
      { kind: "renewal", serviceMonthKey: "2026-07", grossAmountCents: PRO },
      { kind: "renewal", serviceMonthKey: "2026-08", grossAmountCents: STARTER },
    ]);
  });

  it("books an older checkout's payment for the month it paid for", async () => {
    const { t, starter } = await referredPro();
    const cheaper = await checkout(t, starter, "2026-07-31T08:00:00.000Z");
    setNow("2026-07-31T09:00:00.000Z");
    await pay(t, cheaper, "2026-07-31T09:00:00.000Z");
    // Nothing is earned while it may still be taken back.
    await expect(commissions(t)).resolves.toEqual([{ kind: "first_payment", serviceMonthKey: "2026-06", grossAmountCents: PRO }]);
    await runJob(t, "2026-08-06T00:00:00.000Z");
    await payInvoice(t, "2026-07", "2026-08-07T00:00:00.000Z");
    await expect(commissions(t)).resolves.toEqual([
      { kind: "first_payment", serviceMonthKey: "2026-06", grossAmountCents: PRO },
      { kind: "renewal", serviceMonthKey: "2026-07", grossAmountCents: PRO },
      { kind: "plan_change", serviceMonthKey: "2026-08", grossAmountCents: STARTER },
    ]);
  });

  it("earns the renewal of the month an older checkout paid for when its change was taken back and refunded", async () => {
    const { t, starter } = await referredPro();
    const cheaper = await checkout(t, starter, "2026-07-31T08:00:00.000Z");
    setNow("2026-07-31T09:00:00.000Z");
    await pay(t, cheaper, "2026-07-31T09:00:00.000Z");
    await cancelDowngrade();
    setNow("2026-08-03T00:00:00.000Z");
    await notify(t, cheaper, { eventType: "refunded", refundAmountCents: STARTER });
    await runJob(t, "2026-08-06T00:00:00.000Z");
    await payInvoice(t, "2026-07", "2026-08-07T00:00:00.000Z");
    await runJob(t, "2026-09-06T00:00:00.000Z");
    await payInvoice(t, "2026-08", "2026-09-07T00:00:00.000Z");
    await expect(commissions(t)).resolves.toEqual([
      { kind: "first_payment", serviceMonthKey: "2026-06", grossAmountCents: PRO },
      { kind: "renewal", serviceMonthKey: "2026-07", grossAmountCents: PRO },
      { kind: "renewal", serviceMonthKey: "2026-08", grossAmountCents: PRO },
    ]);
  });

  it("earns on an older checkout when its change starts, for the month it paid for", async () => {
    const { t, starter } = await referredPro();
    const cheaper = await checkout(t, starter, "2026-07-31T08:00:00.000Z");
    setNow("2026-07-31T09:00:00.000Z");
    await pay(t, cheaper, "2026-07-31T09:00:00.000Z");
    await start(t, "2026-08-01T00:05:00.000Z");
    // The month it paid for is August, although it was paid in July.
    await expect(commissions(t)).resolves.toEqual([
      { kind: "first_payment", serviceMonthKey: "2026-06", grossAmountCents: PRO },
      { kind: "plan_change", serviceMonthKey: "2026-08", grossAmountCents: STARTER },
    ]);
  });
});

describe("a checkout of a cheaper plan that an earlier version started", { timeout: 60_000 }, () => {
  it("keeps this month on the current plan and pays for next month, once", async () => {
    const t = await tenant();
    const pro = await plan("Team / Pro", PRO, { includedStreamMinutes: 60_000 });
    const starter = await plan("Starter", STARTER);
    const current = await buy(t, pro, "2026-06-10T00:00:00.000Z");
    const cheaper = await checkout(t, starter, "2026-07-31T08:00:00.000Z");
    setNow("2026-07-31T09:00:00.000Z");
    await pay(t, cheaper, "2026-07-31T09:00:00.000Z");

    await expect(subscriptionOf(current.subscription.id)).resolves.toMatchObject({ status: "active", endedAt: null });
    await expect(limits(t)).resolves.toMatchObject({ billingPlanId: pro.id, streamMinutesLimit: 60_000 });

    await runJob(t, "2026-08-06T00:00:00.000Z");
    await runJob(t, "2026-09-06T00:00:00.000Z");
    await runJob(t, "2026-10-06T00:00:00.000Z");
    // July is Pro's month, August was paid at the checkout, September is billed.
    await expect(invoices(t)).resolves.toEqual([fee("2026-07", PRO), fee("2026-09", STARTER)]);
    await expect(limits(t)).resolves.toMatchObject({ billingPlanId: starter.id, streamMinutesLimit: 18_000 });
  });

  it.each(["taken back", "replaced by a paid upgrade", "off sale", "after a refund of the current plan"])("gives the money to platform finance when the change is %s", async (how) => {
    const { t, starter, bought } = await proMerchant();
    const business = await plan("Business", PRO + 100_000);
    const cheaper = await checkout(t, starter, "2026-07-31T08:00:00.000Z");
    await pay(t, cheaper, "2026-07-31T09:00:00.000Z");
    await expect(openPlanSupersededPayments(db, t.id)).resolves.toEqual([]);
    if (how === "taken back") await cancelDowngrade();
    if (how === "after a refund of the current plan") await notify(t, bought, { eventType: "refunded", refundAmountCents: PRO });
    if (how === "replaced by a paid upgrade") {
      await choose(business);
      await notify(t, await startedCheckout(t, business), { eventType: "paid", grossAmountCents: business.monthlyPriceCents, occurredAt: "2026-07-31T09:30:00.000Z" });
    }
    if (how === "off sale") {
      await db.billingPlan.update({ where: { id: starter.id }, data: { isActive: false } });
      await start(t, "2026-08-01T00:10:00.000Z");
    }
    await expect(openPlanSupersededPayments(db, t.id)).resolves.toEqual([expect.objectContaining({ id: cheaper.payment.id })]);
    financeAlerted();
    await start(t, "2026-08-02T00:00:00.000Z");
    await expect(subscriptionOf(cheaper.subscription.id)).resolves.toMatchObject({ status: "schedule_cancelled" });

    // Finance returns it: the plan the merchant has now keeps its limits.
    const before = await limits(t);
    await notify(t, cheaper, { eventType: "refunded", refundAmountCents: STARTER });
    await expect(limits(t)).resolves.toMatchObject({ billingPlanId: before.billingPlanId, entitlementStatus: before.entitlementStatus });
    await expect(openPlanSupersededPayments(db, t.id)).resolves.toEqual([]);
  });

  it("decides by the price of the checkout: an upgrade whose plan got cheaper since starts at once", async () => {
    const { t, pro } = await proMerchant();
    const business = await plan("Business", PRO + 100_000);
    const upgrade = await checkout(t, business, "2026-07-20T00:00:00.000Z");
    await db.billingPlan.update({ where: { id: business.id }, data: { monthlyPriceCents: PRO - 100_000 } });
    await pay(t, upgrade, "2026-07-31T09:00:00.000Z");
    await expect(subscriptionOf(upgrade.subscription.id)).resolves.toMatchObject({ status: "active" });
    await expect(plansOf(t, "active")).resolves.toEqual([expect.objectContaining({ planId: business.id })]);
    expect(pro.id).not.toBe(business.id);
  });

  it("decides by the price of the checkout: a cheaper plan whose price rose since still waits", async () => {
    const { t, starter } = await proMerchant();
    const cheaper = await checkout(t, starter, "2026-07-20T00:00:00.000Z");
    await db.billingPlan.update({ where: { id: starter.id }, data: { monthlyPriceCents: PRO + 100_000 } });
    await pay(t, cheaper, "2026-07-31T09:00:00.000Z");
    await expect(subscriptionOf(cheaper.subscription.id)).resolves.toMatchObject({ status: "scheduled", startedAt: AUGUST_1 });
  });

  it("stores the current plan's price on a new checkout", async () => {
    const { t, pro } = await proMerchant();
    const business = await plan("Business", PRO + 100_000);
    await choose(business);
    const { payment } = await startedCheckout(t, business);
    expect(payment.metadata).toMatchObject({ currentPlanMonthlyPriceCents: pro.monthlyPriceCents });
  });

  it("starts at once with its own month when the notice arrives after that month began", async () => {
    const { t, starter } = await proMerchant();
    const cheaper = await checkout(t, starter, "2026-07-31T08:00:00.000Z");
    setNow("2026-08-02T00:00:00.000Z");
    await pay(t, cheaper, "2026-07-31T09:00:00.000Z");
    await expect(subscriptionOf(cheaper.subscription.id)).resolves.toMatchObject({ status: "active", startedAt: AUGUST_1 });
    await runJob(t, "2026-08-06T00:00:00.000Z");
    await runJob(t, "2026-09-06T00:00:00.000Z");
    await expect(invoices(t)).resolves.toEqual([fee("2026-07", PRO)]);
  });
});
