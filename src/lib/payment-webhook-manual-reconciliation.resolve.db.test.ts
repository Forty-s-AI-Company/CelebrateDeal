import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A8-b against PostgreSQL: the real session lookup, requireFinanceAdmin and
// the 15-minute MFA step-up (A9-a), the real reservation, order, credit and
// reconciliation records, the real close transaction and the real inventory
// expiry job. Only cookies, redirects, CSRF and cache revalidation are
// synthetic. Every account, vendor, product, order and payment row is
// synthetic test data; no payment provider is called.
const state = vi.hoisted(() => ({ token: "" }));
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => (name === "__Host-celebrate_session" && state.token ? { value: state.token } : undefined),
    set: vi.fn(),
    delete: vi.fn(),
  })),
  headers: vi.fn(async () => new Headers({ "user-agent": "synthetic-agent" })),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => { throw new Error(`redirect:${url}`); },
  notFound: (): never => { throw new Error("not_found"); },
}));
vi.mock("next/cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/cache")>()),
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));

import { closeManualReconciliationAction } from "@/app/actions/webhook-reconciliation-actions";
import { issueBuyerSupportGrant } from "@/lib/buyer-support-access";
import { createCommerceOrderForCheckout, reconcileCommerceOrderPaymentTransition } from "@/lib/commerce-orders";
import { getDb } from "@/lib/db";
import { createReservedPaymentTransaction, releaseExpiredInventoryReservations } from "@/lib/inventory-reservations";
import { PaymentWebhookNotActionableError } from "@/lib/payment-providers/types";
import {
  MANUAL_RECONCILIATION_REOPEN_AUDIT_ACTION,
  MANUAL_RECONCILIATION_RESOLVED_STATUS,
  MANUAL_RECONCILIATION_STATUS,
  PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY,
  recordPaymentWebhookManualReconciliation,
} from "@/lib/payment-webhook-manual-reconciliation";
import { MANUAL_RECONCILIATION_CLOSE_AUDIT_ACTION } from "@/lib/payment-webhook-manual-reconciliation-close";

const db = getDb();
const created = { vendorIds: [] as string[], userIds: [] as string[] };
const MINUTE = 60_000;
const PRICE_CENTS = 2_000;
const INITIAL_STOCK = 10;
const WEBHOOKS = "/admin/billing/webhooks";
const SYNTHETIC_CSRF_SECRET = "a8-synthetic-db-test-secret-longer-than-32-bytes";
const buyer = { name: "合成買家", email: "a8-buyer@example.test", phone: "0912345678" };

function form(entries: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) data.set(key, value);
  return data;
}

