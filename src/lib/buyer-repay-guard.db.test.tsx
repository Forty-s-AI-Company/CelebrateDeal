import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// PAY-09 against PostgreSQL with two tenants: the real reservation, expiry job
// and buyer grants decide what the real buyer pages offer. Only the cookie jar
// is synthetic; every vendor, buyer, order and payment row is synthetic.
const jar = vi.hoisted(() => ({ cookies: [] as Array<{ name: string; value: string }> }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => <input type="hidden" name="_csrf" value="csrf-synthetic" /> }));
vi.mock("next/headers", () => ({ cookies: vi.fn(async () => ({ getAll: () => jar.cookies, get: () => undefined })) }));

// The real button, with the order it hands to the checkout page made visible.
vi.mock("@/components/repurchase-button", async (importOriginal) => {
  const { RepurchaseButton } = await importOriginal<typeof import("@/components/repurchase-button")>();
  return { RepurchaseButton: (props: Parameters<typeof RepurchaseButton>[0]) =>
    <span data-hands-over={props.order ? Object.values(props.order).join("|") : "nothing"}><RepurchaseButton {...props} /></span> };
});

import { POST as recoverCheckout } from "@/app/api/payments/checkout/recovery/route";
import PaymentResultPage from "@/app/checkout/result/page";
import BuyerOrderDetailPage from "@/app/support/orders/[grantId]/page";
import BuyerOrdersPage from "@/app/support/orders/page";
import BuyerSupportRequestsPage from "@/app/support/requests/page";
import { loadBuyerRepayDecisions, REPAY_CONFIRMATION_WINDOW_MS } from "@/lib/buyer-repay-guard";
import { issueBuyerSupportGrant } from "@/lib/buyer-support-access";
import { createCommerceOrderForCheckout } from "@/lib/commerce-orders";
import { getDb } from "@/lib/db";
import { PAID_WEBHOOK_HOLD_MS } from "@/lib/inventory-paid-webhook-hold";
import { createReservedPaymentTransaction, INVENTORY_RESERVATION_TTL_MS, releaseExpiredInventoryReservations } from "@/lib/inventory-reservations";
import { MANUAL_RECONCILIATION_EVENT_TYPE, MANUAL_RECONCILIATION_STATUS } from "@/lib/payment-webhook-manual-reconciliation";

const db = getDb();
const MINUTE = 60_000;
const PRICE_CENTS = 1_500;
const CONFIRMING = "正在確認付款結果，請先不要重複付款";
const UNPROVEN = "正在確認付款結果，若已完成付款請不要重複付款";
const REPURCHASE = "我確定還沒付款，重新購買";
const RETRY = "回到商品重新嘗試付款";
const vendorIds: string[] = [];
const eventIds: string[] = [];

afterEach(async () => {
  jar.cookies = [];
  await db.webhookEvent.deleteMany({ where: { OR: [{ id: { in: eventIds.splice(0) } }, { vendorId: { in: vendorIds } }] } });
  await db.vendor.deleteMany({ where: { id: { in: vendorIds.splice(0) } } });
});
afterAll(async () => { await db.$disconnect(); });

