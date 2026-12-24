import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A20-11 round 2 (review MAJOR-1 and MAJOR-2, money audit M-4) on real
// PostgreSQL: money the platform collected must always reach a settlement that
// can be generated and locked, whatever happens to the merchant's plan
// afterwards. Payments, refunds and plan changes go through the real webhook
// path, months through the real job, generation and lock action; only the
// clock, session, step-up, CSRF, navigation and cache are synthetic.
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()), cookies: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => { throw new Error(`redirect:${url}`); },
  notFound: (): never => { throw new Error("not_found"); },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));
vi.mock("@/lib/finance-step-up", () => ({
  requireFinanceAdminStepUp: vi.fn(async () => ({ member: { id: "a2011-finance", role: "finance_admin" }, user: { id: "a2011-finance" }, session: {} })),
}));

import { generateSettlementAction, lockSettlementAction } from "@/app/actions";
import { generateSettlementForVendor } from "@/lib/billing-cycle";
import { runBillingCycleJob } from "@/lib/billing-cycle-job";
import { getDb } from "@/lib/db";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";

const db = getDb();
const JULY = "2026-07", AUGUST = "2026-08", SEPTEMBER = "2026-09";
const PAGE = "/admin/billing/settlements";
const OLD_FEE = 99_900, NEW_FEE = 298_000;
const MISSING_PLAN = `${PAGE}?error=missing_subscription`;

/** Only `Date` is synthetic: timers, and so the database driver, stay real. */
function setNow(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(iso) });
}

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "synthetic-settlement-month-plan-test-secret-0123456789");
  setNow("2026-08-05T04:00:00.000Z");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  // Append-only ledgers block deleting the vendors; they stay in the disposable database.
});

async function redirectOf(run: () => Promise<unknown>) {
  try {
    await run();
    return "returned";
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("redirect:")) return error.message.slice("redirect:".length);
    throw error;
  }
}

function plan(monthlyPriceCents: number) {
  const key = randomUUID();
  return db.billingPlan.create({ data: { name: `A2011P ${key}`, code: `a2011p-${key}`, monthlyPriceCents, transactionFeeRateBps: 0, isActive: false } });
}

/** A merchant, by default on the old plan since January. */
async function tenant(label: string, subscription: { status?: string; startedAt?: string; endedAt?: string; paymentMode?: string } | null = {}) {
  const key = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `A2011P ${label}`, slug: `a2011p-${key}`, email: `a2011p-${key}@example.test` } });
  if (subscription) await subscribe(vendor, OLD_FEE, subscription);
  return vendor;
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

async function subscribe(t: Tenant, monthlyPriceCents: number, { status = "active", startedAt = "2026-01-01T00:00:00.000Z", endedAt, paymentMode = "platform" }: { status?: string; startedAt?: string; endedAt?: string; paymentMode?: string } = {}) {
  const { id: planId } = await plan(monthlyPriceCents);
  return db.vendorSubscription.create({ data: { vendorId: t.id, planId, paymentMode, status, startedAt: new Date(startedAt), endedAt: endedAt ? new Date(endedAt) : null } });
}

type Payment = { id: string; orderNumber: string | null; grossAmountCents: number };

function notify(t: Tenant, payment: Payment, input: Record<string, unknown>) {
  return processPaymentWebhook(PaymentWebhookPayload.parse({
    provider: "demo", eventId: `a2011p-${randomUUID()}`, vendorId: t.id, orderNumber: payment.orderNumber, currency: "TWD", ...input,
  }));
}

function pending(t: Tenant, grossAmountCents: number, purpose: "buyer_order" | "platform_subscription", metadata?: object) {
  return db.paymentTransaction.create({
    data: {
      vendorId: t.id, purpose, providerName: "demo", orderNumber: `A2011P-${randomUUID()}`, paymentMode: "platform",
      grossAmountCents, netAmountCents: grossAmountCents, currency: "TWD", status: "pending", ...(metadata ? { metadata } : {}),
    },
  });
}