async function settle(promise: Promise<unknown>) {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function createUser(label: string, platformRole = "none") {
  const user = await db.user.create({
    data: {
      name: `A8 ${label}`,
      email: `a8-${label}-${randomUUID()}@example.test`,
      passwordHash: "synthetic-only",
      platformRole,
      mfaFactor: { create: { secretEncrypted: "synthetic-not-decrypted" } },
    },
  });
  created.userIds.push(user.id);
  return user;
}

/** Signs in with a session whose MFA step-up happened `ageMs` ago. */
async function signIn(userId: string, vendorId: string | null, ageMs = 0) {
  const token = randomBytes(32).toString("base64url");
  await db.userSession.create({
    data: {
      userId,
      vendorId,
      tokenHash: createHash("sha256").update(token).digest("hex"),
      mfaVerifiedAt: new Date(Date.now() - ageMs),
      expiresAt: new Date(Date.now() + 60 * MINUTE),
    },
  });
  state.token = token;
}

async function createTenant(label: string) {
  const key = randomUUID();
  const vendor = await db.vendor.create({
    data: { name: `A8 ${label}`, slug: `a8-${label}-${key}`, email: `a8-vendor-${key}@example.test`, passwordHash: "synthetic-only" },
  });
  created.vendorIds.push(vendor.id);
  const owner = await createUser(`${label}-owner`);
  await db.vendorMember.create({ data: { vendorId: vendor.id, userId: owner.id, role: "owner" } });
  const product = await db.product.create({
    data: {
      vendorId: vendor.id, name: `A8 商品 ${label}`, slug: `a8-product-${key}`, priceCents: PRICE_CENTS, currency: "TWD",
      inventory: INITIAL_STOCK, isActive: true, fulfillmentTypeConfirmed: true,
    },
  });
  return { vendor, owner, product };
}
type Tenant = Awaited<ReturnType<typeof createTenant>>;

type CheckoutOptions = {
  /** When the checkout was made; its 30-minute reservation is already past by default. */
  createdAt?: Date;
  productId?: string;
  amountCents?: number;
  /** Writes extra rows (for example a post-purchase credit) inside the checkout transaction. */
  afterOrder?: (tx: Prisma.TransactionClient, orderId: string) => Promise<void>;
  discountAmountCents?: number;
};

/** The checkout route's reservation, payment and canonical order. */
async function checkout(tenant: Tenant, options: CheckoutOptions = {}) {
  const orderNumber = `A8-${randomUUID().slice(0, 12)}`;
  const checkoutIdempotencyKey = randomUUID();
  const productId = options.productId ?? tenant.product.id;
  const amountCents = options.amountCents ?? PRICE_CENTS;
  let orderId = "";
  const transaction = await createReservedPaymentTransaction({
    vendorId: tenant.vendor.id,
    productId,
    checkoutIdempotencyKey,
    now: options.createdAt ?? new Date(Date.now() - 60 * MINUTE),
    transactionData: {
      vendorId: tenant.vendor.id, checkoutIdempotencyKey, providerName: "payuni", orderNumber, paymentMode: "platform",
      grossAmountCents: amountCents, netAmountCents: amountCents - 100, gatewayFeeCents: 60, platformFeeCents: 40,
      currency: "TWD", status: "pending", metadata: { productId, checkoutNote: "kept" },
    },
    createCommerceOrder: async (tx, payment) => {
      const order = await createCommerceOrderForCheckout(tx, {
        vendorId: tenant.vendor.id, productId, orderNumber, checkoutIdempotencyKey, paymentTransactionId: payment.id,
        totalAmountCents: amountCents, discountAmountCents: options.discountAmountCents, currency: "TWD", buyer, shipping: null,
      });
      orderId = order.id;
      await options.afterOrder?.(tx, order.id);
    },
  });
  return { transactionId: transaction.id, orderNumber, orderId, productId };
}

/**
 * An authentic PayUni callback the system refuses to apply (non-card
 * PaymentType): the real recorder creates the needs_manual_reconciliation
 * event and holds the payment.
 */
async function heldCheckout(tenant: Tenant, options: CheckoutOptions = {}, paymentType = "6") {
  const base = await checkout(tenant, options);
  const recorded = await recordManual(base.orderNumber, paymentType);
  expect(recorded?.event?.status).toBe(MANUAL_RECONCILIATION_STATUS);
  expect(recorded?.transaction?.id).toBe(base.transactionId);
  return { ...base, eventId: recorded!.event!.id };
}
type Held = Awaited<ReturnType<typeof heldCheckout>>;

function recordManual(orderNumber: string, paymentType = "6") {
  return recordPaymentWebhookManualReconciliation({
    provider: "payuni",
    error: new PaymentWebhookNotActionableError("payment_type_not_allowed", {
      orderNumber, providerTradeNo: `T-${orderNumber}`, tradeStatus: "1", paymentType,
    }),
    diagnostics: {},
  });
}

/** Everything a close must leave alone, plus what it may change. */
async function snapshot(held: Held) {
  const [transaction, reservation, product, event, order, refunds] = await Promise.all([
    db.paymentTransaction.findUniqueOrThrow({ where: { id: held.transactionId } }),
    db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: held.transactionId } }),
    db.product.findUniqueOrThrow({ where: { id: held.productId } }),
    db.webhookEvent.findUniqueOrThrow({ where: { id: held.eventId } }),
    db.commerceOrder.findUniqueOrThrow({ where: { id: held.orderId } }),
    db.refundRecord.count({ where: { paymentTransactionId: held.transactionId } }),
  ]);
  const metadata = (transaction.metadata ?? {}) as Record<string, unknown>;
  return {
    money: {
      grossAmountCents: transaction.grossAmountCents,
      netAmountCents: transaction.netAmountCents,
      gatewayFeeCents: transaction.gatewayFeeCents,
      platformFeeCents: transaction.platformFeeCents,
      refundedAmountCents: transaction.refundedAmountCents,
      refundedAt: transaction.refundedAt,
      currency: transaction.currency,
      providerTradeNo: transaction.providerTradeNo,
      refunds,
    },
    paymentStatus: transaction.status,
    orderStatus: order.status,
    held: PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY in metadata,
    otherMetadata: Object.fromEntries(Object.entries(metadata).filter(([key]) => key !== PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY)),
    reservation: { status: reservation.status, releaseReason: reservation.releaseReason },
    stock: product.inventory,
    event: { status: event.status, processedAt: event.processedAt },
  };
}

