import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const providerMocks = vi.hoisted(() => ({ refundPayment: vi.fn() }));

vi.mock("@/lib/payment-providers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payment-providers")>()),
  getPaymentProvider: () => ({ id: "payuni", refundPayment: providerMocks.refundPayment }),
}));

// The manual refund action of a provider without a refund API; only its session boundary is synthetic.
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()), cookies: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (url: string): never => { throw new Error(`redirect:${url}`); }, notFound: (): never => { throw new Error("not_found"); } }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));
vi.mock("@/lib/finance-step-up", () => ({ requireFinanceAdminStepUp: vi.fn(async () => ({ member: { id: "synthetic-finance", role: "platform_admin" } })) }));

import { refundPaymentTransactionAction } from "@/app/actions";
import { BETA_PLAN_CODE } from "@/lib/beta-plan";
import { applyBetaPlan } from "@/lib/beta-plan-admin";
import { getDb } from "@/lib/db";
import { RefundProviderError } from "@/lib/payment-providers/types";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { closeManualReconciliationEvent } from "@/lib/payment-webhook-manual-reconciliation-close";
import { executePayUniRefund } from "@/lib/payuni-refund-execution";
import { reconcilePayUniRefund } from "@/lib/payuni-refund-reconciliation";
import { getOrCreateSelfServePlatformReferralCode } from "@/lib/platform-referral-self-serve";
import { isRetryableTransactionConflict } from "@/lib/serializable-retry";

// A21-03: a refund started or reconciled by platform finance corrects the
// same downstream books as a refund notification: the platform referral
// commission (first payment and renewal) and the merchant invoice status.
// Payments are booked by the real payment webhook and refunds by the real
// platform paths against PostgreSQL; only the PayUni HTTP call is a double.

const db = getDb();
const PLAN_PRICE_CENTS = 100_000; // NT$1,000 a month
const COMMISSION_CENTS = 20_000; // 20%
const actor = { id: "synthetic-finance", label: "platform_admin" };

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "platform-refund-side-effects-secret-longer-than-32-bytes");
  providerMocks.refundPayment.mockReset().mockImplementation(async () => ({ providerEventId: `CLOSE-${randomUUID()}` }));
});

afterAll(async () => {
  // Append-only commission ledger rows stay in this disposable database.
  vi.unstubAllEnvs();
  await db.$disconnect();
});

async function createUser(label: string) {
  const suffix = randomUUID();
  return db.user.create({ data: { name: `Refund ${label} ${suffix}`, email: `refund-${label}-${suffix}@example.test`, passwordHash: "synthetic" } });
}

async function createReferrer() {
  const user = await createUser("referrer");
  const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: user.id });
  return { user, code };
}

async function pay(vendorId: string, orderNumber: string, grossAmountCents: number, occurredAt: string) {
  await processPaymentWebhook(PaymentWebhookPayload.parse({
    provider: "payuni", eventId: `paid-${randomUUID()}`, eventType: "paid", vendorId, orderNumber,
    providerTradeNo: `TRADE-${orderNumber}`, grossAmountCents, currency: "TWD", occurredAt,
  }));
}

/** A referred vendor whose plan checkout was paid through PayUni: the first payment. */
async function referredVendor(paidAt = "2026-10-10T03:00:00.000Z", referrer?: Awaited<ReturnType<typeof createReferrer>>) {
  const owner = referrer ?? await createReferrer();
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `Refund vendor ${suffix}`, slug: `refund-side-${suffix}`, email: `refund-side-${suffix}@example.test` } });
  const plan = await db.billingPlan.create({ data: { code: `refund-side-${suffix}`, name: "Refund plan", monthlyPriceCents: PLAN_PRICE_CENTS } });
  const subscription = await db.vendorSubscription.create({ data: { vendorId: vendor.id, planId: plan.id, paymentMode: "platform", status: "pending_payment" } });
  const click = await db.platformReferralClick.create({
    data: { referralCodeId: owner.code.id, visitorId: randomUUID(), landingPath: "/billing/plans", expiresAt: new Date(Date.now() + 3_600_000) },
  });
  await db.platformReferralAttribution.create({
    data: {
      referralCodeId: owner.code.id, clickId: click.id, subscriptionId: subscription.id, ownerUserId: owner.user.id,
      codeSnapshot: owner.code.code, commissionRateBpsSnapshot: owner.code.commissionRateBps,
    },
  });
  const orderNumber = `PLAN-${suffix}`;
  const payment = await db.paymentTransaction.create({
    data: {
      vendorId: vendor.id, providerName: "payuni", orderNumber, paymentMode: "platform", purpose: "platform_subscription",
      grossAmountCents: PLAN_PRICE_CENTS, netAmountCents: PLAN_PRICE_CENTS, currency: "TWD", status: "pending",
      metadata: { billingPurpose: "platform_subscription_checkout", platformSubscriptionId: subscription.id, billingPlanId: plan.id },
    },
  });
  await pay(vendor.id, orderNumber, PLAN_PRICE_CENTS, paidAt);
  return { referrer: owner, vendor, subscription, payment, orderNumber };
}

async function issueInvoice(vendorId: string, monthKey: string, otherFeesCents = 0) {
  const totalCents = PLAN_PRICE_CENTS + otherFeesCents;
  return db.invoice.create({
    data: {
      vendorId, monthKey, invoiceNumber: `INV-${randomUUID()}`, monthlyFeeCents: PLAN_PRICE_CENTS, overflowFeeCents: otherFeesCents,
      subtotalCents: totalCents, totalCents, status: "issued",
    },
  });
}

