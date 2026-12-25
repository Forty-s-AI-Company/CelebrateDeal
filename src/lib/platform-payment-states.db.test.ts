import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A21-02 (money audit 2026-12-16-2 F-1, F-3, F-4, F-6) against PostgreSQL: a
// verified collection for a plan or an invoice is always recorded and never
// rolled back; when it cannot be used, one work item and one alert follow.
// Signed synthetic PayUni callbacks run through the real route and pipeline.
const monitoring = vi.hoisted(() => ({ captureOperationalError: vi.fn() }));
vi.mock("@/lib/monitoring", async (original) => ({
  ...await original<typeof import("@/lib/monitoring")>(),
  captureOperationalError: monitoring.captureOperationalError,
}));
vi.mock("next/server", async (original) => ({
  ...await original<typeof import("next/server")>(),
  after: () => { throw new Error("`after` was called outside a request scope"); },
}));

import { POST as paymentWebhookRoute } from "@/app/api/webhooks/payments/route";
import { createCommerceOrderForCheckout } from "@/lib/commerce-orders";
import { getDb } from "@/lib/db";
import { createReservedPaymentTransaction } from "@/lib/inventory-reservations";
import { generatePaymentOrderNumber } from "@/lib/payment-order-number";
import { closeManualReconciliationEvent } from "@/lib/payment-webhook-manual-reconciliation-close";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import {
  payUniNotify, payUniRefundNotice, SYNTHETIC_PAYUNI_ENV, SYNTHETIC_TRADE_NUMBER_KINDS, syntheticTradeDigits, syntheticTradeNumber,
  type SyntheticTradeNumberKind,
} from "@/test/payuni-synthetic";

const db = getDb();
const PRICE_CENTS = 99_000;
const MINUTE = 60_000;
const OPEN = "needs_manual_reconciliation";
const CLOSED = "manual_reconciliation_resolved";
const vendorIds: string[] = [];
const planIds: string[] = [];
const userIds: string[] = [];
const tradeNumbers: string[] = [];

beforeEach(() => {
  for (const [name, value] of Object.entries(SYNTHETIC_PAYUNI_ENV)) vi.stubEnv(name, value);
  // Any provider call in these tests is a mistake.
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no provider call is expected"); }));
  monitoring.captureOperationalError.mockClear();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  const vendors = vendorIds.splice(0);
  await db.platformReferralCommission.deleteMany({ where: { vendorId: { in: vendors } } });
  // A refused callback is kept without a vendor; left behind, it would fill another suite's retry batch.
  const eventIds = tradeNumbers.splice(0).flatMap((tradeNo) => [`${tradeNo}:1`, `${tradeNo}:2`]);
  await db.webhookEvent.deleteMany({ where: { OR: [{ vendorId: { in: vendors } }, { provider: "payuni", eventId: { in: eventIds } }] } });
  await db.auditLog.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.platformReferralAttribution.deleteMany({ where: { subscription: { vendorId: { in: vendors } } } });
  await db.vendor.deleteMany({ where: { id: { in: vendors } } });
  await db.billingPlan.deleteMany({ where: { id: { in: planIds.splice(0) } } });
  const users = userIds.splice(0);
  await db.platformReferralCode.deleteMany({ where: { ownerUserId: { in: users } } });
  await db.user.deleteMany({ where: { id: { in: users } } });
});

async function createVendor() {
  const key = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `付款狀態 ${key}`, slug: `states-${key}`, email: `states-${key}@example.test` } });
  vendorIds.push(vendor.id);
  return vendor;
}

async function createPlan(monthlyPriceCents = PRICE_CENTS) {
  const plan = await db.billingPlan.create({ data: { code: `states-${randomUUID()}`, name: "States plan", monthlyPriceCents, includedStreamMinutes: 600 } });
  planIds.push(plan.id);
  return plan;
}

/** Set by the suites that run once per kind of trade number (A21-14). */
let tradeNumberKind: SyntheticTradeNumberKind = "digits";

function tradeNumber(tradeNo = syntheticTradeNumber(tradeNumberKind)) {
  tradeNumbers.push(tradeNo);
  return tradeNo;
}

function payment(vendorId: string, amountCents: number, status: string, metadata: Prisma.InputJsonObject, purpose: "platform_subscription" | "invoice_payment") {
  return db.paymentTransaction.create({
    data: {
      vendorId, purpose, providerName: "payuni", orderNumber: generatePaymentOrderNumber(), paymentMode: "platform",
      grossAmountCents: amountCents, netAmountCents: amountCents, currency: "TWD", status, metadata,
    },
  });
}

/** A plan selection made `ageMs` ago with its payment, as the plan checkout creates it. */
async function planSelection(vendorId: string, plan: { id: string; code: string; monthlyPriceCents: number }, options: { status?: string; ageMs?: number; transactionStatus?: string } = {}) {
  const createdAt = new Date(Date.now() - (options.ageMs ?? 30 * MINUTE));
  const subscription = await db.vendorSubscription.create({
    data: { vendorId, planId: plan.id, paymentMode: "platform", status: options.status ?? "pending_payment", startedAt: createdAt, createdAt },
  });
  const transaction = await payment(vendorId, plan.monthlyPriceCents, options.transactionStatus ?? "pending", {
    billingPurpose: "platform_subscription_checkout", platformSubscriptionId: subscription.id, billingPlanId: plan.id, billingPlanCode: plan.code,
  }, "platform_subscription");
  return { subscription, transaction, orderNumber: transaction.orderNumber! };
}

