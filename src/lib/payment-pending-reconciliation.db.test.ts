import { createCipheriv, createDecipheriv, createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A-2 05: the PayUni pending-payment reconciler on the disposable PostgreSQL
// database. Checkouts, reservations, orders, commissions, automation rules,
// webhook events and the callback route are real. Synthetic: the PayUni query
// endpoint (a local fetch stub that answers with locally signed envelopes),
// `after()` (outside a request scope it throws, so post-commit work runs
// inline exactly like the callback tests), and monitoring. No provider is called.
const monitoring = vi.hoisted(() => ({ captureOperationalError: vi.fn() }));
vi.mock("@/lib/monitoring", async (original) => ({
  ...await original<typeof import("@/lib/monitoring")>(),
  captureOperationalError: monitoring.captureOperationalError,
}));
vi.mock("next/server", async (original) => ({
  ...await original<typeof import("next/server")>(),
  after: () => { throw new Error("`after` was called outside a request scope"); },
}));
// F-5: a synthetic transient outage. While `active`, every payment pipeline run
// (callback route, webhook-retry job, reconciler, administrator) fails before
// it writes anything, like an exhausted connection pool; otherwise the real pipeline runs.
// `afterCommit` instead lets the pipeline commit and then fails, like a
// post-commit step (e-invoice reconciliation, audit write) throwing.
// `beforePipeline` runs once, after a caller holds its claim and before its
// pipeline starts, so a test can place another caller exactly in that window.
const outage = vi.hoisted(() => ({
  active: false,
  afterCommit: false,
  beforePipeline: null as null | (() => Promise<void>),
}));
vi.mock("@/lib/payment-webhooks", async (original) => {
  const actual = await original<typeof import("@/lib/payment-webhooks")>();
  return {
    ...actual,
    processPaymentWebhook: async (...args: Parameters<typeof actual.processPaymentWebhook>) => {
      if (outage.active) throw new Error("synthetic transient outage: connection pool exhausted");
      const hook = outage.beforePipeline;
      if (hook) {
        outage.beforePipeline = null;
        await hook();
      }
      const result = await actual.processPaymentWebhook(...args);
      if (outage.afterCommit) throw new Error("synthetic post-commit failure: e-invoice service unavailable");
      return result;
    },
  };
});

import { POST as paymentWebhookRoute } from "@/app/api/webhooks/payments/route";
import { createCommerceOrderForCheckout } from "@/lib/commerce-orders";
import { getDb } from "@/lib/db";
import { createReservedPaymentTransaction } from "@/lib/inventory-reservations";
import { generatePaymentOrderNumber } from "@/lib/payment-order-number";
import {
  PAYMENT_RECONCILE_MAX_ATTEMPTS,
  paymentReconcileDelayMs,
  runPendingPaymentReconciliation,
} from "@/lib/payment-pending-reconciliation";
import { recoverExhaustedPaidWebhookEvent } from "@/lib/payment-webhook-exhausted-recovery";
import { closeManualReconciliationEvent } from "@/lib/payment-webhook-manual-reconciliation-close";
import { protectProductDeliveryConfig, validateProductDeliveryDraft } from "@/lib/product-delivery";
import { retryWebhookEvent } from "@/lib/webhook-retry";

/**
 * The real client, except that one delegate method throws while `when` holds:
 * a database failure in the middle of the reconciler's own writes (#664 M-1).
 */
function dbFailingOn(model: "webhookEvent" | "paymentPendingReconciliation", method: string, when: (args: unknown) => boolean = () => true) {
  const calls = { failed: 0 };
  const target = db[model] as unknown as Record<string | symbol, unknown>;
  const delegate = new Proxy(target, {
    get(object, property) {
      const value = Reflect.get(object, property);
      if (property === method && typeof value === "function") {
        return async (args: unknown) => {
          if (when(args)) {
            calls.failed += 1;
            throw new Error("synthetic database failure");
          }
          return (value as (input: unknown) => Promise<unknown>).call(object, args);
        };
      }
      return typeof value === "function" ? value.bind(object) : value;
    },
  });
  const client = new Proxy(db, {
    get(object, property) {
      if (property === model) return delegate;
      const value = Reflect.get(object, property);
      return typeof value === "function" ? value.bind(object) : value;
    },
  });
  return { client: client as typeof db, calls };
}

/** The real client, except that the window sweep still sees `metadata` on one payment, as it was before a concurrent write. */
function dbReturningStaleSweep(transactionId: string, metadata: Prisma.JsonValue) {
  const rows = db.paymentPendingReconciliation;
  const delegate = new Proxy(rows, {
    get(object, property) {
      const value = Reflect.get(object, property);
      if (property !== "findMany") return typeof value === "function" ? value.bind(object) : value;
      return async (args: Parameters<typeof rows.findMany>[0]) => (await object.findMany(args)).map((row) => {
        const read = row as typeof row & { paymentTransaction?: { metadata: Prisma.JsonValue } };
        return row.paymentTransactionId === transactionId && read.paymentTransaction
          ? { ...read, paymentTransaction: { ...read.paymentTransaction, metadata } } : row;
      });
    },
  });
  const client = new Proxy(db, {
    get(object, property) {
      if (property === "paymentPendingReconciliation") return delegate;
      const value = Reflect.get(object, property);
      return typeof value === "function" ? value.bind(object) : value;
    },
  });
  return { client: client as typeof db };
}

const db = getDb();
const vendorIds: string[] = [];
const HASH_KEY = "12345678901234567890123456789012";
const HASH_IV = "1234567890123456";
const MERCHANT = "TESTMER";
const PRICE_CENTS = 2_000;
const MINUTE = 60_000;

type ProviderAnswer =
  | { kind: "paid"; tradeNo: string; amount?: number; extra?: Record<string, string> }
  | { kind: "status"; tradeNo: string; tradeStatus: string; paymentType?: string }
  | { kind: "rows"; rows: Array<{ tradeNo: string; tradeStatus: string }> }
  | { kind: "not_found" }
  | { kind: "network" }
  | { kind: "bad_signature" };

const provider = {
  answers: new Map<string, ProviderAnswer>(),
  calls: [] as string[],
  /** Runs inside the provider call, before the answer returns (a callback arriving mid-reconcile). */
  during: null as null | ((orderNumber: string) => void | Promise<void>),
};

function encrypt(payload: Record<string, unknown>) {
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(HASH_KEY), Buffer.from(HASH_IV), { authTagLength: 16 });
  const plaintext = new URLSearchParams(
    Object.entries(payload).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)]),
  ).toString();
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]).toString("base64");
  return Buffer.from(`${encrypted}:::${cipher.getAuthTag().toString("base64")}`).toString("hex");
}

function signedBody(payload: Record<string, unknown>, outer: Record<string, string> = {}) {
  const encryptInfo = encrypt(payload);
  const hashInfo = createHash("sha256").update(`${HASH_KEY}${encryptInfo}${HASH_IV}`).digest("hex").toUpperCase();
  return new URLSearchParams({ MerID: MERCHANT, Version: "2.0", ...outer, EncryptInfo: encryptInfo, HashInfo: hashInfo }).toString();
}

function requestedOrder(init: RequestInit | undefined) {
  const encryptInfo = (init?.body as URLSearchParams).get("EncryptInfo")!;
  const [encrypted, tag] = Buffer.from(encryptInfo, "hex").toString("utf8").split(":::");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(HASH_KEY), Buffer.from(HASH_IV));
  decipher.setAuthTag(Buffer.from(tag!, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(encrypted!, "base64")), decipher.final()]).toString("utf8");
  return new URLSearchParams(plain).get("MerTradeNo")!;
}

async function payUniQueryStub(url: string | URL | Request, init?: RequestInit) {
  expect(String(url)).toBe("https://sandbox-api.payuni.com.tw/api/trade/query");
  const orderNumber = requestedOrder(init);
  provider.calls.push(orderNumber);
  await provider.during?.(orderNumber);
  const answer = provider.answers.get(orderNumber) ?? { kind: "not_found" };
  if (answer.kind === "network") throw Object.assign(new Error("synthetic timeout"), { name: "TimeoutError" });
  if (answer.kind === "not_found") return new Response(signedBody({ Status: "QUERY03001" }));
  if (answer.kind === "bad_signature") {
    const encryptInfo = encrypt({ Status: "SUCCESS" });
    return new Response(new URLSearchParams({ MerID: MERCHANT, EncryptInfo: encryptInfo, HashInfo: "0".repeat(64) }).toString());
  }
  if (answer.kind === "rows") {
    const rows = answer.rows.map((entry) => ({ MerTradeNo: orderNumber, TradeNo: entry.tradeNo, TradeAmt: String(PRICE_CENTS / 100), TradeStatus: entry.tradeStatus, PaymentType: "1", DataSource: "A" }));
    return new Response(signedBody({ Status: "SUCCESS", Result: rows }));
  }
  const row = answer.kind === "paid"
    ? { MerTradeNo: orderNumber, TradeNo: answer.tradeNo, TradeAmt: String((answer.amount ?? PRICE_CENTS) / 100), RemainAmt: String((answer.amount ?? PRICE_CENTS) / 100), TradeStatus: "1", PaymentType: "1", DataSource: "A", ...answer.extra }
    : { MerTradeNo: orderNumber, TradeNo: answer.tradeNo, TradeAmt: String(PRICE_CENTS / 100), TradeStatus: answer.tradeStatus, PaymentType: answer.paymentType ?? "1", DataSource: "A" };
  return new Response(signedBody({ Status: "SUCCESS", Result: row }));
}

/** The signed UPP Notify PayUni would have sent for a paid trade. */
function paidNotify(orderNumber: string, tradeNo: string, paymentType = "1") {
  const body = signedBody(
    { MerID: MERCHANT, Status: "SUCCESS", TradeStatus: "1", PaymentType: paymentType, MerTradeNo: orderNumber, TradeNo: tradeNo, TradeAmt: PRICE_CENTS / 100 },
    { Status: "SUCCESS" },
  );
  return paymentWebhookRoute(new Request("https://app.example.test/api/webhooks/payments?provider=payuni&source=notify", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body,
  }));
}

beforeEach(() => {
  vi.stubEnv("PAYUNI_ENV", "sandbox");
  vi.stubEnv("PAYUNI_SANDBOX_MERCHANT_ID", MERCHANT);
  vi.stubEnv("PAYUNI_SANDBOX_HASH_KEY", HASH_KEY);
  vi.stubEnv("PAYUNI_SANDBOX_HASH_IV", HASH_IV);
  vi.stubEnv("PAYMENT_PROVIDER", "payuni");
  vi.stubEnv("PAYMENT_RECONCILE_ENABLED", "true");
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("CSRF_SECRET", "payment-reconcile-secret-longer-than-32-bytes");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://payment-reconcile.example.test");
  vi.stubGlobal("fetch", vi.fn(payUniQueryStub));
  provider.answers.clear();
  provider.calls = [];
  provider.during = null;
  outage.active = false;
  outage.afterCommit = false;
  outage.beforePipeline = null;
  monitoring.captureOperationalError.mockClear();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  const ids = vendorIds.splice(0);
  // The reconciler scans globally: a fixture that outlives its test must never be due again.
  await db.paymentTransaction.updateMany({ where: { vendorId: { in: ids }, status: { in: ["pending", "expired"] } }, data: { status: "failed" } });
  await db.webhookEvent.deleteMany({ where: { OR: [{ vendorId: { in: ids } }, { provider: "payuni", eventId: { contains: "RECON" } }] } });
  // Receipts of a vendor kept below would stay due and fill the global email batch of other suites.
  await db.emailDelivery.deleteMany({ where: { vendorId: { in: ids } } });
  await db.auditLog.deleteMany({ where: { vendorId: { in: ids } } });
  for (const id of ids) {
    try {
      await db.vendor.delete({ where: { id } });
    } catch (error) {
      // Append-only commission ledger rows intentionally block vendor deletion; the
      // disposable database keeps those synthetic fixtures (same as settlement-carry-forward).
      if (!(error instanceof Error) || !/append-only|foreign key constraint|RESTRICT setting/i.test(error.message)) throw error;
    }
  }
});

