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
import { BETA_PLAN } from "@/lib/beta-plan";
import { getDb } from "@/lib/db";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { openPlanSupersededPayments } from "@/lib/platform-payment-work-items";
import { PLATFORM_REFERRAL_COOKIE } from "@/lib/platform-referral";
import { accruePlatformReferralCommission, accruePlatformReferralPlanChangeCommission } from "@/lib/platform-referral-commission";
import { voidPlatformReferralPayout } from "@/lib/platform-referral-payout";
import { endPlatformReferralTerms, setPlatformReferralTerms } from "@/lib/platform-referral-terms";
import { getOrCreateSelfServePlatformReferralCode } from "@/lib/platform-referral-self-serve";
import { createSyntheticPayUniQuery, payUniNotify, SYNTHETIC_PAYUNI_ENV } from "@/test/payuni-synthetic";
import { createPayingReferredVendors, deleteReferralFixtures } from "@/test/platform-referral-fixtures";
import { countPayingReferredVendors } from "@/lib/platform-referral-tier";
import { ensurePlatformReferralMonths } from "@/lib/platform-referral-tier-job";
import { resumePlatformReferralForVendor, stopPlatformReferralForVendor } from "@/lib/platform-referral-vendor-stop";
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
/** The first payment a plan's form carries (0 when the page renders none, as before this field existed). */
const shownFirstPayment = (html: string, planId: string) =>
  new RegExp(`name="planId" value="${planId}"/><input type="hidden" name="shownFirstPaymentCents" value="(\\d+)"`, "u").exec(html)?.[1] ?? "0";
const offeredClickId = (html: string) => /name="platformReferralClickId" value="([^"]+)"/u.exec(html)?.[1] ?? null;

/** The plan's form as the page renders it right now. */
async function openForm(planId: string) {
  const html = await planPage();
  const form = new FormData();
  form.set("planId", planId);
  form.set("shownFirstPaymentCents", shownFirstPayment(html, planId));
  const clickId = offeredClickId(html);
  if (clickId) form.set("platformReferralClickId", clickId);
  return form;
}

/** Submits the plan form the page rendered, plus whatever a forged client adds. */
async function choosePlan(planId: string, forged: Record<string, string> = {}) {
  const form = await openForm(planId);
  for (const [name, value] of Object.entries(forged)) form.set(name, value);
  return submit(form);
}

