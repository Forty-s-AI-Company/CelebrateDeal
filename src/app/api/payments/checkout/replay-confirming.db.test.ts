import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POST as admitCheckout } from "@/app/api/payments/checkout/admission/route";
import { POST as recoverCheckout } from "@/app/api/payments/checkout/recovery/route";
import { POST as checkout } from "@/app/api/payments/checkout/route";
import { CHECKOUT_ADMISSION_COOKIE } from "@/lib/checkout-admission";
import { getDb } from "@/lib/db";
import { REPAY_CONFIRMATION_WINDOW_MS } from "@/lib/buyer-repay-guard";
import { repurchaseIdempotencyKey } from "@/lib/checkout-repurchase-key";
import { releaseExpiredInventoryReservations } from "@/lib/inventory-reservations";
import { MANUAL_RECONCILIATION_EVENT_TYPE, MANUAL_RECONCILIATION_STATUS } from "@/lib/payment-webhook-manual-reconciliation";

// A20-06 item 6 against PostgreSQL with two tenants: the real admission,
// checkout and recovery routes decide whether a resent checkout gets its stored
// PayUni form back. PayUni is never called: the checkout runs on the demo
// provider and the stored session is then replaced by a synthetic PayUni form.
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }));

const ORIGIN = "http://127.0.0.1:31027";
const PRICE_CENTS = 100_000;
const FORM_ACTION = "https://sandbox-api.payuni.com.tw/api/upp";
const db = getDb();
const vendorIds: string[] = [];
const eventIds: string[] = [];
const shipping = { recipientName: "Synthetic buyer", phone: "0912345678", countryCode: "TW", postalCode: "100", administrativeArea: "台北市", locality: "中正區", addressLine1: "合成測試路 1 號" };
const buyer = { name: "Synthetic buyer", email: "replay-buyer@example.test", phone: "0912345678" };

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "synthetic-replay-confirming-db-secret-over-thirty-two-bytes");
  vi.stubEnv("PAYMENT_PROVIDER", "demo");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", ORIGIN);
});
afterEach(async () => {
  vi.useRealTimers();
  await db.webhookEvent.deleteMany({ where: { OR: [{ id: { in: eventIds.splice(0) } }, { vendorId: { in: vendorIds } }] } });
  await db.vendor.deleteMany({ where: { id: { in: vendorIds.splice(0) } } });
  vi.unstubAllEnvs();
});
afterAll(async () => { await db.$disconnect(); });

function post(path: string, body: unknown, cookie = "") {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", "x-celebratedeal-client": "web", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

/** A new tenant's checkout page with a fresh admission; nothing was ordered yet. */
async function openCheckout(label: string) {
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `Synthetic ${label}`, slug: suffix, email: `${suffix}@example.test` } });
  vendorIds.push(vendor.id);
  const product = await db.product.create({ data: { vendorId: vendor.id, name: "合成商品", slug: `p-${suffix}`, priceCents: PRICE_CENTS, inventory: 5, fulfillmentTypeConfirmed: true } });
  const scope = { vendorId: vendor.id, productId: product.id };
  const admitted = await admitCheckout(post("/api/payments/checkout/admission", scope));
  expect(admitted.status).toBe(200);
  const issued = await admitted.json() as { admissionToken: string; idempotencyKey: string };
  const { idempotencyKey } = issued;
  let { admissionToken } = issued;
  const cookie = `${CHECKOUT_ADMISSION_COOKIE}=${admitted.cookies.get(CHECKOUT_ADMISSION_COOKIE)!.value}`;
  const submit = (overrides: Record<string, unknown> = {}) => checkout(post("/api/payments/checkout",
    { ...scope, admissionToken, idempotencyKey, buyer, shipping, ...overrides }, cookie));
  /** What the form does on the click after an expired admission: a new one for the same identity. */
  const readmit = async () => {
    const response = await admitCheckout(post("/api/payments/checkout/admission", { ...scope, idempotencyKey }, cookie));
    const body = await response.json() as Record<string, unknown>;
    if (response.ok) admissionToken = String(body.admissionToken);
    return { status: response.status, body };
  };
  return { vendor, product, scope, suffix, idempotencyKey, submit, readmit };
}

