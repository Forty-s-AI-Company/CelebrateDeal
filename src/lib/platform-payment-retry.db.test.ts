import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A21-02 F-2 against PostgreSQL: a merchant who left a plan or invoice
// payment can pay again, and money that arrives anyway is never lost. The
// real actions, reconciler, callback route and PayUni adapter run; only the
// session, CSRF, step-up, navigation, monitoring and PayUni's trade query (a
// local stub with locally signed answers) are synthetic. No provider is called.
type Actor = { user: { id: string }; vendor: { id: string } & Record<string, unknown>; member: { id: string; role: string } };
const runtime = vi.hoisted(() => ({ actor: null as unknown, captureOperationalError: vi.fn() }));
vi.mock("@/lib/monitoring", async (original) => ({
  ...await original<typeof import("@/lib/monitoring")>(),
  captureOperationalError: runtime.captureOperationalError,
}));
vi.mock("next/server", async (original) => ({
  ...await original<typeof import("next/server")>(),
  after: () => { throw new Error("`after` was called outside a request scope"); },
}));
vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers()),
  cookies: vi.fn(async () => ({ get: () => undefined, getAll: () => [] })),
}));
vi.mock("next/navigation", () => ({ redirect: (url: string): never => { throw new Error(`redirect:${url}`); } }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));
vi.mock("@/lib/recent-mfa", async (original) => ({
  ...await original<typeof import("@/lib/recent-mfa")>(),
  requireRecentMfa: vi.fn(),
}));
vi.mock("@/lib/auth", async (original) => {
  const finance = async () => ({ ...(runtime.actor as Actor), session: { id: "synthetic-session", mfaVerifiedAt: new Date() } });
  return { ...await original<typeof import("@/lib/auth")>(), requireVendorFinance: finance, requireVendorOwnerFinance: finance };
});

import { payInvoiceAction } from "@/app/actions/invoice-actions";
import { selectBillingPlanAction } from "@/app/(app)/billing/plans/actions";
import { POST as paymentWebhookRoute } from "@/app/api/webhooks/payments/route";
import { BETA_PLAN_CODE } from "@/lib/beta-plan";
import { applyBetaPlan } from "@/lib/beta-plan-admin";
import { createCommerceOrderForCheckout } from "@/lib/commerce-orders";
import { getDb } from "@/lib/db";
import { createReservedPaymentTransaction } from "@/lib/inventory-reservations";
import { generatePaymentOrderNumber } from "@/lib/payment-order-number";
import { runPendingPaymentReconciliation } from "@/lib/payment-pending-reconciliation";
import { getPaymentProvider } from "@/lib/payment-providers";
import { closeManualReconciliationEvent } from "@/lib/payment-webhook-manual-reconciliation-close";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { resolveStalePlatformPayment } from "@/lib/platform-payment-retry";
import { closeUnpaidPlatformPayment } from "@/lib/unpaid-platform-payment-close";
import { createSyntheticPayUniQuery, payUniNotify, SYNTHETIC_PAYUNI_ENV, SYNTHETIC_TRADE_NUMBER_KINDS, syntheticTradeNumber } from "@/test/payuni-synthetic";

const db = getDb();
const payuni = createSyntheticPayUniQuery();
const PRICE_CENTS = 99_000;
const MINUTE = 60_000;
const OPEN = "needs_manual_reconciliation";
const vendorIds: string[] = [];
const planIds: string[] = [];

beforeEach(() => {
  for (const [name, value] of Object.entries(SYNTHETIC_PAYUNI_ENV)) vi.stubEnv(name, value);
  vi.stubGlobal("fetch", vi.fn(payuni.query));
  payuni.answers.clear();
  tradeNumbersMade = 0;
  payuni.calls = [];
  payuni.during = null;
  runtime.captureOperationalError.mockClear();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  const vendors = vendorIds.splice(0);
  await db.webhookEvent.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.auditLog.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.vendor.deleteMany({ where: { id: { in: vendors } } });
  await db.billingPlan.deleteMany({ where: { id: { in: planIds.splice(0) } } });
  await db.billingPlan.deleteMany({ where: { code: BETA_PLAN_CODE, subscriptions: { none: {} } } });
});

/** A store signed in as its owner. */
async function store() {
  const key = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `重新付款 ${key}`, slug: `repay-${key}`, email: `repay-${key}@example.test` } });
  vendorIds.push(vendor.id);
  runtime.actor = { user: { id: `user-${key}` }, vendor: { ...vendor, betaFeatureGrants: ["billing"] }, member: { id: `member-${key}`, role: "owner" } } satisfies Actor;
  return vendor;
}

async function createPlan(monthlyPriceCents = PRICE_CENTS) {
  const plan = await db.billingPlan.create({ data: { code: `repay-${randomUUID()}`, name: "Repay plan", monthlyPriceCents, includedStreamMinutes: 60 } });
  planIds.push(plan.id);
  return plan;
}

async function redirected(action: (form: FormData) => Promise<unknown>, fields: Record<string, string>) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  try {
    await action(form);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("redirect:")) return message.slice("redirect:".length);
    throw error;
  }
  throw new Error("the action did not redirect");
}
const choosePlan = (planId: string) => redirected(selectBillingPlanAction, { planId });
const payInvoice = (invoiceId: string) => redirected(payInvoiceAction, { invoiceId });