async function tenant(label: string) {
  const key = randomUUID();
  const vendor = await db.vendor.create({
    data: { name: `補單 ${label}`, slug: `reconcile-${key}`, email: `vendor-${key}@example.test` },
  });
  vendorIds.push(vendor.id);
  const product = await db.product.create({
    data: { vendorId: vendor.id, name: "補單商品", slug: `reconcile-product-${key}`, priceCents: PRICE_CENTS, currency: "TWD", inventory: 10, isActive: true, fulfillmentTypeConfirmed: true },
  });
  const affiliate = await db.affiliate.create({
    data: { vendorId: vendor.id, name: "合成推廣者", code: `RECON-${key.slice(0, 8).toUpperCase()}`, commissionRateBps: 1_000 },
  });
  await db.automationRule.create({
    data: {
      vendorId: vendor.id, name: "付款後貼標", trigger: "payment_paid",
      condition: { type: "order_amount_gte", amountCents: 1_000 } as Prisma.InputJsonValue,
      actions: [{ type: "add_customer_tag", tag: "已付款" }] as Prisma.InputJsonArray,
      isActive: true,
    },
  });
  return { vendor, product, affiliate };
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

/** The checkout route's reservation (server price, referral frozen in the checkout metadata), aged past the minimum. */
async function checkout(t: Tenant, options: { ageMs?: number; productId?: string; paymentMode?: string; providerName?: string; metadata?: Prisma.InputJsonObject } = {}) {
  const orderNumber = generatePaymentOrderNumber();
  const checkoutIdempotencyKey = randomUUID();
  const productId = options.productId ?? t.product.id;
  const transaction = await createReservedPaymentTransaction({
    vendorId: t.vendor.id,
    productId,
    checkoutIdempotencyKey,
    transactionData: {
      vendorId: t.vendor.id, checkoutIdempotencyKey, providerName: options.providerName ?? "payuni", orderNumber,
      paymentMode: options.paymentMode ?? "platform", grossAmountCents: PRICE_CENTS, netAmountCents: PRICE_CENTS,
      currency: "TWD", status: "pending", metadata: { productId, referralCode: t.affiliate.code, ...options.metadata },
    },
    createCommerceOrder: async (tx, payment) => {
      await createCommerceOrderForCheckout(tx, {
        vendorId: t.vendor.id, productId, orderNumber, checkoutIdempotencyKey, paymentTransactionId: payment.id,
        totalAmountCents: PRICE_CENTS, currency: "TWD", buyer: { name: "合成買家", email: `buyer-${randomUUID()}@example.test`, phone: "0912345678" }, shipping: null,
      });
    },
  });
  await db.paymentTransaction.update({
    where: { id: transaction.id },
    data: { createdAt: new Date(Date.now() - (options.ageMs ?? 20 * MINUTE)) },
  });
  const order = await db.commerceOrder.findFirstOrThrow({ where: { vendorId: t.vendor.id, primaryPaymentTransactionId: transaction.id } });
  return { transactionId: transaction.id, orderNumber, orderId: order.id, tradeNo: `RECON-${randomUUID().slice(0, 12)}` };
}
type Checkout = Awaited<ReturnType<typeof checkout>>;

/** A course product with an active delivery: its orders have no merchant plan snapshot (PAY-10). */
async function courseProduct(vendorId: string) {
  const product = await db.product.create({
    data: { vendorId, name: "合成課程", slug: `course-${randomUUID()}`, priceCents: PRICE_CENTS, currency: "TWD", inventory: 5, isActive: true, commerceDomain: "course", fulfillmentType: "course", fulfillmentTypeConfirmed: true },
  });
  const delivery = validateProductDeliveryDraft({
    fulfillmentType: "course", isActive: true, title: "合成課程入口", destinationUrl: "https://delivery.example.com/course/reconcile",
    instructions: "付款後從學員中心進入。", hostConfirmed: true,
  })!;
  const allowlist = await db.vendorDeliveryUrlAllowlist.create({
    data: { vendorId, hostname: delivery.destinationHostname!, pathPrefix: delivery.destinationPathPrefix!, allowQuery: false, status: "active" },
  });
  const configId = randomUUID();
  await db.productDeliveryConfig.create({
    data: {
      id: configId, vendorId, productId: product.id, allowlistId: allowlist.id, revision: 1, status: "active", fulfillmentType: "course",
      deliveryKind: delivery.deliveryKind, title: delivery.title,
      ...protectProductDeliveryConfig(delivery, { vendorId, productId: product.id, configId, revision: 1 }), activatedAt: new Date(),
    },
  });
  return product;
}
/** A course checkout whose promoter rate the checkout route froze at 10%. */
async function courseCheckout(t: Tenant) {
  const product = await courseProduct(t.vendor.id);
  return checkout(t, { productId: product.id, metadata: { affiliateCommissionSnapshot: { affiliateId: t.affiliate.id, commissionRateBps: 1_000 } } });
}

function reconcile(options: Parameters<typeof runPendingPaymentReconciliation>[0] = {}) {
  return runPendingPaymentReconciliation(options);
}

function reconciliationRow(c: Checkout) {
  return db.paymentPendingReconciliation.findFirst({ where: { paymentTransactionId: c.transactionId } });
}

/** Everything the paid pipeline decides, with tenant-specific identifiers replaced. */
async function outcome(t: Tenant, c: Checkout) {
  const transaction = await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } });
  const order = await db.commerceOrder.findUniqueOrThrow({ where: { id: c.orderId } });
  const orderEvents = await db.commerceOrderEvent.findMany({ where: { vendorId: t.vendor.id, orderId: c.orderId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const reservation = await db.inventoryReservation.findUnique({ where: { paymentTransactionId: c.transactionId } });
  const product = await db.product.findUniqueOrThrow({ where: { id: t.product.id } });
  const commissions = await db.affiliateCommission.findMany({ where: { vendorId: t.vendor.id } });
  const ledger = await db.affiliateCommissionLedgerEntry.findMany({ where: { vendorId: t.vendor.id } });
  const logs = await db.automationExecutionLog.findMany({ where: { vendorId: t.vendor.id } });
  const tags = await db.customerTagAssignment.findMany({ where: { vendorId: t.vendor.id } });
  const emails = await db.emailDelivery.findMany({ where: { vendorId: t.vendor.id } });
  const events = await db.webhookEvent.findMany({ where: { vendorId: t.vendor.id } });
  const scrub = (value: unknown) => JSON.parse(JSON.stringify(value ?? null)
    .replaceAll(c.tradeNo, "<trade>").replaceAll(c.orderNumber, "<order>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, "<uuid>"));
  return scrub({
    transaction: {
      status: transaction.status, providerTradeNo: transaction.providerTradeNo, grossAmountCents: transaction.grossAmountCents,
      gatewayFeeCents: transaction.gatewayFeeCents, platformFeeCents: transaction.platformFeeCents, netAmountCents: transaction.netAmountCents,
      currency: transaction.currency, metadataKeys: Object.keys((transaction.metadata ?? {}) as object).sort(),
    },
    order: { status: order.status, paidAmountCents: order.paidAmountCents, refundedAmountCents: order.refundedAmountCents, paid: order.paidAt !== null },
    orderEvents: orderEvents.map((event) => ({ eventType: event.eventType, actorType: event.actorType, dedupKey: event.dedupKey.replace(c.transactionId, "<tx>").replace(c.orderId, "<order-id>") })),
    inventory: { reservation: reservation?.status ?? null, productInventory: product.inventory },
    commissions: commissions.map((row) => ({
      status: row.status, sourceType: row.sourceType, orderNumber: row.orderNumber, orderAmountCents: row.orderAmountCents,
      commissionRateBps: row.commissionRateBps, commissionAmountCents: row.commissionAmountCents, netReferenceAmountCents: row.netReferenceAmountCents,
    })),
    ledger: ledger.map((row) => ({ entryType: row.entryType, providerName: row.providerName, eventIdentity: row.eventIdentity, amountCents: row.amountCents })),
    automation: logs.map((row) => ({ status: row.status, conditionMatched: row.conditionMatched, eventId: row.eventId.replace(c.orderId, "<order-id>") })),
    tags: tags.map((row) => row.tag),
    emails: emails.map((row) => ({ trigger: row.trigger, status: row.status })).sort((a, b) => a.trigger.localeCompare(b.trigger)),
    webhookEvents: events.map((row) => ({ provider: row.provider, eventId: row.eventId, eventType: row.eventType, status: row.status })),
  });
}

describe("PayUni pending-payment reconciler (A-2 05)", () => {
  it("settles a lost paid Notify through the webhook pipeline: payment, order, stock, commission and automation", async () => {
    const t = await tenant("A");
    const c = await checkout(t);
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });

    const summary = await reconcile();

    expect(summary).toMatchObject({ candidates: 1, examined: 1, paid: 1, errors: 0, manualReview: 0 });
    expect(provider.calls).toEqual([c.orderNumber]);
    const state = await outcome(t, c);
    expect(state.transaction).toMatchObject({ status: "paid", providerTradeNo: "<trade>", grossAmountCents: PRICE_CENTS });
    expect(state.order).toMatchObject({ status: "paid", paidAmountCents: PRICE_CENTS, paid: true });
    expect(state.inventory).toEqual({ reservation: "committed", productInventory: 9 });
    expect(state.commissions).toEqual([expect.objectContaining({ status: "pending", orderAmountCents: PRICE_CENTS, commissionRateBps: 1_000, commissionAmountCents: 200 })]);
    expect(state.ledger).toEqual([{ entryType: "accrual", providerName: "payuni", eventIdentity: "<trade>:1", amountCents: 200 }]);
    expect(state.automation).toEqual([expect.objectContaining({ status: "completed", conditionMatched: true })]);
    expect(state.tags).toEqual(["已付款"]);
    expect(state.webhookEvents).toEqual([{ provider: "payuni", eventId: "<trade>:1", eventType: "paid", status: "processed" }]);
    await expect(reconciliationRow(c)).resolves.toMatchObject({ vendorId: t.vendor.id, status: "settled", attempts: 1, lastOutcome: "paid_applied", resolvedAt: expect.any(Date) });
    expect(await db.auditLog.count({ where: { vendorId: t.vendor.id, action: "payment_reconcile_applied", actorLabel: "job:payment-reconcile" } })).toBe(1);

    // The late Notify for the same trade state is a duplicate of the reconciled event.
    const late = await paidNotify(c.orderNumber, c.tradeNo);
    expect(late.status).toBe(200);
    await expect(late.json()).resolves.toMatchObject({ ok: true, duplicate: true });
    expect(await outcome(t, c)).toEqual(state);
    // Settled: the next run neither scans nor queries it again.
    expect(await reconcile({ now: new Date(Date.now() + 24 * 60 * MINUTE) })).toMatchObject({ candidates: 0 });
    expect(provider.calls).toHaveLength(1);
  });

  it("produces the same commission, stock, order and automation outcome as the callback path", async () => {
    const viaCallback = await tenant("callback");
    const viaReconciler = await tenant("reconciler");
    const callbackCheckout = await checkout(viaCallback);
    const reconcilerCheckout = await checkout(viaReconciler);
    provider.answers.set(reconcilerCheckout.orderNumber, { kind: "paid", tradeNo: reconcilerCheckout.tradeNo });
    // Only the reconciler's order is lost; the callback tenant's Notify arrives.
    expect((await paidNotify(callbackCheckout.orderNumber, callbackCheckout.tradeNo)).status).toBe(200);

    await reconcile();

    const callbackOutcome = await outcome(viaCallback, callbackCheckout);
    const reconcilerOutcome = await outcome(viaReconciler, reconcilerCheckout);
    expect(reconcilerOutcome).toEqual(callbackOutcome);
    expect(reconcilerOutcome).toMatchSnapshot();
  });

  it("applies a callback and a reconciler run that arrive together exactly once", async () => {
    const t = await tenant("race");
    for (let round = 0; round < 3; round += 1) {
      const c = await checkout(t);
      provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });
      // Round 0/1: both start together. Round 2: the Notify arrives while the reconciler waits for PayUni.
      let notify: Promise<Response> | null = null;
      if (round === 2) provider.during = (orderNumber) => { if (orderNumber === c.orderNumber) notify = paidNotify(c.orderNumber, c.tradeNo); };
      const [callbackResponse, summary] = round === 2
        ? [null, await reconcile()]
        : await Promise.all([paidNotify(c.orderNumber, c.tradeNo), reconcile()]);
      const settledResponse = callbackResponse ?? await notify!;
      expect([200, 503]).toContain(settledResponse.status);
      expect(summary.errors).toBe(0);
      provider.during = null;
      // A 503 (claim held by the reconciler) is redelivered by PayUni and then sees the processed event.
      if (settledResponse.status === 503) expect((await paidNotify(c.orderNumber, c.tradeNo)).status).toBe(200);

      const state = await outcome(t, c);
      expect(state.transaction.status).toBe("paid");
      expect(state.order).toMatchObject({ status: "paid", paidAmountCents: PRICE_CENTS });
      expect(state.orderEvents.filter((event: { eventType: string }) => event.eventType === "payment.paid")).toHaveLength(1);
      expect(state.webhookEvents.filter((event: { eventId: string }) => event.eventId === "<trade>:1")).toEqual([
        expect.objectContaining({ status: "processed" }),
      ]);
    }
    // Three paid orders, three commissions and accruals, three units sold: never doubled.
    expect(await db.affiliateCommission.count({ where: { vendorId: t.vendor.id } })).toBe(3);
    expect(await db.affiliateCommissionLedgerEntry.count({ where: { vendorId: t.vendor.id } })).toBe(3);
    expect((await db.product.findUniqueOrThrow({ where: { id: t.product.id } })).inventory).toBe(7);
    expect(await db.automationExecutionLog.count({ where: { vendorId: t.vendor.id, status: "completed" } })).toBe(3);
  });

  it("books the promoter rate frozen at checkout, not the current one, for a course checkout (PAY-10)", async () => {
    const t = await tenant("frozen-rate");
    const c = await courseCheckout(t);
    await db.affiliate.update({ where: { id: t.affiliate.id }, data: { commissionRateBps: 3_000 } });
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });

    expect(await reconcile()).toMatchObject({ paid: 1, errors: 0 });

    const state = await outcome(t, c);
    expect(state.transaction.status).toBe("paid");
    expect(state.commissions).toEqual([expect.objectContaining({ commissionRateBps: 1_000, commissionAmountCents: 200 })]);
  });

  it("binds every write to the payment's own vendor and leaves another tenant untouched", async () => {
    const a = await tenant("A");
    const b = await tenant("B");
    const paidA = await checkout(a);
    const pendingB = await checkout(b);
    provider.answers.set(paidA.orderNumber, { kind: "paid", tradeNo: paidA.tradeNo });
    provider.answers.set(pendingB.orderNumber, { kind: "not_found" });

    const summary = await reconcile();

    expect(summary).toMatchObject({ candidates: 2, paid: 1, notFound: 1 });
    expect((await outcome(a, paidA)).transaction.status).toBe("paid");
    const stateB = await outcome(b, pendingB);
    expect(stateB.transaction.status).toBe("pending");
    expect(stateB.commissions).toEqual([]);
    expect(stateB.webhookEvents).toEqual([]);
    expect(stateB.inventory).toEqual({ reservation: "reserved", productInventory: 9 });
    await expect(reconciliationRow(paidA)).resolves.toMatchObject({ vendorId: a.vendor.id, status: "settled" });
    await expect(reconciliationRow(pendingB)).resolves.toMatchObject({ vendorId: b.vendor.id, status: "active", lastOutcome: "not_found" });
    expect(await db.affiliateCommission.count({ where: { vendorId: b.vendor.id } })).toBe(0);
    const event = await db.webhookEvent.findFirstOrThrow({ where: { provider: "payuni", eventId: `${paidA.tradeNo}:1` } });
    expect(event.vendorId).toBe(a.vendor.id);
    // A reconciliation row can only name a payment of its own vendor (composite foreign key).
    await expect(db.paymentPendingReconciliation.create({
      data: { vendorId: b.vendor.id, paymentTransactionId: paidA.transactionId, providerName: "payuni", nextQueryAt: new Date() },
    })).rejects.toMatchObject({ code: "P2003" });
  });

  it("settles a suspended vendor's payment like the callback does: booked, fulfillment held", async () => {
    const t = await tenant("suspended");
    const product = await db.product.create({
      data: { vendorId: t.vendor.id, name: "合成數位商品", slug: `digital-${randomUUID()}`, priceCents: PRICE_CENTS, currency: "TWD", inventory: 5, isActive: true, commerceDomain: "merchant", fulfillmentType: "digital", fulfillmentTypeConfirmed: true },
    });
    const delivery = validateProductDeliveryDraft({
      fulfillmentType: "digital", isActive: true, title: "合成下載", destinationUrl: "https://delivery.example.com/buyer/content",
      instructions: "付款後從訂單頁取得內容。", hostConfirmed: true,
    })!;
    const allowlist = await db.vendorDeliveryUrlAllowlist.create({
      data: { vendorId: t.vendor.id, hostname: delivery.destinationHostname!, pathPrefix: delivery.destinationPathPrefix!, allowQuery: false, status: "active" },
    });
    const configId = randomUUID();
    await db.productDeliveryConfig.create({
      data: {
        id: configId, vendorId: t.vendor.id, productId: product.id, allowlistId: allowlist.id, revision: 1, status: "active", fulfillmentType: "digital",
        deliveryKind: delivery.deliveryKind, title: delivery.title,
        ...protectProductDeliveryConfig(delivery, { vendorId: t.vendor.id, productId: product.id, configId, revision: 1 }),
        activatedAt: new Date(),
      },
    });
    const c = await checkout(t, { productId: product.id });
    await db.vendor.update({ where: { id: t.vendor.id }, data: { suspendedAt: new Date(), suspendedReason: "合成：補單凍結測試" } });
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });

    expect(await reconcile()).toMatchObject({ paid: 1, errors: 0 });

    const order = await db.commerceOrder.findUniqueOrThrow({
      where: { id: c.orderId },
      include: { items: { include: { entitlement: true } }, events: { where: { eventType: "payment.paid" } } },
    });
    expect(order.status).toBe("paid");
    expect(order.items[0]?.entitlement).toMatchObject({ status: "pending", grantedAt: null });
    expect(order.events[0]?.sanitizedData).toMatchObject({ fulfillmentHeld: "vendor_suspended" });
    expect(await db.affiliateCommission.count({ where: { vendorId: t.vendor.id } })).toBe(1);
    // The suspended vendor's payment_paid automation does not run (same as a callback).
    expect(await db.automationExecutionLog.count({ where: { vendorId: t.vendor.id } })).toBe(0);
  });

  it("refuses a provider amount that differs from the server record, holds the payment and alerts", async () => {
    const t = await tenant("mismatch");
    const c = await checkout(t);
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo, amount: PRICE_CENTS + 100 });

    expect(await reconcile()).toMatchObject({ manualReview: 1, paid: 0 });

    const transaction = await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } });
    expect(transaction).toMatchObject({ status: "pending", grossAmountCents: PRICE_CENTS });
    // The hold is merged into the checkout snapshot; no other key is rewritten.
    expect(transaction.metadata).toEqual({
      productId: t.product.id, referralCode: t.affiliate.code,
      paymentManualReconciliation: { reason: "reconcile_amount_mismatch", webhookEventId: expect.any(String) },
    });
    expect(await db.affiliateCommission.count({ where: { vendorId: t.vendor.id } })).toBe(0);
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "needs_manual_review", lastOutcome: "amount_mismatch" });
    const manual = await db.webhookEvent.findFirstOrThrow({ where: { vendorId: t.vendor.id } });
    expect(manual).toMatchObject({ eventId: `manual:reconcile:${c.orderNumber}:amount_mismatch`, status: "needs_manual_reconciliation", eventType: "manual_reconciliation" });
    expect(manual.payload).toMatchObject({ reconciliation: { expectedAmountCents: PRICE_CENTS, reportedAmountCents: PRICE_CENTS + 100, matchedTransaction: c.transactionId } });
    expect(monitoring.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      source: "payment_reconcile", operation: "manual_review", status: "amount_mismatch",
    }), expect.objectContaining({ level: "error" }));
    // Held: inventory expiry keeps the stock, and the reconciler stops asking.
    expect(await reconcile({ now: new Date(Date.now() + 24 * 60 * MINUTE) })).toMatchObject({ candidates: 0 });
  });

  it("applies a provider failure through the pipeline and stops on an expired trade without changing state", async () => {
    const t = await tenant("failed");
    const failed = await checkout(t);
    const expired = await checkout(t);
    provider.answers.set(failed.orderNumber, { kind: "status", tradeNo: failed.tradeNo, tradeStatus: "2" });
    provider.answers.set(expired.orderNumber, { kind: "status", tradeNo: expired.tradeNo, tradeStatus: "4" });

    expect(await reconcile()).toMatchObject({ failed: 1, expired: 1, errors: 0 });

    const failedState = await outcome(t, failed);
    expect(failedState.transaction.status).toBe("failed");
    expect(failedState.inventory.reservation).toBe("released");
    expect(failedState.webhookEvents).toEqual(expect.arrayContaining([{ provider: "payuni", eventId: "<trade>:2", eventType: "failed", status: "processed" }]));
    await expect(reconciliationRow(failed)).resolves.toMatchObject({ status: "settled", lastOutcome: "failed_applied" });
    const expiredTransaction = await db.paymentTransaction.findUniqueOrThrow({ where: { id: expired.transactionId } });
    expect(expiredTransaction.status).toBe("pending");
    await expect(reconciliationRow(expired)).resolves.toMatchObject({ status: "closed", lastOutcome: "provider_expired" });
    expect(await db.affiliateCommission.count({ where: { vendorId: t.vendor.id } })).toBe(0);
  });

  it("accepts a late paid on a payment whose local reservation already expired", async () => {
    const t = await tenant("late");
    const c = await checkout(t);
    await db.inventoryReservation.updateMany({ where: { paymentTransactionId: c.transactionId }, data: { status: "released", releasedAt: new Date(), releaseReason: "expired" } });
    await db.product.update({ where: { id: t.product.id }, data: { inventory: { increment: 1 } } });
    await db.paymentTransaction.update({ where: { id: c.transactionId }, data: { status: "expired" } });
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });

    expect(await reconcile()).toMatchObject({ paid: 1 });

    const state = await outcome(t, c);
    expect(state.transaction.status).toBe("paid");
    expect(state.inventory).toEqual({ reservation: "committed", productInventory: 9 });
  });

  it("a late paid found by the reconciler after the stock sold out is recorded as oversold and settles as paid_applied (A7)", async () => {
    const t = await tenant("late-oversold");
    const c = await checkout(t);
    await db.inventoryReservation.updateMany({ where: { paymentTransactionId: c.transactionId }, data: { status: "released", releasedAt: new Date(), releaseReason: "expired" } });
    await db.paymentTransaction.update({ where: { id: c.transactionId }, data: { status: "expired" } });
    await db.commerceOrder.update({ where: { id: c.orderId }, data: { status: "expired" } });
    // The released unit went to another buyer.
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 0 } });
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });

    expect(await reconcile()).toMatchObject({ paid: 1, inventoryUnavailable: 0 });

    const state = await outcome(t, c);
    expect(state.transaction.status).toBe("paid");
    expect(state.inventory).toEqual({ reservation: "released", productInventory: 0 });
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "settled", lastOutcome: "paid_applied" });
    expect(await db.commerceOrder.findUniqueOrThrow({ where: { id: c.orderId } })).toMatchObject({ status: "expired", paidAmountCents: 0 });
    expect(await db.commerceOrderEvent.count({ where: { vendorId: t.vendor.id, orderId: c.orderId, eventType: "payment.oversold" } })).toBe(1);
    expect(await db.webhookEvent.findFirstOrThrow({ where: { vendorId: t.vendor.id, eventId: `manual:oversold:${c.transactionId}` } }))
      .toMatchObject({ status: "needs_manual_reconciliation", provider: "payuni" });
    // The paid event itself is processed (not failed), so nothing is handed to the retry job.
    expect(await db.webhookEvent.findFirstOrThrow({ where: { vendorId: t.vendor.id, eventId: `${c.tradeNo}:1` } })).toMatchObject({ status: "processed" });
    expect(await db.affiliateCommission.count({ where: { vendorId: t.vendor.id } })).toBe(0);
    expect(monitoring.captureOperationalError.mock.calls.filter(([, context]) => (context as { operation?: string }).operation === "oversold_after_expiry")).toHaveLength(1);
  });

  it("scans only PayUni platform payments inside the age window that are not held", async () => {
    const t = await tenant("window");
    const tooNew = await checkout(t, { ageMs: 5 * MINUTE });
    const tooOld = await checkout(t, { ageMs: 4 * 24 * 60 * MINUTE });
    const byo = await checkout(t, { paymentMode: "byo" });
    const demo = await checkout(t, { providerName: "demo" });
    const held = await checkout(t);
    await db.paymentTransaction.update({
      where: { id: held.transactionId },
      data: { metadata: { productId: t.product.id, paymentManualReconciliation: { reason: "trade_status_unknown", webhookEventId: "synthetic" } } },
    });
    const due = await checkout(t);

    expect(await reconcile()).toMatchObject({ candidates: 1, notFound: 1 });
    expect(provider.calls).toEqual([due.orderNumber]);
    for (const skipped of [tooNew, tooOld, byo, demo, held]) await expect(reconciliationRow(skipped)).resolves.toBeNull();
  });

  it("backs off, retries errors, closes an absent trade at the limit and sends exhausted errors to a human", async () => {
    const t = await tenant("backoff");
    const absent = await checkout(t);
    const broken = await checkout(t);
    provider.answers.set(broken.orderNumber, { kind: "network" });

    expect(await reconcile()).toMatchObject({ notFound: 1, queryErrors: 1 });
    const first = await reconciliationRow(absent);
    expect(first).toMatchObject({ status: "active", attempts: 1, lastOutcome: "not_found" });
    expect(first!.nextQueryAt.getTime() - first!.lastQueriedAt!.getTime()).toBe(paymentReconcileDelayMs(1));
    await expect(reconciliationRow(broken)).resolves.toMatchObject({ status: "active", attempts: 1, lastOutcome: "query_error_network" });

    // Not due yet: nothing is queried.
    expect(await reconcile()).toMatchObject({ candidates: 0 });
    expect(provider.calls).toHaveLength(2);

    // Due again after the back-off: the second query, with a longer wait.
    const later = new Date(Date.now() + paymentReconcileDelayMs(1) + MINUTE);
    expect(await reconcile({ now: later })).toMatchObject({ candidates: 2 });
    const second = await reconciliationRow(absent);
    expect(second).toMatchObject({ attempts: 2 });
    expect(second!.nextQueryAt.getTime() - later.getTime()).toBe(paymentReconcileDelayMs(2));

    // The last allowed query.
    await db.paymentPendingReconciliation.updateMany({
      where: { paymentTransactionId: { in: [absent.transactionId, broken.transactionId] } },
      data: { attempts: PAYMENT_RECONCILE_MAX_ATTEMPTS - 1, nextQueryAt: new Date(Date.now() - MINUTE) },
    });
    expect(await reconcile()).toMatchObject({ closed: 1, manualReview: 1 });
    await expect(reconciliationRow(absent)).resolves.toMatchObject({ status: "closed", attempts: PAYMENT_RECONCILE_MAX_ATTEMPTS, lastOutcome: "not_found" });
    await expect(reconciliationRow(broken)).resolves.toMatchObject({ status: "needs_manual_review", lastOutcome: "query_attempts_exhausted" });
    await expect(db.webhookEvent.findFirstOrThrow({ where: { vendorId: t.vendor.id } })).resolves.toMatchObject({
      eventId: `manual:reconcile:${broken.orderNumber}:query_attempts_exhausted`, status: "needs_manual_reconciliation",
    });
    // No captured money was reported, so the pending payment is not held.
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: broken.transactionId } })).metadata).not.toHaveProperty("paymentManualReconciliation");
    expect(await reconcile({ now: new Date(Date.now() + 24 * 60 * MINUTE) })).toMatchObject({ candidates: 0 });
  });

  it("alerts at error level on a response that fails the signature check and keeps retrying", async () => {
    const t = await tenant("signature");
    const c = await checkout(t);
    provider.answers.set(c.orderNumber, { kind: "bad_signature" });

    expect(await reconcile()).toMatchObject({ queryErrors: 1 });

    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "active", lastOutcome: "query_error_authentication" });
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } })).status).toBe("pending");
    expect(monitoring.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      source: "payment_reconcile", operation: "query", status: "authentication",
    }), expect.objectContaining({ level: "error" }));
  });

  it("caps each run, shares it round-robin across vendors and stops at its deadline", async () => {
    const busy = await tenant("busy");
    const quietB = await tenant("quiet-b");
    const quietC = await tenant("quiet-c");
    const busyCheckouts = [];
    for (let index = 0; index < 4; index += 1) busyCheckouts.push(await checkout(busy, { ageMs: (30 + index) * MINUTE }));
    const b = await checkout(quietB, { ageMs: 20 * MINUTE });
    const c = await checkout(quietC, { ageMs: 16 * MINUTE });

    expect(await reconcile({ limit: 3 })).toMatchObject({ candidates: 3, examined: 3 });
    // Each vendor's earliest payment before any vendor's second.
    expect(new Set(provider.calls)).toEqual(new Set([busyCheckouts[3]!.orderNumber, b.orderNumber, c.orderNumber]));

    // A run whose clock is already past its deadline after the first payment starts no other.
    provider.calls = [];
    // Calls: the run's start, the check before the first payment, the check before the second.
    let tick = 0;
    const clock = () => (tick++ < 2 ? 0 : 60_000);
    expect(await reconcile({ clock, now: new Date() })).toMatchObject({ candidates: 3, examined: 1 });
    expect(provider.calls).toHaveLength(1);
  });

  it("lets only one of two overlapping runs query a payment, on the first claim and on a later one", async () => {
    const t = await tenant("overlap");
    const c = await checkout(t);

    // Both runs must see the payment as due before either claims it: each run's
    // scan waits at a two-party barrier, so the overlap is certain on any
    // scheduler (CI ran the second scan only after the first run had finished).
    const overlapping = () => {
      let arrived = 0;
      let release!: () => void;
      const bothScanned = new Promise<void>((resolve) => { release = resolve; });
      const client = new Proxy(db, {
        get(object, property) {
          const value = Reflect.get(object, property);
          if (property === "$queryRaw") {
            return async (...args: Parameters<typeof db.$queryRaw>) => {
              const rows = await db.$queryRaw(...args);
              arrived += 1;
              if (arrived === 2) release();
              await bothScanned;
              return rows;
            };
          }
          return typeof value === "function" ? value.bind(object) : value;
        },
      });
      return client as typeof db;
    };

    // First claim: both runs try to create the reconciliation row.
    const firstRound = overlapping();
    const [first, second] = await Promise.all([reconcile({ db: firstRound }), reconcile({ db: firstRound })]);
    expect([first.candidates, second.candidates]).toEqual([1, 1]);
    expect(first.notFound + second.notFound).toBe(1);
    expect(first.claimedElsewhere + second.claimedElsewhere).toBe(1);
    expect(provider.calls).toEqual([c.orderNumber]);
    await expect(reconciliationRow(c)).resolves.toMatchObject({ attempts: 1 });

    // A later claim: both runs try the conditional update of the same due row.
    const later = new Date(Date.now() + paymentReconcileDelayMs(1) + MINUTE);
    const secondRound = overlapping();
    const [third, fourth] = await Promise.all([reconcile({ db: secondRound, now: later }), reconcile({ db: secondRound, now: later })]);
    expect([third.candidates, fourth.candidates]).toEqual([1, 1]);
    expect(third.notFound + fourth.notFound).toBe(1);
    expect(third.claimedElsewhere + fourth.claimedElsewhere).toBe(1);
    expect(provider.calls).toEqual([c.orderNumber, c.orderNumber]);
    await expect(reconciliationRow(c)).resolves.toMatchObject({ attempts: 2 });
  });

  it("does nothing when PayUni is not configured on the deployment", async () => {
    const t = await tenant("unconfigured");
    await checkout(t);
    vi.stubEnv("PAYUNI_ENV", "");

    expect(await reconcile()).toMatchObject({ skipped: "provider_unavailable", candidates: 0 });
    expect(provider.calls).toEqual([]);
  });

  it.each(["", "false", "1", "yes"])("stays off unless PAYMENT_RECONCILE_ENABLED is true (%j)", async (value) => {
    const t = await tenant("disabled");
    const c = await checkout(t);
    vi.stubEnv("PAYMENT_RECONCILE_ENABLED", value);

    expect(await reconcile()).toMatchObject({ skipped: "disabled", candidates: 0 });
    expect(provider.calls).toEqual([]);
    await expect(reconciliationRow(c)).resolves.toBeNull();
  });

  it("keeps the row active and unheld when recording the manual review fails, and completes it next run", async () => {
    const t = await tenant("record-failure");
    const c = await checkout(t);
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo, amount: PRICE_CENTS + 100 });
    const failing = dbFailingOn("webhookEvent", "create");

    expect(await reconcile({ db: failing.client })).toMatchObject({ errors: 1, manualReview: 0 });

    expect(failing.calls.failed).toBe(1);
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "active", attempts: 1 });
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } })).metadata).not.toHaveProperty("paymentManualReconciliation");
    expect(await db.webhookEvent.count({ where: { vendorId: t.vendor.id } })).toBe(0);

    // Next due run, database healthy: the whole manual review completes.
    expect(await reconcile({ now: new Date(Date.now() + paymentReconcileDelayMs(1) + MINUTE) })).toMatchObject({ manualReview: 1, errors: 0 });
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "needs_manual_review", attempts: 2, lastOutcome: "amount_mismatch" });
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } })).metadata).toMatchObject({ paymentManualReconciliation: { reason: "reconcile_amount_mismatch" } });
    expect(await db.webhookEvent.count({ where: { vendorId: t.vendor.id, status: "needs_manual_reconciliation" } })).toBe(1);
  });

  it("finishes its own manual review when only the final status write failed", async () => {
    const t = await tenant("finish-failure");
    const c = await checkout(t);
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo, amount: PRICE_CENTS + 100 });
    const failing = dbFailingOn("paymentPendingReconciliation", "updateMany",
      (args) => (args as { data?: { status?: string } }).data?.status === "needs_manual_review");

    expect(await reconcile({ db: failing.client })).toMatchObject({ errors: 1 });
    // Event and hold are already recorded: the payment is in the human queue.
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "active" });
    expect(await db.webhookEvent.count({ where: { vendorId: t.vendor.id, status: "needs_manual_reconciliation" } })).toBe(1);

    expect(await reconcile({ now: new Date(Date.now() + paymentReconcileDelayMs(1) + MINUTE) })).toMatchObject({ manualReview: 1 });
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "needs_manual_review", lastOutcome: "amount_mismatch" });
    // No second query and no second event.
    expect(provider.calls).toEqual([c.orderNumber]);
    expect(await db.webhookEvent.count({ where: { vendorId: t.vendor.id } })).toBe(1);
  });

  it("sends a human an order PayUni reported before and no longer finds, and warns once per run about not-found orders", async () => {
    const t = await tenant("vanished");
    const seen = await checkout(t);
    const never = await checkout(t);
    provider.answers.set(seen.orderNumber, { kind: "status", tradeNo: seen.tradeNo, tradeStatus: "0" });

    expect(await reconcile()).toMatchObject({ pending: 1, notFound: 1 });
    await expect(reconciliationRow(seen)).resolves.toMatchObject({ providerTradeSeen: true, lastOutcome: "provider_pending" });
    expect(monitoring.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      source: "payment_reconcile", operation: "not_found_summary", status: 1,
    }), expect.objectContaining({ level: "warning" }));

    provider.answers.set(seen.orderNumber, { kind: "not_found" });
    await db.paymentPendingReconciliation.updateMany({
      where: { paymentTransactionId: { in: [seen.transactionId, never.transactionId] } },
      data: { attempts: PAYMENT_RECONCILE_MAX_ATTEMPTS - 1, nextQueryAt: new Date(Date.now() - MINUTE) },
    });
    monitoring.captureOperationalError.mockClear();

    expect(await reconcile()).toMatchObject({ closed: 1, notFoundClosed: 1, manualReview: 1 });
    await expect(reconciliationRow(never)).resolves.toMatchObject({ status: "closed", lastOutcome: "not_found" });
    await expect(reconciliationRow(seen)).resolves.toMatchObject({ status: "needs_manual_review", lastOutcome: "not_found_after_trade_seen" });
    await expect(db.webhookEvent.findFirstOrThrow({ where: { vendorId: t.vendor.id } })).resolves.toMatchObject({
      eventId: `manual:reconcile:${seen.orderNumber}:not_found_after_trade_seen`, status: "needs_manual_reconciliation",
    });
    expect(monitoring.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      operation: "not_found_summary", status: 1,
    }), expect.anything());
  });

  it("sends a human a payment whose provider event stays claimed by someone else through the last query", async () => {
    const t = await tenant("stuck-event");
    const c = await checkout(t);
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });
    await db.webhookEvent.create({
      data: { provider: "payuni", eventId: `${c.tradeNo}:1`, eventType: "paid", status: "retrying", payload: {} },
    });

    expect(await reconcile()).toMatchObject({ inProgress: 1 });
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "active", lastOutcome: "event_in_progress" });

    await db.paymentPendingReconciliation.updateMany({
      where: { paymentTransactionId: c.transactionId },
      data: { attempts: PAYMENT_RECONCILE_MAX_ATTEMPTS - 1, nextQueryAt: new Date(Date.now() - MINUTE) },
    });
    expect(await reconcile()).toMatchObject({ manualReview: 1, inProgress: 0 });
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "needs_manual_review", lastOutcome: "event_in_progress_exhausted" });
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } })).status).toBe("pending");
  });

  it("sends a human a row still active after its payment left the scan window, unless PayUni never had the order", async () => {
    const t = await tenant("window-expired");
    const neverFound = await checkout(t);
    const broken = await checkout(t);
    const seenThenLost = await checkout(t);
    provider.answers.set(broken.orderNumber, { kind: "network" });
    expect(await reconcile()).toMatchObject({ notFound: 2, queryErrors: 1 });
    await db.paymentPendingReconciliation.updateMany({ where: { paymentTransactionId: seenThenLost.transactionId }, data: { providerTradeSeen: true } });
    // The job stopped running; three days pass.
    await db.paymentTransaction.updateMany({
      where: { id: { in: [neverFound.transactionId, broken.transactionId, seenThenLost.transactionId] } },
      data: { createdAt: new Date(Date.now() - 4 * 24 * 60 * MINUTE) },
    });

    expect(await reconcile()).toMatchObject({ windowExpired: 2, manualReview: 2, closed: 1, notFoundClosed: 1, candidates: 0 });

    // #664 m-7: never seen at PayUni and last answered "not found": no money, closed without a human.
    await expect(reconciliationRow(neverFound)).resolves.toMatchObject({ status: "closed", lastOutcome: "not_found" });
    for (const c of [broken, seenThenLost]) {
      await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "needs_manual_review", lastOutcome: "window_expired" });
    }
    expect((await db.webhookEvent.findMany({ where: { vendorId: t.vendor.id }, orderBy: { eventId: "asc" } })).map((event) => [event.eventId, event.status])).toEqual(
      [broken, seenThenLost].map((c) => [`manual:reconcile:${c.orderNumber}:window_expired`, "needs_manual_reconciliation"])
        .sort(([left], [right]) => left!.localeCompare(right!)),
    );
    expect(provider.calls).toHaveLength(3);
    expect(await reconcile()).toMatchObject({ windowExpired: 0, closed: 0 });
  });

  it.each([
    { reason: "refunded_at_provider", answer: (c: Checkout): ProviderAnswer => ({ kind: "paid", tradeNo: c.tradeNo, extra: { RefundStatus: "2", RefundAmt: "5" } }) },
    { reason: "multiple_trades", answer: (c: Checkout): ProviderAnswer => ({ kind: "rows", rows: [{ tradeNo: `${c.tradeNo}-A`, tradeStatus: "2" }, { tradeNo: c.tradeNo, tradeStatus: "1" }] }) },
  ])("keeps a $reason reconciliation event open after a later paid Notify", async ({ reason, answer }) => {
    const t = await tenant(`kept-${reason}`);
    const c = await checkout(t);
    provider.answers.set(c.orderNumber, answer(c));
    expect(await reconcile()).toMatchObject({ manualReview: 1 });
    const manualEventId = `manual:reconcile:${c.orderNumber}:${reason}`;
    await expect(db.webhookEvent.findFirstOrThrow({ where: { eventId: manualEventId } })).resolves.toMatchObject({ status: "needs_manual_reconciliation" });

    expect((await paidNotify(c.orderNumber, c.tradeNo)).status).toBe(200);

    // #664 M-2: a paid event does not explain a refund or a second trade; a human still has to look.
    await expect(db.webhookEvent.findFirstOrThrow({ where: { eventId: manualEventId } })).resolves.toMatchObject({
      status: "needs_manual_reconciliation", processedAt: null,
    });
  });

  it("holds two trades on one order number only when one of them collected", async () => {
    const t = await tenant("multiple");
    const uncollected = await checkout(t);
    const collected = await checkout(t);
    provider.answers.set(uncollected.orderNumber, { kind: "rows", rows: [{ tradeNo: `${uncollected.tradeNo}-A`, tradeStatus: "2" }, { tradeNo: `${uncollected.tradeNo}-B`, tradeStatus: "3" }] });
    provider.answers.set(collected.orderNumber, { kind: "rows", rows: [{ tradeNo: `${collected.tradeNo}-A`, tradeStatus: "2" }, { tradeNo: `${collected.tradeNo}-B`, tradeStatus: "1" }] });

    expect(await reconcile()).toMatchObject({ manualReview: 2 });

    for (const c of [uncollected, collected]) await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "needs_manual_review", lastOutcome: "multiple_trades" });
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: uncollected.transactionId } })).metadata).not.toHaveProperty("paymentManualReconciliation");
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: collected.transactionId } })).metadata).toMatchObject({ paymentManualReconciliation: { reason: "reconcile_multiple_trades" } });
  });

  it("closes its manual reconciliation event when the payment is later settled by a verified paid callback", async () => {
    const t = await tenant("resolved");
    const c = await checkout(t);
    provider.answers.set(c.orderNumber, { kind: "network" });
    await reconcile();
    await db.paymentPendingReconciliation.updateMany({
      where: { paymentTransactionId: c.transactionId },
      data: { attempts: PAYMENT_RECONCILE_MAX_ATTEMPTS - 1, nextQueryAt: new Date(Date.now() - MINUTE) },
    });
    expect(await reconcile()).toMatchObject({ manualReview: 1 });
    const manualEventId = `manual:reconcile:${c.orderNumber}:query_attempts_exhausted`;
    await expect(db.webhookEvent.findFirstOrThrow({ where: { eventId: manualEventId } })).resolves.toMatchObject({ status: "needs_manual_reconciliation" });

    expect((await paidNotify(c.orderNumber, c.tradeNo)).status).toBe(200);

    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } })).status).toBe("paid");
    await expect(db.webhookEvent.findFirstOrThrow({ where: { eventId: manualEventId } })).resolves.toMatchObject({
      status: "manual_reconciliation_resolved", processedAt: expect.any(Date),
    });
  });
});

