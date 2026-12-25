import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A9-01 against PostgreSQL: an oversold payment (A7 / A8-04) and the monthly
// settlement. (1) Closing its refund work item as "refunded in full at the
// provider" must leave the merchant the same settlement as a platform PayUni
// refund that returns the amount and both fees (2026-12-05: the merchant bears
// no fee of an order that never happened), once only, and only for the work
// item's own vendor. (2) A settlement cannot be locked while such a refund is
// still open. Payments, orders, refunds, work items and settlements are real
// rows in the disposable loopback database; only the PayUni refund API,
// cookies, redirects, CSRF and cache revalidation are synthetic. All data is
// synthetic.
const spies = vi.hoisted(() => ({
  refundPayment: vi.fn(async (input: { transaction: { providerTradeNo: string | null } }) => ({
    providerEventId: `refund-${input.transaction.providerTradeNo ?? "none"}-${Math.random().toString(36).slice(2, 8)}`,
  })),
  /** Session token of the synthetic platform finance admin for the lock action. */
  token: "",
}));

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers({ "user-agent": "synthetic-agent" })),
  cookies: vi.fn(async () => ({
    get: (name: string) => (name === "__Host-celebrate_session" && spies.token ? { value: spies.token } : undefined),
    set: vi.fn(),
    delete: vi.fn(),
  })),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => { throw new Error(`redirect:${url}`); },
  notFound: (): never => { throw new Error("not_found"); },
}));
vi.mock("next/cache", async (original) => ({
  ...await original<typeof import("next/cache")>(),
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));
vi.mock("@/lib/csrf", async (original) => ({
  ...await original<typeof import("@/lib/csrf")>(),
  assertServerActionSecurity: vi.fn(async () => undefined),
}));
// The settlements page is rendered synchronously; its CSRF field reads cookies asynchronously.
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));
vi.mock("@/lib/monitoring", async (original) => ({
  ...await original<typeof import("@/lib/monitoring")>(),
  captureOperationalError: vi.fn(),
}));
vi.mock("@/lib/email-delivery-immediate", async (original) => ({
  ...await original<typeof import("@/lib/email-delivery-immediate")>(),
  scheduleImmediateEmailDispatch: vi.fn(),
}));
vi.mock("@/lib/payment-paid-automation", async (original) => ({
  ...await original<typeof import("@/lib/payment-paid-automation")>(),
  runPaymentPaidAutomationAfterCommit: async () => "scheduled",
}));
vi.mock("@/lib/payment-providers", async (original) => {
  const actual = await original<typeof import("@/lib/payment-providers")>();
  return {
    ...actual,
    // Only the PayUni refund API is synthetic.
    getPaymentProvider: (...args: Parameters<typeof actual.getPaymentProvider>) => args[0] === "payuni"
      ? { ...actual.getPaymentProvider(...args), refundPayment: spies.refundPayment }
      : actual.getPaymentProvider(...args),
  };
});

import { renderToStaticMarkup } from "react-dom/server";
import { lockSettlementAction } from "@/app/actions";
import { closeManualReconciliationAction } from "@/app/actions/webhook-reconciliation-actions";
import AdminBillingSettlementsPage from "@/app/admin/billing/settlements/page";
import { calculateSettlement, monthRange } from "@/lib/billing";
import { generateSettlementForVendor } from "@/lib/billing-cycle";
import { createCommerceOrderForCheckout } from "@/lib/commerce-orders";
import { getDb } from "@/lib/db";
import {
  createReservedPaymentTransaction,
  INVENTORY_RESERVATION_TTL_MS,
  releaseExpiredInventoryReservations,
} from "@/lib/inventory-reservations";
import { bookOversoldProviderRefund, oversoldProviderRefundEventId } from "@/lib/oversold-provider-refund";
import { loadOversoldRefundDefaults } from "@/lib/oversold-refund-prefill";
import { closeManualReconciliationEvent } from "@/lib/payment-webhook-manual-reconciliation-close";
import {
  MANUAL_RECONCILIATION_EVENT_TYPE,
  MANUAL_RECONCILIATION_RESOLVED_STATUS,
  MANUAL_RECONCILIATION_STATUS,
  manualReconciliationCloseResolution,
  oversoldReconciliationEventId,
} from "@/lib/payment-webhook-manual-reconciliation";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { executePayUniRefund } from "@/lib/payuni-refund-execution";
import {
  assertSettlementLockable,
  nextSettlementMonthKey,
  openOversoldRefundsBlockingLock,
  SettlementOversoldRefundPendingError,
  settlementMonthKeyOf,
} from "@/lib/settlement-period";

const db = getDb();
const created = { vendorIds: [] as string[], planIds: [] as string[], userIds: [] as string[] };
const PRICE_CENTS = 1_500;
/** Synthetic fees the provider reported on the paid callback. */
const GATEWAY_FEE_CENTS = 45;
const PLATFORM_FEE_CENTS = 30;
const finance = { id: "synthetic-finance", label: "platform_admin" };
/** The actor of a direct (test-only) booking call. */
const directActor = { actorId: finance.id, actorLabel: finance.label, ipAddress: null, userAgent: null, note: "合成：直接記帳" };

beforeEach(() => {
  spies.token = "";
  spies.refundPayment.mockClear();
  vi.stubEnv("CSRF_SECRET", "synthetic-oversold-settlement-db-test-secret-longer-than-32-bytes");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://oversold-settlement.example.test");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const vendorIds = created.vendorIds.splice(0);
  const userIds = created.userIds.splice(0);
  await db.auditLog.deleteMany({ where: { OR: [{ vendorId: { in: vendorIds } }, { actorId: { in: userIds } }] } });
  await db.webhookEvent.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.userSession.deleteMany({ where: { userId: { in: userIds } } });
  await db.userMfaFactor.deleteMany({ where: { userId: { in: userIds } } });
  await db.user.deleteMany({ where: { id: { in: userIds } } });
  // Append-only refund and settlement rows can block a vendor delete; they
  // stay in the disposable database like the other payment DB tests leave them.
  for (const vendorId of vendorIds) await db.vendor.delete({ where: { id: vendorId } }).catch(() => undefined);
  await db.billingPlan.updateMany({ where: { id: { in: created.planIds.splice(0) } }, data: { isActive: false } });
}, 60_000);

