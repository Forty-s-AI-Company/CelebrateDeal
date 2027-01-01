import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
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
import { monthRange } from "@/lib/billing";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { readMonthsWithoutSettlement } from "@/lib/settlement-money";
import { platformCollects, platformCollectsSql, settlementMonthPlan } from "@/lib/settlement-plan";
import { readMissedSettlementPayments } from "../../scripts/settlement-missed-payments";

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
  const vendor = await db.vendor.create({ data: { name: `A2011P ${label}`, slug: `a2011p-${key}`, email: `a2011p-${key}@example.test`, betaFeatureGrants: ["billing"] } });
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

  it("the month of a plan change has the new plan only, whose first month was paid at its checkout (A21-01)", async () => {
    const t = await tenant("change-month");
    await buyPlan(t, NEW_FEE, "2026-08-04T00:00:00.000Z");
    await sale(t, 50_000, "2026-08-02T00:00:00.000Z");
    await expect(runJob(t, "2026-09-06T00:00:00.000Z")).resolves.toMatchObject({ processed: 1 });
    await runJob(t, "2026-09-07T00:00:00.000Z");
    // Neither the old plan's fee nor the new one a second time.
    await expect(invoices(t, AUGUST)).resolves.toEqual([]);
    await expect(settlement(t, AUGUST)).resolves.toMatchObject({ monthlyFeeCents: BigInt(0), finalPayoutAmountCents: BigInt(48_000) });
    await runJob(t, "2026-10-06T00:00:00.000Z");
    await runJob(t, "2026-10-07T00:00:00.000Z");
    await expect(invoices(t, SEPTEMBER)).resolves.toEqual([expect.objectContaining({ monthlyFeeCents: NEW_FEE })]);
  });

  it.each([["with", 50_000], ["without", 0]])("bills nobody for the month of a plan change whose new plan was refunded in full, %s buyer money", async (_label, buyerCents) => {
    const t = await tenant(`changed-then-refunded-${buyerCents}`);
    const planPayment = await buyPlan(t, NEW_FEE, "2026-08-04T00:00:00.000Z");
    if (buyerCents) await sale(t, buyerCents, "2026-08-20T00:00:00.000Z");
    // July was the old plan's whole month: it ended after July did.
    await runJob(t, "2026-08-06T00:00:00.000Z");
    await expect(invoices(t)).resolves.toEqual([expect.objectContaining({ monthKey: JULY, monthlyFeeCents: OLD_FEE })]);
    setNow("2026-08-10T00:00:00.000Z");
    await notify(t, planPayment, { eventType: "refunded", refundAmountCents: NEW_FEE });
    await expect(db.vendorSubscription.findMany({ where: { vendorId: t.id }, orderBy: { startedAt: "asc" } })).resolves.toEqual([
      expect.objectContaining({ status: "ended", endedAt: new Date("2026-08-04T00:00:00.000Z") }), expect.objectContaining({ status: "payment_refunded" }),
    ]);

    // The old plan only ran for three days of August, so nobody pays it for the whole month.
    const settled = buyerCents ? 1 : 0;
    await expect(runJob(t, "2026-09-06T00:00:00.000Z")).resolves.toMatchObject({ processed: settled, settledWithoutPlan: settled, failed: 0 });
    await expect(invoices(t, AUGUST)).resolves.toEqual([]);
    const august = await settlement(t, AUGUST);
    if (buyerCents) expect(august).toMatchObject({ monthlyFeeCents: BigInt(0), finalPayoutAmountCents: BigInt(48_000) });
    else expect(august).toBeNull();
    await expect(invoices(t, JULY)).resolves.toEqual([expect.objectContaining({ monthlyFeeCents: OLD_FEE })]);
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

describe("the two forms of the month's plan rule, against the same rows", { timeout: 60_000 }, () => {
  type Row = { status?: string; startedAt?: string; endedAt?: string; paymentMode?: string; createdAt?: string };
  const byo = (row: Row = {}): Row => ({ paymentMode: "byo", ...row });
  // Whether the platform collected August: true for a platform plan and for no plan at all.
  it.each<[string, Row[], boolean]>([
    ["no subscription", [], true],
    ["an active byo plan", [byo()], false],
    ["another merchant-collected plan that was refunded", [byo({ status: "payment_refunded" })], true],
    ["a refunded plan newer than the active one", [byo(), { status: "payment_refunded", startedAt: "2026-08-10T00:00:00.000Z" }], false],
    ["two that ran past the month's end, the newest byo", [{ status: "ended", endedAt: "2026-09-03T00:00:00.000Z" }, byo({ startedAt: "2026-08-30T00:00:00.000Z" })], false],
    ["two that ran past the month's end, the newest platform", [byo({ status: "ended", endedAt: "2026-09-03T00:00:00.000Z" }), { startedAt: "2026-08-30T00:00:00.000Z" }], true],
    ["the same start, the byo one created last", [{ createdAt: "2026-01-01T00:00:00.000Z" }, byo({ createdAt: "2026-01-02T00:00:00.000Z" })], false],
    ["the same start, the platform one created last", [byo({ createdAt: "2026-01-01T00:00:00.000Z" }), { createdAt: "2026-01-02T00:00:00.000Z" }], true],
    ["ended during the month, its successor refunded", [byo({ status: "ended", endedAt: "2026-08-04T00:00:00.000Z" }), { status: "payment_refunded", startedAt: "2026-08-04T00:00:00.000Z" }], true],
    ["ended 1 ms before the month did", [byo({ status: "ended", endedAt: "2026-08-31T23:59:59.999Z" })], true],
    ["ended exactly when the month did", [byo({ status: "ended", endedAt: "2026-09-01T00:00:00.000Z" })], false],
    ["started 1 ms before the month ended", [byo({ startedAt: "2026-08-31T23:59:59.999Z" })], false],
    ["started exactly when the month ended", [byo({ startedAt: "2026-09-01T00:00:00.000Z" })], true],
  ])("%s", async (label, rows, expected) => {
    const t = await tenant(`rule ${label}`, null);
    // Another merchant's plan never answers for this one.
    await tenant("rule other", { paymentMode: expected ? "byo" : "platform" });
    for (const { createdAt, ...row } of rows) {
      const { id } = await subscribe(t, OLD_FEE, row);
      if (createdAt) await db.vendorSubscription.update({ where: { id }, data: { createdAt: new Date(createdAt) } });
    }
    const [sql] = await db.$queryRaw<Array<{ collects: boolean }>>`SELECT ${platformCollectsSql(Prisma.sql`${t.id}`, Prisma.sql`${AUGUST}::text`)} AS "collects"`;
    expect({ prisma: platformCollects(await settlementMonthPlan(db, t.id, monthRange(AUGUST))), sql: sql!.collects }).toEqual({ prisma: expected, sql: expected });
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
    const planPayment = await buyPlan(t, NEW_FEE, "2026-06-30T00:00:00.000Z");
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

  it("the job still updates an unlocked draft after its plan was refunded, and leaves the invoice payable", async () => {
    const t = await tenant("draft-only", null);
    const planPayment = await buyPlan(t, NEW_FEE, "2026-06-30T00:00:00.000Z");
    // No buyer money at all: the draft is the only reason to settle July again.
    await expect(runJob(t, "2026-08-06T00:00:00.000Z")).resolves.toMatchObject({ processed: 1, settledWithoutPlan: 0 });
    await expect(settlement(t, JULY)).resolves.toMatchObject({ monthlyFeeCents: BigInt(NEW_FEE) });
    const before = await invoices(t);
    expect(before).toEqual([expect.objectContaining({ monthKey: JULY, monthlyFeeCents: NEW_FEE, status: "issued" })]);
    setNow("2026-08-07T00:00:00.000Z");
    await notify(t, planPayment, { eventType: "refunded", refundAmountCents: NEW_FEE });

    await expect(runJob(t, "2026-08-08T00:00:00.000Z")).resolves.toMatchObject({ processed: 1, settledWithoutPlan: 1 });
    await expect(settlement(t, JULY)).resolves.toMatchObject({ monthlyFeeCents: BigInt(0), finalPayoutAmountCents: BigInt(0) });
    await expect(invoices(t)).resolves.toEqual(before);
    // A locked month is not a draft: the job leaves it alone.
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
    await expect(runJob(t, "2026-08-09T00:00:00.000Z")).resolves.toMatchObject({ processed: 0, locked: 0 });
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
      // The transaction service fee is deducted from the payout and never on the invoice (A21-01).
      difference: Object.fromEntries(["monthlyFeeCents", "subtotalCents", "totalCents"].map((field) => [field, { invoice: OLD_FEE, calculated: 1 }])),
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

describe("ended months without a settlement are listed until someone settles them", { timeout: 60_000 }, () => {
  // Months no other test uses, so the page's list is never cut off by other merchants.
  const FEBRUARY = "2024-02", MARCH = "2024-03", APRIL = "2024-04", MAY = "2024-05";
  const NOTHING = { paymentCount: 0, grossAmountCents: 0, refundCount: 0, refundAmountCents: 0, carriedInCents: 0, courseShareReturnedCents: 0 };

  const money = ({ monthKey, paymentCount, grossAmountCents, refundCount, refundAmountCents, carriedInCents, courseShareReturnedCents }: typeof NOTHING & { monthKey: string }) =>
    ({ monthKey, paymentCount, grossAmountCents, refundCount, refundAmountCents, carriedInCents, courseShareReturnedCents });

  async function lists(t: Tenant, now: string) {
    const { rows } = await readMonthsWithoutSettlement(db, new Date(now));
    const { monthsWithoutSettlement } = await readMissedSettlementPayments(db);
    return {
      page: rows.filter((row) => row.vendorId === t.id).map(money),
      script: monthsWithoutSettlement.filter((row) => row.vendorId === t.id).map(money),
    };
  }

  it("also when the month only has a refund, or only a carried balance, to deduct", async () => {
    const t = await tenant("unsettled", null);
    const payment = await sale(t, 100_000, "2024-02-10T00:00:00.000Z");
    const other = await sale(t, 10_000, "2024-02-11T00:00:00.000Z");
    setNow("2024-03-05T00:00:00.000Z");
    await expect(lists(t, "2024-03-05T00:00:00.000Z")).resolves.toEqual({
      page: [{ ...NOTHING, monthKey: FEBRUARY, paymentCount: 2, grossAmountCents: 110_000 }], script: [{ ...NOTHING, monthKey: FEBRUARY, paymentCount: 2, grossAmountCents: 110_000 }],
    });
    await generate(t, FEBRUARY);
    await expect(lock(t, FEBRUARY)).resolves.toBe(PAGE);

    // March: only a refund. One that PayUni has not confirmed is not money yet.
    setNow("2024-03-20T00:00:00.000Z");
    await refund(t, payment, 60_000);
    await db.refundRecord.create({ data: { vendorId: t.id, paymentTransactionId: other.id, monthKey: MARCH, refundAmountCents: 1_000, status: "pending" } });
    const march = { ...NOTHING, monthKey: MARCH, refundCount: 1, refundAmountCents: 60_000 };
    await expect(lists(t, "2024-03-31T23:59:59.999Z")).resolves.toMatchObject({ page: [] });
    await expect(lists(t, "2024-04-05T00:00:00.000Z")).resolves.toEqual({ page: [march], script: [march] });
    await expect(lists(await tenant("unsettled-other", null), "2024-04-05T00:00:00.000Z")).resolves.toEqual({ page: [], script: [] });

    // Settled, March carries its balance into April, where nothing else happened.
    setNow("2024-04-05T00:00:00.000Z");
    await expect(generate(t, MARCH)).resolves.toBe(`${PAGE}?status=generated_without_plan`);
    await expect(lock(t, MARCH)).resolves.toBe(PAGE);
    const april = { ...NOTHING, monthKey: APRIL, carriedInCents: -57_600 };
    await expect(lists(t, "2024-05-05T00:00:00.000Z")).resolves.toEqual({ page: [april], script: [april] });

    setNow("2024-05-05T00:00:00.000Z");
    await generate(t, APRIL);
    await expect(settlement(t, APRIL)).resolves.toMatchObject({ carriedInCents: BigInt(-57_600), carriedOutCents: BigInt(-57_600) });
    // The balance moved on to May, which had not ended yet for the page.
    await expect(lists(t, "2024-05-05T00:00:00.000Z")).resolves.toEqual({ page: [], script: [{ ...april, monthKey: MAY }] });
  });

  it("adds up every kind of money of one month in one row", async () => {
    const t = await tenant("unsettled-mixed", null);
    const payment = await sale(t, 50_000, "2024-02-10T00:00:00.000Z");
    setNow("2024-02-20T00:00:00.000Z");
    await refund(t, payment, 5_000);
    await refund(t, payment, 10_000);
    const february = { ...NOTHING, monthKey: FEBRUARY, paymentCount: 1, grossAmountCents: 50_000, refundCount: 2, refundAmountCents: 15_000 };
    await expect(lists(t, "2024-03-05T00:00:00.000Z")).resolves.toEqual({ page: [february], script: [february] });
    // Paid in February but settled in May: it is May's money, and May has not ended for the page.
    const late = await sale(t, 7_000, "2024-02-12T00:00:00.000Z");
    await db.paymentTransaction.update({ where: { id: late.id }, data: { settlementMonthKey: MAY } });
    await expect(lists(t, "2024-03-05T00:00:00.000Z")).resolves.toEqual({
      page: [february], script: [february, { ...NOTHING, monthKey: MAY, paymentCount: 1, grossAmountCents: 7_000 }],
    });
  });
});