/** A paid PayUni payment of the merchant invoice, as the invoice checkout stores it. */
async function payInvoice(vendorId: string, invoice: { id: string; totalCents: number }, occurredAt = "2026-11-20T03:00:00.000Z", amountCents = invoice.totalCents) {
  const orderNumber = `INVOICE-${randomUUID()}`;
  const payment = await db.paymentTransaction.create({
    data: {
      vendorId, providerName: "payuni", orderNumber, paymentMode: "platform", purpose: "invoice_payment",
      grossAmountCents: amountCents, netAmountCents: amountCents, currency: "TWD", status: "pending",
      metadata: { billingPurpose: "invoice_payment", invoiceId: invoice.id },
    },
  });
  await pay(vendorId, orderNumber, amountCents, occurredAt);
  return { payment, orderNumber };
}

/** The vendor's upgrade to a NT$2,000 plan, paid in the month of its first payment: the month already has its commission. */
async function paidUpgrade(vendorId: string, paidAt = "2026-10-20T03:00:00.000Z") {
  const suffix = randomUUID();
  const plan = await db.billingPlan.create({ data: { code: `refund-upgrade-${suffix}`, name: "Refund upgrade", monthlyPriceCents: 2 * PLAN_PRICE_CENTS } });
  const subscription = await db.vendorSubscription.create({ data: { vendorId, planId: plan.id, paymentMode: "platform", status: "pending_payment" } });
  const orderNumber = `UPGRADE-${suffix}`;
  const payment = await db.paymentTransaction.create({
    data: {
      vendorId, providerName: "payuni", orderNumber, paymentMode: "platform", purpose: "platform_subscription",
      grossAmountCents: 2 * PLAN_PRICE_CENTS, netAmountCents: 2 * PLAN_PRICE_CENTS, currency: "TWD", status: "pending",
      metadata: { billingPurpose: "platform_subscription_checkout", platformSubscriptionId: subscription.id, billingPlanId: plan.id },
    },
  });
  await pay(vendorId, orderNumber, 2 * PLAN_PRICE_CENTS, paidAt);
  expect(await db.platformReferralCommission.count({ where: { paymentTransactionId: payment.id } })).toBe(0);
  return { payment, orderNumber };
}

function platformRefund(vendorId: string, transactionId: string, refundAmountCents: number) {
  return executePayUniRefund({
    db, vendorId, transactionId, refundAmountCents, gatewayFeeRefundCents: 0, platformFeeRefundCents: 0, reason: "synthetic", actor,
  });
}

/** PayUni timed out on this refund; finance then closes it from the PayUni query result. */
async function timedOutThenReconciled(vendorId: string, transactionId: string, refundAmountCents: number) {
  providerMocks.refundPayment.mockRejectedValueOnce(new RefundProviderError("network"));
  await expect(platformRefund(vendorId, transactionId, refundAmountCents)).resolves.toMatchObject({ disposition: "provider_result_ambiguous" });
  return reconcile(transactionId, refundAmountCents);
}

async function reconcile(transactionId: string, addedCents = 0) {
  const payment = await db.paymentTransaction.findUniqueOrThrow({ where: { id: transactionId } });
  const refundedAmountCents = payment.refundedAmountCents + addedCents;
  return reconcilePayUniRefund({
    db, transactionId, actor,
    providerSnapshot: {
      providerTradeNo: payment.providerTradeNo!, orderNumber: payment.orderNumber!, grossAmountCents: payment.grossAmountCents,
      refundedAmountCents, remainingRefundableAmountCents: payment.grossAmountCents - refundedAmountCents,
      status: refundedAmountCents === payment.grossAmountCents ? "refunded" : "partially_refunded",
    },
  });
}

function notifyRefund(vendorId: string, orderNumber: string, eventId: string, refundAmountCents: number, full: boolean, providerTradeNo = `TRADE-${orderNumber}`) {
  return processPaymentWebhook(PaymentWebhookPayload.parse({
    provider: "payuni", eventId, eventType: full ? "refunded" : "partially_refunded", vendorId, orderNumber,
    providerTradeNo, refundAmountCents, currency: "TWD",
  }));
}

async function commissionOf(paymentTransactionId: string) {
  const commission = await db.platformReferralCommission.findUniqueOrThrow({ where: { paymentTransactionId }, include: { ledgerEntries: true } });
  return {
    status: commission.status,
    balance: commission.ledgerEntries.reduce((sum, entry) => sum + entry.amountCents, 0),
    refundEntries: commission.ledgerEntries.filter((entry) => entry.entryType === "refund").length,
  };
}

async function refundBooks(paymentTransactionId: string) {
  const payment = await db.paymentTransaction.findUniqueOrThrow({ where: { id: paymentTransactionId }, include: { refunds: true } });
  return { status: payment.status, refundedAmountCents: payment.refundedAmountCents, processed: payment.refunds.filter((refund) => refund.status === "processed").length };
}

const invoiceStatus = async (id: string) => (await db.invoice.findUniqueOrThrow({ where: { id } })).status;

/** The dashboard's refund form for a payment of the demo provider, which only books it here. */
async function manualRefund(transactionId: string, refundAmountCents: number) {
  await db.paymentTransaction.update({ where: { id: transactionId }, data: { providerName: "demo" } });
  const form = new FormData();
  form.set("id", transactionId);
  form.set("refundAmount", String(refundAmountCents / 100));
  return refundPaymentTransactionAction(form).then(() => "returned", (error: unknown) => {
    if (error instanceof Error && error.message.startsWith("redirect:")) return error.message.slice("redirect:".length);
    throw error;
  });
}