/** A buyer payment through the real callback; the provider reports 3% and the platform fee 1%. */
async function sale(t: Tenant, grossAmountCents: number, occurredAt: string) {
  const payment = await pending(t, grossAmountCents, "buyer_order");
  await notify(t, payment, { eventType: "paid", grossAmountCents, occurredAt, gatewayFeeCents: grossAmountCents * 0.03, platformFeeCents: grossAmountCents * 0.01 });
  return payment;
}

const refund = (t: Tenant, payment: Payment, refundAmountCents: number, eventType = "partially_refunded") =>
  notify(t, payment, { eventType, refundAmountCents, gatewayFeeRefundCents: refundAmountCents * 0.03, platformFeeRefundCents: refundAmountCents * 0.01 });

/** The merchant buys a plan: the pending rows the checkout writes, then the real paid callback. */
async function buyPlan(t: Tenant, monthlyPriceCents: number, paidAt: string) {
  const bought = await plan(monthlyPriceCents);
  const subscription = await db.vendorSubscription.create({ data: { vendorId: t.id, planId: bought.id, paymentMode: "platform", status: "pending_payment", startedAt: new Date(paidAt) } });
  const payment = await pending(t, monthlyPriceCents, "platform_subscription", {
    billingPurpose: "platform_subscription_checkout", platformSubscriptionId: subscription.id, billingPlanId: bought.id,
  });
  await notify(t, payment, { eventType: "paid", grossAmountCents: monthlyPriceCents, occurredAt: paidAt });
  await expect(db.vendorSubscription.findUniqueOrThrow({ where: { id: subscription.id } })).resolves.toMatchObject({ status: "active" });
  return payment;
}

const runJob = (t: Tenant, iso: string) => {
  setNow(iso);
  return runBillingCycleJob(new Date(iso), { vendorIds: [t.id] });
};

const settlement = (t: Tenant, monthKey: string) => db.settlement.findUnique({ where: { vendorId_monthKey: { vendorId: t.id, monthKey } } });
const invoices = (t: Tenant, monthKey?: string) => db.invoice.findMany({ where: { vendorId: t.id, ...(monthKey ? { monthKey } : {}) } });

function generate(t: Tenant, monthKey: string) {
  const form = new FormData();
  form.set("vendorId", t.id);
  form.set("monthKey", monthKey);
  return redirectOf(() => generateSettlementAction(form));
}

async function lock(t: Tenant, monthKey: string) {
  const form = new FormData();
  form.set("id", (await settlement(t, monthKey))!.id);
  return redirectOf(() => lockSettlementAction(form));
}