/** The same with a pending PayUni order: the buyer opened the payment page and has the key in this tab. */
async function pendingPayUniCheckout(label: string) {
  const { vendor, scope, suffix, idempotencyKey, submit, readmit } = await openCheckout(label);
  expect((await submit()).status).toBe(200);
  const created = await db.paymentTransaction.findFirstOrThrow({ where: { vendorId: vendor.id } });
  const formPayload = { MerID: "synthetic-merchant", EncryptInfo: `synthetic-form-${suffix}` };
  const payment = await db.paymentTransaction.update({
    where: { id: created.id },
    data: { providerName: "payuni", metadata: { ...created.metadata as object, checkoutSession: {
      provider: "payuni", mode: "form_post", formAction: FORM_ACTION, formMethod: "POST", formPayload, nextAction: "submit_provider_form", externalRequired: true,
    } } },
  });
  const recover = async () => {
    const response = await recoverCheckout(post("/api/payments/checkout/recovery", { ...scope, idempotencyKey }));
    return { status: response.status, cache: response.headers.get("cache-control"), body: await response.json() as Record<string, unknown> };
  };
  return { vendor, scope, idempotencyKey, payment, formPayload, submit, readmit, recover };
}
type Pending = Awaited<ReturnType<typeof pendingPayUniCheckout>>;

const DETAILS_DIFFER = { error: "Idempotency key already used for another checkout", code: "CHECKOUT_DETAILS_DIFFER" };
const EXPIRED = { status: 409, body: { error: "Checkout admission expired or invalid", code: "CHECKOUT_ADMISSION_EXPIRED" } };
async function answer(response: Response) {
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}
/** The form stays open: only the clock moves, all timers stay real. */
function stayOnPage(minutes: number) {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + minutes * 60_000 });
}

/** The deadline passes; the release job has not run yet. */
async function passDeadline({ payment }: Pending) {
  await db.inventoryReservation.update({ where: { paymentTransactionId: payment.id }, data: { expiresAt: new Date(Date.now() - 60_000) } });
}

async function storePaidNotification({ payment }: Pending) {
  const event = await db.webhookEvent.create({ data: {
    provider: "payuni", eventId: `replay-${randomUUID()}`, eventType: "paid", status: "failed",
    payload: { normalized: { provider: "payuni", eventId: "synthetic", eventType: "paid", orderNumber: payment.orderNumber, grossAmountCents: PRICE_CENTS, currency: "TWD" } },
  } });
  eventIds.push(event.id);
}

async function storeManualRecord(vendorId: string, paymentId: string, reason: string) {
  const event = await db.webhookEvent.create({ data: {
    vendorId, provider: "payuni", eventId: `manual:${randomUUID()}`, eventType: MANUAL_RECONCILIATION_EVENT_TYPE,
    status: MANUAL_RECONCILIATION_STATUS, maxRetries: 0, payload: { reconciliation: { reason, matchedTransaction: paymentId } },
  } });
  eventIds.push(event.id);
}

async function expectForm(order: Pending) {
  const response = await order.submit();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ transactionId: order.payment.id, formAction: FORM_ACTION, formPayload: order.formPayload });
  const recovered = await order.recover();
  expect(recovered.status).toBe(200);
  // The time the page names is the moment the same lookup starts to allow a new purchase.
  const { expiresAt } = await db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: order.payment.id } });
  expect(recovered.body.repurchaseAvailableAt).toBe(expiresAt.toISOString());
  expect(JSON.stringify(recovered.body)).not.toContain("replay-buyer");
}

async function expectConfirming(order: Pending, repurchaseAllowed: boolean) {
  const response = await order.submit();
  expect(response.status).toBe(409);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const body = await response.text();
  expect(JSON.parse(body)).toMatchObject({ code: "PAYMENT_CONFIRMING" });
  expect(body).not.toContain("payuni");
  expect(body).not.toContain("synthetic-form");
  expect(await order.recover()).toEqual({ status: 409, cache: "private, no-store",
    body: { error: "Original payment is being confirmed", code: "PAYMENT_CONFIRMING", repurchaseAllowed,
      ...(repurchaseAllowed ? { repurchaseKey: repurchaseIdempotencyKey({ ...order.scope, idempotencyKey: order.idempotencyKey }) } : {}) } });
}