// Every platform path must give the same result.
const PATHS = [
  ["platform refund", async (vendorId: string, transactionId: string, amount: number) => {
    await expect(platformRefund(vendorId, transactionId, amount)).resolves.toMatchObject({ disposition: "completed" });
  }],
  ["refund reconciled after a timeout", async (vendorId: string, transactionId: string, amount: number) => {
    await expect(timedOutThenReconciled(vendorId, transactionId, amount)).resolves.toMatchObject({ disposition: "reconciled" });
  }],
  // A21-11 (A21-03 review): refused in production, but staging and local books must not differ.
  ["manual refund of another provider", async (_vendorId: string, transactionId: string, amount: number) => {
    await expect(manualRefund(transactionId, amount)).resolves.not.toContain("error=");
  }],
] as const;

describe.each(PATHS)("%s corrects the platform referral commission and the invoice (A21-03)", (_label, refund) => {
  it("reverses a first payment's commission in proportion, and voids it once fully refunded", async () => {
    const { vendor, payment } = await referredVendor();
    expect(await commissionOf(payment.id)).toEqual({ status: "pending", balance: COMMISSION_CENTS, refundEntries: 0 });

    await refund(vendor.id, payment.id, 25_000);
    expect(await commissionOf(payment.id)).toEqual({ status: "pending", balance: 15_000, refundEntries: 1 });

    await refund(vendor.id, payment.id, 75_000);
    expect(await commissionOf(payment.id)).toEqual({ status: "void", balance: 0, refundEntries: 2 });
    expect(await refundBooks(payment.id)).toEqual({ status: "refunded", refundedAmountCents: PLAN_PRICE_CENTS, processed: 2 });
  });

  it("gives the month to the upgrade paid in the same month when the first payment is refunded (A21-10)", async () => {
    const { vendor, payment, referrer } = await referredVendor();
    const other = await referredVendor(undefined, referrer);
    const upgrade = await paidUpgrade(vendor.id);

    await refund(vendor.id, payment.id, PLAN_PRICE_CENTS);

    expect(await commissionOf(payment.id)).toEqual({ status: "void", balance: 0, refundEntries: 1 });
    expect(await commissionOf(upgrade.payment.id)).toEqual({ status: "pending", balance: 2 * COMMISSION_CENTS, refundEntries: 0 });
    expect(await db.platformReferralCommission.findUnique({ where: { paymentTransactionId: upgrade.payment.id } }))
      .toMatchObject({ kind: "plan_change", ownerUserId: referrer.user.id, monthKey: "2026-10", serviceMonthKey: "2026-10" });
    expect(await commissionOf(other.payment.id)).toEqual({ status: "pending", balance: COMMISSION_CENTS, refundEntries: 0 });
  });

  it("voids the whole commission on a single full refund, for this vendor only", async () => {
    const referrer = await createReferrer();
    const target = await referredVendor(undefined, referrer);
    const other = await referredVendor(undefined, referrer);

    await refund(target.vendor.id, target.payment.id, PLAN_PRICE_CENTS);

    expect(await commissionOf(target.payment.id)).toEqual({ status: "void", balance: 0, refundEntries: 1 });
    expect(await commissionOf(other.payment.id)).toEqual({ status: "pending", balance: COMMISSION_CENTS, refundEntries: 0 });
  });

  it("reverses only the renewal of the refunded invoice and moves the invoice to partially_refunded, then refunded", async () => {
    const { vendor, payment: firstPayment } = await referredVendor();
    // NT$1,000 monthly fee + NT$500 overage: half of what was paid is half the commission.
    const november = await issueInvoice(vendor.id, "2026-11", 50_000);
    const december = await issueInvoice(vendor.id, "2026-12");
    const { payment } = await payInvoice(vendor.id, november);
    const { payment: untouched } = await payInvoice(vendor.id, december);

    await refund(vendor.id, payment.id, 75_000);
    expect(await commissionOf(payment.id)).toEqual({ status: "pending", balance: 10_000, refundEntries: 1 });
    expect(await invoiceStatus(november.id)).toBe("partially_refunded");

    await refund(vendor.id, payment.id, 75_000);
    expect(await commissionOf(payment.id)).toEqual({ status: "void", balance: 0, refundEntries: 2 });
    expect(await invoiceStatus(november.id)).toBe("refunded");

    expect(await commissionOf(firstPayment.id)).toMatchObject({ status: "pending", balance: COMMISSION_CENTS });
    expect(await commissionOf(untouched.id)).toMatchObject({ status: "pending", balance: COMMISSION_CENTS });
    expect(await invoiceStatus(december.id)).toBe("paid");
  });

  it("keeps an invoice paid while another payment of it still covers it (double charge)", async () => {
    const { vendor } = await referredVendor();
    const invoice = await issueInvoice(vendor.id, "2026-11");
    const { payment: first } = await payInvoice(vendor.id, invoice);
    const { payment: duplicate } = await payInvoice(vendor.id, invoice);

    await refund(vendor.id, duplicate.id, invoice.totalCents);
    expect(await invoiceStatus(invoice.id)).toBe("paid");
    expect(await commissionOf(first.id)).toMatchObject({ status: "pending", balance: COMMISSION_CENTS });

    await refund(vendor.id, first.id, 40_000);
    expect(await invoiceStatus(invoice.id)).toBe("partially_refunded");
    await refund(vendor.id, first.id, 60_000);
    expect(await invoiceStatus(invoice.id)).toBe("refunded");
  });
});

const OPEN = "needs_manual_reconciliation";
const CLOSED = "manual_reconciliation_resolved";
async function workItem(eventId: string) {
  const event = await db.webhookEvent.findUnique({ where: { provider_eventId: { provider: "payuni", eventId } } });
  return event && { status: event.status, reason: (event.payload as { reconciliation: { reason: string } }).reconciliation.reason };
}