/** A vendor on a platform-collected plan with one limited product. */
async function tenant(label: string) {
  const key = randomUUID();
  const plan = await db.billingPlan.create({ data: { name: `A9 ${key}`, code: `a9-${key}`, monthlyPriceCents: 0, transactionFeeRateBps: 0 } });
  created.planIds.push(plan.id);
  const vendor = await db.vendor.create({
    data: {
      name: `A9 ${label}`,
      slug: `a9-oversold-${key}`,
      email: `a9-oversold-${key}@example.test`,
      subscriptions: { create: { planId: plan.id, paymentMode: "platform", status: "active", startedAt: new Date("2026-01-01T00:00:00.000Z") } },
    },
  });
  created.vendorIds.push(vendor.id);
  const product = await db.product.create({
    data: { vendorId: vendor.id, name: "限量商品", slug: `a9-product-${key}`, priceCents: PRICE_CENTS, currency: "TWD", inventory: 1, isActive: true, fulfillmentTypeConfirmed: true },
  });
  return { vendor, product };
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

/**
 * A7 end to end: the checkout reserves the last unit, the reservation expires,
 * someone else buys it, then PayUni's verified paid callback arrives. The
 * payment pipeline records it as oversold and opens the refund work item.
 */
async function oversoldPayment(t: Tenant, paidAt?: Date) {
  const orderNumber = `A9-OVERSOLD-${randomUUID()}`;
  const tradeNo = `TRADE-${randomUUID().slice(0, 12)}`;
  const checkoutIdempotencyKey = randomUUID();
  const transaction = await createReservedPaymentTransaction({
    vendorId: t.vendor.id,
    productId: t.product.id,
    checkoutIdempotencyKey,
    now: new Date(Date.now() - INVENTORY_RESERVATION_TTL_MS - 60_000),
    transactionData: {
      vendorId: t.vendor.id, checkoutIdempotencyKey, providerName: "payuni", orderNumber, paymentMode: "platform",
      grossAmountCents: PRICE_CENTS, netAmountCents: PRICE_CENTS, currency: "TWD", status: "pending", metadata: { productId: t.product.id },
    },
    createCommerceOrder: async (tx, payment) => {
      await createCommerceOrderForCheckout(tx, {
        vendorId: t.vendor.id, productId: t.product.id, orderNumber, checkoutIdempotencyKey, paymentTransactionId: payment.id,
        totalAmountCents: PRICE_CENTS, currency: "TWD", buyer: { name: "合成買家", email: "a9-buyer@example.test", phone: "0912345678" }, shipping: null,
      });
    },
  });
  await releaseExpiredInventoryReservations(500, new Date());
  await db.product.update({ where: { id: t.product.id }, data: { inventory: 0 } });
  await processPaymentWebhook(PaymentWebhookPayload.parse({
    provider: "payuni", eventId: `${tradeNo}:1`, eventType: "paid", vendorId: t.vendor.id, orderNumber,
    providerTradeNo: tradeNo, grossAmountCents: PRICE_CENTS, currency: "TWD",
    ...(paidAt ? { occurredAt: paidAt.toISOString() } : {}),
  }));
  // The provider's fees on the collected payment (server record, never a form value).
  await db.paymentTransaction.update({
    where: { id: transaction.id },
    data: { gatewayFeeCents: GATEWAY_FEE_CENTS, platformFeeCents: PLATFORM_FEE_CENTS, netAmountCents: PRICE_CENTS - GATEWAY_FEE_CENTS - PLATFORM_FEE_CENTS },
  });
  const workItem = await db.webhookEvent.findFirstOrThrow({ where: { vendorId: t.vendor.id, eventId: oversoldReconciliationEventId(transaction.id) } });
  expect(workItem.status).toBe(MANUAL_RECONCILIATION_STATUS);
  const order = await db.commerceOrder.findFirstOrThrow({ where: { vendorId: t.vendor.id, primaryPaymentTransactionId: transaction.id } });
  return { transactionId: transaction.id, orderId: order.id, orderNumber, tradeNo, workItemId: workItem.id };
}
type Oversold = Awaited<ReturnType<typeof oversoldPayment>>;

/** The full refund as the A8 / A6 refund form pre-fills it, through the PayUni refund API (A7 review M-1). */
async function refundThroughPayUni(t: Tenant, o: Oversold) {
  const payment = await db.paymentTransaction.findUniqueOrThrow({ where: { id: o.transactionId } });
  const defaults = (await loadOversoldRefundDefaults(db, [payment])).get(payment.id);
  expect(defaults).toEqual({ refundAmount: "15", gatewayFeeRefund: "0.45", platformFeeRefund: "0.30" });
  const result = await executePayUniRefund({
    db, vendorId: t.vendor.id, transactionId: o.transactionId,
    refundAmountCents: Number(defaults!.refundAmount) * 100,
    gatewayFeeRefundCents: Math.round(Number(defaults!.gatewayFeeRefund) * 100),
    platformFeeRefundCents: Math.round(Number(defaults!.platformFeeRefund) * 100),
    reason: "合成：商品已售完", actor: finance,
  });
  expect(result).toMatchObject({ disposition: "completed", transaction: { status: "refunded", refundedAmountCents: PRICE_CENTS } });
}

function closeAtProvider(o: Oversold) {
  return closeManualReconciliationEvent({ webhookEventId: o.workItemId, actorId: finance.id, reason: "refunded_at_provider", note: "合成：PayUni 後台退款" });
}

/** The settlement numbers that depend on this payment and its refund. */
async function merchantSettlement(vendorId: string, monthKey = settlementMonthKeyOf(new Date())) {
  const settlement = await calculateSettlement(vendorId, monthKey);
  return {
    grossRevenueBeforeRefundCents: settlement.grossRevenueBeforeRefundCents,
    refundAmountCents: settlement.refundAmountCents,
    grossRevenueCents: settlement.grossRevenueCents,
    gatewayFeeRefundCents: settlement.gatewayFeeRefundCents,
    platformFeeRefundCents: settlement.platformFeeRefundCents,
    paymentGatewayFeeCents: settlement.paymentGatewayFeeCents,
    transactionServiceFeeCents: settlement.transactionServiceFeeCents,
    payoutableAmountCents: settlement.payoutableAmountCents,
  };
}

/** What a payment that was never a sale leaves the merchant: nothing earned, no fee paid. */
const NO_SALE_SETTLEMENT = {
  grossRevenueBeforeRefundCents: PRICE_CENTS,
  refundAmountCents: PRICE_CENTS,
  grossRevenueCents: 0,
  gatewayFeeRefundCents: GATEWAY_FEE_CENTS,
  platformFeeRefundCents: PLATFORM_FEE_CENTS,
  paymentGatewayFeeCents: 0,
  transactionServiceFeeCents: 0,
  payoutableAmountCents: 0,
};

async function refundRows(transactionId: string) {
  return db.refundRecord.findMany({
    where: { paymentTransactionId: transactionId },
    select: { vendorId: true, status: true, refundAmountCents: true, gatewayFeeRefundCents: true, platformFeeRefundCents: true, providerEventId: true, monthKey: true },
  });
}

describe("A9-01 ① both ways of finishing an oversold refund settle the same", { timeout: 60_000 }, () => {
  it("closing as refunded at PayUni books the same refund and fees as a platform PayUni refund", async () => {
    const viaApi = await tenant("api");
    const viaProvider = await tenant("provider");
    const api = await oversoldPayment(viaApi);
    const provider = await oversoldPayment(viaProvider);
    // Before either: the merchant would be paid the whole payment less both fees.
    expect(await merchantSettlement(viaProvider.vendor.id)).toMatchObject({
      grossRevenueCents: PRICE_CENTS, paymentGatewayFeeCents: GATEWAY_FEE_CENTS, transactionServiceFeeCents: PLATFORM_FEE_CENTS,
      payoutableAmountCents: PRICE_CENTS - GATEWAY_FEE_CENTS - PLATFORM_FEE_CENTS,
    });

    await refundThroughPayUni(viaApi, api);
    const closed = await closeAtProvider(provider);

    expect(spies.refundPayment).toHaveBeenCalledOnce(); // only the API path calls PayUni
    const monthKey = settlementMonthKeyOf(new Date());
    expect(closed).toEqual({
      status: "closed", webhookEventId: provider.workItemId, transactionId: provider.transactionId, hold: "none",
      providerRefund: { refundRecordId: expect.any(String), refundAmountCents: PRICE_CENTS, gatewayFeeRefundCents: GATEWAY_FEE_CENTS, platformFeeRefundCents: PLATFORM_FEE_CENTS, monthKey },
    });
    expect(await merchantSettlement(viaApi.vendor.id)).toEqual(NO_SALE_SETTLEMENT);
    expect(await merchantSettlement(viaProvider.vendor.id)).toEqual(await merchantSettlement(viaApi.vendor.id));

    // The booking itself: one processed refund of the server's amounts, the payment refunded,
    // the order unchanged with its refund.oversold timeline entry, the work item closed by finance.
    expect(await refundRows(provider.transactionId)).toEqual([{
      vendorId: viaProvider.vendor.id, status: "processed", refundAmountCents: PRICE_CENTS,
      gatewayFeeRefundCents: GATEWAY_FEE_CENTS, platformFeeRefundCents: PLATFORM_FEE_CENTS,
      providerEventId: oversoldProviderRefundEventId(provider.transactionId), monthKey,
    }]);
    expect(await db.paymentTransaction.findUniqueOrThrow({ where: { id: provider.transactionId }, select: { status: true, refundedAmountCents: true } }))
      .toEqual({ status: "refunded", refundedAmountCents: PRICE_CENTS });
    expect(await db.commerceOrder.findUniqueOrThrow({ where: { id: provider.orderId }, select: { status: true, paidAmountCents: true, refundedAmountCents: true } }))
      .toEqual({ status: "expired", paidAmountCents: 0, refundedAmountCents: 0 });
    expect(await db.commerceOrderRefund.count({ where: { vendorId: viaProvider.vendor.id } })).toBe(0);
    expect(await db.commerceOrderEvent.findMany({ where: { vendorId: viaProvider.vendor.id, orderId: provider.orderId, eventType: "refund.oversold" }, select: { sanitizedData: true } }))
      .toEqual([{ sanitizedData: expect.objectContaining({ paymentTransactionId: provider.transactionId, amountCents: PRICE_CENTS, cumulativeAmountCents: PRICE_CENTS }) }]);
    expect(await db.webhookEvent.findUniqueOrThrow({ where: { id: provider.workItemId }, select: { status: true, errorMessage: true } }))
      .toEqual({ status: MANUAL_RECONCILIATION_RESOLVED_STATUS, errorMessage: manualReconciliationCloseResolution("refunded_at_provider") });
    expect(await db.product.findUniqueOrThrow({ where: { id: viaProvider.product.id }, select: { inventory: true } })).toEqual({ inventory: 0 });
    const audit = await db.auditLog.findFirstOrThrow({ where: { targetId: provider.workItemId, action: "payment_webhook_manual_reconciliation_closed" } });
    expect(audit.after).toMatchObject({ closeReason: "refunded_at_provider", transactionStatus: "refunded", providerRefund: { refundAmountCents: PRICE_CENTS, gatewayFeeRefundCents: GATEWAY_FEE_CENTS, platformFeeRefundCents: PLATFORM_FEE_CENTS } });
    // Review MINOR-4: the payment's own audit trail shows the refund, with the finance note.
    const paymentAudit = await db.auditLog.findMany({ where: { targetType: "PaymentTransaction", targetId: provider.transactionId, action: "refund_payment_transaction" } });
    expect(paymentAudit).toHaveLength(1);
    expect(paymentAudit[0]).toMatchObject({ vendorId: viaProvider.vendor.id, actorId: finance.id, actorLabel: "platform_admin", userAgent: "synthetic-agent" });
    expect(paymentAudit[0]!.before).toEqual({ status: "paid", grossAmountCents: PRICE_CENTS, refundedAmountCents: 0, gatewayFeeCents: GATEWAY_FEE_CENTS, platformFeeCents: PLATFORM_FEE_CENTS });
    expect(paymentAudit[0]!.after).toMatchObject({
      status: "refunded", refundedAmountCents: PRICE_CENTS, source: "oversold_refunded_at_provider_close", closeNote: "合成：PayUni 後台退款",
      providerRefund: { refundRecordId: closed.status === "closed" ? closed.providerRefund?.refundRecordId : null, refundAmountCents: PRICE_CENTS, monthKey },
    });
  });

  it("refuses a refunded-at-PayUni close without a note (refund number or date), and writes nothing", async () => {
    const t = await tenant("no-note");
    const o = await oversoldPayment(t);
    for (const note of [null, "   "]) {
      await expect(closeManualReconciliationEvent({ webhookEventId: o.workItemId, actorId: finance.id, reason: "refunded_at_provider", note }))
        .resolves.toEqual({ status: "note_required" });
    }
    expect(await db.webhookEvent.findUniqueOrThrow({ where: { id: o.workItemId }, select: { status: true } })).toEqual({ status: MANUAL_RECONCILIATION_STATUS });
    expect(await refundRows(o.transactionId)).toEqual([]);
    expect(await db.paymentTransaction.findUniqueOrThrow({ where: { id: o.transactionId }, select: { status: true } })).toEqual({ status: "paid" });
    expect(await db.auditLog.count({ where: { targetId: o.workItemId, action: "payment_webhook_manual_reconciliation_closed" } })).toBe(0);
    expect(await db.auditLog.count({ where: { targetId: o.transactionId, action: "refund_payment_transaction" } })).toBe(0);
  });

  it("review MINOR-3: PayUni's own full-refund notice before the close also returns both fees, so all three ways settle the same", async () => {
    const t = await tenant("notice-first");
    const o = await oversoldPayment(t);
    // PayUni reports no fee refund on its notice; the oversold policy still returns both remaining fees.
    await processPaymentWebhook(PaymentWebhookPayload.parse({
      provider: "payuni", eventId: `refund-notice-${randomUUID()}`, eventType: "refunded", vendorId: t.vendor.id, orderNumber: o.orderNumber,
      refundAmountCents: PRICE_CENTS, currency: "TWD",
    }));

    expect((await refundRows(o.transactionId)).map(({ refundAmountCents, gatewayFeeRefundCents, platformFeeRefundCents }) => ({ refundAmountCents, gatewayFeeRefundCents, platformFeeRefundCents })))
      .toEqual([{ refundAmountCents: PRICE_CENTS, gatewayFeeRefundCents: GATEWAY_FEE_CENTS, platformFeeRefundCents: PLATFORM_FEE_CENTS }]);
    expect(await merchantSettlement(t.vendor.id)).toEqual(NO_SALE_SETTLEMENT);
    // The full refund finished the work item; a close afterwards books nothing more.
    expect(await db.webhookEvent.findUniqueOrThrow({ where: { id: o.workItemId }, select: { status: true } })).toEqual({ status: MANUAL_RECONCILIATION_RESOLVED_STATUS });
    await expect(closeAtProvider(o)).resolves.toEqual({ status: "already_closed" });
    expect(await refundRows(o.transactionId)).toHaveLength(1);
  });

  it("a partial PayUni notice keeps its reported fees; the full refund of the rest returns whatever fee is left", async () => {
    const t = await tenant("notice-partial");
    const o = await oversoldPayment(t);
    await processPaymentWebhook(PaymentWebhookPayload.parse({
      provider: "payuni", eventId: `refund-part-${randomUUID()}`, eventType: "partially_refunded", vendorId: t.vendor.id, orderNumber: o.orderNumber,
      refundAmountCents: 500, currency: "TWD",
    }));
    await expect(closeAtProvider(o)).resolves.toMatchObject({
      status: "closed",
      providerRefund: { refundAmountCents: PRICE_CENTS - 500, gatewayFeeRefundCents: GATEWAY_FEE_CENTS, platformFeeRefundCents: PLATFORM_FEE_CENTS },
    });
    expect(await merchantSettlement(t.vendor.id)).toEqual(NO_SALE_SETTLEMENT);
  });

  it("returns only what is left after an earlier partial platform refund", async () => {
    const t = await tenant("partial");
    const o = await oversoldPayment(t);
    await expect(executePayUniRefund({
      db, vendorId: t.vendor.id, transactionId: o.transactionId, refundAmountCents: 500, gatewayFeeRefundCents: 10, platformFeeRefundCents: 0,
      reason: "合成：部分退款", actor: finance,
    })).resolves.toMatchObject({ disposition: "completed", transaction: { status: "partially_refunded" } });

    await expect(closeAtProvider(o)).resolves.toMatchObject({
      status: "closed",
      providerRefund: { refundAmountCents: PRICE_CENTS - 500, gatewayFeeRefundCents: GATEWAY_FEE_CENTS - 10, platformFeeRefundCents: PLATFORM_FEE_CENTS },
    });
    expect(await merchantSettlement(t.vendor.id)).toEqual(NO_SALE_SETTLEMENT);
  });

  it("closing as other books nothing: the payment and the settlement stay as they were", async () => {
    const t = await tenant("other");
    const o = await oversoldPayment(t);
    const before = await merchantSettlement(t.vendor.id);
    const closed = await closeManualReconciliationEvent({ webhookEventId: o.workItemId, actorId: finance.id, reason: "other", note: "合成：線下處理" });
    expect(closed).toEqual({ status: "closed", webhookEventId: o.workItemId, transactionId: o.transactionId, hold: "none" });
    expect(await refundRows(o.transactionId)).toEqual([]);
    expect(await db.paymentTransaction.findUniqueOrThrow({ where: { id: o.transactionId }, select: { status: true } })).toEqual({ status: "paid" });
    expect(await merchantSettlement(t.vendor.id)).toEqual(before);
  });

  it("refuses while a platform refund of the payment is still waiting for PayUni, and writes nothing", async () => {
    const t = await tenant("in-progress");
    const o = await oversoldPayment(t);
    // The reservation the PayUni refund API path writes before calling PayUni.
    await db.refundRecord.create({
      data: { vendorId: t.vendor.id, paymentTransactionId: o.transactionId, providerEventId: `request:${randomBytes(16).toString("hex")}`, monthKey: settlementMonthKeyOf(new Date()), refundAmountCents: PRICE_CENTS, status: "pending" },
    });

    await expect(closeAtProvider(o)).resolves.toEqual({ status: "refund_in_progress" });
    expect(await db.webhookEvent.findUniqueOrThrow({ where: { id: o.workItemId }, select: { status: true } })).toEqual({ status: MANUAL_RECONCILIATION_STATUS });
    expect((await refundRows(o.transactionId)).map((row) => row.status)).toEqual(["pending"]);
    expect(await db.paymentTransaction.findUniqueOrThrow({ where: { id: o.transactionId }, select: { status: true } })).toEqual({ status: "paid" });
    expect(await db.auditLog.count({ where: { targetId: o.workItemId, action: "payment_webhook_manual_reconciliation_closed" } })).toBe(0);
  });
});

describe("A9-01 ① replay never books twice", { timeout: 60_000 }, () => {
  it("a second close, concurrent closes, a direct re-book, a paid replay and a late refund notice add nothing", async () => {
    const t = await tenant("replay");
    const o = await oversoldPayment(t);
    const [first, second] = await Promise.allSettled([closeAtProvider(o), closeAtProvider(o)]);
    const results = [first, second].map((entry) => entry.status === "fulfilled" ? entry.value.status : "conflict");
    // One close books; the other sees it closed (or loses the serializable race and writes nothing).
    expect(results.filter((status) => status === "closed")).toHaveLength(1);
    expect(results.filter((status) => status !== "closed").every((status) => status === "already_closed" || status === "conflict")).toBe(true);
    const settled = await merchantSettlement(t.vendor.id);
    expect(settled).toEqual(NO_SALE_SETTLEMENT);

    await expect(closeAtProvider(o)).resolves.toEqual({ status: "already_closed" });
    await expect(db.$transaction((tx) => bookOversoldProviderRefund(tx, { vendorId: t.vendor.id, paymentTransactionId: o.transactionId, now: new Date(), actor: directActor })))
      .resolves.toEqual({ status: "not_applicable" });
    // The same paid callback again (Return / Notify / reconciler) changes nothing.
    await processPaymentWebhook(PaymentWebhookPayload.parse({
      provider: "payuni", eventId: `${o.tradeNo}:1:replay`, eventType: "paid", vendorId: t.vendor.id, orderNumber: o.orderNumber,
      providerTradeNo: o.tradeNo, grossAmountCents: PRICE_CENTS, currency: "TWD",
    }));
    // Review MINOR-3: if PayUni notifies the back-office refund afterwards, it is processed as a
    // replay of the booked refund (twice, too): no second booking and no failed event to dismiss.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(processPaymentWebhook(PaymentWebhookPayload.parse({
        provider: "payuni", eventId: `refund-late-${randomUUID()}`, eventType: "refunded", vendorId: t.vendor.id, orderNumber: o.orderNumber,
        refundAmountCents: PRICE_CENTS, currency: "TWD",
      }))).resolves.toBeDefined();
    }
    // A notice of some other amount is not that refund: it is still refused (nothing is left to refund).
    await expect(processPaymentWebhook(PaymentWebhookPayload.parse({
      provider: "payuni", eventId: `refund-other-${randomUUID()}`, eventType: "partially_refunded", vendorId: t.vendor.id, orderNumber: o.orderNumber,
      refundAmountCents: 500, currency: "TWD",
    }))).rejects.toThrow();

    expect(await refundRows(o.transactionId)).toHaveLength(1);
    expect(await db.paymentTransaction.findUniqueOrThrow({ where: { id: o.transactionId }, select: { status: true, refundedAmountCents: true } }))
      .toEqual({ status: "refunded", refundedAmountCents: PRICE_CENTS });
    expect(await db.commerceOrderEvent.count({ where: { vendorId: t.vendor.id, orderId: o.orderId, eventType: "refund.oversold" } })).toBe(1);
    expect(await merchantSettlement(t.vendor.id)).toEqual(settled);
  });
});