/** A PayUni checkout of a new tenant whose reservation the real job released `releasedAgoMs` ago. */
async function expiredCheckout(label: string, releasedAgoMs: number, options: {
  /** Checkout age when the reservation is released; just past its deadline by default. */
  heldForMs?: number;
  /** Runs before the release job, for example to store a notification. */
  beforeRelease?: (order: { orderNumber: string }) => Promise<unknown>;
} = {}) {
  const key = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `PAY-09 ${label}`, slug: `repay-${key}`, email: `repay-${key}@example.test` } });
  vendorIds.push(vendor.id);
  const product = await db.product.create({
    data: { vendorId: vendor.id, name: "合成商品", slug: `repay-product-${key}`, priceCents: PRICE_CENTS, currency: "TWD", inventory: 3, isActive: true, fulfillmentTypeConfirmed: true },
  });
  const releasedAt = new Date(Date.now() - releasedAgoMs);
  const checkedOutAt = new Date(releasedAt.getTime() - (options.heldForMs ?? INVENTORY_RESERVATION_TTL_MS + MINUTE));
  const orderNumber = `REPAY-${key}`;
  let orderId = "";
  const payment = await createReservedPaymentTransaction({
    vendorId: vendor.id, productId: product.id, checkoutIdempotencyKey: key,
    now: checkedOutAt,
    transactionData: {
      createdAt: checkedOutAt,
      vendorId: vendor.id, checkoutIdempotencyKey: key, providerName: "payuni", orderNumber,
      grossAmountCents: PRICE_CENTS, netAmountCents: PRICE_CENTS, currency: "TWD", status: "pending", metadata: { productId: product.id },
    },
    createCommerceOrder: async (tx, created) => {
      orderId = (await createCommerceOrderForCheckout(tx, {
        vendorId: vendor.id, productId: product.id, orderNumber, checkoutIdempotencyKey: key, paymentTransactionId: created.id,
        totalAmountCents: PRICE_CENTS, currency: "TWD", buyer: { name: "合成買家", email: "repay-buyer@example.test", phone: "0912345678" }, shipping: null,
      })).id;
    },
  });
  await options.beforeRelease?.({ orderNumber });
  await releaseExpiredInventoryReservations(500, releasedAt);
  expect((await db.commerceOrder.findUniqueOrThrow({ where: { id: orderId } })).status).toBe("expired");
  const cookie = await issueBuyerSupportGrant(db, { request: new Request("https://buyer.example.test/"), vendorId: vendor.id, orderId });
  const grant = await db.buyerSupportOrderGrant.findUniqueOrThrow({ where: { vendorId_orderId: { vendorId: vendor.id, orderId } } });
  return { key, vendor, product, paymentId: payment.id, orderNumber, orderId, cookie: { name: cookie.name, value: cookie.value }, grantId: grant.id };
}
type Checkout = Awaited<ReturnType<typeof expiredCheckout>>;

async function decision(checkout: Checkout, now = new Date(), vendorId = checkout.vendor.id) {
  return (await repayOf(checkout, now, vendorId))?.decision;
}

async function repayOf(checkout: Checkout, now = new Date(), vendorId = checkout.vendor.id) {
  return (await loadBuyerRepayDecisions(db, [{ id: checkout.orderId, vendorId, status: "expired" }], now)).get(checkout.orderId);
}

/** What a verified paid notification looks like while its processing is being retried: no vendor yet. */
async function waitingPaidNotification(checkout: { orderNumber: string }, overrides: { status?: string; createdAt?: Date; updatedAt?: Date } = {}) {
  const event = await db.webhookEvent.create({
    data: {
      provider: "payuni", eventId: `repay-${randomUUID()}`, eventType: "paid", status: "failed",
      payload: { normalized: { provider: "payuni", eventId: "synthetic", eventType: "paid", orderNumber: checkout.orderNumber, grossAmountCents: PRICE_CENTS, currency: "TWD" } },
      ...overrides,
    },
  });
  eventIds.push(event.id);
  return event;
}

async function manualRecord(vendorId: string, paymentId: string, reason: string) {
  const event = await db.webhookEvent.create({
    data: {
      vendorId, provider: "payuni", eventId: `manual:${randomUUID()}`, eventType: MANUAL_RECONCILIATION_EVENT_TYPE,
      status: MANUAL_RECONCILIATION_STATUS, maxRetries: 0, payload: { reconciliation: { reason, matchedTransaction: paymentId } },
    },
  });
  eventIds.push(event.id);
}

async function buyerPages(checkout: Checkout) {
  jar.cookies = [checkout.cookie];
  return {
    result: renderToStaticMarkup(await PaymentResultPage({ searchParams: Promise.resolve({ payment: "updated" }) })),
    orders: renderToStaticMarkup(await BuyerOrdersPage()),
    detail: renderToStaticMarkup(await BuyerOrderDetailPage({ params: Promise.resolve({ grantId: checkout.grantId }) })),
    requests: renderToStaticMarkup(await BuyerSupportRequestsPage({})),
  };
}