describe("resending a checkout whose payment page may no longer be paid (A20-06, PostgreSQL)", { timeout: 60_000 }, () => {
  it("returns the same form until the order's deadline, then asks the buyer to confirm the payment first", async () => {
    const a = await pendingPayUniCheckout("a");
    const b = await pendingPayUniCheckout("b");
    await expectForm(a);

    await passDeadline(a);
    const before = await db.paymentTransaction.findUniqueOrThrow({ where: { id: a.payment.id } });
    expect(before.status).toBe("pending");
    await expectConfirming(a, true);
    // Only refused: nothing is cancelled or released, a late payment is still booked as before.
    expect(await db.paymentTransaction.findUniqueOrThrow({ where: { id: a.payment.id } })).toEqual(before);
    expect((await db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: a.payment.id } })).status).toBe("reserved");
    await expectForm(b);

    // The buyer sees the same answer before and after the release job ran.
    await releaseExpiredInventoryReservations(500, new Date());
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: a.payment.id } })).status).toBe("expired");
    await expectConfirming(a, true);
  });

  it("names a finished order once nothing is left to confirm, so the buyer is sent to the page that lets them buy again (review m-2)", async () => {
    const a = await pendingPayUniCheckout("a");
    await passDeadline(a);
    await releaseExpiredInventoryReservations(500, new Date());
    await expectConfirming(a, true);
    const longAgo = new Date(Date.now() - 2 * REPAY_CONFIRMATION_WINDOW_MS);
    await db.inventoryReservation.update({ where: { paymentTransactionId: a.payment.id }, data: { expiresAt: longAgo, releasedAt: longAgo } });
    const finished = await a.submit();
    expect({ status: finished.status, body: await finished.json() }).toEqual({ status: 409, body: { error: "Checkout request already finished", code: "CHECKOUT_FINISHED" } });
    // The page then offers a new order: a refusal without the confirming code.
    expect(await a.recover()).toMatchObject({ status: 409, body: { error: "Checkout request already finished" } });

    const b = await pendingPayUniCheckout("b");
    const order = await db.commerceOrder.findFirstOrThrow({ where: { vendorId: b.vendor.id } });
    await db.$transaction([
      db.paymentTransaction.update({ where: { id: b.payment.id }, data: { status: "paid" } }),
      db.commerceOrder.update({ where: { id: order.id }, data: { status: "paid", paidAt: new Date(), paidAmountCents: PRICE_CENTS } }),
    ]);
    const paid = await b.submit();
    expect({ status: paid.status, body: await paid.json() }).toEqual({ status: 409, body: { error: "Checkout request already finished", code: "CHECKOUT_PAID" } });
  });

  it("never hands out the form again once a paid notification waits, before or after the deadline, and only for that tenant", async () => {
    const a = await pendingPayUniCheckout("a");
    const b = await pendingPayUniCheckout("b");
    await storePaidNotification(a);
    await expectConfirming(a, false);
    await passDeadline(a);
    // A17 keeps the stock, so the order stays pending long past its deadline.
    await releaseExpiredInventoryReservations(500, new Date());
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: a.payment.id } })).status).toBe("pending");
    await expectConfirming(a, false);
    await expectForm(b);
  });

  it("does the same for a collection finance must reconcile, but only one recorded for the order's own vendor", async () => {
    const a = await pendingPayUniCheckout("a");
    const b = await pendingPayUniCheckout("b");
    await storeManualRecord(b.vendor.id, a.payment.id, "amount_mismatch");
    await expectForm(a);
    await storeManualRecord(a.vendor.id, a.payment.id, "amount_mismatch");
    await expectConfirming(a, false);
    await expectForm(b);
  });

  it("asks for a new admission after 31 minutes on the page, and the same identity then reaches the order's real state (review m-4)", async () => {
    const waiting = await pendingPayUniCheckout("waiting");
    const notified = await pendingPayUniCheckout("notified");
    const payable = await pendingPayUniCheckout("payable");
    await storePaidNotification(notified);
    stayOnPage(31);
    await db.inventoryReservation.update({ where: { paymentTransactionId: payable.payment.id }, data: { expiresAt: new Date(Date.now() + 5 * 60_000) } });

    for (const order of [waiting, notified, payable]) {
      expect(await answer(await order.submit())).toEqual(EXPIRED);
      expect((await order.readmit()).status).toBe(200);
    }
    await expectConfirming(waiting, true);
    await expectConfirming(notified, false);
    await expectForm(payable);

    // The release job closes the order: the next admission is refused with the same answers.
    await releaseExpiredInventoryReservations(500, new Date());
    expect(await waiting.readmit()).toEqual({ status: 409, body: { error: "Original payment is being confirmed", code: "PAYMENT_CONFIRMING" } });
    stayOnPage(REPAY_CONFIRMATION_WINDOW_MS / 60_000 + 1);
    expect(await waiting.readmit()).toEqual({ status: 409, body: { error: "Checkout request already finished", code: "CHECKOUT_FINISHED" } });
    // The reloaded page offers a new order on purpose.
    expect(await waiting.recover()).toMatchObject({ status: 409, body: { error: "Checkout request already finished" } });

    await db.paymentTransaction.update({ where: { id: payable.payment.id }, data: { status: "paid" } });
    // The key alone does not learn that it was paid.
    expect(await payable.readmit()).toEqual({ status: 409, body: { error: "Checkout request already finished", code: "CHECKOUT_FINISHED" } });
    for (const { vendor } of [waiting, notified, payable]) expect(await db.paymentTransaction.count({ where: { vendorId: vendor.id } })).toBe(1);
  });

  it("creates the first order after an expired admission, once and at the current price (review m-4)", async () => {
    const page = await openCheckout("first");
    stayOnPage(31);
    await db.product.update({ where: { id: page.product.id }, data: { priceCents: PRICE_CENTS * 2, revision: { increment: 1 } } });
    expect(await answer(await page.submit())).toEqual(EXPIRED);
    expect(await db.paymentTransaction.count({ where: { vendorId: page.vendor.id } })).toBe(0);

    expect(await page.readmit()).toMatchObject({ status: 200, body: { idempotencyKey: page.idempotencyKey } });
    for (let click = 0; click < 2; click += 1) expect(await answer(await page.submit())).toMatchObject({ status: 200, body: { amountCents: PRICE_CENTS * 2 } });
    expect(await db.paymentTransaction.findMany({ where: { vendorId: page.vendor.id }, select: { checkoutIdempotencyKey: true, grossAmountCents: true } }))
      .toEqual([{ checkoutIdempotencyKey: page.idempotencyKey, grossAmountCents: PRICE_CENTS * 2 }]);
  });

  it("tells a sender with different buyer details nothing about the payment", async () => {
    const a = await pendingPayUniCheckout("a");
    await storePaidNotification(a);
    const response = await a.submit({ buyer: { ...buyer, email: "someone-else@example.test" } });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(DETAILS_DIFFER);
  });

  it("answers a corrected Email after a lost response without a second order, and keeps the original one payable (A21-06 p-2)", async () => {
    // The answer to the first submit never reached the buyer, who then corrects the Email.
    const a = await pendingPayUniCheckout("a");
    for (let click = 0; click < 2; click += 1) {
      expect(await answer(await a.submit({ buyer: { ...buyer, email: "corrected@example.test" } }))).toEqual({ status: 409, body: DETAILS_DIFFER });
    }
    expect(await db.paymentTransaction.count({ where: { vendorId: a.vendor.id } })).toBe(1);
    await expectForm(a);
    // Another tenant's or product's checkout is not ours to name: no code, as before.
    const b = await pendingPayUniCheckout("b");
    expect((await recoverCheckout(post("/api/payments/checkout/recovery", { vendorId: b.vendor.id, productId: a.scope.productId, idempotencyKey: a.idempotencyKey }))).status).toBe(404);
  });
});