const payments = (vendorId: string) => db.paymentTransaction.findMany({ where: { vendorId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
const subscriptions = async (vendorId: string) => (await db.vendorSubscription.findMany({ where: { vendorId }, orderBy: { createdAt: "asc" } })).map((row) => row.status);
const payment = (id: string) => db.paymentTransaction.findUniqueOrThrow({ where: { id } });
const workItems = (vendorId: string) => db.webhookEvent.findMany({ where: { vendorId, eventId: { startsWith: "manual:" } } });
let tradeNumbersMade = 0;
/** Digits only, then letters with a digit run, in turn (A21-14). */
const tradeNumber = () => syntheticTradeNumber(SYNTHETIC_TRADE_NUMBER_KINDS[tradeNumbersMade++ % 2]!);
const trade = (tradeStatus: string, extra: { amountCents?: number; tradeNo?: string; dataSource?: "A" | "B"; paymentType?: string; closeStatus?: string } = {}) =>
  ({ tradeNo: tradeNumber(), amountCents: PRICE_CENTS, ...extra, tradeStatus });
const notify = (orderNumber: string, tradeNo: string, amountCents = PRICE_CENTS) => paymentWebhookRoute(payUniNotify({ orderNumber, tradeNo, amountCents }));

/** Moves a checkout and its plan selection back in time, keeping their order. */
async function age(transactionId: string, ageMs: number) {
  const createdAt = new Date(Date.now() - ageMs);
  const transaction = await db.paymentTransaction.update({ where: { id: transactionId }, data: { createdAt } });
  const subscriptionId = (transaction.metadata as { platformSubscriptionId?: string }).platformSubscriptionId;
  if (subscriptionId) await db.vendorSubscription.update({ where: { id: subscriptionId }, data: { createdAt } });
  return transaction;
}

/** A plan chosen `ageMs` ago whose payment page was left. */
async function abandonedPlan(ageMs = 20 * MINUTE) {
  const vendor = await store();
  const plan = await createPlan();
  expect(await choosePlan(plan.id)).toMatch(/^\/billing\/plans\?status=checkout/u);
  const [created] = await payments(vendor.id);
  const old = await age(created!.id, ageMs);
  return { vendor, plan, old, orderNumber: old.orderNumber! };
}

async function createInvoice(vendorId: string, totalCents = PRICE_CENTS) {
  return db.invoice.create({
    data: { vendorId, monthKey: "2026-07", invoiceNumber: `INV-${randomUUID()}`, monthlyFeeCents: totalCents, subtotalCents: totalCents, totalCents, status: "issued" },
  });
}

async function abandonedInvoice(ageMs = 20 * MINUTE) {
  const vendor = await store();
  const invoice = await createInvoice(vendor.id);
  expect(await payInvoice(invoice.id)).toContain("status=checkout");
  const [created] = await payments(vendor.id);
  const old = await age(created!.id, ageMs);
  return { vendor, invoice, old, orderNumber: old.orderNumber! };
}

/** Lets the next press query again although a minute has not passed. */
const minuteLater = (transactionId: string) => db.paymentPendingReconciliation.updateMany({
  where: { paymentTransactionId: transactionId }, data: { lastQueriedAt: new Date(Date.now() - 2 * MINUTE) },
});

/** Presses a second time while the first press is waiting for PayUni's answer: the order never depends on timing. */
function pressDuringQuery(press: () => Promise<string>) {
  const second: { path: string | null } = { path: null };
  payuni.during = async () => {
    payuni.during = null;
    second.path = await press();
  };
  return second;
}

/**
 * Two presses at the same moment. Which one wins, and whether a very busy
 * database ends a press at Prisma's 5-second transaction limit (P2028, all of
 * it rolled back), is up to timing, so only what must always hold is checked:
 * no other error, and nobody gets the old form again.
 */
async function settledPresses(press: () => Promise<string>, oldTransactionId: string) {
  for (const result of await Promise.allSettled([press(), press()])) {
    if (result.status === "fulfilled") expect(result.value).not.toContain(oldTransactionId);
    else expect(result.reason).toMatchObject({ code: "P2028" });
  }
}

describe("paying for a plan again (F-2)", () => {
  it("hands out the same form for 15 minutes without asking PayUni", async () => {
    const { vendor, plan, old } = await abandonedPlan(10 * MINUTE);

    expect(await choosePlan(plan.id)).toContain(`transactionId=${old.id}`);

    expect(payuni.calls).toEqual([]);
    expect(await payments(vendor.id)).toHaveLength(1);
  });

  it("closes an order PayUni never had and starts a new one; the old page's late payment still activates the plan", async () => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan();

    const path = await choosePlan(plan.id);

    expect(payuni.calls).toEqual([orderNumber]);
    const [closed, fresh] = await payments(vendor.id);
    expect(closed).toMatchObject({ id: old.id, status: "expired", checkoutIdempotencyKey: null });
    expect(fresh).toMatchObject({ status: "pending", checkoutIdempotencyKey: `platform-plan:v1:${vendor.id}:${plan.id}` });
    expect(fresh!.orderNumber).not.toBe(orderNumber);
    expect(path).toContain(`transactionId=${fresh!.id}`);
    expect(await subscriptions(vendor.id)).toEqual(["payment_superseded", "pending_payment"]);
    expect(await db.auditLog.findMany({ where: { vendorId: vendor.id, action: "platform_payment_closed_unpaid" } })).toMatchObject([{ targetId: old.id, actorLabel: "owner" }]);

    expect((await notify(orderNumber, tradeNumber())).status).toBe(200);
    // The same plan again (A21-11): the money that came first is used, and the new form is not needed any more.
    expect((await payment(old.id)).status).toBe("paid");
    expect(await subscriptions(vendor.id)).toEqual(["active", "payment_superseded"]);
    expect(await workItems(vendor.id)).toEqual([]);
  });

  it("still activates the plan when the closed order is paid and nothing newer was chosen", async () => {
    const { vendor, old, orderNumber } = await abandonedPlan();
    await closeUnpaidPlatformPayment(db, { vendorId: vendor.id, transactionId: old.id, reason: "provider_not_found", actor: { label: "synthetic" } });
    expect(await subscriptions(vendor.id)).toEqual(["payment_failed"]);

    expect((await notify(orderNumber, tradeNumber())).status).toBe(200);

    expect(await subscriptions(vendor.id)).toEqual(["active"]);
    expect(await workItems(vendor.id)).toEqual([]);
  });

  it.each(["2", "4"])("starts over after a provider result without money (TradeStatus %s)", async (tradeStatus) => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan();
    payuni.answers.set(orderNumber, trade(tradeStatus));

    expect(await choosePlan(plan.id)).toContain("status=checkout");

    expect(["failed", "expired"]).toContain((await payment(old.id)).status);
    expect((await payments(vendor.id)).map((row) => row.status === "pending")).toEqual([false, true]);
    expect(await subscriptions(vendor.id)).toEqual(["payment_superseded", "pending_payment"]);
  });

  it("books a payment whose callback was lost and shows it as paid", async () => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan();
    const answer = trade("1");
    payuni.answers.set(orderNumber, answer);

    expect(await choosePlan(plan.id)).toBe("/billing/plans?status=paid");

    expect(await payment(old.id)).toMatchObject({ status: "paid", providerTradeNo: answer.tradeNo });
    expect(await subscriptions(vendor.id)).toEqual(["active"]);
    expect(await payments(vendor.id)).toHaveLength(1);
    // The delayed callback of the same trade changes nothing.
    expect((await notify(orderNumber, answer.tradeNo)).status).toBe(200);
    expect(await workItems(vendor.id)).toEqual([]);
  });

  it.each(["0", "8", "9"])("waits for an unpaid order until 60 minutes after checkout, then starts over (TradeStatus %s)", async (tradeStatus) => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan(59 * MINUTE);
    payuni.answers.set(orderNumber, trade(tradeStatus));

    expect(await choosePlan(plan.id)).toBe("/billing/plans?error=confirming");
    expect(await payments(vendor.id)).toMatchObject([{ id: old.id, status: "pending" }]);

    await age(old.id, 61 * MINUTE);
    await minuteLater(old.id);
    expect(await choosePlan(plan.id)).toContain("status=checkout");
    expect((await payments(vendor.id)).map((row) => row.status)).toEqual(["expired", "pending"]);
  });

  it("never treats a collection PayUni is still processing as abandoned", async () => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan(5 * 60 * MINUTE);
    payuni.answers.set(orderNumber, trade("1", { dataSource: "B" }));

    expect(await choosePlan(plan.id)).toBe("/billing/plans?error=confirming");

    expect(await payments(vendor.id)).toMatchObject([{ id: old.id, status: "pending" }]);
  });

  it("asks PayUni once a minute and changes nothing when the query fails", async () => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan();
    payuni.answers.set(orderNumber, "network");

    expect(await choosePlan(plan.id)).toBe("/billing/plans?error=query_failed");
    expect(await choosePlan(plan.id)).toBe("/billing/plans?error=confirming");
    expect(payuni.calls).toHaveLength(1);
    expect(await payments(vendor.id)).toMatchObject([{ id: old.id, status: "pending" }]);
    expect(await subscriptions(vendor.id)).toEqual(["pending_payment"]);

    await minuteLater(old.id);
    payuni.answers.delete(orderNumber);
    expect(await choosePlan(plan.id)).toContain("status=checkout");
    expect(payuni.calls).toHaveLength(2);
  });

  it("creates one new payment when the merchant presses again while the first press waits for PayUni", async () => {
    const { vendor, plan, old } = await abandonedPlan();
    const second = pressDuringQuery(() => choosePlan(plan.id));

    const first = await choosePlan(plan.id);

    expect(second.path).toBe("/billing/plans?error=confirming");
    expect(payuni.calls).toHaveLength(1);
    expect((await payment(old.id)).status).toBe("expired");
    const pending = (await payments(vendor.id)).filter((row) => row.status === "pending");
    expect(pending).toHaveLength(1);
    expect(first).toContain(`status=checkout&transactionId=${pending[0]!.id}`);
    // A third press gets the same new form.
    expect(await choosePlan(plan.id)).toContain(`transactionId=${pending[0]!.id}`);
  });

  it("never has two open payments when two presses race for the database", async () => {
    const { vendor, plan, old } = await abandonedPlan();
    await settledPresses(() => choosePlan(plan.id), old.id);

    expect(payuni.calls.length).toBeLessThanOrEqual(1);
    expect((await payments(vendor.id)).filter((row) => row.status === "pending")).toHaveLength(1);
  });

  it("keeps the payment when its callback arrives during the query", async () => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan();
    const tradeNo = tradeNumber();
    payuni.during = async () => {
      payuni.during = null;
      expect((await notify(orderNumber, tradeNo)).status).toBe(200);
    };

    expect(await choosePlan(plan.id)).toBe("/billing/plans?status=paid");

    expect(await payments(vendor.id)).toMatchObject([{ id: old.id, status: "paid", providerTradeNo: tradeNo }]);
    expect(await subscriptions(vendor.id)).toEqual(["active"]);
  });

  it("lets the merchant go from plan A to B and back to A", async () => {
    const vendor = await store();
    const [planA, planB] = [await createPlan(), await createPlan()];
    await choosePlan(planA.id);
    const [first] = await payments(vendor.id);
    await choosePlan(planB.id);

    const path = await choosePlan(planA.id);

    // Asked at once: a replaced selection's form is never handed out again.
    expect(payuni.calls).toEqual([first!.orderNumber]);
    expect(path).toContain("status=checkout");
    expect((await payment(first!.id)).status).toBe("expired");
    expect(await subscriptions(vendor.id)).toEqual(["payment_superseded", "payment_superseded", "pending_payment"]);
    expect((await db.vendorSubscription.findFirstOrThrow({ where: { vendorId: vendor.id, status: "pending_payment" } })).planId).toBe(planA.id);
  });

  it("leaves a checkout that another request is still setting up alone", async () => {
    const { plan, old } = await abandonedPlan(MINUTE);
    const metadata = Object.fromEntries(Object.entries(old.metadata as Prisma.JsonObject).filter(([key]) => key !== "checkoutSession"));
    await db.paymentTransaction.update({ where: { id: old.id }, data: { metadata: metadata as Prisma.InputJsonObject } });

    expect(await choosePlan(plan.id)).toBe("/billing/plans?error=conflict");
    expect(payuni.calls).toEqual([]);
  });

  it("sends another amount to finance once, and lets the merchant pay again after finance refunded it", async () => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan();
    payuni.answers.set(orderNumber, trade("1", { amountCents: 50_000 }));

    expect(await choosePlan(plan.id)).toBe("/billing/plans?error=manual_review");
    await minuteLater(old.id);
    expect(await choosePlan(plan.id)).toBe("/billing/plans?error=manual_review");
    expect(payuni.calls).toHaveLength(1);
    const items = await workItems(vendor.id);
    expect(items).toMatchObject([{ status: OPEN }]);
    expect((await payment(old.id)).status).toBe("pending");

    await closeManualReconciliationEvent({ webhookEventId: items[0]!.id, actorId: "synthetic-finance", reason: "refunded_at_provider", note: "R-1" });
    expect(await choosePlan(plan.id)).toContain("status=checkout");
    expect((await payment(old.id)).status).toBe("expired");
  });

  it("puts a collection back on the finance queue when it was closed without a refund", async () => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan();
    payuni.answers.set(orderNumber, trade("1", { amountCents: 50_000 }));
    await choosePlan(plan.id);
    const [item] = await workItems(vendor.id);
    await closeManualReconciliationEvent({ webhookEventId: item!.id, actorId: "synthetic-finance", reason: "other", note: "待查" });
    await minuteLater(old.id);

    expect(await choosePlan(plan.id)).toBe("/billing/plans?error=manual_review");

    expect(await workItems(vendor.id)).toMatchObject([{ id: item!.id, status: OPEN }]);
    expect((await payment(old.id)).status).toBe("pending");
  });

  it("puts a collection of another amount back on the queue also when it was closed as not collected", async () => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan();
    payuni.answers.set(orderNumber, trade("1", { amountCents: 50_000 }));
    await choosePlan(plan.id);
    const [item] = await workItems(vendor.id);
    await closeManualReconciliationEvent({ webhookEventId: item!.id, actorId: "synthetic-finance", reason: "provider_not_collected", note: null });
    await minuteLater(old.id);

    expect(await choosePlan(plan.id)).toBe("/billing/plans?error=manual_review");
    expect(await workItems(vendor.id)).toMatchObject([{ id: item!.id, status: OPEN }]);
  });

  it("keeps a payment that was put on hold while PayUni was asked", async () => {
    const { vendor, plan, old } = await abandonedPlan();
    payuni.during = async () => {
      payuni.during = null;
      const metadata = (await payment(old.id)).metadata as Prisma.JsonObject;
      await db.paymentTransaction.update({
        where: { id: old.id },
        data: { metadata: { ...metadata, paymentManualReconciliation: { reason: "payment_type_not_allowed", webhookEventId: "synthetic" } } },
      });
    };

    expect(await choosePlan(plan.id)).toBe("/billing/plans?error=manual_review");

    expect(await payments(vendor.id)).toMatchObject([{ id: old.id, status: "pending" }]);
    expect(await subscriptions(vendor.id)).toEqual(["pending_payment"]);
  });

  it("asks a human first when PayUni no longer has an order it reported before", async () => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan();
    payuni.answers.set(orderNumber, trade("9"));
    await choosePlan(plan.id);
    await minuteLater(old.id);
    payuni.answers.delete(orderNumber);

    expect(await choosePlan(plan.id)).toBe("/billing/plans?error=manual_review");

    const [item] = await workItems(vendor.id);
    expect(item).toMatchObject({ status: OPEN });
    expect((await payment(old.id)).status).toBe("pending");

    await closeManualReconciliationEvent({ webhookEventId: item!.id, actorId: "synthetic-finance", reason: "provider_not_collected", note: null });
    await minuteLater(old.id);
    expect(await choosePlan(plan.id)).toContain("status=checkout");
    expect((await payment(old.id)).status).toBe("expired");
  });

  it("leaves a staging live plan checkout alone in the job's close as well", async () => {
    const { vendor, old } = await abandonedPlan();
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("PAYUNI_ENV", "production");
    expect(await closeUnpaidPlatformPayment(db, { vendorId: vendor.id, transactionId: old.id, reason: "provider_expired", actor: { label: "x" } })).toBe("unchanged");
    expect((await payment(old.id)).status).toBe("pending");
  });

  it("keeps a Preview on the live PayUni merchant and the demo provider as they were", async () => {
    const { platformPaymentRetryAdapter } = await import("@/lib/platform-payment-retry");
    const { old } = await abandonedPlan();
    expect(platformPaymentRetryAdapter(old)).not.toBeNull();
    expect(platformPaymentRetryAdapter({ ...old, providerName: "demo" })).toBeNull();
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("PAYUNI_ENV", "production");
    expect(platformPaymentRetryAdapter(old)).toBeNull();
  });

  it("never reads, queries or closes another vendor's payment", async () => {
    const { vendor, old } = await abandonedPlan();
    const other = await store();

    const outcome = await resolveStalePlatformPayment({ vendorId: other.id, transactionId: old.id, adapter: getPaymentProvider("payuni"), actor: { id: "x", label: "owner" } });
    expect(outcome).toBe("retry");
    expect(await closeUnpaidPlatformPayment(db, { vendorId: other.id, transactionId: old.id, reason: "abandoned_unpaid", actor: { label: "x" } })).toBe("unchanged");

    expect(payuni.calls).toEqual([]);
    expect(await payments(vendor.id)).toMatchObject([{ id: old.id, status: "pending" }]);
  });
});

