import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { getDb } from "./db";
import { PaymentWebhookPayload, processPaymentWebhook } from "./payment-webhooks";
import { capturePlatformReferralAttribution } from "./platform-referral";
import { accruePlatformReferralCommission } from "./platform-referral-commission";
import { syncPlatformReferralPayoutsForMonth } from "./platform-referral-payout";
import { getOrCreateSelfServePlatformReferralCode, loadPlatformReferralDashboard } from "./platform-referral-self-serve";
import {
  PlatformReferralVendorStopError,
  resumePlatformReferralForVendor,
  stopPlatformReferralForVendor,
} from "./platform-referral-vendor-stop";

/** A selection charged at the list price. */
const PRICING = { listPriceCents: 100_000, discountBps: 0 };

// Review A8: a platform administrator stops the platform referral commissions
// of ONE referred vendor. Every payment runs through the real payment webhook
// against PostgreSQL with the local demo provider (no money moves).

const db = getDb();
const userIds: string[] = [];
const vendorIds: string[] = [];
const planIds: string[] = [];

const PLAN_PRICE_CENTS = 100_000; // NT$1,000 a month
const COMMISSION_CENTS = 20_000; // 20%
const ADMIN_ID = "platform-admin-synthetic";
const SERIALIZABLE = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable };

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "platform-referral-vendor-stop-test-secret-longer-than-thirty-two-bytes");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const users = userIds.splice(0);
  const vendors = vendorIds.splice(0);
  const plans = planIds.splice(0);
  await db.platformReferralVendorStop.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.platformReferralCommission.deleteMany({ where: { OR: [{ ownerUserId: { in: users } }, { vendorId: { in: vendors } }] } });
  await db.platformReferralPayout.deleteMany({ where: { ownerUserId: { in: users } } });
  await db.platformReferralAttribution.deleteMany({ where: { OR: [{ ownerUserId: { in: users } }, { subscription: { vendorId: { in: vendors } } }] } });
  await db.platformReferralClick.deleteMany({ where: { referralCode: { ownerUserId: { in: users } } } });
  await db.platformReferralCode.deleteMany({ where: { ownerUserId: { in: users } } });
  await db.vendorMember.deleteMany({ where: { vendorId: { in: vendors } } });
  // Append-only payment rows can keep a vendor alive; the disposable schema is dropped as a whole.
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
  const user = await db.user.create({ data: { name: `Stop ${label} ${suffix}`, email: `stop-${label}-${suffix}@example.test`, passwordHash: "synthetic" } });
  userIds.push(user.id);
  return user;
}

async function createReferrer() {
  const user = await createUser("referrer");
  const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: user.id });
  return { user, code };
}

type Referrer = Awaited<ReturnType<typeof createReferrer>>;

async function createVendor() {
  const owner = await createUser("vendor-owner");
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `Stop vendor ${suffix}`, slug: `stop-${suffix}`, email: `stop-vendor-${suffix}@example.test` } });
  vendorIds.push(vendor.id);
  await db.vendorMember.create({ data: { vendorId: vendor.id, userId: owner.id, role: "owner", status: "active" } });
  const plan = await db.billingPlan.create({ data: { code: `stop-${suffix}`, name: "Stop plan", monthlyPriceCents: PLAN_PRICE_CENTS } });
  planIds.push(plan.id);
  return { vendor, owner, plan };
}

/** A server-created plan checkout for a pending plan selection. */
async function planCheckout(vendorId: string, planId: string, subscriptionId: string) {
  const orderNumber = `PLAN-${randomUUID()}`;
  await db.paymentTransaction.create({
    data: {
      vendorId, providerName: "demo", orderNumber, paymentMode: "platform", purpose: "platform_subscription",
      grossAmountCents: PLAN_PRICE_CENTS, netAmountCents: PLAN_PRICE_CENTS, currency: "TWD", status: "pending",
      metadata: { billingPurpose: "platform_subscription_checkout", platformSubscriptionId: subscriptionId, billingPlanId: planId },
    },
  });
  return orderNumber;
}

