import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A7 PR ② (R-08) against PostgreSQL: a verified paid callback that arrives
// after the checkout's stock reservation was released and finds the stock
// gone. Payments, orders, reservations, stock, commissions, reconciliation
// events and refunds are real rows in the disposable loopback database. Only
// monitoring, the post-commit hooks (receipt send, invoice, `payment_paid`
// automation, tracking) and the PayUni refund API are spies; every spy calls
// through unless a test says otherwise. All data is synthetic.
const spies = vi.hoisted(() => ({
  captureOperationalError: vi.fn(),
  stages: [] as string[],
  invoice: vi.fn(),
  automation: vi.fn(),
  tracking: vi.fn(),
  refundPayment: vi.fn(async (input: { transaction: { providerTradeNo: string | null } }) => ({
    providerEventId: `refund-${input.transaction.providerTradeNo ?? "none"}-${Math.random().toString(36).slice(2, 8)}`,
  })),
  /** Session token of the synthetic platform finance admin for the refund action. */
  token: "",
}));

// The real session lookup and MFA step-up guard the refund action; only the
// cookie jar, redirects, CSRF and cache revalidation are synthetic.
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
vi.mock("@/lib/monitoring", async (original) => ({
  ...await original<typeof import("@/lib/monitoring")>(),
  captureOperationalError: spies.captureOperationalError,
}));
vi.mock("@/lib/payment-webhook-errors", async (original) => {
  const actual = await original<typeof import("@/lib/payment-webhook-errors")>();
  return {
    ...actual,
    withPaymentWebhookStage: (stage: Parameters<typeof actual.withPaymentWebhookStage>[0], work: () => Promise<unknown>) => {
      spies.stages.push(stage);
      return actual.withPaymentWebhookStage(stage, work);
    },
  };
});
vi.mock("@/lib/email-delivery-immediate", async (original) => ({
  ...await original<typeof import("@/lib/email-delivery-immediate")>(),
  scheduleImmediateEmailDispatch: vi.fn(),
}));
vi.mock("@/lib/taiwan-electronic-invoice", async (original) => {
  const actual = await original<typeof import("@/lib/taiwan-electronic-invoice")>();
  return {
    ...actual,
    reconcileElectronicInvoiceAfterPayment: (...args: Parameters<typeof actual.reconcileElectronicInvoiceAfterPayment>) => {
      spies.invoice(...args);
      return actual.reconcileElectronicInvoiceAfterPayment(...args);
    },
  };
});
vi.mock("@/lib/payment-paid-automation", async (original) => ({
  ...await original<typeof import("@/lib/payment-paid-automation")>(),
  runPaymentPaidAutomationAfterCommit: async (input: unknown) => { spies.automation(input); return "scheduled"; },
}));
vi.mock("@/lib/tracking-purchase-outbox", async (original) => {
  const actual = await original<typeof import("@/lib/tracking-purchase-outbox")>();
  return {
    ...actual,
    enqueuePaidPurchaseTracking: (...args: Parameters<typeof actual.enqueuePaidPurchaseTracking>) => {
      spies.tracking(...args);
      return actual.enqueuePaidPurchaseTracking(...args);
    },
  };
});
vi.mock("@/lib/payment-providers", async (original) => {
  const actual = await original<typeof import("@/lib/payment-providers")>();
  return {
    ...actual,
    // Only the PayUni refund API is synthetic; the webhook route keeps the real demo adapter.
    getPaymentProvider: (...args: Parameters<typeof actual.getPaymentProvider>) => args[0] === "payuni"
      ? { ...actual.getPaymentProvider(...args), refundPayment: spies.refundPayment }
      : actual.getPaymentProvider(...args),
  };
});

import { refundPaymentTransactionAction } from "@/app/actions";
import { POST as paymentWebhookRoute } from "@/app/api/webhooks/payments/route";
import { createCommerceOrderForCheckout } from "@/lib/commerce-orders";
import { getDb } from "@/lib/db";
import {
  applyCancelledOrderPaidInventory,
  CANCELLED_ORDER_COMMITTED_RESERVATION,
  createReservedPaymentTransaction,
  INVENTORY_RESERVATION_TTL_MS,
  InventoryReservationInputError,
  InventoryUnavailableError,
  reacquireReleasedCheckoutInventory,
  releaseExpiredInventoryReservations,
} from "@/lib/inventory-reservations";
import { PAID_WEBHOOK_HOLD_MS } from "@/lib/inventory-paid-webhook-hold";
import { claimPaymentWebhookEvent } from "@/lib/payment-webhook-event-claim";
import { freezeMerchantAffiliateCheckout } from "@/lib/merchant-affiliate-policy-service";
import { classifyPaymentWebhookFailure } from "@/lib/payment-webhook-errors";
import { closeManualReconciliationEvent } from "@/lib/payment-webhook-manual-reconciliation-close";
import {
  MANUAL_RECONCILIATION_RESOLVED_STATUS,
  MANUAL_RECONCILIATION_STATUS,
  oversoldReconciliationEventId,
} from "@/lib/payment-webhook-manual-reconciliation";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { executePayUniRefund } from "@/lib/payuni-refund-execution";
import { reconcilePayUniRefund } from "@/lib/payuni-refund-reconciliation";
import { resumeVendor, suspendVendor } from "@/lib/vendor-suspension";
import { retryWebhookEvent } from "@/lib/webhook-retry";

const db = getDb();
const vendorIds: string[] = [];
const storedEventIds: string[] = [];
const PRICE_CENTS = 1_500;
const SYNTHETIC_CSRF_SECRET = "synthetic-oversold-db-test-secret-longer-than-32-bytes";

/** Paid-only stages that a fulfilled order passes and an oversold payment must never reach. */
const FULFILMENT_STAGES = [
  "ORDER_TRANSITION", "PAID_DELIVERY_DECRYPT", "TEAM_ATTRIBUTION", "COURSE",
  "MERCHANT_AFFILIATE", "LEGACY_COMMISSION", "PLATFORM_REFERRAL", "CLICK_CONVERSION",
] as const;

beforeEach(() => {
  spies.token = "";
  vi.stubEnv("CSRF_SECRET", SYNTHETIC_CSRF_SECRET);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://oversold.example.test");
  spies.captureOperationalError.mockClear();
  spies.stages.length = 0;
  spies.invoice.mockClear();
  spies.automation.mockClear();
  spies.tracking.mockClear();
  spies.refundPayment.mockClear();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await db.auditLog.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.webhookEvent.deleteMany({ where: { vendorId: { in: vendorIds } } });
  // Stored events that were never processed carry no vendor yet (A17 block).
  await db.webhookEvent.deleteMany({ where: { id: { in: storedEventIds.splice(0) } } });
  // Append-only commission and refund rows block a vendor delete; they stay in
  // the disposable database like the other payment DB tests leave them.
  for (const vendorId of vendorIds.splice(0)) {
    await db.vendor.delete({ where: { id: vendorId } }).catch(() => undefined);
  }
});

async function tenant(label: string, inventory = 1) {
  const key = randomUUID();
  const vendor = await db.vendor.create({
    data: { name: `超賣 ${label}`, slug: `oversold-${key}`, email: `oversold-${key}@example.test` },
  });
  vendorIds.push(vendor.id);
  const product = await db.product.create({
    data: { vendorId: vendor.id, name: "限量商品", slug: `oversold-product-${key}`, priceCents: PRICE_CENTS, currency: "TWD", inventory, isActive: true, fulfillmentTypeConfirmed: true },
  });
  const affiliate = await db.affiliate.create({
    data: { vendorId: vendor.id, name: "合成推廣者", code: `OVS${key.slice(0, 8).toUpperCase()}`, commissionRateBps: 1_000, isActive: true },
  });
  return { vendor, product, affiliate };
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

type CheckoutOptions = {
  provider?: "demo" | "payuni";
  /** Legacy flat-rate referral: the frozen referral code and signed click on the checkout row. */
  referral?: boolean;
  /** Merchant affiliate plan snapshot (sales counter and calculation on the paid path). */
  merchantPlan?: boolean;
  additionalProductIds?: string[];
  /** Creation time; defaults to one already past its reservation expiry. */
  createdAt?: Date;
  /** Order number; defaults to a fresh one (unique per provider). */
  orderNumber?: string;
};

/** The checkout route's reservation: server price, pending payment and canonical order in one transaction. */
async function checkout(t: Tenant, options: CheckoutOptions = {}) {
  const provider = options.provider ?? "demo";
  const orderNumber = options.orderNumber ?? `OVERSOLD-${randomUUID()}`;
  const checkoutIdempotencyKey = randomUUID();
  const click = options.referral
    ? await db.affiliateClick.create({ data: { vendorId: t.vendor.id, affiliateId: t.affiliate.id, referralCode: t.affiliate.code, visitorId: randomUUID(), landingPath: "/" } })
    : null;
  const additionalProducts = options.additionalProductIds
    ? await Promise.all(options.additionalProductIds.map(async (productId) => ({
        productId, expectedProductRevision: (await db.product.findUniqueOrThrow({ where: { id: productId } })).revision,
      })))
    : undefined;
  const transaction = await createReservedPaymentTransaction({
    vendorId: t.vendor.id,
    productId: t.product.id,
    additionalProducts,
    checkoutIdempotencyKey,
    now: options.createdAt ?? new Date(Date.now() - INVENTORY_RESERVATION_TTL_MS - 60_000),
    transactionData: {
      vendorId: t.vendor.id, checkoutIdempotencyKey, providerName: provider, orderNumber, paymentMode: "platform",
      grossAmountCents: PRICE_CENTS, netAmountCents: PRICE_CENTS, currency: "TWD", status: "pending",
      metadata: {
        productId: t.product.id,
        ...(click ? { referralCode: t.affiliate.code, affiliateClickId: click.id } : {}),
      },
    },
    createCommerceOrder: async (tx, payment) => {
      const order = await createCommerceOrderForCheckout(tx, {
        vendorId: t.vendor.id, productId: t.product.id, orderNumber, checkoutIdempotencyKey, paymentTransactionId: payment.id,
        totalAmountCents: PRICE_CENTS, currency: "TWD", buyer: { name: "合成買家", email: "oversold-buyer@example.test", phone: "0912345678" }, shipping: null,
      });
      if (options.merchantPlan) {
        await freezeMerchantAffiliateCheckout(tx, { vendorId: t.vendor.id, orderId: order.id, transactionId: payment.id, affiliateId: t.affiliate.id, referralCode: t.affiliate.code });
      }
    },
  });
  const order = await db.commerceOrder.findFirstOrThrow({ where: { vendorId: t.vendor.id, primaryPaymentTransactionId: transaction.id } });
  return { transactionId: transaction.id, orderNumber, orderId: order.id, provider, tradeNo: `TRADE-${randomUUID().slice(0, 12)}`, clickId: click?.id ?? null };
}
type Checkout = Awaited<ReturnType<typeof checkout>>;

/** The real inventory expiry job releases the reservation and expires payment and order. */
async function expire() {
  await releaseExpiredInventoryReservations(500, new Date());
}

function paid(t: Tenant, c: Checkout, eventId = `${c.tradeNo}:1`) {
  return PaymentWebhookPayload.parse({
    provider: c.provider, eventId, eventType: "paid", vendorId: t.vendor.id, orderNumber: c.orderNumber,
    providerTradeNo: c.tradeNo, grossAmountCents: PRICE_CENTS, currency: "TWD",
  });
}

async function stock(productId: string) {
  return (await db.product.findUniqueOrThrow({ where: { id: productId }, select: { inventory: true } })).inventory;
}

async function oversoldState(t: Tenant, c: Checkout) {
  const [transaction, order, reservation, orderEvents, reconciliation] = await Promise.all([
    db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } }),
    db.commerceOrder.findUniqueOrThrow({ where: { id: c.orderId } }),
    db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: c.transactionId } }),
    db.commerceOrderEvent.findMany({ where: { vendorId: t.vendor.id, orderId: c.orderId }, orderBy: { createdAt: "asc" } }),
    db.webhookEvent.findMany({ where: { eventId: oversoldReconciliationEventId(c.transactionId) } }),
  ]);
  return { transaction, order, reservation, orderEvents, reconciliation };
}