// A21-02 books such money as paid and opens a work item; giving it back is
// what platform finance has to do with it.
describe.each(PATHS)("%s returns a payment that was not used for its invoice or plan (A21-02)", (_label, refund) => {
  it.each([
    ["another amount", "issued", 90_000, "invoice_amount_mismatch"],
    ["an invoice that is not payable", "draft", PLAN_PRICE_CENTS, "invoice_not_payable"],
  ])("refunds %s in two parts, leaves the invoice alone, and closes the work item with the last part", async (_case, status, amountCents, reason) => {
    const { vendor } = await referredVendor();
    const invoice = await issueInvoice(vendor.id, "2026-11");
    await db.invoice.update({ where: { id: invoice.id }, data: { status } });
    const { payment } = await payInvoice(vendor.id, invoice, undefined, amountCents);
    const eventId = `manual:invoice-payment:${payment.id}`;
    expect(await workItem(eventId)).toEqual({ status: OPEN, reason });

    await refund(vendor.id, payment.id, 30_000);
    expect(await workItem(eventId)).toMatchObject({ status: OPEN });
    await refund(vendor.id, payment.id, amountCents - 30_000);

    expect(await refundBooks(payment.id)).toEqual({ status: "refunded", refundedAmountCents: amountCents, processed: 2 });
    expect(await workItem(eventId)).toMatchObject({ status: CLOSED });
    expect(await invoiceStatus(invoice.id)).toBe(status);
  });

  it("refunds a second payment of a paid invoice, whatever its amount, and the invoice stays paid", async () => {
    const { vendor } = await referredVendor();
    const invoice = await issueInvoice(vendor.id, "2026-11");
    const { payment: used } = await payInvoice(vendor.id, invoice);
    const { payment: duplicate } = await payInvoice(vendor.id, invoice, undefined, 150_000);
    const eventId = `manual:invoice-payment:${duplicate.id}`;
    expect(await workItem(eventId)).toEqual({ status: OPEN, reason: "invoice_already_paid" });

    await refund(vendor.id, duplicate.id, 150_000);

    expect(await refundBooks(duplicate.id)).toMatchObject({ status: "refunded", refundedAmountCents: 150_000 });
    expect(await workItem(eventId)).toMatchObject({ status: CLOSED });
    expect(await invoiceStatus(invoice.id)).toBe("paid");
    expect(await commissionOf(used.id)).toMatchObject({ status: "pending", balance: COMMISSION_CENTS });
  });

  it("does not count a payment that was not used as covering the invoice", async () => {
    const { vendor } = await referredVendor();
    const invoice = await issueInvoice(vendor.id, "2026-11");
    const { payment: used } = await payInvoice(vendor.id, invoice);
    const { payment: unused } = await payInvoice(vendor.id, invoice, undefined, 150_000);

    await refund(vendor.id, used.id, 40_000);
    expect(await invoiceStatus(invoice.id)).toBe("partially_refunded");
    await refund(vendor.id, used.id, 60_000);

    expect(await invoiceStatus(invoice.id)).toBe("refunded");
    expect(await workItem(`manual:invoice-payment:${unused.id}`)).toMatchObject({ status: OPEN });
  });

  it("refunds a replaced plan's payment, closes its work item, and keeps the plan the vendor uses", async () => {
    const { vendor, subscription, payment: current } = await referredVendor();
    const oldPlan = await db.billingPlan.create({ data: { code: `refund-old-${randomUUID()}`, name: "Replaced plan", monthlyPriceCents: 50_000 } });
    const replaced = await db.vendorSubscription.create({ data: { vendorId: vendor.id, planId: oldPlan.id, paymentMode: "platform", status: "payment_superseded" } });
    const orderNumber = `PLAN-${randomUUID()}`;
    const payment = await db.paymentTransaction.create({
      data: {
        vendorId: vendor.id, providerName: "payuni", orderNumber, paymentMode: "platform", purpose: "platform_subscription",
        grossAmountCents: 50_000, netAmountCents: 50_000, currency: "TWD", status: "pending",
        metadata: { billingPurpose: "platform_subscription_checkout", platformSubscriptionId: replaced.id, billingPlanId: oldPlan.id },
      },
    });
    await pay(vendor.id, orderNumber, 50_000, "2026-10-11T03:00:00.000Z");
    const eventId = `manual:plan-superseded:${payment.id}`;
    expect(await workItem(eventId)).toEqual({ status: OPEN, reason: "plan_superseded_payment" });

    await refund(vendor.id, payment.id, 50_000);

    expect(await refundBooks(payment.id)).toMatchObject({ status: "refunded", refundedAmountCents: 50_000 });
    expect(await workItem(eventId)).toMatchObject({ status: CLOSED });
    expect(await db.vendorSubscription.findUniqueOrThrow({ where: { id: subscription.id } })).toMatchObject({ status: "active" });
    expect(await db.vendorUsageLimit.findUniqueOrThrow({ where: { vendorId: vendor.id } })).toMatchObject({ entitlementStatus: "active" });
    expect(await commissionOf(current.id)).toMatchObject({ status: "pending", balance: COMMISSION_CENTS });
  });
});

const NOTIFICATION = ["refund notification", async (vendorId: string, transactionId: string, amount: number) => {
  const payment = await db.paymentTransaction.findUniqueOrThrow({ where: { id: transactionId } });
  await notifyRefund(vendorId, payment.orderNumber!, `CLOSE-${randomUUID()}`, amount, payment.refundedAmountCents + amount === payment.grossAmountCents);
}] as const;