/** One browser: what a tab does after the buyer confirmed that the old order is unpaid. */
async function openTab(scope: { vendorId: string; productId: string }, idempotencyKey: string, session = "") {
  const admitted = await admitCheckout(post("/api/payments/checkout/admission", { ...scope, idempotencyKey }, session));
  const body = await admitted.json() as { admissionToken?: string };
  const cookie = admitted.ok ? `${CHECKOUT_ADMISSION_COOKIE}=${admitted.cookies.get(CHECKOUT_ADMISSION_COOKIE)!.value}` : session;
  return { status: admitted.status, cookie, submit: () => checkout(post("/api/payments/checkout",
    { ...scope, admissionToken: body.admissionToken, idempotencyKey, buyer, shipping }, cookie)) };
}

describe("buying again after an order that is being confirmed (A21-06 M7, PostgreSQL)", { timeout: 60_000 }, () => {
  async function repurchaseKeyOf(order: Pending) {
    const { body } = await order.recover();
    expect(body).toMatchObject({ code: "PAYMENT_CONFIRMING", repurchaseAllowed: true });
    return String(body.repurchaseKey);
  }

  it("makes one new order when two tabs buy again at the same moment", async () => {
    const a = await pendingPayUniCheckout("a");
    await passDeadline(a);
    const keys = await Promise.all([repurchaseKeyOf(a), repurchaseKeyOf(a)]);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).not.toBe(a.idempotencyKey);

    const first = await openTab(a.scope, keys[0]!);
    const second = await openTab(a.scope, keys[1]!, first.cookie);
    const responses = await Promise.all([first.submit(), second.submit()]);
    // The slower tab gets the same order, or is told that it is being made.
    for (const response of responses) expect([200, 425]).toContain(response.status);
    expect(responses.some((response) => response.status === 200)).toBe(true);
    const created = await db.paymentTransaction.findMany({ where: { vendorId: a.vendor.id, id: { not: a.payment.id } }, select: { id: true, checkoutIdempotencyKey: true } });
    expect(created).toEqual([{ id: expect.any(String), checkoutIdempotencyKey: keys[0] }]);
    expect(await db.commerceOrder.count({ where: { vendorId: a.vendor.id } })).toBe(2);
    // Pressing again later still reaches that order.
    const again = await second.submit();
    expect(await answer(again)).toMatchObject({ status: 200, body: { transactionId: created[0]!.id } });
  });

  it("withdraws the repurchase once the old order was just paid, or a paid notification waits", async () => {
    const paid = await pendingPayUniCheckout("paid");
    const notified = await pendingPayUniCheckout("notified");
    for (const order of [paid, notified]) {
      await passDeadline(order);
      await repurchaseKeyOf(order);
    }
    // Between the confirmation on the other page and this page's own question.
    await db.$transaction([
      db.paymentTransaction.update({ where: { id: paid.payment.id }, data: { status: "paid" } }),
      db.commerceOrder.updateMany({ where: { vendorId: paid.vendor.id }, data: { status: "paid", paidAt: new Date(), paidAmountCents: PRICE_CENTS } }),
    ]);
    await storePaidNotification(notified);
    const afterPaid = await paid.recover();
    expect(afterPaid.status).toBe(409);
    expect(afterPaid.body).toEqual({ error: "Checkout request already finished" });
    await expectConfirming(notified, false);
  });

  it("gives no repurchase while the order can still be paid, and none for another tenant's or product's order", async () => {
    const a = await pendingPayUniCheckout("a");
    const b = await pendingPayUniCheckout("b");
    const open = await a.recover();
    expect(open.status).toBe(200);
    expect(open.body).not.toHaveProperty("repurchaseKey");
    await passDeadline(a);
    const keyA = await repurchaseKeyOf(a);
    for (const scope of [{ ...a.scope, vendorId: b.vendor.id }, { ...a.scope, productId: b.scope.productId }]) {
      const foreign = await recoverCheckout(post("/api/payments/checkout/recovery", { ...scope, idempotencyKey: a.idempotencyKey }));
      expect(await answer(foreign)).toEqual({ status: 404, body: { error: "Checkout recovery not found" } });
    }
    // The same old key under another tenant leads to another identity, so nothing crosses over.
    expect(repurchaseIdempotencyKey({ ...a.scope, vendorId: b.vendor.id, idempotencyKey: a.idempotencyKey })).not.toBe(keyA);
  });
});