/** Both alerts of a recorded unfulfilled payment: A7 sold out and A8-04 cancelled order. */
const OVERSOLD_ALERT_OPERATIONS = new Set(["oversold_after_expiry", "paid_after_order_cancelled"]);

function oversoldAlerts() {
  return spies.captureOperationalError.mock.calls.filter(([, context]) => OVERSOLD_ALERT_OPERATIONS.has((context as { operation?: string } | undefined)?.operation ?? ""));
}

/** Everything a fulfilled paid order creates downstream, counted for one vendor. */
async function fulfilmentCounts(t: Tenant, c: Checkout) {
  const [commissions, ledger, calculations, counters, courseAllocations, teamAttributions, trackingDeliveries, receipts, invoices, learnerSources, paidEvents, platformReferrals] = await Promise.all([
    db.affiliateCommission.count({ where: { vendorId: t.vendor.id } }),
    db.affiliateCommissionLedgerEntry.count({ where: { vendorId: t.vendor.id } }),
    db.merchantAffiliateCalculation.count({ where: { vendorId: t.vendor.id } }),
    db.merchantAffiliateSalesCounter.count({ where: { vendorId: t.vendor.id } }),
    db.courseCommissionAllocation.count({ where: { vendorId: t.vendor.id } }),
    db.teamConversionAttribution.count({ where: { vendorId: t.vendor.id } }),
    db.trackingDelivery.count({ where: { vendorId: t.vendor.id } }),
    db.emailDelivery.count({ where: { vendorId: t.vendor.id, trigger: "order_paid" } }),
    db.electronicInvoice.count({ where: { vendorId: t.vendor.id } }),
    db.learnerNotificationSourceEvent.count({ where: { vendorId: t.vendor.id } }),
    db.commerceOrderEvent.count({ where: { vendorId: t.vendor.id, orderId: c.orderId, eventType: "payment.paid" } }),
    db.platformReferralCommission.count({ where: { paymentTransactionId: c.transactionId } }),
  ]);
  return { commissions, ledger, calculations, counters, courseAllocations, teamAttributions, trackingDeliveries, receipts, invoices, learnerSources, paidEvents, platformReferrals };
}

const NOTHING_FULFILLED = {
  commissions: 0, ledger: 0, calculations: 0, counters: 0, courseAllocations: 0, teamAttributions: 0,
  trackingDeliveries: 0, receipts: 0, invoices: 0, learnerSources: 0, paidEvents: 0, platformReferrals: 0,
};

describe("驗收①：先記帳，售完標記與退款工作", () => {
  it("records the late paid money, leaves the order unfulfilled and opens exactly one refund work item and alert", async () => {
    const t = await tenant("accept-1");
    const c = await checkout(t);
    await expire();
    expect(await stock(t.product.id)).toBe(1);
    // Another buyer took the last unit while this payment page was still open.
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 0 } });

    const result = await processPaymentWebhook(paid(t, c));

    expect(result.transaction).toMatchObject({ id: c.transactionId, status: "paid", grossAmountCents: PRICE_CENTS });
    const state = await oversoldState(t, c);
    expect(state.transaction).toMatchObject({ status: "paid", grossAmountCents: PRICE_CENTS, providerTradeNo: c.tradeNo });
    expect(state.order).toMatchObject({ status: "expired", paidAmountCents: 0, refundedAmountCents: 0, paidAt: null });
    expect(state.reservation).toMatchObject({ status: "released", releaseReason: "expired", committedAt: null });
    expect(await stock(t.product.id)).toBe(0);

    expect(state.orderEvents.filter((event) => event.eventType === "payment.oversold")).toEqual([
      expect.objectContaining({ dedupKey: `payment.oversold:${c.transactionId}`, sanitizedData: expect.objectContaining({
        paymentTransactionId: c.transactionId, paidAmountCents: PRICE_CENTS, releaseReason: "expired", cause: "insufficient", status: "expired",
      }) }),
    ]);
    expect(state.orderEvents.some((event) => event.eventType === "payment.paid")).toBe(false);

    expect(state.reconciliation).toHaveLength(1);
    const work = state.reconciliation[0]!;
    expect(work).toMatchObject({
      provider: "demo", vendorId: t.vendor.id, eventType: "manual_reconciliation", status: MANUAL_RECONCILIATION_STATUS,
      maxRetries: 0, errorMessage: "Manual reconciliation required: oversold_after_expiry",
    });
    expect(work.payload).toEqual({ reconciliation: {
      reason: "oversold_after_expiry", orderNumber: c.orderNumber, providerTradeNo: c.tradeNo, tradeStatus: "1",
      paymentType: null, matchedTransaction: c.transactionId, releaseReason: "expired", cause: "insufficient",
    } });
    expect(state.transaction.metadata).toMatchObject({
      productId: t.product.id,
      paymentOversold: { reason: "oversold_after_expiry", webhookEventId: work.id, releaseReason: "expired", cause: "insufficient", paidEventId: `${c.tradeNo}:1`, recordedAt: expect.any(String) },
    });
    expect(await db.auditLog.count({ where: { vendorId: t.vendor.id, action: "payment_oversold_recorded", targetId: c.transactionId } })).toBe(1);
    expect(await fulfilmentCounts(t, c)).toEqual(NOTHING_FULFILLED);
    expect(spies.automation).not.toHaveBeenCalled();
    expect(spies.invoice).not.toHaveBeenCalled();

    // One alert, allowlisted context only: no vendor, transaction, order number, amount or buyer data.
    expect(oversoldAlerts()).toHaveLength(1);
    const [error, context, options] = oversoldAlerts()[0]!;
    expect((error as Error).message).toBe("Paid checkout oversold after reservation release");
    expect(context).toEqual({ source: "payment_webhook", operation: "oversold_after_expiry", provider: "demo", status: "expired", webhookEventId: work.id });
    expect(options).toEqual({ level: "error", fingerprint: ["payment-oversold-after-expiry", "demo"] });
  });

  it("the expiry job and a later expiry pass never touch an oversold payment", async () => {
    const t = await tenant("expiry");
    const c = await checkout(t);
    await expire();
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 0 } });
    await processPaymentWebhook(paid(t, c));
    const before = await oversoldState(t, c);

    await expire();

    const after = await oversoldState(t, c);
    expect(after.transaction).toMatchObject({ status: before.transaction.status, metadata: before.transaction.metadata });
    expect(after.order.status).toBe("expired");
    expect(after.reservation).toMatchObject({ status: "released", releaseReason: "expired" });
    expect(after.orderEvents).toHaveLength(before.orderEvents.length);
    expect(await stock(t.product.id)).toBe(0);
  });
});