describe.each([...PATHS, NOTIFICATION])("%s of a plan payment that activated nothing leaves the store's usage limit alone (A21-02)", (_label, refund) => {
  const resetAt = new Date("2027-01-01T00:00:00.000Z");
  const vendorIds: string[] = [];
  afterEach(async () => {
    // The beta plan is one shared row: leave none behind for the other suites.
    await db.vendorSubscription.deleteMany({ where: { vendorId: { in: vendorIds.splice(0) }, plan: { code: BETA_PLAN_CODE } } });
    await db.billingPlan.deleteMany({ where: { code: BETA_PLAN_CODE, subscriptions: { none: {} } } });
  });
  it.each([
    ["never had a plan", async () => undefined],
    ["has an active plan", async (vendorId: string, planId: string) => {
      await db.vendorSubscription.create({ data: { vendorId, planId, paymentMode: "platform", status: "active" } });
      await db.vendorUsageLimit.create({ data: { vendorId, billingPlanId: planId, streamMinutesLimit: 600, streamMinutesUsed: 12, resetAt } });
    }],
    ["has the closed-beta plan", async (vendorId: string) => {
      await expect(applyBetaPlan(db, { vendorId, actorUserId: actor.id })).resolves.toMatchObject({ status: "applied" });
      await db.vendorUsageLimit.update({ where: { vendorId }, data: { streamMinutesUsed: 345 } });
    }],
    ["has only a usage limit, without a subscription", async (vendorId: string, planId: string) => {
      await db.vendorUsageLimit.create({ data: { vendorId, billingPlanId: planId, streamMinutesLimit: 90_000, streamMinutesUsed: 345, resetAt } });
    }],
  ])("when the store %s", async (_case, prepare) => {
    const suffix = randomUUID();
    const vendor = await db.vendor.create({ data: { name: `Unused plan ${suffix}`, slug: `unused-plan-${suffix}`, email: `unused-plan-${suffix}@example.test` } });
    vendorIds.push(vendor.id);
    const [plan, currentPlan] = [
      await db.billingPlan.create({ data: { code: `unused-${suffix}`, name: "Replaced plan", monthlyPriceCents: 50_000 } }),
      await db.billingPlan.create({ data: { code: `current-${suffix}`, name: "Current plan", monthlyPriceCents: 80_000 } }),
    ];
    await prepare(vendor.id, currentPlan.id);
    const replaced = await db.vendorSubscription.create({ data: { vendorId: vendor.id, planId: plan.id, paymentMode: "platform", status: "payment_superseded" } });
    const orderNumber = `PLAN-${suffix}`;
    const payment = await db.paymentTransaction.create({
      data: {
        vendorId: vendor.id, providerName: "payuni", orderNumber, paymentMode: "platform", purpose: "platform_subscription",
        grossAmountCents: 50_000, netAmountCents: 50_000, currency: "TWD", status: "pending",
        metadata: { billingPurpose: "platform_subscription_checkout", platformSubscriptionId: replaced.id, billingPlanId: plan.id },
      },
    });
    await pay(vendor.id, orderNumber, 50_000, "2026-10-11T03:00:00.000Z");
    const limitBefore = await db.vendorUsageLimit.findUnique({ where: { vendorId: vendor.id } });

    await refund(vendor.id, payment.id, 20_000);
    await refund(vendor.id, payment.id, 30_000);

    expect(await db.vendorUsageLimit.findUnique({ where: { vendorId: vendor.id } })).toEqual(limitBefore);
    expect(await db.vendorSubscription.findUniqueOrThrow({ where: { id: replaced.id } })).toMatchObject({ status: "payment_refunded" });
    expect(await refundBooks(payment.id)).toMatchObject({ status: "refunded", refundedAmountCents: 50_000 });
    expect(await workItem(`manual:plan-superseded:${payment.id}`)).toMatchObject({ status: CLOSED });
  });
});

describe("a work item whose platform refund still waits for PayUni (A21-02)", () => {
  it("cannot be closed until the refund is settled, and is then closed by it", async () => {
    const { vendor } = await referredVendor();
    const invoice = await issueInvoice(vendor.id, "2026-11");
    const { payment } = await payInvoice(vendor.id, invoice, undefined, 90_000);
    const eventId = `manual:invoice-payment:${payment.id}`;
    const { id } = await db.webhookEvent.findUniqueOrThrow({ where: { provider_eventId: { provider: "payuni", eventId } } });
    providerMocks.refundPayment.mockRejectedValueOnce(new RefundProviderError("network"));
    await expect(platformRefund(vendor.id, payment.id, 90_000)).resolves.toMatchObject({ disposition: "provider_result_ambiguous" });

    for (const reason of ["refunded_at_provider", "other"] as const) {
      await expect(closeManualReconciliationEvent({ webhookEventId: id, actorId: actor.id, reason, note: "PayUni R-1" })).resolves.toEqual({ status: "refund_in_progress" });
    }
    expect(await workItem(eventId)).toMatchObject({ status: OPEN });

    await expect(reconcile(payment.id, 90_000)).resolves.toMatchObject({ disposition: "reconciled" });
    expect(await workItem(eventId)).toMatchObject({ status: CLOSED });
  });

  it("does not keep a duplicate capture open: that refund is not about the second trade", async () => {
    const { vendor } = await referredVendor();
    const invoice = await issueInvoice(vendor.id, "2026-11");
    const { payment, orderNumber } = await payInvoice(vendor.id, invoice);
    const second = `TRADE2-${randomUUID()}`;
    await processPaymentWebhook(PaymentWebhookPayload.parse({
      provider: "payuni", eventId: `paid-${randomUUID()}`, eventType: "paid", vendorId: vendor.id, orderNumber,
      providerTradeNo: second, grossAmountCents: invoice.totalCents, currency: "TWD",
    }));
    const eventId = `manual:duplicate-capture:${payment.id}:${second}`;
    const { id } = await db.webhookEvent.findUniqueOrThrow({ where: { provider_eventId: { provider: "payuni", eventId } } });
    providerMocks.refundPayment.mockRejectedValueOnce(new RefundProviderError("network"));
    await expect(platformRefund(vendor.id, payment.id, invoice.totalCents)).resolves.toMatchObject({ disposition: "provider_result_ambiguous" });

    await expect(closeManualReconciliationEvent({ webhookEventId: id, actorId: actor.id, reason: "refunded_at_provider", note: "PayUni R-2" }))
      .resolves.toMatchObject({ status: "closed", transactionId: payment.id });

    expect(await workItem(eventId)).toMatchObject({ status: CLOSED });
    // The refund that is still waiting stays reserved for its own reconciliation.
    await expect(reconcile(payment.id, invoice.totalCents)).resolves.toMatchObject({ disposition: "reconciled" });
  });
});