describe("A9-01 ① tenant isolation", { timeout: 60_000 }, () => {
  it("a work item of vendor B that names vendor A's payment books nothing on either vendor", async () => {
    const a = await tenant("iso-a");
    const b = await tenant("iso-b");
    const victim = await oversoldPayment(a);
    const aBefore = await merchantSettlement(a.vendor.id);
    // A malformed work item: B's vendor, A's payment id in both the event id and the payload.
    const foreign = await db.webhookEvent.create({
      data: {
        vendorId: b.vendor.id, provider: "demo", eventId: oversoldReconciliationEventId(victim.transactionId), eventType: MANUAL_RECONCILIATION_EVENT_TYPE,
        status: MANUAL_RECONCILIATION_STATUS, maxRetries: 0, errorMessage: "Manual reconciliation required: oversold_after_expiry",
        payload: { reconciliation: { reason: "oversold_after_expiry", orderNumber: victim.orderNumber, tradeStatus: "1", matchedTransaction: victim.transactionId } },
      },
    });

    await expect(closeManualReconciliationEvent({ webhookEventId: foreign.id, actorId: finance.id, reason: "refunded_at_provider", note: "合成：PayUni 退款編號" }))
      .resolves.toEqual({ status: "closed", webhookEventId: foreign.id, transactionId: null, hold: "none" });

    expect(await refundRows(victim.transactionId)).toEqual([]);
    expect(await db.paymentTransaction.findUniqueOrThrow({ where: { id: victim.transactionId }, select: { status: true } })).toEqual({ status: "paid" });
    expect(await db.webhookEvent.findUniqueOrThrow({ where: { id: victim.workItemId }, select: { status: true } })).toEqual({ status: MANUAL_RECONCILIATION_STATUS });
    expect(await merchantSettlement(a.vendor.id)).toEqual(aBefore);
    expect(await db.refundRecord.count({ where: { vendorId: b.vendor.id } })).toBe(0);
    // Booking is bound to the vendor it is called for.
    await expect(db.$transaction((tx) => bookOversoldProviderRefund(tx, { vendorId: b.vendor.id, paymentTransactionId: victim.transactionId, now: new Date(), actor: directActor })))
      .resolves.toEqual({ status: "not_applicable" });
    expect(await refundRows(victim.transactionId)).toEqual([]);
  });

  it("booking one vendor's refund leaves another vendor's settlement unchanged", async () => {
    const a = await tenant("iso-c");
    const b = await tenant("iso-d");
    const oa = await oversoldPayment(a);
    await oversoldPayment(b);
    const bBefore = await merchantSettlement(b.vendor.id);
    await expect(closeAtProvider(oa)).resolves.toMatchObject({ status: "closed", providerRefund: { refundAmountCents: PRICE_CENTS } });
    expect(await merchantSettlement(b.vendor.id)).toEqual(bBefore);
    expect(await merchantSettlement(a.vendor.id)).toEqual(NO_SALE_SETTLEMENT);
  });
});