describe("驗收③：售完不履行（每個跳過點）", () => {
  it("skips every paid-only downstream that a fulfilled late payment of the same shape runs", async () => {
    const t = await tenant("fulfilment", 3);
    // Control: the same late paid shape with stock left is fulfilled.
    const fulfilled = await checkout(t, { referral: true });
    const sold = await checkout(t, { referral: true });
    const plan = await checkout(t, { merchantPlan: true });
    await expire();
    expect(await stock(t.product.id)).toBe(3);
    // One unit is left for the three late payments.
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 1 } });

    await processPaymentWebhook(paid(t, fulfilled));
    // Every paid-only step is reached for a fulfilled order (each returns nothing when not configured).
    expect(FULFILMENT_STAGES.filter((stage) => !spies.stages.includes(stage))).toEqual([]);
    expect(spies.tracking).toHaveBeenCalledTimes(1);
    expect(spies.invoice).toHaveBeenCalledTimes(1);
    expect(spies.automation).toHaveBeenCalledExactlyOnceWith({ vendorId: t.vendor.id, orderId: fulfilled.orderId });
    expect(await db.commerceOrder.findUniqueOrThrow({ where: { id: fulfilled.orderId } })).toMatchObject({ status: "paid" });
    expect(await db.affiliateCommission.count({ where: { vendorId: t.vendor.id, sourceId: fulfilled.transactionId } })).toBe(1);
    expect(await db.affiliateClick.findUniqueOrThrow({ where: { id: fulfilled.clickId! } })).toMatchObject({ convertedAt: expect.any(Date) });
    const afterControl = await fulfilmentCounts(t, fulfilled);
    expect(afterControl).toMatchObject({ commissions: 1, paidEvents: 1, receipts: 1 });

    // The rest of the stock is gone: the legacy-referral payment is oversold.
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 0 } });
    spies.stages.length = 0;
    spies.tracking.mockClear();
    spies.invoice.mockClear();
    spies.automation.mockClear();
    await processPaymentWebhook(paid(t, sold));

    expect(spies.stages.filter((stage) => (FULFILMENT_STAGES as readonly string[]).includes(stage))).toEqual([]);
    expect(spies.tracking).not.toHaveBeenCalled();
    expect(spies.invoice).not.toHaveBeenCalled();
    expect(spies.automation).not.toHaveBeenCalled();
    expect(await db.affiliateCommission.count({ where: { vendorId: t.vendor.id, sourceId: sold.transactionId } })).toBe(0);
    expect(await db.affiliateClick.findUniqueOrThrow({ where: { id: sold.clickId! } })).toMatchObject({ convertedAt: null });
    expect(await fulfilmentCounts(t, sold)).toEqual({ ...afterControl, paidEvents: 0 });

    // The merchant-plan payment is oversold too: no calculation and no sales counter.
    spies.stages.length = 0;
    await processPaymentWebhook(paid(t, plan));
    expect(spies.stages).not.toContain("MERCHANT_AFFILIATE");
    expect(await db.merchantAffiliateCheckoutSnapshot.count({ where: { vendorId: t.vendor.id, paymentTransactionId: plan.transactionId } })).toBe(1);
    expect(await db.merchantAffiliateCalculation.count({ where: { vendorId: t.vendor.id } })).toBe(0);
    expect(await db.merchantAffiliateSalesCounter.count({ where: { vendorId: t.vendor.id } })).toBe(0);

    for (const c of [sold, plan]) {
      const order = await db.commerceOrder.findUniqueOrThrow({ where: { id: c.orderId }, include: { items: { include: { shippingFulfillment: true } } } });
      expect(order).toMatchObject({ status: "expired", paidAmountCents: 0 });
      expect(order.items.every((item) => !item.shippingFulfillment || item.shippingFulfillment.status === "pending")).toBe(true);
      expect(await fulfilmentCounts(t, c)).toMatchObject({ paidEvents: 0 });
    }
    expect(oversoldAlerts()).toHaveLength(2);
  });

  it("a suspended vendor's oversold payment stays oversold, and resuming the vendor fulfils nothing", async () => {
    const t = await tenant("suspended");
    const admin = await db.user.create({ data: { name: "合成平台管理員", email: `oversold-admin-${randomUUID()}@example.test`, passwordHash: "synthetic-only" } });
    const c = await checkout(t);
    await expire();
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 0 } });
    await expect(suspendVendor(db, { vendorId: t.vendor.id, reason: "合成：凍結", actorUserId: admin.id })).resolves.toMatchObject({ status: "suspended" });

    await processPaymentWebhook(paid(t, c));
    expect((await oversoldState(t, c)).order.status).toBe("expired");
    await expect(resumeVendor(db, { vendorId: t.vendor.id, actorUserId: admin.id })).resolves.toMatchObject({ status: "resumed" });

    const state = await oversoldState(t, c);
    expect(state.order).toMatchObject({ status: "expired", paidAmountCents: 0 });
    expect(state.reconciliation).toEqual([expect.objectContaining({ status: MANUAL_RECONCILIATION_STATUS })]);
    expect(await db.commerceEntitlement.count({ where: { vendorId: t.vendor.id, status: "granted" } })).toBe(0);
    expect(spies.automation).not.toHaveBeenCalled();
    await db.user.delete({ where: { id: admin.id } });
  });
});

describe("驗收②：冪等", () => {
  it("five route redeliveries plus five direct replays leave one payment, one work item, one order event and one alert, even after a restock", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "demo");
    const t = await tenant("replay");
    const c = await checkout(t);
    await expire();
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 0 } });
    const body = JSON.stringify({ provider: "demo", eventId: `${c.tradeNo}:1`, eventType: "paid", vendorId: t.vendor.id, orderNumber: c.orderNumber, providerTradeNo: c.tradeNo, grossAmountCents: PRICE_CENTS, currency: "TWD" });
    const deliver = (source: string) => paymentWebhookRoute(new Request(`http://127.0.0.1:31041/api/webhooks/payments?provider=demo&source=${source}`, {
      method: "POST", headers: { "content-type": "application/json" }, body,
    }));

    // Return and Notify of the same trade arrive together, then three more redeliveries.
    const concurrent = await Promise.all([deliver("notify"), deliver("return")]);
    expect(concurrent.every((response) => response.status === 200 || response.status === 503)).toBe(true);
    for (const source of ["notify", "return", "notify"]) expect((await deliver(source)).status).toBe(200);

    // The merchant restocks; the retry job, the reconciler and another
    // provider event id replay the paid result directly.
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 5 } });
    for (const eventId of [`${c.tradeNo}:1`, `${c.tradeNo}:1`, "retry-replay", "reconcile-replay", `${c.tradeNo}:1`]) {
      await processPaymentWebhook(paid(t, c, eventId));
    }

    const state = await oversoldState(t, c);
    expect(await db.paymentTransaction.count({ where: { vendorId: t.vendor.id } })).toBe(1);
    expect(state.transaction).toMatchObject({ status: "paid", grossAmountCents: PRICE_CENTS });
    expect(state.reconciliation).toHaveLength(1);
    expect(state.orderEvents.filter((event) => event.eventType === "payment.oversold")).toHaveLength(1);
    expect(state.orderEvents.filter((event) => event.eventType === "payment.paid")).toHaveLength(0);
    expect(state.order.status).toBe("expired");
    expect(state.reservation.status).toBe("released");
    expect(await stock(t.product.id)).toBe(5);
    expect(oversoldAlerts()).toHaveLength(1);
    expect(await db.auditLog.count({ where: { vendorId: t.vendor.id, action: "payment_oversold_recorded" } })).toBe(1);
    expect(await db.webhookEvent.count({ where: { vendorId: t.vendor.id, eventId: `${c.tradeNo}:1`, status: "processed" } })).toBe(1);
  });

  it("a replay after finance closed the work item does not reopen it", async () => {
    const t = await tenant("closed-replay");
    const c = await checkout(t);
    await expire();
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 0 } });
    await processPaymentWebhook(paid(t, c));
    const [work] = (await oversoldState(t, c)).reconciliation;
    await expect(closeManualReconciliationEvent({ webhookEventId: work!.id, actorId: "synthetic-finance", reason: "other", note: "合成：線下處理" }))
      .resolves.toMatchObject({ status: "closed", hold: "none" });

    await processPaymentWebhook(paid(t, c, "late-replay"));

    expect((await oversoldState(t, c)).reconciliation).toEqual([expect.objectContaining({ id: work!.id, status: MANUAL_RECONCILIATION_RESOLVED_STATUS })]);
    expect(oversoldAlerts()).toHaveLength(1);
  });
});

describe("併發：搶最後一件", () => {
  it("two late paid payments racing for the last unit: exactly one order is fulfilled, the other is oversold", async () => {
    const t = await tenant("race", 2);
    const a = await checkout(t);
    const b = await checkout(t);
    await expire();
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 1 } });

    const results = await Promise.allSettled([processPaymentWebhook(paid(t, a)), processPaymentWebhook(paid(t, b))]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);

    const states = await Promise.all([a, b].map((c) => oversoldState(t, c)));
    expect(states.every((state) => state.transaction.status === "paid")).toBe(true);
    const winners = states.filter((state) => state.order.status === "paid");
    const losers = states.filter((state) => state.order.status === "expired");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(winners[0]!.reservation.status).toBe("committed");
    expect(winners[0]!.reconciliation).toHaveLength(0);
    expect(losers[0]!.reservation.status).toBe("released");
    expect(losers[0]!.reconciliation).toHaveLength(1);
    expect(losers[0]!.orderEvents.filter((event) => event.eventType === "payment.oversold")).toHaveLength(1);
    expect(await stock(t.product.id)).toBe(0);
    expect(oversoldAlerts()).toHaveLength(1);
  });

  it("a late payment never takes the unit a live reservation holds; that buyer still pays normally", async () => {
    const t = await tenant("live-hold", 1);
    const late = await checkout(t);
    await expire();
    // A new buyer reserves the released unit and is still inside the payment window.
    const holder = await checkout(t, { createdAt: new Date() });
    expect(await stock(t.product.id)).toBe(0);

    await processPaymentWebhook(paid(t, late));
    await processPaymentWebhook(paid(t, holder));

    const [lateState, holderState] = await Promise.all([oversoldState(t, late), oversoldState(t, holder)]);
    expect(lateState).toMatchObject({ order: { status: "expired" }, reservation: { status: "released" } });
    expect(lateState.reconciliation).toHaveLength(1);
    expect(holderState).toMatchObject({ order: { status: "paid" }, reservation: { status: "committed" } });
    expect(holderState.reconciliation).toHaveLength(0);
    expect(await stock(t.product.id)).toBe(0);
  });
});