async function invoicePayment(vendorId: string, input: { totalCents: number; paidCents: number; invoiceStatus?: string }) {
  const invoice = await db.invoice.create({
    data: {
      vendorId, monthKey: "2026-07", invoiceNumber: `INV-${randomUUID()}`, monthlyFeeCents: input.totalCents,
      subtotalCents: input.totalCents, totalCents: input.totalCents, status: input.invoiceStatus ?? "issued",
    },
  });
  const transaction = await payment(vendorId, input.paidCents, "pending", { billingPurpose: "invoice_payment", invoiceId: invoice.id }, "invoice_payment");
  return { invoice, transaction, orderNumber: transaction.orderNumber! };
}

const notify = (orderNumber: string, tradeNo: string, amountCents = PRICE_CENTS, tradeStatus: "1" | "2" = "1") =>
  paymentWebhookRoute(payUniNotify({ orderNumber, tradeNo, amountCents, tradeStatus }));
const transactionOf = (id: string) => db.paymentTransaction.findUniqueOrThrow({ where: { id } });
const subscriptionStatus = async (id: string) => (await db.vendorSubscription.findUniqueOrThrow({ where: { id } })).status;
const workItems = (vendorId: string) => db.webhookEvent.findMany({ where: { vendorId, eventId: { startsWith: "manual:" } }, orderBy: { createdAt: "asc" } });
const errorAlerts = () => monitoring.captureOperationalError.mock.calls.filter((call) => call[2]?.level === "error");
const reconciliationOf = (event: { payload: Prisma.JsonValue }) => (event.payload as { reconciliation: Record<string, unknown> }).reconciliation;

/** A full or partial refund as the pipeline books it (PayUni refunds started here use the same hooks). */
function refund(transaction: { vendorId: string; orderNumber: string | null }, refundAmountCents: number, eventType: "refunded" | "partially_refunded" = "refunded") {
  return processPaymentWebhook(PaymentWebhookPayload.parse({
    provider: "payuni", eventId: `refund-${randomUUID()}`, eventType, vendorId: transaction.vendorId,
    orderNumber: transaction.orderNumber, refundAmountCents, currency: "TWD",
  }));
}

