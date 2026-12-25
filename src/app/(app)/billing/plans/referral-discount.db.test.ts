import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A21-10 against PostgreSQL: the friend's discount on the first plan payment
// and the commission computed from what was really paid. The link, the plan
// page, the checkout, the PayUni adapter and the callback route run for real;
// only the session, CSRF, step-up, navigation and PayUni's trade query (a
// local stub with locally signed answers) are synthetic. No provider is called.
type Actor = { user: { id: string; mfaFactor: { id: string } }; vendor: { id: string } & Record<string, unknown>; member: { id: string; role: string } };
const runtime = vi.hoisted(() => ({ actor: null as unknown, cookies: new Map<string, string>() }));
vi.mock("next/server", async (original) => ({
  ...await original<typeof import("next/server")>(),
  after: () => { throw new Error("`after` was called outside a request scope"); },
}));
vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers()),
  cookies: vi.fn(async () => ({
    get: (name: string) => (runtime.cookies.has(name) ? { name, value: runtime.cookies.get(name)! } : undefined),
    getAll: () => [...runtime.cookies].map(([name, value]) => ({ name, value })),
  })),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => { throw new Error(`redirect:${url}`); },
  notFound: (): never => { throw new Error("not_found"); },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined), getCsrfToken: vi.fn(async () => "csrf-synthetic") }));
vi.mock("@/lib/recent-mfa", async (original) => ({
  ...await original<typeof import("@/lib/recent-mfa")>(),
  requireRecentMfa: vi.fn(),
}));
vi.mock("@/lib/auth", async (original) => {
  const finance = async () => ({ ...(runtime.actor as Actor), session: { id: "synthetic-session", mfaVerifiedAt: new Date() } });
  return { ...await original<typeof import("@/lib/auth")>(), requireVendorFinance: finance, requireVendorOwnerFinance: finance };
});

import { POST as paymentWebhookRoute } from "@/app/api/webhooks/payments/route";
import { GET as referralEntry } from "@/app/r/[code]/route";
import { getDb } from "@/lib/db";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { PLATFORM_REFERRAL_COOKIE } from "@/lib/platform-referral";
import { accruePlatformReferralCommission } from "@/lib/platform-referral-commission";
import { getOrCreateSelfServePlatformReferralCode } from "@/lib/platform-referral-self-serve";
import { createSyntheticPayUniQuery, payUniNotify, SYNTHETIC_PAYUNI_ENV } from "@/test/payuni-synthetic";
import { createPayingReferredVendors, deleteReferralFixtures } from "@/test/platform-referral-fixtures";
import { selectBillingPlanAction } from "./actions";
import BillingPlansPage from "./page";

const db = getDb();
const payuni = createSyntheticPayUniQuery();
const PRICE_CENTS = 248_000; // NT$2,480, the example of the owner's decision
const DISCOUNTED_CENTS = 235_600; // 5% off: NT$2,356
const DAY = 86_400_000;
const ids = { userIds: [] as string[], vendorIds: [] as string[], planIds: [] as string[] };
const thisMonth = () => new Date().toISOString().slice(0, 7);
const monthsAgo = (count: number) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - count, 1)).toISOString().slice(0, 7);
};

beforeEach(() => {
  for (const [name, value] of Object.entries(SYNTHETIC_PAYUNI_ENV)) vi.stubEnv(name, value);
  vi.stubGlobal("fetch", vi.fn(payuni.query));
  payuni.answers.clear();
  payuni.calls = [];
  payuni.during = null;
  runtime.cookies.clear();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await deleteReferralFixtures(db, ids);
});

async function createUser(label: string) {
  const key = randomUUID();
  const user = await db.user.create({ data: { name: `Discount ${label} ${key}`, email: `discount-${label}-${key}@example.test`, passwordHash: "synthetic" } });
  ids.userIds.push(user.id);
  return user;
}

async function createReferrer(label = "referrer") {
  const user = await createUser(label);
  const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: user.id });
  return { user, code };
}

