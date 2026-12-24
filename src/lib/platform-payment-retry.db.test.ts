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
import { createCommerceOrderForCheckout } from "@/lib/commerce-orders";
import { getDb } from "@/lib/db";
import { createReservedPaymentTransaction } from "@/lib/inventory-reservations";
import { generatePaymentOrderNumber } from "@/lib/payment-order-number";
import { runPendingPaymentReconciliation } from "@/lib/payment-pending-reconciliation";
import { getPaymentProvider } from "@/lib/payment-providers";
import { closeManualReconciliationEvent } from "@/lib/payment-webhook-manual-reconciliation-close";
import { resolveStalePlatformPayment } from "@/lib/platform-payment-retry";
import { closeUnpaidPlatformPayment } from "@/lib/unpaid-platform-payment-close";
import { createSyntheticPayUniQuery, payUniNotify, SYNTHETIC_PAYUNI_ENV } from "@/test/payuni-synthetic";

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
const tradeNumber = () => `RP${randomUUID().replaceAll("-", "").slice(0, 18)}`;
const trade = (tradeStatus: string, extra: { amountCents?: number; tradeNo?: string; dataSource?: "A" | "B"; paymentType?: string } = {}) =>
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

describe("paying for a plan again (F-2)", () => {
  it("hands out the same form for 15 minutes without asking PayUni", async () => {
    const { vendor, plan, old } = await abandonedPlan(10 * MINUTE);

    expect(await choosePlan(plan.id)).toContain(`transactionId=${old.id}`);

    expect(payuni.calls).toEqual([]);
    expect(await payments(vendor.id)).toHaveLength(1);
  });

  it("closes an order PayUni never had and starts a new one; the old page's late payment becomes a work item", async () => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan();

    const path = await choosePlan(plan.id);

    expect(payuni.calls).toEqual([orderNumber]);
    const [closed, fresh] = await payments(vendor.id);
    expect(closed).toMatchObject({ id: old.id, status: "expired", checkoutIdempotencyKey: null });
    expect(fresh).toMatchObject({ status: "pending", checkoutIdempotencyKey: `platform-plan:v1:${vendor.id}:${plan.id}` });
    expect(fresh!.orderNumber).not.toBe(orderNumber);
    expect(path).toContain(`transactionId=${fresh!.id}`);
    expect(await subscriptions(vendor.id)).toEqual(["payment_failed", "pending_payment"]);
    expect(await db.auditLog.findMany({ where: { vendorId: vendor.id, action: "platform_payment_closed_unpaid" } })).toMatchObject([{ targetId: old.id, actorLabel: "owner" }]);

    expect((await notify(orderNumber, tradeNumber())).status).toBe(200);
    expect((await payment(old.id)).status).toBe("paid");
    expect(await subscriptions(vendor.id)).toEqual(["payment_superseded", "pending_payment"]);
    expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:plan-superseded:${old.id}`, status: OPEN }]);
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
    expect(await subscriptions(vendor.id)).toEqual(["payment_failed", "pending_payment"]);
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

  it("creates one new payment when the merchant presses twice at once", async () => {
    const { vendor, plan, old } = await abandonedPlan();

    const paths = await Promise.all([choosePlan(plan.id), choosePlan(plan.id)]);

    expect(payuni.calls).toHaveLength(1);
    expect((await payments(vendor.id)).filter((row) => row.status === "pending")).toHaveLength(1);
    expect((await payment(old.id)).status).toBe("expired");
    expect(paths.some((path) => path.includes("status=checkout"))).toBe(true);
    // The other press may see the new checkout, or be told to wait; it never gets the old form.
    expect(paths.every((path) => !path.includes(old.id))).toBe(true);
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

  it("creates one new payment when the merchant presses twice at once", async () => {
    const { vendor, invoice } = await abandonedInvoice();
    await Promise.all([payInvoice(invoice.id), payInvoice(invoice.id)]);
    expect(payuni.calls).toHaveLength(1);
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

  it("finds the money of an order the merchant already replaced", async () => {
    const { vendor, plan, old, orderNumber } = await abandonedPlan();
    await choosePlan(plan.id);
    expect((await payment(old.id)).status).toBe("expired");
    payuni.answers.set(orderNumber, trade("1"));
    await db.paymentPendingReconciliation.updateMany({ where: { paymentTransactionId: old.id }, data: { nextQueryAt: new Date(Date.now() - MINUTE) } });

    await runJob();

    expect((await payment(old.id)).status).toBe("paid");
    expect(await workItems(vendor.id)).toMatchObject([{ eventId: `manual:plan-superseded:${old.id}`, status: OPEN }]);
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