function closeForm(eventId: string, overrides: Record<string, string> = {}) {
  return form({ id: eventId, reason: "provider_not_collected", note: "PayUni 後台查無扣款（合成）", confirm: "yes", ...overrides });
}

function closed(eventId: string, hold: "removed" | "kept" | "none") {
  return `redirect:${WEBHOOKS}/${eventId}?close=closed&hold=${hold}`;
}

function audits(action: string, eventIds: string[]) {
  return db.auditLog.findMany({ where: { action, targetId: { in: eventIds } }, orderBy: { createdAt: "asc" } });
}

let tenantA: Tenant;
let tenantB: Tenant;
let adminId: string;

beforeEach(async () => {
  vi.stubEnv("CSRF_SECRET", SYNTHETIC_CSRF_SECRET);
  state.token = "";
  tenantA = await createTenant("a");
  tenantB = await createTenant("b");
  adminId = (await createUser("platform-admin", "platform_admin")).id;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const vendorIds = created.vendorIds.splice(0);
  const userIds = created.userIds.splice(0);
  // Restrictive credit foreign keys require child-first cleanup.
  await db.postPurchaseCredit.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.auditLog.deleteMany({ where: { OR: [{ actorId: { in: userIds } }, { vendorId: { in: vendorIds } }] } });
  await db.webhookEvent.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.userSession.deleteMany({ where: { userId: { in: userIds } } });
  await db.vendorMember.deleteMany({ where: { userId: { in: userIds } } });
  await db.vendor.deleteMany({ where: { id: { in: vendorIds } } });
  await db.userMfaFactor.deleteMany({ where: { userId: { in: userIds } } });
  await db.user.deleteMany({ where: { id: { in: userIds } } });
});

afterAll(async () => {
  await db.$disconnect();
});