describe("全有或全無與資料完整性", () => {
  it("an order bump without stock makes the whole payment oversold and leaves the main product's stock untouched", async () => {
    const t = await tenant("bump", 3);
    const bump = await db.product.create({
      data: { vendorId: t.vendor.id, name: "加購商品", slug: `oversold-bump-${randomUUID()}`, priceCents: 300, currency: "TWD", inventory: 1, isActive: true, fulfillmentTypeConfirmed: true },
    });
    const c = await checkout(t, { additionalProductIds: [bump.id] });
    await expire();
    expect([await stock(t.product.id), await stock(bump.id)]).toEqual([3, 1]);
    await db.product.update({ where: { id: bump.id }, data: { inventory: 0 } });

    await processPaymentWebhook(paid(t, c));

    expect([await stock(t.product.id), await stock(bump.id)]).toEqual([3, 0]);
    const state = await oversoldState(t, c);
    expect(state.order.status).toBe("expired");
    expect(state.reservation.status).toBe("released");
    expect(state.transaction.metadata).toMatchObject({ paymentOversold: { cause: "insufficient" } });
  });

  it("a deactivated product is oversold with cause inactive, even with stock left", async () => {
    const t = await tenant("inactive", 5);
    const c = await checkout(t);
    await expire();
    await db.product.update({ where: { id: t.product.id }, data: { isActive: false } });

    await processPaymentWebhook(paid(t, c));

    const state = await oversoldState(t, c);
    expect(state.transaction.metadata).toMatchObject({ paymentOversold: { cause: "inactive", releaseReason: "expired" } });
    expect(state.reconciliation[0]!.payload).toMatchObject({ reconciliation: { cause: "inactive" } });
    expect(await stock(t.product.id)).toBe(5);
  });

  it("a snapshot naming another tenant's product rolls the whole payment back; neither tenant gets an oversold record and B's stock is untouched", async () => {
    const a = await tenant("tenant-a", 2);
    const b = await tenant("tenant-b", 1);
    const ca = await checkout(a);
    const cb = await checkout(b, {});
    await expire();
    // Corrupt A's immutable snapshot so it names B's product.
    await db.inventoryReservation.update({
      where: { paymentTransactionId: ca.transactionId },
      data: { items: [{ productId: a.product.id, quantity: 1 }, { productId: b.product.id, quantity: 1 }] },
    });
    await db.product.update({ where: { id: b.product.id }, data: { inventory: 3 } });

    await expect(processPaymentWebhook(paid(a, ca))).rejects.toBeInstanceOf(InventoryReservationInputError);

    const aState = await oversoldState(a, ca);
    expect(aState.transaction).toMatchObject({ status: "expired" });
    expect(aState.transaction.metadata).not.toHaveProperty("paymentOversold");
    expect(aState.reconciliation).toHaveLength(0);
    expect(aState.orderEvents.some((event) => event.eventType === "payment.oversold")).toBe(false);
    expect(await stock(a.product.id)).toBe(2);
    expect(await stock(b.product.id)).toBe(3);
    expect(oversoldAlerts()).toHaveLength(0);

    // B's own late payment is decided by B's own stock only.
    await db.product.update({ where: { id: b.product.id }, data: { inventory: 0 } });
    await processPaymentWebhook(paid(b, cb));
    const bState = await oversoldState(b, cb);
    expect(bState.reconciliation).toEqual([expect.objectContaining({ vendorId: b.vendor.id })]);
    expect(await db.webhookEvent.count({ where: { vendorId: a.vendor.id, eventId: { startsWith: "manual:oversold:" } } })).toBe(0);
  });
});

describe("退款收尾與 A8 結案", () => {
  async function oversoldPayUni(label: string) {
    const t = await tenant(label);
    const c = await checkout(t, { provider: "payuni" });
    await expire();
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 0 } });
    await processPaymentWebhook(paid(t, c));
    expect((await oversoldState(t, c)).reconciliation).toHaveLength(1);
    return { t, c };
  }

  it("a full PayUni refund from the platform closes the work item, writes no order refund and no invoice allowance", async () => {
    const { t, c } = await oversoldPayUni("refund-admin");
    spies.invoice.mockClear();

    const result = await executePayUniRefund({
      db, vendorId: t.vendor.id, transactionId: c.transactionId, refundAmountCents: PRICE_CENTS, gatewayFeeRefundCents: 0, platformFeeRefundCents: 0,
      reason: "合成：商品已售完", actor: { id: "synthetic-finance", label: "platform_admin" },
    });

    expect(result).toMatchObject({ disposition: "completed", transaction: { status: "refunded", refundedAmountCents: PRICE_CENTS } });
    const state = await oversoldState(t, c);
    expect(state.order).toMatchObject({ status: "expired", paidAmountCents: 0, refundedAmountCents: 0 });
    expect(await db.commerceOrderRefund.count({ where: { vendorId: t.vendor.id } })).toBe(0);
    expect(await db.refundRecord.findMany({ where: { paymentTransactionId: c.transactionId }, select: { status: true, refundAmountCents: true } }))
      .toEqual([{ status: "processed", refundAmountCents: PRICE_CENTS }]);
    expect(state.orderEvents.filter((event) => event.eventType === "refund.oversold")).toEqual([
      expect.objectContaining({ sanitizedData: expect.objectContaining({ paymentTransactionId: c.transactionId, amountCents: PRICE_CENTS, cumulativeAmountCents: PRICE_CENTS }) }),
    ]);
    expect(state.reconciliation).toEqual([expect.objectContaining({ status: MANUAL_RECONCILIATION_RESOLVED_STATUS, errorMessage: "Resolved by full refund of the oversold payment" })]);
    expect(state.reservation.status).toBe("released");
    expect(await stock(t.product.id)).toBe(0);
    expect(spies.invoice).not.toHaveBeenCalled();
    expect(await db.electronicInvoiceAllowance.count({ where: { vendorId: t.vendor.id } })).toBe(0);
  });

  it("a partial refund keeps the work item open; the provider's full-refund webhook then closes it", async () => {
    const { t, c } = await oversoldPayUni("refund-webhook");
    await expect(executePayUniRefund({
      db, vendorId: t.vendor.id, transactionId: c.transactionId, refundAmountCents: 500, gatewayFeeRefundCents: 0, platformFeeRefundCents: 0,
      reason: "合成：部分退款", actor: { id: "synthetic-finance", label: "platform_admin" },
    })).resolves.toMatchObject({ disposition: "completed", transaction: { status: "partially_refunded" } });
    expect((await oversoldState(t, c)).reconciliation).toEqual([expect.objectContaining({ status: MANUAL_RECONCILIATION_STATUS })]);

    await processPaymentWebhook(PaymentWebhookPayload.parse({
      provider: "payuni", eventId: `refund-rest-${randomUUID()}`, eventType: "refunded", vendorId: t.vendor.id, orderNumber: c.orderNumber,
      refundAmountCents: PRICE_CENTS - 500, currency: "TWD",
    }));

    const state = await oversoldState(t, c);
    expect(state.transaction).toMatchObject({ status: "refunded", refundedAmountCents: PRICE_CENTS });
    expect(state.order).toMatchObject({ status: "expired", refundedAmountCents: 0 });
    expect(await db.commerceOrderRefund.count({ where: { vendorId: t.vendor.id } })).toBe(0);
    expect(state.orderEvents.filter((event) => event.eventType === "refund.oversold").map((event) => event.sanitizedData))
      .toEqual([
        expect.objectContaining({ amountCents: 500, cumulativeAmountCents: 500 }),
        expect.objectContaining({ amountCents: PRICE_CENTS - 500, cumulativeAmountCents: PRICE_CENTS }),
      ]);
    expect(state.reconciliation).toEqual([expect.objectContaining({ status: MANUAL_RECONCILIATION_RESOLVED_STATUS })]);
    // A later paid replay after the refund changes nothing.
    await processPaymentWebhook(paid(t, c, "after-refund"));
    expect((await oversoldState(t, c)).transaction.status).toBe("refunded");
    expect(oversoldAlerts()).toHaveLength(1);
  });

  it("an expired order without an oversold event still refuses a refund, before PayUni is called (A8-03)", async () => {
    const t = await tenant("refund-guard");
    const c = await checkout(t, { provider: "payuni" });
    await expire();
    // A payment marked paid outside the pipeline, with no oversold event on its order.
    await db.paymentTransaction.update({ where: { id: c.transactionId }, data: { status: "paid", providerTradeNo: c.tradeNo } });

    await expect(executePayUniRefund({
      db, vendorId: t.vendor.id, transactionId: c.transactionId, refundAmountCents: PRICE_CENTS, gatewayFeeRefundCents: 0, platformFeeRefundCents: 0,
      reason: "合成", actor: { id: "synthetic-finance", label: "platform_admin" },
    })).resolves.toEqual({ disposition: "validation_failed", reason: "order_not_refundable" });
    // #769 MINOR-3: the order rule used to fail only after PayUni had refunded.
    expect(spies.refundPayment).not.toHaveBeenCalled();
    expect(await db.refundRecord.count({ where: { paymentTransactionId: c.transactionId } })).toBe(0);
    expect(await db.commerceOrderEvent.count({ where: { vendorId: t.vendor.id, eventType: "refund.oversold" } })).toBe(0);
  });

  it("finance may close an oversold work item only as refunded at PayUni or other", async () => {
    const t = await tenant("close");
    const c = await checkout(t);
    await expire();
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 0 } });
    await processPaymentWebhook(paid(t, c));
    const [work] = (await oversoldState(t, c)).reconciliation;

    for (const reason of ["provider_not_collected", "duplicate_or_test"] as const) {
      await expect(closeManualReconciliationEvent({ webhookEventId: work!.id, actorId: "synthetic-finance", reason, note: null }))
        .resolves.toEqual({ status: "reason_not_allowed" });
    }
    expect((await oversoldState(t, c)).reconciliation[0]!.status).toBe(MANUAL_RECONCILIATION_STATUS);
    expect(await db.auditLog.count({ where: { targetId: work!.id, action: "payment_webhook_manual_reconciliation_closed" } })).toBe(0);

    // A9-01 review MINOR-4: that close books a refund, so it needs the PayUni refund number or date.
    await expect(closeManualReconciliationEvent({ webhookEventId: work!.id, actorId: "synthetic-finance", reason: "refunded_at_provider", note: null }))
      .resolves.toEqual({ status: "note_required" });
    expect((await oversoldState(t, c)).reconciliation[0]!.status).toBe(MANUAL_RECONCILIATION_STATUS);
    await expect(closeManualReconciliationEvent({ webhookEventId: work!.id, actorId: "synthetic-finance", reason: "refunded_at_provider", note: "合成：PayUni 退款日期" }))
      .resolves.toEqual({
        status: "closed", webhookEventId: work!.id, transactionId: c.transactionId, hold: "none",
        // A9-01: the provider-side full refund is booked from the server's payment record.
        providerRefund: { refundRecordId: expect.any(String), refundAmountCents: PRICE_CENTS, gatewayFeeRefundCents: 0, platformFeeRefundCents: 0, monthKey: expect.stringMatching(/^\d{4}-\d{2}$/u) },
      });
    const audit = await db.auditLog.findFirstOrThrow({ where: { targetId: work!.id, action: "payment_webhook_manual_reconciliation_closed" } });
    expect(audit.after).toMatchObject({ closeReason: "refunded_at_provider", transactionStatus: "refunded", hold: "none" });
    // Closing books the refund (A9-01) but never fulfils the order or touches stock.
    const state = await oversoldState(t, c);
    expect(state.transaction).toMatchObject({ status: "refunded", refundedAmountCents: PRICE_CENTS });
    expect(state.order).toMatchObject({ status: "expired", paidAmountCents: 0, refundedAmountCents: 0 });
    expect(state.reservation.status).toBe("released");
    expect(await stock(t.product.id)).toBe(0);
    expect(spies.refundPayment).not.toHaveBeenCalled();
  });
});