describe("a month is settled with the plan that covered it", { timeout: 60_000 }, () => {
  it("regenerates and locks July after the merchant changed plan in August and a July payment arrived late", async () => {
    const t = await tenant("changed");
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    await expect(generate(t, JULY)).resolves.toBe(PAGE);
    await buyPlan(t, NEW_FEE, "2026-08-04T00:00:00.000Z");
    await sale(t, 10_000, "2026-07-31T10:00:00.000Z");

    await expect(lock(t, JULY)).resolves.toBe(`${PAGE}?error=stale_settlement`);
    await expect(generate(t, JULY)).resolves.toBe(PAGE);
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
    await expect(settlement(t, JULY)).resolves.toMatchObject({ grossRevenueCents: BigInt(110_000), monthlyFeeCents: BigInt(OLD_FEE), finalPayoutAmountCents: BigInt(105_600) });
    await expect(invoices(t, JULY)).resolves.toEqual([expect.objectContaining({ monthlyFeeCents: OLD_FEE, status: "issued" })]);
  });

  it("the job settles July although the merchant changed plan before it ran", async () => {
    const t = await tenant("changed-before-job");
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    await buyPlan(t, NEW_FEE, "2026-08-04T00:00:00.000Z");
    await expect(runJob(t, "2026-08-06T00:00:00.000Z")).resolves.toMatchObject({ processed: 1, settledWithoutPlan: 0, failed: 0 });
    await expect(settlement(t, JULY)).resolves.toMatchObject({ monthlyFeeCents: BigInt(OLD_FEE), finalPayoutAmountCents: BigInt(96_000) });
    await expect(invoices(t)).resolves.toEqual([expect.objectContaining({ monthKey: JULY, monthlyFeeCents: OLD_FEE })]);
  });

  it("the month of a plan change has one invoice, with the plan at the end of the month", async () => {
    const t = await tenant("change-month");
    await buyPlan(t, NEW_FEE, "2026-08-04T00:00:00.000Z");
    await sale(t, 50_000, "2026-08-02T00:00:00.000Z");
    await expect(runJob(t, "2026-09-06T00:00:00.000Z")).resolves.toMatchObject({ processed: 1 });
    await runJob(t, "2026-09-07T00:00:00.000Z");
    await expect(invoices(t, AUGUST)).resolves.toEqual([expect.objectContaining({ monthlyFeeCents: NEW_FEE })]);
    await expect(settlement(t, AUGUST)).resolves.toMatchObject({ finalPayoutAmountCents: BigInt(48_000) });
  });

  it.each(["pending_payment", "payment_failed", "payment_superseded", "payment_refunded"])("never bills a %s subscription", async (status) => {
    const t = await tenant(`never-${status}`);
    await subscribe(t, NEW_FEE, { status, startedAt: "2026-07-15T00:00:00.000Z" });
    await sale(t, 10_000, "2026-07-20T00:00:00.000Z");
    await runJob(t, "2026-08-06T00:00:00.000Z");
    await expect(invoices(t)).resolves.toEqual([expect.objectContaining({ monthKey: JULY, monthlyFeeCents: OLD_FEE })]);

    const alone = await tenant(`alone-${status}`, { status });
    await sale(alone, 10_000, "2026-07-20T00:00:00.000Z");
    await expect(runJob(alone, "2026-08-06T00:00:00.000Z")).resolves.toMatchObject({ processed: 1, settledWithoutPlan: 1 });
    await expect(invoices(alone)).resolves.toEqual([]);
    await expect(settlement(alone, JULY)).resolves.toMatchObject({ monthlyFeeCents: BigInt(0), finalPayoutAmountCents: BigInt(9_600) });
  });
});