async function submit(form: FormData) {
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

/** Issues and pays one monthly invoice. */
async function payInvoice(vendorId: string, monthKey: string, monthlyFeeCents: number) {
  const invoice = await db.invoice.create({
    data: { vendorId, monthKey, invoiceNumber: `INV-${randomUUID()}`, monthlyFeeCents, subtotalCents: monthlyFeeCents, totalCents: monthlyFeeCents, status: "issued" },
  });
  await db.paymentTransaction.create({
    data: {
      vendorId, providerName: "demo", orderNumber: `INVOICE-${invoice.id}`, paymentMode: "platform", purpose: "invoice_payment",
      grossAmountCents: monthlyFeeCents, netAmountCents: monthlyFeeCents, currency: "TWD", status: "pending", metadata: { billingPurpose: "invoice_payment", invoiceId: invoice.id },
    },
  });
  await processPaymentWebhook(PaymentWebhookPayload.parse({
    provider: "demo", eventId: `evt-invoice-${randomUUID()}`, eventType: "paid", vendorId, orderNumber: `INVOICE-${invoice.id}`, grossAmountCents: monthlyFeeCents, currency: "TWD",
  }));
  return db.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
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

describe("the first payment the friend saw (PostgreSQL, A21-10 review MAJOR-1)", () => {
  const snapshot = async (vendorId: string) => ({
    payments: await db.paymentTransaction.findMany({ where: { vendorId }, orderBy: { id: "asc" } }),
    subscriptions: await db.vendorSubscription.findMany({ where: { vendorId }, orderBy: { id: "asc" } }),
    attributions: await attributionOf(vendorId),
  });
  type Setup = { referrer: Awaited<ReturnType<typeof createReferrer>>; plan: Awaited<ReturnType<typeof createPlan>>; clickId: string };

  /** `before` runs before the page is opened, `change` while it is open. */
  const changes: [string, { before?: (setup: Setup) => Promise<unknown>; change: (setup: Setup) => Promise<unknown>; shown: number; charged: number; firstCheckout?: true }][] = [
    ["another referrer's link was opened in a second tab", {
      change: async () => clickLink((await createReferrer("second")).code.code), shown: DISCOUNTED_CENTS, charged: DISCOUNTED_CENTS,
      // With a waiting checkout: see the next test.
      firstCheckout: true,
    }],
    ["a new month began with a lower level", {
      before: ({ referrer }) => db.platformReferralMonthlyTier.create({
        data: { ownerUserId: referrer.user.id, monthKey: thisMonth(), payingVendorCount: 10, tier: "advanced", discountBps: 800, commissionRateBps: 2_200, source: "tier", calculatedAt: new Date() },
      }),
      change: async ({ clickId }) => {
        const now = new Date();
        const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 5));
        // From the 1st of a 31-day month, next month is past the click's 30 days: keep the referral valid.
        await db.platformReferralClick.update({ where: { id: clickId }, data: { expiresAt: new Date(nextMonth.getTime() + DAY) } });
        vi.useFakeTimers({ toFake: ["Date"], now: nextMonth });
      },
      shown: 228_200, charged: DISCOUNTED_CENTS,
    }],
    ["the click's 30 days ended", {
      change: ({ clickId }) => db.platformReferralClick.update({ where: { id: clickId }, data: { expiresAt: new Date(Date.now() - 1_000) } }), shown: DISCOUNTED_CENTS, charged: PRICE_CENTS,
    }],
    ["the referrer's agreed rates ended", {
      before: ({ referrer }) => setPlatformReferralTerms(db, { ownerUserId: referrer.user.id, expectedTermsId: null, discountBps: 1_500, commissionRateBps: 3_000, reason: "ok", actorId: "a", now: new Date() }),
      change: async ({ referrer }) => {
        const terms = await db.platformReferralNegotiatedTerms.findUniqueOrThrow({ where: { activeOwnerUserId: referrer.user.id } });
        await endPlatformReferralTerms(db, { ownerUserId: referrer.user.id, expectedTermsId: terms.id, reason: "ok", actorId: "a", now: new Date() });
      },
      shown: 210_800, charged: DISCOUNTED_CENTS,
    }],
    ["the plan's price changed", {
      change: ({ plan }) => db.billingPlan.update({ where: { id: plan.id }, data: { monthlyPriceCents: 298_000 } }), shown: DISCOUNTED_CENTS, charged: 283_100,
    }],
  ];

  it.each(changes)("asks again instead of charging another amount when %s", async (_label, { before, change, shown, charged, firstCheckout }) => {
    const setup = { referrer: await createReferrer(), plan: await createPlan() };
    const clickId = await clickLink(setup.referrer.code.code);
    await before?.({ ...setup, clickId });
    const { vendor } = await signUp();
    const form = await openForm(setup.plan.id);
    expect(form.get("shownFirstPaymentCents")).toBe(String(shown));
    // A checkout that is already waiting must stay exactly as it is.
    if (!firstCheckout) expect((await payment(checkoutId(await submit(form)))).grossAmountCents).toBe(shown);
    const unchanged = await snapshot(vendor.id);
    try {
      await change({ ...setup, clickId });

      // Only a page that is still about the same referral says that the amount changed.
      const [code, message] = firstCheckout ? ["confirm_price", "剛才的頁面不是最新的，沒有建立付款"] : ["price_changed", "方案金額有變動，沒有建立付款"];
      expect(await submit(form)).toBe(`/billing/plans?error=${code}`);
      expect(await snapshot(vendor.id)).toEqual(unchanged);

      const page = await planPage({ error: code! });
      expect(page).toContain(message);
      expect(shownFirstPayment(page, setup.plan.id)).toBe(String(charged));
      // Confirmed on the page that shows the new amount.
      const confirmed = await checkoutOf(setup.plan.id);
      expect(confirmed.grossAmountCents).toBe(charged);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks a merchant without a referral about a new list price before charging it, and keeps the old checkout until then (A22-01)", async () => {
    const plan = await createPlan();
    const { vendor } = await signUp();
    const form = await openForm(plan.id);
    const old = await payment(checkoutId(await submit(form)));
    expect(old.grossAmountCents).toBe(PRICE_CENTS);
    const unchanged = await snapshot(vendor.id);
    await db.billingPlan.update({ where: { id: plan.id }, data: { monthlyPriceCents: 298_000 } });

    // The page that still shows the old price starts nothing and changes nothing.
    expect(await submit(form)).toBe("/billing/plans?error=price_changed");
    expect(await snapshot(vendor.id)).toEqual(unchanged);

    const page = await planPage({ error: "price_changed" });
    expect(page).toContain("方案金額有變動，沒有建立付款");
    expect(page).toContain("NT$2,980");
    expect(shownFirstPayment(page, plan.id)).toBe("298000");
    const confirmed = await checkoutOf(plan.id);
    expect(confirmed).toMatchObject({ grossAmountCents: 298_000, status: "pending" });
    expect(confirmed.id).not.toBe(old.id);
    expect(await payment(old.id)).toMatchObject({ status: "expired", grossAmountCents: PRICE_CENTS });
  });

  it("activates an old checkout that is paid at its own price after the plan's price and quota changed (A22-01)", async () => {
    const plan = await createPlan();
    const { vendor } = await signUp();
    const old = await checkoutOf(plan.id);
    await db.billingPlan.update({ where: { id: plan.id }, data: { monthlyPriceCents: 298_000, includedStreamMinutes: 40 } });

    expect(await notify(old.orderNumber, PRICE_CENTS)).toBe(200);
    expect(await payment(old.id)).toMatchObject({ status: "paid", grossAmountCents: PRICE_CENTS });
    expect(await activePlan(vendor.id)).toMatchObject({ planId: plan.id });
    expect(await db.vendorUsageLimit.findUniqueOrThrow({ where: { vendorId: vendor.id } })).toMatchObject({ billingPlanId: plan.id, streamMinutesLimit: 40 });
  });

  it("leaves the waiting checkout alone when another link was opened meanwhile, and hands it out again at the same amount", async () => {
    const plan = await createPlan();
    const referrer = await createReferrer();
    await clickLink(referrer.code.code);
    const { vendor } = await signUp();
    const form = await openForm(plan.id);
    const waiting = checkoutId(await submit(form));
    await clickLink((await createReferrer("second")).code.code);
    expect(await submit(form)).toBe("/billing/plans?error=confirm_price");
    expect(await attributionOf(vendor.id)).toMatchObject([{ ownerUserId: referrer.user.id, discountBpsSnapshot: 500 }]);
    // Confirmed on the current page: the same amount, so still the same checkout with the referral it was made with (R-1 b).
    expect(checkoutId(await choosePlan(plan.id))).toBe(waiting);
    expect(await attributionOf(vendor.id)).toMatchObject([{ ownerUserId: referrer.user.id, discountBpsSnapshot: 500 }]);
  });

  it.each([
    ["showed no referral", false],
    ["showed a referral carried over from another device", true],
  ])("uses the link opened after a page that %s, once the friend has seen it (recheck MINOR-2)", async (_label, carried) => {
    const plan = await createPlan();
    const earlier = await createReferrer("earlier");
    const store = await signUp();
    if (carried) {
      await clickLink(earlier.code.code);
      const failed = await checkoutOf(plan.id);
      await paymentWebhookRoute(payUniNotify({ orderNumber: failed.orderNumber!, tradeNo: tradeNumber(), amountCents: DISCOUNTED_CENTS, tradeStatus: "2" }));
      runtime.cookies.clear();
    }
    const form = await openForm(plan.id);
    expect(form.has("platformReferralClickId")).toBe(false);
    expect(form.get("shownFirstPaymentCents")).toBe(String(carried ? DISCOUNTED_CENTS : PRICE_CENTS));
    const later = await createReferrer("later");
    const clickId = await clickLink(later.code.code);
    const unchanged = await snapshot(store.vendor.id);

    expect(await submit(form)).toBe("/billing/plans?error=confirm_price");
    expect(await snapshot(store.vendor.id)).toEqual(unchanged);
    const checkout = await checkoutOf(plan.id);
    expect(checkout.grossAmountCents).toBe(DISCOUNTED_CENTS);
    expect(await attributionOf(store.vendor.id)).toMatchObject([{ clickId, ownerUserId: later.user.id }]);
    await notify(checkout.orderNumber, DISCOUNTED_CENTS);
    expect(await commissionsOf(store.vendor.id)).toMatchObject([{ ownerUserId: later.user.id }]);
  });

  it("does not ask again for a new click of the same friend at the same amount, or for a link that does not count", async () => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    await clickLink(referrer.code.code);
    const { vendor } = await signUp();
    const form = await openForm(plan.id);
    const again = await clickLink(referrer.code.code);
    expect(again).not.toBe(form.get("platformReferralClickId"));
    expect((await payment(checkoutId(await submit(form)))).grossAmountCents).toBe(DISCOUNTED_CENTS);
    expect(await attributionOf(vendor.id)).toMatchObject([{ clickId: again, ownerUserId: referrer.user.id }]);

    // The store's own link, and one whose 30 days are over.
    const own = await signUp("own-link");
    runtime.cookies.clear();
    const plain = await openForm(plan.id);
    await clickLink((await getOrCreateSelfServePlatformReferralCode(db, { userId: own.user.id })).code.code);
    expect((await payment(checkoutId(await submit(plain)))).grossAmountCents).toBe(PRICE_CENTS);
    const late = await signUp("late-link");
    runtime.cookies.clear();
    const other = await openForm(plan.id);
    const expired = await clickLink(referrer.code.code);
    await db.platformReferralClick.update({ where: { id: expired }, data: { expiresAt: new Date(Date.now() - 1_000) } });
    expect((await payment(checkoutId(await submit(other)))).grossAmountCents).toBe(PRICE_CENTS);
    expect(await attributionOf(late.vendor.id)).toEqual([]);
  });

  it("creates nothing at all when the amount changed before the first checkout", async () => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    const clickId = await clickLink(referrer.code.code);
    const { vendor } = await signUp();
    const form = await openForm(plan.id);
    await db.platformReferralClick.update({ where: { id: clickId }, data: { expiresAt: new Date(Date.now() - 1_000) } });
    expect(await submit(form)).toBe("/billing/plans?error=price_changed");
    expect(await snapshot(vendor.id)).toEqual({ payments: [], subscriptions: [], attributions: [] });
  });

  it("only compares the submitted amount: a page without it, or a forged one, never starts a discounted payment", async () => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    await signUp("no-referral");
    // A page from before this field existed showed the plan's price.
    const old = await openForm(plan.id);
    old.delete("shownFirstPaymentCents");
    expect((await payment(checkoutId(await submit(old)))).grossAmountCents).toBe(PRICE_CENTS);

    await clickLink(referrer.code.code);
    const { vendor } = await signUp();
    const withReferral = await openForm(plan.id);
    withReferral.delete("shownFirstPaymentCents");
    expect(await submit(withReferral)).toBe("/billing/plans?error=confirm_price");
    for (const shownFirstPaymentCents of ["", "100", "235600.0", "2.356e5", String(PRICE_CENTS)]) {
      expect(await choosePlan(plan.id, { shownFirstPaymentCents })).toBe("/billing/plans?error=price_changed");
    }
    expect(await snapshot(vendor.id)).toEqual({ payments: [], subscriptions: [], attributions: [] });
  });
});