async function createPlan(monthlyPriceCents = PRICE_CENTS) {
  const plan = await db.billingPlan.create({ data: { code: `discount-${randomUUID()}`, name: "Discount plan", monthlyPriceCents, includedStreamMinutes: 60 } });
  ids.planIds.push(plan.id);
  return plan;
}

/** Signs in as the owner of a new store. */
async function signUp(label = "friend") {
  const user = await createUser(label);
  const key = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `Discount store ${key}`, slug: `discount-${key}`, email: `discount-store-${key}@example.test` } });
  ids.vendorIds.push(vendor.id);
  const member = await db.vendorMember.create({ data: { vendorId: vendor.id, userId: user.id, role: "owner", status: "active" } });
  const actor: Actor = { user: { id: user.id, mfaFactor: { id: `factor-${user.id}` } }, vendor: { ...vendor, betaFeatureGrants: ["billing"] }, member: { id: member.id, role: "owner" } };
  runtime.actor = actor;
  return { user, vendor, actor };
}

async function clickLink(code: string) {
  const response = await referralEntry(new Request(`http://localhost:3000/r/${code}`), { params: Promise.resolve({ code }) });
  const value = response.cookies.get(PLATFORM_REFERRAL_COOKIE)?.value;
  if (!value) throw new Error("the link set no referral cookie");
  runtime.cookies.set(PLATFORM_REFERRAL_COOKIE, value);
  return value;
}

const planPage = async (query: Record<string, string> = {}) => renderToStaticMarkup(await BillingPlansPage({ searchParams: Promise.resolve(query) }));
const offeredClickId = (html: string) => /name="platformReferralClickId" value="([^"]+)"/u.exec(html)?.[1] ?? null;

/** Submits the plan form the page rendered, plus whatever a forged client adds. */
async function choosePlan(planId: string, forged: Record<string, string> = {}) {
  const form = new FormData();
  form.set("planId", planId);
  const clickId = offeredClickId(await planPage());
  if (clickId) form.set("platformReferralClickId", clickId);
  for (const [name, value] of Object.entries(forged)) form.set(name, value);
  try {
    await selectBillingPlanAction(form);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("redirect:")) return message.slice("redirect:".length);
    throw error;
  }
  throw new Error("the plan action did not redirect");
}

function checkoutId(path: string) {
  const id = /status=checkout&transactionId=([^&]+)/u.exec(path)?.[1];
  if (!id) throw new Error(`no checkout in ${path}`);
  return decodeURIComponent(id);
}
const payment = (id: string) => db.paymentTransaction.findUniqueOrThrow({ where: { id } });
const checkoutOf = async (planId: string, forged?: Record<string, string>) => payment(checkoutId(await choosePlan(planId, forged)));
const attributionOf = (vendorId: string) => db.platformReferralAttribution.findMany({ where: { subscription: { vendorId } } });
const commissionsOf = (vendorId: string) => db.platformReferralCommission.findMany({ where: { vendorId }, orderBy: { serviceMonthKey: "asc" }, include: { ledgerEntries: true } });
const activePlan = (vendorId: string) => db.vendorSubscription.findFirst({ where: { vendorId, status: "active" } });
const tradeNumber = () => `RD${randomUUID().replaceAll("-", "").slice(0, 18)}`;
const notify = async (orderNumber: string | null, amountCents: number) => (await paymentWebhookRoute(payUniNotify({ orderNumber: orderNumber!, tradeNo: tradeNumber(), amountCents }))).status;

/** Moves the vendor's first purchase to last month, so this month's payments are later ones. */
async function moveFirstPaymentToLastMonth(vendorId: string) {
  await db.platformReferralCommission.updateMany({ where: { vendorId, kind: "first_payment" }, data: { monthKey: monthsAgo(1), serviceMonthKey: monthsAgo(1) } });
}