describe("a month with money but without a plan", { timeout: 60_000 }, () => {
  it("is settled after a full refund of the only plan, without a new invoice", async () => {
    const t = await tenant("plan-refunded", null);
    const planPayment = await buyPlan(t, NEW_FEE, "2026-07-01T00:00:00.000Z");
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    setNow("2026-07-20T00:00:00.000Z");
    await notify(t, planPayment, { eventType: "refunded", refundAmountCents: NEW_FEE });
    await expect(db.vendorSubscription.findMany({ where: { vendorId: t.id } })).resolves.toEqual([expect.objectContaining({ status: "payment_refunded" })]);
    await sale(t, 20_000, "2026-07-25T00:00:00.000Z");
    await sale(t, 30_000, "2026-08-02T00:00:00.000Z");

    await expect(runJob(t, "2026-08-06T00:00:00.000Z")).resolves.toMatchObject({ processed: 1, settledWithoutPlan: 1 });
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
    // Booked after the lock: joins August, which has no plan either.
    await sale(t, 10_000, "2026-07-31T10:00:00.000Z");
    await expect(runJob(t, "2026-09-06T00:00:00.000Z")).resolves.toMatchObject({ processed: 1, settledWithoutPlan: 1 });
    await expect(lock(t, AUGUST)).resolves.toBe(PAGE);
    await expect(settlement(t, JULY)).resolves.toMatchObject({ grossRevenueCents: BigInt(120_000), finalPayoutAmountCents: BigInt(115_200) });
    await expect(settlement(t, AUGUST)).resolves.toMatchObject({ grossRevenueCents: BigInt(40_000), finalPayoutAmountCents: BigInt(38_400) });
    await expect(invoices(t)).resolves.toEqual([]);
  });

  it("leaves an invoice that already exists as it is", async () => {
    const t = await tenant("invoice-kept", null);
    const planPayment = await buyPlan(t, NEW_FEE, "2026-07-01T00:00:00.000Z");
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    await generate(t, JULY);
    const before = await invoices(t);
    expect(before).toEqual([expect.objectContaining({ monthlyFeeCents: NEW_FEE })]);
    await notify(t, planPayment, { eventType: "refunded", refundAmountCents: NEW_FEE });
    await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?status=generated_without_plan`);
    await expect(invoices(t)).resolves.toEqual(before);
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
  });

  it("is settled by the job for a merchant that never had a plan; a second run changes nothing", async () => {
    const t = await tenant("never", null);
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    // The issue day of a merchant without a plan is the default, the 5th.
    await expect(runJob(t, "2026-08-04T23:00:00.000Z")).resolves.toMatchObject({ processed: 0, skippedNotDue: 1 });
    await expect(runJob(t, "2026-08-05T00:00:00.000Z")).resolves.toMatchObject({ processed: 1, settledWithoutPlan: 1, missingSubscription: 0, failed: 0 });
    const first = await settlement(t, JULY);
    expect(first).toMatchObject({
      monthlyFeeCents: BigInt(0), overflowFeeCents: BigInt(0), paymentServiceFeeCents: BigInt(0), affiliateManagementFeeCents: BigInt(0),
      grossRevenueCents: BigInt(100_000), payoutableAmountCents: BigInt(96_000), finalPayoutAmountCents: BigInt(96_000),
    });
    await expect(runJob(t, "2026-08-06T00:00:00.000Z")).resolves.toMatchObject({ processed: 1, settledWithoutPlan: 1 });
    await expect(settlement(t, JULY)).resolves.toEqual({ ...first, updatedAt: expect.any(Date) });
    await expect(invoices(t)).resolves.toEqual([]);
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
  });

  it("is settled when only a refund or a carried balance is left", async () => {
    const t = await tenant("refund-only", null);
    const payment = await sale(t, 10_000, "2026-07-10T00:00:00.000Z");
    await runJob(t, "2026-08-06T00:00:00.000Z");
    await lock(t, JULY);
    await refund(t, payment, 5_000);
    await expect(runJob(t, "2026-09-06T00:00:00.000Z")).resolves.toMatchObject({ processed: 1, settledWithoutPlan: 1 });
    await expect(settlement(t, AUGUST)).resolves.toMatchObject({ finalPayoutAmountCents: BigInt(0), carriedOutCents: BigInt(-4_800) });
    await expect(lock(t, AUGUST)).resolves.toBe(PAGE);
    await expect(runJob(t, "2026-10-06T00:00:00.000Z")).resolves.toMatchObject({ processed: 1, settledWithoutPlan: 1 });
    await expect(settlement(t, SEPTEMBER)).resolves.toMatchObject({ carriedInCents: BigInt(-4_800), carriedOutCents: BigInt(-4_800) });
  });

  it("without money is not settled: a clear message by hand, nothing by the job", async () => {
    const t = await tenant("nothing", null);
    await expect(generate(t, JULY)).resolves.toBe(MISSING_PLAN);
    await expect(runJob(t, "2026-08-06T00:00:00.000Z")).resolves.toMatchObject({ processed: 0, missingSubscription: 0, failed: 0 });
    await expect(settlement(t, JULY)).resolves.toBeNull();
    // Another merchant's money is never this merchant's.
    await sale(await tenant("nothing-other", null), 10_000, "2026-07-10T00:00:00.000Z");
    await expect(generate(t, JULY)).resolves.toBe(MISSING_PLAN);
  });
});

describe("a settlement can always be regenerated and locked in order", { timeout: 60_000 }, () => {
  it.each(["paid", "partially_refunded", "refunded"])("keeps a %s invoice, updates the payout and records the difference", async (status) => {
    const t = await tenant(`invoice-${status}`);
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    await generate(t, JULY);
    const [issued] = await invoices(t, JULY);
    await db.invoice.update({ where: { id: issued!.id }, data: { status, paidAt: new Date() } });
    const before = await invoices(t, JULY);
    await sale(t, 50_000, "2026-07-31T10:00:00.000Z");
    // The plan's price changed since, so every invoice amount would be another one now.
    await db.billingPlan.updateMany({ where: { subscriptions: { some: { vendorId: t.id } } }, data: { monthlyPriceCents: 1 } });

    await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?status=invoice_kept`);
    await expect(invoices(t, JULY)).resolves.toEqual(before);
    const july = await settlement(t, JULY);
    expect(july).toMatchObject({
      monthlyFeeCents: BigInt(OLD_FEE), transactionServiceFeeCents: BigInt(1_500), paymentGatewayFeeCents: BigInt(4_500),
      grossRevenueCents: BigInt(150_000), finalPayoutAmountCents: BigInt(144_000),
    });
    const audits = await db.auditLog.findMany({ where: { vendorId: t.id, action: "settlement_paid_invoice_kept", targetId: july!.id } });
    expect(audits).toEqual([expect.objectContaining({ after: expect.objectContaining({
      invoiceId: issued!.id,
      difference: expect.objectContaining({ monthlyFeeCents: { invoice: OLD_FEE, calculated: 1 }, transactionServiceFeeCents: { invoice: 1_000, calculated: 1_500 } }),
    }) })]);
    await expect(runJob(t, "2026-08-06T00:00:00.000Z")).resolves.toMatchObject({ processed: 1, terminalInvoiceConflicts: 1, failed: 0 });
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
  });

  it("locks a month only after the earlier month whose negative balance it deducts", async () => {
    const t = await tenant("carry");
    const june = await sale(t, 50_000, "2026-06-10T00:00:00.000Z");
    await generate(t, "2026-06");
    await expect(lock(t, "2026-06")).resolves.toBe(PAGE);
    setNow("2026-07-20T00:00:00.000Z");
    await refund(t, june, 20_000);
    setNow("2026-09-05T04:00:00.000Z");
    await generate(t, JULY);
    await sale(t, 100_000, "2026-08-10T00:00:00.000Z");
    await generate(t, AUGUST);
    await expect(settlement(t, AUGUST)).resolves.toMatchObject({ carriedInCents: BigInt(-19_200), finalPayoutAmountCents: BigInt(76_800) });

    const august = (await settlement(t, AUGUST))!;
    await expect(lock(t, AUGUST)).resolves.toBe(`${PAGE}?error=carry_source_unlocked&settlement=${august.id}`);
    await expect(settlement(t, AUGUST)).resolves.toEqual(august);
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
    await expect(lock(t, AUGUST)).resolves.toBe(PAGE);
  });
});