describe("a discounted click belongs to its store (PostgreSQL, A21-10 review MINOR-2)", () => {
  it("is not taken over by another store, and a late payment still earns the first payment and the renewals", async () => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    const clickId = await clickLink(referrer.code.code);
    const storeA = await signUp("store-a");
    const failed = await checkoutOf(plan.id);
    await paymentWebhookRoute(payUniNotify({ orderNumber: failed.orderNumber!, tradeNo: tradeNumber(), amountCents: DISCOUNTED_CENTS, tradeStatus: "2" }));
    expect((await payment(failed.id)).status).toBe("failed");

    // Another store on the same browser: no discount from this click, and it says how to get one.
    const storeB = await signUp("store-b");
    const page = await planPage();
    expect(page).toContain("請再點一次朋友給你的推薦連結");
    expect(page).not.toMatch(/第一期/u);
    expect((await checkoutOf(plan.id, { platformReferralClickId: clickId })).grossAmountCents).toBe(PRICE_CENTS);
    expect(await attributionOf(storeB.vendor.id)).toEqual([]);
    expect(await attributionOf(storeA.vendor.id)).toMatchObject([{ clickId, discountBpsSnapshot: 500 }]);

    // The first store's payment arrives late after all.
    expect(await notify(failed.orderNumber, DISCOUNTED_CENTS)).toBe(200);
    expect(await activePlan(storeA.vendor.id)).toMatchObject({ planId: plan.id });
    expect(await commissionsOf(storeA.vendor.id)).toMatchObject([{ kind: "first_payment", ownerUserId: referrer.user.id, commissionAmountCents: 47_120 }]);
    await moveFirstPaymentToLastMonth(storeA.vendor.id);
    await payInvoice(storeA.vendor.id, thisMonth(), PRICE_CENTS);
    expect(await commissionsOf(storeA.vendor.id)).toMatchObject([{ kind: "first_payment" }, { kind: "renewal", commissionAmountCents: 49_600 }]);

    // The same person's other store clicks the link again and gets its own discount.
    runtime.actor = storeB.actor;
    await clickLink(referrer.code.code);
    expect(await planPage()).toContain("第一期 95 折：NT$2,356");
  });
});