describe("the friend's first payment (PostgreSQL, A21-10)", () => {
  it("charges 5% less, books the PayUni callback on that amount only, and pays the referrer from what was paid", async () => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    await clickLink(referrer.code.code);
    const { vendor } = await signUp();

    expect(await planPage()).toContain("第一期 95 折：NT$2,356（原價 NT$2,480），之後每月 NT$2,480");
    const checkout = await checkoutOf(plan.id);
    expect(checkout).toMatchObject({
      grossAmountCents: DISCOUNTED_CENTS, netAmountCents: DISCOUNTED_CENTS, status: "pending", providerName: "payuni",
      metadata: { referralDiscountBps: 500, referralListPriceCents: PRICE_CENTS, billingPlanId: plan.id },
    });
    expect(await attributionOf(vendor.id)).toMatchObject([{ ownerUserId: referrer.user.id, discountBpsSnapshot: 500, listPriceCentsSnapshot: PRICE_CENTS }]);
    // The page that shows the payment form names the amount it charges.
    expect(await planPage({ status: "checkout", transactionId: checkout.id })).toContain("NT$2,356");

    // A signed callback of the list price is not this payment.
    await notify(checkout.orderNumber, PRICE_CENTS);
    expect(await activePlan(vendor.id)).toBeNull();
    expect(await commissionsOf(vendor.id)).toEqual([]);

    // The checkout after that review is decided by the matching amount.
    const other = await signUp("second-friend");
    await clickLink(referrer.code.code);
    const paidCheckout = await checkoutOf(plan.id);
    expect(await notify(paidCheckout.orderNumber, DISCOUNTED_CENTS)).toBe(200);
    expect(await activePlan(other.vendor.id)).toMatchObject({ planId: plan.id });
    expect(await commissionsOf(other.vendor.id)).toMatchObject([{
      kind: "first_payment", ownerUserId: referrer.user.id, grossAmountCents: DISCOUNTED_CENTS, paidAmountCents: DISCOUNTED_CENTS,
      commissionRateBpsSnapshot: 2_000, commissionAmountCents: 47_120,
    }]);
    // The level both used is stored once for the month.
    expect(await db.platformReferralMonthlyTier.findMany({ where: { ownerUserId: referrer.user.id } }))
      .toMatchObject([{ monthKey: thisMonth(), tier: "novice", payingVendorCount: 0, discountBps: 500, commissionRateBps: 2_000, source: "tier" }]);
  });

  it.each([
    [248_100, 235_700], // NT$2,481 x 0.95 = 2,356.95
    [99_900, 95_000], // NT$999 x 0.95 = 949.05
    [100, 100], // NT$1 cannot go below NT$1
  ])("rounds a plan of %i cents up to whole dollars: %i", async (price, expected) => {
    const referrer = await createReferrer();
    const plan = await createPlan(price);
    await clickLink(referrer.code.code);
    await signUp();
    expect((await checkoutOf(plan.id)).grossAmountCents).toBe(expected);
  });

  it("uses the referrer's level of the month for both the discount and the commission", async () => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    const paying = await createPayingReferredVendors(db, { ownerUserId: referrer.user.id, count: 10, firstPaidAt: new Date(Date.now() - 45 * DAY), planId: plan.id });
    ids.vendorIds.push(...paying.map((row) => row.vendorId));
    await clickLink(referrer.code.code);
    const { vendor } = await signUp();

    expect(await planPage()).toContain("第一期 92 折：NT$2,282（原價 NT$2,480），之後每月 NT$2,480");
    const checkout = await checkoutOf(plan.id);
    expect(checkout.grossAmountCents).toBe(228_200); // 2,281.6 rounded up
    await notify(checkout.orderNumber, 228_200);
    expect(await commissionsOf(vendor.id)).toMatchObject([{ commissionRateBpsSnapshot: 2_200, grossAmountCents: 228_200, commissionAmountCents: 50_204 }]);
  });

  it("keeps a recorded commission as it is when the same payment comes again and the month's rate differs", async () => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    await clickLink(referrer.code.code);
    const { vendor } = await signUp();
    const checkout = await checkoutOf(plan.id);
    await notify(checkout.orderNumber, DISCOUNTED_CENTS);
    const [before] = await commissionsOf(vendor.id);
    // Commissions recorded before A21-10 used 20% whatever the month's level turns out to be.
    await db.platformReferralMonthlyTier.updateMany({ where: { ownerUserId: referrer.user.id }, data: { tier: "master", commissionRateBps: 3_000 } });

    await expect(db.$transaction((tx) => accruePlatformReferralCommission(tx, {
      vendorId: vendor.id, subscriptionId: before!.subscriptionId, paymentTransactionId: checkout.id, providerName: "payuni", eventIdentity: "again",
      grossAmountCents: DISCOUNTED_CENTS, currency: "TWD", occurredAt: before!.createdAt, hasRefundedOrder: false,
    }))).resolves.toMatchObject({ id: before!.id, commissionRateBpsSnapshot: 2_000 });
    expect(await commissionsOf(vendor.id)).toEqual([before]);
  });

  it("never takes an amount, a rate or another click from the form", async () => {
    const [referrer, other] = [await createReferrer(), await createReferrer("other")];
    const plan = await createPlan();
    await signUp();
    const foreign = await db.platformReferralClick.create({
      data: { referralCodeId: other.code.id, visitorId: randomUUID(), landingPath: "/billing/plans", expiresAt: new Date(Date.now() + DAY) },
    });
    const forged = { grossAmountCents: "100", amount: "1", discountBps: "9900", referralDiscountBps: "9900" };

    const plain = await checkoutOf(plan.id, { ...forged, platformReferralClickId: foreign.id });
    expect(plain.grossAmountCents).toBe(PRICE_CENTS);
    expect(plain.metadata).not.toHaveProperty("referralDiscountBps");

    const { vendor } = await signUp("second");
    await clickLink(referrer.code.code);
    expect((await checkoutOf(plan.id, forged)).grossAmountCents).toBe(DISCOUNTED_CENTS);
    expect(await attributionOf(vendor.id)).toMatchObject([{ ownerUserId: referrer.user.id }]);
  });

  it("gives no discount without a referral, for the referrer's own store, or for a code an administrator made", async () => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    const stranger = await signUp("stranger");
    expect(await planPage()).not.toMatch(/折|第一期/u);
    expect((await checkoutOf(plan.id)).grossAmountCents).toBe(PRICE_CENTS);
    expect(await attributionOf(stranger.vendor.id)).toEqual([]);

    // The referrer buys for their own store.
    const own = await signUp("own");
    await db.vendorMember.create({ data: { vendorId: own.vendor.id, userId: referrer.user.id, role: "accountant", status: "active" } });
    await clickLink(referrer.code.code);
    expect(await planPage()).not.toMatch(/第一期/u);
    expect((await checkoutOf(plan.id)).grossAmountCents).toBe(PRICE_CENTS);

    // An administrator's code keeps its own rate and gives no discount.
    const adminCode = await db.platformReferralCode.create({ data: { code: `ADM${randomUUID().slice(0, 8).toUpperCase()}`, ownerUserId: referrer.user.id, commissionRateBps: 1_250 } });
    const { vendor } = await signUp("admin-code");
    await clickLink(adminCode.code);
    expect(await planPage()).not.toMatch(/第一期/u);
    const checkout = await checkoutOf(plan.id);
    expect(checkout.grossAmountCents).toBe(PRICE_CENTS);
    await notify(checkout.orderNumber, PRICE_CENTS);
    expect(await commissionsOf(vendor.id)).toMatchObject([{ commissionRateBpsSnapshot: 1_250, commissionAmountCents: 31_000 }]);
  });
});