describe("審查補充（MINOR-2）", () => {
  it("two unclaimed deliveries of the first oversold payment at once: one alert, one work item, one order event", async () => {
    const t = await tenant("first-race");
    const c = await checkout(t);
    await expire();
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 0 } });

    // No WebhookEvent claim: both enter the Serializable payment transaction.
    const results = await Promise.allSettled([processPaymentWebhook(paid(t, c)), processPaymentWebhook(paid(t, c))]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);

    const state = await oversoldState(t, c);
    expect(state.transaction.status).toBe("paid");
    expect(state.reconciliation).toHaveLength(1);
    expect(state.orderEvents.filter((event) => event.eventType === "payment.oversold")).toHaveLength(1);
    expect(oversoldAlerts()).toHaveLength(1);
    expect(await db.auditLog.count({ where: { vendorId: t.vendor.id, action: "payment_oversold_recorded" } })).toBe(1);
  });

  it("a reservation released by a provider failure (order payment_failed) is oversold with releaseReason payment_failed", async () => {
    const t = await tenant("payment-failed");
    // Still inside the payment window: only the provider's failure releases it.
    const c = await checkout(t, { createdAt: new Date() });
    await processPaymentWebhook(PaymentWebhookPayload.parse({
      provider: "demo", eventId: `${c.tradeNo}:2`, eventType: "failed", vendorId: t.vendor.id, orderNumber: c.orderNumber, grossAmountCents: PRICE_CENTS, currency: "TWD",
    }));
    expect(await db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: c.transactionId } }))
      .toMatchObject({ status: "released", releaseReason: "payment_failed" });
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 0 } });

    await processPaymentWebhook(paid(t, c));

    const state = await oversoldState(t, c);
    expect(state.transaction.status).toBe("paid");
    expect(state.order).toMatchObject({ status: "payment_failed", paidAmountCents: 0 });
    expect(state.transaction.metadata).toMatchObject({ paymentOversold: { releaseReason: "payment_failed", cause: "insufficient" } });
    expect(state.orderEvents.filter((event) => event.eventType === "payment.oversold")).toEqual([
      expect.objectContaining({ sanitizedData: expect.objectContaining({ status: "payment_failed", releaseReason: "payment_failed" }) }),
    ]);
    expect(state.reconciliation).toEqual([expect.objectContaining({ status: MANUAL_RECONCILIATION_STATUS })]);
    expect(oversoldAlerts()[0]![1]).toMatchObject({ status: "payment_failed" });
  });

  it("A8-04: a cancelled order's sold-out late payment is recorded as a cancelled-order payment, not rolled back", async () => {
    const t = await tenant("cancelled");
    const c = await checkout(t);
    await expire();
    await db.commerceOrder.update({ where: { id: c.orderId }, data: { status: "cancelled" } });
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 0 } });

    await expect(processPaymentWebhook(paid(t, c))).resolves.toMatchObject({ transaction: { status: "paid" } });

    const state = await oversoldState(t, c);
    expect(state.transaction).toMatchObject({ status: "paid", grossAmountCents: PRICE_CENTS });
    expect(state.transaction.metadata).toMatchObject({ paymentOversold: { cause: "order_cancelled", releaseReason: "expired" } });
    expect(state.order.status).toBe("cancelled");
    expect(state.reconciliation).toEqual([expect.objectContaining({ status: MANUAL_RECONCILIATION_STATUS })]);
    expect(state.orderEvents.filter((event) => event.eventType === "payment.oversold")).toHaveLength(1);
    expect(oversoldAlerts()).toHaveLength(1);
  });

  it("an ambiguous PayUni full refund settled by refund reconciliation closes the work item", async () => {
    const t = await tenant("refund-reconcile");
    const c = await checkout(t, { provider: "payuni" });
    await expire();
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 0 } });
    await processPaymentWebhook(paid(t, c));
    // The admin refund reached PayUni with an ambiguous answer and left this reservation.
    await db.refundRecord.create({
      data: { vendorId: t.vendor.id, paymentTransactionId: c.transactionId, monthKey: new Date().toISOString().slice(0, 7), refundAmountCents: PRICE_CENTS, status: "pending", providerEventId: `ambiguous:${randomBytes(16).toString("hex")}` },
    });

    await expect(reconcilePayUniRefund({
      db, transactionId: c.transactionId,
      providerSnapshot: { providerTradeNo: c.tradeNo, orderNumber: c.orderNumber, grossAmountCents: PRICE_CENTS, refundedAmountCents: PRICE_CENTS, remainingRefundableAmountCents: 0, status: "refunded" },
      actor: { id: "synthetic-finance", label: "platform_admin" },
    })).resolves.toMatchObject({ disposition: "reconciled", refundedAmountCents: PRICE_CENTS });

    const state = await oversoldState(t, c);
    expect(state.transaction).toMatchObject({ status: "refunded", refundedAmountCents: PRICE_CENTS });
    expect(state.order).toMatchObject({ status: "expired", refundedAmountCents: 0 });
    expect(await db.commerceOrderRefund.count({ where: { vendorId: t.vendor.id } })).toBe(0);
    expect(state.orderEvents.filter((event) => event.eventType === "refund.oversold")).toHaveLength(1);
    expect(state.reconciliation).toEqual([expect.objectContaining({ status: MANUAL_RECONCILIATION_RESOLVED_STATUS })]);
    expect(await stock(t.product.id)).toBe(0);
  });

  it("a full local refund through the finance refund action closes the work item", async () => {
    const t = await tenant("refund-action");
    const c = await checkout(t); // demo provider: the action books the refund locally (src/app/actions.ts)
    await expire();
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 0 } });
    await processPaymentWebhook(paid(t, c));
    const admin = await db.user.create({
      data: { name: "合成財務管理員", email: `oversold-finance-${randomUUID()}@example.test`, passwordHash: "synthetic-only", platformRole: "platform_admin",
        mfaFactor: { create: { secretEncrypted: "synthetic-not-decrypted" } } },
    });
    const token = randomBytes(32).toString("base64url");
    await db.userSession.create({
      data: { userId: admin.id, vendorId: null, tokenHash: createHash("sha256").update(token).digest("hex"), mfaVerifiedAt: new Date(), expiresAt: new Date(Date.now() + 60 * 60_000) },
    });
    spies.token = token;
    const form = new FormData();
    form.set("id", c.transactionId);
    form.set("refundAmount", String(PRICE_CENTS / 100));
    form.set("reason", "合成：商品已售完");

    try {
      await expect(refundPaymentTransactionAction(form)).rejects.toThrow(/^redirect:\/admin\/billing\/dashboard\?result=/u);

      const state = await oversoldState(t, c);
      expect(state.transaction).toMatchObject({ status: "refunded", refundedAmountCents: PRICE_CENTS });
      expect(state.order).toMatchObject({ status: "expired", refundedAmountCents: 0 });
      expect(await db.commerceOrderRefund.count({ where: { vendorId: t.vendor.id } })).toBe(0);
      expect(state.orderEvents.filter((event) => event.eventType === "refund.oversold")).toHaveLength(1);
      expect(state.reconciliation).toEqual([expect.objectContaining({ status: MANUAL_RECONCILIATION_RESOLVED_STATUS })]);
      expect(spies.refundPayment).not.toHaveBeenCalled();
    } finally {
      await db.auditLog.deleteMany({ where: { actorId: admin.id } });
      await db.userSession.deleteMany({ where: { userId: admin.id } });
      await db.userMfaFactor.deleteMany({ where: { userId: admin.id } });
      await db.user.delete({ where: { id: admin.id } });
    }
  });
});