describe("choosing the current plan again after leaving another plan's payment (F-1)", () => {
  /** A store on a free plan that chose a paid plan 20 minutes ago and left its payment. */
  async function leftPaidPlan() {
    const vendor = await store();
    const [current, paid] = [await createPlan(0), await createPlan()];
    expect(await choosePlan(current.id)).toBe("/billing/plans?status=changed");
    await db.vendorSubscription.updateMany({ where: { vendorId: vendor.id }, data: { createdAt: new Date(Date.now() - 24 * 60 * MINUTE) } });
    await choosePlan(paid.id);
    const [created] = await payments(vendor.id);
    const old = await age(created!.id, 20 * MINUTE);
    return { vendor, current, old, orderNumber: old.orderNumber! };
  }

  it.each([
    ["still waiting", async () => undefined],
    ["closed as abandoned", async (vendorId: string, transactionId: string) => {
      expect(await closeUnpaidPlatformPayment(db, { vendorId, transactionId, reason: "provider_not_found", actor: { label: "synthetic" } })).toBe("closed");
    }],
    ["failed at PayUni", async (_vendorId: string, _transactionId: string, orderNumber: string) => {
      expect((await paymentWebhookRoute(payUniNotify({ orderNumber, tradeNo: tradeNumber(), amountCents: PRICE_CENTS, tradeStatus: "2" }))).status).toBe(200);
    }],
  ])("keeps the current plan and opens a work item when the money arrives later (%s)", async (_label, before) => {
    const { vendor, current, old, orderNumber } = await leftPaidPlan();
    await before(vendor.id, old.id, orderNumber);

    expect(await choosePlan(current.id)).toBe("/billing/plans?status=current");
    expect(await subscriptions(vendor.id)).toEqual(["active", "payment_superseded"]);

    expect((await notify(orderNumber, tradeNumber())).status).toBe(200);
    expect((await payment(old.id)).status).toBe("paid");
    expect(await subscriptions(vendor.id)).toEqual(["active", "payment_superseded"]);
    expect(await db.vendorUsageLimit.findUniqueOrThrow({ where: { vendorId: vendor.id } })).toMatchObject({ billingPlanId: current.id, entitlementStatus: "active" });
    expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:plan-superseded:${old.id}`, status: OPEN }]);
  });
});

// A21-11 (A21-02 recheck MINOR-1): what happens to money that arrives for an
// older plan never depends on whether that payment had been closed before the
// merchant chose another plan, nor on what became of the newer payment.
describe("an older plan's money that arrives after the merchant chose another plan", () => {
  type Store = Awaited<ReturnType<typeof store>>;
  const closeUnpaid = async (vendorId: string, transactionId: string) =>
    expect(await closeUnpaidPlatformPayment(db, { vendorId, transactionId, reason: "provider_not_found", actor: { label: "synthetic" } })).toBe("closed");
  const statusOfPlan = async (vendorId: string, planId: string) =>
    (await db.vendorSubscription.findMany({ where: { vendorId, planId }, orderBy: { createdAt: "asc" } })).map((row) => row.status);

  /** Plan A's payment was left and closed; the merchant then chose plan B. */
  async function closedThenOtherPlan(between?: (vendor: Store) => Promise<unknown>) {
    const older = await abandonedPlan(40 * MINUTE);
    await closeUnpaid(older.vendor.id, older.old.id);
    await between?.(older.vendor);
    const planB = await createPlan();
    expect(await choosePlan(planB.id)).toContain("status=checkout");
    const newer = (await payments(older.vendor.id)).find((row) => row.id !== older.old.id)!;
    return { ...older, planB, newer };
  }

  const newerOutcome = [
    ["was closed as well", async (vendor: Store, newer: { id: string }) => closeUnpaid(vendor.id, newer.id), "payment_failed"],
    ["failed at PayUni", async (_vendor: Store, newer: { orderNumber: string | null }) => {
      expect((await paymentWebhookRoute(payUniNotify({ orderNumber: newer.orderNumber!, tradeNo: tradeNumber(), amountCents: PRICE_CENTS, tradeStatus: "2" }))).status).toBe(200);
    }, "payment_failed"],
    ["was paid and fully refunded", async (vendor: Store, newer: { orderNumber: string | null }) => {
      expect((await notify(newer.orderNumber!, tradeNumber())).status).toBe(200);
      await processPaymentWebhook(PaymentWebhookPayload.parse({
        provider: "payuni", eventId: `refund-${randomUUID()}`, eventType: "refunded", vendorId: vendor.id,
        orderNumber: newer.orderNumber, refundAmountCents: PRICE_CENTS, currency: "TWD",
      }));
    }, "payment_refunded"],
  ] as const;

  /** How the older order's money becomes known. */
  const arrivals = [
    ["the payment notification", async (vendor: Store, old: { id: string; orderNumber: string | null }) => {
      expect((await notify(old.orderNumber!, tradeNumber())).status).toBe(200);
      return vendor;
    }],
    ["the reconciliation job", async (vendor: Store, old: { id: string; orderNumber: string | null }) => {
      payuni.answers.set(old.orderNumber!, trade("1"));
      // The job asks about a payment only some time after its checkout; the selections keep their order.
      await db.paymentTransaction.updateMany({ where: { id: old.id }, data: { createdAt: new Date(Date.now() - 40 * MINUTE) } });
      await db.paymentPendingReconciliation.upsert({
        where: { vendorId_paymentTransactionId: { vendorId: vendor.id, paymentTransactionId: old.id } },
        create: { vendorId: vendor.id, paymentTransactionId: old.id, providerName: "payuni", nextQueryAt: new Date(Date.now() - MINUTE) },
        update: { nextQueryAt: new Date(Date.now() - MINUTE) },
      });
      await runPendingPaymentReconciliation();
    }],
  ] as const;

  it.each(newerOutcome.flatMap(([outcome, settle, newerStatus]) => arrivals.map(([arrival, arrive]) => ({ outcome, settle, newerStatus, arrival, arrive }))))(
    "opens a work item and activates nothing when the newer payment $outcome ($arrival)",
    async ({ settle, newerStatus, arrive }) => {
      const { vendor, plan, old, planB, newer } = await closedThenOtherPlan();
      expect(await statusOfPlan(vendor.id, plan.id)).toEqual(["payment_superseded"]);
      await settle(vendor, newer);
      const limitBefore = await db.vendorUsageLimit.findUnique({ where: { vendorId: vendor.id } });

      await arrive(vendor, old);

      expect((await payment(old.id)).status).toBe("paid");
      expect(await statusOfPlan(vendor.id, plan.id)).toEqual(["payment_superseded"]);
      expect(await statusOfPlan(vendor.id, planB.id)).toEqual([newerStatus]);
      expect(await db.vendorUsageLimit.findUnique({ where: { vendorId: vendor.id } })).toEqual(limitBefore);
      expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:plan-superseded:${old.id}`, status: OPEN }]);
    },
  );

  it("does the same when the merchant's own retry finds the money", async () => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan(40 * MINUTE);
    const planB = await createPlan();
    await choosePlan(planB.id);
    await closeUnpaid(vendor.id, (await payments(vendor.id)).find((row) => row.id !== old.id)!.id);
    payuni.answers.set(orderNumber, trade("1"));

    expect(await choosePlan(plan.id)).toBe("/billing/plans?status=paid");

    expect((await payment(old.id)).status).toBe("paid");
    expect(await subscriptions(vendor.id)).toEqual(["payment_superseded", "payment_failed"]);
    expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:plan-superseded:${old.id}`, status: OPEN }]);
  });

  it("activates the newer plan when both payments arrive, and only that one", async () => {
    const { vendor, plan, old, planB, newer } = await closedThenOtherPlan();
    await closeUnpaid(vendor.id, newer.id);

    expect((await notify(old.orderNumber!, tradeNumber())).status).toBe(200);
    expect((await notify(newer.orderNumber!, tradeNumber())).status).toBe(200);

    expect(await statusOfPlan(vendor.id, plan.id)).toEqual(["payment_superseded"]);
    expect(await statusOfPlan(vendor.id, planB.id)).toEqual(["active"]);
    expect(await db.vendorUsageLimit.findUniqueOrThrow({ where: { vendorId: vendor.id } })).toMatchObject({ billingPlanId: planB.id, entitlementStatus: "active" });
    expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:plan-superseded:${old.id}`, status: OPEN }]);
  });

  it.each(arrivals)("keeps the beta plan when the merchant chose another plan after it was applied (%s)", async (_label, arrive) => {
    const { vendor, plan, old, newer } = await closedThenOtherPlan((current) =>
      applyBetaPlan(db, { vendorId: current.id, actorUserId: "synthetic-platform-admin" }));
    await closeUnpaid(vendor.id, newer.id);

    await arrive(vendor, old);

    expect(await statusOfPlan(vendor.id, plan.id)).toEqual(["payment_superseded"]);
    const active = await db.vendorSubscription.findMany({ where: { vendorId: vendor.id, status: "active" }, include: { plan: true } });
    expect(active.map((row) => row.plan.code)).toEqual([BETA_PLAN_CODE]);
    expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:plan-superseded:${old.id}`, status: OPEN }]);
  });

  it("does the same when the merchant chose a free plan", async () => {
    const free = await abandonedPlan();
    await closeUnpaid(free.vendor.id, free.old.id);
    expect(await choosePlan((await createPlan(0)).id)).toBe("/billing/plans?status=changed");
    expect(await subscriptions(free.vendor.id)).toEqual(["payment_superseded", "active"]);
    expect((await notify(free.orderNumber, tradeNumber())).status).toBe(200);
    expect(await subscriptions(free.vendor.id)).toEqual(["payment_superseded", "active"]);
    expect(await workItems(free.vendor.id)).toMatchObject([{ eventId: `manual:plan-superseded:${free.old.id}`, status: OPEN }]);
  });

  // Choosing the same plan again is not another choice (A21-11 review MINOR-2).
  describe.each(arrivals)("when the same plan was chosen again (%s)", (_arrival, arrive) => {
    /** Plan A's first payment was closed, then the merchant chose plan A again; the second is still open. */
    async function samePlanTwice() {
      const first = await abandonedPlan(40 * MINUTE);
      await closeUnpaid(first.vendor.id, first.old.id);
      expect(await choosePlan(first.plan.id)).toContain("status=checkout");
      const second = (await payments(first.vendor.id)).find((row) => row.id !== first.old.id)!;
      return { ...first, second };
    }
    const planOf = async (vendorId: string) => (await db.vendorUsageLimit.findUnique({ where: { vendorId } }))?.billingPlanId;

    it.each([["still waits", false], ["was closed as well", true]])("activates the plan with the first payment while the second %s, and makes a later second payment a work item", async (_label, closed) => {
      const { vendor, plan, old, second } = await samePlanTwice();
      if (closed) await closeUnpaid(vendor.id, second.id);

      await arrive(vendor, old);
      expect(await statusOfPlan(vendor.id, plan.id)).toEqual(["active", "payment_superseded"]);
      expect(await db.vendorSubscription.findFirstOrThrow({ where: { vendorId: vendor.id, status: "active" } })).toMatchObject({ endedAt: null });
      expect(await planOf(vendor.id)).toBe(plan.id);
      expect(await workItems(vendor.id)).toEqual([]);

      await arrive(vendor, second);
      expect((await payment(second.id)).status).toBe("paid");
      expect(await statusOfPlan(vendor.id, plan.id)).toEqual(["active", "payment_superseded"]);
      expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:plan-superseded:${second.id}`, status: OPEN }]);
    });

    it("makes the first payment a work item when the second one was paid before it", async () => {
      const { vendor, plan, old, second } = await samePlanTwice();
      await arrive(vendor, second);
      expect(await statusOfPlan(vendor.id, plan.id)).toEqual(["payment_superseded", "active"]);

      await arrive(vendor, old);
      expect(await statusOfPlan(vendor.id, plan.id)).toEqual(["payment_superseded", "active"]);
      expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:plan-superseded:${old.id}`, status: OPEN }]);
    });

    it("never gives the plan for a second payment after the one that activated it was refunded", async () => {
      const { vendor, plan, old, second } = await samePlanTwice();
      await arrive(vendor, old);
      await processPaymentWebhook(PaymentWebhookPayload.parse({
        provider: "payuni", eventId: `refund-${randomUUID()}`, eventType: "refunded", vendorId: vendor.id,
        orderNumber: old.orderNumber, refundAmountCents: PRICE_CENTS, currency: "TWD",
      }));

      await arrive(vendor, second);
      expect(await statusOfPlan(vendor.id, plan.id)).toEqual(["payment_refunded", "payment_superseded"]);
      expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:plan-superseded:${second.id}`, status: OPEN }]);
    });

    it("makes the first payment a work item when another plan was chosen in between (A, B, A)", async () => {
      const { vendor, plan, old, planB, newer } = await closedThenOtherPlan();
      await closeUnpaid(vendor.id, newer.id);
      expect(await choosePlan(plan.id)).toContain("status=checkout");
      const last = (await payments(vendor.id)).find((row) => ![old.id, newer.id].includes(row.id))!;

      await arrive(vendor, old);
      expect(await statusOfPlan(vendor.id, plan.id)).toEqual(["payment_superseded", "pending_payment"]);
      expect(await statusOfPlan(vendor.id, planB.id)).toEqual(["payment_superseded"]);
      expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:plan-superseded:${old.id}`, status: OPEN }]);

      await arrive(vendor, last);
      expect(await statusOfPlan(vendor.id, plan.id)).toEqual(["payment_superseded", "active"]);
      expect(await workItems(vendor.id)).toHaveLength(1);
    });

    it("makes it a work item when the merchant went back to its current plan after choosing the other one twice", async () => {
      const vendor = await store();
      const [current, other] = [await createPlan(0), await createPlan()];
      await choosePlan(current.id);
      await db.vendorSubscription.updateMany({ where: { vendorId: vendor.id }, data: { createdAt: new Date(Date.now() - 24 * 60 * MINUTE) } });
      await choosePlan(other.id);
      const old = await age((await payments(vendor.id))[0]!.id, 40 * MINUTE);
      await closeUnpaid(vendor.id, old.id);
      await choosePlan(other.id);
      expect(await choosePlan(current.id)).toBe("/billing/plans?status=current");

      await arrive(vendor, old);
      expect(await statusOfPlan(vendor.id, other.id)).toEqual(["payment_superseded", "payment_superseded"]);
      expect(await planOf(vendor.id)).toBe(current.id);
      expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:plan-superseded:${old.id}`, status: OPEN }]);
    });
  });

  it("uses exactly one of two payments of the same plan that arrive at the same moment", async () => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan();
    await closeUnpaid(vendor.id, old.id);
    await choosePlan(plan.id);
    const second = (await payments(vendor.id)).find((row) => row.id !== old.id)!;
    const deliveries = [[orderNumber, tradeNumber()], [second.orderNumber!, tradeNumber()]] as const;
    const responses = await Promise.all(deliveries.map(([order, tradeNo]) => notify(order, tradeNo)));
    // PayUni delivers again whatever was not acknowledged.
    for (const [index, response] of responses.entries()) {
      if (response.status !== 200) expect((await notify(...deliveries[index]!)).status).toBe(200);
    }
    expect((await statusOfPlan(vendor.id, plan.id)).sort()).toEqual(["active", "payment_superseded"]);
    expect(await workItems(vendor.id)).toHaveLength(1);
  });

  it("covers selections stored before this rule, whatever became of the newer one", async () => {
    const { vendor, plan, old, newer } = await closedThenOtherPlan();
    await closeUnpaid(vendor.id, newer.id);
    await db.vendorSubscription.updateMany({ where: { vendorId: vendor.id, planId: plan.id }, data: { status: "payment_failed", endedAt: null } });

    expect((await notify(old.orderNumber!, tradeNumber())).status).toBe(200);

    expect(await subscriptions(vendor.id)).toEqual(["payment_superseded", "payment_failed"]);
    expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:plan-superseded:${old.id}`, status: OPEN }]);
  });

  it("never touches another store's selections, a paid or refunded plan, or the new selection", async () => {
    const other = await abandonedPlan();
    await closeUnpaid(other.vendor.id, other.old.id);
    const vendor = await store();
    const settled = await createPlan();
    const kept = [];
    for (const status of ["active", "ended", "payment_refunded"]) {
      kept.push(await db.vendorSubscription.create({
        data: { vendorId: vendor.id, planId: settled.id, paymentMode: "platform", status, createdAt: new Date(Date.now() - 60 * MINUTE) },
      }));
    }

    await choosePlan((await createPlan()).id);

    expect(await db.vendorSubscription.findMany({ where: { id: { in: kept.map((row) => row.id) } } })).toEqual(expect.arrayContaining(kept));
    expect((await subscriptions(vendor.id)).at(-1)).toBe("pending_payment");
    expect(await subscriptions(other.vendor.id)).toEqual(["payment_failed"]);
  });
});

describe("a capture that was cancelled at PayUni (F-2)", () => {
  const CANCELLED = { closeStatus: "3" };
  const close = (webhookEventId: string, reason: "provider_not_collected" | "other") =>
    closeManualReconciliationEvent({ webhookEventId, actorId: "synthetic-finance", reason, note: "授權已取消" });
  const openItem = async (vendorId: string) => {
    const open = (await workItems(vendorId)).filter((item) => item.status === OPEN);
    expect(open).toHaveLength(1);
    return open[0]!;
  };

  it("lets the merchant pay the invoice again once finance closed it as not collected, round after round", async () => {
    const { vendor, invoice, old } = await abandonedInvoice();
    let current = old;
    for (let round = 1; round <= 3; round += 1) {
      payuni.answers.set(current.orderNumber!, trade("1", CANCELLED));
      expect(await payInvoice(invoice.id)).toContain("error=manual_review");
      await close((await openItem(vendor.id)).id, "provider_not_collected");
      await minuteLater(current.id);

      expect(await payInvoice(invoice.id)).toContain("status=checkout");
      expect(await payment(current.id)).toMatchObject({ status: "expired", checkoutIdempotencyKey: null });
      const pending = (await payments(vendor.id)).filter((row) => row.status === "pending");
      expect(pending).toHaveLength(1);
      expect((await workItems(vendor.id)).map((item) => item.status)).not.toContain(OPEN);
      current = await age(pending[0]!.id, 20 * MINUTE);
    }
    expect(await payments(vendor.id)).toHaveLength(4);
  });

  it("does the same for a plan, also after an earlier close with another reason had put it back on the queue", async () => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan();
    payuni.answers.set(orderNumber, trade("1", CANCELLED));
    await choosePlan(plan.id);
    await close((await openItem(vendor.id)).id, "other");
    await minuteLater(old.id);
    expect(await choosePlan(plan.id)).toBe("/billing/plans?error=manual_review");

    await close((await openItem(vendor.id)).id, "provider_not_collected");
    await minuteLater(old.id);
    expect(await choosePlan(plan.id)).toContain("status=checkout");
    expect((await payment(old.id)).status).toBe("expired");
  });
});

describe("paying an invoice again (F-2)", () => {
  it("reuses the form for 15 minutes, then closes an order PayUni never had and starts a new one", async () => {
    const { vendor, invoice, old } = await abandonedInvoice(10 * MINUTE);
    expect(await payInvoice(invoice.id)).toContain(`transactionId=${old.id}`);
    expect(payuni.calls).toEqual([]);

    await age(old.id, 16 * MINUTE);
    const path = await payInvoice(invoice.id);

    const [closed, fresh] = await payments(vendor.id);
    expect(closed).toMatchObject({ id: old.id, status: "expired", checkoutIdempotencyKey: null });
    expect(fresh).toMatchObject({ status: "pending", grossAmountCents: PRICE_CENTS });
    expect(path).toContain(`transactionId=${fresh!.id}`);
  });

  it("books a lost payment and shows the invoice as paid", async () => {
    const { vendor, invoice, orderNumber } = await abandonedInvoice();
    payuni.answers.set(orderNumber, trade("1"));

    expect(await payInvoice(invoice.id)).toBe(`/billing/invoices/${invoice.id}?status=paid`);

    expect((await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).status).toBe("paid");
    expect(await payments(vendor.id)).toHaveLength(1);
  });

  it("replaces a payment made out for another amount instead of staying in conflict", async () => {
    const { vendor, invoice, orderNumber } = await abandonedInvoice(MINUTE);
    await db.invoice.update({ where: { id: invoice.id }, data: { totalCents: 120_000 } });

    expect(await payInvoice(invoice.id)).toContain("status=checkout");

    expect(payuni.calls).toEqual([orderNumber]);
    expect(await payments(vendor.id)).toMatchObject([{ status: "expired", grossAmountCents: PRICE_CENTS }, { status: "pending", grossAmountCents: 120_000 }]);
  });

  it("records an old-amount payment found by the query, and offers no second payment until finance settled it", async () => {
    const { vendor, invoice, old, orderNumber } = await abandonedInvoice();
    await db.invoice.update({ where: { id: invoice.id }, data: { totalCents: 120_000 } });
    payuni.answers.set(orderNumber, trade("1"));

    expect(await payInvoice(invoice.id)).toContain("status=paid");
    expect(await payInvoice(invoice.id)).toBe(`/billing/invoices/${invoice.id}?error=manual_review`);

    expect(await payments(vendor.id)).toMatchObject([{ id: old.id, status: "paid" }]);
    expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:invoice-payment:${old.id}`, status: OPEN }]);
  });

  it.each([
    ["waits", "8", "error=confirming"],
    ["starts over", "2", "status=checkout"],
  ])("%s for TradeStatus %s", async (_label, tradeStatus, expected) => {
    const { invoice, orderNumber } = await abandonedInvoice();
    payuni.answers.set(orderNumber, trade(tradeStatus));
    expect(await payInvoice(invoice.id)).toContain(expected);
  });

  it("creates one new payment when the merchant presses again while the first press waits for PayUni", async () => {
    const { vendor, invoice, old } = await abandonedInvoice();
    const second = pressDuringQuery(() => payInvoice(invoice.id));

    const first = await payInvoice(invoice.id);

    expect(second.path).toContain("error=confirming");
    expect(payuni.calls).toHaveLength(1);
    expect((await payment(old.id)).status).toBe("expired");
    const pending = (await payments(vendor.id)).filter((row) => row.status === "pending");
    expect(pending).toHaveLength(1);
    expect(first).toContain(`transactionId=${pending[0]!.id}`);
  });

  it("never has two open payments when two presses race for the database", async () => {
    const { vendor, invoice, old } = await abandonedInvoice();
    await settledPresses(() => payInvoice(invoice.id), old.id);

    expect(payuni.calls.length).toBeLessThanOrEqual(1);
    expect((await payments(vendor.id)).filter((row) => row.status === "pending")).toHaveLength(1);
  });

  it("does not find another vendor's invoice", async () => {
    const { invoice } = await abandonedInvoice();
    await store();
    expect(await payInvoice(invoice.id)).toBe("/billing/invoices?error=invalid_invoice");
    expect(payuni.calls).toEqual([]);
  });
});