describe("a paid event whose retries ran out during an outage (money audit 2026-12-16 F-5)", () => {
  /**
   * The audit's reproduction: the paid Notify meets a transient outage, PayUni
   * redelivers it four more times (each one reclaims and fails), the next
   * redelivery gets 503 and the webhook-retry job marks the event exhausted.
   */
  async function exhaustPaidNotify(c: Checkout) {
    outage.active = true;
    for (let delivery = 0; delivery < 5; delivery += 1) {
      expect((await paidNotify(c.orderNumber, c.tradeNo)).status).toBe(500);
    }
    expect((await paidNotify(c.orderNumber, c.tradeNo)).status).toBe(503);
    const failed = await db.webhookEvent.findUniqueOrThrow({ where: { provider_eventId: { provider: "payuni", eventId: `${c.tradeNo}:1` } } });
    expect(failed).toMatchObject({ status: "failed", retryCount: 5, maxRetries: 5, vendorId: null });
    await expect(retryWebhookEvent(failed.id)).resolves.toMatchObject({ status: "exhausted" });
    outage.active = false;
    // The outage is over, but PayUni's next redelivery is still refused: nothing has booked the payment.
    expect((await paidNotify(c.orderNumber, c.tradeNo)).status).toBe(503);
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } })).status).toBe("pending");
    return db.webhookEvent.findUniqueOrThrow({ where: { id: failed.id } });
  }

  function paidOrderEvents(t: Tenant, c: Checkout) {
    return db.commerceOrderEvent.count({ where: { vendorId: t.vendor.id, orderId: c.orderId, eventType: "payment.paid" } });
  }

  it("is recovered by the reconciler once PayUni confirms the amount: booked once, same outcome as an on-time callback", async () => {
    const onTime = await tenant("on-time");
    const onTimeCheckout = await checkout(onTime);
    expect((await paidNotify(onTimeCheckout.orderNumber, onTimeCheckout.tradeNo)).status).toBe(200);

    const t = await tenant("exhausted");
    const c = await checkout(t);
    const exhausted = await exhaustPaidNotify(c);
    expect(exhausted).toMatchObject({ status: "exhausted", retryCount: 5 });
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });

    expect(await reconcile()).toMatchObject({ paid: 1, manualReview: 0, handedToRetry: 0, errors: 0 });

    // Fulfilment, receipt, commission, stock and automation exactly as if the Notify had been on time.
    const state = await outcome(t, c);
    expect(state).toEqual(await outcome(onTime, onTimeCheckout));
    expect(state.transaction).toMatchObject({ status: "paid", grossAmountCents: PRICE_CENTS });
    expect(state.order).toMatchObject({ status: "paid", paidAmountCents: PRICE_CENTS });
    expect(await paidOrderEvents(t, c)).toBe(1);
    expect(state.commissions).toHaveLength(1);
    expect(state.ledger).toHaveLength(1);
    expect(state.automation).toEqual([expect.objectContaining({ status: "completed" })]);
    expect(state.emails.length).toBeGreaterThan(0);
    // One recovery attempt counted on the event, still past the provider's limit.
    await expect(db.webhookEvent.findUniqueOrThrow({ where: { id: exhausted.id } })).resolves.toMatchObject({
      status: "processed", retryCount: 6, maxRetries: 5, vendorId: t.vendor.id,
    });
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "settled", lastOutcome: "paid_applied" });
    expect(await db.auditLog.count({ where: { vendorId: t.vendor.id, action: "payment_webhook_exhausted_recovered", actorLabel: "job:payment-reconcile", targetId: exhausted.id } })).toBe(1);

    // PayUni's next redelivery is a duplicate; a later run neither scans nor books it again.
    const late = await paidNotify(c.orderNumber, c.tradeNo);
    expect(late.status).toBe(200);
    await expect(late.json()).resolves.toMatchObject({ duplicate: true });
    expect(await reconcile({ now: new Date(Date.now() + 24 * 60 * MINUTE) })).toMatchObject({ candidates: 0 });
    expect(await outcome(t, c)).toEqual(state);
  });

  it("takes the existing late-payment path for an order that expired and sold out meanwhile", async () => {
    const t = await tenant("exhausted-oversold");
    const c = await checkout(t);
    await exhaustPaidNotify(c);
    // The reservation expired while the event was stuck and the unit went to another buyer.
    await db.inventoryReservation.updateMany({ where: { paymentTransactionId: c.transactionId }, data: { status: "released", releasedAt: new Date(), releaseReason: "expired" } });
    await db.paymentTransaction.update({ where: { id: c.transactionId }, data: { status: "expired" } });
    await db.commerceOrder.update({ where: { id: c.orderId }, data: { status: "expired" } });
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 0 } });
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });

    expect(await reconcile()).toMatchObject({ paid: 1, errors: 0 });

    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } })).status).toBe("paid");
    expect(await db.commerceOrder.findUniqueOrThrow({ where: { id: c.orderId } })).toMatchObject({ status: "expired", paidAmountCents: 0 });
    expect(await db.webhookEvent.findFirstOrThrow({ where: { vendorId: t.vendor.id, eventId: `manual:oversold:${c.transactionId}` } }))
      .toMatchObject({ status: "needs_manual_reconciliation" });
    expect(await paidOrderEvents(t, c)).toBe(0);
    expect(await db.affiliateCommission.count({ where: { vendorId: t.vendor.id } })).toBe(0);
    expect((await db.product.findUniqueOrThrow({ where: { id: t.product.id } })).inventory).toBe(0);
  });

  it("never books a provider amount that differs from the server record", async () => {
    const t = await tenant("exhausted-mismatch");
    const c = await checkout(t);
    const exhausted = await exhaustPaidNotify(c);
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo, amount: PRICE_CENTS + 100 });

    expect(await reconcile()).toMatchObject({ manualReview: 1, paid: 0 });

    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } })).status).toBe("pending");
    await expect(db.webhookEvent.findUniqueOrThrow({ where: { id: exhausted.id } })).resolves.toMatchObject({ status: "exhausted", retryCount: 5 });
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "needs_manual_review", lastOutcome: "amount_mismatch" });
    expect(await paidOrderEvents(t, c)).toBe(0);
    expect(await db.affiliateCommission.count({ where: { vendorId: t.vendor.id } })).toBe(0);
  });

  it("does not reprocess an exhausted event whose payment is already paid", async () => {
    const t = await tenant("exhausted-already-paid");
    const c = await checkout(t);
    const exhausted = await exhaustPaidNotify(c);
    // Synthetic: the payment was settled by other means meanwhile.
    await db.paymentTransaction.update({ where: { id: c.transactionId }, data: { status: "paid" } });
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });

    expect(await reconcile()).toMatchObject({ candidates: 0 });
    await expect(recoverExhaustedPaidWebhookEvent({ webhookEventId: exhausted.id, actorId: "platform-admin-synthetic" }))
      .resolves.toEqual({ status: "already_settled" });

    await expect(db.webhookEvent.findUniqueOrThrow({ where: { id: exhausted.id } })).resolves.toMatchObject({ status: "exhausted", retryCount: 5 });
    expect(await paidOrderEvents(t, c)).toBe(0);
    expect(await db.affiliateCommission.count({ where: { vendorId: t.vendor.id } })).toBe(0);
    expect(await db.auditLog.count({ where: { targetId: exhausted.id, action: { startsWith: "payment_webhook_exhausted_" } } })).toBe(0);
  });

  // A21-02 F-4: PayUni collected the order twice; the other trade is booked first.
  it.each([
    ["the query's own trade is new", false],
    ["the query's trade has an exhausted event", true],
  ])("records a second trade for finance when a callback books another one during the query (%s)", async (_label, exhaustedFirst) => {
    const t = await tenant("second-trade");
    const c = await checkout(t);
    if (exhaustedFirst) await exhaustPaidNotify(c);
    const booked = `OTHER${randomUUID().slice(0, 8)}`;
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });
    provider.during = async () => { expect((await paidNotify(c.orderNumber, booked)).status).toBe(200); };

    await reconcile();

    expect(await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } })).toMatchObject({ status: "paid", providerTradeNo: booked });
    expect(await db.webhookEvent.findFirstOrThrow({ where: { vendorId: t.vendor.id, eventId: { startsWith: "manual:duplicate-capture:" } } }))
      .toMatchObject({ status: "needs_manual_reconciliation" });
    expect(await paidOrderEvents(t, c)).toBe(1);
    expect(await db.affiliateCommission.count({ where: { vendorId: t.vendor.id } })).toBe(1);
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "settled" });
  });

  it("lets an administrator reprocess the exhausted event of a second trade: recorded, never booked", async () => {
    const t = await tenant("second-trade-admin");
    const c = await checkout(t);
    const exhausted = await exhaustPaidNotify(c);
    const booked = `OTHER${randomUUID().slice(0, 8)}`;
    expect((await paidNotify(c.orderNumber, booked)).status).toBe(200);

    await expect(recoverExhaustedPaidWebhookEvent({ webhookEventId: exhausted.id, actorId: "platform-admin-synthetic" }))
      .resolves.toMatchObject({ status: "recovered" });

    expect(await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } })).toMatchObject({ status: "paid", providerTradeNo: booked });
    expect(await db.webhookEvent.count({ where: { vendorId: t.vendor.id, eventId: { startsWith: "manual:duplicate-capture:" } } })).toBe(1);
    expect(await paidOrderEvents(t, c)).toBe(1);
  });

  it("never lets another tenant's payment or event steer a recovery", async () => {
    const a = await tenant("exhausted-A");
    const b = await tenant("exhausted-B");
    const paidA = await checkout(a);
    const pendingB = await checkout(b);
    const eventA = await exhaustPaidNotify(paidA);
    // PayUni answers B's order with A's trade (the same provider event id as A's stuck event).
    provider.answers.set(paidA.orderNumber, { kind: "not_found" });
    provider.answers.set(pendingB.orderNumber, { kind: "paid", tradeNo: paidA.tradeNo });

    expect(await reconcile()).toMatchObject({ paid: 0, manualReview: 1 });

    await expect(reconciliationRow(pendingB)).resolves.toMatchObject({ vendorId: b.vendor.id, status: "needs_manual_review", lastOutcome: "event_needs_attention" });
    for (const [t, c] of [[a, paidA], [b, pendingB]] as const) {
      expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } })).status).toBe("pending");
      expect(await paidOrderEvents(t, c)).toBe(0);
      expect(await db.affiliateCommission.count({ where: { vendorId: t.vendor.id } })).toBe(0);
    }
    await expect(db.webhookEvent.findUniqueOrThrow({ where: { id: eventA.id } })).resolves.toMatchObject({ status: "exhausted", retryCount: 5, vendorId: null });

    // An event already bound to B never books A's payment through the administrator either.
    await db.webhookEvent.update({ where: { id: eventA.id }, data: { vendorId: b.vendor.id } });
    await expect(recoverExhaustedPaidWebhookEvent({ webhookEventId: eventA.id, actorId: "platform-admin-synthetic" }))
      .resolves.toEqual({ status: "blocked", reason: "vendor_mismatch" });
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: paidA.transactionId } })).status).toBe("pending");
    await expect(db.webhookEvent.findUniqueOrThrow({ where: { id: eventA.id } })).resolves.toMatchObject({ status: "exhausted", retryCount: 5 });
  });

  it("is re-booked by a platform finance administrator with an audit trail, and only once", async () => {
    const t = await tenant("exhausted-admin");
    const c = await checkout(t);
    const exhausted = await exhaustPaidNotify(c);

    await expect(recoverExhaustedPaidWebhookEvent({ webhookEventId: exhausted.id, actorId: "platform-admin-synthetic" }))
      .resolves.toEqual({ status: "recovered", paymentTransactionId: c.transactionId });

    const state = await outcome(t, c);
    expect(state.transaction.status).toBe("paid");
    expect(state.order).toMatchObject({ status: "paid", paidAmountCents: PRICE_CENTS });
    expect(await paidOrderEvents(t, c)).toBe(1);
    expect(state.commissions).toHaveLength(1);
    const audits = await db.auditLog.findMany({ where: { targetType: "WebhookEvent", targetId: exhausted.id, action: { startsWith: "payment_webhook_exhausted_" } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    expect(audits.map((row) => [row.action, row.actorId, row.vendorId])).toEqual([
      ["payment_webhook_exhausted_recovery_requested", "platform-admin-synthetic", t.vendor.id],
      ["payment_webhook_exhausted_recovered", "platform-admin-synthetic", t.vendor.id],
    ]);

    // A second click, a PayUni redelivery and a reconciler run change nothing.
    await expect(recoverExhaustedPaidWebhookEvent({ webhookEventId: exhausted.id, actorId: "platform-admin-synthetic" }))
      .resolves.toEqual({ status: "already_processed" });
    expect((await paidNotify(c.orderNumber, c.tradeNo)).status).toBe(200);
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });
    expect(await reconcile()).toMatchObject({ candidates: 0 });
    expect(await outcome(t, c)).toEqual(state);
    expect(await db.auditLog.count({ where: { targetId: exhausted.id, action: { startsWith: "payment_webhook_exhausted_" } } })).toBe(2);
  });

  it("re-books a course checkout with its frozen promoter rate when an administrator recovers it (PAY-10)", async () => {
    const t = await tenant("exhausted-frozen-rate");
    const c = await courseCheckout(t);
    const exhausted = await exhaustPaidNotify(c);
    await db.affiliate.update({ where: { id: t.affiliate.id }, data: { commissionRateBps: 3_000 } });

    await expect(recoverExhaustedPaidWebhookEvent({ webhookEventId: exhausted.id, actorId: "platform-admin-synthetic" }))
      .resolves.toMatchObject({ status: "recovered" });

    expect((await outcome(t, c)).commissions).toEqual([expect.objectContaining({ commissionRateBps: 1_000, commissionAmountCents: 200 })]);
  });

  it("books the payment once when the reconciler, an administrator and a PayUni redelivery race", async () => {
    const t = await tenant("exhausted-race");
    for (let round = 0; round < 3; round += 1) {
      const c = await checkout(t);
      const exhausted = await exhaustPaidNotify(c);
      provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });

      const [summary, admin, redelivery] = await Promise.all([
        reconcile(),
        recoverExhaustedPaidWebhookEvent({ webhookEventId: exhausted.id, actorId: "platform-admin-synthetic" }),
        paidNotify(c.orderNumber, c.tradeNo),
      ]);

      expect(summary.errors).toBe(0);
      expect([200, 503]).toContain(redelivery.status);
      expect(["recovered", "claimed_elsewhere", "already_processed", "already_settled"]).toContain(admin.status);
      expect(summary.paid + (admin.status === "recovered" ? 1 : 0)).toBe(1);
      expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } })).status).toBe("paid");
      expect(await paidOrderEvents(t, c)).toBe(1);
      await expect(db.webhookEvent.findUniqueOrThrow({ where: { id: exhausted.id } })).resolves.toMatchObject({ status: "processed", retryCount: 6 });
    }
    expect(await db.affiliateCommission.count({ where: { vendorId: t.vendor.id } })).toBe(3);
    expect(await db.affiliateCommissionLedgerEntry.count({ where: { vendorId: t.vendor.id } })).toBe(3);
    expect((await db.product.findUniqueOrThrow({ where: { id: t.product.id } })).inventory).toBe(7);
    expect(await db.automationExecutionLog.count({ where: { vendorId: t.vendor.id, status: "completed" } })).toBe(3);
  });

  // CI flake 2026-12-19: the administrator read the event while the
  // reconciler's recovery claim held it (`retrying`, retryCount 6, past the
  // limit of 5) and got `blocked: not_exhausted`. Another path is booking it,
  // so the honest answer is `claimed_elsewhere`; in that window the
  // administrator neither writes, claims nor books anything.
  it("tells an administrator the event is claimed elsewhere while the reconciler's recovery holds it", async () => {
    const t = await tenant("exhausted-admin-during-reconcile");
    const c = await checkout(t);
    const exhausted = await exhaustPaidNotify(c);
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });

    let admin: Awaited<ReturnType<typeof recoverExhaustedPaidWebhookEvent>> | undefined;
    let held: { status: string; retryCount: number } | undefined;
    outage.beforePipeline = async () => {
      const event = await db.webhookEvent.findUniqueOrThrow({ where: { id: exhausted.id } });
      held = { status: event.status, retryCount: event.retryCount };
      admin = await recoverExhaustedPaidWebhookEvent({ webhookEventId: exhausted.id, actorId: "platform-admin-synthetic" });
      // A PayUni redelivery in the same window is refused and changes nothing.
      expect((await paidNotify(c.orderNumber, c.tradeNo)).status).toBe(503);
    };

    expect(await reconcile()).toMatchObject({ paid: 1, errors: 0 });

    expect(held).toEqual({ status: "retrying", retryCount: 6 });
    expect(admin).toEqual({ status: "claimed_elsewhere" });
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } })).status).toBe("paid");
    expect(await paidOrderEvents(t, c)).toBe(1);
    expect(await db.affiliateCommission.count({ where: { vendorId: t.vendor.id } })).toBe(1);
    await expect(db.webhookEvent.findUniqueOrThrow({ where: { id: exhausted.id } })).resolves.toMatchObject({ status: "processed", retryCount: 6 });
    // Only the reconciler's booking is on record; the administrator wrote no audit row.
    const audits = await db.auditLog.findMany({ where: { targetType: "WebhookEvent", targetId: exhausted.id, action: { startsWith: "payment_webhook_exhausted_" } } });
    expect(audits.map((row) => [row.action, row.actorLabel])).toEqual([["payment_webhook_exhausted_recovered", "job:payment-reconcile"]]);
  });

  it("still blocks an administrator on a failed paid event that has automatic retries left", async () => {
    const t = await tenant("failed-retries-left");
    const c = await checkout(t);
    outage.active = true;
    expect((await paidNotify(c.orderNumber, c.tradeNo)).status).toBe(500);
    outage.active = false;
    const failed = await db.webhookEvent.findUniqueOrThrow({ where: { provider_eventId: { provider: "payuni", eventId: `${c.tradeNo}:1` } } });
    expect(failed.status).toBe("failed");
    expect(failed.retryCount).toBeLessThan(failed.maxRetries);

    await expect(recoverExhaustedPaidWebhookEvent({ webhookEventId: failed.id, actorId: "platform-admin-synthetic" }))
      .resolves.toEqual({ status: "blocked", reason: "not_exhausted" });

    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } })).status).toBe("pending");
    await expect(db.webhookEvent.findUniqueOrThrow({ where: { id: failed.id } })).resolves.toMatchObject({ status: "failed", retryCount: failed.retryCount });
    expect(await db.auditLog.count({ where: { targetId: failed.id, action: { startsWith: "payment_webhook_exhausted_" } } })).toBe(0);
  });

  it("hands a recovery that fails again back as exhausted and retries it at the next due query", async () => {
    const t = await tenant("exhausted-again");
    const c = await checkout(t);
    const exhausted = await exhaustPaidNotify(c);
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });

    outage.active = true;
    expect(await reconcile()).toMatchObject({ handedToRetry: 1, paid: 0, errors: 0 });
    outage.active = false;
    await expect(db.webhookEvent.findUniqueOrThrow({ where: { id: exhausted.id } })).resolves.toMatchObject({ status: "exhausted", retryCount: 6 });
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "active", lastOutcome: "paid_exhausted_recovery_failed" });
    expect(await db.auditLog.count({ where: { targetId: exhausted.id, action: "payment_webhook_exhausted_recovery_failed" } })).toBe(1);
    // Neither PayUni nor the webhook-retry job may take the event back.
    expect((await paidNotify(c.orderNumber, c.tradeNo)).status).toBe(503);
    await expect(retryWebhookEvent(exhausted.id)).resolves.toMatchObject({ status: "claimed_elsewhere" });

    expect(await reconcile({ now: new Date(Date.now() + paymentReconcileDelayMs(1) + MINUTE) })).toMatchObject({ paid: 1 });
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } })).status).toBe("paid");
    expect(await paidOrderEvents(t, c)).toBe(1);
    await expect(db.webhookEvent.findUniqueOrThrow({ where: { id: exhausted.id } })).resolves.toMatchObject({ status: "processed", retryCount: 7 });
  });

  it("keeps asking after a pipeline failure so an event that exhausts later is still recovered", async () => {
    const t = await tenant("handed-then-exhausted");
    const c = await checkout(t);
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });
    outage.active = true;
    expect(await reconcile()).toMatchObject({ handedToRetry: 1 });
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "active", lastOutcome: "paid_handed_to_retry" });
    // PayUni redeliveries and the retry job use up the rest of the budget during the outage.
    const event = await db.webhookEvent.findUniqueOrThrow({ where: { provider_eventId: { provider: "payuni", eventId: `${c.tradeNo}:1` } } });
    for (let delivery = event.retryCount; delivery < event.maxRetries; delivery += 1) {
      expect((await paidNotify(c.orderNumber, c.tradeNo)).status).toBe(500);
    }
    await expect(retryWebhookEvent(event.id)).resolves.toMatchObject({ status: "exhausted" });
    outage.active = false;

    expect(await reconcile({ now: new Date(Date.now() + paymentReconcileDelayMs(1) + MINUTE) })).toMatchObject({ paid: 1 });
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } })).status).toBe("paid");
    expect(await paidOrderEvents(t, c)).toBe(1);
  });

  // F-5 review m-1: the booking committed through this recovery's own claim and
  // only a step after the commit failed. That is this recovery's booking, not
  // "someone else booked it first".
  it("reports an administrator's own booking as recovered when a step after the commit fails", async () => {
    const t = await tenant("exhausted-admin-post-commit");
    const c = await checkout(t);
    const exhausted = await exhaustPaidNotify(c);

    outage.afterCommit = true;
    const result = await recoverExhaustedPaidWebhookEvent({ webhookEventId: exhausted.id, actorId: "platform-admin-synthetic" });
    outage.afterCommit = false;

    expect(result).toEqual({ status: "recovered", paymentTransactionId: c.transactionId, postCommitErrorCode: expect.any(String) });
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } })).status).toBe("paid");
    expect(await paidOrderEvents(t, c)).toBe(1);
    await expect(db.webhookEvent.findUniqueOrThrow({ where: { id: exhausted.id } })).resolves.toMatchObject({ status: "processed", retryCount: 6 });
    const audits = await db.auditLog.findMany({ where: { targetType: "WebhookEvent", targetId: exhausted.id, action: { startsWith: "payment_webhook_exhausted_" } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    expect(audits.map((row) => [row.action, row.actorId, row.vendorId])).toEqual([
      ["payment_webhook_exhausted_recovery_requested", "platform-admin-synthetic", t.vendor.id],
      ["payment_webhook_exhausted_recovered", "platform-admin-synthetic", t.vendor.id],
      ["payment_webhook_exhausted_recovery_post_commit_failed", "platform-admin-synthetic", t.vendor.id],
    ]);
    expect(monitoring.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      operation: "exhausted_recovery_post_commit", webhookEventId: exhausted.id,
    }), expect.objectContaining({ level: "error" }));
  });

  it("reports the reconciler's own booking as paid_applied when a step after the commit fails", async () => {
    const t = await tenant("exhausted-job-post-commit");
    const c = await checkout(t);
    const exhausted = await exhaustPaidNotify(c);
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });

    outage.afterCommit = true;
    expect(await reconcile()).toMatchObject({ paid: 1, alreadySettled: 0, handedToRetry: 0, errors: 0 });
    outage.afterCommit = false;

    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } })).status).toBe("paid");
    expect(await paidOrderEvents(t, c)).toBe(1);
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "settled", lastOutcome: "paid_applied" });
    const audits = await db.auditLog.findMany({ where: { targetType: "WebhookEvent", targetId: exhausted.id, action: { startsWith: "payment_webhook_exhausted_" } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    expect(audits.map((row) => [row.action, row.actorLabel, row.vendorId])).toEqual([
      ["payment_webhook_exhausted_recovered", "job:payment-reconcile", t.vendor.id],
      ["payment_webhook_exhausted_recovery_post_commit_failed", "job:payment-reconcile", t.vendor.id],
    ]);
    expect(monitoring.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      operation: "exhausted_recovery_post_commit", webhookEventId: exhausted.id,
    }), expect.objectContaining({ level: "error" }));
  });
});

