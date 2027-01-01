import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { getDb } from "../src/lib/db";
import { createCommerceOrderForCheckout } from "../src/lib/commerce-orders";
import { calculateSettlement } from "../src/lib/billing";
import { PaymentWebhookPayload, processPaymentWebhook } from "../src/lib/payment-webhooks";
import { readMonthsWithoutSettlement } from "../src/lib/settlement-money";
import { main, readMissedSettlementPayments } from "./settlement-missed-payments";

const db = getDb();
const MONTH = "2026-07";

async function tenant(label: string, paymentMode = "platform") {
  const key = randomUUID();
  const plan = await db.billingPlan.create({ data: { name: `A2011 ${key}`, code: `a2011-scan-${key}`, monthlyPriceCents: 0, transactionFeeRateBps: 0, isActive: false } });
  const vendor = await db.vendor.create({ data: { name: `合成商家 ${label}`, slug: `a2011-scan-${key}`, email: `a2011-scan-${key}@example.test`,
    subscriptions: { create: { planId: plan.id, paymentMode, status: "active", startedAt: new Date("2026-01-01T00:00:00.000Z") } } } });
  const product = await db.product.create({ data: { vendorId: vendor.id, name: "合成商品", slug: `a2011-scan-${key}`, priceCents: 10_000, currency: "TWD", inventory: 100, isActive: true, fulfillmentTypeConfirmed: true } });
  return { vendor, product };
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

/** A real order payment booked now, through the payment pipeline, for a July payment time. */
async function sale(t: Tenant) {
  const orderNumber = `A2011-SCAN-${randomUUID()}`, checkoutIdempotencyKey = randomUUID();
  const payment = await db.$transaction(async (tx) => {
    const row = await tx.paymentTransaction.create({ data: {
      vendorId: t.vendor.id, purpose: "buyer_order", checkoutIdempotencyKey, providerName: "demo", orderNumber, paymentMode: "platform",
      grossAmountCents: 10_000, netAmountCents: 10_000, currency: "TWD", status: "pending", metadata: { productId: t.product.id },
    } });
    await createCommerceOrderForCheckout(tx, { vendorId: t.vendor.id, productId: t.product.id, orderNumber, checkoutIdempotencyKey, paymentTransactionId: row.id, totalAmountCents: 10_000, currency: "TWD",
      buyer: { name: "合成買家", email: "a2011-buyer@example.test", phone: "0912345678" }, shipping: null });
    return row;
  });
  await processPaymentWebhook(PaymentWebhookPayload.parse({ provider: "demo", eventId: `a2011-scan-${randomUUID()}`, eventType: "paid", vendorId: t.vendor.id, orderNumber,
    currency: "TWD", grossAmountCents: 10_000, gatewayFeeCents: 300, platformFeeCents: 100, occurredAt: "2026-07-31T15:00:00.000Z" }));
  return payment.id;
}

/** The locked July as the merchant's payments add up at this moment. */
async function lockJuly(t: Tenant) {
  const { grossRevenueCents, refundAmountCents } = await calculateSettlement(t.vendor.id, MONTH);
  return db.settlement.create({ data: { vendorId: t.vendor.id, monthKey: MONTH, status: "locked", lockedAt: new Date(), grossRevenueCents, refundAmountCents } });
}

/** One list of the report, for one merchant. */
const listOf = async (t: Tenant, list: "monthsWithoutSettlement" | "unpaidPlatformMonths" | "feeDifferences") =>
  ((await readMissedSettlementPayments(db))[list] as Array<{ vendorId: string }>).filter((item) => item.vendorId === t.vendor.id);

const reportOf = async (t: Tenant) => (await readMissedSettlementPayments(db)).items.filter((item) => item.vendorId === t.vendor.id);

describe("payments missed by a locked month (A20-11)", { timeout: 60_000 }, () => {
  it("lists only payments booked after the lock that no settlement holds, with what the merchant is owed", async () => {
    const t = await tenant("missed"), clean = await tenant("clean");
    await sale(t);
    await sale(clean);
    const july = await lockJuly(t);
    await lockJuly(clean);
    const late = await sale(t);
    // As booked today it joins the next open month, so nothing is missed.
    await expect(db.paymentTransaction.findUniqueOrThrow({ where: { id: late } })).resolves.toMatchObject({ settlementMonthKey: "2026-08" });
    await expect(reportOf(t)).resolves.toEqual([]);

    // As booked before A20-11: no month was stored.
    await db.paymentTransaction.update({ where: { id: late }, data: { settlementMonthKey: null } });
    // A refund booked since is deducted in its own month and changes nothing here.
    await db.paymentTransaction.update({ where: { id: late }, data: { status: "partially_refunded", refundedAmountCents: 4_000 } });
    await expect(reportOf(t)).resolves.toEqual([expect.objectContaining({
      settlementId: july.id, monthKey: MONTH, differenceCents: 10_000, explained: true, missedNetCents: 9_600,
      payments: [expect.objectContaining({ paymentTransactionId: late, grossAmountCents: 10_000, netAmountCents: 9_600 })],
    })]);
    await expect(reportOf(clean)).resolves.toEqual([]);
  });

  it("marks a difference the late payments do not explain, and writes nothing", async () => {
    const t = await tenant("unexplained");
    await sale(t);
    const july = await db.settlement.create({ data: { vendorId: t.vendor.id, monthKey: MONTH, status: "locked", lockedAt: new Date(), grossRevenueCents: 7_000 } });
    await expect(reportOf(t)).resolves.toEqual([expect.objectContaining({ settlementId: july.id, differenceCents: 3_000, explained: false, payments: [] })]);

    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await expect(main({ DATABASE_URL: process.env.DATABASE_URL })).resolves.toBe(1);
    expect(log.mock.calls[0]?.[0]).toContain('"databaseWrites": false');
    expect(log.mock.calls[0]?.[0]).not.toContain("a2011-buyer@example.test");
    log.mockRestore();
    await expect(db.settlement.findUniqueOrThrow({ where: { id: july.id } })).resolves.toEqual(july);
  });

  it("lists an ended month without a settlement, also for a merchant without a plan", async () => {
    const t = await tenant("no-settlement");
    await db.vendorSubscription.deleteMany({ where: { vendorId: t.vendor.id } });
    await sale(t);
    await sale(t);
    await expect(listOf(t, "monthsWithoutSettlement")).resolves.toEqual([
      { vendorId: t.vendor.id, monthKey: MONTH, collection: "platform", paymentCount: 2, grossAmountCents: 20_000, refundCount: 0, refundAmountCents: 0, carriedInCents: 0, courseShareReturnedCents: 0 },
    ]);
    const { rows } = await readMonthsWithoutSettlement(db, new Date("2026-10-15T00:00:00.000Z"));
    expect(rows.filter((row) => row.vendorId === t.vendor.id)).toEqual([
      { vendorId: t.vendor.id, vendorName: "合成商家 no-settlement", monthKey: MONTH, paymentCount: 2, grossAmountCents: 20_000, refundCount: 0, refundAmountCents: 0, carriedInCents: 0, courseShareReturnedCents: 0 },
    ]);
    // Three ended months only: not the current one, not an older one.
    for (const now of ["2026-07-31T23:59:59.999Z", "2026-11-01T00:00:00.000Z"]) {
      const other = await readMonthsWithoutSettlement(db, new Date(now));
      expect(other.rows.filter((row) => row.vendorId === t.vendor.id)).toEqual([]);
    }
    await db.settlement.create({ data: { vendorId: t.vendor.id, monthKey: MONTH } });
    await expect(listOf(t, "monthsWithoutSettlement")).resolves.toEqual([]);
    expect((await readMonthsWithoutSettlement(db, new Date("2026-08-01T00:00:00.000Z"))).rows.filter((row) => row.vendorId === t.vendor.id)).toEqual([]);
  });

  it("lists platform-collected money in a month that pays nothing out, and says who the plan says collected it", async () => {
    const t = await tenant("byo", "byo");
    await sale(t);
    const july = await db.settlement.create({ data: { vendorId: t.vendor.id, monthKey: MONTH, status: "locked", lockedAt: new Date(), grossRevenueCents: 10_000 } });
    await expect(listOf(t, "unpaidPlatformMonths")).resolves.toEqual([
      { vendorId: t.vendor.id, settlementId: july.id, monthKey: MONTH, lockedAt: july.lockedAt, collection: "merchant", platformNetCents: 9_600 },
    ]);
    await expect(listOf(t, "feeDifferences")).resolves.toEqual([]);
    // The merchant really collected it: nothing is owed.
    await db.paymentTransaction.updateMany({ where: { vendorId: t.vendor.id }, data: { paymentMode: "byo" } });
    await expect(listOf(t, "unpaidPlatformMonths")).resolves.toEqual([]);
    // A missed payment of a merchant-collected month is not owed either (review NIT-1).
    await db.settlement.update({ where: { id: july.id }, data: { grossRevenueCents: 0, lockedAt: new Date(0) } });
    await expect(reportOf(t)).resolves.toEqual([expect.objectContaining({ collection: "merchant", differenceCents: 10_000, missedNetCents: 0 })]);
  });

  it("lists a locked month whose payment fee changed after the lock, with what is owed", async () => {
    const t = await tenant("fee");
    const payment = await sale(t);
    const july = await db.settlement.create({ data: { vendorId: t.vendor.id, monthKey: MONTH, status: "locked", lockedAt: new Date(), grossRevenueCents: 10_000, payoutableAmountCents: 9_600 } });
    await expect(listOf(t, "feeDifferences")).resolves.toEqual([]);
    await db.paymentTransaction.update({ where: { id: payment }, data: { gatewayFeeCents: 250 } });
    await expect(listOf(t, "feeDifferences")).resolves.toEqual([
      { vendorId: t.vendor.id, settlementId: july.id, monthKey: MONTH, lockedAt: july.lockedAt, collection: "platform", owedToMerchantCents: 50 },
    ]);
    await expect(reportOf(t)).resolves.toEqual([]);
    await expect(listOf(t, "unpaidPlatformMonths")).resolves.toEqual([]);
  });

  it("is blocked without an injected database", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(main({})).resolves.toBe(2);
    error.mockRestore();
  });
});