describe("a manual refund of a provider without a refund API (A21-11)", () => {
  it("is refused on the production deployment and changes no payment, invoice or commission", async () => {
    const { vendor, payment: plan } = await referredVendor();
    const invoice = await issueInvoice(vendor.id, "2026-11");
    const { payment } = await payInvoice(vendor.id, invoice);
    vi.stubEnv("VERCEL_ENV", "production");
    try {
      for (const id of [plan.id, payment.id]) {
        await expect(manualRefund(id, PLAN_PRICE_CENTS)).resolves.toBe("/admin/billing/dashboard?error=refund_provider_unsupported");
        expect(await refundBooks(id)).toEqual({ status: "paid", refundedAmountCents: 0, processed: 0 });
        expect(await commissionOf(id)).toEqual({ status: "pending", balance: COMMISSION_CENTS, refundEntries: 0 });
      }
      expect(await invoiceStatus(invoice.id)).toBe("paid");
    } finally {
      vi.stubEnv("VERCEL_ENV", undefined);
    }
  });

  it("ends the plan it paid for, and books nothing when the invoice does not fit the payment", async () => {
    const { vendor, subscription, payment } = await referredVendor();
    await manualRefund(payment.id, PLAN_PRICE_CENTS);
    expect(await db.vendorSubscription.findUniqueOrThrow({ where: { id: subscription.id } })).toMatchObject({ status: "payment_refunded" });
    expect(await db.vendorUsageLimit.findUniqueOrThrow({ where: { vendorId: vendor.id } })).toMatchObject({ entitlementStatus: "revoked" });

    const invoice = await issueInvoice(vendor.id, "2026-11");
    const { payment: invoicePayment } = await payInvoice(vendor.id, invoice);
    await db.invoice.update({ where: { id: invoice.id }, data: { totalCents: invoice.totalCents + 100 } });
    await expect(manualRefund(invoicePayment.id, PLAN_PRICE_CENTS)).resolves.toBe("/admin/billing/dashboard?error=refund");
    expect(await refundBooks(invoicePayment.id)).toEqual({ status: "paid", refundedAmountCents: 0, processed: 0 });
    expect(await invoiceStatus(invoice.id)).toBe("paid");
  });
});

describe("a refund notification of another trade than the booked one (A21-02 F-4)", () => {
  it.each([["full", true], ["partial", false]])("is refused for a human when that trade was never recorded, and changes nothing (%s)", async (_label, full) => {
    const { vendor } = await referredVendor();
    const invoice = await issueInvoice(vendor.id, "2026-11");
    const { payment, orderNumber } = await payInvoice(vendor.id, invoice);
    const second = `TRADE2-${randomUUID()}`;
    const amount = full ? invoice.totalCents : 30_000;
    const unchanged = async () => {
      expect(await refundBooks(payment.id)).toEqual({ status: "paid", refundedAmountCents: 0, processed: 0 });
      expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: payment.id } })).providerTradeNo).toBe(`TRADE-${orderNumber}`);
      expect(await invoiceStatus(invoice.id)).toBe("paid");
      expect(await commissionOf(payment.id)).toEqual({ status: "pending", balance: COMMISSION_CENTS, refundEntries: 0 });
    };

    await expect(notifyRefund(vendor.id, orderNumber, `CLOSE-${randomUUID()}`, amount, full, second)).rejects.toThrow("需人工對帳");
    await unchanged();

    // Once the second collection is known, its refund is that trade's own money.
    await processPaymentWebhook(PaymentWebhookPayload.parse({
      provider: "payuni", eventId: `paid-${randomUUID()}`, eventType: "paid", vendorId: vendor.id, orderNumber,
      providerTradeNo: second, grossAmountCents: invoice.totalCents, currency: "TWD",
    }));
    await notifyRefund(vendor.id, orderNumber, `CLOSE-${randomUUID()}`, amount, full, second);
    await unchanged();
  });
});