/** A vendor that chose a plan through `referrer`'s link and has not paid yet. */
async function referredVendor(referrer: Referrer) {
  const { vendor, owner, plan } = await createVendor();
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
  const orderNumber = await planCheckout(vendor.id, plan.id, subscription.id);
  return { vendor, owner, plan, subscription, click, orderNumber };
}

async function referredVendorWithFirstPayment(referrer: Referrer, paidAt: string) {
  const referred = await referredVendor(referrer);
  await paid(referred.vendor.id, referred.orderNumber, PLAN_PRICE_CENTS, paidAt);
  const firstPayment = await db.platformReferralCommission.findFirstOrThrow({ where: { vendorId: referred.vendor.id, kind: "first_payment" } });
  return { ...referred, firstPayment };
}

async function issueInvoice(vendorId: string, monthKey: string) {
  return db.invoice.create({
    data: {
      vendorId, monthKey, invoiceNumber: `INV-${randomUUID()}`, monthlyFeeCents: PLAN_PRICE_CENTS,
      subtotalCents: PLAN_PRICE_CENTS, totalCents: PLAN_PRICE_CENTS, status: "issued",
    },
  });
}

async function invoiceCheckout(vendorId: string, invoice: { id: string; totalCents: number }) {
  const orderNumber = `INVOICE-${randomUUID()}`;
  await db.paymentTransaction.create({
    data: {
      vendorId, providerName: "demo", orderNumber, paymentMode: "platform", purpose: "invoice_payment",
      grossAmountCents: invoice.totalCents, netAmountCents: invoice.totalCents, currency: "TWD", status: "pending",
      metadata: { billingPurpose: "invoice_payment", invoiceId: invoice.id },
    },
  });
  return orderNumber;
}

function paid(vendorId: string, orderNumber: string, grossAmountCents: number, occurredAt: string, eventId = `evt-paid-${randomUUID()}`) {
  return processPaymentWebhook(PaymentWebhookPayload.parse({
    provider: "demo", eventId, eventType: "paid", vendorId, orderNumber, grossAmountCents, currency: "TWD", occurredAt,
  }));
}

function stop(vendorId: string, reason = "推薦人自己的分身帳號") {
  return db.$transaction((tx) => stopPlatformReferralForVendor(tx, { vendorId, reason, actorId: ADMIN_ID, now: new Date() }), SERIALIZABLE);
}

function resume(vendorId: string) {
  return db.$transaction((tx) => resumePlatformReferralForVendor(tx, { vendorId, actorId: ADMIN_ID, now: new Date() }), SERIALIZABLE);
}

function commissionsOf(vendorId: string) {
  return db.platformReferralCommission.findMany({
    where: { vendorId },
    orderBy: [{ serviceMonthKey: "asc" }],
    include: { ledgerEntries: true },
  });
}

function balance(entries: { amountCents: number }[]) {
  return entries.reduce((sum, entry) => sum + entry.amountCents, 0);
}

async function transactionStatus(orderNumber: string) {
  return (await db.paymentTransaction.findFirstOrThrow({ where: { orderNumber }, select: { status: true } })).status;
}

/** Resolves once `release()` is called; used to interleave two transactions. */
function gate() {
  let release: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  return { opened, release };
}

function isSerializationFailure(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034";
}