describe.each(SYNTHETIC_TRADE_NUMBER_KINDS)("a paid plan that was replaced by a later selection (F-1), %s trade numbers", (kind) => {
  beforeEach(() => { tradeNumberKind = kind; });

  async function replacedPlan() {
    const vendor = await createVendor();
    const [planA, planB] = [await createPlan(), await createPlan()];
    const older = await planSelection(vendor.id, planA, { status: "payment_superseded", ageMs: 40 * MINUTE });
    const newer = await planSelection(vendor.id, planB, { ageMs: 20 * MINUTE });
    return { vendor, planA, planB, older, newer };
  }

  it("keeps the money, activates nothing, and opens one work item and one alert, also when the callback repeats", async () => {
    const { vendor, older, newer } = await replacedPlan();
    const tradeNo = tradeNumber();

    expect((await notify(older.orderNumber, tradeNo)).status).toBe(200);
    expect((await notify(older.orderNumber, tradeNo)).status).toBe(200);

    expect(await transactionOf(older.transaction.id)).toMatchObject({ status: "paid", providerTradeNo: tradeNo, grossAmountCents: PRICE_CENTS });
    expect(await subscriptionStatus(older.subscription.id)).toBe("payment_superseded");
    expect(await subscriptionStatus(newer.subscription.id)).toBe("pending_payment");
    expect(await db.vendorUsageLimit.findUnique({ where: { vendorId: vendor.id } })).toBeNull();
    const items = await workItems(vendor.id);
    expect(items).toMatchObject([{ provider: "payuni", eventId: `manual:plan-superseded:${older.transaction.id}`, status: OPEN, vendorId: vendor.id }]);
    expect(reconciliationOf(items[0]!)).toMatchObject({ matchedTransaction: older.transaction.id, providerTradeNo: tradeNo, orderNumber: older.orderNumber });
    expect(errorAlerts()).toHaveLength(1);
    expect(errorAlerts()[0]![1]).toMatchObject({ source: "payment_webhook", webhookEventId: items[0]!.id });
  });

  it("records one work item when two deliveries of the callback arrive together", async () => {
    const { vendor, older } = await replacedPlan();
    const tradeNo = tradeNumber();

    const responses = await Promise.all([notify(older.orderNumber, tradeNo), notify(older.orderNumber, tradeNo)]);
    if (responses.some((response) => response.status !== 200)) expect((await notify(older.orderNumber, tradeNo)).status).toBe(200);

    expect(await workItems(vendor.id)).toHaveLength(1);
    expect(errorAlerts()).toHaveLength(1);
    expect((await transactionOf(older.transaction.id)).status).toBe("paid");
  });

  it("does the same when the callback itself finds the newer selection", async () => {
    const { vendor, older } = await replacedPlan();
    await db.vendorSubscription.update({ where: { id: older.subscription.id }, data: { status: "pending_payment" } });

    expect((await notify(older.orderNumber, tradeNumber())).status).toBe(200);

    expect(await subscriptionStatus(older.subscription.id)).toBe("payment_superseded");
    expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:plan-superseded:${older.transaction.id}`, status: OPEN }]);
    expect(errorAlerts()).toHaveLength(1);
  });

  it("closes the work item when the platform refunds the whole payment, and leaves it open after a partial refund", async () => {
    const { vendor, older, newer } = await replacedPlan();
    await notify(older.orderNumber, tradeNumber());

    await refund(older.transaction, 9_000, "partially_refunded");
    expect(await workItems(vendor.id)).toMatchObject([{ status: OPEN }]);
    await refund(older.transaction, 90_000);

    expect(await workItems(vendor.id)).toMatchObject([{ status: CLOSED }]);
    expect((await transactionOf(older.transaction.id)).status).toBe("refunded");
    expect(await subscriptionStatus(newer.subscription.id)).toBe("pending_payment");
  });

  it("lets platform finance close it only with a reason that fits collected money, and never reopens it", async () => {
    const { vendor, older } = await replacedPlan();
    const tradeNo = tradeNumber();
    await notify(older.orderNumber, tradeNo);
    const [item] = await workItems(vendor.id);
    const close = (reason: "provider_not_collected" | "duplicate_or_test" | "refunded_at_provider", note: string | null) =>
      closeManualReconciliationEvent({ webhookEventId: item!.id, actorId: "synthetic-finance", reason, note });

    await expect(close("provider_not_collected", "x")).resolves.toEqual({ status: "reason_not_allowed" });
    await expect(close("duplicate_or_test", "x")).resolves.toEqual({ status: "reason_not_allowed" });
    await expect(close("refunded_at_provider", null)).resolves.toEqual({ status: "note_required" });
    await expect(close("refunded_at_provider", "PayUni 退款編號 R-1")).resolves.toMatchObject({ status: "closed", transactionId: older.transaction.id });

    // A second paid event of the same trade (another event id) changes nothing.
    await processPaymentWebhook(PaymentWebhookPayload.parse({
      provider: "payuni", eventId: `replay-${randomUUID()}`, eventType: "paid", vendorId: vendor.id,
      orderNumber: older.orderNumber, providerTradeNo: tradeNo, grossAmountCents: PRICE_CENTS, currency: "TWD",
    }));
    expect(await workItems(vendor.id)).toMatchObject([{ status: CLOSED }]);
    expect(errorAlerts()).toHaveLength(1);
  });

  it("never activates another vendor's plan or files the work item under it", async () => {
    const { vendor, older } = await replacedPlan();
    const other = await createVendor();
    const foreign = await planSelection(other.id, await createPlan());
    await db.paymentTransaction.update({
      where: { id: older.transaction.id },
      data: { metadata: { billingPurpose: "platform_subscription_checkout", platformSubscriptionId: foreign.subscription.id, billingPlanId: foreign.subscription.planId } },
    });

    expect((await notify(older.orderNumber, tradeNumber())).status).toBe(500);

    expect(await subscriptionStatus(foreign.subscription.id)).toBe("pending_payment");
    expect((await transactionOf(older.transaction.id)).status).toBe("pending");
    expect(await workItems(vendor.id)).toEqual([]);
    expect(await workItems(other.id)).toEqual([]);
  });
});

describe.each(SYNTHETIC_TRADE_NUMBER_KINDS)("a plan payment that failed first and then succeeded (F-3), %s trade numbers", (kind) => {
  beforeEach(() => { tradeNumberKind = kind; });

  it("activates the plan like a first payment", async () => {
    const vendor = await createVendor();
    const plan = await createPlan();
    const selection = await planSelection(vendor.id, plan);

    expect((await notify(selection.orderNumber, tradeNumber(), PRICE_CENTS, "2")).status).toBe(200);
    expect(await subscriptionStatus(selection.subscription.id)).toBe("payment_failed");
    const tradeNo = tradeNumber();
    expect((await notify(selection.orderNumber, tradeNo)).status).toBe(200);

    expect(await transactionOf(selection.transaction.id)).toMatchObject({ status: "paid", providerTradeNo: tradeNo });
    expect(await subscriptionStatus(selection.subscription.id)).toBe("active");
    expect(await db.vendorUsageLimit.findUniqueOrThrow({ where: { vendorId: vendor.id } })).toMatchObject({ billingPlanId: plan.id, entitlementStatus: "active", streamMinutesLimit: 600 });
    expect(await workItems(vendor.id)).toEqual([]);
    expect(errorAlerts()).toEqual([]);
  });

  it.each(["pending_payment", "active"])("keeps the newer %s selection and opens a work item instead", async (newerStatus) => {
    const vendor = await createVendor();
    const failed = await planSelection(vendor.id, await createPlan(), { status: "payment_failed", transactionStatus: "failed", ageMs: 40 * MINUTE });
    const newer = await planSelection(vendor.id, await createPlan(), { status: newerStatus, transactionStatus: newerStatus === "active" ? "paid" : "pending", ageMs: 20 * MINUTE });

    expect((await notify(failed.orderNumber, tradeNumber())).status).toBe(200);

    expect((await transactionOf(failed.transaction.id)).status).toBe("paid");
    expect(await subscriptionStatus(failed.subscription.id)).toBe("payment_superseded");
    expect(await subscriptionStatus(newer.subscription.id)).toBe(newerStatus);
    expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:plan-superseded:${failed.transaction.id}`, status: OPEN }]);
    expect(errorAlerts()).toHaveLength(1);
  });

  it("does not undo a refund when a paid callback arrives again afterwards", async () => {
    const vendor = await createVendor();
    const selection = await planSelection(vendor.id, await createPlan());
    const tradeNo = tradeNumber();
    await notify(selection.orderNumber, tradeNo);
    await refund(selection.transaction, PRICE_CENTS);

    await processPaymentWebhook(PaymentWebhookPayload.parse({
      provider: "payuni", eventId: `replay-${randomUUID()}`, eventType: "paid", vendorId: vendor.id,
      orderNumber: selection.orderNumber, providerTradeNo: tradeNo, grossAmountCents: PRICE_CENTS, currency: "TWD",
    }));

    expect((await transactionOf(selection.transaction.id)).status).toBe("refunded");
    expect(await subscriptionStatus(selection.subscription.id)).toBe("payment_refunded");
    expect(await workItems(vendor.id)).toEqual([]);
  });
});