describe("A8-04：已取消訂單收到付款", () => {
  function deliverer(t: Tenant, c: Checkout, vendorId = t.vendor.id) {
    const body = JSON.stringify({ provider: "demo", eventId: `${c.tradeNo}:1`, eventType: "paid", vendorId, orderNumber: c.orderNumber, providerTradeNo: c.tradeNo, grossAmountCents: PRICE_CENTS, currency: "TWD" });
    return (source: string) => paymentWebhookRoute(new Request(`http://127.0.0.1:31041/api/webhooks/payments?provider=demo&source=${source}`, {
      method: "POST", headers: { "content-type": "application/json" }, body,
    }));
  }

  async function cancel(c: Checkout) {
    await db.commerceOrder.update({ where: { id: c.orderId }, data: { status: "cancelled" } });
  }

  it("the callback succeeds, the money is recorded, the order stays cancelled and one refund work item and alert open, even with stock left", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "demo");
    const t = await tenant("cancelled-route", 5);
    const c = await checkout(t, { referral: true });
    await expire();
    await cancel(c);
    expect(await stock(t.product.id)).toBe(5);

    const response = await deliverer(t, c)("notify");

    expect(response.status).toBe(200);
    expect(await db.webhookEvent.findFirstOrThrow({ where: { vendorId: t.vendor.id, eventId: `${c.tradeNo}:1` } })).toMatchObject({ status: "processed" });
    const state = await oversoldState(t, c);
    expect(state.transaction).toMatchObject({ status: "paid", grossAmountCents: PRICE_CENTS, providerTradeNo: c.tradeNo });
    expect(state.order).toMatchObject({ status: "cancelled", paidAmountCents: 0, refundedAmountCents: 0, paidAt: null });
    // Stock is never re-acquired for a cancelled order.
    expect(state.reservation).toMatchObject({ status: "released", releaseReason: "expired", committedAt: null });
    expect(await stock(t.product.id)).toBe(5);

    expect(state.orderEvents.filter((event) => event.eventType === "payment.oversold")).toEqual([
      expect.objectContaining({ dedupKey: `payment.oversold:${c.transactionId}`, sanitizedData: expect.objectContaining({
        paymentTransactionId: c.transactionId, paidAmountCents: PRICE_CENTS, releaseReason: "expired", cause: "order_cancelled", status: "cancelled",
      }) }),
    ]);
    expect(state.orderEvents.some((event) => event.eventType === "payment.paid")).toBe(false);
    expect(state.reconciliation).toHaveLength(1);
    const work = state.reconciliation[0]!;
    expect(work).toMatchObject({ provider: "demo", vendorId: t.vendor.id, status: MANUAL_RECONCILIATION_STATUS, maxRetries: 0 });
    expect(work.payload).toEqual({ reconciliation: {
      reason: "oversold_after_expiry", orderNumber: c.orderNumber, providerTradeNo: c.tradeNo, tradeStatus: "1",
      paymentType: null, matchedTransaction: c.transactionId, releaseReason: "expired", cause: "order_cancelled",
    } });
    expect(state.transaction.metadata).toMatchObject({
      paymentOversold: { reason: "oversold_after_expiry", webhookEventId: work.id, releaseReason: "expired", cause: "order_cancelled", paidEventId: `${c.tradeNo}:1` },
    });
    expect(await db.auditLog.count({ where: { vendorId: t.vendor.id, action: "payment_oversold_recorded", targetId: c.transactionId } })).toBe(1);
    expect(await fulfilmentCounts(t, c)).toEqual(NOTHING_FULFILLED);
    expect(await db.affiliateClick.findUniqueOrThrow({ where: { id: c.clickId! } })).toMatchObject({ convertedAt: null });
    expect(spies.stages.filter((stage) => (FULFILMENT_STAGES as readonly string[]).includes(stage))).toEqual([]);
    expect(spies.automation).not.toHaveBeenCalled();
    expect(spies.invoice).not.toHaveBeenCalled();

    expect(oversoldAlerts()).toHaveLength(1);
    const [error, context, options] = oversoldAlerts()[0]!;
    expect((error as Error).message).toBe("Paid checkout for a cancelled order");
    expect(context).toEqual({ source: "payment_webhook", operation: "paid_after_order_cancelled", provider: "demo", status: "order_cancelled", webhookEventId: work.id });
    expect(options).toEqual({ level: "error", fingerprint: ["payment-paid-order-cancelled", "demo"] });
  });

  it("a cancelled order that still held its stock gives it back, once", async () => {
    const t = await tenant("cancelled-held", 1);
    // Still inside the payment window: the reservation holds the only unit.
    const c = await checkout(t, { createdAt: new Date() });
    expect(await stock(t.product.id)).toBe(0);
    await cancel(c);

    await processPaymentWebhook(paid(t, c));

    const state = await oversoldState(t, c);
    expect(state.transaction.status).toBe("paid");
    expect(state.order.status).toBe("cancelled");
    expect(state.reservation).toMatchObject({ status: "released", releaseReason: "order_cancelled" });
    expect(await stock(t.product.id)).toBe(1);
    expect(state.transaction.metadata).toMatchObject({ paymentOversold: { cause: "order_cancelled", releaseReason: null } });
    expect(state.reconciliation).toHaveLength(1);

    // Replays and the expiry job change nothing: the unit is not returned twice.
    await processPaymentWebhook(paid(t, c, "cancelled-held-replay"));
    await releaseExpiredInventoryReservations(500, new Date(Date.now() + INVENTORY_RESERVATION_TTL_MS + 60_000));
    expect(await stock(t.product.id)).toBe(1);
    expect((await oversoldState(t, c)).reservation).toMatchObject({ status: "released", releaseReason: "order_cancelled" });
    expect(oversoldAlerts()).toHaveLength(1);
  });

  it("is idempotent: route redeliveries and direct replays leave one payment, one work item, one order event, one audit row and one alert", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "demo");
    const t = await tenant("cancelled-replay", 2);
    const c = await checkout(t);
    await expire();
    await cancel(c);
    const deliver = deliverer(t, c);

    const concurrent = await Promise.all([deliver("notify"), deliver("return")]);
    expect(concurrent.every((response) => response.status === 200 || response.status === 503)).toBe(true);
    for (const source of ["notify", "return", "notify"]) expect((await deliver(source)).status).toBe(200);
    for (const eventId of [`${c.tradeNo}:1`, "retry-replay", "reconcile-replay"]) {
      await processPaymentWebhook(paid(t, c, eventId));
    }
    // Two unclaimed deliveries at once still converge.
    await Promise.all([processPaymentWebhook(paid(t, c)), processPaymentWebhook(paid(t, c))]);

    const state = await oversoldState(t, c);
    expect(await db.paymentTransaction.count({ where: { vendorId: t.vendor.id } })).toBe(1);
    expect(state.transaction).toMatchObject({ status: "paid", grossAmountCents: PRICE_CENTS });
    expect(state.order.status).toBe("cancelled");
    expect(state.reconciliation).toHaveLength(1);
    expect(state.orderEvents.filter((event) => event.eventType === "payment.oversold")).toHaveLength(1);
    expect(state.orderEvents.filter((event) => event.eventType === "payment.paid")).toHaveLength(0);
    expect(await db.auditLog.count({ where: { vendorId: t.vendor.id, action: "payment_oversold_recorded" } })).toBe(1);
    expect(await db.webhookEvent.count({ where: { vendorId: t.vendor.id, eventId: `${c.tradeNo}:1`, status: "processed" } })).toBe(1);
    expect(await stock(t.product.id)).toBe(2);
    expect(oversoldAlerts()).toHaveLength(1);
  });

  it("stays inside its tenant: another vendor cannot claim the cancelled order's payment, and each vendor's record is its own", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "demo");
    const a = await tenant("cancelled-tenant-a", 1);
    const b = await tenant("cancelled-tenant-b", 1);
    const ca = await checkout(a);
    const cb = await checkout(b);
    await expire();
    await cancel(ca);
    await cancel(cb);

    // A callback naming vendor B for A's order number is not A's payment.
    const crossed = await deliverer(a, ca, b.vendor.id)("notify");
    expect(crossed.status).not.toBe(200);
    const aBefore = await oversoldState(a, ca);
    expect(aBefore.transaction.status).toBe("expired");
    expect(aBefore.transaction.metadata).not.toHaveProperty("paymentOversold");
    expect(aBefore.reconciliation).toHaveLength(0);
    expect(oversoldAlerts()).toHaveLength(0);

    await processPaymentWebhook(paid(a, ca));
    await processPaymentWebhook(paid(b, cb));

    const [aState, bState] = await Promise.all([oversoldState(a, ca), oversoldState(b, cb)]);
    expect(aState.reconciliation).toEqual([expect.objectContaining({ vendorId: a.vendor.id })]);
    expect(bState.reconciliation).toEqual([expect.objectContaining({ vendorId: b.vendor.id })]);
    for (const [t, c] of [[a, ca], [b, cb]] as const) {
      expect(await db.commerceOrderEvent.count({ where: { vendorId: t.vendor.id, eventType: "payment.oversold" } })).toBe(1);
      const work = await db.webhookEvent.findMany({ where: { vendorId: t.vendor.id, eventId: { startsWith: "manual:oversold:" } } });
      expect(work.map((event) => event.eventId)).toEqual([oversoldReconciliationEventId(c.transactionId)]);
    }
    expect([await stock(a.product.id), await stock(b.product.id)]).toEqual([1, 1]);
  });

  it("a full PayUni refund closes the work item; the order stays cancelled with no order refund and no stock change", async () => {
    const t = await tenant("cancelled-refund", 3);
    const c = await checkout(t, { provider: "payuni" });
    await expire();
    await cancel(c);
    await processPaymentWebhook(paid(t, c));
    expect((await oversoldState(t, c)).reconciliation).toEqual([expect.objectContaining({ status: MANUAL_RECONCILIATION_STATUS })]);

    await expect(executePayUniRefund({
      db, vendorId: t.vendor.id, transactionId: c.transactionId, refundAmountCents: PRICE_CENTS, gatewayFeeRefundCents: 0, platformFeeRefundCents: 0,
      reason: "合成：訂單已取消", actor: { id: "synthetic-finance", label: "platform_admin" },
    })).resolves.toMatchObject({ disposition: "completed", transaction: { status: "refunded", refundedAmountCents: PRICE_CENTS } });

    const state = await oversoldState(t, c);
    expect(state.order).toMatchObject({ status: "cancelled", paidAmountCents: 0, refundedAmountCents: 0 });
    expect(await db.commerceOrderRefund.count({ where: { vendorId: t.vendor.id } })).toBe(0);
    expect(state.orderEvents.filter((event) => event.eventType === "refund.oversold")).toEqual([
      expect.objectContaining({ sanitizedData: expect.objectContaining({ paymentTransactionId: c.transactionId, amountCents: PRICE_CENTS, cumulativeAmountCents: PRICE_CENTS }) }),
    ]);
    expect(state.reconciliation).toEqual([expect.objectContaining({ status: MANUAL_RECONCILIATION_RESOLVED_STATUS, errorMessage: "Resolved by full refund of the oversold payment" })]);
    expect(state.reservation.status).toBe("released");
    expect(await stock(t.product.id)).toBe(3);
  });

  it("an order already paid and delivered, then cancelled by a data fix: paid replays change nothing and delivered stock is not returned", async () => {
    const t = await tenant("cancelled-after-paid", 1);
    // Paid inside the payment window: the reservation is committed, stock 0.
    const c = await checkout(t, { createdAt: new Date() });
    await processPaymentWebhook(paid(t, c));
    const before = await oversoldState(t, c);
    expect(before.order.status).toBe("paid");
    expect(before.reservation.status).toBe("committed");
    expect(await stock(t.product.id)).toBe(0);
    const fulfilledBefore = await fulfilmentCounts(t, c);
    await cancel(c);

    // The same event again takes the existing idempotent path (the order event
    // already exists); another event id for the paid payment is refused by
    // the cancelled order and rolls back, as before A8-04.
    await processPaymentWebhook(paid(t, c));
    for (const eventId of ["retry-replay", "reconcile-replay"]) {
      await expect(processPaymentWebhook(paid(t, c, eventId))).rejects.toThrow("Cancelled orders cannot be paid.");
    }

    const after = await oversoldState(t, c);
    expect(after.transaction).toMatchObject({ status: "paid", grossAmountCents: PRICE_CENTS });
    expect(after.transaction.metadata).not.toHaveProperty("paymentOversold");
    expect(after.order.status).toBe("cancelled");
    expect(after.reservation).toMatchObject({ status: "committed", releaseReason: null });
    expect(after.reconciliation).toHaveLength(0);
    expect(after.orderEvents.map((event) => event.eventType)).toEqual(before.orderEvents.map((event) => event.eventType));
    expect(await stock(t.product.id)).toBe(0);
    expect(await fulfilmentCounts(t, c)).toEqual(fulfilledBefore);
    expect(await db.auditLog.count({ where: { vendorId: t.vendor.id, action: "payment_oversold_recorded" } })).toBe(0);
    expect(oversoldAlerts()).toHaveLength(0);
  });

  it("refuses to release a committed reservation: delivered stock is never added back (classified inventory_conflict)", async () => {
    const t = await tenant("cancelled-committed", 1);
    const c = await checkout(t, { createdAt: new Date() });
    await processPaymentWebhook(paid(t, c));
    await cancel(c);

    const error = await db.$transaction(
      (tx) => applyCancelledOrderPaidInventory(tx, { transaction: { id: c.transactionId, vendorId: t.vendor.id }, now: new Date() }),
      { isolationLevel: "Serializable" },
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(CANCELLED_ORDER_COMMITTED_RESERVATION);
    expect(classifyPaymentWebhookFailure(error)).toBe("inventory_conflict");
    expect((await oversoldState(t, c)).reservation).toMatchObject({ status: "committed", releaseReason: null });
    expect(await stock(t.product.id)).toBe(0);
  });

  it("a reservation released by order_cancelled cannot be re-acquired by checkout recovery", async () => {
    const t = await tenant("cancelled-no-reacquire", 1);
    const c = await checkout(t, { createdAt: new Date() });
    await cancel(c);
    await processPaymentWebhook(paid(t, c));
    expect((await oversoldState(t, c)).reservation).toMatchObject({ status: "released", releaseReason: "order_cancelled" });
    expect(await stock(t.product.id)).toBe(1);

    const error = await db.$transaction(
      (tx) => reacquireReleasedCheckoutInventory(tx, { vendorId: t.vendor.id, transactionId: c.transactionId, productId: t.product.id }),
      { isolationLevel: "Serializable" },
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(InventoryReservationInputError);
    expect(await stock(t.product.id)).toBe(1);
    expect((await oversoldState(t, c)).reservation).toMatchObject({ status: "released", releaseReason: "order_cancelled" });
  });

  it("two paid notifications at once while the reservation still holds stock: the unit comes back once, one work item, one alert", async () => {
    const t = await tenant("cancelled-held-race", 1);
    const c = await checkout(t, { createdAt: new Date() });
    expect(await stock(t.product.id)).toBe(0);
    await cancel(c);

    // No WebhookEvent claim: both enter the Serializable payment transaction.
    const results = await Promise.allSettled([
      processPaymentWebhook(paid(t, c)),
      processPaymentWebhook(paid(t, c, "cancelled-held-race-2")),
    ]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);

    const state = await oversoldState(t, c);
    expect(state.transaction.status).toBe("paid");
    expect(state.order.status).toBe("cancelled");
    expect(state.reservation).toMatchObject({ status: "released", releaseReason: "order_cancelled" });
    expect(await stock(t.product.id)).toBe(1);
    expect(state.reconciliation).toHaveLength(1);
    expect(state.orderEvents.filter((event) => event.eventType === "payment.oversold")).toHaveLength(1);
    expect(await db.auditLog.count({ where: { vendorId: t.vendor.id, action: "payment_oversold_recorded" } })).toBe(1);
    expect(oversoldAlerts()).toHaveLength(1);
  });

  it("a draft order receiving a paid event still fails and rolls back (not recorded as a cancelled-order payment)", async () => {
    const t = await tenant("draft-paid", 1);
    const c = await checkout(t, { createdAt: new Date() });
    await db.commerceOrder.update({ where: { id: c.orderId }, data: { status: "draft" } });

    await expect(processPaymentWebhook(paid(t, c))).rejects.toThrow("Order cannot accept this payment transition.");

    const state = await oversoldState(t, c);
    expect(state.transaction.status).toBe("pending");
    expect(state.transaction.metadata).not.toHaveProperty("paymentOversold");
    expect(state.order.status).toBe("draft");
    expect(state.reservation.status).toBe("reserved");
    expect(state.reconciliation).toHaveLength(0);
    expect(state.orderEvents.some((event) => event.eventType === "payment.oversold")).toBe(false);
    expect(await stock(t.product.id)).toBe(0);
    expect(oversoldAlerts()).toHaveLength(0);
  });

  it("an order that is not cancelled still takes the normal paid path (control)", async () => {
    const t = await tenant("cancelled-control", 2);
    const c = await checkout(t);
    await expire();

    await processPaymentWebhook(paid(t, c));

    const state = await oversoldState(t, c);
    expect(state.order.status).toBe("paid");
    expect(state.reservation.status).toBe("committed");
    expect(state.reconciliation).toHaveLength(0);
    expect(state.transaction.metadata).not.toHaveProperty("paymentOversold");
    expect(await stock(t.product.id)).toBe(1);
  });
});

