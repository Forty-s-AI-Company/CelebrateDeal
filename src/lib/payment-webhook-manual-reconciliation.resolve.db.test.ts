import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A8-b against PostgreSQL: the real session lookup, requireFinanceAdmin and
// the 15-minute MFA step-up (A9-a), the real reservation and reconciliation
// records, and the real close transaction. Only cookies, redirects, CSRF and
// cache revalidation are synthetic. Every account, vendor, product and
// payment row is synthetic test data; no payment provider is called.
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
import { getDb } from "@/lib/db";
import { createReservedPaymentTransaction } from "@/lib/inventory-reservations";
import { PaymentWebhookNotActionableError } from "@/lib/payment-providers/types";
import {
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

/**
 * A checkout whose reservation has expired, then an authentic PayUni callback
 * the system refuses to apply (non-card PaymentType): the real recorder
 * creates the needs_manual_reconciliation event and holds the payment.
 */
async function heldCheckout(tenant: Tenant, paymentType = "6") {
  const orderNumber = `A8-${randomUUID().slice(0, 12)}`;
  const transaction = await createReservedPaymentTransaction({
    vendorId: tenant.vendor.id,
    productId: tenant.product.id,
    now: new Date(Date.now() - 60 * MINUTE),
    transactionData: {
      vendorId: tenant.vendor.id, providerName: "payuni", orderNumber, paymentMode: "platform",
      grossAmountCents: PRICE_CENTS, netAmountCents: PRICE_CENTS - 100, gatewayFeeCents: 60, platformFeeCents: 40,
      currency: "TWD", status: "pending", metadata: { productId: tenant.product.id, checkoutNote: "kept" },
    },
  });
  const recorded = await recordManual(orderNumber, paymentType);
  expect(recorded?.event?.status).toBe(MANUAL_RECONCILIATION_STATUS);
  expect(recorded?.transaction?.id).toBe(transaction.id);
  return { transactionId: transaction.id, orderNumber, eventId: recorded!.event!.id };
}

function recordManual(orderNumber: string, paymentType: string) {
  return recordPaymentWebhookManualReconciliation({
    provider: "payuni",
    error: new PaymentWebhookNotActionableError("payment_type_not_allowed", {
      orderNumber, providerTradeNo: `T-${orderNumber}`, tradeStatus: "1", paymentType,
    }),
    diagnostics: {},
  });
}

/** Everything a close must leave alone, plus what it may change. */
async function snapshot(tenant: Tenant, checkout: { transactionId: string; eventId: string }) {
  const [transaction, reservation, product, event, refunds] = await Promise.all([
    db.paymentTransaction.findUniqueOrThrow({ where: { id: checkout.transactionId } }),
    db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: checkout.transactionId } }),
    db.product.findUniqueOrThrow({ where: { id: tenant.product.id } }),
    db.webhookEvent.findUniqueOrThrow({ where: { id: checkout.eventId } }),
    db.refundRecord.count({ where: { paymentTransactionId: checkout.transactionId } }),
  ]);
  const metadata = (transaction.metadata ?? {}) as Record<string, unknown>;
  return {
    money: {
      status: transaction.status,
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

function closeAudits(eventIds: string[]) {
  return db.auditLog.findMany({ where: { action: MANUAL_RECONCILIATION_CLOSE_AUDIT_ACTION, targetId: { in: eventIds } } });
}

let tenantA: Tenant;
let tenantB: Tenant;
let adminId: string;

beforeEach(async () => {
  state.token = "";
  tenantA = await createTenant("a");
  tenantB = await createTenant("b");
  adminId = (await createUser("platform-admin", "platform_admin")).id;
});

afterEach(async () => {
  await db.auditLog.deleteMany({ where: { OR: [{ actorId: { in: created.userIds } }, { vendorId: { in: created.vendorIds } }] } });
  await db.webhookEvent.deleteMany({ where: { vendorId: { in: created.vendorIds } } });
  await db.inventoryReservation.deleteMany({ where: { vendorId: { in: created.vendorIds } } });
  await db.paymentTransaction.deleteMany({ where: { vendorId: { in: created.vendorIds } } });
  await db.userSession.deleteMany({ where: { userId: { in: created.userIds } } });
  await db.vendorMember.deleteMany({ where: { userId: { in: created.userIds } } });
  await db.userMfaFactor.deleteMany({ where: { userId: { in: created.userIds } } });
  await db.user.deleteMany({ where: { id: { in: created.userIds.splice(0) } } });
  await db.product.deleteMany({ where: { vendorId: { in: created.vendorIds } } });
  await db.vendor.deleteMany({ where: { id: { in: created.vendorIds.splice(0) } } });
});

afterAll(async () => {
  await db.$disconnect();
});

describe("closing a manual reconciliation event (A8-b, PostgreSQL)", { timeout: 30_000 }, () => {
  it("removes only the hold and the held stock of the event's own tenant; money, status and refunds stay identical", async () => {
    const a = await heldCheckout(tenantA);
    const b = await heldCheckout(tenantB);
    const beforeA = await snapshot(tenantA, a);
    const beforeB = await snapshot(tenantB, b);
    expect(beforeA).toMatchObject({ held: true, reservation: { status: "reserved" }, stock: INITIAL_STOCK - 1, event: { status: MANUAL_RECONCILIATION_STATUS } });
    expect(beforeB).toMatchObject({ held: true, reservation: { status: "reserved" }, stock: INITIAL_STOCK - 1 });

    await signIn(adminId, null);
    expect(await settle(closeManualReconciliationAction(closeForm(a.eventId)))).toBe(`redirect:${WEBHOOKS}/${a.eventId}?close=closed`);

    const afterA = await snapshot(tenantA, a);
    expect(afterA.money).toEqual(beforeA.money);
    expect(afterA.money.status).toBe("pending");
    expect(afterA.otherMetadata).toEqual(beforeA.otherMetadata);
    expect(afterA.otherMetadata).toMatchObject({ checkoutNote: "kept" });
    expect(afterA.held).toBe(false);
    expect(afterA.reservation).toEqual({ status: "released", releaseReason: "manual_reconciliation_closed" });
    expect(afterA.stock).toBe(INITIAL_STOCK);
    expect(afterA.event.status).toBe(MANUAL_RECONCILIATION_RESOLVED_STATUS);
    expect(afterA.event.processedAt).toBeInstanceOf(Date);

    // Tenant B's held payment, stock and event are untouched.
    expect(await snapshot(tenantB, b)).toEqual(beforeB);

    const audits = await closeAudits([a.eventId, b.eventId]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      vendorId: tenantA.vendor.id, actorId: adminId, actorLabel: "platform_admin", targetType: "WebhookEvent", targetId: a.eventId,
      userAgent: "synthetic-agent",
    });
    expect(audits[0]!.before).toMatchObject({ eventStatus: MANUAL_RECONCILIATION_STATUS, transactionId: a.transactionId, transactionStatus: "pending", held: true, reservationStatus: "reserved" });
    expect(audits[0]!.after).toMatchObject({
      eventStatus: MANUAL_RECONCILIATION_RESOLVED_STATUS, closeReason: "provider_not_collected", closeNote: "PayUni 後台查無扣款（合成）",
      transactionStatus: "pending", holdRemoved: true, inventoryReleased: true,
    });
  });

  it("is idempotent: closing again reports already closed and releases nothing twice", async () => {
    const a = await heldCheckout(tenantA);
    await signIn(adminId, null);
    expect(await settle(closeManualReconciliationAction(closeForm(a.eventId)))).toBe(`redirect:${WEBHOOKS}/${a.eventId}?close=closed`);
    const afterFirst = await snapshot(tenantA, a);

    expect(await settle(closeManualReconciliationAction(closeForm(a.eventId, { reason: "duplicate_or_test" }))))
      .toBe(`redirect:${WEBHOOKS}/${a.eventId}?close=already_closed`);
    expect(await snapshot(tenantA, a)).toEqual(afterFirst);
    expect(afterFirst.stock).toBe(INITIAL_STOCK);
    expect(await closeAudits([a.eventId])).toHaveLength(1);
  });

  it.each([
    ["a merchant owner", async () => signIn(tenantA.owner.id, tenantA.vendor.id), "redirect:/dashboard"],
    ["a platform admin whose step-up is 16 minutes old", async () => signIn(adminId, null, 16 * MINUTE),
      `redirect:/mfa/verify?reason=step_up&next=${encodeURIComponent(WEBHOOKS)}`],
    ["a signed-out visitor", async () => { state.token = ""; }, "redirect:/login"],
  ])("refuses %s and changes nothing", async (_label, actAs, expected) => {
    const a = await heldCheckout(tenantA);
    const before = await snapshot(tenantA, a);
    await actAs();

    expect(await settle(closeManualReconciliationAction(closeForm(a.eventId)))).toBe(expected);
    expect(await snapshot(tenantA, a)).toEqual(before);
    expect(await closeAudits([a.eventId])).toHaveLength(0);
  });

  it.each([
    ["no confirmation", { confirm: "" }, "confirm"],
    ["an unknown reason", { reason: "refund_and_mark_paid" }, "reason"],
    ["other without a note", { reason: "other", note: "  " }, "note_required"],
    ["a note over 500 characters", { note: "字".repeat(501) }, "note"],
  ])("rejects %s before touching any record", async (_label, overrides, error) => {
    const a = await heldCheckout(tenantA);
    const before = await snapshot(tenantA, a);
    await signIn(adminId, null);

    expect(await settle(closeManualReconciliationAction(closeForm(a.eventId, overrides)))).toBe(`redirect:${WEBHOOKS}/${a.eventId}?closeError=${error}`);
    expect(await snapshot(tenantA, a)).toEqual(before);
  });

  it("keeps the hold and stock while another reconciliation for the same payment is still open", async () => {
    const a = await heldCheckout(tenantA);
    const second = await recordManual(a.orderNumber, "3");
    expect(second?.event?.id).toBeDefined();
    expect(second!.event!.id).not.toBe(a.eventId);
    await signIn(adminId, null);

    expect(await settle(closeManualReconciliationAction(closeForm(a.eventId)))).toBe(`redirect:${WEBHOOKS}/${a.eventId}?close=closed`);
    const afterFirst = await snapshot(tenantA, a);
    expect(afterFirst).toMatchObject({ held: true, reservation: { status: "reserved" }, stock: INITIAL_STOCK - 1, event: { status: MANUAL_RECONCILIATION_RESOLVED_STATUS } });
    expect((await closeAudits([a.eventId]))[0]!.after).toMatchObject({ holdRemoved: false, inventoryReleased: false });

    const secondId = second!.event!.id;
    expect(await settle(closeManualReconciliationAction(closeForm(secondId)))).toBe(`redirect:${WEBHOOKS}/${secondId}?close=closed`);
    const afterSecond = await snapshot(tenantA, a);
    expect(afterSecond).toMatchObject({ held: false, reservation: { status: "released" }, stock: INITIAL_STOCK });
    expect(afterSecond.money).toEqual(afterFirst.money);
  });

  it("never follows a payload that names another tenant's payment", async () => {
    const b = await heldCheckout(tenantB);
    // B's own event leaves the queue while B's hold stays, so nothing but the
    // vendor binding protects B's payment below.
    await db.webhookEvent.update({ where: { id: b.eventId }, data: { status: "failed" } });
    const beforeB = await snapshot(tenantB, b);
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

    expect(await settle(closeManualReconciliationAction(closeForm(forged.id)))).toBe(`redirect:${WEBHOOKS}/${forged.id}?close=closed`);
    expect(await snapshot(tenantB, b)).toEqual(beforeB);
    expect((await closeAudits([forged.id]))[0]).toMatchObject({ vendorId: tenantA.vendor.id });
    expect((await closeAudits([forged.id]))[0]!.after).toMatchObject({ holdRemoved: false, inventoryReleased: false });
  });

  it("reports events outside the queue and unknown ids without writing", async () => {
    const a = await heldCheckout(tenantA);
    await db.webhookEvent.update({ where: { id: a.eventId }, data: { status: "failed" } });
    const before = await snapshot(tenantA, a);
    await signIn(adminId, null);

    expect(await settle(closeManualReconciliationAction(closeForm(a.eventId)))).toBe(`redirect:${WEBHOOKS}/${a.eventId}?close=not_pending`);
    expect(await settle(closeManualReconciliationAction(closeForm(`missing-${randomUUID()}`)))).toBe(`redirect:${WEBHOOKS}?error=reconciliation_not_found`);
    expect(await settle(closeManualReconciliationAction(closeForm("../../etc")))).toBe(`redirect:${WEBHOOKS}?error=reconciliation_not_found`);
    expect(await snapshot(tenantA, a)).toEqual(before);
    expect(await closeAudits([a.eventId])).toHaveLength(0);
  });
});