describe("A9-01 ② a settlement cannot be locked over an open oversold refund", { timeout: 60_000 }, () => {
  async function signInFinance() {
    const user = await db.user.create({
      data: { name: "合成財務管理員", email: `a9-finance-${randomUUID()}@example.test`, passwordHash: "synthetic-only", platformRole: "platform_admin",
        mfaFactor: { create: { secretEncrypted: "synthetic-not-decrypted" } } },
    });
    created.userIds.push(user.id);
    const token = randomBytes(32).toString("base64url");
    await db.userSession.create({
      data: { userId: user.id, vendorId: null, tokenHash: createHash("sha256").update(token).digest("hex"), mfaVerifiedAt: new Date(), expiresAt: new Date(Date.now() + 60 * 60_000) },
    });
    spies.token = token;
  }

  /**
   * A20-11: a month can be locked only after it ended, so these current-month
   * settlements are locked on the first day of the next month. Only `Date`
   * moves, and only during the call; the session is renewed for that day.
   */
  async function afterThisMonth<T>(run: () => Promise<T>) {
    const { end } = monthRange(settlementMonthKeyOf(new Date()));
    const token = createHash("sha256").update(spies.token).digest("hex");
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(end.getTime() + 60 * 60_000) });
    try {
      await db.userSession.updateMany({ where: { tokenHash: token }, data: { createdAt: new Date(), mfaVerifiedAt: new Date(), expiresAt: new Date(Date.now() + 60 * 60_000) } });
      return await run();
    } finally {
      vi.useRealTimers();
      await db.userSession.updateMany({ where: { tokenHash: token }, data: { createdAt: new Date(), mfaVerifiedAt: new Date(), expiresAt: new Date(Date.now() + 60 * 60_000) } });
    }
  }

  async function lock(settlementId: string) {
    // A21-01: a draft last written before its month ended is refused first; these stand for drafts generated on the day they are locked.
    const { end } = monthRange(settlementMonthKeyOf(new Date()));
    await db.settlement.updateMany({ where: { id: settlementId }, data: { updatedAt: end } });
    const form = new FormData();
    form.set("id", settlementId);
    try {
      await afterThisMonth(() => lockSettlementAction(form));
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    return "no-redirect";
  }

  async function lockedAt(settlementId: string) {
    return (await db.settlement.findUniqueOrThrow({ where: { id: settlementId }, select: { lockedAt: true } })).lockedAt;
  }

  it("refuses the lock until the refund is finished, then locks a settlement with no revenue and no fee", async () => {
    await signInFinance();
    const t = await tenant("lock");
    const o = await oversoldPayment(t);
    const monthKey = settlementMonthKeyOf(new Date());
    // Generating a draft is allowed: it only shows the numbers.
    const draft = await generateSettlementForVendor(t.vendor.id, monthKey);
    expect(draft.settlement.payoutableAmountCents).toBe(BigInt(PRICE_CENTS - GATEWAY_FEE_CENTS - PLATFORM_FEE_CENTS));

    expect(await lock(draft.settlement.id)).toBe(`redirect:/admin/billing/settlements?error=oversold_refund_pending&settlement=${draft.settlement.id}`);
    expect(await lockedAt(draft.settlement.id)).toBeNull();
    await expect(afterThisMonth(() => db.$transaction((tx) => assertSettlementLockable(tx, draft.settlement), { isolationLevel: "Serializable" })))
      .rejects.toBeInstanceOf(SettlementOversoldRefundPendingError);

    // Finance refunds at PayUni and closes the work item: the refund lands in this open month,
    // so the draft is stale until it is generated again.
    await expect(closeAtProvider(o)).resolves.toMatchObject({ status: "closed", providerRefund: { monthKey } });
    expect(await lock(draft.settlement.id)).toBe("redirect:/admin/billing/settlements?error=stale_settlement");
    const regenerated = await generateSettlementForVendor(t.vendor.id, monthKey);
    expect(regenerated.settlement).toMatchObject({ grossRevenueCents: BigInt(0), paymentGatewayFeeCents: BigInt(0), transactionServiceFeeCents: BigInt(0), payoutableAmountCents: BigInt(0) });
    expect(await lock(regenerated.settlement.id)).toBe("redirect:/admin/billing/settlements");
    expect(await lockedAt(regenerated.settlement.id)).toBeInstanceOf(Date);
  });

  it("another vendor's open oversold refund does not block this vendor's lock", async () => {
    await signInFinance();
    const blocked = await tenant("lock-a");
    const free = await tenant("lock-b");
    await oversoldPayment(blocked);
    const monthKey = settlementMonthKeyOf(new Date());
    const freeSettlement = (await generateSettlementForVendor(free.vendor.id, monthKey)).settlement;
    const blockedSettlement = (await generateSettlementForVendor(blocked.vendor.id, monthKey)).settlement;

    expect(await lock(freeSettlement.id)).toBe("redirect:/admin/billing/settlements");
    expect(await lockedAt(freeSettlement.id)).toBeInstanceOf(Date);
    expect(await lock(blockedSettlement.id)).toBe(`redirect:/admin/billing/settlements?error=oversold_refund_pending&settlement=${blockedSettlement.id}`);
    expect(await lockedAt(blockedSettlement.id)).toBeNull();
  });

  it("review MAJOR-1 (D-32 kept): a payment collected last month blocks last month's lock until it is booked; then last month pays it out and this month deducts it", async () => {
    await signInFinance();
    const t = await tenant("lock-prev");
    const o = await oversoldPayment(t);
    const now = new Date();
    const thisMonth = settlementMonthKeyOf(now);
    const lastMonth = settlementMonthKeyOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15)));
    // The money was collected in the middle of last month.
    await db.paymentTransaction.update({ where: { id: o.transactionId }, data: { occurredAt: new Date(`${lastMonth}-15T03:00:00.000Z`) } });
    const lastDraft = (await generateSettlementForVendor(t.vendor.id, lastMonth)).settlement;
    expect(lastDraft.payoutableAmountCents).toBe(BigInt(PRICE_CENTS - GATEWAY_FEE_CENTS - PLATFORM_FEE_CENTS));

    // Still open: last month cannot be locked.
    expect(await lock(lastDraft.id)).toBe(`redirect:/admin/billing/settlements?error=oversold_refund_pending&settlement=${lastDraft.id}`);
    expect(await lockedAt(lastDraft.id)).toBeNull();

    // Finance refunds at PayUni and closes the work item this month: D-32 / F-039 book the refund into this month.
    await expect(closeAtProvider(o)).resolves.toMatchObject({ status: "closed", providerRefund: { monthKey: thisMonth } });
    // Last month's own refunds did not change, so it locks as generated, paying the payment out.
    expect(await lock(lastDraft.id)).toBe("redirect:/admin/billing/settlements");
    const lastLocked = await db.settlement.findUniqueOrThrow({ where: { id: lastDraft.id }, select: { lockedAt: true, refundAmountCents: true, payoutableAmountCents: true, finalPayoutAmountCents: true } });
    expect(lastLocked).toEqual({
      lockedAt: expect.any(Date), refundAmountCents: BigInt(0),
      payoutableAmountCents: BigInt(PRICE_CENTS - GATEWAY_FEE_CENTS - PLATFORM_FEE_CENTS), finalPayoutAmountCents: BigInt(PRICE_CENTS - GATEWAY_FEE_CENTS - PLATFORM_FEE_CENTS),
    });
    // This month carries the matching deduction: the refund and both fees come back, nothing is earned.
    expect(await merchantSettlement(t.vendor.id, thisMonth)).toMatchObject({
      grossRevenueBeforeRefundCents: 0,
      refundAmountCents: PRICE_CENTS,
      gatewayFeeRefundCents: GATEWAY_FEE_CENTS,
      platformFeeRefundCents: PLATFORM_FEE_CENTS,
      payoutableAmountCents: -(PRICE_CENTS - GATEWAY_FEE_CENTS - PLATFORM_FEE_CENTS),
    });
    const thisDraft = (await generateSettlementForVendor(t.vendor.id, thisMonth)).settlement;
    expect(thisDraft).toMatchObject({ payoutableAmountCents: BigInt(-(PRICE_CENTS - GATEWAY_FEE_CENTS - PLATFORM_FEE_CENTS)), finalPayoutAmountCents: BigInt(0) });
  });

  it("A20-11: an oversold payment booked after its month was locked joins this month, where its refund takes it out again", async () => {
    await signInFinance();
    const t = await tenant("lock-late");
    const thisMonth = settlementMonthKeyOf(new Date());
    const lastMonth = settlementMonthKeyOf(new Date(monthRange(thisMonth).start.getTime() - 1));
    expect(await lock((await generateSettlementForVendor(t.vendor.id, lastMonth)).settlement.id)).toBe("redirect:/admin/billing/settlements");
    const o = await oversoldPayment(t, new Date(`${lastMonth}-28T03:00:00.000Z`));
    await expect(db.paymentTransaction.findUniqueOrThrow({ where: { id: o.transactionId } })).resolves.toMatchObject({ occurredAt: new Date(`${lastMonth}-28T03:00:00.000Z`), settlementMonthKey: thisMonth });
    const draft = (await generateSettlementForVendor(t.vendor.id, thisMonth)).settlement;
    expect(draft.payoutableAmountCents).toBe(BigInt(PRICE_CENTS - GATEWAY_FEE_CENTS - PLATFORM_FEE_CENTS));
    expect(await lock(draft.id)).toBe(`redirect:/admin/billing/settlements?error=oversold_refund_pending&settlement=${draft.id}`);
    await expect(closeAtProvider(o)).resolves.toMatchObject({ status: "closed", providerRefund: { monthKey: thisMonth } });
    expect(await merchantSettlement(t.vendor.id)).toEqual(NO_SALE_SETTLEMENT);
    expect(await lock((await generateSettlementForVendor(t.vendor.id, thisMonth)).settlement.id)).toBe("redirect:/admin/billing/settlements");
  });

  it("the close action sends a refunded-at-PayUni close without a note back to the work item, then books it with one", async () => {
    await signInFinance();
    const t = await tenant("action-note");
    const o = await oversoldPayment(t);
    const closeForm = (note: string) => {
      const form = new FormData();
      form.set("id", o.workItemId);
      form.set("reason", "refunded_at_provider");
      form.set("note", note);
      form.set("confirm", "yes");
      return form;
    };
    const run = async (form: FormData) => {
      try {
        await closeManualReconciliationAction(form);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      return "no-redirect";
    };
    expect(await run(closeForm(""))).toBe(`redirect:/admin/billing/webhooks/${o.workItemId}?closeError=note_required_provider_refund`);
    expect(await refundRows(o.transactionId)).toEqual([]);
    expect(await run(closeForm("合成：PayUni 退款編號 R-1"))).toBe(`redirect:/admin/billing/webhooks/${o.workItemId}?close=refund_booked`);
    expect(await refundRows(o.transactionId)).toHaveLength(1);
  });

  it("the settlements page lists the work items that refused the lock, each linked to its page, and only this vendor's", async () => {
    await signInFinance();
    const blocked = await tenant("page-a");
    const other = await tenant("page-b");
    const first = await oversoldPayment(blocked);
    // Restock the one unit so the same product can be oversold a second time.
    await db.product.update({ where: { id: blocked.product.id }, data: { inventory: 1 } });
    const second = await oversoldPayment(blocked);
    const foreign = await oversoldPayment(other);
    const settlement = (await generateSettlementForVendor(blocked.vendor.id, settlementMonthKeyOf(new Date()))).settlement;
    const refused = await lock(settlement.id);
    expect(refused).toBe(`redirect:/admin/billing/settlements?error=oversold_refund_pending&settlement=${settlement.id}`);

    const html = renderToStaticMarkup(await AdminBillingSettlementsPage({ searchParams: Promise.resolve({ error: "oversold_refund_pending", settlement: settlement.id }) }));
    expect(html).toContain('data-testid="oversold-lock-blockers"');
    expect(html).toContain(`href="/admin/billing/webhooks/${first.workItemId}"`);
    expect(html).toContain(`href="/admin/billing/webhooks/${second.workItemId}"`);
    expect(html).not.toContain(`href="/admin/billing/webhooks/${foreign.workItemId}"`);
    expect(html).toContain("（2 筆）");
    expect(html).not.toContain('data-testid="oversold-lock-blockers-cleared"');
    // Recheck NIT-1: once both are finished, the same address says so instead of an empty list.
    for (const work of [first, second]) {
      await closeManualReconciliationEvent({ webhookEventId: work.workItemId, actorId: finance.id, reason: "other", note: "合成：線下處理" });
    }
    const cleared = renderToStaticMarkup(await AdminBillingSettlementsPage({ searchParams: Promise.resolve({ error: "oversold_refund_pending", settlement: settlement.id }) }));
    expect(cleared).toContain('data-testid="oversold-lock-blockers-cleared"');
    expect(cleared).toContain("目前已沒有擋住的售完退款工作，請再鎖定一次");
    expect(cleared).not.toContain('data-testid="oversold-lock-blockers"');
    expect(cleared).not.toContain("（0 筆）");
    // A malformed or unknown settlement id lists nothing.
    for (const id of ["../x", "unknown-settlement"]) {
      const plain = renderToStaticMarkup(await AdminBillingSettlementsPage({ searchParams: Promise.resolve({ error: "oversold_refund_pending", settlement: id }) }));
      expect(plain).not.toContain('data-testid="oversold-lock-blockers"');
    }
  });

  it("counts open refunds collected in or before the month, never later ones or closed ones", async () => {
    const t = await tenant("lock-months");
    const o = await oversoldPayment(t);
    const thisMonth = settlementMonthKeyOf(new Date());
    const previousMonth = settlementMonthKeyOf(new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1)));
    const count = (monthKey: string) => db.$transaction((tx) => openOversoldRefundsBlockingLock(tx, { vendorId: t.vendor.id, monthKey }));

    expect(await count(thisMonth)).toBe(1);
    // Its refund will be booked into this or a later open month, so later months wait too.
    expect(await count(nextSettlementMonthKey(thisMonth))).toBe(1);
    // A payment collected after the month ended is neither its revenue nor its refund.
    expect(await count(previousMonth)).toBe(0);

    await closeManualReconciliationEvent({ webhookEventId: o.workItemId, actorId: finance.id, reason: "other", note: "合成：線下處理" });
    expect(await count(thisMonth)).toBe(0);
  });
});