describe.each(SYNTHETIC_TRADE_NUMBER_KINDS)("a second collection for an order that is already paid (F-4), %s trade numbers", (kind) => {
  beforeEach(() => { tradeNumberKind = kind; });

  async function expectDuplicate(vendorId: string, transactionId: string, first: string, second: string, reportedAmountCents: number) {
    expect(await transactionOf(transactionId)).toMatchObject({ providerTradeNo: first });
    const items = await workItems(vendorId);
    expect(items).toMatchObject([{ eventId: `manual:duplicate-capture:${transactionId}:${second}`, status: OPEN, vendorId }]);
    expect(reconciliationOf(items[0]!)).toMatchObject({
      matchedTransaction: transactionId, bookedProviderTradeNo: first, providerTradeNo: second, reportedAmountCents,
    });
    expect(errorAlerts()).toHaveLength(1);
  }

  it("records a plan's second trade once and leaves the booked payment alone", async () => {
    const vendor = await createVendor();
    const selection = await planSelection(vendor.id, await createPlan());
    const [first, second] = [tradeNumber(), tradeNumber()];
    await notify(selection.orderNumber, first);
    const booked = await transactionOf(selection.transaction.id);

    expect((await notify(selection.orderNumber, second)).status).toBe(200);
    expect((await notify(selection.orderNumber, second)).status).toBe(200);

    expect(await transactionOf(selection.transaction.id)).toEqual(booked);
    await expectDuplicate(vendor.id, selection.transaction.id, first, second, PRICE_CENTS);
  });

  it("records an invoice's second trade although its amount differs", async () => {
    const vendor = await createVendor();
    const { invoice, transaction, orderNumber } = await invoicePayment(vendor.id, { totalCents: 50_000, paidCents: 50_000 });
    const [first, second] = [tradeNumber(), tradeNumber()];
    await notify(orderNumber, first, 50_000);

    expect((await notify(orderNumber, second, 40_000)).status).toBe(200);

    expect((await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).status).toBe("paid");
    await expectDuplicate(vendor.id, transaction.id, first, second, 40_000);
  });

  it("books one trade and records the other when both arrive together", async () => {
    const vendor = await createVendor();
    const selection = await planSelection(vendor.id, await createPlan());
    const trades = [tradeNumber(), tradeNumber()];

    const responses = await Promise.all(trades.map((tradeNo) => notify(selection.orderNumber, tradeNo)));
    // PayUni delivers again whatever was not acknowledged.
    for (const [index, response] of responses.entries()) {
      if (response.status !== 200) expect((await notify(selection.orderNumber, trades[index]!)).status).toBe(200);
    }

    const booked = (await transactionOf(selection.transaction.id)).providerTradeNo!;
    expect(trades).toContain(booked);
    await expectDuplicate(vendor.id, selection.transaction.id, booked, trades.find((tradeNo) => tradeNo !== booked)!, PRICE_CENTS);
    expect(await subscriptionStatus(selection.subscription.id)).toBe("active");
  });

  it("records a buyer order's second trade without touching the order or its stock", async () => {
    const vendor = await createVendor();
    const product = await db.product.create({
      data: { vendorId: vendor.id, name: "重複扣款商品", slug: `duplicate-${randomUUID()}`, priceCents: 2_000, currency: "TWD", inventory: 5, isActive: true, fulfillmentTypeConfirmed: true },
    });
    const orderNumber = generatePaymentOrderNumber();
    const checkoutIdempotencyKey = randomUUID();
    const transaction = await createReservedPaymentTransaction({
      vendorId: vendor.id, productId: product.id, checkoutIdempotencyKey,
      transactionData: {
        vendorId: vendor.id, checkoutIdempotencyKey, providerName: "payuni", orderNumber, paymentMode: "platform",
        grossAmountCents: 2_000, netAmountCents: 2_000, currency: "TWD", status: "pending", metadata: { productId: product.id },
      },
      createCommerceOrder: async (tx, created) => {
        await createCommerceOrderForCheckout(tx, {
          vendorId: vendor.id, productId: product.id, orderNumber, checkoutIdempotencyKey, paymentTransactionId: created.id,
          totalAmountCents: 2_000, currency: "TWD", buyer: { name: "合成買家", email: `buyer-${randomUUID()}@example.test`, phone: "0912345678" }, shipping: null,
        });
      },
    });
    const [first, second] = [tradeNumber(), tradeNumber()];
    await notify(orderNumber, first, 2_000);
    const snapshot = async () => ({
      order: await db.commerceOrder.findFirstOrThrow({ where: { vendorId: vendor.id } }),
      events: await db.commerceOrderEvent.count({ where: { vendorId: vendor.id } }),
      inventory: (await db.product.findUniqueOrThrow({ where: { id: product.id } })).inventory,
      emails: await db.emailDelivery.count({ where: { vendorId: vendor.id } }),
    });
    const before = await snapshot();
    expect(before.order.status).toBe("paid");

    expect((await notify(orderNumber, second, 2_000)).status).toBe(200);

    expect(await snapshot()).toEqual(before);
    await expectDuplicate(vendor.id, transaction.id, first, second, 2_000);
  });

  it("stays open when the platform refunds the booked trade: that returns the other money", async () => {
    const vendor = await createVendor();
    const selection = await planSelection(vendor.id, await createPlan());
    const [first, second] = [tradeNumber(), tradeNumber()];
    await notify(selection.orderNumber, first);
    await notify(selection.orderNumber, second);

    await refund(selection.transaction, PRICE_CENTS);

    expect(await workItems(vendor.id)).toMatchObject([{ status: OPEN }]);
  });

  it.each([["partially refunded", 9_000], ["fully refunded", PRICE_CENTS]])("records a second trade of a payment that was %s since", async (_label, refundedCents) => {
    const vendor = await createVendor();
    const selection = await planSelection(vendor.id, await createPlan());
    const [first, second] = [tradeNumber(), tradeNumber()];
    await notify(selection.orderNumber, first);
    await refund(selection.transaction, refundedCents, refundedCents === PRICE_CENTS ? "refunded" : "partially_refunded");
    const before = await transactionOf(selection.transaction.id);

    expect((await notify(selection.orderNumber, second)).status).toBe(200);

    expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:duplicate-capture:${selection.transaction.id}:${second}`, status: OPEN }]);
    expect(errorAlerts()).toHaveLength(1);
    expect(await transactionOf(selection.transaction.id)).toMatchObject({ status: before.status, providerTradeNo: first, refundedAmountCents: refundedCents });
  });

  it("puts a second trade the callback refuses (a payment type that is not allowed) on the queue as well", async () => {
    const vendor = await createVendor();
    const selection = await planSelection(vendor.id, await createPlan());
    const [first, second] = [tradeNumber(), tradeNumber()];
    await notify(selection.orderNumber, first);
    const refused = (tradeNo: string) => paymentWebhookRoute(payUniNotify({ orderNumber: selection.orderNumber, tradeNo, amountCents: PRICE_CENTS, paymentType: "2" }));

    // The booked trade itself needs no human; another trade is other money.
    await refused(first);
    expect(await workItems(vendor.id)).toEqual([]);
    await refused(second);

    const items = await workItems(vendor.id);
    expect(items).toMatchObject([{ status: OPEN, vendorId: vendor.id }]);
    expect(reconciliationOf(items[0]!)).toMatchObject({ providerTradeNo: second, matchedTransaction: selection.transaction.id });
    expect(await transactionOf(selection.transaction.id)).toMatchObject({ status: "paid", providerTradeNo: first });
  });

  it("keeps a signed refund notice of a trade nobody recorded as a failed event for a human", async () => {
    const vendor = await createVendor();
    const selection = await planSelection(vendor.id, await createPlan());
    const [first, unknown, closeNo] = [tradeNumber(), tradeNumber(), `CLOSE${randomUUID().slice(0, 8)}`];
    await notify(selection.orderNumber, first);

    const response = await paymentWebhookRoute(payUniRefundNotice({ orderNumber: selection.orderNumber, tradeNo: unknown, closeNo, refundAmountCents: PRICE_CENTS }));

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code: "order_ambiguous" });
    const failed = { provider_eventId: { provider: "payuni", eventId: closeNo } };
    expect(await db.webhookEvent.findUniqueOrThrow({ where: failed })).toMatchObject({ status: "failed" });
    expect(monitoring.captureOperationalError).toHaveBeenCalled();
    expect(await transactionOf(selection.transaction.id)).toMatchObject({ status: "paid", providerTradeNo: first, refundedAmountCents: 0 });
    expect(await subscriptionStatus(selection.subscription.id)).toBe("active");
    await db.webhookEvent.delete({ where: failed });
  });

  it("never books a refund of the second trade against the booked one", async () => {
    const vendor = await createVendor();
    const selection = await planSelection(vendor.id, await createPlan());
    const [first, second] = [tradeNumber(), tradeNumber()];
    await notify(selection.orderNumber, first);
    await notify(selection.orderNumber, second);

    await processPaymentWebhook(PaymentWebhookPayload.parse({
      provider: "payuni", eventId: `refund-${randomUUID()}`, eventType: "refunded", vendorId: vendor.id,
      orderNumber: selection.orderNumber, providerTradeNo: second, refundAmountCents: PRICE_CENTS, currency: "TWD",
    }));

    expect(await transactionOf(selection.transaction.id)).toMatchObject({ status: "paid", refundedAmountCents: 0 });
    expect(await subscriptionStatus(selection.subscription.id)).toBe("active");
    expect(await db.refundRecord.count({ where: { vendorId: vendor.id } })).toBe(0);
  });
});

describe.each(SYNTHETIC_TRADE_NUMBER_KINDS)("an invoice payment that does not match its invoice (F-6), %s trade numbers", (kind) => {
  beforeEach(() => { tradeNumberKind = kind; });

  it("records the money, leaves the invoice unpaid, and opens one work item and one alert", async () => {
    const vendor = await createVendor();
    const { invoice, transaction, orderNumber } = await invoicePayment(vendor.id, { totalCents: 60_000, paidCents: 50_000 });
    const tradeNo = tradeNumber();

    expect((await notify(orderNumber, tradeNo, 50_000)).status).toBe(200);
    expect((await notify(orderNumber, tradeNo, 50_000)).status).toBe(200);

    expect(await transactionOf(transaction.id)).toMatchObject({ status: "paid", grossAmountCents: 50_000 });
    expect(await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toMatchObject({ status: "issued", paidAt: null, totalCents: 60_000 });
    const items = await workItems(vendor.id);
    expect(items).toMatchObject([{ eventId: `manual:invoice-payment:${transaction.id}`, status: OPEN, vendorId: vendor.id }]);
    expect(reconciliationOf(items[0]!)).toMatchObject({ reason: "invoice_amount_mismatch", expectedAmountCents: 60_000, reportedAmountCents: 50_000, invoiceId: invoice.id });
    expect(errorAlerts()).toHaveLength(1);
  });

  it("can be refunded although the invoice was never paid, and the full refund closes the work item", async () => {
    const vendor = await createVendor();
    const { invoice, transaction, orderNumber } = await invoicePayment(vendor.id, { totalCents: 60_000, paidCents: 50_000 });
    await notify(orderNumber, tradeNumber(), 50_000);

    await refund(transaction, 20_000, "partially_refunded");
    await refund(transaction, 30_000);

    expect(await transactionOf(transaction.id)).toMatchObject({ status: "refunded", refundedAmountCents: 50_000 });
    expect((await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).status).toBe("issued");
    expect(await workItems(vendor.id)).toMatchObject([{ status: CLOSED }]);
  });

  /** The same trade reported as paid again under another event id. */
  const paidAgain = (vendorId: string, orderNumber: string, tradeNo: string, grossAmountCents: number) => processPaymentWebhook(PaymentWebhookPayload.parse({
    provider: "payuni", eventId: `replay-${randomUUID()}`, eventType: "paid", vendorId, orderNumber, providerTradeNo: tradeNo, grossAmountCents, currency: "TWD",
  }));

  it("never settles the invoice with that money later, when the invoice has the same amount by then and the callback repeats", async () => {
    const vendor = await createVendor();
    const { invoice, orderNumber } = await invoicePayment(vendor.id, { totalCents: 60_000, paidCents: 50_000 });
    const tradeNo = tradeNumber();
    await notify(orderNumber, tradeNo, 50_000);
    await db.invoice.update({ where: { id: invoice.id }, data: { totalCents: 50_000 } });

    await paidAgain(vendor.id, orderNumber, tradeNo, 50_000);

    expect(await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toMatchObject({ status: "issued", paidAt: null });
    expect(await workItems(vendor.id)).toHaveLength(1);
  });

  it("never settles a reissued invoice with a payment that was already given back", async () => {
    const vendor = await createVendor();
    const { invoice, transaction, orderNumber } = await invoicePayment(vendor.id, { totalCents: 50_000, paidCents: 50_000 });
    const tradeNo = tradeNumber();
    await notify(orderNumber, tradeNo, 50_000);
    await refund(transaction, 50_000);
    await db.invoice.update({ where: { id: invoice.id }, data: { status: "issued", paidAt: null } });

    await paidAgain(vendor.id, orderNumber, tradeNo, 50_000);

    expect(await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toMatchObject({ status: "issued", paidAt: null });
    expect(await workItems(vendor.id)).toEqual([]);
  });

  it("does not compare the amount of a failed callback", async () => {
    const vendor = await createVendor();
    const { transaction, orderNumber } = await invoicePayment(vendor.id, { totalCents: 60_000, paidCents: 50_000 });

    expect((await notify(orderNumber, tradeNumber(), 50_000, "2")).status).toBe(200);

    expect((await transactionOf(transaction.id)).status).toBe("failed");
    expect(await workItems(vendor.id)).toEqual([]);
  });

  it("records a second payment for an invoice another payment already settled, and refunding it leaves the invoice paid", async () => {
    const vendor = await createVendor();
    const { invoice, orderNumber } = await invoicePayment(vendor.id, { totalCents: 50_000, paidCents: 50_000 });
    const second = await payment(vendor.id, 50_000, "expired", { billingPurpose: "invoice_payment", invoiceId: invoice.id }, "invoice_payment");
    await notify(orderNumber, tradeNumber(), 50_000);
    expect(await workItems(vendor.id)).toEqual([]);

    expect((await notify(second.orderNumber!, tradeNumber(), 50_000)).status).toBe(200);
    expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:invoice-payment:${second.id}`, status: OPEN }]);
    await refund(second, 50_000);

    expect((await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).status).toBe("paid");
    expect(await workItems(vendor.id)).toMatchObject([{ status: CLOSED }]);
  });

  it("never settles another vendor's invoice", async () => {
    const [vendor, other] = [await createVendor(), await createVendor()];
    const foreign = await invoicePayment(other.id, { totalCents: 50_000, paidCents: 50_000 });
    const transaction = await payment(vendor.id, 50_000, "pending", { billingPurpose: "invoice_payment", invoiceId: foreign.invoice.id }, "invoice_payment");

    expect((await notify(transaction.orderNumber!, tradeNumber(), 50_000)).status).toBe(500);

    expect((await db.invoice.findUniqueOrThrow({ where: { id: foreign.invoice.id } })).status).toBe("issued");
    expect((await transactionOf(transaction.id)).status).toBe("pending");
  });
});