describe("closing a manual reconciliation event (A8-b, PostgreSQL)", { timeout: 60_000 }, () => {
  it("removes only the hold of the event's own tenant; money, status, order, refunds and stock stay identical", async () => {
    const a = await heldCheckout(tenantA);
    const b = await heldCheckout(tenantB);
    const beforeA = await snapshot(a);
    const beforeB = await snapshot(b);
    expect(beforeA).toMatchObject({ held: true, paymentStatus: "pending", orderStatus: "pending_payment", reservation: { status: "reserved" }, stock: INITIAL_STOCK - 1 });
    expect(beforeB).toMatchObject({ held: true, reservation: { status: "reserved" }, stock: INITIAL_STOCK - 1 });

    await signIn(adminId, null);
    expect(await settle(closeManualReconciliationAction(closeForm(a.eventId)))).toBe(closed(a.eventId, "removed"));

    const afterA = await snapshot(a);
    expect(afterA).toEqual({
      ...beforeA,
      held: false,
      event: { status: MANUAL_RECONCILIATION_RESOLVED_STATUS, processedAt: expect.any(Date) },
    });
    expect(afterA.otherMetadata).toMatchObject({ checkoutNote: "kept" });
    // Tenant B's held payment, stock and event are untouched.
    expect(await snapshot(b)).toEqual(beforeB);

    const closes = await audits(MANUAL_RECONCILIATION_CLOSE_AUDIT_ACTION, [a.eventId, b.eventId]);
    expect(closes).toHaveLength(1);
    expect(closes[0]).toMatchObject({
      vendorId: tenantA.vendor.id, actorId: adminId, actorLabel: "platform_admin", targetType: "WebhookEvent", targetId: a.eventId,
      userAgent: "synthetic-agent",
    });
    expect(closes[0]!.before).toMatchObject({ eventStatus: MANUAL_RECONCILIATION_STATUS, transactionId: a.transactionId, transactionStatus: "pending", held: true, reservationStatus: "reserved" });
    expect(closes[0]!.after).toMatchObject({
      eventStatus: MANUAL_RECONCILIATION_RESOLVED_STATUS, closeReason: "provider_not_collected", closeNote: "PayUni 後台查無扣款（合成）",
      transactionStatus: "pending", hold: "removed",
    });
  });

  it("hands an expired checkout to the existing expiry job: payment and order expire, stock returns once, the other tenant stays held", async () => {
    const a = await heldCheckout(tenantA);
    const b = await heldCheckout(tenantB);
    // Held reservations are past their expiry, yet the job keeps them.
    await releaseExpiredInventoryReservations(100);
    const beforeA = await snapshot(a);
    expect(beforeA).toMatchObject({ held: true, paymentStatus: "pending", reservation: { status: "reserved" }, stock: INITIAL_STOCK - 1 });

    await signIn(adminId, null);
    expect(await settle(closeManualReconciliationAction(closeForm(a.eventId)))).toBe(closed(a.eventId, "removed"));
    await releaseExpiredInventoryReservations(100);
    const expiredA = await snapshot(a);
    expect(expiredA).toMatchObject({
      held: false, paymentStatus: "expired", orderStatus: "expired",
      reservation: { status: "released", releaseReason: "expired" }, stock: INITIAL_STOCK,
    });
    // The expiry job changes status only; every amount and refund stays as recorded.
    expect(expiredA.money).toEqual(beforeA.money);

    // A second run releases nothing twice.
    await releaseExpiredInventoryReservations(100);
    expect(await snapshot(a)).toEqual(expiredA);
    expect(await snapshot(b)).toMatchObject({ held: true, paymentStatus: "pending", reservation: { status: "reserved" }, stock: INITIAL_STOCK - 1 });
  });

  it("leaves a reservation that has not expired yet until its own expiry", async () => {
    const fresh = await heldCheckout(tenantA, { createdAt: new Date() });
    await signIn(adminId, null);
    expect(await settle(closeManualReconciliationAction(closeForm(fresh.eventId)))).toBe(closed(fresh.eventId, "removed"));

    await releaseExpiredInventoryReservations(100);
    expect(await snapshot(fresh)).toMatchObject({ held: false, paymentStatus: "pending", orderStatus: "pending_payment", reservation: { status: "reserved" }, stock: INITIAL_STOCK - 1 });

    await releaseExpiredInventoryReservations(100, new Date(Date.now() + 31 * MINUTE));
    expect(await snapshot(fresh)).toMatchObject({ paymentStatus: "expired", orderStatus: "expired", reservation: { status: "released" }, stock: INITIAL_STOCK });
  });

  it("returns an upgrade checkout's post-purchase credit through the expiry job after the close", async () => {
    const upgrade = await heldUpgradeCheckout(tenantA);
    const credit = () => db.postPurchaseCredit.findUniqueOrThrow({ where: { vendorId_targetOrderId: { vendorId: tenantA.vendor.id, targetOrderId: upgrade.orderId } } });
    await releaseExpiredInventoryReservations(100);
    expect((await credit()).releasedAt).toBeNull();

    await signIn(adminId, null);
    expect(await settle(closeManualReconciliationAction(closeForm(upgrade.eventId)))).toBe(closed(upgrade.eventId, "removed"));
    expect((await credit()).releasedAt).toBeNull();

    await releaseExpiredInventoryReservations(100);
    expect(await snapshot(upgrade)).toMatchObject({ paymentStatus: "expired", orderStatus: "expired", reservation: { status: "released" } });
    expect((await credit()).releasedAt).toBeInstanceOf(Date);
  });

  it("is idempotent: closing again reports already closed and writes nothing", async () => {
    const a = await heldCheckout(tenantA);
    await signIn(adminId, null);
    expect(await settle(closeManualReconciliationAction(closeForm(a.eventId)))).toBe(closed(a.eventId, "removed"));
    const afterFirst = await snapshot(a);

    expect(await settle(closeManualReconciliationAction(closeForm(a.eventId, { reason: "duplicate_or_test" }))))
      .toBe(`redirect:${WEBHOOKS}/${a.eventId}?close=already_closed`);
    expect(await snapshot(a)).toEqual(afterFirst);
    expect(await audits(MANUAL_RECONCILIATION_CLOSE_AUDIT_ACTION, [a.eventId])).toHaveLength(1);
  });

  it.each([
    ["a merchant owner", async () => signIn(tenantA.owner.id, tenantA.vendor.id), () => "redirect:/dashboard"],
    ["a platform admin whose step-up is 16 minutes old", async () => signIn(adminId, null, 16 * MINUTE),
      (eventId: string) => `redirect:/mfa/verify?reason=step_up&next=${encodeURIComponent(`${WEBHOOKS}/${eventId}`)}`],
    ["a signed-out visitor", async () => { state.token = ""; }, () => "redirect:/login"],
  ])("refuses %s and changes nothing", async (_label, actAs, expected) => {
    const a = await heldCheckout(tenantA);
    const before = await snapshot(a);
    await actAs();

    expect(await settle(closeManualReconciliationAction(closeForm(a.eventId)))).toBe(expected(a.eventId));
    expect(await snapshot(a)).toEqual(before);
    expect(await audits(MANUAL_RECONCILIATION_CLOSE_AUDIT_ACTION, [a.eventId])).toHaveLength(0);
  });

  it("sends a stale step-up for a malformed id back to the list, not to a crafted path", async () => {
    await signIn(adminId, null, 16 * MINUTE);
    expect(await settle(closeManualReconciliationAction(closeForm("//evil.example.test"))))
      .toBe(`redirect:/mfa/verify?reason=step_up&next=${encodeURIComponent(WEBHOOKS)}`);
  });

  it.each([
    ["no confirmation", { confirm: "" }, "confirm"],
    ["an unknown reason", { reason: "refund_and_mark_paid" }, "reason"],
    ["other without a note", { reason: "other", note: "  " }, "note_required"],
    ["a note over 500 characters", { note: "字".repeat(501) }, "note"],
  ])("rejects %s before touching any record", async (_label, overrides, error) => {
    const a = await heldCheckout(tenantA);
    const before = await snapshot(a);
    await signIn(adminId, null);

    expect(await settle(closeManualReconciliationAction(closeForm(a.eventId, overrides)))).toBe(`redirect:${WEBHOOKS}/${a.eventId}?closeError=${error}`);
    expect(await snapshot(a)).toEqual(before);
  });

  it("keeps the hold while another reconciliation for the same payment is still open", async () => {
    const a = await heldCheckout(tenantA);
    const second = await recordManual(a.orderNumber, "3");
    expect(second?.event?.id).toBeDefined();
    expect(second!.event!.id).not.toBe(a.eventId);
    // The second callback touched the existing hold without replacing its first event (m-4).
    const hold = ((await db.paymentTransaction.findUniqueOrThrow({ where: { id: a.transactionId } })).metadata as Record<string, Record<string, unknown>>)[PAYMENT_MANUAL_RECONCILIATION_METADATA_KEY];
    expect(hold).toEqual({ reason: "payment_type_not_allowed", webhookEventId: a.eventId, lastWebhookEventId: second!.event!.id });
    await signIn(adminId, null);

    expect(await settle(closeManualReconciliationAction(closeForm(a.eventId)))).toBe(closed(a.eventId, "kept"));
    expect(await snapshot(a)).toMatchObject({ held: true, reservation: { status: "reserved" }, event: { status: MANUAL_RECONCILIATION_RESOLVED_STATUS } });
    expect((await audits(MANUAL_RECONCILIATION_CLOSE_AUDIT_ACTION, [a.eventId]))[0]!.after).toMatchObject({ hold: "kept" });

    const secondId = second!.event!.id;
    expect(await settle(closeManualReconciliationAction(closeForm(secondId)))).toBe(closed(secondId, "removed"));
    expect(await snapshot(a)).toMatchObject({ held: false, paymentStatus: "pending", reservation: { status: "reserved" } });
  });

  it("puts a closed event back on the queue, with its hold, when the same callback arrives again (M-2)", async () => {
    const a = await heldCheckout(tenantA);
    await signIn(adminId, null);
    expect(await settle(closeManualReconciliationAction(closeForm(a.eventId)))).toBe(closed(a.eventId, "removed"));
    expect(await snapshot(a)).toMatchObject({ held: false, event: { status: MANUAL_RECONCILIATION_RESOLVED_STATUS } });

    const again = await recordManual(a.orderNumber);
    expect(again?.event?.id).toBe(a.eventId);
    expect(again?.event?.status).toBe(MANUAL_RECONCILIATION_STATUS);
    // No orphan: the hold exists again only because its event is open again.
    const reopened = await snapshot(a);
    expect(reopened).toMatchObject({ held: true, paymentStatus: "pending", reservation: { status: "reserved" }, event: { status: MANUAL_RECONCILIATION_STATUS, processedAt: null } });
    expect(await db.webhookEvent.count({ where: { vendorId: tenantA.vendor.id, status: MANUAL_RECONCILIATION_STATUS } })).toBe(1);
    const reopenAudits = await audits(MANUAL_RECONCILIATION_REOPEN_AUDIT_ACTION, [a.eventId]);
    expect(reopenAudits).toHaveLength(1);
    expect(reopenAudits[0]).toMatchObject({ vendorId: tenantA.vendor.id, actorLabel: "webhook:payuni" });

    // A redelivery of an already-open event does not reopen or audit again.
    await recordManual(a.orderNumber);
    expect(await audits(MANUAL_RECONCILIATION_REOPEN_AUDIT_ACTION, [a.eventId])).toHaveLength(1);

    // The close button works again.
    expect(await settle(closeManualReconciliationAction(closeForm(a.eventId)))).toBe(closed(a.eventId, "removed"));
    expect(await snapshot(a)).toMatchObject({ held: false, event: { status: MANUAL_RECONCILIATION_RESOLVED_STATUS } });
  });

  it("serializes a finance close that commits between reading the event and writing the hold (re-review MINOR-A)", async () => {
    const a = await heldCheckout(tenantA);
    await signIn(adminId, null);
    let reads = 0;
    const again = await recordPaymentWebhookManualReconciliation({
      provider: "payuni",
      error: new PaymentWebhookNotActionableError("payment_type_not_allowed", {
        orderNumber: a.orderNumber, providerTradeNo: `T-${a.orderNumber}`, tradeStatus: "1", paymentType: "6",
      }),
      diagnostics: {},
    }, {
      afterEventRead: async () => {
        reads += 1;
        // The recorder has read the event as open; finance closes it now, on another connection.
        if (reads === 1) expect(await settle(closeManualReconciliationAction(closeForm(a.eventId)))).toBe(closed(a.eventId, "removed"));
      },
    });

    // The hold write conflicted with the committed close and the retry saw the closed event.
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(again?.event).toMatchObject({ id: a.eventId, status: MANUAL_RECONCILIATION_STATUS });
    // No orphan: the hold exists only together with its open event.
    expect(await snapshot(a)).toMatchObject({ held: true, event: { status: MANUAL_RECONCILIATION_STATUS } });
    expect(await audits(MANUAL_RECONCILIATION_REOPEN_AUDIT_ACTION, [a.eventId])).toHaveLength(1);
    expect(await audits(MANUAL_RECONCILIATION_CLOSE_AUDIT_ACTION, [a.eventId])).toHaveLength(1);
  });

  it("never follows a payload that names another tenant's payment", async () => {
    const b = await heldCheckout(tenantB);
    // B's own event leaves the queue while B's hold stays, so nothing but the
    // vendor binding protects B's payment below.
    await db.webhookEvent.update({ where: { id: b.eventId }, data: { status: "failed" } });
    const beforeB = await snapshot(b);
    expect(beforeB).toMatchObject({ held: true, reservation: { status: "reserved" } });
    // An event of tenant A whose stored payload (corrupted or forged) points at B's payment.
    const forged = await db.webhookEvent.create({
      data: {
        provider: "payuni", eventId: `manual:A8-FORGED-${randomUUID()}:1:6`, eventType: "manual_reconciliation",
        vendorId: tenantA.vendor.id, status: MANUAL_RECONCILIATION_STATUS, maxRetries: 0,
        payload: { reconciliation: { matchedTransaction: b.transactionId } },
      },
    });
    await signIn(adminId, null);

    expect(await settle(closeManualReconciliationAction(closeForm(forged.id)))).toBe(closed(forged.id, "none"));
    expect(await snapshot(b)).toEqual(beforeB);
    const [audit] = await audits(MANUAL_RECONCILIATION_CLOSE_AUDIT_ACTION, [forged.id]);
    expect(audit).toMatchObject({ vendorId: tenantA.vendor.id });
    expect(audit!.after).toMatchObject({ hold: "none" });
  });

  it("reports events outside the queue and unknown ids without writing", async () => {
    const a = await heldCheckout(tenantA);
    await db.webhookEvent.update({ where: { id: a.eventId }, data: { status: "failed" } });
    const before = await snapshot(a);
    await signIn(adminId, null);

    expect(await settle(closeManualReconciliationAction(closeForm(a.eventId)))).toBe(`redirect:${WEBHOOKS}/${a.eventId}?close=not_pending`);
    expect(await settle(closeManualReconciliationAction(closeForm(`missing-${randomUUID()}`)))).toBe(`redirect:${WEBHOOKS}?error=reconciliation_not_found`);
    expect(await settle(closeManualReconciliationAction(closeForm("../../etc")))).toBe(`redirect:${WEBHOOKS}?error=reconciliation_not_found`);
    expect(await snapshot(a)).toEqual(before);
    expect(await audits(MANUAL_RECONCILIATION_CLOSE_AUDIT_ACTION, [a.eventId])).toHaveLength(0);
  });
});

