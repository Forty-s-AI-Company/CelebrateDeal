import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { getDb } from "./db";
import { PaymentWebhookPayload, processPaymentWebhook } from "./payment-webhooks";
import { accruePlatformReferralRenewalCommission } from "./platform-referral-commission";
import { syncPlatformReferralPayoutsForMonth, voidPlatformReferralPayout } from "./platform-referral-payout";
import { getOrCreateSelfServePlatformReferralCode, loadPlatformReferralDashboard } from "./platform-referral-self-serve";

// Platform referral step 2 (owner decision 2026-12): a referred vendor's paid
// monthly invoices earn its referrer a renewal commission on the monthly fee.
// Every payment here runs through the real payment webhook against PostgreSQL;
// only the provider is the local demo provider (no money moves).

const db = getDb();
const userIds: string[] = [];
const vendorIds: string[] = [];
const planIds: string[] = [];

const PLAN_PRICE_CENTS = 100_000; // NT$1,000 a month
const RATE_BPS = 2000; // the self-serve rate, 20%

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "platform-referral-renewal-test-secret-longer-than-thirty-two-bytes");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const users = userIds.splice(0);
  const vendors = vendorIds.splice(0);
  const plans = planIds.splice(0);
  await db.platformReferralCommission.deleteMany({ where: { OR: [{ ownerUserId: { in: users } }, { vendorId: { in: vendors } }] } });
  await db.platformReferralPayout.deleteMany({ where: { ownerUserId: { in: users } } });
  await db.platformReferralAttribution.deleteMany({ where: { OR: [{ ownerUserId: { in: users } }, { subscription: { vendorId: { in: vendors } } }] } });
  await db.platformReferralClick.deleteMany({ where: { referralCode: { ownerUserId: { in: users } } } });
  await db.platformReferralCode.deleteMany({ where: { ownerUserId: { in: users } } });
  await db.vendorMember.deleteMany({ where: { vendorId: { in: vendors } } });
  // Refund accounting rows are append-only and can keep a vendor alive; the
  // disposable test schema is dropped as a whole, like payment-webhooks.test.ts.
  try {
    await db.vendor.deleteMany({ where: { id: { in: vendors } } });
    await db.billingPlan.deleteMany({ where: { id: { in: plans } } });
    await db.user.deleteMany({ where: { id: { in: users } } });
  } catch (error) {
    if (!(error instanceof Error) || !/append-only|foreign key constraint|RESTRICT setting/i.test(error.message)) throw error;
  }
});

async function createUser(label: string) {
  const suffix = randomUUID();
  const user = await db.user.create({ data: { name: `Renewal ${label} ${suffix}`, email: `renewal-${label}-${suffix}@example.test`, passwordHash: "synthetic" } });
  userIds.push(user.id);
  return user;
}

async function createReferrer(label = "referrer") {
  const user = await createUser(label);
  const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: user.id });
  expect(code.commissionRateBps).toBe(RATE_BPS);
  return { user, code };
}

/**
 * A vendor that chose a paid plan through `referrer`'s link (attribution
 * captured at plan selection) and paid for it on `paidAt`: the first payment.
 */