describe.each(SYNTHETIC_TRADE_NUMBER_KINDS)("the platform referral of a vendor whose replaced plan was paid (F-1), %s trade numbers", (kind) => {
  beforeEach(() => { tradeNumberKind = kind; });

  it("earns nothing for the replaced plan and still pays the referrer for the plan the vendor really buys", async () => {
    const { captureForTest, referrerId } = await referredVendor();
    const vendor = captureForTest.vendor;
    const older = captureForTest.older;
    await notify(older.orderNumber, tradeNumber());
    expect(await db.platformReferralCommission.count({ where: { vendorId: vendor.id } })).toBe(0);

    const { platformReferralVendorHasPaidPlan } = await import("@/lib/platform-referral");
    expect(await platformReferralVendorHasPaidPlan(db, vendor.id)).toBe(false);
    await notify(captureForTest.newer.orderNumber, tradeNumber());

    expect(await platformReferralVendorHasPaidPlan(db, vendor.id)).toBe(true);
    expect(await db.platformReferralCommission.findMany({ where: { vendorId: vendor.id } })).toMatchObject([
      { ownerUserId: referrerId, paymentTransactionId: captureForTest.newer.transaction.id, kind: "first_payment" },
    ]);
  });

  async function referredVendor() {
    const key = randomUUID();
    const referrer = await db.user.create({ data: { name: "合成推薦人", email: `referrer-${key}@example.test`, passwordHash: "synthetic" } });
    userIds.push(referrer.id);
    const code = await db.platformReferralCode.create({ data: { code: `st${key.slice(0, 8)}`, ownerUserId: referrer.id, commissionRateBps: 2_000 } });
    const vendor = await createVendor();
    const older = await planSelection(vendor.id, await createPlan(), { status: "payment_superseded", ageMs: 40 * MINUTE });
    const newer = await planSelection(vendor.id, await createPlan(), { ageMs: 20 * MINUTE });
    const click = await db.platformReferralClick.create({
      data: { referralCodeId: code.id, visitorId: key, landingPath: "/billing/plans", expiresAt: new Date(Date.now() + 24 * 60 * MINUTE) },
    });
    await db.platformReferralAttribution.create({
      data: { referralCodeId: code.id, clickId: click.id, subscriptionId: newer.subscription.id, ownerUserId: referrer.id, codeSnapshot: code.code, commissionRateBpsSnapshot: 2_000 },
    });
    return { captureForTest: { vendor, older, newer }, referrerId: referrer.id };
  }
});

