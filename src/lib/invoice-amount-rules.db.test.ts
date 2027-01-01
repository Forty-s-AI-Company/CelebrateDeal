import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A21-01 on real PostgreSQL: what the platform bills a merchant. Plan
// purchases, buyer payments and invoice payments go through the real webhook,
// months through the real job and admin action, invoice checkouts and module
// grants through their real actions; only the clock, session, step-up, CSRF,
// navigation and cache are synthetic. The provider is the local demo provider.
const session = vi.hoisted(() => ({ vendor: null as null | { id: string; betaFeatureGrants: string[]; enabledFeatureModules: string[] } }));
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()), cookies: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => { throw new Error(`redirect:${url}`); },
  notFound: (): never => { throw new Error("not_found"); },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));
vi.mock("@/lib/finance-step-up", () => ({
  requireFinanceAdminStepUp: vi.fn(async () => ({ member: { id: "a2101-finance", role: "finance_admin" }, user: { id: "a2101-finance" }, session: {} })),
}));
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  requireVendorFinance: vi.fn(async () => ({ vendor: session.vendor, member: { id: "a2101-owner", role: "owner" }, user: { id: "a2101-owner" } })),
}));

import { generateSettlementAction, lockSettlementAction, updateSettlementAdjustmentAction } from "@/app/actions";
import { payInvoiceAction } from "@/app/actions/invoice-actions";
import { updateVendorBetaFeatureGrantsAction } from "@/app/actions/vendor-beta-feature-actions";
import { BETA_PLAN, BETA_PLAN_CODE, GROWTH_PLAN_QUOTA } from "@/lib/beta-plan";
import { invoiceNumber } from "@/lib/billing";
import { generateSettlementForVendor, settlementInvoiceBasis, settlementLockBillingError } from "@/lib/billing-cycle";
import { runBillingCycleJob } from "@/lib/billing-cycle-job";
import { getDb } from "@/lib/db";
import { readDuplicateMonthInvoices, readOpenInvoiceDifferences } from "@/lib/invoice-amount-differences";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { readPrepaidPlanMonths } from "@/lib/plan-fee-month";
import { lockSettlement, SettlementMutationConflict } from "@/lib/settlement-lock";

const db = getDb();
const JULY = "2026-07", AUGUST = "2026-08", SEPTEMBER = "2026-09";
const PAGE = "/admin/billing/settlements";
const OLD_FEE = 99_900, NEW_FEE = 298_000;
/** Every 10 events above the included 0 cost this much. */
const PER_TEN_EVENTS = 5_000;

/** Only `Date` is synthetic: timers, and so the database driver, stay real. */
function setNow(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(iso) });
}

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "synthetic-invoice-amount-rules-secret-0123456789");
  vi.stubEnv("PAYMENT_PROVIDER", "demo");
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
  return db.billingPlan.create({ data: { name: `A2101 ${key}`, code: `a2101-${key}`, monthlyPriceCents, overflowEventUnitPriceCents: PER_TEN_EVENTS, isActive: false } });
}