describe("buyer repay guard (PostgreSQL)", { timeout: 60_000 }, () => {
  it("asks a buyer to wait on every page right after the expiry job ran, and offers the payment after the window", async () => {
    const recent = await expiredCheckout("recent", MINUTE);
    const old = await expiredCheckout("old", REPAY_CONFIRMATION_WINDOW_MS + 5 * MINUTE);

    const waiting = await buyerPages(recent);
    for (const html of Object.values(waiting)) {
      expect(html).toContain(UNPROVEN);
      expect(html).toContain(REPURCHASE);
      expect(html).toContain(">付款結果確認中</span>");
      expect(html).not.toContain(">付款逾期</span>");
      // Each page hands over this very order, so the checkout page does not ask again (A21-06 review m-4).
      expect(html).toContain(`data-hands-over="${recent.vendor.id}|${recent.product.id}|${recent.key}"`);
    }
    for (const html of [waiting.result, waiting.orders, waiting.detail]) expect(html).toContain('href="/support/requests"');
    expect(waiting.result).not.toContain(RETRY);
    expect(waiting.result).not.toContain(`/checkout/${recent.vendor.id}/${recent.product.id}`);

    const later = await buyerPages(old);
    for (const html of Object.values(later)) for (const text of [CONFIRMING, UNPROVEN, REPURCHASE]) expect(html).not.toContain(text);
    expect(later.result).toContain(`href="/checkout/${old.vendor.id}/${old.product.id}"`);
    expect(later.result).toContain("若你已完成付款，請先聯絡我們確認，不要重複付款。");
  });

  it("counts the window from the stored release", async () => {
    const checkout = await expiredCheckout("boundary", MINUTE);
    const { releasedAt } = await db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: checkout.paymentId } });
    expect(await decision(checkout, new Date(releasedAt!.getTime() + REPAY_CONFIRMATION_WINDOW_MS - 1))).toBe("confirming_window");
    expect(await decision(checkout, new Date(releasedAt!.getTime() + REPAY_CONFIRMATION_WINDOW_MS))).toBe("retry");
  });

  it("keeps one tenant's order waiting for its paid notification without touching the other tenant's", async () => {
    const past = REPAY_CONFIRMATION_WINDOW_MS + 5 * MINUTE;
    const a = await expiredCheckout("a", past);
    const b = await expiredCheckout("b", past);
    const event = await waitingPaidNotification(a);

    expect(await decision(a)).toBe("confirming_evidence");
    expect(await decision(b)).toBe("retry");
    for (const html of Object.values(await buyerPages(a))) {
      expect(html).toContain(CONFIRMING);
      expect(html).not.toContain("重新購買");
    }
    expect((await buyerPages(b)).result).toContain(RETRY);

    await db.webhookEvent.update({ where: { id: event.id }, data: { status: "processed" } });
    expect(await decision(a)).toBe("retry");
  });

  it.each(["exhausted", "received"])("still treats a paid notification left %s as evidence after the 72-hour stock hold released the order (review M-2)", async (status) => {
    const hour = 60 * MINUTE;
    const lastChange = new Date(Date.now() - PAID_WEBHOOK_HOLD_MS - hour);
    const store = (order: { orderNumber: string }) => waitingPaidNotification(order, { status, createdAt: lastChange, updatedAt: lastChange });
    // The release job still gives the stock back once the event sat for 72 hours: expiredCheckout asserts `expired`.
    const a = await expiredCheckout("a", MINUTE, { heldForMs: PAID_WEBHOOK_HOLD_MS + 2 * hour, beforeRelease: store });
    const b = await expiredCheckout("b", MINUTE);
    const repay = { decision: "confirming_evidence", repurchaseHref: null };
    expect(await repayOf(a)).toEqual(repay);
    expect(await repayOf(a, new Date(Date.now() + 2 * REPAY_CONFIRMATION_WINDOW_MS))).toEqual(repay);
    for (const html of Object.values(await buyerPages(a))) {
      expect(html).toContain(CONFIRMING);
      expect(html).not.toContain("重新購買");
      expect(html).not.toContain(RETRY);
    }
    expect((await repayOf(b))?.decision).toBe("confirming_window");
  });

  it("answers the checkout entry from the stored order: allowed, withdrawn on evidence, finished once paid, unknown to another tenant (review m-5)", async () => {
    const a = await expiredCheckout("a", MINUTE);
    const b = await expiredCheckout("b", MINUTE);
    const ask = async (vendorId: string, productId: string, idempotencyKey: string) => {
      const response = await recoverCheckout(new Request("https://app.example.test/api/payments/checkout/recovery", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://app.example.test", "x-celebratedeal-client": "web" },
        body: JSON.stringify({ vendorId, productId, idempotencyKey }),
      }));
      return { status: response.status, body: await response.json() };
    };
    const own = () => ask(a.vendor.id, a.product.id, a.key);
    expect(await own()).toMatchObject({ status: 409, body: { code: "PAYMENT_CONFIRMING", repurchaseAllowed: true } });

    await waitingPaidNotification(a);
    expect(await own()).toMatchObject({ status: 409, body: { code: "PAYMENT_CONFIRMING", repurchaseAllowed: false } });
    expect(await ask(b.vendor.id, b.product.id, b.key)).toMatchObject({ status: 409, body: { repurchaseAllowed: true } });

    // Booked meanwhile: no code and no permission, so the entry may not start a new order.
    await db.$transaction([
      db.paymentTransaction.update({ where: { id: a.paymentId }, data: { status: "paid" } }),
      db.commerceOrder.update({ where: { id: a.orderId }, data: { status: "paid", paidAt: new Date(), paidAmountCents: PRICE_CENTS } }),
    ]);
    expect(await own()).toEqual({ status: 409, body: { error: "Checkout request already finished" } });
    expect((await ask(b.vendor.id, a.product.id, a.key)).status).toBe(404);
  });

  it("follows only the order's own vendor for collections finance must reconcile", async () => {
    const past = REPAY_CONFIRMATION_WINDOW_MS + 5 * MINUTE;
    const a = await expiredCheckout("a", past);
    const b = await expiredCheckout("b", past);
    // A record of vendor B that names vendor A's payment changes nothing for A.
    await manualRecord(b.vendor.id, a.paymentId, "amount_mismatch");
    expect(await decision(a)).toBe("retry");
    await manualRecord(a.vendor.id, a.paymentId, "amount_mismatch");
    expect(await decision(a)).toBe("confirming_evidence");
    expect(await decision(b)).toBe("retry");
  });

  it("withdraws the repurchase from tenant A inside the window once its paid notification waits, and keeps tenant B's", async () => {
    const a = await expiredCheckout("a", MINUTE);
    const b = await expiredCheckout("b", MINUTE);
    expect((await repayOf(a))?.repurchaseHref).toBe(`/checkout/${a.vendor.id}/${a.product.id}`);
    await waitingPaidNotification(a);
    expect(await repayOf(a)).toEqual({ decision: "confirming_evidence", repurchaseHref: null });
    for (const html of Object.values(await buyerPages(a))) expect(html).not.toContain("重新購買");
    for (const html of Object.values(await buyerPages(b))) expect(html).toContain(REPURCHASE);
  });

  it("reads nothing of another tenant's order, and releases on PayUni's signed expiry", async () => {
    const a = await expiredCheckout("a", MINUTE);
    const b = await expiredCheckout("b", MINUTE);
    expect(await decision(a, new Date(), b.vendor.id)).toBeUndefined();
    await manualRecord(a.vendor.id, a.paymentId, "trade_expired");
    expect(await decision(a)).toBe("retry");
    const { checkoutIdempotencyKey } = await db.commerceOrder.findFirstOrThrow({ where: { vendorId: b.vendor.id } });
    expect(await repayOf(b)).toEqual({ decision: "confirming_window", repurchaseHref: `/checkout/${b.vendor.id}/${b.product.id}`,
      repurchaseOrder: { vendorId: b.vendor.id, productId: b.product.id, idempotencyKey: checkoutIdempotencyKey } });
  });
});