// A21-14: a verified TradeNo names a trade; it is never taken for a card number and never guessed.
describe("the trade number of a collection the callback refuses on a paid order (A21-14)", () => {
  async function paidOrder(first: string) {
    const vendor = await createVendor();
    const selection = await planSelection(vendor.id, await createPlan());
    expect((await notify(selection.orderNumber, first)).status).toBe(200);
    expect(await transactionOf(selection.transaction.id)).toMatchObject({ status: "paid", providerTradeNo: first });
    return { vendor, transaction: selection.transaction, orderNumber: selection.orderNumber };
  }
  type Overrides = Partial<Parameters<typeof payUniNotify>[0]>;
  async function deliver(orderNumber: string, tradeNo: string, overrides: Overrides = { paymentType: "2" }) {
    const response = await paymentWebhookRoute(payUniNotify({ orderNumber, tradeNo, amountCents: PRICE_CENTS, ...overrides }));
    return { status: response.status, body: await response.json() as { code?: string } };
  }
  const reviewed = { status: 200, body: { ok: true, actionable: false, code: "manual_reconciliation" } };

  it.each([
    ["20 digits", () => syntheticTradeDigits(20)],
    ["19 digits", () => syntheticTradeDigits(19)],
    ["16 digits", () => syntheticTradeDigits(16)],
    ["12 digits", () => syntheticTradeDigits(12)],
    ["letters and digits", () => syntheticTradeNumber("alphanumeric")],
  ])("records a refused second trade of %s once, with its number, and a third one separately", async (_label, make) => {
    const [first, second, third] = [tradeNumber(make()), tradeNumber(make()), tradeNumber(make())];
    const { vendor, transaction, orderNumber } = await paidOrder(first);

    expect(await deliver(orderNumber, second)).toEqual(reviewed);
    expect(await deliver(orderNumber, second)).toEqual(reviewed);

    const items = await workItems(vendor.id);
    expect(items).toMatchObject([{ eventId: `manual:${second}:1:2`, status: OPEN, vendorId: vendor.id }]);
    expect(reconciliationOf(items[0]!)).toMatchObject({
      reason: "payment_type_not_allowed", providerTradeNo: second, bookedProviderTradeNo: first, orderNumber, matchedTransaction: transaction.id,
    });
    expect(errorAlerts().at(-1)![1]).toMatchObject({ operation: "manual_reconciliation", webhookEventId: items[0]!.id });

    expect(await deliver(orderNumber, third)).toEqual(reviewed);
    expect((await workItems(vendor.id)).map((item) => reconciliationOf(item).providerTradeNo)).toEqual([second, third]);
    expect(await transactionOf(transaction.id)).toMatchObject({ status: "paid", providerTradeNo: first });
  });

  it.each(SYNTHETIC_TRADE_NUMBER_KINDS)("records nothing for the booked %s trade when only the unsigned outer Status changed (RR-02)", async (kind) => {
    const first = tradeNumber(syntheticTradeNumber(kind));
    const { vendor, orderNumber } = await paidOrder(first);

    expect(await deliver(orderNumber, first, { outerStatus: "UNKNOWN" })).toMatchObject({ status: 200, body: { code: "already_processed" } });
    const payerReturn = await paymentWebhookRoute(payUniNotify({ orderNumber, tradeNo: first, amountCents: PRICE_CENTS, outerStatus: "UNKNOWN", source: "return" }));

    expect(payerReturn.status).toBe(303);
    expect(await workItems(vendor.id)).toEqual([]);
    expect(errorAlerts()).toEqual([]);
  });

  it.each([["a refused payment type", "2", "payment_type_not_allowed"], ["a card payment", "1", "trade_number_missing"]])(
    "never takes %s without a trade number for the booked trade", async (_label, paymentType, reason) => {
      const { vendor, transaction, orderNumber } = await paidOrder(tradeNumber());

      expect(await deliver(orderNumber, "", { paymentType })).toEqual(reviewed);
      expect(await deliver(orderNumber, "", { paymentType })).toEqual(reviewed);

      const items = await workItems(vendor.id);
      expect(items).toMatchObject([{ eventId: `manual:${orderNumber}:1:${paymentType}`, status: OPEN }]);
      expect(reconciliationOf(items[0]!)).toMatchObject({ reason, providerTradeNo: null, matchedTransaction: transaction.id });
      expect(errorAlerts().at(-1)![1]).toMatchObject({ operation: "manual_reconciliation", webhookEventId: items[0]!.id });
    });

  it("keeps trade numbers of another format apart, and still knows the booked one", async () => {
    const [first, second, third] = [tradeNumber("合成 1/1"), tradeNumber("合成 1/2"), tradeNumber("9".repeat(65))];
    const { vendor, orderNumber } = await paidOrder(first);

    expect(await deliver(orderNumber, first)).toMatchObject({ status: 200, body: { code: "already_processed" } });
    for (const tradeNo of [second, second, third]) expect(await deliver(orderNumber, tradeNo)).toEqual(reviewed);

    const items = await workItems(vendor.id);
    expect(items.map((item) => item.eventId)).toEqual([expect.stringMatching(/^manual:sha256-[0-9a-f]{64}:1:2$/u), expect.stringMatching(/^manual:sha256-[0-9a-f]{64}:1:2$/u)]);
    // The number as PayUni sent it stays readable for finance.
    expect(items.map((item) => (item.payload as { raw: { TradeNo: string } }).raw.TradeNo)).toEqual([second, third]);
  });

  it("closes only the records of the trade that is booked later", async () => {
    const vendor = await createVendor();
    const { orderNumber, transaction } = await planSelection(vendor.id, await createPlan());
    const [booked, other] = [tradeNumber(syntheticTradeDigits(20)), tradeNumber(syntheticTradeDigits(20))];
    for (const tradeNo of [booked, other, ""]) expect(await deliver(orderNumber, tradeNo)).toEqual(reviewed);
    // Before A21-14 a digits-only trade was recorded under the order number.
    const legacy = await db.webhookEvent.create({
      data: { provider: "payuni", eventId: `manual:${orderNumber}:1:3`, eventType: "manual_reconciliation", vendorId: vendor.id, status: OPEN, maxRetries: 0, payload: { raw: { TradeNo: booked }, reconciliation: { orderNumber } } },
    });

    expect((await notify(orderNumber, booked)).status).toBe(200);

    expect(await transactionOf(transaction.id)).toMatchObject({ status: "paid", providerTradeNo: booked });
    const statuses = new Map((await workItems(vendor.id)).map((item) => [item.eventId, item.status]));
    expect(statuses).toEqual(new Map([
      [`manual:${booked}:1:2`, CLOSED], [`manual:${other}:1:2`, OPEN], [`manual:${orderNumber}:1:2`, OPEN], [legacy.eventId, CLOSED],
    ]));
  });

  it("never closes another vendor's or another trade's record through an underscore (review MINOR-4)", async () => {
    const [vendor, other] = [await createVendor(), await createVendor()];
    const mine = await planSelection(vendor.id, await createPlan());
    const theirs = await planSelection(other.id, await createPlan());
    const key = randomUUID().slice(0, 8);
    const [booked, lookalike] = [tradeNumber(`A_${key}`), tradeNumber(`AX${key}`)];
    await deliver(theirs.orderNumber, lookalike, { paymentType: "2" });
    await deliver(mine.orderNumber, tradeNumber(`AY${key}`), { paymentType: "2" });
    await deliver(mine.orderNumber, booked, { paymentType: "2" });

    expect((await notify(mine.orderNumber, booked)).status).toBe(200);

    expect(await workItems(other.id)).toMatchObject([{ eventId: `manual:AX${key}:1:2`, status: OPEN }]);
    expect((await workItems(vendor.id)).map((item) => [item.eventId, item.status])).toEqual([[`manual:AY${key}:1:2`, OPEN], [`manual:A_${key}:1:2`, CLOSED]]);
  });
});