async function tenant(label: string, { grants = ["billing"] }: { grants?: string[] } = {}) {
  const key = randomUUID();
  return db.vendor.create({ data: { name: `A2101 ${label}`, slug: `a2101-${key}`, email: `a2101-${key}@example.test`, betaFeatureGrants: grants } });
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

/** A plan nobody paid for at a checkout, by default since January. */
async function subscribe(t: Tenant, monthlyPriceCents: number, data: { startedAt?: string; endedAt?: string; paymentMode?: string; status?: string } = {}) {
  const { id: planId } = await plan(monthlyPriceCents);
  return db.vendorSubscription.create({ data: {
    vendorId: t.id, planId, paymentMode: data.paymentMode ?? "platform", status: data.status ?? "active",
    startedAt: new Date(data.startedAt ?? "2026-01-01T00:00:00.000Z"), endedAt: data.endedAt ? new Date(data.endedAt) : null,
  } });
}

type Payment = { id: string; orderNumber: string | null };

function notify(t: Tenant, payment: Payment, input: Record<string, unknown>) {
  return processPaymentWebhook(PaymentWebhookPayload.parse({
    provider: "demo", eventId: `a2101-${randomUUID()}`, vendorId: t.id, orderNumber: payment.orderNumber, currency: "TWD", ...input,
  }));
}

function pending(t: Tenant, grossAmountCents: number, purpose: "buyer_order" | "platform_subscription" | "invoice_payment" | "demo", metadata?: object) {
  return db.paymentTransaction.create({ data: {
    vendorId: t.id, purpose, providerName: "demo", orderNumber: `A2101-${randomUUID()}`, paymentMode: "platform",
    grossAmountCents, netAmountCents: grossAmountCents, currency: "TWD", status: "pending", ...(metadata ? { metadata } : {}),
  } });
}

/** The rows a plan checkout writes. The local demo provider stores the purpose `demo`, every other one `platform_subscription`. */
async function planCheckout(t: Tenant, monthlyPriceCents: number, purpose: "platform_subscription" | "demo" = "platform_subscription") {
  const { id: planId } = await plan(monthlyPriceCents);
  const subscription = await db.vendorSubscription.create({ data: { vendorId: t.id, planId, paymentMode: "platform", status: "pending_payment" } });
  const payment = await pending(t, monthlyPriceCents, purpose, {
    billingPurpose: "platform_subscription_checkout", platformSubscriptionId: subscription.id, billingPlanId: planId,
  });
  return { subscription, payment };
}

async function buyPlan(t: Tenant, monthlyPriceCents: number, paidAt: string, purpose?: "platform_subscription" | "demo") {
  const bought = await planCheckout(t, monthlyPriceCents, purpose);
  await notify(t, bought.payment, { eventType: "paid", grossAmountCents: monthlyPriceCents, occurredAt: paidAt });
  await expect(db.vendorSubscription.findUniqueOrThrow({ where: { id: bought.subscription.id } })).resolves.toMatchObject({ status: "active", startedAt: new Date(paidAt) });
  return bought;
}

/** A buyer payment through the real callback; the provider reports 3% and the platform fee 1%. */
async function sale(t: Tenant, grossAmountCents: number, occurredAt: string) {
  const payment = await pending(t, grossAmountCents, "buyer_order");
  await notify(t, payment, { eventType: "paid", grossAmountCents, occurredAt, gatewayFeeCents: grossAmountCents * 0.03, platformFeeCents: grossAmountCents * 0.01 });
}

/** `events` measured in the month: every 10 cost PER_TEN_EVENTS on a plan() plan. */
const use = (t: Tenant, monthKey: string, events: number) =>
  db.usageRecord.create({ data: { vendorId: t.id, monthKey, recordType: "events", quantity: events, unit: "event", totalEvents: events } });

const runJob = (t: Tenant, iso: string) => {
  setNow(iso);
  return runBillingCycleJob(new Date(iso), { vendorIds: [t.id] });
};

const settlement = (t: Tenant, monthKey: string) => db.settlement.findUnique({ where: { vendorId_monthKey: { vendorId: t.id, monthKey } } });
const invoices = (t: Tenant, monthKey?: string) => db.invoice.findMany({ where: { vendorId: t.id, ...(monthKey ? { monthKey } : {}) }, orderBy: { monthKey: "asc" } });
async function invoice(t: Tenant, monthKey: string) {
  const rows = await invoices(t, monthKey);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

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

/** The merchant presses 「建立付款交易」 on the invoice page. */
async function startInvoicePayment(t: Tenant, invoiceId: string) {
  session.vendor = await db.vendor.findUniqueOrThrow({ where: { id: t.id }, select: { id: true, betaFeatureGrants: true, enabledFeatureModules: true } });
  const form = new FormData();
  form.set("invoiceId", invoiceId);
  return redirectOf(() => payInvoiceAction(form));
}

const invoicePayments = (t: Tenant) => db.paymentTransaction.findMany({ where: { vendorId: t.id, metadata: { path: ["billingPurpose"], equals: "invoice_payment" } } });

async function setGrants(t: Tenant, grants: string[], at: string) {
  setNow(at);
  const form = new FormData();
  form.set("vendorId", t.id);
  for (const grant of grants) form.append("grants", grant);
  await expect(redirectOf(() => updateVendorBetaFeatureGrantsAction(form))).resolves.toMatch(/saved=1/u);
  // The database clock stamps the audit entry; give it the synthetic time as well.
  const { id } = await db.auditLog.findFirstOrThrow({ where: { vendorId: t.id, action: "update_vendor_beta_feature_grants" }, orderBy: { createdAt: "desc" } });
  await db.auditLog.update({ where: { id }, data: { createdAt: new Date(at) } });
}

const differences = async (t: Tenant) => (await readOpenInvoiceDifferences(db, { vendorIds: [t.id] })).rows;

async function adjust(t: Tenant, monthKey: string, amount: string) {
  const form = new FormData();
  form.set("id", (await settlement(t, monthKey))!.id);
  form.set("adjustmentAmount", amount);
  form.set("adjustmentReason", "synthetic");
  return redirectOf(() => updateSettlementAdjustmentAction(form));
}

/** A merchant changes its public address at any time (brand settings). */
const changeSlug = (t: Tenant) => db.vendor.update({ where: { id: t.id }, data: { slug: `renamed-${randomUUID()}` } });

describe("M-1: the month whose plan was paid at checkout has no monthly fee", { timeout: 60_000 }, () => {
  it.each(["platform_subscription", "demo"] as const)("bills only the other fees for the purchase month (%s), and the full fee from the next month", async (purpose) => {
    const t = await tenant(`first ${purpose}`);
    const { subscription } = await buyPlan(t, NEW_FEE, "2026-07-10T00:00:00.000Z", purpose);
    await use(t, JULY, 15);

    await expect(runJob(t, "2026-08-05T01:00:00.000Z")).resolves.toMatchObject({ processed: 1, failed: 0 });
    await expect(invoice(t, JULY)).resolves.toMatchObject({ monthlyFeeCents: 0, overflowFeeCents: 2 * PER_TEN_EVENTS, totalCents: 2 * PER_TEN_EVENTS, status: "issued" });
    await expect(settlement(t, JULY)).resolves.toMatchObject({ monthlyFeeCents: BigInt(0), overflowFeeCents: BigInt(2 * PER_TEN_EVENTS) });

    await runJob(t, "2026-09-05T01:00:00.000Z");
    await expect(invoice(t, AUGUST)).resolves.toMatchObject({ monthlyFeeCents: NEW_FEE, totalCents: NEW_FEE });
    await expect(readPrepaidPlanMonths(db, t.id)).resolves.toEqual([{ vendorId: t.id, subscriptionId: subscription.id, monthKey: JULY }]);
  });

  it("bills a sold plan's next month as the monthly fee and overage, and no other platform fee (A22-01)", async () => {
    const t = await tenant("growth");
    // Growth as the seed sells it.
    const { subscription } = await planCheckout(t, 798_000);
    await db.billingPlan.update({ where: { id: subscription.planId }, data: {
      ...GROWTH_PLAN_QUOTA, overflowWatchHourPriceCents: 40_000, overflowEventUnitPriceCents: 40_000, overflowAffiliateUnitPriceCents: 30_000, overflowStorageMinutePriceCents: 150,
    } });
    await db.vendorSubscription.update({ where: { id: subscription.id }, data: { status: "active", startedAt: new Date("2026-06-20T00:00:00.000Z") } });
    // 10,000 minutes (167 hours) over 1,000 hours, and 15 events over 80.
    await db.usageRecord.create({ data: {
      vendorId: t.id, monthKey: JULY, recordType: "stream_minutes", quantity: 70_000, unit: "minute", totalWatchMinutes: 70_000, totalEvents: 95, totalAffiliates: 30, totalStorageMinutes: 3_000,
    } });
    const order = await pending(t, 500_000, "buyer_order");
    await notify(t, order, { eventType: "paid", grossAmountCents: 500_000, occurredAt: "2026-07-15T00:00:00.000Z", gatewayFeeCents: 15_000 });

    await runJob(t, "2026-08-06T00:00:00.000Z");
    const overflowFeeCents = 2 * 40_000 + 2 * 40_000;
    await expect(invoice(t, JULY)).resolves.toMatchObject({
      monthlyFeeCents: 798_000, overflowFeeCents, paymentServiceFeeCents: 0, transactionServiceFeeCents: 0, affiliateManagementFeeCents: 0,
      subtotalCents: 798_000 + overflowFeeCents, totalCents: 798_000 + overflowFeeCents, status: "issued",
    });
    await expect(settlement(t, JULY)).resolves.toMatchObject({
      paymentServiceFeeCents: BigInt(0), transactionServiceFeeCents: BigInt(0), affiliateManagementFeeCents: BigInt(0), finalPayoutAmountCents: BigInt(485_000),
    });
  });

  it("charges the old plan's month, then nothing for the month of an upgrade, then the new plan", async () => {
    const t = await tenant("upgrade");
    await buyPlan(t, OLD_FEE, "2026-06-20T00:00:00.000Z");
    await buyPlan(t, NEW_FEE, "2026-08-20T00:00:00.000Z");
    await runJob(t, "2026-08-21T00:00:00.000Z");
    await runJob(t, "2026-09-06T00:00:00.000Z");
    await runJob(t, "2026-10-06T00:00:00.000Z");
    await expect(invoices(t)).resolves.toEqual([
      expect.objectContaining({ monthKey: JULY, monthlyFeeCents: OLD_FEE }),
      expect.objectContaining({ monthKey: SEPTEMBER, monthlyFeeCents: NEW_FEE }),
    ]);
    await expect(settlement(t, AUGUST)).resolves.toMatchObject({ monthlyFeeCents: BigInt(0) });
  });

  it("still counts the checkout of a plan that was changed before its first month was settled", async () => {
    const t = await tenant("changed early");
    await buyPlan(t, OLD_FEE, "2026-07-10T00:00:00.000Z");
    await use(t, JULY, 5);
    await buyPlan(t, NEW_FEE, "2026-08-03T00:00:00.000Z");
    await runJob(t, "2026-08-05T01:00:00.000Z");
    await expect(invoice(t, JULY)).resolves.toMatchObject({ monthlyFeeCents: 0, totalCents: PER_TEN_EVENTS });
  });

  // Both are 1 August in Taiwan; the month is the UTC month, as for the referral commission.
  it.each([["2026-07-31T23:59:59.999Z", JULY], ["2026-08-01T00:00:00.000Z", AUGUST]])("agrees with the referral's first-payment month at %s", async (paidAt, monthKey) => {
    const t = await tenant(`boundary ${monthKey}`);
    const { subscription, payment } = await planCheckout(t, NEW_FEE);
    const owner = await db.user.create({ data: { name: "A2101 referrer", email: `a2101-referrer-${randomUUID()}@example.test`, passwordHash: "synthetic" } });
    const code = await db.platformReferralCode.create({ data: { ownerUserId: owner.id, code: `A2101${randomUUID().slice(0, 8).toUpperCase()}`, commissionRateBps: 2000 } });
    const click = await db.platformReferralClick.create({ data: { referralCodeId: code.id, visitorId: randomUUID(), landingPath: "/billing/plans", expiresAt: new Date("2027-01-01T00:00:00.000Z") } });
    await db.platformReferralAttribution.create({ data: {
      referralCodeId: code.id, clickId: click.id, subscriptionId: subscription.id, ownerUserId: owner.id, codeSnapshot: code.code, commissionRateBpsSnapshot: 2000,
    } });
    await notify(t, payment, { eventType: "paid", grossAmountCents: NEW_FEE, occurredAt: paidAt });
    await expect(db.platformReferralCommission.findFirstOrThrow({ where: { vendorId: t.id } })).resolves.toMatchObject({ kind: "first_payment", serviceMonthKey: monthKey });

    await runJob(t, "2026-08-06T00:00:00.000Z");
    await runJob(t, "2026-09-06T00:00:00.000Z");
    await expect(settlement(t, monthKey)).resolves.toMatchObject({ monthlyFeeCents: BigInt(0) });
    await expect(invoices(t)).resolves.toEqual(monthKey === JULY ? [expect.objectContaining({ monthKey: AUGUST, monthlyFeeCents: NEW_FEE })] : []);
  });

  it("still charges a plan nobody paid for at a checkout in that month", async () => {
    // Started in July without a checkout; a payment for something else, a failed one and another merchant's never count.
    const t = await tenant("not prepaid");
    const own = await subscribe(t, NEW_FEE, { startedAt: "2026-07-10T00:00:00.000Z" });
    const other = await tenant("not prepaid, other");
    const checkout = (platformSubscriptionId: string) => ({ billingPurpose: "platform_subscription_checkout", platformSubscriptionId });
    await db.paymentTransaction.updateMany({ where: { id: { in: [
      (await pending(t, NEW_FEE, "platform_subscription", checkout("another-subscription"))).id,
      (await pending(t, NEW_FEE, "invoice_payment", { billingPurpose: "invoice_payment", platformSubscriptionId: own.id })).id,
      (await pending(other, NEW_FEE, "platform_subscription", checkout(own.id))).id,
    ] } }, data: { status: "paid", occurredAt: new Date("2026-07-10T00:00:00.000Z") } });
    for (const status of ["pending", "failed", "refunded"]) {
      const { id } = await pending(t, NEW_FEE, "platform_subscription", checkout(own.id));
      await db.paymentTransaction.update({ where: { id }, data: { status, occurredAt: new Date("2026-07-10T00:00:00.000Z") } });
    }
    await runJob(t, "2026-08-06T00:00:00.000Z");
    await expect(invoice(t, JULY)).resolves.toMatchObject({ monthlyFeeCents: NEW_FEE });
    // The read of one merchant and the platform page's read of every merchant agree.
    await expect(readPrepaidPlanMonths(db, t.id)).resolves.toEqual([]);
    const everyone = await readPrepaidPlanMonths(db, "all-vendors");
    expect(everyone.filter((month) => month.subscriptionId === own.id)).toEqual([]);

    // The same payment does count once it is this merchant's own.
    const paid = await pending(t, NEW_FEE, "platform_subscription", checkout(own.id));
    await db.paymentTransaction.update({ where: { id: paid.id }, data: { status: "paid" } });
    const prepaid = { vendorId: t.id, subscriptionId: own.id, monthKey: JULY };
    await expect(readPrepaidPlanMonths(db, t.id)).resolves.toEqual([prepaid]);
    expect((await readPrepaidPlanMonths(db, "all-vendors")).filter((month) => month.subscriptionId === own.id)).toEqual([prepaid]);
  });

  it("ignores a superseded checkout, and a full refund ends the plan instead of making the month free", async () => {
    const t = await tenant("superseded");
    await subscribe(t, OLD_FEE);
    const first = await planCheckout(t, NEW_FEE);
    const second = await planCheckout(t, NEW_FEE);
    await db.vendorSubscription.update({ where: { id: first.subscription.id }, data: { createdAt: new Date("2026-07-01T00:00:00.000Z") } });
    await notify(t, first.payment, { eventType: "paid", grossAmountCents: NEW_FEE, occurredAt: "2026-07-10T00:00:00.000Z" });
    await expect(db.vendorSubscription.findUniqueOrThrow({ where: { id: first.subscription.id } })).resolves.toMatchObject({ status: "payment_superseded" });
    await runJob(t, "2026-08-06T00:00:00.000Z");
    await expect(invoice(t, JULY)).resolves.toMatchObject({ monthlyFeeCents: OLD_FEE });

    await notify(t, second.payment, { eventType: "paid", grossAmountCents: NEW_FEE, occurredAt: "2026-08-10T00:00:00.000Z" });
    setNow("2026-08-20T00:00:00.000Z");
    await notify(t, second.payment, { eventType: "refunded", refundAmountCents: NEW_FEE });
    await runJob(t, "2026-09-06T00:00:00.000Z");
    await expect(invoices(t, AUGUST)).resolves.toEqual([]);
  });

  it("keeps the month prepaid after a partial refund of the plan payment", async () => {
    const t = await tenant("partial refund");
    const { payment } = await buyPlan(t, NEW_FEE, "2026-07-10T00:00:00.000Z");
    await notify(t, payment, { eventType: "partially_refunded", refundAmountCents: 1_000 });
    await use(t, JULY, 1);
    await runJob(t, "2026-08-06T00:00:00.000Z");
    await expect(invoice(t, JULY)).resolves.toMatchObject({ monthlyFeeCents: 0, totalCents: PER_TEN_EVENTS });
  });
});

describe("M-2 / F-6: an issued invoice never changes by itself", { timeout: 60_000 }, () => {
  it("three daily runs update the settlement and the payout, never the invoice; the difference is counted and listed until finance regenerates", async () => {
    const t = await tenant("daily");
    await subscribe(t, OLD_FEE);
    await use(t, JULY, 5);
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    await expect(runJob(t, "2026-08-05T01:00:00.000Z")).resolves.toMatchObject({ processed: 1, openInvoiceDifferences: 0 });
    const issued = await invoice(t, JULY);
    expect(issued).toMatchObject({ totalCents: OLD_FEE + PER_TEN_EVENTS, status: "issued" });
    await expect(differences(t)).resolves.toEqual([]);

    await use(t, JULY, 25);
    await sale(t, 50_000, "2026-07-31T10:00:00.000Z");
    for (const day of ["2026-08-06", "2026-08-07", "2026-08-08"]) {
      await expect(runJob(t, `${day}T01:00:00.000Z`)).resolves.toMatchObject({ processed: 1, openInvoiceDifferences: 1, terminalInvoiceConflicts: 0, failed: 0 });
      await expect(invoice(t, JULY)).resolves.toEqual({ ...issued, updatedAt: expect.any(Date) });
      await expect(settlement(t, JULY)).resolves.toMatchObject({ overflowFeeCents: BigInt(3 * PER_TEN_EVENTS), finalPayoutAmountCents: BigInt(144_000) });
    }
    await expect(differences(t)).resolves.toEqual([expect.objectContaining({
      invoiceId: issued.id, invoiceNumber: issued.invoiceNumber, vendorName: t.name, monthKey: JULY, settlementLocked: false, invoiceTotalCents: issued.totalCents, calculatedTotalCents: OLD_FEE + 3 * PER_TEN_EVENTS,
    })]);

    // The same for an overdue one.
    await runJob(t, "2026-08-20T01:00:00.000Z");
    await expect(invoice(t, JULY)).resolves.toEqual({ ...issued, status: "overdue", updatedAt: expect.any(Date) });
    await expect(differences(t)).resolves.toEqual([expect.objectContaining({ invoiceId: issued.id, settlementLocked: false, canRegenerate: true })]);

    await expect(generate(t, JULY)).resolves.toBe(PAGE);
    await expect(invoice(t, JULY)).resolves.toMatchObject({ id: issued.id, overflowFeeCents: 3 * PER_TEN_EVENTS, totalCents: OLD_FEE + 3 * PER_TEN_EVENTS, dueAt: issued.dueAt });
    await expect(differences(t)).resolves.toEqual([]);
  });

  it("finance changes nothing while a payment of the invoice is pending, and can afterwards", async () => {
    const t = await tenant("pending payment");
    await subscribe(t, OLD_FEE);
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    await runJob(t, "2026-08-05T01:00:00.000Z");
    const issued = await invoice(t, JULY);
    await expect(startInvoicePayment(t, issued.id)).resolves.toMatch(/status=checkout/u);
    const [payment] = await invoicePayments(t);
    expect(payment).toMatchObject({ status: "pending", grossAmountCents: issued.totalCents });
    await use(t, JULY, 25);
    await sale(t, 50_000, "2026-07-31T10:00:00.000Z");

    await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?status=invoice_payment_pending`);
    await expect(invoice(t, JULY)).resolves.toEqual({ ...issued, updatedAt: expect.any(Date) });
    await expect(settlement(t, JULY)).resolves.toMatchObject({ finalPayoutAmountCents: BigInt(144_000) });
    await expect(differences(t)).resolves.toHaveLength(1);

    // The merchant's payment still settles the invoice it was created for.
    await notify(t, payment!, { eventType: "failed" });
    await expect(generate(t, JULY)).resolves.toBe(PAGE);
    const updated = await invoice(t, JULY);
    expect(updated.totalCents).toBe(OLD_FEE + 3 * PER_TEN_EVENTS);
  });

  it("a payment that arrives after three runs settles the invoice, which is then never changed", async () => {
    const t = await tenant("pay across the job");
    await subscribe(t, OLD_FEE);
    await runJob(t, "2026-08-05T01:00:00.000Z");
    const issued = await invoice(t, JULY);
    await startInvoicePayment(t, issued.id);
    const [payment] = await invoicePayments(t);
    await use(t, JULY, 25);
    for (const day of ["2026-08-06", "2026-08-07", "2026-08-08"]) await runJob(t, `${day}T01:00:00.000Z`);
    await notify(t, payment!, { eventType: "paid", grossAmountCents: payment!.grossAmountCents, occurredAt: "2026-08-08T02:00:00.000Z" });
    await expect(invoice(t, JULY)).resolves.toMatchObject({ status: "paid", totalCents: issued.totalCents });
    await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?status=invoice_kept`);
    await expect(invoice(t, JULY)).resolves.toMatchObject({ status: "paid", totalCents: issued.totalCents });
    // A paid one is not in the open list; its difference is in the audit log.
    await expect(differences(t)).resolves.toEqual([]);
  });

  it("a payment that starts after finance's check but before its write keeps the invoice's amount", async () => {
    const t = await tenant("interleaved");
    await subscribe(t, OLD_FEE);
    await generateSettlementForVendor(t.id, JULY, { scheduled: true });
    const issued = await invoice(t, JULY);
    await use(t, JULY, 25);

    // The row lock lets the regeneration read "no pending payment" and then holds its write of the invoice.
    let generated!: Promise<unknown>;
    await db.$transaction(async (holder) => {
      await holder.$queryRaw`SELECT "id" FROM "Invoice" WHERE "id" = ${issued.id} FOR UPDATE`;
      const [{ pid }] = await holder.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS "pid"`;
      generated = generateSettlementForVendor(t.id, JULY).catch((error: unknown) => error);
      await vi.waitFor(async () => {
        const [{ waiting }] = await db.$queryRaw<[{ waiting: number }]>`SELECT COUNT(*)::int AS "waiting" FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`;
        expect(waiting).toBe(1);
      }, { timeout: 10_000, interval: 20 });
      await expect(startInvoicePayment(t, issued.id)).resolves.toMatch(/status=checkout/u);
    }, { timeout: 20_000 });
    await generated;

    const [payment] = await invoicePayments(t);
    expect(payment).toMatchObject({ status: "pending", grossAmountCents: issued.totalCents });
    await expect(invoice(t, JULY)).resolves.toMatchObject({ status: "issued", totalCents: issued.totalCents });
    await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?status=invoice_payment_pending`);
  });

  it("a payment started or received while finance regenerates always has the invoice's amount", async () => {
    let started = 0, regenerated = 0;
    for (let round = 0; round < 6; round += 1) {
      const t = await tenant(`race ${round}`);
      await subscribe(t, OLD_FEE);
      await generateSettlementForVendor(t.id, JULY, { scheduled: true });
      const issued = await invoice(t, JULY);
      await use(t, JULY, 25);
      await Promise.all([startInvoicePayment(t, issued.id), generate(t, JULY)]);
      const current = await invoice(t, JULY);
      const payments = await invoicePayments(t);
      for (const payment of payments) expect(payment.grossAmountCents).toBe(current.totalCents);
      started += payments.length;
      if (current.totalCents !== issued.totalCents) regenerated += 1;

      if (payments.length === 0) continue;
      await use(t, JULY, 95);
      const [received] = await Promise.allSettled([
        notify(t, payments[0]!, { eventType: "paid", grossAmountCents: payments[0]!.grossAmountCents, occurredAt: "2026-08-05T04:00:00.000Z" }),
        generate(t, JULY),
      ]);
      expect(received.status).toBe("fulfilled");
      await expect(invoice(t, JULY)).resolves.toMatchObject({ status: "paid", totalCents: payments[0]!.grossAmountCents });
    }
    // At least one of the two always goes through, whichever wins.
    expect(started + regenerated).toBeGreaterThanOrEqual(6);
  });
});

describe("an invoice that was paid twice (A21-02, A21-03)", { timeout: 60_000 }, () => {
  it.each([["recorded as unused", true], ["from before the marker", false]])("stays paid, with its amounts, when the duplicate is refunded and the month generated again: %s", async (label, marked) => {
    const t = await tenant(`paid twice, ${label}`);
    await subscribe(t, OLD_FEE);
    await runJob(t, "2026-08-05T01:00:00.000Z");
    const issued = await invoice(t, JULY);
    const metadata = { billingPurpose: "invoice_payment", invoiceId: issued.id };
    const [first, duplicate] = [await pending(t, OLD_FEE, "invoice_payment", metadata), await pending(t, OLD_FEE, "invoice_payment", metadata)];
    for (const payment of [first, duplicate]) await notify(t, payment, { eventType: "paid", grossAmountCents: OLD_FEE, occurredAt: "2026-08-05T02:00:00.000Z" });
    if (!marked) await db.paymentTransaction.update({ where: { id: duplicate.id }, data: { metadata } });
    const paid = await invoice(t, JULY);
    expect(paid).toMatchObject({ status: "paid", totalCents: OLD_FEE });

    await notify(t, duplicate, { eventType: "refunded", refundAmountCents: OLD_FEE });
    await expect(db.paymentTransaction.findUniqueOrThrow({ where: { id: duplicate.id } })).resolves.toMatchObject({ status: "refunded" });
    await expect(invoice(t, JULY)).resolves.toEqual({ ...paid, updatedAt: expect.any(Date) });
    await use(t, JULY, 25);
    await runJob(t, "2026-08-06T01:00:00.000Z");
    await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?status=invoice_kept`);
    await expect(invoice(t, JULY)).resolves.toEqual({ ...paid, updatedAt: expect.any(Date) });

    // Refunding the payment that covers it is a refund of the invoice.
    await notify(t, first, { eventType: "refunded", refundAmountCents: OLD_FEE });
    await expect(invoice(t, JULY)).resolves.toMatchObject({ status: "refunded", totalCents: OLD_FEE });
  });

  it("is not settled by a late payment of the amount it had before finance changed it", async () => {
    const t = await tenant("late old amount");
    await subscribe(t, OLD_FEE);
    await runJob(t, "2026-08-05T01:00:00.000Z");
    const issued = await invoice(t, JULY);
    await startInvoicePayment(t, issued.id);
    const [payment] = await invoicePayments(t);
    await notify(t, payment!, { eventType: "failed" });
    await use(t, JULY, 25);
    await expect(generate(t, JULY)).resolves.toBe(PAGE);
    const updated = await invoice(t, JULY);
    expect(updated.totalCents).toBeGreaterThan(issued.totalCents);

    await notify(t, payment!, { eventType: "paid", grossAmountCents: OLD_FEE, occurredAt: "2026-08-05T03:00:00.000Z" });
    await expect(db.paymentTransaction.findUniqueOrThrow({ where: { id: payment!.id } })).resolves.toMatchObject({ status: "paid" });
    await expect(invoice(t, JULY)).resolves.toMatchObject({ status: "issued", totalCents: updated.totalCents, paidAt: null });
    await expect(db.webhookEvent.count({ where: { eventId: `manual:invoice-payment:${payment!.id}` } })).resolves.toBe(1);
    await notify(t, payment!, { eventType: "refunded", refundAmountCents: OLD_FEE });
    await expect(invoice(t, JULY)).resolves.toMatchObject({ status: "issued", totalCents: updated.totalCents });
  });
});

describe("a month that is not over gets a draft settlement and no invoice", { timeout: 60_000 }, () => {
  it("until the month's last moment in UTC", async () => {
    const t = await tenant("unfinished");
    await subscribe(t, OLD_FEE);
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    // The second one is already 1 August in Taiwan.
    for (const at of ["2026-07-15T04:00:00.000Z", "2026-07-31T23:59:59.999Z"]) {
      setNow(at);
      await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?status=generated_month_not_ended`);
      await expect(settlement(t, JULY)).resolves.toMatchObject({ status: "draft", monthlyFeeCents: BigInt(OLD_FEE), finalPayoutAmountCents: BigInt(96_000) });
      await expect(invoices(t)).resolves.toEqual([]);
    }
    await use(t, JULY, 25);
    setNow("2026-08-01T00:00:00.000Z");
    await expect(generate(t, JULY)).resolves.toBe(PAGE);
    await expect(invoice(t, JULY)).resolves.toMatchObject({ status: "issued", totalCents: OLD_FEE + 3 * PER_TEN_EVENTS });
  });

  it("leaves an invoice that was issued too early as it is until then", async () => {
    const t = await tenant("issued early");
    await subscribe(t, OLD_FEE);
    const early = await db.invoice.create({ data: { vendorId: t.id, monthKey: JULY, status: "issued", monthlyFeeCents: 1, subtotalCents: 1, totalCents: 1, invoiceNumber: invoiceNumber(t.slug, JULY, t.id) } });
    setNow("2026-07-31T23:59:59.999Z");
    await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?status=generated_month_not_ended`);
    await expect(invoice(t, JULY)).resolves.toEqual(early);
    setNow("2026-08-01T00:00:00.000Z");
    await expect(generate(t, JULY)).resolves.toBe(PAGE);
    await expect(invoice(t, JULY)).resolves.toMatchObject({ totalCents: OLD_FEE });
  });

  it("says so only when the merchant would be billed at all", async () => {
    setNow("2026-07-15T04:00:00.000Z");
    const closed = await tenant("unfinished, closed", { grants: [] });
    await subscribe(closed, OLD_FEE);
    await expect(generate(closed, JULY)).resolves.toBe(`${PAGE}?status=generated_without_billing`);
  });
});

describe("M-5: a merchant without the billing module gets no invoice", { timeout: 60_000 }, () => {
  it("is settled only, by the job and by hand, and earlier months are not billed after the module opens", async () => {
    const t = await tenant("closed", { grants: [] });
    await subscribe(t, OLD_FEE);
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    await expect(runJob(t, "2026-08-05T01:00:00.000Z")).resolves.toMatchObject({ processed: 1, settledWithoutInvoice: 1, settledWithoutPlan: 0 });
    await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?status=generated_without_billing`);
    await expect(generateSettlementForVendor(t.id, JULY)).resolves.toMatchObject({ invoice: null });
    // Nothing is billed, so the settlement shows no plan fee; the payout is unchanged.
    await expect(settlement(t, JULY)).resolves.toMatchObject({ monthlyFeeCents: BigInt(0), finalPayoutAmountCents: BigInt(96_000) });

    // Opened on 10 August: August is billed, July never.
    await setGrants(t, ["billing"], "2026-08-10T00:00:00.000Z");
    await runJob(t, "2026-08-11T00:00:00.000Z");
    await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?status=generated_without_billing`);
    await expect(invoices(t)).resolves.toEqual([]);
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
    await runJob(t, "2026-09-05T01:00:00.000Z");
    await expect(invoices(t)).resolves.toEqual([expect.objectContaining({ monthKey: AUGUST, monthlyFeeCents: OLD_FEE })]);
  });

  it("bills the months the module was open for although it was closed and opened again since", async () => {
    const t = await tenant("closed and reopened");
    await subscribe(t, OLD_FEE);
    await setGrants(t, [], "2026-08-02T00:00:00.000Z");
    await setGrants(t, ["billing"], "2026-08-03T00:00:00.000Z");
    await runJob(t, "2026-08-05T01:00:00.000Z");
    await expect(invoice(t, JULY)).resolves.toMatchObject({ monthlyFeeCents: OLD_FEE });
  });

  it("does not bill last month when the module opens before the issue day, whatever changes later", async () => {
    const t = await tenant("opened on the 3rd", { grants: [] });
    await subscribe(t, OLD_FEE);
    await setGrants(t, ["billing"], "2026-08-03T00:00:00.000Z");
    await setGrants(t, ["billing", "danmaku"], "2026-08-04T00:00:00.000Z");
    await runJob(t, "2026-08-05T01:00:00.000Z");
    await expect(invoices(t)).resolves.toEqual([]);
  });

  it("does not bill a month when the module opens at the first moment after it, and does when it opens at the last one", async () => {
    for (const [at, count] of [["2026-08-01T00:00:00.000Z", 0], ["2026-07-31T23:59:59.999Z", 1]] as const) {
      const t = await tenant(`opened ${at}`, { grants: [] });
      await subscribe(t, OLD_FEE);
      await setGrants(t, ["billing"], at);
      await runJob(t, "2026-08-05T01:00:00.000Z");
      await expect(invoices(t)).resolves.toHaveLength(count);
    }
  });

  it("keeps reporting the difference of a paid invoice after the module closes", async () => {
    const t = await tenant("paid, then closed");
    await subscribe(t, OLD_FEE);
    await runJob(t, "2026-08-05T01:00:00.000Z");
    await db.invoice.updateMany({ where: { vendorId: t.id }, data: { status: "paid", paidAt: new Date("2026-08-05T01:30:00.000Z") } });
    await setGrants(t, [], "2026-08-05T02:00:00.000Z");
    await use(t, JULY, 25);
    await expect(runJob(t, "2026-08-06T01:00:00.000Z")).resolves.toMatchObject({ terminalInvoiceConflicts: 1, settledWithoutInvoice: 0 });
    await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?status=invoice_kept`);
  });

  it("leaves an invoice that already exists alone after the module closes", async () => {
    const t = await tenant("closed later");
    await subscribe(t, OLD_FEE);
    await runJob(t, "2026-08-05T01:00:00.000Z");
    const before = await invoice(t, JULY);
    await setGrants(t, [], "2026-08-05T02:00:00.000Z");
    await use(t, JULY, 25);
    await expect(runJob(t, "2026-08-06T01:00:00.000Z")).resolves.toMatchObject({ settledWithoutInvoice: 1, openInvoiceDifferences: 0 });
    await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?status=generated_without_billing`);
    await expect(invoice(t, JULY)).resolves.toEqual(before);
    await expect(settlement(t, JULY)).resolves.toMatchObject({ monthlyFeeCents: BigInt(OLD_FEE), overflowFeeCents: BigInt(0) });
  });
});

describe("M-6 (b): a transaction fee is collected once", { timeout: 60_000 }, () => {
  it("is not on the invoice when the payout deducted it", async () => {
    const t = await tenant("platform fee");
    await subscribe(t, OLD_FEE);
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    await runJob(t, "2026-08-05T01:00:00.000Z");
    await expect(settlement(t, JULY)).resolves.toMatchObject({ transactionServiceFeeCents: BigInt(1_000), finalPayoutAmountCents: BigInt(96_000) });
    await expect(invoice(t, JULY)).resolves.toMatchObject({ transactionServiceFeeCents: 0, totalCents: OLD_FEE });
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
  });

  it("is on the invoice of a merchant that collects by itself, and nothing is paid out", async () => {
    const t = await tenant("byo fee");
    await subscribe(t, OLD_FEE, { paymentMode: "byo" });
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    await runJob(t, "2026-08-05T01:00:00.000Z");
    await expect(settlement(t, JULY)).resolves.toMatchObject({ transactionServiceFeeCents: BigInt(1_000), finalPayoutAmountCents: BigInt(0) });
    await expect(invoice(t, JULY)).resolves.toMatchObject({ transactionServiceFeeCents: 1_000, totalCents: OLD_FEE + 1_000 });
    await expect(differences(t)).resolves.toEqual([]);
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
  });

  it("lists an open invoice from before the rule that still has the deducted fee, and finance can correct it", async () => {
    const t = await tenant("legacy fee");
    await subscribe(t, OLD_FEE);
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    await runJob(t, "2026-08-05T01:00:00.000Z");
    await db.invoice.updateMany({ where: { vendorId: t.id }, data: { transactionServiceFeeCents: 1_000, subtotalCents: OLD_FEE + 1_000, totalCents: OLD_FEE + 1_000 } });
    await expect(differences(t)).resolves.toEqual([expect.objectContaining({ invoiceTotalCents: OLD_FEE + 1_000, calculatedTotalCents: OLD_FEE })]);
    await generate(t, JULY);
    await expect(invoice(t, JULY)).resolves.toMatchObject({ transactionServiceFeeCents: 0, totalCents: OLD_FEE });
  });

  it("lists a difference that can no longer be corrected as such: module closed, month not over, settlement locked", async () => {
    const t = await tenant("not correctable");
    await subscribe(t, OLD_FEE);
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    await runJob(t, "2026-08-05T01:00:00.000Z");
    await db.invoice.updateMany({ where: { vendorId: t.id }, data: { transactionServiceFeeCents: 1_000, subtotalCents: OLD_FEE + 1_000, totalCents: OLD_FEE + 1_000 } });
    const flags = async (at: string) => (await readOpenInvoiceDifferences(db, { vendorIds: [t.id], now: new Date(at) })).rows.map((row) => [row.settlementLocked, row.canRegenerate]);
    await expect(flags("2026-07-31T23:59:59.999Z")).resolves.toEqual([[false, false]]);
    await expect(flags("2026-08-01T00:00:00.000Z")).resolves.toEqual([[false, true]]);
    await setGrants(t, [], "2026-08-05T02:00:00.000Z");
    await expect(flags("2026-08-05T03:00:00.000Z")).resolves.toEqual([[false, false]]);
    await setGrants(t, ["billing"], "2026-08-05T04:00:00.000Z");
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
    await expect(flags("2026-08-05T05:00:00.000Z")).resolves.toEqual([[true, false]]);
  });

  it("lists at most 50 differences and says when there are more", async () => {
    const t = await tenant("many");
    await subscribe(t, OLD_FEE, { startedAt: "2015-01-01T00:00:00.000Z" });
    const months = Array.from({ length: 51 }, (_, index) => `${2016 + Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`);
    await db.settlement.createMany({ data: months.map((monthKey) => ({ vendorId: t.id, monthKey, monthlyFeeCents: 2 })) });
    await db.invoice.createMany({ data: months.map((monthKey) => ({ vendorId: t.id, monthKey, status: "issued", totalCents: 1, monthlyFeeCents: 1, invoiceNumber: `A2101-${randomUUID()}` })) });
    const all = await readOpenInvoiceDifferences(db, { vendorIds: [t.id] });
    expect(all.rows.map((row) => row.monthKey)).toEqual(months.slice(0, 50));
    expect(all.truncated).toBe(true);
    await db.invoice.updateMany({ where: { vendorId: t.id, monthKey: months[50]! }, data: { status: "void" } });
    await expect(readOpenInvoiceDifferences(db, { vendorIds: [t.id] })).resolves.toMatchObject({ truncated: false });
  });
});

describe("m-1: nothing to charge, no invoice", { timeout: 60_000 }, () => {
  it("settles a free month without an invoice, by the job and by hand", async () => {
    const t = await tenant("free");
    await subscribe(t, 0);
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    await expect(runJob(t, "2026-08-05T01:00:00.000Z")).resolves.toMatchObject({ processed: 1, settledWithoutInvoice: 1 });
    await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?status=generated_without_amount`);
    await expect(invoices(t)).resolves.toEqual([]);
    await expect(settlement(t, JULY)).resolves.toMatchObject({ finalPayoutAmountCents: BigInt(96_000) });
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
  });

  it("voids an unpaid invoice when finance regenerates it to 0, not when the job does, and not while it is being paid", async () => {
    const t = await tenant("to zero");
    const { planId } = await subscribe(t, OLD_FEE);
    await runJob(t, "2026-08-05T01:00:00.000Z");
    const issued = await invoice(t, JULY);
    await db.billingPlan.update({ where: { id: planId }, data: { monthlyPriceCents: 0 } });

    await expect(runJob(t, "2026-08-06T01:00:00.000Z")).resolves.toMatchObject({ openInvoiceDifferences: 1 });
    await expect(invoice(t, JULY)).resolves.toMatchObject({ status: "issued", totalCents: OLD_FEE });
    await startInvoicePayment(t, issued.id);
    await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?status=invoice_payment_pending`);
    const [payment] = await invoicePayments(t);
    await notify(t, payment!, { eventType: "failed" });

    await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?status=invoice_voided`);
    // The voided invoice keeps the amounts it was issued with.
    const voided = await invoice(t, JULY);
    expect(voided).toMatchObject({ id: issued.id, status: "void", totalCents: OLD_FEE, paidAt: null });
    await expect(startInvoicePayment(t, issued.id)).resolves.toMatch(/error=not_payable/u);
    await expect(differences(t)).resolves.toEqual([]);

    await expect(runJob(t, "2026-08-19T01:00:00.000Z")).resolves.toMatchObject({ voidInvoiceDifferences: 0 });

    // A void invoice stays void, even when the month adds up to something again (here the very amount it had); the job says so.
    await db.billingPlan.update({ where: { id: planId }, data: { monthlyPriceCents: OLD_FEE } });
    await expect(runJob(t, "2026-08-20T01:00:00.000Z")).resolves.toMatchObject({ processed: 1, voidInvoiceDifferences: 1, openInvoiceDifferences: 0, terminalInvoiceConflicts: 0 });
    await expect(db.auditLog.findMany({ where: { vendorId: t.id, action: "settlement_void_invoice_kept" } })).resolves.toEqual([expect.objectContaining({
      targetType: "Settlement", after: expect.objectContaining({ monthKey: JULY, invoiceId: issued.id, invoiceStatus: "void", difference: expect.objectContaining({ totalCents: { invoice: 0, calculated: OLD_FEE } }) }),
    })]);
    await db.billingPlan.update({ where: { id: planId }, data: { monthlyPriceCents: NEW_FEE } });
    await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?status=invoice_void_kept`);
    await expect(invoice(t, JULY)).resolves.toEqual(voided);
    await expect(settlement(t, JULY)).resolves.toMatchObject({ monthlyFeeCents: BigInt(0) });
    // Void is final, so nothing is missing and the month can be locked.
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
  });

  it("never marks an old 0 invoice overdue, and finance can void it", async () => {
    const t = await tenant("old zero");
    await subscribe(t, 0);
    await runJob(t, "2026-08-05T01:00:00.000Z");
    const base = { vendorId: t.id, monthKey: JULY, status: "issued", createdAt: new Date("2026-08-05T01:00:00.000Z"), dueAt: new Date("2026-08-12T15:59:59.999Z") };
    const zero = await db.invoice.create({ data: { ...base, invoiceNumber: invoiceNumber(t.slug, JULY, t.id) } });
    const billed = await db.invoice.create({ data: { ...base, monthKey: "2026-06", invoiceNumber: `A2101-${randomUUID()}`, totalCents: 1 } });
    await expect(runJob(t, "2026-08-20T01:00:00.000Z")).resolves.toMatchObject({ overdueMarked: 1, openInvoiceDifferences: 0 });
    await expect(db.invoice.findUniqueOrThrow({ where: { id: zero.id } })).resolves.toMatchObject({ status: "issued" });
    await expect(db.invoice.findUniqueOrThrow({ where: { id: billed.id } })).resolves.toMatchObject({ status: "overdue" });
    await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?status=invoice_voided`);
  });
});