/**
 * A real PayUni paid decision as the callback route stores it: no merchant
 * hint and no currency; the tenant is found by provider and order number.
 */
function payUniPaid(c: Checkout, overrides: Record<string, unknown> = {}) {
  return PaymentWebhookPayload.parse({
    provider: c.provider, eventId: `${c.tradeNo}:1`, eventType: "paid", orderNumber: c.orderNumber,
    providerTradeNo: c.tradeNo, paymentMode: "platform", grossAmountCents: PRICE_CENTS, ...overrides,
  });
}

/**
 * A verified decision the route stored and could not process yet (for
 * example three Serializable conflicts at a sales peak): `failed` with
 * retries left, due for the webhook-retry job. The event has no vendor until
 * it is processed.
 */
async function storedPendingEvent(c: Checkout, input: { status?: string; retryCount?: number; normalized?: Record<string, unknown> } = {}) {
  const normalized = payUniPaid(c, input.normalized);
  const event = await db.webhookEvent.create({
    data: {
      provider: normalized.provider, eventId: normalized.eventId, eventType: normalized.eventType,
      status: input.status ?? "failed", retryCount: input.retryCount ?? 1, maxRetries: 5,
      nextRetryAt: new Date(Date.now() - 1_000), errorMessage: "合成：序列化衝突",
      payload: { raw: { synthetic: true }, normalized: JSON.parse(JSON.stringify(normalized)) },
    },
  });
  storedEventIds.push(event.id);
  return event;
}

describe("PayUni 形狀的晚到付款（簽核 MINOR-4）", () => {
  it("a paid callback without a merchant hint, found by provider and order number, is booked and recorded as sold out", async () => {
    const t = await tenant("payuni-shape");
    const c = await checkout(t, { provider: "payuni" });
    await expire();
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 0 } });
    const payload = payUniPaid(c);
    expect(payload).not.toHaveProperty("vendorId");
    expect(payload).not.toHaveProperty("vendorSlug");

    const result = await processPaymentWebhook(payload);

    expect(result.vendor.id).toBe(t.vendor.id);
    const state = await oversoldState(t, c);
    expect(state.transaction).toMatchObject({ status: "paid", grossAmountCents: PRICE_CENTS, providerTradeNo: c.tradeNo });
    expect(state.order).toMatchObject({ status: "expired", paidAmountCents: 0, paidAt: null });
    expect(state.reservation).toMatchObject({ status: "released", releaseReason: "expired" });
    expect(state.reconciliation).toEqual([expect.objectContaining({
      provider: "payuni", vendorId: t.vendor.id, status: MANUAL_RECONCILIATION_STATUS,
      payload: { reconciliation: expect.objectContaining({ reason: "oversold_after_expiry", orderNumber: c.orderNumber, matchedTransaction: c.transactionId, cause: "insufficient" }) },
    })]);
    expect(state.transaction.metadata).toMatchObject({ paymentOversold: { reason: "oversold_after_expiry", paidEventId: `${c.tradeNo}:1`, cause: "insufficient" } });
    expect(state.orderEvents.filter((event) => event.eventType === "payment.oversold")).toHaveLength(1);
    expect(await fulfilmentCounts(t, c)).toEqual(NOTHING_FULFILLED);
    expect(await stock(t.product.id)).toBe(0);
    expect(oversoldAlerts()).toHaveLength(1);
    expect(oversoldAlerts()[0]![2]).toEqual({ level: "error", fingerprint: ["payment-oversold-after-expiry", "payuni"] });

    // A replay of the same PayUni decision changes nothing.
    await processPaymentWebhook(payUniPaid(c));
    expect((await oversoldState(t, c)).reconciliation).toHaveLength(1);
    expect(oversoldAlerts()).toHaveLength(1);
  });
});