async function referredVendorWithFirstPayment(referrer: Awaited<ReturnType<typeof createReferrer>>, paidAt: string) {
  const owner = await createUser("vendor-owner");
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `Renewal vendor ${suffix}`, slug: `renewal-${suffix}`, email: `renewal-vendor-${suffix}@example.test` } });
  vendorIds.push(vendor.id);
  await db.vendorMember.create({ data: { vendorId: vendor.id, userId: owner.id, role: "owner", status: "active" } });
  const plan = await db.billingPlan.create({ data: { code: `renewal-${suffix}`, name: "Renewal plan", monthlyPriceCents: PLAN_PRICE_CENTS } });
  planIds.push(plan.id);
  const subscription = await db.vendorSubscription.create({ data: { vendorId: vendor.id, planId: plan.id, paymentMode: "platform", status: "pending_payment" } });
  const click = await db.platformReferralClick.create({
    data: { referralCodeId: referrer.code.id, visitorId: randomUUID(), landingPath: "/billing/plans", expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
  });
  await db.platformReferralAttribution.create({
    data: {
      referralCodeId: referrer.code.id, clickId: click.id, subscriptionId: subscription.id, ownerUserId: referrer.user.id,
      codeSnapshot: referrer.code.code, commissionRateBpsSnapshot: referrer.code.commissionRateBps,
    },
  });
  const orderNumber = `PLAN-${suffix}`;
  await db.paymentTransaction.create({
    data: {
      vendorId: vendor.id, providerName: "demo", orderNumber, paymentMode: "platform", purpose: "platform_subscription",
      grossAmountCents: PLAN_PRICE_CENTS, netAmountCents: PLAN_PRICE_CENTS, currency: "TWD", status: "pending",
      metadata: { billingPurpose: "platform_subscription_checkout", platformSubscriptionId: subscription.id, billingPlanId: plan.id },
    },
  });
  await paid(vendor.id, orderNumber, PLAN_PRICE_CENTS, paidAt);
  const firstPayment = await db.platformReferralCommission.findFirstOrThrow({ where: { vendorId: vendor.id, kind: "first_payment" } });
  expect(firstPayment).toMatchObject({ ownerUserId: referrer.user.id, commissionAmountCents: 20_000, serviceMonthKey: paidAt.slice(0, 7) });
  return { vendor, owner, subscription, orderNumber, firstPayment };
}

async function issueInvoice(vendorId: string, monthKey: string, monthlyFeeCents: number, otherFeesCents = 0) {
  return db.invoice.create({
    data: {
      vendorId, monthKey, invoiceNumber: `INV-${randomUUID()}`, monthlyFeeCents, overflowFeeCents: otherFeesCents,
      subtotalCents: monthlyFeeCents + otherFeesCents, totalCents: monthlyFeeCents + otherFeesCents, status: "issued",
    },
  });
}

/** A server-created invoice checkout, as startInvoicePaymentCheckout stores it. */
async function invoiceCheckout(vendorId: string, invoice: { id: string; totalCents: number }) {
  const orderNumber = `INVOICE-${randomUUID()}`;
  const transaction = await db.paymentTransaction.create({
    data: {
      vendorId, providerName: "demo", orderNumber, paymentMode: "platform", purpose: "invoice_payment",
      grossAmountCents: invoice.totalCents, netAmountCents: invoice.totalCents, currency: "TWD", status: "pending",
      metadata: { billingPurpose: "invoice_payment", invoiceId: invoice.id },
    },
  });
  return { orderNumber, transaction };
}

function paid(vendorId: string, orderNumber: string, grossAmountCents: number, occurredAt: string, eventId = `evt-paid-${randomUUID()}`) {
  return processPaymentWebhook(PaymentWebhookPayload.parse({
    provider: "demo", eventId, eventType: "paid", vendorId, orderNumber, grossAmountCents, currency: "TWD", occurredAt,
  }));
}

function refund(vendorId: string, orderNumber: string, refundAmountCents: number, full: boolean) {
  return processPaymentWebhook(PaymentWebhookPayload.parse({
    provider: "demo", eventId: `evt-refund-${randomUUID()}`, eventType: full ? "refunded" : "partially_refunded",
    vendorId, orderNumber, refundAmountCents, currency: "TWD",
  }));
}

async function payInvoice(vendorId: string, invoice: { id: string; totalCents: number }, occurredAt: string) {
  const checkout = await invoiceCheckout(vendorId, invoice);
  await paid(vendorId, checkout.orderNumber, invoice.totalCents, occurredAt);
  return checkout;
}

function renewals(vendorId: string) {
  return db.platformReferralCommission.findMany({
    where: { vendorId, kind: "renewal" },
    orderBy: { serviceMonthKey: "asc" },
    include: { ledgerEntries: true },
  });
}

function balance(entries: { amountCents: number }[]) {
  return entries.reduce((sum, entry) => sum + entry.amountCents, 0);
}