describe("the closed-beta plan", { timeout: 60_000 }, () => {
  // The plan row is shared by its fixed code and other files start without it.
  const removeBetaPlan = async () => {
    await db.vendorSubscription.deleteMany({ where: { plan: { code: BETA_PLAN_CODE }, vendor: { slug: { startsWith: "a2101-" } } } });
    await db.billingPlan.deleteMany({ where: { code: BETA_PLAN_CODE, subscriptions: { none: {} } } });
  };
  afterEach(removeBetaPlan);

  async function betaTenant(label: string, startedAt: string, endedAt?: string) {
    const t = await tenant(label);
    const { id: planId } = await db.billingPlan.upsert({ where: { code: BETA_PLAN_CODE }, create: BETA_PLAN, update: {} });
    await db.vendorSubscription.create({ data: { vendorId: t.id, planId, paymentMode: "platform", status: endedAt ? "ended" : "active", startedAt: new Date(startedAt), endedAt: endedAt ? new Date(endedAt) : null } });
    return t;
  }

  it("bills nothing, whatever the usage", async () => {
    const t = await betaTenant("beta", "2026-01-01T00:00:00.000Z");
    await use(t, JULY, 5_000);
    await expect(runJob(t, "2026-08-05T01:00:00.000Z")).resolves.toMatchObject({ processed: 1, settledWithoutInvoice: 1 });
    await expect(invoices(t)).resolves.toEqual([]);
  });

  it("charges no overage in the month a paid plan replaced it, and does from the next month", async () => {
    const t = await betaTenant("beta then paid", "2026-01-01T00:00:00.000Z");
    await use(t, JULY, 5_000);
    await use(t, AUGUST, 5_000);
    await buyPlan(t, NEW_FEE, "2026-07-10T00:00:00.000Z");
    await runJob(t, "2026-08-05T01:00:00.000Z");
    await expect(invoices(t)).resolves.toEqual([]);
    await expect(settlement(t, JULY)).resolves.toMatchObject({ overflowFeeCents: BigInt(0) });
    await runJob(t, "2026-09-05T01:00:00.000Z");
    await expect(invoice(t, AUGUST)).resolves.toMatchObject({ monthlyFeeCents: NEW_FEE, overflowFeeCents: 500 * PER_TEN_EVENTS });
  });

  it("is another merchant's beta plan for nobody else", async () => {
    await betaTenant("beta, other merchant", "2026-01-01T00:00:00.000Z");
    const t = await tenant("paid, next to a beta merchant");
    await subscribe(t, OLD_FEE);
    await use(t, JULY, 15);
    await runJob(t, "2026-08-05T01:00:00.000Z");
    await expect(invoice(t, JULY)).resolves.toMatchObject({ overflowFeeCents: 2 * PER_TEN_EVENTS });
  });

  it("that starts with the next month leaves this month's overage billed", async () => {
    const t = await betaTenant("beta from August", "2026-08-01T00:00:00.000Z");
    await subscribe(t, OLD_FEE, { endedAt: "2026-08-01T00:00:00.000Z", status: "ended" });
    await use(t, JULY, 15);
    await runJob(t, "2026-08-05T01:00:00.000Z");
    await expect(invoice(t, JULY)).resolves.toMatchObject({ monthlyFeeCents: OLD_FEE, overflowFeeCents: 2 * PER_TEN_EVENTS });
  });

  it("covers its month although the plan payment that replaced it was made before it started", async () => {
    // Paid on 31 July, the notification was lost; the platform gave the beta plan on 2 August; the payment is booked on 3 August.
    const t = await betaTenant("beta, late plan payment", "2026-08-02T00:00:00.000Z");
    const { subscription, payment } = await planCheckout(t, NEW_FEE);
    await db.vendorSubscription.update({ where: { id: subscription.id }, data: { createdAt: new Date("2026-07-31T00:00:00.000Z") } });
    setNow("2026-08-03T00:00:00.000Z");
    await notify(t, payment, { eventType: "paid", grossAmountCents: NEW_FEE, occurredAt: "2026-07-31T01:00:00.000Z" });
    const plans = await db.vendorSubscription.findMany({ where: { vendorId: t.id }, orderBy: { startedAt: "asc" } });
    expect(plans).toEqual([
      expect.objectContaining({ id: subscription.id, status: "active", startedAt: new Date("2026-07-31T01:00:00.000Z"), endedAt: null }),
      expect.objectContaining({ status: "ended", startedAt: new Date("2026-08-02T00:00:00.000Z"), endedAt: new Date("2026-08-02T00:00:00.000Z") }),
    ]);
    await use(t, AUGUST, 5_000);
    await runJob(t, "2026-09-05T01:00:00.000Z");
    await expect(invoice(t, AUGUST)).resolves.toMatchObject({ monthlyFeeCents: NEW_FEE, overflowFeeCents: 0 });
  });

  it.each([
    ["ended with the previous month", "2026-07-01T00:00:00.000Z", 500 * PER_TEN_EVENTS],
    ["still ran for the month's first moment", "2026-07-01T00:00:00.001Z", 0],
  ])("%s", async (label, endedAt, overflowFeeCents) => {
    const t = await betaTenant(label, "2026-01-01T00:00:00.000Z", endedAt);
    await subscribe(t, OLD_FEE, { startedAt: endedAt });
    await use(t, JULY, 5_000);
    await runJob(t, "2026-08-05T01:00:00.000Z");
    await expect(invoice(t, JULY)).resolves.toMatchObject({ monthlyFeeCents: OLD_FEE, overflowFeeCents });
  });
});