describe("choosing again before paying (PostgreSQL, A21-10)", () => {
  it("replaces a full-price checkout once the friend clicked the link, and never hands the old form out again", async () => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    const { vendor } = await signUp();
    const before = await checkoutOf(plan.id);
    expect(before.grossAmountCents).toBe(PRICE_CENTS);

    await clickLink(referrer.code.code);
    // PayUni still reports the old order as open: wait, do not open a second one.
    payuni.answers.set(before.orderNumber!, { tradeNo: tradeNumber(), tradeStatus: "0", amountCents: PRICE_CENTS });
    expect(await choosePlan(plan.id)).toBe("/billing/plans?error=confirming");
    expect(await db.paymentTransaction.count({ where: { vendorId: vendor.id } })).toBe(1);
    // The referral is already kept, for the old page's price, without a discount.
    expect(await attributionOf(vendor.id)).toMatchObject([{ ownerUserId: referrer.user.id, discountBpsSnapshot: 0, listPriceCentsSnapshot: PRICE_CENTS }]);

    payuni.answers.delete(before.orderNumber!);
    await db.paymentPendingReconciliation.updateMany({ where: { paymentTransactionId: before.id }, data: { lastQueriedAt: new Date(Date.now() - 120_000), providerTradeSeen: false } });
    const after = await checkoutOf(plan.id);
    expect(after.id).not.toBe(before.id);
    expect(after.grossAmountCents).toBe(DISCOUNTED_CENTS);
    expect(await payment(before.id)).toMatchObject({ status: "expired", checkoutIdempotencyKey: null });
    expect(await attributionOf(vendor.id)).toMatchObject([{ discountBpsSnapshot: 500, listPriceCentsSnapshot: PRICE_CENTS }]);
    // The same press again reuses the discounted form.
    expect((await checkoutOf(plan.id)).id).toBe(after.id);
  });

  it("pays the referrer from the full price when the friend pays the old page after clicking the link", async () => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    const { vendor } = await signUp();
    const before = await checkoutOf(plan.id);
    await clickLink(referrer.code.code);
    payuni.answers.set(before.orderNumber!, { tradeNo: tradeNumber(), tradeStatus: "0", amountCents: PRICE_CENTS });
    await choosePlan(plan.id);

    await notify(before.orderNumber, PRICE_CENTS);
    expect(await activePlan(vendor.id)).toMatchObject({ planId: plan.id });
    expect(await commissionsOf(vendor.id)).toMatchObject([{ grossAmountCents: PRICE_CENTS, commissionAmountCents: 49_600 }]);
  });

  it("keeps the discount after a failed payment, on another device and for another plan's own price", async () => {
    const referrer = await createReferrer();
    const [plan, bigger] = [await createPlan(), await createPlan(498_000)];
    await clickLink(referrer.code.code);
    const { vendor } = await signUp();
    const first = await checkoutOf(plan.id);
    await paymentWebhookRoute(payUniNotify({ orderNumber: first.orderNumber!, tradeNo: tradeNumber(), amountCents: DISCOUNTED_CENTS, tradeStatus: "2" }));
    expect((await payment(first.id)).status).toBe("failed");

    runtime.cookies.clear(); // another device
    const html = await planPage();
    expect(html).toContain("第一期 95 折：NT$2,356");
    expect(html).toContain("第一期 95 折：NT$4,731（原價 NT$4,980），之後每月 NT$4,980");
    expect(offeredClickId(html)).toBeNull();
    const second = await checkoutOf(bigger.id);
    expect(second.grossAmountCents).toBe(473_100);
    expect(second.metadata).toMatchObject({ referralDiscountBps: 500, referralListPriceCents: 498_000 });

    await notify(second.orderNumber, 473_100);
    expect(await activePlan(vendor.id)).toMatchObject({ planId: bigger.id });
    expect(await commissionsOf(vendor.id)).toMatchObject([{ grossAmountCents: 473_100, commissionAmountCents: 94_620 }]);
  });

  it("goes back to the full price when the referral stopped being valid, or to another referrer's discount", async () => {
    const [referrer, better] = [await createReferrer(), await createReferrer("better")];
    const plan = await createPlan();
    const paying = await createPayingReferredVendors(db, { ownerUserId: better.user.id, count: 30, firstPaidAt: new Date(Date.now() - 45 * DAY), planId: plan.id });
    ids.vendorIds.push(...paying.map((row) => row.vendorId));
    await clickLink(referrer.code.code);
    const { vendor } = await signUp();
    const first = await checkoutOf(plan.id);
    expect(first.grossAmountCents).toBe(DISCOUNTED_CENTS);

    // The last click counts: the other referrer's friends get 10%.
    await clickLink(better.code.code);
    const second = await checkoutOf(plan.id);
    expect(second.grossAmountCents).toBe(223_200);
    expect((await payment(first.id)).status).toBe("expired");
    expect(await attributionOf(vendor.id)).toMatchObject([{ ownerUserId: better.user.id, discountBpsSnapshot: 1_000 }]);

    await db.platformReferralCode.updateMany({ where: { id: { in: [better.code.id, referrer.code.id] } }, data: { isActive: false } });
    const third = await checkoutOf(plan.id);
    expect(third.grossAmountCents).toBe(PRICE_CENTS);
    expect((await payment(second.id)).status).toBe("expired");
    expect((await db.paymentTransaction.findMany({ where: { vendorId: vendor.id, status: "pending" } })).map((row) => row.id)).toEqual([third.id]);
  });
});