describe("the pending-payment job closes merchant checkouts nobody paid (F-2)", () => {
  /** The job scans the whole database; only this payment's outcome is asserted. */
  const runJob = () => runPendingPaymentReconciliation();
  const row = (transactionId: string) => db.paymentPendingReconciliation.findFirst({ where: { paymentTransactionId: transactionId } });

  it("closes a plan checkout PayUni reports as expired", async () => {
    const { vendor, old, orderNumber } = await abandonedPlan(30 * MINUTE);
    payuni.answers.set(orderNumber, trade("4"));

    await runJob();

    expect(await payment(old.id)).toMatchObject({ status: "expired", checkoutIdempotencyKey: null });
    expect(await subscriptions(vendor.id)).toEqual(["payment_failed"]);
    expect(await row(old.id)).toMatchObject({ status: "closed", lastOutcome: "provider_expired" });
  });

  it("closes an invoice checkout after the last not-found answer, not before", async () => {
    const { vendor, old } = await abandonedInvoice(30 * MINUTE);
    await db.paymentPendingReconciliation.create({
      data: { vendorId: vendor.id, paymentTransactionId: old.id, providerName: "payuni", attempts: 8, nextQueryAt: new Date(Date.now() - MINUTE) },
    });
    await runJob();
    expect((await payment(old.id)).status).toBe("pending");

    await db.paymentPendingReconciliation.updateMany({ where: { paymentTransactionId: old.id }, data: { nextQueryAt: new Date(Date.now() - MINUTE) } });
    await runJob();
    expect((await payment(old.id)).status).toBe("expired");
    expect(await row(old.id)).toMatchObject({ status: "closed", lastOutcome: "not_found" });
  });

  it("closes one that left the scan window without ever being seen at PayUni", async () => {
    const { vendor, old } = await abandonedPlan(4 * 24 * 60 * MINUTE);
    await db.paymentPendingReconciliation.create({
      data: { vendorId: vendor.id, paymentTransactionId: old.id, providerName: "payuni", attempts: 3, lastOutcome: "not_found", nextQueryAt: new Date(Date.now() - MINUTE) },
    });

    await runJob();

    expect((await payment(old.id)).status).toBe("expired");
    expect((await row(old.id))?.status).toBe("closed");
  });

  it("opens no work item for a payment older than the scan window that the merchant's retry already closed", async () => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan(4 * 24 * 60 * MINUTE);
    payuni.answers.set(orderNumber, trade("9"));
    expect(await choosePlan(plan.id)).toContain("status=checkout");
    expect((await payment(old.id)).status).toBe("expired");

    await runJob();

    expect(await workItems(vendor.id)).toEqual([]);
    expect(await row(old.id)).toMatchObject({ status: "closed", lastOutcome: "provider_pending", providerTradeSeen: true });
  });

  it("finds the money of an order the merchant already replaced", async () => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan();
    await choosePlan(plan.id);
    expect((await payment(old.id)).status).toBe("expired");
    payuni.answers.set(orderNumber, trade("1"));
    await db.paymentPendingReconciliation.updateMany({ where: { paymentTransactionId: old.id }, data: { nextQueryAt: new Date(Date.now() - MINUTE) } });

    await runJob();

    expect((await payment(old.id)).status).toBe("paid");
    expect(await subscriptions(vendor.id)).toEqual(["active", "payment_superseded"]);
    expect(await workItems(vendor.id)).toEqual([]);
  });

  it("keeps asking about an order PayUni still called unpaid when the merchant closed it within three days", async () => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan(61 * MINUTE);
    const answer = trade("9");
    payuni.answers.set(orderNumber, answer);
    expect(await choosePlan(plan.id)).toContain("status=checkout");
    expect((await payment(old.id)).status).toBe("expired");
    expect(await row(old.id)).toMatchObject({ status: "active", lastOutcome: "provider_pending", providerTradeSeen: true });

    // The buyer paid on the old page after all, and the notification was lost.
    payuni.answers.set(orderNumber, { ...answer, tradeStatus: "1" });
    await db.paymentPendingReconciliation.updateMany({ where: { paymentTransactionId: old.id }, data: { nextQueryAt: new Date(Date.now() - MINUTE) } });
    await runJob();

    expect(await payment(old.id)).toMatchObject({ status: "paid", providerTradeNo: answer.tradeNo });
    expect(await subscriptions(vendor.id)).toEqual(["active", "payment_superseded"]);
    expect(await workItems(vendor.id)).toEqual([]);
  });

  it("leaves a buyer order with a stock reservation exactly as before", async () => {
    const vendor = await store();
    const product = await db.product.create({
      data: { vendorId: vendor.id, name: "保留庫存商品", slug: `hold-${randomUUID()}`, priceCents: 2_000, currency: "TWD", inventory: 5, isActive: true, fulfillmentTypeConfirmed: true },
    });
    const orderNumber = generatePaymentOrderNumber();
    const checkoutIdempotencyKey = randomUUID();
    const transaction = await createReservedPaymentTransaction({
      vendorId: vendor.id, productId: product.id, checkoutIdempotencyKey,
      transactionData: {
        vendorId: vendor.id, checkoutIdempotencyKey, providerName: "payuni", orderNumber, paymentMode: "platform",
        grossAmountCents: 2_000, netAmountCents: 2_000, currency: "TWD", status: "pending", metadata: { productId: product.id },
      },
      createCommerceOrder: async (tx, created) => {
        await createCommerceOrderForCheckout(tx, {
          vendorId: vendor.id, productId: product.id, orderNumber, checkoutIdempotencyKey, paymentTransactionId: created.id,
          totalAmountCents: 2_000, currency: "TWD", buyer: { name: "合成買家", email: `buyer-${randomUUID()}@example.test`, phone: "0912345678" }, shipping: null,
        });
      },
    });
    await age(transaction.id, 30 * MINUTE);
    payuni.answers.set(orderNumber, trade("4", { amountCents: 2_000 }));

    await runJob();

    expect(await payment(transaction.id)).toMatchObject({ status: "pending", checkoutIdempotencyKey });
    expect(await row(transaction.id)).toMatchObject({ status: "closed", lastOutcome: "provider_expired" });
    expect(await closeUnpaidPlatformPayment(db, { vendorId: vendor.id, transactionId: transaction.id, reason: "provider_expired", actor: { label: "x" } })).toBe("unchanged");
  });
});

