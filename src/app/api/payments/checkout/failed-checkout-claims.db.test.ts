import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POST as admitCheckout } from "@/app/api/payments/checkout/admission/route";
import { POST as checkout } from "@/app/api/payments/checkout/route";
import { CHECKOUT_ADMISSION_COOKIE } from "@/lib/checkout-admission";
import { getDb } from "@/lib/db";
import { failPendingCheckoutAndReleaseInventory } from "@/lib/inventory-reservations";
import { AUTOMATION_VOUCHER_COOKIE, createInteractionBearer, hashInteractionBearer } from "@/lib/live-interaction";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import * as paymentProviders from "@/lib/payment-providers";

// A21-06 1-F2 against PostgreSQL: an order whose payment form was never built
// gives its flash-sale slot and vouchers back, in the same transaction that
// closes it. Every other unpaid order keeps them. PayUni is never called.
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/commerce-order-email", () => ({ ensureCommerceOrderPaidDelivery: vi.fn() }));
vi.mock("@/lib/taiwan-electronic-invoice", () => ({ reconcileElectronicInvoiceAfterPayment: vi.fn() }));

const ORIGIN = "http://127.0.0.1:31027";
const db = getDb();
const vendorIds: string[] = [];
const eventIds: string[] = [];
const buyer = { name: "Synthetic buyer", email: "claims-buyer@example.test", phone: "0912345678" };
const shipping = { recipientName: "Synthetic buyer", phone: "0912345678", countryCode: "TW", postalCode: "100", administrativeArea: "台北市", locality: "中正區", addressLine1: "合成測試路 1 號" };

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "synthetic-failed-checkout-claims-secret-over-thirty-two-bytes");
  vi.stubEnv("PAYMENT_PROVIDER", "demo");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", ORIGIN);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await db.webhookEvent.deleteMany({ where: { OR: [{ eventId: { in: eventIds.splice(0) } }, { vendorId: { in: vendorIds } }] } });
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

async function tenant(label: string, priceCents = 100_000) {
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `Synthetic ${label}`, slug: suffix, email: `${suffix}@example.test` } });
  vendorIds.push(vendor.id);
  const product = await db.product.create({ data: { vendorId: vendor.id, name: "合成商品", slug: suffix, priceCents, inventory: 5, fulfillmentTypeConfirmed: true } });
  const live = await db.live.create({ data: { vendorId: vendor.id, title: "Synthetic live", slug: suffix, scheduledAt: new Date(), status: "live" } });
  await db.liveProduct.create({ data: { vendorId: vendor.id, liveId: live.id, productId: product.id } });
  return { vendor, product, live };
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

async function automationVoucher(f: Tenant) {
  const bearer = createInteractionBearer();
  const grant = await db.automationVoucherGrant.create({ data: {
    vendorId: f.vendor.id, customerKeyHash: randomUUID(), productId: f.product.id, claimTokenHash: hashInteractionBearer(bearer),
    discountType: "fixed", discountValue: 50_000, expiresAt: new Date(Date.now() + 60 * 60_000),
  } });
  return { id: grant.id, cookie: `${AUTOMATION_VOUCHER_COOKIE}=${bearer}` };
}

/** Both kinds of live claim, used by `orderId`; the real consumption is covered where each is used. */
async function usedLiveClaim(f: Tenant, eventType: "flash_sale" | "flash_voucher", orderId: string) {
  const run = await db.liveInteractionRun.create({ data: {
    vendorId: f.vendor.id, liveId: f.live.id, source: "manual", eventType, title: "Synthetic", startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 60_000), configuration: {},
  } });
  const claim = await db.liveInteractionResponse.create({ data: {
    vendorId: f.vendor.id, liveId: f.live.id, runId: run.id, productId: f.product.id, eventType, participantHash: randomUUID(), value: "claim",
    claimTokenHash: hashInteractionBearer(createInteractionBearer()), expiresAt: run.endsAt, usedOrderId: orderId, discountAmountCents: 10_000,
  } });
  return claim.id;
}