describe("a refund notification follows the same invoice rule as a platform refund (A21-02)", () => {
  /** An invoice paid twice before A21-02: the second payment carries no marker and has no work item. */
  async function paidTwiceBeforeMarkers() {
    const { vendor } = await referredVendor();
    const invoice = await issueInvoice(vendor.id, "2026-11");
    const used = await payInvoice(vendor.id, invoice);
    const duplicate = await payInvoice(vendor.id, invoice);
    await db.paymentTransaction.update({
      where: { id: duplicate.payment.id },
      data: { metadata: { billingPurpose: "invoice_payment", invoiceId: invoice.id } },
    });
    await db.webhookEvent.deleteMany({ where: { eventId: `manual:invoice-payment:${duplicate.payment.id}` } });
    return { vendor, invoice, used, duplicate };
  }

  it("keeps a still covered invoice paid when PayUni repeats the notification of the refunded duplicate", async () => {
    const { vendor, invoice, used, duplicate } = await paidTwiceBeforeMarkers();
    const closeNo = `CLOSE-${randomUUID()}`;
    providerMocks.refundPayment.mockResolvedValueOnce({ providerEventId: closeNo });
    await platformRefund(vendor.id, duplicate.payment.id, invoice.totalCents);
    expect(await invoiceStatus(invoice.id)).toBe("paid");

    for (let replay = 0; replay < 2; replay += 1) await notifyRefund(vendor.id, duplicate.orderNumber, closeNo, invoice.totalCents, true);

    expect(await invoiceStatus(invoice.id)).toBe("paid");
    expect(await refundBooks(duplicate.payment.id)).toEqual({ status: "refunded", refundedAmountCents: invoice.totalCents, processed: 1 });

    // Refunding the payment that covers it still moves the invoice, and only then.
    await notifyRefund(vendor.id, used.orderNumber, `CLOSE-${randomUUID()}`, 40_000, false);
    expect(await invoiceStatus(invoice.id)).toBe("partially_refunded");
    await notifyRefund(vendor.id, used.orderNumber, `CLOSE-${randomUUID()}`, 60_000, true);
    expect(await invoiceStatus(invoice.id)).toBe("refunded");
  });

  it("keeps it paid too when the notification is the refund itself", async () => {
    const { vendor, invoice, duplicate } = await paidTwiceBeforeMarkers();
    await notifyRefund(vendor.id, duplicate.orderNumber, `CLOSE-${randomUUID()}`, 25_000, false);
    await notifyRefund(vendor.id, duplicate.orderNumber, `CLOSE-${randomUUID()}`, 75_000, true);
    expect(await invoiceStatus(invoice.id)).toBe("paid");
  });
});

describe("invoice projection refuses what it cannot trust (A21-03)", () => {
  it("refuses, before PayUni is called, a payment whose invoice belongs to another vendor", async () => {
    const mine = await referredVendor();
    const theirs = await referredVendor();
    const foreign = await issueInvoice(theirs.vendor.id, "2026-11");
    await db.invoice.update({ where: { id: foreign.id }, data: { status: "paid" } });
    const forged = await db.paymentTransaction.create({
      data: {
        vendorId: mine.vendor.id, providerName: "payuni", orderNumber: `FORGED-${randomUUID()}`, providerTradeNo: `TRADE-${randomUUID()}`,
        paymentMode: "platform", purpose: "invoice_payment", grossAmountCents: foreign.totalCents, netAmountCents: foreign.totalCents,
        currency: "TWD", status: "paid", metadata: { billingPurpose: "invoice_payment", invoiceId: foreign.id },
      },
    });

    await expect(platformRefund(mine.vendor.id, forged.id, foreign.totalCents)).resolves.toEqual({ disposition: "validation_failed", reason: "invoice_mismatch" });
    expect(providerMocks.refundPayment).not.toHaveBeenCalled();
    expect(await invoiceStatus(foreign.id)).toBe("paid");
    expect(await db.refundRecord.count({ where: { paymentTransactionId: forged.id } })).toBe(0);
  });

  it("refuses, before PayUni is called, a payment whose amount is not the invoice total", async () => {
    const { vendor } = await referredVendor();
    const invoice = await issueInvoice(vendor.id, "2026-11");
    const { payment } = await payInvoice(vendor.id, invoice);
    await db.invoice.update({ where: { id: invoice.id }, data: { totalCents: invoice.totalCents + 100 } });

    await expect(platformRefund(vendor.id, payment.id, invoice.totalCents)).resolves.toEqual({ disposition: "validation_failed", reason: "invoice_mismatch" });
    expect(providerMocks.refundPayment).not.toHaveBeenCalled();
    expect(await invoiceStatus(invoice.id)).toBe("paid");
    expect(await commissionOf(payment.id)).toMatchObject({ status: "pending", balance: COMMISSION_CENTS });
  });
});

describe("a platform refund of the first payment while the upgrade's own notifications arrive (A21-10)", () => {
  it("leaves one commission in force, less what was refunded of the upgrade, booked at once or by the reconciliation", async () => {
    const isConflict = (error: unknown) => { if (!isRetryableTransactionConflict(error)) throw error; };
    for (let round = 0; round < 5; round += 1) {
      const { vendor, payment } = await referredVendor();
      const upgrade = await paidUpgrade(vendor.id);
      const eventId = `part-${randomUUID()}`;
      const [refunded] = await Promise.all([
        platformRefund(vendor.id, payment.id, PLAN_PRICE_CENTS),
        // PayUni sends a notification again when it was not accepted.
        pay(vendor.id, upgrade.orderNumber, 2 * PLAN_PRICE_CENTS, "2026-10-20T03:00:00.000Z").catch(isConflict),
        notifyRefund(vendor.id, upgrade.orderNumber, eventId, 50_000, false).catch(isConflict),
      ]);
      // After three database conflicts the refund, already made by PayUni, waits for finance to reconcile it.
      expect(["completed", "completion_pending_reconciliation"]).toContain(refunded.disposition);
      if (refunded.disposition !== "completed") await expect(reconcile(payment.id, PLAN_PRICE_CENTS)).resolves.toMatchObject({ disposition: "reconciled" });
      expect(await refundBooks(payment.id)).toMatchObject({ status: "refunded", processed: 1 });
      await notifyRefund(vendor.id, upgrade.orderNumber, eventId, 50_000, false);
      await pay(vendor.id, upgrade.orderNumber, 2 * PLAN_PRICE_CENTS, "2026-10-20T03:00:00.000Z");
      expect(await commissionOf(payment.id)).toMatchObject({ status: "void", balance: 0 });
      expect(await commissionOf(upgrade.payment.id)).toEqual({ status: "pending", balance: 30_000, refundEntries: 1 });
    }
  });
});