// The closed-beta plan is given by the platform and is not a choice of the
// vendor, so it never makes a payment the vendor already started unusable.
describe("a plan payment in progress when the platform applies the beta plan (A21-05)", () => {
  /** A left plan checkout, after which an administrator gave the store the beta plan. */
  async function checkoutThenBeta(beforeBeta?: (vendorId: string, transactionId: string) => Promise<unknown>) {
    const checkout = await abandonedPlan();
    await beforeBeta?.(checkout.vendor.id, checkout.old.id);
    await expect(applyBetaPlan(db, { vendorId: checkout.vendor.id, actorUserId: "synthetic-platform-admin" })).resolves.toMatchObject({ status: "applied" });
    return checkout;
  }
  const closeUnpaid = (vendorId: string, transactionId: string) =>
    closeUnpaidPlatformPayment(db, { vendorId, transactionId, reason: "provider_not_found", actor: { label: "synthetic" } });
  const planStates = async (vendorId: string) => (await db.vendorSubscription.findMany({
    where: { vendorId }, orderBy: { createdAt: "asc" }, include: { plan: { select: { code: true } } },
  })).map((row) => [row.plan.code, row.status]);

  const paidBy = [
    ["the payment notification", async ({ orderNumber }: { orderNumber: string }) => {
      expect((await notify(orderNumber, tradeNumber())).status).toBe(200);
    }],
    ["the merchant's retry", async ({ orderNumber, plan }: { orderNumber: string; plan: { id: string } }) => {
      payuni.answers.set(orderNumber, trade("1"));
      expect(await choosePlan(plan.id)).toBe("/billing/plans?status=paid");
    }],
    ["the reconciliation job", async ({ orderNumber }: { orderNumber: string }) => {
      payuni.answers.set(orderNumber, trade("1"));
      await runPendingPaymentReconciliation();
    }],
  ] as const;

  it.each(paidBy)("activates the paid plan and replaces the beta plan (%s)", async (_label, pay) => {
    const checkout = await checkoutThenBeta();
    const { vendor, plan, old } = checkout;
    expect(await planStates(vendor.id)).toEqual([[plan.code, "pending_payment"], [BETA_PLAN_CODE, "active"]]);

    await pay(checkout);

    expect((await payment(old.id)).status).toBe("paid");
    expect(await planStates(vendor.id)).toEqual([[plan.code, "active"], [BETA_PLAN_CODE, "ended"]]);
    expect(await db.vendorUsageLimit.findUniqueOrThrow({ where: { vendorId: vendor.id } })).toMatchObject({ billingPlanId: plan.id, entitlementStatus: "active", streamMinutesLimit: 60 });
    expect(await workItems(vendor.id)).toEqual([]);
  });

  it("activates the paid plan also when its order was closed as unpaid before", async () => {
    const { vendor, plan, orderNumber } = await checkoutThenBeta(closeUnpaid);
    expect(await planStates(vendor.id)).toEqual([[plan.code, "payment_failed"], [BETA_PLAN_CODE, "active"]]);

    expect((await notify(orderNumber, tradeNumber())).status).toBe(200);

    expect(await planStates(vendor.id)).toEqual([[plan.code, "active"], [BETA_PLAN_CODE, "ended"]]);
    expect(await workItems(vendor.id)).toEqual([]);
  });

  it("still opens a work item when the vendor itself chose another plan since", async () => {
    const { vendor, plan, old, orderNumber } = await checkoutThenBeta(closeUnpaid);
    const other = await createPlan();
    expect(await choosePlan(other.id)).toContain("status=checkout");

    expect((await notify(orderNumber, tradeNumber())).status).toBe(200);

    expect(await planStates(vendor.id)).toEqual([[plan.code, "payment_superseded"], [BETA_PLAN_CODE, "active"], [other.code, "pending_payment"]]);
    expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:plan-superseded:${old.id}`, status: OPEN }]);
  });

  it("cannot be chosen as the current plan, so it never supersedes the started payment", async () => {
    const { vendor, plan, old } = await checkoutThenBeta();
    const beta = await db.billingPlan.findUniqueOrThrow({ where: { code: BETA_PLAN_CODE } });

    expect(await choosePlan(beta.id)).toBe("/billing/plans?error=unavailable");

    expect(await planStates(vendor.id)).toEqual([[plan.code, "pending_payment"], [BETA_PLAN_CODE, "active"]]);
    expect((await payment(old.id)).status).toBe("pending");
  });
});