async function buy(f: Tenant, cookie = "") {
  const scope = { vendorId: f.vendor.id, productId: f.product.id };
  const admitted = await admitCheckout(post("/api/payments/checkout/admission", scope, cookie));
  expect(admitted.status).toBe(200);
  const { admissionToken, idempotencyKey } = await admitted.json() as { admissionToken: string; idempotencyKey: string };
  const session = `${CHECKOUT_ADMISSION_COOKIE}=${admitted.cookies.get(CHECKOUT_ADMISSION_COOKIE)!.value}`;
  const response = await checkout(post("/api/payments/checkout", { ...scope, admissionToken, idempotencyKey, buyer, shipping }, [session, cookie].filter(Boolean).join("; ")));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

function breakPaymentForm() {
  const demo = paymentProviders.getPaymentProvider("demo");
  return vi.spyOn(paymentProviders, "getPaymentProvider").mockReturnValue({ ...demo, createCheckoutSession: async () => { throw new Error("synthetic provider failure"); } });
}

const grantState = (id: string) => db.automationVoucherGrant.findUniqueOrThrow({ where: { id }, select: { usedOrderId: true, redeemedAt: true } });
const claimState = (id: string) => db.liveInteractionResponse.findUniqueOrThrow({ where: { id }, select: { usedOrderId: true, discountAmountCents: true } });

describe("claims of an order that never reached the payment provider (PostgreSQL)", { timeout: 60_000 }, () => {
  it("gives an automation voucher back when the payment form could not be built, and the buyer uses it on the next order", async () => {
    const f = await tenant("automation");
    const voucher = await automationVoucher(f);
    const broken = breakPaymentForm();
    expect((await buy(f, voucher.cookie)).status).toBe(502);
    expect(await db.commerceOrder.findFirstOrThrow({ where: { vendorId: f.vendor.id } })).toMatchObject({ status: "payment_failed", totalAmountCents: 50_000 });
    expect(await grantState(voucher.id)).toEqual({ usedOrderId: null, redeemedAt: null });

    broken.mockRestore();
    expect(await buy(f, voucher.cookie)).toMatchObject({ status: 200, body: { amountCents: 50_000 } });
    const used = await db.commerceOrder.findFirstOrThrow({ where: { vendorId: f.vendor.id, status: "pending_payment" } });
    expect(await grantState(voucher.id)).toEqual({ usedOrderId: used.id, redeemedAt: expect.any(Date) });
    expect((await db.product.findUniqueOrThrow({ where: { id: f.product.id } })).inventory).toBe(4);
  });

  async function pendingOrder(f: Tenant) {
    expect((await buy(f)).status).toBe(200);
    const payment = await db.paymentTransaction.findFirstOrThrow({ where: { vendorId: f.vendor.id }, include: { primaryCommerceOrder: true } });
    const metadata = { ...payment.metadata as Record<string, unknown> };
    delete metadata.checkoutSession;
    await db.paymentTransaction.update({ where: { id: payment.id }, data: { metadata: metadata as object } });
    return { payment, orderId: payment.primaryCommerceOrder!.id };
  }

  it.each(["provider_checkout_failed", "checkout_metadata_failed"] as const)("releases every claim of that order after %s, and only that order's and that tenant's", async (reason) => {
    const a = await tenant("a");
    const b = await tenant("b");
    const { payment, orderId } = await pendingOrder(a);
    const released = await Promise.all([usedLiveClaim(a, "flash_sale", orderId), usedLiveClaim(a, "flash_voucher", orderId)]);
    // Tenant B's claim names the same order id; another order of tenant A uses its own.
    const kept = await Promise.all([usedLiveClaim(b, "flash_voucher", orderId), usedLiveClaim(a, "flash_sale", "another-order")]);
    const foreignGrant = await automationVoucher(b);
    await db.automationVoucherGrant.update({ where: { id: foreignGrant.id }, data: { usedOrderId: orderId, redeemedAt: new Date() } });
    // A voucher that another order of the same tenant uses (review m-4).
    const otherGrant = await automationVoucher(a);
    await db.automationVoucherGrant.update({ where: { id: otherGrant.id }, data: { usedOrderId: "another-order", redeemedAt: new Date() } });

    expect(await failPendingCheckoutAndReleaseInventory({ vendorId: b.vendor.id, transactionId: payment.id, reason })).toBe(false);
    for (const id of released) expect((await claimState(id)).usedOrderId).toBe(orderId);

    expect(await failPendingCheckoutAndReleaseInventory({ vendorId: a.vendor.id, transactionId: payment.id, reason })).toBe(true);
    for (const id of released) expect(await claimState(id)).toEqual({ usedOrderId: null, discountAmountCents: null });
    for (const id of kept) expect(await claimState(id)).toEqual({ usedOrderId: expect.any(String), discountAmountCents: 10_000 });
    expect((await grantState(foreignGrant.id)).usedOrderId).toBe(orderId);
    expect(await grantState(otherGrant.id)).toEqual({ usedOrderId: "another-order", redeemedAt: expect.any(Date) });
    expect((await db.product.findUniqueOrThrow({ where: { id: a.product.id } })).inventory).toBe(5);
    // Once only: a claim used again meanwhile is not taken from its new order.
    await db.liveInteractionResponse.update({ where: { id: released[0]! }, data: { usedOrderId: orderId } });
    expect(await failPendingCheckoutAndReleaseInventory({ vendorId: a.vendor.id, transactionId: payment.id, reason })).toBe(false);
    expect((await claimState(released[0]!)).usedOrderId).toBe(orderId);
  });

  it.each([
    ["the provider already knows a trade number", { providerTradeNo: "synthetic-trade" }],
    ["a stored payment form may have been read", { metadata: { checkoutSession: { provider: "payuni", mode: "form_post" } } }],
  ])("keeps the claims when %s", async (_label, data) => {
    const f = await tenant("kept");
    const { payment, orderId } = await pendingOrder(f);
    const claim = await usedLiveClaim(f, "flash_sale", orderId);
    await db.paymentTransaction.update({ where: { id: payment.id }, data });
    expect(await failPendingCheckoutAndReleaseInventory({ vendorId: f.vendor.id, transactionId: payment.id, reason: "provider_checkout_failed" })).toBe(true);
    expect((await claimState(claim)).usedOrderId).toBe(orderId);
  });

  it("keeps the claims after an ordinary failed payment: a later collection still belongs to that order", async () => {
    const f = await tenant("declined");
    const { payment, orderId } = await pendingOrder(f);
    const claims = await Promise.all([usedLiveClaim(f, "flash_sale", orderId), usedLiveClaim(f, "flash_voucher", orderId)]);
    const notify = async (eventType: "failed" | "paid") => {
      const eventId = randomUUID();
      eventIds.push(eventId);
      await processPaymentWebhook(PaymentWebhookPayload.parse({ provider: "demo", eventId, eventType, vendorId: f.vendor.id,
        orderNumber: payment.orderNumber!, grossAmountCents: 100_000, currency: "TWD" }));
    };
    // Declined first, collected after all: the same order is paid and its claims were never free (review n-3).
    for (const [eventType, status] of [["failed", "payment_failed"], ["paid", "paid"]] as const) {
      await notify(eventType);
      expect((await db.commerceOrder.findUniqueOrThrow({ where: { id: orderId } })).status).toBe(status);
      for (const id of claims) expect(await claimState(id)).toEqual({ usedOrderId: orderId, discountAmountCents: 10_000 });
    }
    expect((await db.product.findUniqueOrThrow({ where: { id: f.product.id } })).inventory).toBe(4);
  });

  it("refuses a total over PayUni's limit without an order, stock or voucher", async () => {
    const f = await tenant("over the limit", 20_050_000);
    const voucher = await automationVoucher(f);
    const demo = paymentProviders.getPaymentProvider("demo");
    const createCheckoutSession = vi.fn();
    vi.spyOn(paymentProviders, "getPaymentProvider").mockReturnValue({ ...demo, id: "payuni", checkoutReadiness: () => "ready", createCheckoutSession } as never);
    // NT$200,500 less the NT$500 voucher is still one dollar too much.
    expect(await buy(f, voucher.cookie)).toEqual({ status: 422, body: { error: "Order total exceeds the payment provider's limit", code: "CHECKOUT_AMOUNT_OVER_LIMIT" } });
    expect(createCheckoutSession).not.toHaveBeenCalled();
    expect(await db.paymentTransaction.count({ where: { vendorId: f.vendor.id } })).toBe(0);
    expect((await db.product.findUniqueOrThrow({ where: { id: f.product.id } })).inventory).toBe(5);
    expect(await grantState(voucher.id)).toEqual({ usedOrderId: null, redeemedAt: null });
  });
});