describe("the payout check of a lock follows the month's collection mode", { timeout: 60_000 }, () => {
  it("refuses a platform month whose fees appeared after a draft of zeros", async () => {
    const t = await tenant("zeros");
    const payment = await pending(t, 1_000, "buyer_order");
    await notify(t, payment, { eventType: "paid", grossAmountCents: 1_000, occurredAt: "2026-07-10T00:00:00.000Z" });
    setNow("2026-07-12T00:00:00.000Z");
    await refund(t, payment, 1_000, "refunded");
    await db.paymentTransaction.update({ where: { id: payment.id }, data: { gatewayFeeCents: 0, platformFeeCents: 0 } });
    await db.refundRecord.updateMany({ where: { vendorId: t.id }, data: { gatewayFeeRefundCents: 0, platformFeeRefundCents: 0 } });
    setNow("2026-08-05T04:00:00.000Z");
    await generate(t, JULY);
    await expect(settlement(t, JULY)).resolves.toMatchObject({ payoutableAmountCents: BigInt(0), paymentGatewayFeeCents: BigInt(0), transactionServiceFeeCents: BigInt(0) });
    await db.paymentTransaction.update({ where: { id: payment.id }, data: { gatewayFeeCents: 30 } });
    await expect(lock(t, JULY)).resolves.toBe(`${PAGE}?error=stale_settlement`);
    await generate(t, JULY);
    await expect(settlement(t, JULY)).resolves.toMatchObject({ carriedOutCents: BigInt(-30) });
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
  });

  it("refuses a draft that was calculated for the other collection mode", async () => {
    const t = await tenant("mode", { paymentMode: "byo" });
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    const { settlement: draft } = await generateSettlementForVendor(t.id, JULY);
    expect(draft).toMatchObject({ finalPayoutAmountCents: BigInt(0) });
    await db.vendorSubscription.updateMany({ where: { vendorId: t.id }, data: { paymentMode: "platform", } });
    await expect(lock(t, JULY)).resolves.toBe(`${PAGE}?error=stale_settlement`);
  });
});