describe("which discounted checkout still needs its click (PostgreSQL, A21-10, A21-11)", () => {
  /** Store A: a discounted checkout that failed. Store B: the same browser. */
  async function failedDiscount() {
    const referrer = await createReferrer();
    const plan = await createPlan();
    const clickId = await clickLink(referrer.code.code);
    const storeA = await signUp("store-a");
    const checkout = await checkoutOf(plan.id);
    await paymentWebhookRoute(payUniNotify({ orderNumber: checkout.orderNumber!, tradeNo: tradeNumber(), amountCents: DISCOUNTED_CENTS, tradeStatus: "2" }));
    const [attribution] = await attributionOf(storeA.vendor.id);
    const later = (planId: string, status: string) => db.vendorSubscription.create({ data: { vendorId: storeA.vendor.id, planId, paymentMode: "platform", status } });
    const setStatus = (status: string) => db.vendorSubscription.update({ where: { id: attribution!.subscriptionId }, data: { status } });
    const storeB = await signUp("store-b");
    return { referrer, plan, clickId, checkout, attribution: attribution!, storeA, storeB, later, setStatus };
  }
  const offered = async (clickId: string) => offeredClickId(await planPage()) === clickId;

  it("releases it when a different plan was chosen later, also one that was not paid", async () => {
    const { plan, clickId, later } = await failedDiscount();
    const other = await later((await createPlan(498_000)).id, "payment_failed");
    expect(await offered(clickId)).toBe(true);
    // Choosing the first plan again after it does not bring the old checkout back.
    await later(plan.id, "payment_failed");
    expect(await offered(clickId)).toBe(true);
    await db.vendorSubscription.delete({ where: { id: other.id } });
    expect(await offered(clickId)).toBe(false);
  });

  it.each(["payment_failed", "payment_superseded"])("releases it once the store chose a different plan (%s)", async (status) => {
    const { plan, clickId, storeA, storeB, later, setStatus, referrer } = await failedDiscount();
    await setStatus(status);
    await later((await createPlan(0)).id, "active");
    expect(await offered(clickId)).toBe(true);
    expect((await checkoutOf(plan.id)).grossAmountCents).toBe(DISCOUNTED_CENTS);
    expect(await attributionOf(storeA.vendor.id)).toEqual([]);
    expect(await attributionOf(storeB.vendor.id)).toMatchObject([{ clickId, ownerUserId: referrer.user.id }]);
  });

  it("keeps it while the same plan was chosen again, and while the store only got the free closed-beta plan", async () => {
    const { plan, clickId, later, setStatus } = await failedDiscount();
    expect(await offered(clickId)).toBe(false);
    await setStatus("payment_superseded");
    // Given up without choosing again: nothing can activate it any more.
    expect(await offered(clickId)).toBe(true);
    const again = await later(plan.id, "payment_failed");
    expect(await offered(clickId)).toBe(false);
    await db.vendorSubscription.delete({ where: { id: again.id } });

    await setStatus("payment_failed");
    const beta = await db.billingPlan.upsert({ where: { code: BETA_PLAN.code }, update: {}, create: { ...BETA_PLAN } });
    await later(beta.id, "active");
    expect(await offered(clickId)).toBe(false);
  });

  it("releases it when the newest attempt at the same plan was given up or already used", async () => {
    const { plan, clickId, later, setStatus } = await failedDiscount();
    await setStatus("payment_superseded");
    const again = await later(plan.id, "payment_failed");
    expect(await offered(clickId)).toBe(false);
    for (const status of ["payment_superseded", "active", "payment_refunded"]) {
      await db.vendorSubscription.update({ where: { id: again.id }, data: { status } });
      expect(await offered(clickId)).toBe(true);
    }
  });
});