describe("after the first payment (PostgreSQL, A21-10)", () => {
  async function paidFriend() {
    const referrer = await createReferrer();
    const plan = await createPlan();
    await clickLink(referrer.code.code);
    const friend = await signUp();
    const checkout = await checkoutOf(plan.id);
    await notify(checkout.orderNumber, DISCOUNTED_CENTS);
    expect(await activePlan(friend.vendor.id)).toMatchObject({ planId: plan.id });
    return { referrer, plan, checkout, ...friend };
  }

  function refund(vendorId: string, orderNumber: string | null, amountCents: number, full: boolean) {
    return processPaymentWebhook(PaymentWebhookPayload.parse({
      provider: "payuni", eventId: `evt-refund-${randomUUID()}`, eventType: full ? "refunded" : "partially_refunded",
      vendorId, orderNumber, refundAmountCents: amountCents, currency: "TWD",
    }));
  }

  it("charges the full price for an upgrade and pays the referrer for that month like a renewal, once", async () => {
    const { vendor, referrer } = await paidFriend();
    await moveFirstPaymentToLastMonth(vendor.id);
    const upgrade = await createPlan(498_000);
    await clickLink(referrer.code.code);
    expect(await planPage()).not.toMatch(/第一期/u);
    const checkout = await checkoutOf(upgrade.id);
    expect(checkout.grossAmountCents).toBe(498_000);
    await notify(checkout.orderNumber, 498_000);
    await notify(checkout.orderNumber, 498_000); // the callback is repeated

    const subscription = await activePlan(vendor.id);
    expect(subscription).toMatchObject({ planId: upgrade.id });
    expect(await commissionsOf(vendor.id)).toMatchObject([
      { kind: "first_payment", serviceMonthKey: monthsAgo(1) },
      {
        kind: "plan_change", invoiceId: null, ownerUserId: referrer.user.id, subscriptionId: subscription!.id, paymentTransactionId: checkout.id,
        grossAmountCents: 498_000, paidAmountCents: 498_000, commissionRateBpsSnapshot: 2_000, commissionAmountCents: 99_600,
        monthKey: thisMonth(), serviceMonthKey: thisMonth(), ledgerEntries: [{ entryType: "accrual", amountCents: 99_600 }],
      },
    ]);

    // The same month's invoice cannot earn a second time, also when it carries a monthly fee.
    const invoice = await db.invoice.create({
      data: { vendorId: vendor.id, monthKey: thisMonth(), invoiceNumber: `INV-${randomUUID()}`, monthlyFeeCents: 498_000, subtotalCents: 498_000, totalCents: 498_000, status: "issued" },
    });
    await db.paymentTransaction.create({
      data: {
        vendorId: vendor.id, providerName: "demo", orderNumber: `INVOICE-${invoice.id}`, paymentMode: "platform", purpose: "invoice_payment",
        grossAmountCents: 498_000, netAmountCents: 498_000, currency: "TWD", status: "pending", metadata: { billingPurpose: "invoice_payment", invoiceId: invoice.id },
      },
    });
    await processPaymentWebhook(PaymentWebhookPayload.parse({
      provider: "demo", eventId: `evt-invoice-${randomUUID()}`, eventType: "paid", vendorId: vendor.id, orderNumber: `INVOICE-${invoice.id}`, grossAmountCents: 498_000, currency: "TWD",
    }));
    expect((await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).status).toBe("paid");
    expect(await commissionsOf(vendor.id)).toHaveLength(2);

    // A partial and then a full refund of the upgrade take its commission back, never the first payment's.
    await refund(vendor.id, checkout.orderNumber, 249_000, false);
    expect((await commissionsOf(vendor.id))[1]!.ledgerEntries.reduce((sum, entry) => sum + entry.amountCents, 0)).toBe(49_800);
    await refund(vendor.id, checkout.orderNumber, 249_000, true);
    const [first, change] = await commissionsOf(vendor.id);
    expect(change).toMatchObject({ status: "void" });
    expect(change!.ledgerEntries.reduce((sum, entry) => sum + entry.amountCents, 0)).toBe(0);
    expect(first).toMatchObject({ status: "pending", ledgerEntries: [{ amountCents: 47_120 }] });
  });

  it("pays nothing for an upgrade in the first payment's own month, or once the referral ended", async () => {
    const sameMonth = await paidFriend();
    const upgrade = await createPlan(498_000);
    await notify((await checkoutOf(upgrade.id)).orderNumber, 498_000);
    expect(await activePlan(sameMonth.vendor.id)).toMatchObject({ planId: upgrade.id });
    expect(await commissionsOf(sameMonth.vendor.id)).toMatchObject([{ kind: "first_payment" }]);

    const ended = await paidFriend();
    await moveFirstPaymentToLastMonth(ended.vendor.id);
    await db.platformReferralCode.update({ where: { id: ended.referrer.code.id }, data: { isActive: false } });
    await notify((await checkoutOf(upgrade.id)).orderNumber, 498_000);
    expect(await activePlan(ended.vendor.id)).toMatchObject({ planId: upgrade.id });
    expect(await commissionsOf(ended.vendor.id)).toMatchObject([{ kind: "first_payment" }]);
  });

  it("pays nothing for a paid selection that a later one had replaced", async () => {
    const { vendor } = await paidFriend();
    await moveFirstPaymentToLastMonth(vendor.id);
    const [upgrade, other] = [await createPlan(498_000), await createPlan(598_000)];
    const replaced = await checkoutOf(upgrade.id);
    await checkoutOf(other.id);
    await notify(replaced.orderNumber, 498_000);

    expect((await payment(replaced.id)).status).toBe("paid");
    expect(await commissionsOf(vendor.id)).toMatchObject([{ kind: "first_payment" }]);
  });

  it("takes the commission back on a refund and gives no second discount after a full refund", async () => {
    const { vendor, plan, checkout, referrer } = await paidFriend();
    // Half of what was paid: half of the commission.
    await refund(vendor.id, checkout.orderNumber, 117_800, false);
    expect((await commissionsOf(vendor.id))[0]!.ledgerEntries.reduce((sum, entry) => sum + entry.amountCents, 0)).toBe(23_560);
    await refund(vendor.id, checkout.orderNumber, 117_800, true);
    expect(await commissionsOf(vendor.id)).toMatchObject([{ status: "void" }]);

    await db.vendorSubscription.updateMany({ where: { vendorId: vendor.id }, data: { status: "ended", endedAt: new Date() } });
    await clickLink(referrer.code.code);
    expect(await planPage()).not.toMatch(/第一期/u);
    expect((await checkoutOf(plan.id)).grossAmountCents).toBe(PRICE_CENTS);
  });
});