describe("a plan refunded in full after its invoice was issued", { timeout: 60_000 }, () => {
  it("leaves the invoice payable as it is (A20-11), and does not list it as a difference", async () => {
    const t = await tenant("refunded later");
    const { payment } = await buyPlan(t, NEW_FEE, "2026-06-10T00:00:00.000Z");
    await runJob(t, "2026-08-05T01:00:00.000Z");
    const issued = await invoice(t, JULY);
    expect(issued).toMatchObject({ monthlyFeeCents: NEW_FEE, status: "issued" });
    await notify(t, payment, { eventType: "refunded", refundAmountCents: NEW_FEE });

    await expect(runJob(t, "2026-08-06T01:00:00.000Z")).resolves.toMatchObject({ processed: 1, settledWithoutPlan: 1, openInvoiceDifferences: 0, settledWithoutInvoice: 0 });
    await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?status=generated_without_plan`);
    await expect(settlement(t, JULY)).resolves.toMatchObject({ monthlyFeeCents: BigInt(0) });
    await expect(invoice(t, JULY)).resolves.toEqual(issued);
    await expect(differences(t)).resolves.toEqual([]);
  });
});

describe("a month is locked only with everything billed", { timeout: 60_000 }, () => {
  const refused = async (t: Tenant, monthKey: string, code: string) => `${PAGE}?error=${code}&settlement=${(await settlement(t, monthKey))!.id}`;

  it("refuses the draft of an unfinished month; the job then issues the invoice and the month can be locked", async () => {
    const [t, other] = [await tenant("mid-month draft"), await tenant("mid-month draft, other")];
    for (const merchant of [t, other]) {
      await subscribe(merchant, OLD_FEE);
      await sale(merchant, 100_000, "2026-07-10T00:00:00.000Z");
    }
    setNow("2026-07-20T00:00:00.000Z");
    await generate(t, JULY);
    setNow("2026-08-01T00:00:00.000Z");
    await generate(other, JULY);
    // `updatedAt` is stamped by the database engine's own clock; without the synthetic time the missing invoice still refuses it.
    await expect(lock(t, JULY)).resolves.toBe(await refused(t, JULY, "invoice_missing"));
    const lastWritten = (at: string) => db.settlement.updateMany({ where: { vendorId: t.id }, data: { updatedAt: new Date(at) } });
    await lastWritten("2026-07-31T23:59:59.999Z");
    await expect(lock(t, JULY)).resolves.toBe(await refused(t, JULY, "draft_before_month_end"));
    await lastWritten("2026-08-01T00:00:00.000Z");
    await expect(lock(t, JULY)).resolves.toBe(await refused(t, JULY, "invoice_missing"));
    await lastWritten("2026-07-31T23:59:59.999Z");
    await expect(settlement(t, JULY)).resolves.toMatchObject({ status: "draft", lockedAt: null });
    // Another merchant's month is not held up.
    await expect(lock(other, JULY)).resolves.toBe(PAGE);

    // Nobody does anything: the daily job generates it again and issues the invoice.
    await expect(runJob(t, "2026-08-05T01:00:00.000Z")).resolves.toMatchObject({ processed: 1, locked: 0 });
    await expect(invoice(t, JULY)).resolves.toMatchObject({ status: "issued", totalCents: OLD_FEE });
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
  });

  it("refuses a draft without fees that became billable since, although it was adjusted after the month ended", async () => {
    const t = await tenant("adjusted draft");
    await buyPlan(t, NEW_FEE, "2026-07-10T00:00:00.000Z");
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    setNow("2026-07-20T00:00:00.000Z");
    await generate(t, JULY);
    await expect(settlement(t, JULY)).resolves.toMatchObject({ monthlyFeeCents: BigInt(0), overflowFeeCents: BigInt(0) });
    await use(t, JULY, 25);
    setNow("2026-08-01T00:00:00.000Z");
    await expect(adjust(t, JULY, "10")).resolves.toBe(PAGE);
    await expect(lock(t, JULY)).resolves.toBe(await refused(t, JULY, "invoice_missing"));
    await generate(t, JULY);
    await expect(invoice(t, JULY)).resolves.toMatchObject({ totalCents: 3 * PER_TEN_EVENTS });
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
  });

  it("does not lock on an answer that a plan payment made wrong after the check (A21-01 NIT-B)", async () => {
    const t = await tenant("plan after check");
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    await generate(t, JULY);
    const draft = (await settlement(t, JULY))!;
    const actor = { id: "a2101-finance", role: "finance_admin" };
    const invoiceBasis = await settlementInvoiceBasis(db, draft);
    expect(invoiceBasis).toBe("no_plan");
    await expect(settlementLockBillingError(draft)).resolves.toBeNull();

    // The provider reports a plan payment of July before the lock is written.
    await subscribe(t, OLD_FEE);
    await expect(lockSettlement(db, { settlement: draft, invoiceBasis, actor })).rejects.toBeInstanceOf(SettlementMutationConflict);
    await expect(settlement(t, JULY)).resolves.toEqual(draft);

    // Asking again gives the reason, and the month can be locked once it is billed.
    await expect(lock(t, JULY)).resolves.toBe(await refused(t, JULY, "invoice_missing"));
    await generate(t, JULY);
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
    await expect(invoice(t, JULY)).resolves.toMatchObject({ totalCents: OLD_FEE });
  });

  it("refuses a month settled while the billing module was closed for a few days, once it is open again", async () => {
    const t = await tenant("closed for a while");
    await subscribe(t, OLD_FEE);
    await setGrants(t, [], "2026-08-03T00:00:00.000Z");
    await runJob(t, "2026-08-05T01:00:00.000Z");
    await expect(settlement(t, JULY)).resolves.toMatchObject({ monthlyFeeCents: BigInt(0) });
    await setGrants(t, ["billing"], "2026-08-10T00:00:00.000Z");
    await expect(lock(t, JULY)).resolves.toBe(await refused(t, JULY, "invoice_missing"));
    await generate(t, JULY);
    await expect(invoice(t, JULY)).resolves.toMatchObject({ totalCents: OLD_FEE });
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
  });

  it("refuses when the month cannot be calculated, and locks a month without a plan", async () => {
    const t = await tenant("not calculable");
    await subscribe(t, OLD_FEE);
    await db.settlement.create({ data: { vendorId: t.id, monthKey: JULY } });
    const mismatch = (merchant: Tenant) => db.streamUsageReconciliation.create({ data: {
      vendorId: merchant.id, monthKey: JULY, provider: "CLOUDFLARE_STREAM", sourceDigest: createHash("sha256").update(merchant.id).digest("hex"), status: "MISMATCH",
      providerWatchMinutes: 100, internalWatchSeconds: 0, internalWatchMinutes: 0, differenceMinutes: 100,
      capturedAt: new Date("2026-08-01T00:00:00.000Z"), createdByActorId: "a2101-finance", createdByActorLabel: "platform_admin",
    } });
    await mismatch(t);
    // Locking (A21-16) and generating it again (A21-01 MINOR-B) both name what has to be done first.
    await expect(lock(t, JULY)).resolves.toBe(`${PAGE}?error=stream_reconciliation_required&vendor=${t.id}&month=${JULY}`);
    await expect(generate(t, JULY)).resolves.toBe(`${PAGE}?error=stream_reconciliation_required&vendor=${t.id}&month=${JULY}`);

    const none = await tenant("no plan");
    await sale(none, 100_000, "2026-07-10T00:00:00.000Z");
    await generate(none, JULY);
    // It is never billed, so whether it can be calculated does not matter.
    await mismatch(none);
    await expect(lock(none, JULY)).resolves.toBe(PAGE);
  });
});

describe("one invoice per merchant and month, whatever the merchant's address is", { timeout: 60_000 }, () => {
  it.each(["issued", "overdue", "paid", "void"])("finds the %s invoice again after the address changed", async (status) => {
    const t = await tenant(`renamed ${status}`);
    await subscribe(t, OLD_FEE);
    await runJob(t, "2026-08-05T01:00:00.000Z");
    const { id, invoiceNumber: number } = await invoice(t, JULY);
    await db.invoice.update({ where: { id }, data: { status, paidAt: status === "paid" ? new Date() : null } });
    await changeSlug(t);
    await use(t, JULY, 25);
    await runJob(t, "2026-08-06T01:00:00.000Z");
    await generate(t, JULY);
    // The number stays as it was issued.
    await expect(invoice(t, JULY)).resolves.toMatchObject({ id, invoiceNumber: number });
    await expect(lock(t, JULY)).resolves.toBe(PAGE);
  });

  it.each([["the first time", false], ["again", true]])("when the address changes between two generations that overlap, %s", async (label, generatedBefore) => {
    const t = await tenant(`overlap ${label}`);
    await subscribe(t, OLD_FEE);
    if (generatedBefore) {
      await generateSettlementForVendor(t.id, JULY, { now: new Date("2026-07-20T00:00:00.000Z") });
      await expect(invoices(t)).resolves.toEqual([]);
    }
    let runs!: Promise<PromiseSettledResult<unknown>[]>;
    // The holder keeps both at their write of the settlement, after each has read that there is no invoice.
    await db.$transaction(async (holder) => {
      await holder.$executeRaw`LOCK TABLE "Settlement" IN SHARE MODE`;
      const waiting = (count: number) => vi.waitFor(async () => {
        const [row] = await db.$queryRaw<[{ waiting: number }]>`SELECT COUNT(*)::int AS "waiting" FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        expect(row.waiting).toBe(count);
      }, { timeout: 10_000, interval: 20 });
      const first = generateSettlementForVendor(t.id, JULY);
      runs = Promise.allSettled([first]);
      await waiting(1);
      await changeSlug(t);
      runs = Promise.allSettled([first, generateSettlementForVendor(t.id, JULY)]);
      await waiting(2);
    }, { timeout: 30_000 });
    const results = await runs;
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "conflict" } });
    await expect(invoice(t, JULY)).resolves.toMatchObject({ status: "issued", totalCents: OLD_FEE });
  });

  it("uses the paid one, then the open one, when an earlier version already issued two", async () => {
    const t = await tenant("two already");
    await subscribe(t, OLD_FEE);
    const row = (status: string) => ({ vendorId: t.id, monthKey: JULY, status, monthlyFeeCents: OLD_FEE, subtotalCents: OLD_FEE, totalCents: OLD_FEE, invoiceNumber: `A2101-${randomUUID()}` });
    await db.invoice.create({ data: row("void") });
    const open = await db.invoice.create({ data: row("issued") });
    await expect(generateSettlementForVendor(t.id, JULY)).resolves.toMatchObject({ invoice: { id: open.id } });
    const paid = await db.invoice.create({ data: row("paid") });
    await expect(generateSettlementForVendor(t.id, JULY)).resolves.toMatchObject({ invoice: { id: paid.id }, invoiceOutcome: "kept_paid" });
    await expect(invoices(t, JULY)).resolves.toHaveLength(3);
  });

  it("lists every month that still has more than one invoice that is not void (A21-11)", async () => {
    const [t, other] = [await tenant("billed twice"), await tenant("billed once")];
    const row = (vendorId: string, monthKey: string, status: string, invoiceType = "monthly") => ({
      vendorId, monthKey, status, invoiceType, monthlyFeeCents: OLD_FEE, subtotalCents: OLD_FEE, totalCents: OLD_FEE, invoiceNumber: `A2101-${status}-${randomUUID()}`,
    });
    const invoiceRows: Awaited<ReturnType<typeof db.invoice.create>>[] = [];
    for (const data of [
      row(t.id, JULY, "paid"), row(t.id, JULY, "issued"), row(t.id, JULY, "void"),
      row(t.id, AUGUST, "refunded"), row(t.id, AUGUST, "overdue"),
      row(t.id, SEPTEMBER, "issued"), row(t.id, SEPTEMBER, "void"), row(t.id, SEPTEMBER, "issued", "one_time"),
      row(other.id, JULY, "issued"), row(other.id, AUGUST, "issued"),
    ]) invoiceRows.push(await db.invoice.create({ data }));
    const listed = (index: number) => ({ id: invoiceRows[index]!.id, invoiceNumber: invoiceRows[index]!.invoiceNumber, status: invoiceRows[index]!.status, totalCents: OLD_FEE });

    await expect(readDuplicateMonthInvoices(db, { vendorIds: [t.id, other.id] })).resolves.toEqual({
      rows: [
        { vendorId: t.id, vendorName: t.name, monthKey: AUGUST, invoices: [listed(3), listed(4)] },
        { vendorId: t.id, vendorName: t.name, monthKey: JULY, invoices: [listed(0), listed(1)] },
      ],
      truncated: false,
    });
  });
});