describe("one refund is booked once whatever arrives later (A21-03)", () => {
  it("treats PayUni's notification of a completed platform refund as a replay", async () => {
    const { vendor, payment, orderNumber } = await referredVendor();
    const closeNo = `CLOSE-${randomUUID()}`;
    providerMocks.refundPayment.mockResolvedValueOnce({ providerEventId: closeNo });
    await platformRefund(vendor.id, payment.id, 25_000);

    for (let replay = 0; replay < 2; replay += 1) await notifyRefund(vendor.id, orderNumber, closeNo, 25_000, false);

    expect(await refundBooks(payment.id)).toEqual({ status: "partially_refunded", refundedAmountCents: 25_000, processed: 1 });
    expect(await commissionOf(payment.id)).toEqual({ status: "pending", balance: 15_000, refundEntries: 1 });
  });

  it("F3-1: sends PayUni's notification of a reconciled refund to manual review instead of booking it again", async () => {
    const { vendor } = await referredVendor();
    const invoice = await issueInvoice(vendor.id, "2026-11");
    const { payment, orderNumber } = await payInvoice(vendor.id, invoice);
    await timedOutThenReconciled(vendor.id, payment.id, 30_000);
    const closeNo = `CLOSE-${randomUUID()}`;

    // Delivered twice: refused both times, nothing written.
    for (let replay = 0; replay < 2; replay += 1) {
      await expect(notifyRefund(vendor.id, orderNumber, closeNo, 30_000, false)).rejects.toThrow("需人工對帳");
    }

    expect(await refundBooks(payment.id)).toEqual({ status: "partially_refunded", refundedAmountCents: 30_000, processed: 1 });
    expect(await commissionOf(payment.id)).toEqual({ status: "pending", balance: 14_000, refundEntries: 1 });
    expect(await invoiceStatus(invoice.id)).toBe("partially_refunded");
  });

  it.each(["request", "ambiguous"])("F3-1: does the same for a processed refund that kept its %s: identity", async (prefix) => {
    const { vendor, payment, orderNumber } = await referredVendor();
    await platformRefund(vendor.id, payment.id, 30_000);
    await db.refundRecord.updateMany({ where: { paymentTransactionId: payment.id }, data: { providerEventId: `${prefix}:${randomBytes(16).toString("hex")}` } });

    await expect(notifyRefund(vendor.id, orderNumber, `CLOSE-${randomUUID()}`, 30_000, false)).rejects.toThrow("需人工對帳");
    expect(await refundBooks(payment.id)).toMatchObject({ refundedAmountCents: 30_000, processed: 1 });
  });

  it("still books a second, really different refund notification after a platform refund with a PayUni serial", async () => {
    const { vendor, payment, orderNumber } = await referredVendor();
    await platformRefund(vendor.id, payment.id, 25_000);
    await notifyRefund(vendor.id, orderNumber, `CLOSE-${randomUUID()}`, 75_000, true);
    expect(await refundBooks(payment.id)).toEqual({ status: "refunded", refundedAmountCents: PLAN_PRICE_CENTS, processed: 2 });
    expect(await commissionOf(payment.id)).toEqual({ status: "void", balance: 0, refundEntries: 2 });
  });

  it("changes nothing when a reconciled refund is reconciled again", async () => {
    const { vendor } = await referredVendor();
    const invoice = await issueInvoice(vendor.id, "2026-11");
    const { payment } = await payInvoice(vendor.id, invoice);
    await timedOutThenReconciled(vendor.id, payment.id, 30_000);

    for (let replay = 0; replay < 2; replay += 1) await expect(reconcile(payment.id)).resolves.toMatchObject({ disposition: "already_reconciled" });

    expect(await commissionOf(payment.id)).toEqual({ status: "pending", balance: 14_000, refundEntries: 1 });
    expect(await invoiceStatus(invoice.id)).toBe("partially_refunded");
  });

  it("repairs, once, a full refund booked before A21-03 when it is reconciled again", async () => {
    const { vendor } = await referredVendor();
    const invoice = await issueInvoice(vendor.id, "2026-11");
    const { payment } = await payInvoice(vendor.id, invoice);
    // The state the old platform path left behind: refund and payment booked, nothing else.
    await db.refundRecord.create({
      data: { vendorId: vendor.id, paymentTransactionId: payment.id, providerEventId: "CLOSE-OLD", monthKey: "2026-12", refundAmountCents: invoice.totalCents },
    });
    await db.paymentTransaction.update({ where: { id: payment.id }, data: { status: "refunded", refundedAmountCents: invoice.totalCents } });

    for (let replay = 0; replay < 2; replay += 1) await expect(reconcile(payment.id)).resolves.toMatchObject({ disposition: "already_reconciled" });

    expect(await commissionOf(payment.id)).toEqual({ status: "void", balance: 0, refundEntries: 1 });
    expect(await invoiceStatus(invoice.id)).toBe("refunded");
  });
});