describe("platform referral vendor stop (PostgreSQL)", () => {
  it("stopped before the first payment: no first-payment commission, and after a resume no renewal either", async () => {
    const referrer = await createReferrer();
    const stoppedVendor = await referredVendor(referrer);
    await stop(stoppedVendor.vendor.id);

    await paid(stoppedVendor.vendor.id, stoppedVendor.orderNumber, PLAN_PRICE_CENTS, "2026-12-10T03:00:00.000Z");
    // The payment itself goes through: paid, plan active.
    expect(await transactionStatus(stoppedVendor.orderNumber)).toBe("paid");
    await expect(db.vendorSubscription.findUniqueOrThrow({ where: { id: stoppedVendor.subscription.id } })).resolves.toMatchObject({ status: "active" });
    expect(await commissionsOf(stoppedVendor.vendor.id)).toEqual([]);

    // Another vendor of the same referrer is not affected.
    const other = await referredVendorWithFirstPayment(referrer, "2026-12-11T03:00:00.000Z");
    expect(other.firstPayment).toMatchObject({ ownerUserId: referrer.user.id, commissionAmountCents: COMMISSION_CENTS, status: "pending" });

    await resume(stoppedVendor.vendor.id);
    // A replayed paid callback of the payment made during the stop still earns nothing.
    await paid(stoppedVendor.vendor.id, stoppedVendor.orderNumber, PLAN_PRICE_CENTS, "2026-12-10T03:00:00.000Z");
    // Renewals hang off the first-payment commission (existing rule): without
    // one, the vendor's later monthly fees earn nothing even after the resume.
    const january = await issueInvoice(stoppedVendor.vendor.id, "2027-01");
    const januaryOrder = await invoiceCheckout(stoppedVendor.vendor.id, january);
    await paid(stoppedVendor.vendor.id, januaryOrder, january.totalCents, "2027-02-05T03:00:00.000Z");
    expect(await transactionStatus(januaryOrder)).toBe("paid");
    expect(await commissionsOf(stoppedVendor.vendor.id)).toEqual([]);

    // The other vendor's renewal still earns.
    const otherJanuary = await issueInvoice(other.vendor.id, "2027-01");
    await paid(other.vendor.id, await invoiceCheckout(other.vendor.id, otherJanuary), otherJanuary.totalCents, "2027-02-05T03:00:00.000Z");
    expect((await commissionsOf(other.vendor.id)).map((row) => [row.kind, row.serviceMonthKey])).toEqual([["first_payment", "2026-12"], ["renewal", "2027-01"]]);
  });

  it("stopped and resumed before the first payment: a checkout created before the resume never earns, even when reused; a new checkout after the resume earns (review A8 MINOR-1)", async () => {
    const referrer = await createReferrer();

    // (a) The vendor opened its plan checkout before the stop. Choosing the
    // same plan again reuses that pending checkout (fixed per-plan checkout
    // key, platform-plan-checkout.ts), so it is paid only after the resume.
    const reused = await referredVendor(referrer);
    await stop(reused.vendor.id);
    await resume(reused.vendor.id);
    await paid(reused.vendor.id, reused.orderNumber, PLAN_PRICE_CENTS, "2026-12-20T03:00:00.000Z");
    expect(await transactionStatus(reused.orderNumber)).toBe("paid");
    await expect(db.vendorSubscription.findUniqueOrThrow({ where: { id: reused.subscription.id } })).resolves.toMatchObject({ status: "active" });
    // No first-payment commission, so no renewal either (existing rule),
    // even for a monthly fee whose checkout starts after the resume.
    const reusedJanuary = await issueInvoice(reused.vendor.id, "2027-01");
    await paid(reused.vendor.id, await invoiceCheckout(reused.vendor.id, reusedJanuary), reusedJanuary.totalCents, "2027-02-05T03:00:00.000Z");
    expect(await commissionsOf(reused.vendor.id)).toEqual([]);

    // (b) The vendor chooses another plan after the resume: a new checkout,
    // created after the resume, earns the first payment and later renewals.
    const fresh = await referredVendor(referrer);
    await stop(fresh.vendor.id);
    await resume(fresh.vendor.id);
    await db.vendorSubscription.update({ where: { id: fresh.subscription.id }, data: { status: "payment_superseded" } });
    const plan = await db.billingPlan.create({ data: { code: `stop-fresh-${randomUUID()}`, name: "Fresh plan", monthlyPriceCents: PLAN_PRICE_CENTS } });
    planIds.push(plan.id);
    const newSubscription = await db.vendorSubscription.create({ data: { vendorId: fresh.vendor.id, planId: plan.id, paymentMode: "platform", status: "pending_payment" } });
    await db.$transaction((tx) => capturePlatformReferralAttribution(tx, { pricing: PRICING,
      clickId: fresh.click.id, subscriptionId: newSubscription.id, buyer: { userId: fresh.owner.id, vendorId: fresh.vendor.id },
    }), SERIALIZABLE);
    const newOrder = await planCheckout(fresh.vendor.id, plan.id, newSubscription.id);
    await paid(fresh.vendor.id, newOrder, PLAN_PRICE_CENTS, "2026-12-20T03:00:00.000Z");
    const freshJanuary = await issueInvoice(fresh.vendor.id, "2027-01");
    await paid(fresh.vendor.id, await invoiceCheckout(fresh.vendor.id, freshJanuary), freshJanuary.totalCents, "2027-02-05T03:00:00.000Z");
    expect((await commissionsOf(fresh.vendor.id)).map((row) => [row.kind, row.serviceMonthKey, row.commissionAmountCents, row.ownerUserId])).toEqual([
      ["first_payment", "2026-12", COMMISSION_CENTS, referrer.user.id],
      ["renewal", "2027-01", COMMISSION_CENTS, referrer.user.id],
    ]);
    // The superseded checkout opened before the stop stays unpaid.
    expect(await transactionStatus(fresh.orderNumber)).toBe("pending");
  });

  it("stopped after the first payment: that vendor's renewals stop, the referrer's other vendor keeps earning, a resume earns only on later payments", async () => {
    const referrer = await createReferrer();
    const stopped = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");
    const other = await referredVendorWithFirstPayment(referrer, "2026-12-12T03:00:00.000Z");

    // January's checkout of the stopped vendor starts before the stop and is paid during it.
    const january = await issueInvoice(stopped.vendor.id, "2027-01");
    const januaryOrder = await invoiceCheckout(stopped.vendor.id, january);
    const stopResult = await stop(stopped.vendor.id);
    expect(stopResult).toMatchObject({ changed: true, commissionCount: 1, after: { resumedAt: null, stoppedById: ADMIN_ID } });
    const januaryEventId = `evt-paid-${randomUUID()}`;
    await paid(stopped.vendor.id, januaryOrder, january.totalCents, "2027-02-05T03:00:00.000Z", januaryEventId);
    expect(await transactionStatus(januaryOrder)).toBe("paid");
    await expect(db.invoice.findUniqueOrThrow({ where: { id: january.id } })).resolves.toMatchObject({ status: "paid" });

    const otherJanuary = await issueInvoice(other.vendor.id, "2027-01");
    await paid(other.vendor.id, await invoiceCheckout(other.vendor.id, otherJanuary), otherJanuary.totalCents, "2027-02-05T03:00:00.000Z");

    // Stopped vendor: only the first payment, untouched.
    const duringStop = await commissionsOf(stopped.vendor.id);
    expect(duringStop.map((row) => ({ id: row.id, kind: row.kind, status: row.status, amount: row.commissionAmountCents, balance: balance(row.ledgerEntries) })))
      .toEqual([{ id: stopped.firstPayment.id, kind: "first_payment", status: "pending", amount: COMMISSION_CENTS, balance: COMMISSION_CENTS }]);
    expect((await commissionsOf(other.vendor.id)).map((row) => row.serviceMonthKey)).toEqual(["2026-12", "2027-01"]);

    await resume(stopped.vendor.id);
    // January was paid during the stop: a replay (same or new event) never pays it out later.
    await paid(stopped.vendor.id, januaryOrder, january.totalCents, "2027-02-05T03:00:00.000Z", januaryEventId);
    await paid(stopped.vendor.id, januaryOrder, january.totalCents, "2027-02-06T03:00:00.000Z");
    // A checkout started before the stop and paid only after the resume does not earn either.
    const march = await issueInvoice(stopped.vendor.id, "2027-03");
    const marchOrderBeforeResume = await invoiceCheckout(stopped.vendor.id, march);
    await stop(stopped.vendor.id, "再次停止");
    await resume(stopped.vendor.id);
    await paid(stopped.vendor.id, marchOrderBeforeResume, march.totalCents, "2027-04-05T03:00:00.000Z");
    // February's checkout starts after the resume: it earns.
    const february = await issueInvoice(stopped.vendor.id, "2027-02");
    await paid(stopped.vendor.id, await invoiceCheckout(stopped.vendor.id, february), february.totalCents, "2027-03-05T03:00:00.000Z");

    const afterResume = await commissionsOf(stopped.vendor.id);
    expect(afterResume.map((row) => [row.kind, row.serviceMonthKey, row.commissionAmountCents, row.ownerUserId])).toEqual([
      ["first_payment", "2026-12", COMMISSION_CENTS, referrer.user.id],
      ["renewal", "2027-02", COMMISSION_CENTS, referrer.user.id],
    ]);

    // The referrer's dashboard counts both vendors as paid and shows no stop reason.
    const dashboard = await loadPlatformReferralDashboard(db, referrer.user.id);
    expect(dashboard).toMatchObject({ referredVendorCount: 2, paidVendorCount: 2 });
    expect(JSON.stringify(dashboard)).not.toContain("推薦人自己的分身帳號");
    expect(JSON.stringify(dashboard)).not.toContain("再次停止");
  });

  it("does not change existing commissions or payout amounts", async () => {
    const referrer = await createReferrer();
    const referred = await referredVendorWithFirstPayment(referrer, "2026-12-10T03:00:00.000Z");
    const [payoutBefore] = await db.$transaction((tx) => syncPlatformReferralPayoutsForMonth(tx, { monthKey: "2026-12" }), SERIALIZABLE)
      .then((rows) => rows.filter((row) => row.ownerUserId === referrer.user.id));
    expect(payoutBefore).toMatchObject({ commissionAmountCents: COMMISSION_CENTS, finalAmountCents: COMMISSION_CENTS });
    const commissionBefore = await db.platformReferralCommission.findUniqueOrThrow({ where: { id: referred.firstPayment.id }, include: { ledgerEntries: true } });

    await stop(referred.vendor.id);
    const [payoutWhileStopped] = await db.$transaction((tx) => syncPlatformReferralPayoutsForMonth(tx, { monthKey: "2026-12" }), SERIALIZABLE)
      .then((rows) => rows.filter((row) => row.ownerUserId === referrer.user.id));
    await resume(referred.vendor.id);

    expect(await db.platformReferralCommission.findUniqueOrThrow({ where: { id: referred.firstPayment.id }, include: { ledgerEntries: true } })).toEqual(commissionBefore);
    expect(payoutWhileStopped).toMatchObject({ id: payoutBefore?.id, commissionAmountCents: COMMISSION_CENTS, adjustmentAmountCents: 0, finalAmountCents: COMMISSION_CENTS, status: "pending" });
  });

  it("is idempotent: stopping or resuming twice changes nothing the second time", async () => {
    const referrer = await createReferrer();
    const referred = await referredVendor(referrer);

    const first = await stop(referred.vendor.id, "第一次");
    const second = await stop(referred.vendor.id, "第二次");
    expect(first.changed).toBe(true);
    expect(second).toMatchObject({ changed: false, after: { reason: "第一次" } });
    expect(await db.platformReferralVendorStop.count({ where: { vendorId: referred.vendor.id } })).toBe(1);

    const resumed = await resume(referred.vendor.id);
    const resumedAgain = await resume(referred.vendor.id);
    expect(resumed).toMatchObject({ changed: true, after: { resumedById: ADMIN_ID } });
    expect(resumedAgain.changed).toBe(false);
    expect(resumedAgain.after?.resumedAt).toEqual(resumed.after?.resumedAt);

    // Stopping again reuses the vendor's single row and clears the resume.
    const again = await stop(referred.vendor.id, "第三次");
    expect(again).toMatchObject({ changed: true, after: { id: first.after.id, reason: "第三次", resumedAt: null, resumedById: null } });
    expect(await db.platformReferralVendorStop.count({ where: { vendorId: referred.vendor.id } })).toBe(1);
  });

  it("keeps working when the vendor chooses a plan again and the unpaid attribution moves to the new subscription (R-1)", async () => {
    const referrer = await createReferrer();
    const referred = await referredVendor(referrer);
    await stop(referred.vendor.id);

    // The vendor picks another plan before paying: the old selection is
    // superseded and the referral moves to the new subscription (R-1).
    await db.vendorSubscription.update({ where: { id: referred.subscription.id }, data: { status: "payment_superseded" } });
    const plan = await db.billingPlan.create({ data: { code: `stop-other-${randomUUID()}`, name: "Other plan", monthlyPriceCents: PLAN_PRICE_CENTS } });
    planIds.push(plan.id);
    const newSubscription = await db.vendorSubscription.create({ data: { vendorId: referred.vendor.id, planId: plan.id, paymentMode: "platform", status: "pending_payment" } });
    const moved = await db.$transaction((tx) => capturePlatformReferralAttribution(tx, { pricing: PRICING,
      clickId: referred.click.id, subscriptionId: newSubscription.id, buyer: { userId: referred.owner.id, vendorId: referred.vendor.id },
    }), SERIALIZABLE);
    expect(moved).toMatchObject({ subscriptionId: newSubscription.id, ownerUserId: referrer.user.id });
    expect(await db.platformReferralAttribution.count({ where: { subscriptionId: referred.subscription.id } })).toBe(0);

    const orderNumber = await planCheckout(referred.vendor.id, plan.id, newSubscription.id);
    await paid(referred.vendor.id, orderNumber, PLAN_PRICE_CENTS, "2026-12-10T03:00:00.000Z");
    expect(await transactionStatus(orderNumber)).toBe("paid");
    expect(await commissionsOf(referred.vendor.id)).toEqual([]);
    await expect(db.platformReferralVendorStop.findUniqueOrThrow({ where: { vendorId: referred.vendor.id } })).resolves.toMatchObject({ resumedAt: null });
  });

  it("resumes a stopped vendor whose referral was released afterwards, and only that vendor (A19-06 review MINOR-2)", async () => {
    const referrer = await createReferrer();
    const released = await referredVendor(referrer);
    const other = await referredVendor(referrer);
    await stop(released.vendor.id);
    await stop(other.vendor.id);
    // The provider reports the checkout as failed: the attribution stays for a
    // retry (A20-03). Another store then uses the same click, so it goes.
    await processPaymentWebhook(PaymentWebhookPayload.parse({
      provider: "demo", eventId: `evt-failed-${randomUUID()}`, eventType: "failed", vendorId: released.vendor.id, orderNumber: released.orderNumber,
      grossAmountCents: PLAN_PRICE_CENTS, currency: "TWD", occurredAt: "2026-12-20T03:00:00.000Z",
    }));
    expect(await db.platformReferralAttribution.count({ where: { subscription: { vendorId: released.vendor.id } } })).toBe(1);
    const { owner: takerOwner, vendor: taker, plan: takerPlan } = await createVendor();
    const takerSubscription = await db.vendorSubscription.create({ data: { vendorId: taker.id, planId: takerPlan.id, paymentMode: "platform", status: "pending_payment" } });
    await db.$transaction((tx) => capturePlatformReferralAttribution(tx, { pricing: PRICING,
      clickId: released.click.id, subscriptionId: takerSubscription.id, buyer: { userId: takerOwner.id, vendorId: taker.id },
    }), SERIALIZABLE);
    expect(await db.platformReferralAttribution.count({ where: { subscription: { vendorId: released.vendor.id } } })).toBe(0);
    expect(await commissionsOf(released.vendor.id)).toEqual([]);

    const resumed = await resume(released.vendor.id);

    expect(resumed).toMatchObject({ changed: true, commissionCount: 0, after: { vendorId: released.vendor.id, resumedById: ADMIN_ID, resumedAt: expect.any(Date) } });
    await expect(db.platformReferralVendorStop.findUniqueOrThrow({ where: { vendorId: other.vendor.id } })).resolves.toMatchObject({ resumedAt: null });
    // Resuming again changes nothing; a new stop still needs a referral.
    await expect(resume(released.vendor.id)).resolves.toMatchObject({ changed: false });
    await expect(stop(released.vendor.id)).rejects.toMatchObject({ code: "not_referred" });
  });

  it("refuses a vendor without a platform referral and an unknown vendor id, creating no row", async () => {
    const { vendor } = await createVendor();
    for (const vendorId of [vendor.id, `missing-${randomUUID()}`]) {
      await expect(stop(vendorId)).rejects.toMatchObject({ code: "not_referred" });
      await expect(resume(vendorId)).rejects.toBeInstanceOf(PlatformReferralVendorStopError);
      expect(await db.platformReferralVendorStop.count({ where: { vendorId } })).toBe(0);
    }
  });

  it("enforces the stop row's shape in the database", async () => {
    const referrer = await createReferrer();
    const referred = await referredVendor(referrer);
    const base = { vendorId: referred.vendor.id, stoppedById: ADMIN_ID, stoppedAt: new Date() };

    for (const reason of ["", "   ", "長".repeat(501)]) {
      await expect(db.platformReferralVendorStop.create({ data: { ...base, reason } })).rejects.toThrow(/PlatformReferralVendorStop_reason_check/u);
    }
    await expect(db.platformReferralVendorStop.create({ data: { ...base, reason: "原因", resumedAt: new Date() } })).rejects.toThrow(/PlatformReferralVendorStop_resumed_by_check/u);
    await expect(db.platformReferralVendorStop.create({
      data: { ...base, reason: "原因", resumedAt: new Date(base.stoppedAt.getTime() - 1_000), resumedById: ADMIN_ID },
    })).rejects.toThrow(/PlatformReferralVendorStop_resumed_after_check/u);
    await db.platformReferralVendorStop.create({ data: { ...base, reason: "長".repeat(500) } });
    await expect(db.platformReferralVendorStop.create({ data: { ...base, reason: "第二列" } })).rejects.toMatchObject({ code: "P2002" });
    await expect(db.platformReferralVendorStop.count({ where: { vendorId: referred.vendor.id } })).resolves.toBe(1);

    // The vendor's row goes with the vendor (ON DELETE CASCADE). A vendor
    // without payment rows, so the delete is not blocked by append-only rows.
    const { vendor: deletable } = await createVendor();
    await db.platformReferralVendorStop.create({ data: { ...base, vendorId: deletable.id, reason: "刪除商家時一起刪" } });
    await db.vendor.delete({ where: { id: deletable.id } });
    await expect(db.platformReferralVendorStop.count({ where: { vendorId: deletable.id } })).resolves.toBe(0);
  });

  describe("race with a payment callback (both Serializable)", () => {
    async function preparedFirstPayment() {
      const referrer = await createReferrer();
      const referred = await referredVendor(referrer);
      const transaction = await db.paymentTransaction.findFirstOrThrow({ where: { orderNumber: referred.orderNumber }, select: { id: true } });
      const accrue = (tx: Prisma.TransactionClient) => accruePlatformReferralCommission(tx, {
        vendorId: referred.vendor.id, subscriptionId: referred.subscription.id, paymentTransactionId: transaction.id,
        providerName: "demo", eventIdentity: `evt-race-${randomUUID()}`, grossAmountCents: PLAN_PRICE_CENTS, currency: "TWD",
        occurredAt: new Date("2026-12-10T03:00:00.000Z"), hasRefundedOrder: false,
      });
      return { referred, accrue };
    }

    it("a stop that commits while the callback is open makes the callback fail; its retry earns nothing", async () => {
      const { referred, accrue } = await preparedFirstPayment();
      const accrued = gate();
      const stopped = gate();

      const callback = db.$transaction(async (tx) => {
        const created = await accrue(tx);
        accrued.release();
        await stopped.opened;
        return created;
      }, { ...SERIALIZABLE, timeout: 20_000 });
      const stopping = (async () => {
        await accrued.opened;
        try {
          return await stop(referred.vendor.id);
        } finally {
          stopped.release();
        }
      })();

      const [callbackResult, stopResult] = await Promise.allSettled([callback, stopping]);
      // Exactly one side loses with a serialization failure.
      const failures = [callbackResult, stopResult].filter((result) => result.status === "rejected");
      expect(failures).toHaveLength(1);
      expect(isSerializationFailure((failures[0] as PromiseRejectedResult).reason)).toBe(true);

      if (stopResult.status === "fulfilled") {
        // The stop saw no commission, and none exists; the callback's retry sees the stop.
        expect(stopResult.value.commissionCount).toBe(0);
        expect(await commissionsOf(referred.vendor.id)).toEqual([]);
        await expect(db.$transaction((tx) => accrue(tx), SERIALIZABLE)).resolves.toBeNull();
        expect(await commissionsOf(referred.vendor.id)).toEqual([]);
      } else {
        // The callback won: its commission exists and the stop's retry records it.
        expect(await commissionsOf(referred.vendor.id)).toHaveLength(1);
        await expect(stop(referred.vendor.id)).resolves.toMatchObject({ changed: true, commissionCount: 1 });
      }
    });

    it("a callback that commits while the stop is open makes the stop fail; its retry records the commission", async () => {
      const { referred, accrue } = await preparedFirstPayment();
      const stopRead = gate();
      const callbackDone = gate();

      const stopping = db.$transaction(async (tx) => {
        const result = await stopPlatformReferralForVendor(tx, { vendorId: referred.vendor.id, reason: "競爭測試", actorId: ADMIN_ID, now: new Date() });
        stopRead.release();
        await callbackDone.opened;
        return result;
      }, { ...SERIALIZABLE, timeout: 20_000 });
      const callback = (async () => {
        await stopRead.opened;
        try {
          return await db.$transaction((tx) => accrue(tx), SERIALIZABLE);
        } finally {
          callbackDone.release();
        }
      })();

      const [stopResult, callbackResult] = await Promise.allSettled([stopping, callback]);
      const failures = [stopResult, callbackResult].filter((result) => result.status === "rejected");
      expect(failures).toHaveLength(1);
      expect(isSerializationFailure((failures[0] as PromiseRejectedResult).reason)).toBe(true);

      const commissions = await commissionsOf(referred.vendor.id);
      const stopRow = await db.platformReferralVendorStop.findUnique({ where: { vendorId: referred.vendor.id } });
      if (stopResult.status === "fulfilled") {
        expect(stopResult.value.commissionCount).toBe(0);
        expect(commissions).toEqual([]);
        expect(stopRow).toMatchObject({ resumedAt: null });
      } else {
        expect(commissions).toHaveLength(1);
        expect(stopRow).toBeNull();
        await expect(stop(referred.vendor.id)).resolves.toMatchObject({ changed: true, commissionCount: 1 });
      }
    });
  });
});