/**
 * A paid source order with an upsell offer, then an upgrade checkout bound to
 * a post-purchase credit (the same shape the database trigger accepts from
 * consumePostPurchaseCredit), held by a refused PayUni callback.
 */
async function heldUpgradeCheckout(tenant: Tenant) {
  const key = randomUUID();
  const target = await db.product.create({
    data: { vendorId: tenant.vendor.id, name: "A8 升級", slug: `a8-upgrade-${key}`, priceCents: 20_000, currency: "TWD",
      inventory: INITIAL_STOCK, isActive: true, fulfillmentTypeConfirmed: true },
  });
  const source = await db.product.create({
    data: { vendorId: tenant.vendor.id, name: "A8 原購", slug: `a8-source-${key}`, priceCents: 10_000, currency: "TWD",
      inventory: INITIAL_STOCK, isActive: true, fulfillmentTypeConfirmed: true, upsellProductId: target.id, upsellDiscountCents: 500 },
  });
  const sourceCheckout = await checkout(tenant, { productId: source.id, amountCents: 10_000, createdAt: new Date() });
  await db.$transaction((tx) => reconcileCommerceOrderPaymentTransition(tx, {
    vendorId: tenant.vendor.id, paymentTransactionId: sourceCheckout.transactionId, transition: "paid", eventIdentity: randomUUID(),
  }), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  await issueBuyerSupportGrant(db, { vendorId: tenant.vendor.id, orderId: sourceCheckout.orderId, request: new Request("http://127.0.0.1:31046/synthetic") });
  const grant = await db.buyerSupportOrderGrant.findUniqueOrThrow({
    where: { vendorId_orderId: { vendorId: tenant.vendor.id, orderId: sourceCheckout.orderId } },
  });
  const upgradeCheckout = await checkout(tenant, {
    productId: target.id,
    amountCents: 9_500,
    discountAmountCents: 10_500,
    afterOrder: async (tx, orderId) => {
      await tx.postPurchaseCredit.create({
        data: {
          vendorId: tenant.vendor.id, sourceOrderId: sourceCheckout.orderId, targetOrderId: orderId, buyerGrantId: grant.id,
          sourceProductId: source.id, targetProductId: target.id, kind: "upsell", currency: "TWD",
          creditAmountCents: 10_000, offerDiscountCents: 500, targetPriceCents: 20_000, checkoutAmountCents: 9_500,
        },
      });
    },
  });
  const recorded = await recordManual(upgradeCheckout.orderNumber);
  expect(recorded?.transaction?.id).toBe(upgradeCheckout.transactionId);
  return { ...upgradeCheckout, eventId: recorded!.event!.id };
}
