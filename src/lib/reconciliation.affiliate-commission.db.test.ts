import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createCommerceOrderForCheckout } from "@/lib/commerce-orders";
import { getDb } from "@/lib/db";
import { createReservedPaymentTransaction } from "@/lib/inventory-reservations";
import { freezeMerchantAffiliateCheckout } from "@/lib/merchant-affiliate-policy-service";
import { PAYMENT_OVERSOLD_METADATA_KEY } from "@/lib/payment-webhook-manual-reconciliation";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { reconcileWebhookEvent } from "@/lib/reconciliation";

// A20-04: the check used to fail for every paid order with a referral code and
// no commission, also where the rules say that none is owed.
const db = getDb();
const PRICE = 10_000;

beforeEach(() => { vi.stubEnv("CSRF_SECRET", "synthetic-reconciliation-db-test-secret-0123456789"); });
afterEach(() => { vi.unstubAllEnvs(); });

async function tenant(commissionRateBps: number) {
  const key = randomUUID();
  const vendor = await db.vendor.create({ data: { name: "Synthetic shop", slug: `a20-recon-${key}`, email: `a20-recon-${key}@example.test` } });
  const affiliate = await db.affiliate.create({ data: { vendorId: vendor.id, name: "Synthetic promoter", code: `A20R-${key}`.toUpperCase(), commissionRateBps } });
  return { vendor, affiliate };
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

/** `course`: rate frozen in the payment metadata. `legacy`: no snapshot, rate read at payment time. */
function checkout(t: Tenant, kind: "course" | "legacy" | "goods") {
  if (kind === "goods") return goodsCheckout(t);
  return db.paymentTransaction.create({
    data: {
      vendorId: t.vendor.id, purpose: "buyer_order", providerName: "demo", orderNumber: `A20R-${randomUUID()}`, currency: "TWD", status: "pending", grossAmountCents: PRICE, netAmountCents: PRICE,
      metadata: { referralCode: t.affiliate.code, ...(kind === "course" ? { affiliateCommissionSnapshot: { affiliateId: t.affiliate.id, commissionRateBps: t.affiliate.commissionRateBps } } : {}) },
    },
  });
}

/** Goods-only order: the terms are frozen in `MerchantAffiliateCheckoutSnapshot`. */
async function goodsCheckout(t: Tenant) {
  const key = randomUUID();
  const product = await db.product.create({
    data: { vendorId: t.vendor.id, name: "Synthetic physical", slug: key, priceCents: PRICE, currency: "TWD", inventory: 5, isActive: true, fulfillmentTypeConfirmed: true, commerceDomain: "merchant", fulfillmentType: "physical" },
  });
  return createReservedPaymentTransaction({
    vendorId: t.vendor.id, productId: product.id, checkoutIdempotencyKey: key,
    transactionData: { vendorId: t.vendor.id, purpose: "buyer_order", providerName: "demo", orderNumber: key, checkoutIdempotencyKey: key, grossAmountCents: PRICE, netAmountCents: PRICE, currency: "TWD", status: "pending", metadata: { productId: product.id, referralCode: t.affiliate.code } },
    createCommerceOrder: async (tx, payment) => {
      const order = await createCommerceOrderForCheckout(tx, {
        vendorId: t.vendor.id, productId: product.id, orderNumber: key, checkoutIdempotencyKey: key, paymentTransactionId: payment.id, totalAmountCents: PRICE, currency: "TWD",
        buyer: { name: "Synthetic buyer", email: "buyer@example.test", phone: "0912345678" },
        shipping: { recipientName: "Synthetic buyer", phone: "0912345678", countryCode: "TW", postalCode: "100", administrativeArea: "台北市", locality: "中正區", addressLine1: "合成測試路 1 號" },
      });
      await freezeMerchantAffiliateCheckout(tx, { vendorId: t.vendor.id, orderId: order.id, transactionId: payment.id, affiliateId: t.affiliate.id, referralCode: t.affiliate.code });
    },
  });
}

type Payment = Awaited<ReturnType<typeof checkout>>;

function payload(payment: Payment, event: Record<string, unknown>) {
  return PaymentWebhookPayload.parse({ provider: "demo", eventId: `a20r-${randomUUID()}`, vendorId: payment.vendorId, orderNumber: payment.orderNumber, currency: "TWD", ...event });
}

/** The commission check of the paid event; `process: false` stands for a callback that booked nothing. */
async function check(payment: Payment, options: { process?: boolean } = {}) {
  const paid = payload(payment, { eventType: "paid", grossAmountCents: PRICE });
  if (options.process !== false) await processPaymentWebhook(paid);
  const event = await db.webhookEvent.create({
    data: { vendorId: payment.vendorId, provider: "demo", eventId: paid.eventId, eventType: "paid", status: "processed", processedAt: new Date(), payload: JSON.parse(JSON.stringify({ normalized: paid })) },
  });
  const run = async () => (await reconcileWebhookEvent(event)).find((item) => item.key === "affiliate_commission");
  return { event, run, result: await run() };
}

describe("affiliate commission reconciliation: only a missing commission that is owed fails (A20-04)", { timeout: 60_000 }, () => {
  it.each(["course", "legacy", "goods"] as const)("passes a 0%% promoter’s %s order without a commission", async (kind) => {
    const t = await tenant(0);
    const payment = await checkout(t, kind);
    const { run, result } = await check(payment);
    await expect(db.affiliateCommission.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(0);
    expect(result).toMatchObject({ status: "pass", expected: "none", actual: "none" });
    expect(result?.detail).toContain("0 元");
    if (kind === "legacy") return;
    // The frozen rate decides: raising the promoter's rate later owes nothing.
    await db.affiliate.update({ where: { id: t.affiliate.id }, data: { commissionRateBps: 1_000 } });
    await expect(run()).resolves.toMatchObject({ status: "pass" });
  });

  it.each(["course", "legacy", "goods"] as const)("passes a booked %s commission and fails when it is missing", async (kind) => {
    const t = await tenant(1_000);
    await expect(check(await checkout(t, kind))).resolves.toMatchObject({ result: { status: "pass", expected: t.affiliate.code, actual: t.affiliate.code } });
    await expect(check(await checkout(t, kind), { process: false })).resolves.toMatchObject({ result: { status: "fail", expected: t.affiliate.code, actual: "missing" } });
  });

  it.each(["course", "legacy"] as const)("passes a %s order of a promoter who was already deactivated when it was paid", async (kind) => {
    const t = await tenant(1_000);
    const payment = await checkout(t, kind);
    await db.affiliate.update({ where: { id: t.affiliate.id }, data: { isActive: false } });
    const { run, result } = await check(payment);
    expect(result).toMatchObject({ status: "pass", expected: "none" });
    expect(result?.detail).toContain("停用");
    // Changed after the payment: what applied then can no longer be told, so it is neither a pass nor a failure.
    await db.affiliate.update({ where: { id: t.affiliate.id }, data: { isActive: true } });
    await expect(run()).resolves.toMatchObject({ status: "warning", actual: "missing" });
  });

  it("still pays, and expects, a goods commission frozen before the promoter was deactivated", async () => {
    const t = await tenant(1_000);
    const [paid, missing] = [await checkout(t, "goods"), await checkout(t, "goods")];
    await db.affiliate.update({ where: { id: t.affiliate.id }, data: { isActive: false } });
    await expect(check(paid)).resolves.toMatchObject({ result: { status: "pass", actual: t.affiliate.code } });
    await expect(check(missing, { process: false })).resolves.toMatchObject({ result: { status: "fail" } });
  });

  it("expects no commission for an oversold payment, or one already refunded when the paid event came", async () => {
    const t = await tenant(1_000);
    const oversold = await checkout(t, "course");
    await db.paymentTransaction.update({ where: { id: oversold.id }, data: { status: "paid", metadata: { ...(oversold.metadata as object), [PAYMENT_OVERSOLD_METADATA_KEY]: { cause: "insufficient" } } } });
    await expect(check(oversold, { process: false })).resolves.toMatchObject({ result: { status: "pass", expected: "none" } });

    const refunded = await checkout(t, "course");
    await db.paymentTransaction.update({ where: { id: refunded.id }, data: { status: "refunded", refundedAmountCents: PRICE } });
    // Clearly before the paid notice: created in the same millisecond, the order could not be told.
    await db.refundRecord.create({ data: { vendorId: t.vendor.id, paymentTransactionId: refunded.id, monthKey: "2099-07", refundAmountCents: PRICE, reason: "synthetic", createdAt: new Date(Date.now() - 1_000) } });
    await expect(check(refunded, { process: false })).resolves.toMatchObject({ result: { status: "pass", expected: "none" } });
  });

  // A20-04 n-1: the check repeats the booking's conditions, so both are run on the same facts.
  it.each(["course", "legacy", "goods"] as const)("excuses a missing %s commission exactly when the real booking makes none", async (kind) => {
    for (const rateBps of [0, 1, 1_000]) {
      for (const state of ["active", "deactivated", "already refunded"] as const) {
        const prepared = async () => {
          const t = await tenant(rateBps);
          const payment = await checkout(t, kind);
          if (state === "deactivated") await db.affiliate.update({ where: { id: t.affiliate.id }, data: { isActive: false } });
          if (state === "already refunded") {
            await db.refundRecord.create({ data: { vendorId: t.vendor.id, paymentTransactionId: payment.id, monthKey: "2099-07", refundAmountCents: PRICE, reason: "synthetic", createdAt: new Date(Date.now() - 1_000) } });
          }
          return { t, payment };
        };
        // Goods orders are booked from their frozen terms; a refund before the paid event is not part of them.
        if (kind === "goods" && state === "already refunded") continue;
        const booked = await prepared();
        await processPaymentWebhook(payload(booked.payment, { eventType: "paid", grossAmountCents: PRICE }));
        const isBooked = await db.affiliateCommission.count({ where: { vendorId: booked.t.vendor.id } }) > 0;
        const missing = await prepared();
        // The goods calculation is written with the commission; a missing one is always an error.
        const status = kind === "goods" || isBooked ? "fail" : "pass";
        expect({ rateBps, state, status: (await check(missing.payment, { process: false })).result?.status }).toEqual({ rateBps, state, status });
      }
    }
  });

  it("does not excuse a missing commission because of a refund that came after the payment", async () => {
    const t = await tenant(1_000);
    const payment = await checkout(t, "course");
    const { run } = await check(payment, { process: false });
    await db.refundRecord.create({ data: { vendorId: t.vendor.id, paymentTransactionId: payment.id, monthKey: "2099-07", refundAmountCents: 100, reason: "synthetic" } });
    await expect(run()).resolves.toMatchObject({ status: "fail" });
  });

  it.each(["refund", "deactivation"] as const)("judges a later paid notice by the first processed one, so a %s in between excuses nothing (m-4)", async (change) => {
    const t = await tenant(1_000);
    const payment = await checkout(t, "course");
    const first = await check(payment, { process: false });
    expect(first.result).toMatchObject({ status: "fail" });
    if (change === "refund") await db.refundRecord.create({ data: { vendorId: t.vendor.id, paymentTransactionId: payment.id, monthKey: "2099-07", refundAmountCents: PRICE, reason: "synthetic" } });
    else await db.affiliate.update({ where: { id: t.affiliate.id }, data: { isActive: false } });
    const expected = change === "refund" ? "fail" : "warning";
    await expect(check(payment, { process: false })).resolves.toMatchObject({ result: { status: expected } });
    await expect(first.run()).resolves.toMatchObject({ status: expected });
  });

  it("cannot tell, instead of passing or failing, while no paid notice was processed (m-4)", async () => {
    const t = await tenant(1_000);
    const payment = await checkout(t, "course");
    // Another merchant's and another provider's processed notices of the same order number prove nothing here.
    const other = await tenant(1_000);
    await check({ ...payment, vendorId: other.vendor.id }, { process: false });
    const { event } = await check(payment, { process: false });
    await db.webhookEvent.create({ data: { vendorId: t.vendor.id, provider: "payuni", eventId: `a20r-${randomUUID()}`, eventType: "paid", status: "processed", processedAt: new Date(0), payload: event.payload as object } });
    const failed = await db.webhookEvent.update({ where: { id: event.id }, data: { status: "failed", processedAt: null } });
    const [result] = (await reconcileWebhookEvent(failed)).filter((item) => item.key === "affiliate_commission");
    expect(result).toMatchObject({ status: "warning", actual: "missing" });
    // Terms frozen at checkout need no time to judge.
    const free = await tenant(0);
    const freePayment = await checkout(free, "course");
    const { event: freeEvent } = await check(freePayment, { process: false });
    const freeFailed = await db.webhookEvent.update({ where: { id: freeEvent.id }, data: { status: "failed", processedAt: null } });
    expect((await reconcileWebhookEvent(freeFailed)).find((item) => item.key === "affiliate_commission")).toMatchObject({ status: "pass" });
  });

  it("never reads another merchant's promoter", async () => {
    const t = await tenant(1_000);
    const other = await tenant(0);
    const payment = await checkout(t, "legacy");
    await db.paymentTransaction.update({ where: { id: payment.id }, data: { metadata: { referralCode: other.affiliate.code } } });
    await expect(check(payment, { process: false })).resolves.toMatchObject({ result: { status: "warning", expected: other.affiliate.code, actual: "missing" } });
  });
});