describe("two checkouts of the same store, from choosing to the callback (PostgreSQL, A21-10, A21-11)", () => {
  const FULL = { discountBpsSnapshot: 0, listPriceCentsSnapshot: PRICE_CENTS };
  const FIVE_PERCENT = { discountBpsSnapshot: 500, listPriceCentsSnapshot: PRICE_CENTS };
  const TEN_PERCENT = { discountBpsSnapshot: 1_000, listPriceCentsSnapshot: PRICE_CENTS };
  type Checkout = Awaited<ReturnType<typeof payment>>;
  const subscriptionOf = (checkout: Checkout) => (checkout.metadata as { platformSubscriptionId: string }).platformSubscriptionId;
  const pay = (checkout: Checkout) => notify(checkout.orderNumber, checkout.grossAmountCents);
  const fail = async (checkout: Checkout) => {
    await paymentWebhookRoute(payUniNotify({ orderNumber: checkout.orderNumber!, tradeNo: tradeNumber(), amountCents: checkout.grossAmountCents, tradeStatus: "2" }));
    expect((await payment(checkout.id)).status).toBe("failed");
  };
  const unused = async (vendorId: string) => (await openPlanSupersededPayments(db, vendorId)).map((row) => row.id);

  /** The first checkout failed, then the store chose the same plan again. */
  async function samePlanTwice(first: "list price" | "5%") {
    const referrer = await createReferrer();
    const plan = await createPlan();
    const store = await signUp();
    if (first === "5%") await clickLink(referrer.code.code);
    const one = await checkoutOf(plan.id);
    await fail(one);
    if (first === "list price") await clickLink(referrer.code.code);
    else await setPlatformReferralTerms(db, { ownerUserId: referrer.user.id, expectedTermsId: null, discountBps: 1_000, commissionRateBps: 3_000, reason: "ok", actorId: "a", now: new Date() });
    const two = await checkoutOf(plan.id);
    expect([one.grossAmountCents, two.grossAmountCents]).toEqual(first === "5%" ? [DISCOUNTED_CENTS, 223_200] : [PRICE_CENTS, DISCOUNTED_CENTS]);
    return { referrer, plan, one, two, ...store, snapshots: first === "5%" ? [FIVE_PERCENT, TEN_PERCENT] : [FULL, FIVE_PERCENT] };
  }

  /** `paid` activated the plan and earned the only commission; `other` waits for platform finance. */
  async function expectOnly(input: Awaited<ReturnType<typeof samePlanTwice>>, paid: Checkout, other: Checkout, snapshot: object) {
    const { vendor, referrer, plan } = input;
    expect(await db.vendorSubscription.findMany({ where: { vendorId: vendor.id, status: "active" } })).toMatchObject([{ id: subscriptionOf(paid), planId: plan.id }]);
    expect(await unused(vendor.id)).toEqual([other.id]);
    expect(await commissionsOf(vendor.id)).toMatchObject([{
      kind: "first_payment", ownerUserId: referrer.user.id, subscriptionId: subscriptionOf(paid), paymentTransactionId: paid.id,
      grossAmountCents: paid.grossAmountCents, commissionRateBpsSnapshot: 2_000, commissionAmountCents: paid.grossAmountCents / 5,
    }]);
    const attributions = await attributionOf(vendor.id);
    expect(attributions).toHaveLength(1);
    expect(attributions[0]).toMatchObject({ ownerUserId: referrer.user.id, codeSnapshot: referrer.code.code, subscriptionId: subscriptionOf(paid), ...snapshot });
  }

  it.each(["list price", "5%"] as const)("keeps the price of the first checkout (%s) when that one is paid first", async (first) => {
    const store = await samePlanTwice(first);
    await pay(store.one);
    // The referral and its later months belong to the checkout that was paid.
    expect(await attributionOf(store.vendor.id)).toMatchObject([{ subscriptionId: subscriptionOf(store.one), ...store.snapshots[0] }]);
    await pay(store.two);
    await pay(store.one); // repeated
    await expectOnly(store, store.one, store.two, store.snapshots[0]!);
    await moveFirstPaymentToLastMonth(store.vendor.id);
    await payInvoice(store.vendor.id, thisMonth(), PRICE_CENTS);
    expect(await commissionsOf(store.vendor.id)).toMatchObject([{ kind: "first_payment" }, { kind: "renewal", grossAmountCents: PRICE_CENTS }]);
  });

  it.each(["list price", "5%"] as const)("keeps the price of the second checkout when that one is paid first (the first was %s)", async (first) => {
    const store = await samePlanTwice(first);
    await pay(store.two);
    await pay(store.one);
    await expectOnly(store, store.two, store.one, store.snapshots[1]!);
  });

  it.each(["list price", "5%"] as const)("uses exactly one of both when they are paid at the same moment (the first was %s)", async (first) => {
    for (let round = 0; round < 4; round += 1) {
      const store = await samePlanTwice(first);
      await Promise.allSettled([pay(store.one), pay(store.two)]);
      // The provider repeats callbacks that ran into each other.
      await pay(store.one);
      await pay(store.two);
      const firstWon = (await activePlan(store.vendor.id))?.id === subscriptionOf(store.one);
      await expectOnly(store, firstWon ? store.one : store.two, firstWon ? store.two : store.one, store.snapshots[firstWon ? 0 : 1]!);
    }
  });

  it("does not activate the first checkout after A, B and A again; the newest one earns", async () => {
    const referrer = await createReferrer();
    const [a, b] = [await createPlan(), await createPlan(498_000)];
    await clickLink(referrer.code.code);
    const { vendor } = await signUp();
    const [one, between] = [await checkoutOf(a.id).then(async (row) => { await fail(row); return row; }), await checkoutOf(b.id)];
    await fail(between);
    const newest = await checkoutOf(a.id);

    await pay(one);
    expect(await activePlan(vendor.id)).toBeNull();
    expect(await commissionsOf(vendor.id)).toEqual([]);
    expect(await attributionOf(vendor.id)).toMatchObject([{ subscriptionId: subscriptionOf(newest) }]);
    await pay(newest);
    await pay(between);
    expect(await activePlan(vendor.id)).toMatchObject({ id: subscriptionOf(newest), planId: a.id });
    expect((await unused(vendor.id)).sort()).toEqual([one.id, between.id].sort());
    expect(await commissionsOf(vendor.id)).toMatchObject([{ paymentTransactionId: newest.id, commissionAmountCents: 47_120 }]);
    expect(await attributionOf(vendor.id)).toMatchObject([{ subscriptionId: subscriptionOf(newest), ...FIVE_PERCENT }]);
  });

  it("lets another store have the click only once the first store's discounted checkouts cannot activate any more", async () => {
    const store = await samePlanTwice("5%");
    const clickId = (await attributionOf(store.vendor.id))[0]!.clickId;
    await fail(store.two);
    const other = await signUp("other");
    expect(offeredClickId(await planPage())).toBeNull();

    // The first store takes a free plan instead: its old checkouts are over.
    runtime.actor = store.actor;
    const free = await createPlan(0);
    expect(await choosePlan(free.id)).toBe("/billing/plans?status=changed");
    runtime.actor = other.actor;
    expect(offeredClickId(await planPage())).toBe(clickId);
    const taken = await checkoutOf(store.plan.id);
    expect(taken.grossAmountCents).toBe(223_200);

    await pay(store.one);
    await pay(store.two);
    await pay(taken);
    expect(await activePlan(store.vendor.id)).toMatchObject({ planId: free.id });
    expect((await unused(store.vendor.id)).sort()).toEqual([store.one.id, store.two.id].sort());
    expect(await commissionsOf(store.vendor.id)).toEqual([]);
    expect(await commissionsOf(other.vendor.id)).toMatchObject([{ ownerUserId: store.referrer.user.id, paymentTransactionId: taken.id, commissionAmountCents: 44_640 }]);
    expect(await attributionOf(other.vendor.id)).toMatchObject([{ clickId, ...TEN_PERCENT }]);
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
    expect((await payInvoice(vendor.id, thisMonth(), 498_000)).status).toBe("paid");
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

  describe("a plan bought again after a refund in the same month (review MINOR-1)", () => {
    const effective = (rows: Awaited<ReturnType<typeof commissionsOf>>) => rows.filter((row) => row.serviceMonthKey === thisMonth() && row.status !== "void");

    async function refundedUpgrade(parts: [number, boolean][]) {
      const friend = await paidFriend();
      await moveFirstPaymentToLastMonth(friend.vendor.id);
      const [upgrade, next] = [await createPlan(498_000), await createPlan(598_000)];
      const refunded = await checkoutOf(upgrade.id);
      await notify(refunded.orderNumber, 498_000);
      for (const [amountCents, full] of parts) await refund(friend.vendor.id, refunded.orderNumber, amountCents, full);
      return { ...friend, next, refunded };
    }

    it.each([
      ["one full refund", [[498_000, true]]],
      ["a partial refund that takes the whole commission back", [[497_999, false]]],
    ] as [string, [number, boolean][]][])("earns the new payment's commission after %s", async (_label, parts) => {
      const { vendor, next, refunded, referrer } = await refundedUpgrade(parts);
      expect(effective(await commissionsOf(vendor.id)).flatMap((row) => row.ledgerEntries).reduce((sum, entry) => sum + entry.amountCents, 0)).toBe(0);

      const bought = await checkoutOf(next.id);
      await notify(bought.orderNumber, 598_000);
      await notify(bought.orderNumber, 598_000); // repeated
      await notify(refunded.orderNumber, 498_000); // the refunded payment's callback comes again

      const rows = await commissionsOf(vendor.id);
      expect(rows).toHaveLength(3);
      expect(effective(rows)).toMatchObject([{ kind: "plan_change", ownerUserId: referrer.user.id, paymentTransactionId: bought.id, commissionAmountCents: 119_600, ledgerEntries: [{ amountCents: 119_600 }] }]);
      expect(rows.find((row) => row.paymentTransactionId === refunded.id)).toMatchObject({ status: "void" });
      // The month is taken again: its invoice earns nothing more.
      await payInvoice(vendor.id, thisMonth(), 598_000);
      expect(await commissionsOf(vendor.id)).toHaveLength(3);
    });

    it("keeps one commission in force when a plan payment and an invoice of the month arrive together", async () => {
      for (let round = 0; round < 4; round += 1) {
        const { vendor, next } = await refundedUpgrade([[498_000, true]]);
        const bought = await checkoutOf(next.id);
        await Promise.allSettled([notify(bought.orderNumber, 598_000), payInvoice(vendor.id, thisMonth(), 598_000), notify(bought.orderNumber, 598_000)]);
        await notify(bought.orderNumber, 598_000);
        expect(effective(await commissionsOf(vendor.id))).toHaveLength(1);
      }
    });

    it("is limited to one commission in force per vendor and month by the database", async () => {
      const { vendor, next } = await refundedUpgrade([[498_000, true]]);
      const bought = await checkoutOf(next.id);
      await notify(bought.orderNumber, 598_000);
      await expect(db.platformReferralCommission.updateMany({ where: { vendorId: vendor.id, status: "void" }, data: { status: "pending" } })).rejects.toMatchObject({ code: "P2002" });
    });
  });

  describe("a refund while another plan payment of the store remains (recheck MINOR-A)", () => {
    const net = (row: { ledgerEntries: { amountCents: number }[] }) => row.ledgerEntries.reduce((sum, entry) => sum + entry.amountCents, 0);
    const paying = async (ownerUserId: string, asOf: Date) => (await countPayingReferredVendors(db, { ownerUserIds: [ownerUserId], asOf })).get(ownerUserId) ?? 0;
    const inTenDays = () => new Date(Date.now() + 10 * DAY);
    const dispute = (vendorId: string, orderNumber: string | null, eventType: "dispute_opened" | "dispute_lost" | "dispute_released") => processPaymentWebhook(PaymentWebhookPayload.parse({
      provider: "payuni", eventId: `evt-${eventType}-${randomUUID()}`, eventType, vendorId, orderNumber, disputeCaseId: `case-${orderNumber}`, currency: "TWD",
    }));
    const nextMonth = () => monthsAgo(-1);

    /** The first purchase and an upgrade to NT$4,980 in the same month. */
    async function upgradedInFirstMonth() {
      const friend = await paidFriend();
      const upgrade = await createPlan(498_000);
      const second = await checkoutOf(upgrade.id);
      await notify(second.orderNumber, 498_000);
      expect(await activePlan(friend.vendor.id)).toMatchObject({ planId: upgrade.id });
      expect(await commissionsOf(friend.vendor.id)).toMatchObject([{ kind: "first_payment" }]);
      return { ...friend, upgrade, second };
    }

    async function expectContinued(friend: Awaited<ReturnType<typeof upgradedInFirstMonth>>) {
      const rows = await commissionsOf(friend.vendor.id);
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.kind === "first_payment")).toMatchObject({ status: "void" });
      expect(net(rows.find((row) => row.kind === "first_payment")!)).toBe(0);
      const restored = rows.find((row) => row.status !== "void")!;
      expect(restored).toMatchObject({
        kind: "plan_change", invoiceId: null, ownerUserId: friend.referrer.user.id, paymentTransactionId: friend.second.id, serviceMonthKey: thisMonth(), monthKey: thisMonth(),
        grossAmountCents: 498_000, paidAmountCents: 498_000, commissionRateBpsSnapshot: 2_000, commissionAmountCents: 99_600,
      });
      return restored;
    }

    it("earns the month from the remaining payment, and every later month and the level go on", async () => {
      const friend = await upgradedInFirstMonth();
      await refund(friend.vendor.id, friend.checkout.orderNumber, DISCOUNTED_CENTS, true);
      expect(net(await expectContinued(friend))).toBe(99_600);
      expect(await paying(friend.referrer.user.id, inTenDays())).toBe(1);
      expect(await paying(friend.referrer.user.id, new Date())).toBe(0); // still within 7 days of that payment

      // Repeated callbacks change nothing.
      await notify(friend.second.orderNumber, 498_000);
      await notify(friend.checkout.orderNumber, DISCOUNTED_CENTS);
      expect(net(await expectContinued(friend))).toBe(99_600);

      await payInvoice(friend.vendor.id, nextMonth(), 498_000);
      expect((await commissionsOf(friend.vendor.id)).filter((row) => row.kind === "renewal")).toMatchObject([{ serviceMonthKey: nextMonth(), commissionAmountCents: 99_600 }]);

      // The remaining payment is refunded as well: the referral ends.
      await refund(friend.vendor.id, friend.second.orderNumber, 498_000, true);
      expect((await commissionsOf(friend.vendor.id)).filter((row) => row.serviceMonthKey === thisMonth()).map((row) => row.status)).toEqual(["void", "void"]);
      expect(await paying(friend.referrer.user.id, inTenDays())).toBe(0);
      await payInvoice(friend.vendor.id, monthsAgo(-2), 498_000);
      expect((await commissionsOf(friend.vendor.id)).filter((row) => row.kind === "renewal")).toHaveLength(1);
    });

    it("works the same when the first refund came in parts, and when the first payment was charged back", async () => {
      const parts = await upgradedInFirstMonth();
      await refund(parts.vendor.id, parts.checkout.orderNumber, 100_000, false);
      expect(await commissionsOf(parts.vendor.id)).toHaveLength(1); // the first payment still counts
      await refund(parts.vendor.id, parts.checkout.orderNumber, DISCOUNTED_CENTS - 100_000, true);
      expect(net(await expectContinued(parts))).toBe(99_600);

      const disputed = await upgradedInFirstMonth();
      await dispute(disputed.vendor.id, disputed.checkout.orderNumber, "dispute_opened");
      expect(await commissionsOf(disputed.vendor.id)).toHaveLength(1);
      await dispute(disputed.vendor.id, disputed.checkout.orderNumber, "dispute_lost");
      await dispute(disputed.vendor.id, disputed.checkout.orderNumber, "dispute_lost");
      expect(net(await expectContinued(disputed))).toBe(99_600);
    });

    it("counts only what is left of the remaining payment, and later refunds of it as usual", async () => {
      const friend = await upgradedInFirstMonth();
      await refund(friend.vendor.id, friend.second.orderNumber, 124_500, false); // a quarter, before it earned anything
      await refund(friend.vendor.id, friend.checkout.orderNumber, DISCOUNTED_CENTS, true);
      expect(net(await expectContinued(friend))).toBe(74_700);
      await refund(friend.vendor.id, friend.second.orderNumber, 249_000, false);
      expect(net(await expectContinued(friend))).toBe(24_900);
    });

    it("stays ended when nothing is left: the remaining payment was refunded first, or there is none", async () => {
      const both = await upgradedInFirstMonth();
      await refund(both.vendor.id, both.second.orderNumber, 498_000, true);
      expect(await commissionsOf(both.vendor.id)).toMatchObject([{ kind: "first_payment", status: "pending" }]);
      await refund(both.vendor.id, both.checkout.orderNumber, DISCOUNTED_CENTS, true);
      expect(await commissionsOf(both.vendor.id)).toMatchObject([{ kind: "first_payment", status: "void" }]);

      const only = await paidFriend();
      await refund(only.vendor.id, only.checkout.orderNumber, DISCOUNTED_CENTS, true);
      // Buying again later: full price, no referral, no commission, not counted.
      await clickLink(only.referrer.code.code);
      expect(await planPage()).not.toMatch(/第一期/u);
      const again = await checkoutOf((await createPlan(498_000)).id);
      expect(again.grossAmountCents).toBe(498_000);
      await notify(again.orderNumber, 498_000);
      await payInvoice(only.vendor.id, nextMonth(), 498_000);
      expect(await commissionsOf(only.vendor.id)).toMatchObject([{ kind: "first_payment", status: "void" }]);
      expect(await paying(only.referrer.user.id, inTenDays())).toBe(0);
    });

    it("earns a later month's second payment when the first one of that month is refunded", async () => {
      const { vendor, referrer } = await paidFriend();
      await moveFirstPaymentToLastMonth(vendor.id);
      const one = await checkoutOf((await createPlan(498_000)).id);
      await notify(one.orderNumber, 498_000);
      const next = await checkoutOf((await createPlan(598_000)).id);
      await notify(next.orderNumber, 598_000);
      await refund(vendor.id, one.orderNumber, 498_000, true);
      const rows = (await commissionsOf(vendor.id)).filter((row) => row.serviceMonthKey === thisMonth());
      expect(rows.filter((row) => row.status !== "void")).toMatchObject([{ kind: "plan_change", ownerUserId: referrer.user.id, paymentTransactionId: next.id, commissionAmountCents: 119_600 }]);
      expect(rows).toHaveLength(2);
    });

    it("keeps the referral when a later month's plan payment already earned, without a second commission", async () => {
      const { vendor, checkout, referrer } = await paidFriend();
      await moveFirstPaymentToLastMonth(vendor.id);
      const upgrade = await checkoutOf((await createPlan(498_000)).id);
      await notify(upgrade.orderNumber, 498_000);
      await refund(vendor.id, checkout.orderNumber, DISCOUNTED_CENTS, true);
      expect(await commissionsOf(vendor.id)).toMatchObject([{ kind: "first_payment", status: "void" }, { kind: "plan_change", status: "pending" }]);
      expect(await paying(referrer.user.id, inTenDays())).toBe(1);
      await payInvoice(vendor.id, nextMonth(), 498_000);
      expect((await commissionsOf(vendor.id)).at(-1)).toMatchObject({ kind: "renewal", commissionAmountCents: 99_600 });
    });

    it("uses the rate of the payment's month, and an administrator code's own rate", async () => {
      const level = await upgradedInFirstMonth();
      await db.platformReferralMonthlyTier.updateMany({ where: { ownerUserId: level.referrer.user.id }, data: { tier: "expert", commissionRateBps: 2_500 } });
      await refund(level.vendor.id, level.checkout.orderNumber, DISCOUNTED_CENTS, true);
      expect((await commissionsOf(level.vendor.id)).find((row) => row.kind === "plan_change")).toMatchObject({ commissionRateBpsSnapshot: 2_500, commissionAmountCents: 124_500 });

      const referrer = await createReferrer("admin-code");
      const code = await db.platformReferralCode.create({ data: { code: `ADM${randomUUID().slice(0, 8).toUpperCase()}`, ownerUserId: referrer.user.id, commissionRateBps: 1_250 } });
      await clickLink(code.code);
      const { vendor } = await signUp();
      const first = await checkoutOf((await createPlan()).id);
      await notify(first.orderNumber, PRICE_CENTS);
      await notify((await checkoutOf((await createPlan(498_000)).id)).orderNumber, 498_000);
      await refund(vendor.id, first.orderNumber, PRICE_CENTS, true);
      expect((await commissionsOf(vendor.id)).find((row) => row.kind === "plan_change")).toMatchObject({ commissionRateBpsSnapshot: 1_250, commissionAmountCents: 62_250 });
    });

    it.each([
      ["the platform stopped the store", (friend: Awaited<ReturnType<typeof upgradedInFirstMonth>>) => stopPlatformReferralForVendor(db, { vendorId: friend.vendor.id, reason: "ok", actorId: "a", now: new Date() })],
      ["the store was stopped and resumed after that payment", async (friend: Awaited<ReturnType<typeof upgradedInFirstMonth>>) => {
        await stopPlatformReferralForVendor(db, { vendorId: friend.vendor.id, reason: "ok", actorId: "a", now: new Date() });
        await resumePlatformReferralForVendor(db, { vendorId: friend.vendor.id, actorId: "a", now: new Date(Date.now() + 1_000) });
      }],
      ["the referrer manages the store's money", (friend: Awaited<ReturnType<typeof upgradedInFirstMonth>>) => db.vendorMember.create({ data: { vendorId: friend.vendor.id, userId: friend.referrer.user.id, role: "accountant", status: "active" } })],
      ["the referral code was switched off", (friend: Awaited<ReturnType<typeof upgradedInFirstMonth>>) => db.platformReferralCode.update({ where: { id: friend.referrer.code.id }, data: { isActive: false } })],
      ["the referrer's account is disabled", (friend: Awaited<ReturnType<typeof upgradedInFirstMonth>>) => db.user.update({ where: { id: friend.referrer.user.id }, data: { status: "disabled" } })],
    ])("earns nothing from the remaining payment when %s", async (_label, change) => {
      const friend = await upgradedInFirstMonth();
      await change(friend);
      await refund(friend.vendor.id, friend.checkout.orderNumber, DISCOUNTED_CENTS, true);
      expect(await commissionsOf(friend.vendor.id)).toMatchObject([{ kind: "first_payment", status: "void" }]);
    });

    it("uses the newest of several remaining payments, then the one before it", async () => {
      const friend = await upgradedInFirstMonth();
      const third = await checkoutOf((await createPlan(598_000)).id);
      await notify(third.orderNumber, 598_000);
      const inForce = async () => (await commissionsOf(friend.vendor.id)).filter((row) => row.status !== "void").map((row) => row.paymentTransactionId);
      await refund(friend.vendor.id, friend.checkout.orderNumber, DISCOUNTED_CENTS, true);
      expect(await inForce()).toEqual([third.id]);
      await refund(friend.vendor.id, third.orderNumber, 598_000, true);
      expect(await inForce()).toEqual([friend.second.id]);
    });

    describe("after finance voided the month's payout", () => {
      /** Voids the referrer's payout of this month, as the finance action does. */
      async function voidPayout(friend: Awaited<ReturnType<typeof upgradedInFirstMonth>>) {
        const net = (await commissionsOf(friend.vendor.id)).flatMap((row) => row.ledgerEntries).reduce((sum, entry) => sum + entry.amountCents, 0);
        const payout = await db.platformReferralPayout.create({ data: { ownerUserId: friend.referrer.user.id, monthKey: thisMonth(), commissionAmountCents: net, finalAmountCents: net } });
        await db.$transaction((tx) => voidPlatformReferralPayout(tx, { payoutId: payout.id, reason: "合成：可疑", occurredAt: new Date() }));
      }
      async function expectNothing(friend: Awaited<ReturnType<typeof upgradedInFirstMonth>>, commissions = 1) {
        const rows = await commissionsOf(friend.vendor.id);
        expect(rows).toHaveLength(commissions);
        expect(rows.map(net)).toEqual(rows.map(() => 0));
        expect(await paying(friend.referrer.user.id, inTenDays())).toBe(0);
        await payInvoice(friend.vendor.id, nextMonth(), 498_000);
        expect(await commissionsOf(friend.vendor.id)).toHaveLength(commissions);
      }

      it("a later refund of the first payment gives nothing back", async () => {
        const friend = await upgradedInFirstMonth();
        await voidPayout(friend);
        await refund(friend.vendor.id, friend.checkout.orderNumber, DISCOUNTED_CENTS, true);
        await notify(friend.second.orderNumber, 498_000);
        await expectNothing(friend);
      });

      it("a chargeback that opens, is withdrawn or is lost gives nothing back", async () => {
        const withdrawn = await upgradedInFirstMonth();
        await voidPayout(withdrawn);
        await dispute(withdrawn.vendor.id, withdrawn.checkout.orderNumber, "dispute_opened");
        await expectNothing(withdrawn);
        await dispute(withdrawn.vendor.id, withdrawn.checkout.orderNumber, "dispute_released");
        expect(await commissionsOf(withdrawn.vendor.id)).toHaveLength(1);

        const lost = await upgradedInFirstMonth();
        await voidPayout(lost);
        await dispute(lost.vendor.id, lost.checkout.orderNumber, "dispute_opened");
        await expect(dispute(lost.vendor.id, lost.checkout.orderNumber, "dispute_lost")).rejects.toThrow("沒有可沖銷的分潤餘額");
        await expectNothing(lost);
      });

      it("stays voided when the first payment had been refunded before", async () => {
        const friend = await upgradedInFirstMonth();
        await refund(friend.vendor.id, friend.checkout.orderNumber, DISCOUNTED_CENTS, true);
        const third = await checkoutOf((await createPlan(598_000)).id);
        await notify(third.orderNumber, 598_000); // no commission: the month is the upgrade's
        await voidPayout(friend);
        await refund(friend.vendor.id, friend.second.orderNumber, 498_000, true);
        await notify(third.orderNumber, 598_000);
        await expectNothing(friend, 2);
      });

      it("keeps the voided month closed while another month's plan payment goes on earning", async () => {
        const { vendor, checkout, referrer } = await paidFriend();
        await moveFirstPaymentToLastMonth(vendor.id);
        const upgrade = await checkoutOf((await createPlan(498_000)).id);
        await notify(upgrade.orderNumber, 498_000);
        const third = await checkoutOf((await createPlan(598_000)).id);
        await notify(third.orderNumber, 598_000);
        const payout = await db.platformReferralPayout.create({ data: { ownerUserId: referrer.user.id, monthKey: thisMonth(), commissionAmountCents: 99_600, finalAmountCents: 99_600 } });
        await db.$transaction((tx) => voidPlatformReferralPayout(tx, { payoutId: payout.id, reason: "ok", occurredAt: new Date() }));
        await db.$transaction((tx) => accruePlatformReferralPlanChangeCommission(tx, {
          vendorId: vendor.id, subscriptionId: (third.metadata as { platformSubscriptionId: string }).platformSubscriptionId, paymentTransactionId: third.id, providerName: "payuni", eventIdentity: "again",
          grossAmountCents: 598_000, currency: "TWD", occurredAt: new Date(), hasRefundedOrder: false,
        }));
        expect((await commissionsOf(vendor.id)).filter((row) => row.serviceMonthKey === thisMonth()).map(net)).toEqual([0]);
        await payInvoice(vendor.id, nextMonth(), 598_000);
        expect((await commissionsOf(vendor.id)).at(-1)).toMatchObject({ kind: "renewal", commissionAmountCents: 119_600 });
        expect((await payment(checkout.id)).status).toBe("paid");
      });
    });

    it("does not earn when a chargeback only opened, or was withdrawn", async () => {
      const friend = await upgradedInFirstMonth();
      await dispute(friend.vendor.id, friend.checkout.orderNumber, "dispute_opened");
      await dispute(friend.vendor.id, friend.checkout.orderNumber, "dispute_released");
      expect(await commissionsOf(friend.vendor.id)).toMatchObject([{ kind: "first_payment", status: "pending" }]);
    });

    it("does not use a payment that activated nothing", async () => {
      const friend = await paidFriend();
      const replaced = await checkoutOf((await createPlan(498_000)).id);
      await checkoutOf((await createPlan(598_000)).id);
      await notify(replaced.orderNumber, 498_000);
      expect((await payment(replaced.id)).status).toBe("paid");
      await refund(friend.vendor.id, friend.checkout.orderNumber, DISCOUNTED_CENTS, true);
      expect(await commissionsOf(friend.vendor.id)).toMatchObject([{ kind: "first_payment", status: "void" }]);
    });

    it("keeps one commission in force when refunds, callbacks, an invoice and the level job overlap", async () => {
      for (let round = 0; round < 5; round += 1) {
        const friend = await upgradedInFirstMonth();
        const third = await checkoutOf((await createPlan(598_000)).id);
        const retried = async (work: () => Promise<unknown>) => { for (let attempt = 0; attempt < 6; attempt += 1) { try { return await work(); } catch { /* sent again */ } } };
        await Promise.all([
          retried(() => refund(friend.vendor.id, friend.checkout.orderNumber, DISCOUNTED_CENTS, true)),
          notify(friend.second.orderNumber, 498_000),
          notify(third.orderNumber, 598_000),
          retried(() => payInvoice(friend.vendor.id, thisMonth(), 498_000)),
          ensurePlatformReferralMonths(db, { now: new Date() }),
        ]);
        expect((await payment(friend.checkout.id)).status).toBe("refunded");
        await notify(third.orderNumber, 598_000);
        const inForce = (await commissionsOf(friend.vendor.id)).filter((row) => row.status !== "void");
        expect(inForce).toHaveLength(1);
        expect([friend.second.id, third.id]).toContain(inForce[0]!.paymentTransactionId);
        expect(inForce[0]!.ledgerEntries.filter((entry) => entry.entryType === "accrual")).toHaveLength(1);
        expect(await paying(friend.referrer.user.id, inTenDays())).toBe(1);
      }
    });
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