describe("a price that changed while the page was open (A21-06 p-1, PostgreSQL)", { timeout: 60_000 }, () => {
  it.each([["up", PRICE_CENTS * 2], ["down", PRICE_CENTS / 2]])("names the new price (%s) before any order and charges only that one", async (_label, priceCents) => {
    const page = await openCheckout("price");
    await db.product.update({ where: { id: page.product.id }, data: { priceCents, revision: { increment: 1 } } });
    const admitted = await admitCheckout(post("/api/payments/checkout/admission", { ...page.scope, idempotencyKey: page.idempotencyKey, displayedPrice: { priceCents: PRICE_CENTS, currency: "TWD" } }));
    expect(await answer(admitted)).toMatchObject({ status: 200, body: { currentPrice: { priceCents, currency: "TWD" } } });
    expect(await db.paymentTransaction.count({ where: { vendorId: page.vendor.id } })).toBe(0);
    expect((await page.readmit()).status).toBe(200);
    expect(await answer(await page.submit())).toMatchObject({ status: 200, body: { amountCents: priceCents } });
  });

  it("refuses an order admitted at a price that changed again before the buyer confirmed it", async () => {
    const page = await openCheckout("price");
    await db.product.update({ where: { id: page.product.id }, data: { priceCents: PRICE_CENTS * 2, revision: { increment: 1 } } });
    expect(await answer(await page.submit())).toEqual({ status: 409, body: { error: "Product changed; reload checkout" } });
    expect(await db.paymentTransaction.count({ where: { vendorId: page.vendor.id } })).toBe(0);
  });
});