describe("platform referral renewal commission (PostgreSQL)", () => {
  it("earns one renewal per paid monthly invoice on the monthly fee only, at the first payment's rate", async () => {
    const referrer = await createReferrer();
    const { vendor, subscription, firstPayment } = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");
    // A later rate change on the code does not change what this referral earns.
    await db.platformReferralCode.update({ where: { id: referrer.code.id }, data: { commissionRateBps: 3000 } });

    const january = await issueInvoice(vendor.id, "2027-01", PLAN_PRICE_CENTS, 30_000);
    const february = await issueInvoice(vendor.id, "2027-02", PLAN_PRICE_CENTS, 0);
    const januaryPayment = await payInvoice(vendor.id, january, "2027-02-05T03:00:00.000Z");
    await payInvoice(vendor.id, february, "2027-03-05T03:00:00.000Z");

    const rows = await renewals(vendor.id);
    expect(rows.map((row) => ({
      invoiceId: row.invoiceId, serviceMonthKey: row.serviceMonthKey, monthKey: row.monthKey, grossAmountCents: row.grossAmountCents,
      paidAmountCents: row.paidAmountCents, commissionRateBpsSnapshot: row.commissionRateBpsSnapshot, commissionAmountCents: row.commissionAmountCents,
      ownerUserId: row.ownerUserId, codeSnapshot: row.codeSnapshot, subscriptionId: row.subscriptionId, status: row.status, balance: balance(row.ledgerEntries),
    }))).toEqual([
      {
        invoiceId: january.id, serviceMonthKey: "2027-01", monthKey: "2027-02", grossAmountCents: PLAN_PRICE_CENTS, paidAmountCents: 130_000,
        commissionRateBpsSnapshot: RATE_BPS, commissionAmountCents: 20_000, ownerUserId: referrer.user.id, codeSnapshot: referrer.code.code,
        subscriptionId: subscription.id, status: "pending", balance: 20_000,
      },
      {
        invoiceId: february.id, serviceMonthKey: "2027-02", monthKey: "2027-03", grossAmountCents: PLAN_PRICE_CENTS, paidAmountCents: PLAN_PRICE_CENTS,
        commissionRateBpsSnapshot: RATE_BPS, commissionAmountCents: 20_000, ownerUserId: referrer.user.id, codeSnapshot: referrer.code.code,
        subscriptionId: subscription.id, status: "pending", balance: 20_000,
      },
    ]);
    expect(rows[0]?.paymentTransactionId).toBe(januaryPayment.transaction.id);
    // The first payment is untouched.
    await expect(db.platformReferralCommission.findUniqueOrThrow({ where: { id: firstPayment.id } })).resolves.toMatchObject({ status: "pending", commissionAmountCents: 20_000 });
  });

  it("earns nothing for an invoice whose monthly fee is 0", async () => {
    const referrer = await createReferrer();
    const { vendor } = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");
    const overageOnly = await issueInvoice(vendor.id, "2027-01", 0, 40_000);
    await payInvoice(vendor.id, overageOnly, "2027-02-05T03:00:00.000Z");
    expect(await renewals(vendor.id)).toEqual([]);
  });

  it("allows one commission per vendor and service month: the first month's invoice (M-1) and a duplicate invoice earn nothing", async () => {
    const referrer = await createReferrer();
    const { vendor } = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");

    // M-1: the plan checkout already collected December's fee, and December's invoice collects it again.
    const december = await issueInvoice(vendor.id, "2026-12", PLAN_PRICE_CENTS);
    await payInvoice(vendor.id, december, "2027-01-05T03:00:00.000Z");
    expect(await renewals(vendor.id)).toEqual([]);
    await expect(db.invoice.findUniqueOrThrow({ where: { id: december.id } })).resolves.toMatchObject({ status: "paid" });

    // Two invoices for the same month (e.g. one re-issued): only the first paid one earns.
    const january = await issueInvoice(vendor.id, "2027-01", PLAN_PRICE_CENTS);
    const januaryAgain = await issueInvoice(vendor.id, "2027-01", PLAN_PRICE_CENTS);
    await payInvoice(vendor.id, january, "2027-02-05T03:00:00.000Z");
    await payInvoice(vendor.id, januaryAgain, "2027-02-06T03:00:00.000Z");
    const rows = await renewals(vendor.id);
    expect(rows.map((row) => [row.invoiceId, row.serviceMonthKey])).toEqual([[january.id, "2027-01"]]);

    // An invoice for a month before the referral earns nothing either.
    const november = await issueInvoice(vendor.id, "2026-11", PLAN_PRICE_CENTS);
    await payInvoice(vendor.id, november, "2027-02-07T03:00:00.000Z");
    expect(await renewals(vendor.id)).toHaveLength(1);

    // The database refuses a second commission for the same vendor and month even if the code forgot to check.
    const payment = await invoiceCheckout(vendor.id, januaryAgain);
    const template = rows[0]!;
    await expect(db.platformReferralCommission.create({
      data: {
        ownerUserId: template.ownerUserId, vendorId: vendor.id, subscriptionId: template.subscriptionId, paymentTransactionId: payment.transaction.id,
        kind: "renewal", invoiceId: januaryAgain.id, codeSnapshot: template.codeSnapshot, commissionRateBpsSnapshot: RATE_BPS,
        grossAmountCents: PLAN_PRICE_CENTS, paidAmountCents: PLAN_PRICE_CENTS, commissionAmountCents: 20_000, currency: "TWD",
        monthKey: "2027-02", serviceMonthKey: "2027-01",
      },
    })).rejects.toMatchObject({ code: "P2002" });
  });

  it("does not add a commission when the paid callback is repeated or the same invoice is paid twice", async () => {
    const referrer = await createReferrer();
    const { vendor } = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");
    const january = await issueInvoice(vendor.id, "2027-01", PLAN_PRICE_CENTS);
    const checkout = await invoiceCheckout(vendor.id, january);
    const eventId = `evt-repeat-${randomUUID()}`;

    await paid(vendor.id, checkout.orderNumber, january.totalCents, "2027-02-05T03:00:00.000Z", eventId);
    await paid(vendor.id, checkout.orderNumber, january.totalCents, "2027-02-05T03:00:00.000Z", eventId);
    await paid(vendor.id, checkout.orderNumber, january.totalCents, "2027-02-05T04:00:00.000Z");
    // A second checkout of the same invoice is paid too (double charge): still one commission.
    await payInvoice(vendor.id, january, "2027-02-06T03:00:00.000Z");

    const rows = await renewals(vendor.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.paymentTransactionId).toBe(checkout.transaction.id);
    expect(rows[0]?.ledgerEntries).toHaveLength(1);

    // The database refuses a second renewal for the same invoice.
    const second = await invoiceCheckout(vendor.id, january);
    await expect(db.platformReferralCommission.create({
      data: {
        ownerUserId: referrer.user.id, vendorId: vendor.id, subscriptionId: rows[0]!.subscriptionId, paymentTransactionId: second.transaction.id,
        kind: "renewal", invoiceId: january.id, codeSnapshot: referrer.code.code, commissionRateBpsSnapshot: RATE_BPS,
        grossAmountCents: PLAN_PRICE_CENTS, paidAmountCents: PLAN_PRICE_CENTS, commissionAmountCents: 20_000, currency: "TWD",
        monthKey: "2027-02", serviceMonthKey: "2099-01",
      },
    })).rejects.toMatchObject({ code: "P2002" });
  });

  it("records one commission when two payments of the same invoice are processed at the same time", async () => {
    const referrer = await createReferrer();
    const { vendor } = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");
    const january = await issueInvoice(vendor.id, "2027-01", PLAN_PRICE_CENTS);
    const first = await invoiceCheckout(vendor.id, january);
    const second = await invoiceCheckout(vendor.id, january);

    const results = await Promise.allSettled([
      paid(vendor.id, first.orderNumber, january.totalCents, "2027-02-05T03:00:00.000Z"),
      paid(vendor.id, second.orderNumber, january.totalCents, "2027-02-05T03:00:00.000Z"),
    ]);

    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    const rows = await renewals(vendor.id);
    expect(rows).toHaveLength(1);
    expect([first.transaction.id, second.transaction.id]).toContain(rows[0]?.paymentTransactionId);
    expect(await db.platformReferralCommissionLedgerEntry.count({ where: { commission: { vendorId: vendor.id, kind: "renewal" } } })).toBe(1);
  });

  it("reverses a partial refund in proportion to what the invoice payment collected, and a full refund voids only that month", async () => {
    const referrer = await createReferrer();
    const { vendor, firstPayment } = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");
    // Monthly fee NT$1,000 plus NT$500 overage: commission NT$200 on the fee only.
    const january = await issueInvoice(vendor.id, "2027-01", PLAN_PRICE_CENTS, 50_000);
    const february = await issueInvoice(vendor.id, "2027-02", PLAN_PRICE_CENTS);
    const januaryPayment = await payInvoice(vendor.id, january, "2027-02-05T03:00:00.000Z");
    await payInvoice(vendor.id, february, "2027-03-05T03:00:00.000Z");

    // Half of the NT$1,500 paid is refunded: half the commission (NT$100), not 75% (750 / 1,000).
    await refund(vendor.id, januaryPayment.orderNumber, 75_000, false);
    let [jan, feb] = await renewals(vendor.id);
    expect(balance(jan!.ledgerEntries)).toBe(10_000);
    expect(jan!.status).toBe("pending");

    await refund(vendor.id, januaryPayment.orderNumber, 75_000, true);
    [jan, feb] = await renewals(vendor.id);
    expect(jan).toMatchObject({ status: "void", serviceMonthKey: "2027-01" });
    expect(balance(jan!.ledgerEntries)).toBe(0);
    // February and the first payment are unaffected.
    expect(feb).toMatchObject({ status: "pending", serviceMonthKey: "2027-02" });
    expect(balance(feb!.ledgerEntries)).toBe(20_000);
    const first = await db.platformReferralCommission.findUniqueOrThrow({ where: { id: firstPayment.id }, include: { ledgerEntries: true } });
    expect(first.status).toBe("pending");
    expect(balance(first.ledgerEntries)).toBe(20_000);

    // March is paid normally after a refunded month.
    const march = await issueInvoice(vendor.id, "2027-03", PLAN_PRICE_CENTS);
    await payInvoice(vendor.id, march, "2027-04-05T03:00:00.000Z");
    expect((await renewals(vendor.id)).map((row) => [row.serviceMonthKey, row.status])).toEqual([
      ["2027-01", "void"], ["2027-02", "pending"], ["2027-03", "pending"],
    ]);
  });

  it("voids only the disputed month when a chargeback on a renewal is lost", async () => {
    const referrer = await createReferrer();
    const { vendor, firstPayment } = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");
    const january = await issueInvoice(vendor.id, "2027-01", PLAN_PRICE_CENTS);
    const payment = await payInvoice(vendor.id, january, "2027-02-05T03:00:00.000Z");
    for (const eventType of ["dispute_opened", "dispute_lost"] as const) {
      await processPaymentWebhook(PaymentWebhookPayload.parse({
        provider: "demo", eventId: `evt-${eventType}-${randomUUID()}`, eventType, vendorId: vendor.id,
        orderNumber: payment.orderNumber, currency: "TWD", disputeCaseId: `case-${payment.transaction.id}`,
      }));
    }
    const [jan] = await renewals(vendor.id);
    expect(jan).toMatchObject({ status: "void" });
    expect(balance(jan!.ledgerEntries)).toBe(0);
    await expect(db.platformReferralCommission.findUniqueOrThrow({ where: { id: firstPayment.id } })).resolves.toMatchObject({ status: "pending" });
  });

  it("stops renewals once the first payment was fully refunded", async () => {
    const referrer = await createReferrer();
    const { vendor, orderNumber, firstPayment } = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");
    const january = await issueInvoice(vendor.id, "2027-01", PLAN_PRICE_CENTS);
    await payInvoice(vendor.id, january, "2027-02-05T03:00:00.000Z");

    await refund(vendor.id, orderNumber, PLAN_PRICE_CENTS, true);
    await expect(db.platformReferralCommission.findUniqueOrThrow({ where: { id: firstPayment.id } })).resolves.toMatchObject({ status: "void" });

    const february = await issueInvoice(vendor.id, "2027-02", PLAN_PRICE_CENTS);
    await payInvoice(vendor.id, february, "2027-03-05T03:00:00.000Z");
    // January's renewal stays; February earns nothing.
    expect((await renewals(vendor.id)).map((row) => [row.serviceMonthKey, row.status])).toEqual([["2027-01", "pending"]]);
  });

  it("stops renewals once partial refunds of the first payment reverse its whole commission (review MINOR-2)", async () => {
    const referrer = await createReferrer();
    const { vendor, orderNumber, firstPayment } = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");
    const january = await issueInvoice(vendor.id, "2027-01", PLAN_PRICE_CENTS);
    await payInvoice(vendor.id, january, "2027-02-05T03:00:00.000Z");

    // Partial refunds of all but NT$0.01: the webhook refuses a partial refund that
    // exhausts the payment, so no full-refund event arrives and the commission is
    // not void, yet NT$80 + NT$120 (NT$119.998 rounded) reverse its whole NT$200.
    await refund(vendor.id, orderNumber, 40_000, false);
    await refund(vendor.id, orderNumber, 59_999, false);
    const first = await db.platformReferralCommission.findUniqueOrThrow({ where: { id: firstPayment.id }, include: { ledgerEntries: true } });
    expect(first.status).toBe("pending");
    expect(balance(first.ledgerEntries)).toBe(0);

    const february = await issueInvoice(vendor.id, "2027-02", PLAN_PRICE_CENTS);
    await payInvoice(vendor.id, february, "2027-03-05T03:00:00.000Z");
    expect((await renewals(vendor.id)).map((row) => [row.serviceMonthKey, row.status])).toEqual([["2027-01", "pending"]]);
  });

  it("stops renewals once the payout holding the first payment is voided, and only for vendors first paid in that month (review MINOR-2)", async () => {
    const referrer = await createReferrer();
    const voided = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");
    const laterMonth = await referredVendorWithFirstPayment(referrer, "2027-01-10T03:00:00.000Z");

    // Voiding a payout reverses every commission of that referrer and month to 0, status unchanged.
    const december = await syncedPayout("2026-12", referrer.user.id);
    await voidPlatformReferralPayout(db, { payoutId: december.id, reason: "synthetic review", occurredAt: new Date("2027-01-20T03:00:00.000Z") });
    const first = await db.platformReferralCommission.findUniqueOrThrow({ where: { id: voided.firstPayment.id }, include: { ledgerEntries: true } });
    expect(first.status).toBe("pending");
    expect(balance(first.ledgerEntries)).toBe(0);

    for (const vendor of [voided.vendor, laterMonth.vendor]) {
      await payInvoice(vendor.id, await issueInvoice(vendor.id, "2027-02", PLAN_PRICE_CENTS), "2027-03-05T03:00:00.000Z");
    }
    expect(await renewals(voided.vendor.id)).toEqual([]);
    expect((await renewals(laterMonth.vendor.id)).map((row) => row.serviceMonthKey)).toEqual(["2027-02"]);
  });

  it("stops new renewals after the referral code is deactivated, keeping the ones already earned", async () => {
    const referrer = await createReferrer();
    const { vendor } = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");
    const january = await issueInvoice(vendor.id, "2027-01", PLAN_PRICE_CENTS);
    await payInvoice(vendor.id, january, "2027-02-05T03:00:00.000Z");

    await db.platformReferralCode.update({ where: { id: referrer.code.id }, data: { isActive: false } });
    const february = await issueInvoice(vendor.id, "2027-02", PLAN_PRICE_CENTS);
    await payInvoice(vendor.id, february, "2027-03-05T03:00:00.000Z");

    const rows = await renewals(vendor.id);
    expect(rows.map((row) => [row.serviceMonthKey, row.status, balance(row.ledgerEntries)])).toEqual([["2027-01", "pending", 20_000]]);
  });

  it.each(["owner", "admin", "accountant"])("stops renewals once the referrer becomes the vendor's %s (self-referral)", async (role) => {
    const referrer = await createReferrer();
    const { vendor } = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");
    // Any membership status counts, as at plan selection.
    await db.vendorMember.create({ data: { vendorId: vendor.id, userId: referrer.user.id, role, status: "invited" } });
    const january = await issueInvoice(vendor.id, "2027-01", PLAN_PRICE_CENTS);
    await payInvoice(vendor.id, january, "2027-02-05T03:00:00.000Z");
    expect(await renewals(vendor.id)).toEqual([]);
  });

  it("still pays renewals when the referrer is only support staff of the vendor", async () => {
    const referrer = await createReferrer();
    const { vendor } = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");
    await db.vendorMember.create({ data: { vendorId: vendor.id, userId: referrer.user.id, role: "support", status: "active" } });
    const january = await issueInvoice(vendor.id, "2027-01", PLAN_PRICE_CENTS);
    await payInvoice(vendor.id, january, "2027-02-05T03:00:00.000Z");
    expect(await renewals(vendor.id)).toHaveLength(1);
  });

  it.each(["held", "disabled", "deleted"])("stops renewals while the referrer's account is %s", async (status) => {
    const referrer = await createReferrer();
    const { vendor } = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");
    await db.user.update({ where: { id: referrer.user.id }, data: { status } });
    const january = await issueInvoice(vendor.id, "2027-01", PLAN_PRICE_CENTS);
    await payInvoice(vendor.id, january, "2027-02-05T03:00:00.000Z");
    expect(await renewals(vendor.id)).toEqual([]);
  });

  it("never pays one vendor's invoice to another vendor's referrer", async () => {
    const referrerA = await createReferrer("referrer-a");
    const referrerB = await createReferrer("referrer-b");
    const a = await referredVendorWithFirstPayment(referrerA, "2026-12-10T03:00:00.000Z");
    const b = await referredVendorWithFirstPayment(referrerB, "2026-12-11T03:00:00.000Z");
    const invoiceA = await issueInvoice(a.vendor.id, "2027-01", PLAN_PRICE_CENTS);
    const invoiceB = await issueInvoice(b.vendor.id, "2027-01", PLAN_PRICE_CENTS);

    await payInvoice(a.vendor.id, invoiceA, "2027-02-05T03:00:00.000Z");
    expect((await renewals(a.vendor.id)).map((row) => row.ownerUserId)).toEqual([referrerA.user.id]);
    expect(await db.platformReferralCommission.count({ where: { ownerUserId: referrerB.user.id, kind: "renewal" } })).toBe(0);

    // A transaction of vendor A whose stored metadata names vendor B's invoice is refused outright.
    const forged = await invoiceCheckout(a.vendor.id, invoiceB);
    await expect(paid(a.vendor.id, forged.orderNumber, invoiceB.totalCents, "2027-02-06T03:00:00.000Z")).rejects.toThrow("帳單付款交易找不到可信的商家帳單");
    await expect(db.invoice.findUniqueOrThrow({ where: { id: invoiceB.id } })).resolves.toMatchObject({ status: "issued" });
    expect(await db.platformReferralCommission.count({ where: { ownerUserId: referrerB.user.id, kind: "renewal" } })).toBe(0);

    // The domain function itself binds the invoice to the paying vendor.
    await db.invoice.update({ where: { id: invoiceB.id }, data: { status: "paid", paidAt: new Date() } });
    await expect(db.$transaction((tx) => accruePlatformReferralRenewalCommission(tx, {
      vendorId: a.vendor.id, invoiceId: invoiceB.id, paymentTransactionId: forged.transaction.id, providerName: "demo",
      eventIdentity: `cross-${randomUUID()}`, paidAmountCents: invoiceB.totalCents, currency: "TWD", occurredAt: new Date("2027-02-06T03:00:00.000Z"), hasRefundedOrder: false,
    }), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })).resolves.toBeNull();
    expect(await db.platformReferralCommission.count({ where: { invoiceId: invoiceB.id } })).toBe(0);
  });

  it("earns nothing for a vendor that was never referred", async () => {
    const referrer = await createReferrer();
    const { vendor } = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");
    const suffix = randomUUID();
    const unreferred = await db.vendor.create({ data: { name: `Unreferred ${suffix}`, slug: `unreferred-${suffix}`, email: `unreferred-${suffix}@example.test` } });
    vendorIds.push(unreferred.id);
    const invoice = await issueInvoice(unreferred.id, "2027-01", PLAN_PRICE_CENTS);
    await payInvoice(unreferred.id, invoice, "2027-02-05T03:00:00.000Z");
    expect(await db.platformReferralCommission.count({ where: { vendorId: unreferred.id } })).toBe(0);
    expect(await renewals(vendor.id)).toEqual([]);
  });

  it("keeps a vendor to one first-payment commission in the database", async () => {
    const referrer = await createReferrer();
    const { vendor, firstPayment } = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");
    const plan = await db.billingPlan.create({ data: { code: `renewal-second-${randomUUID()}`, name: "Second plan", monthlyPriceCents: PLAN_PRICE_CENTS } });
    planIds.push(plan.id);
    const otherSubscription = await db.vendorSubscription.create({ data: { vendorId: vendor.id, planId: plan.id, status: "active" } });
    const transaction = await db.paymentTransaction.create({
      data: { vendorId: vendor.id, providerName: "demo", paymentMode: "platform", grossAmountCents: PLAN_PRICE_CENTS, currency: "TWD", status: "paid" },
    });
    await expect(db.platformReferralCommission.create({
      data: {
        ownerUserId: referrer.user.id, vendorId: vendor.id, subscriptionId: otherSubscription.id, paymentTransactionId: transaction.id,
        kind: "first_payment", codeSnapshot: firstPayment.codeSnapshot, commissionRateBpsSnapshot: RATE_BPS,
        grossAmountCents: PLAN_PRICE_CENTS, paidAmountCents: PLAN_PRICE_CENTS, commissionAmountCents: 20_000, currency: "TWD",
        monthKey: "2099-02", serviceMonthKey: "2099-02",
      },
    })).rejects.toThrow(/Unique constraint|unique/u);
  });

  it("adds renewals into the owner's monthly payout and the referral page without counting the vendor twice", async () => {
    const referrer = await createReferrer();
    const first = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");
    const second = await referredVendorWithFirstPayment(referrer, "2026-12-12T03:00:00.000Z");
    for (const vendor of [first.vendor, second.vendor]) {
      await payInvoice(vendor.id, await issueInvoice(vendor.id, "2027-01", PLAN_PRICE_CENTS), "2027-02-05T03:00:00.000Z");
      await payInvoice(vendor.id, await issueInvoice(vendor.id, "2027-02", PLAN_PRICE_CENTS), "2027-03-05T03:00:00.000Z");
    }

    const december = await syncedPayout("2026-12", referrer.user.id);
    const february = await syncedPayout("2027-02", referrer.user.id);
    const march = await syncedPayout("2027-03", referrer.user.id);
    expect([december, february, march].map((payout) => [payout.ownerUserId, payout.monthKey, payout.finalAmountCents])).toEqual([
      [referrer.user.id, "2026-12", 40_000],
      [referrer.user.id, "2027-02", 40_000],
      [referrer.user.id, "2027-03", 40_000],
    ]);

    const dashboard = await loadPlatformReferralDashboard(db, referrer.user.id);
    expect(dashboard.referredVendorCount).toBe(2);
    expect(dashboard.paidVendorCount).toBe(2);
    expect(dashboard.commissionCount).toBe(6);
    expect(dashboard.totals.recorded).toBe(120_000);
    expect(dashboard.rows.filter((row) => row.kind === "renewal")).toHaveLength(4);
    expect(dashboard.rows.filter((row) => row.kind === "first_payment")).toHaveLength(2);
    // The page shows the month whose fee earned each renewal (January's fee is paid in February).
    expect(dashboard.rows.filter((row) => row.kind === "renewal").map((row) => [row.serviceMonthKey, row.monthKey]).sort()).toEqual([
      ["2027-01", "2027-02"], ["2027-01", "2027-02"], ["2027-02", "2027-03"], ["2027-02", "2027-03"],
    ]);
  });
});

/** This referrer's payout for the month; the sync returns every referrer's row for that month. */
async function syncedPayout(monthKey: string, ownerUserId: string) {
  const payouts = await syncPlatformReferralPayoutsForMonth(db, { monthKey });
  const payout = payouts.find((row) => row.ownerUserId === ownerUserId);
  if (!payout) throw new Error(`no ${monthKey} payout for the referrer`);
  return payout;
}