// F-5 review m-2: only a paid decision whose booking failed keeps its row
// active; every other decision behaves as before the F-5 change.
describe("reconciler rows after a pipeline failure (F-5 review m-2)", () => {
  it("settles a failed decision handed to the webhook-retry job, as before F-5", async () => {
    const t = await tenant("failed-handed");
    const c = await checkout(t);
    provider.answers.set(c.orderNumber, { kind: "status", tradeNo: c.tradeNo, tradeStatus: "2" });

    outage.active = true;
    expect(await reconcile()).toMatchObject({ handedToRetry: 1, failed: 0 });
    outage.active = false;

    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "settled", lastOutcome: "failed_handed_to_retry" });
    await expect(db.webhookEvent.findUniqueOrThrow({ where: { provider_eventId: { provider: "payuni", eventId: `${c.tradeNo}:2` } } }))
      .resolves.toMatchObject({ status: "failed" });
    // A later run neither asks PayUni again nor reclaims the event.
    provider.calls = [];
    expect(await reconcile({ now: new Date(Date.now() + paymentReconcileDelayMs(1) + MINUTE) })).toMatchObject({ candidates: 0 });
    expect(provider.calls).toEqual([]);
  });

  it("remembers that PayUni reported a paid trade it failed to book, so losing it later goes to a human", async () => {
    const t = await tenant("paid-handed-vanished");
    const c = await checkout(t);
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });

    outage.active = true;
    expect(await reconcile()).toMatchObject({ handedToRetry: 1 });
    outage.active = false;
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "active", lastOutcome: "paid_handed_to_retry", providerTradeSeen: true });

    // PayUni's query no longer finds the trade at the last allowed query.
    provider.answers.set(c.orderNumber, { kind: "not_found" });
    await db.paymentPendingReconciliation.updateMany({
      where: { paymentTransactionId: c.transactionId },
      data: { attempts: PAYMENT_RECONCILE_MAX_ATTEMPTS - 1, nextQueryAt: new Date(Date.now() - MINUTE) },
    });
    expect(await reconcile()).toMatchObject({ manualReview: 1, closed: 0 });
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "needs_manual_review", lastOutcome: "not_found_after_trade_seen" });
  });
});