describe("釋放保留前等待已付款通知（A17，簽核 MINOR-1）", () => {
  async function rows(c: Checkout) {
    const [transaction, order, reservation] = await Promise.all([
      db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } }),
      db.commerceOrder.findUniqueOrThrow({ where: { id: c.orderId } }),
      db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: c.transactionId } }),
    ]);
    return { transaction, order, reservation };
  }

  it("keeps the on-time buyer's expired reservation while their paid notification waits for a retry; the retry then fulfils the order normally", async () => {
    const t = await tenant("hold-retry", 1);
    const c = await checkout(t, { provider: "payuni" });
    const before = await rows(c);
    expect(before.reservation.status).toBe("reserved");
    expect(await stock(t.product.id)).toBe(0);
    const event = await storedPendingEvent(c);

    const run = await releaseExpiredInventoryReservations(500, new Date());

    expect(run.heldForPaidWebhook).toBeGreaterThanOrEqual(1);
    const held = await rows(c);
    expect(held.reservation).toMatchObject({ status: "reserved", releasedAt: null, releaseReason: null });
    expect(held.transaction.status).toBe("pending");
    expect(held.order.status).toBe(before.order.status);
    expect(await stock(t.product.id)).toBe(0);
    // The unit stays this buyer's: another buyer cannot reserve it meanwhile.
    await expect(checkout(t, { provider: "payuni", createdAt: new Date() })).rejects.toBeInstanceOf(InventoryUnavailableError);
    // A second pass changes nothing either.
    await releaseExpiredInventoryReservations(500, new Date());
    expect((await rows(c)).reservation.status).toBe("reserved");

    const retried = await retryWebhookEvent(event.id);

    expect(retried.status).toBe("processed");
    const after = await rows(c);
    expect(after.transaction).toMatchObject({ status: "paid", grossAmountCents: PRICE_CENTS });
    expect(after.transaction.metadata).not.toHaveProperty("paymentOversold");
    expect(after.order.status).toBe("paid");
    expect(after.reservation.status).toBe("committed");
    expect((await oversoldState(t, c)).reconciliation).toHaveLength(0);
    expect(oversoldAlerts()).toHaveLength(0);
    expect(await stock(t.product.id)).toBe(0);
    expect(await db.webhookEvent.findUniqueOrThrow({ where: { id: event.id } })).toMatchObject({ status: "processed", vendorId: t.vendor.id });

    // Once the event has its outcome, the next pass has nothing to hold or release.
    await releaseExpiredInventoryReservations(500, new Date());
    expect((await rows(c)).reservation.status).toBe("committed");
    expect(await stock(t.product.id)).toBe(0);
  });

  it("releases as before when there is no pending paid event, and holds only the order that has one (control)", async () => {
    const t = await tenant("hold-control", 2);
    const waiting = await checkout(t, { provider: "payuni" });
    const plain = await checkout(t, { provider: "payuni" });
    await storedPendingEvent(waiting);

    await releaseExpiredInventoryReservations(500, new Date());

    expect(await rows(waiting)).toMatchObject({ reservation: { status: "reserved" }, transaction: { status: "pending" } });
    expect(await rows(plain)).toMatchObject({ reservation: { status: "released", releaseReason: "expired" }, transaction: { status: "expired" }, order: { status: "expired" } });
    expect(await stock(t.product.id)).toBe(1);
  });

  it("does not hold for an event that could never book the payment: an unpaid outcome, another amount or currency, another vendor's hint, or one already processed", async () => {
    const t = await tenant("hold-not-paid", 5);
    const other = await tenant("hold-not-paid-other", 1);
    const unpaid = await checkout(t, { provider: "payuni" });
    const wrongAmount = await checkout(t, { provider: "payuni" });
    const wrongCurrency = await checkout(t, { provider: "payuni" });
    const otherVendorHint = await checkout(t, { provider: "payuni" });
    const processed = await checkout(t, { provider: "payuni" });
    await storedPendingEvent(unpaid, { normalized: { eventType: "failed", eventId: `${unpaid.tradeNo}:2` } });
    await storedPendingEvent(wrongAmount, { normalized: { grossAmountCents: PRICE_CENTS + 1 } });
    await storedPendingEvent(wrongCurrency, { normalized: { currency: "USD" } });
    await storedPendingEvent(otherVendorHint, { normalized: { vendorId: other.vendor.id } });
    await storedPendingEvent(processed, { status: "processed" });

    await releaseExpiredInventoryReservations(500, new Date());

    for (const c of [unpaid, wrongAmount, wrongCurrency, otherVendorHint, processed]) {
      expect(await rows(c)).toMatchObject({ reservation: { status: "released", releaseReason: "expired" }, transaction: { status: "expired" } });
    }
    expect(await stock(t.product.id)).toBe(5);
  });

  it("stays inside the payment's tenant and provider: another vendor's order with the same order number under another provider is unaffected", async () => {
    const a = await tenant("hold-tenant-a", 1);
    const b = await tenant("hold-tenant-b", 1);
    const orderNumber = `OVERSOLD-SHARED-${randomUUID()}`;
    const ca = await checkout(a, { provider: "payuni", orderNumber });
    const cb = await checkout(b, { provider: "demo", orderNumber });
    // Only B's (demo) payment has a pending paid decision for this order number.
    await storedPendingEvent(cb);

    await releaseExpiredInventoryReservations(500, new Date());

    expect(await rows(ca)).toMatchObject({ reservation: { status: "released" }, transaction: { status: "expired" } });
    expect(await rows(cb)).toMatchObject({ reservation: { status: "reserved" }, transaction: { status: "pending" } });
    expect([await stock(a.product.id), await stock(b.product.id)]).toEqual([1, 0]);
  });

  it("keeps an exhausted paid event's reservation for the hold window only, then releases it as before", async () => {
    const t = await tenant("hold-exhausted", 1);
    const c = await checkout(t, { provider: "payuni" });
    await storedPendingEvent(c, { status: "exhausted", retryCount: 5 });

    await releaseExpiredInventoryReservations(500, new Date());
    expect(await rows(c)).toMatchObject({ reservation: { status: "reserved" }, transaction: { status: "pending" } });

    // Nobody re-booked it within the window: the stock goes back.
    await releaseExpiredInventoryReservations(500, new Date(Date.now() + PAID_WEBHOOK_HOLD_MS + 60_000));
    expect(await rows(c)).toMatchObject({ reservation: { status: "released", releaseReason: "expired" }, transaction: { status: "expired" } });
    expect(await stock(t.product.id)).toBe(1);
  });

  it("keeps the stock for a paid event left `received` by a lost request; a PayUni redelivery then claims and books it normally (review MINOR-1)", async () => {
    const t = await tenant("hold-received", 1);
    const c = await checkout(t, { provider: "payuni" });
    // The route created the event, then lost the claim (for example a pool timeout).
    const event = await storedPendingEvent(c, { status: "received", retryCount: 0 });

    // An hour later the webhook-retry job still has not touched it.
    const run = await releaseExpiredInventoryReservations(500, new Date(Date.now() + 60 * 60 * 1000));

    expect(run.heldForPaidWebhook).toBeGreaterThanOrEqual(1);
    expect(await rows(c)).toMatchObject({ reservation: { status: "reserved" }, transaction: { status: "pending" } });
    expect(await stock(t.product.id)).toBe(0);

    // The redelivery takes the route's claim path and books the on-time buyer.
    const claim = await claimPaymentWebhookEvent(db, event);
    expect(claim.status).toBe("claimed");
    if (claim.status !== "claimed") throw new Error("unreachable");
    await processPaymentWebhook(payUniPaid(c), claim.event);
    expect(await rows(c)).toMatchObject({ reservation: { status: "committed" }, transaction: { status: "paid" }, order: { status: "paid" } });
    expect((await oversoldState(t, c)).reconciliation).toHaveLength(0);
  });

  it("a payment held for manual reconciliation is still counted as held, not as waiting for a paid event", async () => {
    const t = await tenant("hold-manual", 1);
    const c = await checkout(t, { provider: "payuni" });
    await storedPendingEvent(c);
    await db.paymentTransaction.update({
      where: { id: c.transactionId },
      data: { metadata: { productId: t.product.id, paymentManualReconciliation: { reason: "amount_mismatch", webhookEventId: "synthetic" } } },
    });
    const ours = await db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: c.transactionId } });

    const run = await releaseExpiredInventoryReservations(500, new Date());

    expect(run.held).toBeGreaterThanOrEqual(1);
    expect((await rows(c)).reservation).toMatchObject({ id: ours.id, status: "reserved" });
  });
});

describe("被保留的列不佔每輪名額（A17 審查 MINOR-2）", () => {
  // Older than any other row the shared test database may hold, so these come first.
  const OLD = new Date("2020-01-01T00:00:00.000Z");
  const at = (offsetMs: number) => new Date(OLD.getTime() + offsetMs);

  async function reservationStatus(c: Checkout) {
    return (await db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: c.transactionId } })).status;
  }

  it("with at least `limit` kept rows in front, the expired row behind them is still released in the same pass, and the pass reports a hold backlog", async () => {
    const t = await tenant("backlog", 5);
    const awaiting = [];
    for (let index = 0; index < 3; index += 1) {
      const c = await checkout(t, { provider: "payuni", createdAt: at(index) });
      await storedPendingEvent(c);
      awaiting.push(c);
    }
    const manual = await checkout(t, { provider: "payuni", createdAt: at(10) });
    await db.paymentTransaction.update({
      where: { id: manual.transactionId },
      data: { metadata: { productId: t.product.id, paymentManualReconciliation: { reason: "amount_mismatch", webhookEventId: "synthetic" } } },
    });
    const plain = await checkout(t, { provider: "payuni", createdAt: at(20) });
    expect(await stock(t.product.id)).toBe(0);

    const run = await releaseExpiredInventoryReservations(3, new Date());

    expect(await reservationStatus(plain)).toBe("released");
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: plain.transactionId } })).status).toBe("expired");
    for (const c of [...awaiting, manual]) expect(await reservationStatus(c)).toBe("reserved");
    expect(await stock(t.product.id)).toBe(1);
    // Other files' leftover rows (all newer than these) may add to the counts.
    expect(run.held).toBeGreaterThanOrEqual(1);
    expect(run.heldForPaidWebhook).toBeGreaterThanOrEqual(3);
    expect(run.holdBacklog).toBe(true);
    expect(run.released).toBeGreaterThanOrEqual(1);
    expect(run.examined).toBeGreaterThanOrEqual(5);
  });

  it("reads at most `limit * EXPIRY_CLEANUP_SCAN_FACTOR` rows: when kept rows fill even that, later rows wait and the backlog is reported", async () => {
    const t = await tenant("backlog-cap", 6);
    for (let index = 0; index < 5; index += 1) {
      const c = await checkout(t, { provider: "payuni", createdAt: at(1_000 + index) });
      await storedPendingEvent(c);
    }
    const plain = await checkout(t, { provider: "payuni", createdAt: at(2_000) });

    const run = await releaseExpiredInventoryReservations(1, new Date());

    expect(run).toMatchObject({ examined: 5, released: 0, heldForPaidWebhook: 5, deferred: 0, holdBacklog: true });
    expect(await reservationStatus(plain)).toBe("reserved");
    // A larger pass reaches it.
    await releaseExpiredInventoryReservations(10, new Date());
    expect(await reservationStatus(plain)).toBe("released");
  });

  it("does not report a backlog when kept rows stay below the limit", async () => {
    const t = await tenant("backlog-none", 2);
    const c = await checkout(t, { provider: "payuni", createdAt: at(3_000) });
    await storedPendingEvent(c);
    await checkout(t, { provider: "payuni", createdAt: at(3_001) });

    const run = await releaseExpiredInventoryReservations(500, new Date());

    expect(run.heldForPaidWebhook).toBeGreaterThanOrEqual(1);
    expect(run.held + run.heldForPaidWebhook).toBeLessThan(500);
    expect(run.holdBacklog).toBe(false);
  });
});