describe("a collection PayUni reported without a trade number (A21-14 review MINOR-1)", () => {
  const OPEN = "needs_manual_reconciliation";
  const CLOSED = "manual_reconciliation_resolved";
  const items = (c: Checkout) => db.webhookEvent.findMany({ where: { provider: "payuni", eventId: { contains: c.orderNumber, startsWith: "manual:" } }, orderBy: { createdAt: "asc" } });
  const payment = (c: Checkout) => db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } });
  const reservation = (c: Checkout) => db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: c.transactionId } });
  const findingOf = (event: { payload: Prisma.JsonValue }) => (event.payload as { reconciliation: { providerQuery?: Record<string, unknown> } }).reconciliation.providerQuery;

  async function unnumbered(t: Tenant, options: Parameters<typeof checkout>[1] = {}) {
    const c = await checkout(t, options);
    expect((await paidNotify(c.orderNumber, "")).status).toBe(200);
    const [item] = await items(c);
    expect(item).toMatchObject({ eventId: `manual:${c.orderNumber}:1:1`, status: OPEN, vendorId: t.vendor.id });
    expect((await payment(c)).metadata).toMatchObject({ paymentManualReconciliation: { reason: "trade_number_missing", webhookEventId: item!.id } });
    monitoring.captureOperationalError.mockClear();
    return { ...c, itemId: item!.id };
  }
  async function expectStillWaiting(c: Checkout) {
    expect(await payment(c)).toMatchObject({ status: "pending", providerTradeNo: null, metadata: { paymentManualReconciliation: { reason: "trade_number_missing" } } });
    expect(await reservation(c)).toMatchObject({ status: "reserved" });
    expect(await items(c)).toMatchObject([{ eventId: `manual:${c.orderNumber}:1:1`, status: OPEN }]);
  }

  it("books the only trade PayUni has with the server amount, and closes the work item with its number", async () => {
    const [t, other] = [await tenant("缺編號"), await tenant("缺編號乙")];
    const c = await unnumbered(t);
    const untouched = await unnumbered(other);
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });

    await expect(reconcile()).resolves.toMatchObject({ examined: 2, paid: 1, notFound: 1, manualReview: 0, errors: 0 });

    expect(await payment(c)).toMatchObject({ status: "paid", providerTradeNo: c.tradeNo, grossAmountCents: PRICE_CENTS });
    expect((await payment(c)).metadata).not.toHaveProperty("paymentManualReconciliation");
    expect((await db.commerceOrder.findUniqueOrThrow({ where: { id: c.orderId } })).status).toBe("paid");
    expect((await reservation(c)).status).toBe("committed");
    const [item] = await items(c);
    expect(item).toMatchObject({ status: CLOSED, processedAt: expect.any(Date), errorMessage: expect.stringContaining(c.tradeNo) });
    expect(await db.auditLog.findMany({ where: { vendorId: t.vendor.id, targetId: c.itemId, action: "payment_webhook_manual_reconciliation_auto_closed" } })).toMatchObject([{
      actorId: null, actorLabel: "job:payment-reconcile", targetType: "WebhookEvent",
      after: { providerTradeNo: c.tradeNo, paymentTransactionId: c.transactionId, reason: "only_trade_at_provider" },
    }]);
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "settled", lastOutcome: "paid_applied" });
    expect(monitoring.captureOperationalError.mock.calls.filter((call) => call[2]?.level === "error")).toEqual([]);
    await expectStillWaiting(untouched);

    // A late complete Notify is the same trade: nothing changes.
    expect((await paidNotify(c.orderNumber, c.tradeNo)).status).toBe(200);
    expect(await items(c)).toHaveLength(1);
  });

  it.each([
    ["two trades", "multiple_trades", (c: Checkout): ProviderAnswer => ({ kind: "rows", rows: [{ tradeNo: c.tradeNo, tradeStatus: "1" }, { tradeNo: `${c.tradeNo}-B`, tradeStatus: "2" }] })],
    ["another amount", "amount_mismatch", (c: Checkout): ProviderAnswer => ({ kind: "paid", tradeNo: c.tradeNo, amount: 1_000 })],
    ["a refund", "refunded_at_provider", (c: Checkout): ProviderAnswer => ({ kind: "paid", tradeNo: c.tradeNo, extra: { RefundStatus: "2", RefundAmt: "20" } })],
    ["a failure", "trade_state_conflict", (c: Checkout): ProviderAnswer => ({ kind: "status", tradeNo: c.tradeNo, tradeStatus: "2" })],
    ["an expired trade", "trade_state_conflict", (c: Checkout): ProviderAnswer => ({ kind: "status", tradeNo: c.tradeNo, tradeStatus: "4" })],
  ])("keeps the one work item, the hold and the stock when PayUni answers with %s", async (_label, reason, answer) => {
    const c = await unnumbered(await tenant(`缺編號 ${reason}`));
    provider.answers.set(c.orderNumber, answer(c));

    await expect(reconcile()).resolves.toMatchObject({ examined: 1, paid: 0, failed: 0, manualReview: 1, errors: 0 });

    await expectStillWaiting(c);
    expect(findingOf((await items(c))[0]!)).toMatchObject({ reason, queriedAt: expect.any(String) });
    if (reason === "multiple_trades") {
      expect(findingOf((await items(c))[0]!)).toMatchObject({ reportedTrades: { count: 2, trades: [{ providerTradeNo: c.tradeNo, tradeStatus: "1" }, { providerTradeNo: `${c.tradeNo}-B`, tradeStatus: "2" }] } });
    } else {
      expect(findingOf((await items(c))[0]!)).toMatchObject({ providerTradeNo: c.tradeNo });
    }
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "needs_manual_review", lastOutcome: reason });
    expect(monitoring.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ operation: "manual_review", status: reason, webhookEventId: c.itemId }), expect.anything());
  });

  it.each([
    ["no trade", "not_found_after_trade_seen", { kind: "not_found" }],
    ["a trade it is still processing", "provider_pending_exhausted", { kind: "status", tradeNo: "RECON-PENDING", tradeStatus: "8" }],
    ["no answer", "query_attempts_exhausted", { kind: "network" }],
  ] as [string, string, ProviderAnswer][])("asks again while PayUni has %s, and leaves the work item to finance at the last query", async (_label, reason, answer) => {
    const c = await unnumbered(await tenant(`缺編號 ${reason}`));
    provider.answers.set(c.orderNumber, answer);

    await reconcile();
    await expectStillWaiting(c);
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "active", attempts: 1, providerTradeSeen: true });

    await db.paymentPendingReconciliation.updateMany({ where: { paymentTransactionId: c.transactionId }, data: { attempts: PAYMENT_RECONCILE_MAX_ATTEMPTS - 1, nextQueryAt: new Date(Date.now() - MINUTE) } });
    await expect(reconcile()).resolves.toMatchObject({ manualReview: 1, closed: 0 });
    await expectStillWaiting(c);
    expect(findingOf((await items(c))[0]!)).toMatchObject({ reason });
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "needs_manual_review", lastOutcome: reason });
  });

  it("adds no second work item when the payment leaves the scan window", async () => {
    const c = await unnumbered(await tenant("缺編號逾期"));
    await reconcile();
    await db.paymentTransaction.update({ where: { id: c.transactionId }, data: { createdAt: new Date(Date.now() - 4 * 24 * 60 * MINUTE) } });

    await expect(reconcile()).resolves.toMatchObject({ windowExpired: 1, closed: 0 });

    await expectStillWaiting(c);
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "needs_manual_review", lastOutcome: "window_expired" });
  });

  const closeAsFinance = (c: { itemId: string }) =>
    closeManualReconciliationEvent({ webhookEventId: c.itemId, actorId: "synthetic-finance", reason: "other", note: "財務處理中" });
  const autoCloses = (c: { itemId: string }) => db.auditLog.count({ where: { targetId: c.itemId, action: "payment_webhook_manual_reconciliation_auto_closed" } });

  it("applies nothing from a query that was under way when finance closed the work item, and asks again", async () => {
    const c = await unnumbered(await tenant("缺編號財務"));
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });
    provider.during = async () => { provider.during = null; expect(await closeAsFinance(c)).toMatchObject({ status: "closed" }); };

    await expect(reconcile()).resolves.toMatchObject({ examined: 1, paid: 0, inProgress: 1 });
    const [closedItem] = await items(c);
    expect(closedItem).toMatchObject({ status: CLOSED, errorMessage: expect.stringContaining("Closed manually by platform finance") });
    expect((await payment(c)).status).toBe("pending");

    await db.paymentPendingReconciliation.updateMany({ where: { paymentTransactionId: c.transactionId }, data: { nextQueryAt: new Date(Date.now() - MINUTE) } });
    await expect(reconcile()).resolves.toMatchObject({ paid: 1 });
    expect(await payment(c)).toMatchObject({ status: "paid", providerTradeNo: c.tradeNo });
    expect(await items(c)).toEqual([closedItem]);
    expect(await autoCloses(c)).toBe(0);
  });

  // `later`: what the next due query, under the general rules, puts on finance's list; null when PayUni holds no money it cannot book.
  const twoTrades = (c: Checkout): ProviderAnswer => ({ kind: "rows", rows: [{ tradeNo: c.tradeNo, tradeStatus: "1" }, { tradeNo: `${c.tradeNo}-B`, tradeStatus: "1" }] });
  it.each([
    ["two trades", twoTrades, "multiple_trades"],
    ["another amount", (c: Checkout): ProviderAnswer => ({ kind: "paid", tradeNo: c.tradeNo, amount: 1_000 }), "amount_mismatch"],
    ["a refund", (c: Checkout): ProviderAnswer => ({ kind: "paid", tradeNo: c.tradeNo, extra: { RefundStatus: "2", RefundAmt: "20" } }), "refunded_at_provider"],
    ["a cancelled capture", (c: Checkout): ProviderAnswer => ({ kind: "paid", tradeNo: c.tradeNo, extra: { CloseStatus: "3" } }), "capture_cancelled"],
    ["a non-card collection", (c: Checkout): ProviderAnswer => ({ kind: "status", tradeNo: c.tradeNo, tradeStatus: "1", paymentType: "2" }), "payment_type_not_allowed"],
    ["a failure", (c: Checkout): ProviderAnswer => ({ kind: "status", tradeNo: c.tradeNo, tradeStatus: "2" }), null],
    ["an expired trade", (c: Checkout): ProviderAnswer => ({ kind: "status", tradeNo: c.tradeNo, tradeStatus: "4" }), null],
    ["a trade it is still processing", (c: Checkout): ProviderAnswer => ({ kind: "status", tradeNo: c.tradeNo, tradeStatus: "8" }), null],
    ["no trade", (): ProviderAnswer => ({ kind: "not_found" }), null],
  ])("drops the answer %s when finance closed the work item during the query, and never loses collected money", async (_label, answer, later) => {
    const c = await unnumbered(await tenant("途中結案"));
    provider.answers.set(c.orderNumber, answer(c));
    provider.during = async () => { provider.during = null; expect(await closeAsFinance(c)).toMatchObject({ status: "closed" }); };

    await expect(reconcile()).resolves.toMatchObject({ examined: 1, paid: 0, failed: 0, expired: 0, closed: 0, manualReview: 0, inProgress: 1, errors: 0 });

    const [closedItem] = await items(c);
    expect(closedItem).toMatchObject({ status: CLOSED, errorMessage: expect.stringContaining("Closed manually by platform finance") });
    expect(findingOf(closedItem!)).toBeUndefined();
    expect((await payment(c)).status).toBe("pending");
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "active", lastOutcome: "hold_changed", providerTradeSeen: true });

    await db.paymentPendingReconciliation.updateMany({ where: { paymentTransactionId: c.transactionId }, data: { nextQueryAt: new Date(Date.now() - MINUTE) } });
    await expect(reconcile()).resolves.toMatchObject({ examined: 1, paid: 0, manualReview: later ? 1 : 0 });
    expect((await items(c)).filter((item) => item.status === OPEN).map((item) => item.eventId)).toEqual(later ? [`manual:reconcile:${c.orderNumber}:${later}`] : []);
    expect(await items(c)).toContainEqual(closedItem);
  });

  it("keeps asking, or lists it again, when finance closed the work item during the last query or before the window sweep", async () => {
    const t = await tenant("最後一次");
    const [last, swept] = [await unnumbered(t), await unnumbered(t)];
    provider.answers.set(last.orderNumber, { kind: "network" });
    await db.paymentPendingReconciliation.create({
      data: { vendorId: t.vendor.id, paymentTransactionId: last.transactionId, providerName: "payuni", attempts: PAYMENT_RECONCILE_MAX_ATTEMPTS - 1, nextQueryAt: new Date(Date.now() - MINUTE) },
    });
    await db.paymentPendingReconciliation.create({
      data: { vendorId: t.vendor.id, paymentTransactionId: swept.transactionId, providerName: "payuni", attempts: 1, providerTradeSeen: true, nextQueryAt: new Date(Date.now() - MINUTE) },
    });
    await db.paymentTransaction.update({ where: { id: swept.transactionId }, data: { createdAt: new Date(Date.now() - 4 * 24 * 60 * MINUTE) } });
    provider.during = async () => { provider.during = null; expect(await closeAsFinance(last)).toMatchObject({ status: "closed" }); };
    // The sweep read the held payment before finance closed its work item.
    const stale = await payment(swept);
    expect(await closeAsFinance(swept)).toMatchObject({ status: "closed" });
    const { client } = dbReturningStaleSweep(swept.transactionId, stale.metadata);

    await expect(reconcile({ db: client })).resolves.toMatchObject({ manualReview: 0, windowExpired: 0, errors: 0 });
    for (const c of [last, swept]) await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "active", lastOutcome: "hold_changed" });

    await db.paymentPendingReconciliation.updateMany({ where: { vendorId: t.vendor.id }, data: { nextQueryAt: new Date(Date.now() - MINUTE) } });
    await expect(reconcile()).resolves.toMatchObject({ manualReview: 2, windowExpired: 1 });
    expect((await items(last)).at(-1)).toMatchObject({ eventId: `manual:reconcile:${last.orderNumber}:query_attempts_exhausted`, status: OPEN });
    expect((await items(swept)).at(-1)).toMatchObject({ eventId: `manual:reconcile:${swept.orderNumber}:window_expired`, status: OPEN });
  });

  it("settles its row when the complete Notify booked the payment during the query", async () => {
    const c = await unnumbered(await tenant("途中入帳"));
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });
    provider.during = async () => { provider.during = null; expect((await paidNotify(c.orderNumber, c.tradeNo)).status).toBe(200); };

    await expect(reconcile()).resolves.toMatchObject({ examined: 1, paid: 0, alreadySettled: 1 });

    expect(await payment(c)).toMatchObject({ status: "paid", providerTradeNo: c.tradeNo });
    await expect(reconciliationRow(c)).resolves.toMatchObject({ status: "settled", lastOutcome: "already_settled" });
  });

  it("never overwrites a finance close that lands just before the booking", async () => {
    const c = await unnumbered(await tenant("缺編號同時"));
    provider.answers.set(c.orderNumber, { kind: "paid", tradeNo: c.tradeNo });
    outage.beforePipeline = async () => { expect(await closeAsFinance(c)).toMatchObject({ status: "closed" }); };

    await expect(reconcile()).resolves.toMatchObject({ paid: 1 });

    expect(await items(c)).toMatchObject([{ status: CLOSED, errorMessage: expect.stringContaining("Closed manually by platform finance") }]);
    expect(await autoCloses(c)).toBe(0);
  });

  it("does not ask about any other hold, nor once another refused collection joined this one", async () => {
    const t = await tenant("其他保留");
    const refused = await checkout(t);
    expect((await paidNotify(refused.orderNumber, refused.tradeNo, "2")).status).toBe(200);
    const joined = await unnumbered(t);
    expect((await paidNotify(joined.orderNumber, joined.tradeNo, "2")).status).toBe(200);

    await expect(reconcile()).resolves.toMatchObject({ candidates: 0 });

    expect(provider.calls).toEqual([]);
    for (const c of [refused, joined]) {
      expect(await payment(c)).toMatchObject({ status: "pending" });
      expect(await reconciliationRow(c)).toBeNull();
    }
  });
});

describe("the trades of an order PayUni reports more than one of (A21-14)", () => {
  it("lists every trade number, ten at most, on the work item", async () => {
    const t = await tenant("多筆交易");
    const c = await checkout(t);
    const rows = Array.from({ length: 12 }, (_, index) => ({ tradeNo: `${"1".repeat(18)}${String(index).padStart(2, "0")}`, tradeStatus: index === 0 ? "1" : "2" }));
    provider.answers.set(c.orderNumber, { kind: "rows", rows });

    await expect(reconcile()).resolves.toMatchObject({ manualReview: 1 });

    const event = await db.webhookEvent.findFirstOrThrow({ where: { vendorId: t.vendor.id, eventId: `manual:reconcile:${c.orderNumber}:multiple_trades` } });
    expect((event.payload as { reconciliation: unknown }).reconciliation).toMatchObject({
      reportedTrades: { count: 12, trades: rows.slice(0, 10).map((row) => ({ providerTradeNo: row.tradeNo, tradeStatus: row.tradeStatus })) },
    });
  });
});
