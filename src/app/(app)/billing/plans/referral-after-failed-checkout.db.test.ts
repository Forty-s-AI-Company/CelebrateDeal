import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A19-06 review MINOR-2 (A20-03): a vendor's platform referral survives a
// failed plan checkout. The link, the plan page, the checkout and the payment
// callback run for real against PostgreSQL; only the session, CSRF, step-up,
// navigation and the payment provider are synthetic. Each browser has its own
// cookies and signed-in store (AsyncLocalStorage), so stores can act at the
// same moment.
type Browser = {
  cookies: Map<string, string>;
  actor: null | { user: { id: string; mfaFactor: { id: string } }; vendor: Record<string, unknown> & { id: string }; member: { id: string; role: string } };
};
const runtime = vi.hoisted(() => ({
  browser: () => null as unknown as Browser,
  /** Runs when the provider sets up a checkout; throwing makes the setup fail. */
  onProviderSetup: null as null | ((transaction: { id: string }) => Promise<void>),
}));

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers()),
  cookies: vi.fn(async () => {
    const jar = runtime.browser().cookies;
    return {
      get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    };
  }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => {
    throw new Error(`redirect:${url}`);
  },
  notFound: (): never => {
    throw new Error("not_found");
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/csrf", () => ({
  assertServerActionSecurity: vi.fn(async () => undefined),
  getCsrfToken: vi.fn(async () => "csrf-synthetic"),
}));
// An async server component; renderToStaticMarkup cannot wait for it.
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));
vi.mock("@/lib/recent-mfa", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/recent-mfa")>()),
  requireRecentMfa: vi.fn(),
}));
vi.mock("@/lib/app-url", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/app-url")>()),
  getCanonicalAppUrl: () => "http://localhost:3000",
}));
// A local-only provider: the checkout stays pending unless the test makes the setup fail.
vi.mock("@/lib/payment-providers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payment-providers")>()),
  getPaymentProvider: () => ({
    id: "demo",
    checkoutReadiness: () => "local_only",
    createCheckoutSession: async ({ transaction }: { transaction: { id: string } }) => {
      await runtime.onProviderSetup?.(transaction);
      return { provider: "demo", mode: "manual", checkoutUrl: null, nextAction: "synthetic", externalRequired: true };
    },
  }),
}));
vi.mock("@/lib/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/auth")>();
  const finance = async () => {
    const { actor } = runtime.browser();
    if (!actor) throw new Error("redirect:/login");
    return { ...actor, session: { id: "synthetic-session", mfaVerifiedAt: new Date() } };
  };
  return { ...original, requireVendorFinance: finance, requireVendorOwnerFinance: finance, requireFinanceAdmin: async () => ({ id: "synthetic-admin" }) };
});

import AdminPlatformReferralPayoutsPage from "@/app/admin/billing/platform-referral-payouts/page";
import { GET as referralEntry } from "@/app/r/[code]/route";
import { listReferredVendors, parseReferredVendorFilters } from "@/lib/admin-referred-vendors";
import { getAuditLogDetail, parseAuditLogSearchParams, searchAuditLogs } from "@/lib/audit-log-search";
import { getDb } from "@/lib/db";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { capturePlatformReferralAttribution, PLATFORM_REFERRAL_COOKIE, REFERRAL_TAKEOVER_AUDIT_ACTION } from "@/lib/platform-referral";
import { getOrCreateSelfServePlatformReferralCode, loadPlatformReferralDashboard } from "@/lib/platform-referral-self-serve";
import { resumePlatformReferralForVendor, stopPlatformReferralForVendor } from "@/lib/platform-referral-vendor-stop";
import { selectBillingPlanAction } from "./actions";
import BillingPlansPage from "./page";

const db = getDb();
const browsers = new AsyncLocalStorage<Browser>();
runtime.browser = () => {
  const browser = browsers.getStore();
  if (!browser) throw new Error("no browser in this test step");
  return browser;
};

const PRICE_CENTS = 99_000;
/** 20% of NT$941: NT$990 with the 5% a new referrer's friends get, rounded up (A21-10). */
const COMMISSION_CENTS = 18_820;
const userIds: string[] = [];
const vendorIds: string[] = [];
const planIds: string[] = [];

async function createUser(label: string) {
  const suffix = randomUUID();
  const user = await db.user.create({ data: { name: `Retry ${label} ${suffix}`, email: `retry-${label}-${suffix}@example.test`, passwordHash: "synthetic" } });
  userIds.push(user.id);
  return user;
}

async function createReferrer(label = "referrer") {
  const user = await createUser(label);
  const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: user.id });
  return { user, code };
}

/** A code made by an administrator gives no discount, so another store may still take its click over (A21-10 MINOR-2). */
async function createAdminReferrer() {
  const user = await createUser("admin-code");
  return { user, code: await db.platformReferralCode.create({ data: { ownerUserId: user.id, code: `retry-admin-${randomUUID()}`, commissionRateBps: 1_500 } }) };
}

async function createPlan(monthlyPriceCents = PRICE_CENTS) {
  const plan = await db.billingPlan.create({ data: { code: `retry-${randomUUID()}`, name: "Retry plan", monthlyPriceCents, includedStreamMinutes: 60 } });
  planIds.push(plan.id);
  return plan;
}

/** A store with its owner signed in on one browser. */
async function createStore(label: string, cookies = new Map<string, string>()) {
  const user = await createUser(label);
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `Retry store ${suffix}`, slug: `retry-${suffix}`, email: `retry-store-${suffix}@example.test` } });
  vendorIds.push(vendor.id);
  const member = await db.vendorMember.create({ data: { vendorId: vendor.id, userId: user.id, role: "owner", status: "active" } });
  const browser: Browser = {
    cookies,
    actor: { user: { id: user.id, mfaFactor: { id: `factor-${user.id}` } }, vendor: { ...vendor, betaFeatureGrants: ["billing"] }, member: { id: member.id, role: "owner" } },
  };
  return { user, vendor, browser };
}

/** The same signed-in store on a device that never saw the referral link. */
const otherDevice = (browser: Browser): Browser => ({ ...browser, cookies: new Map() });

async function clickLink(browser: Browser, code: string) {
  const response = await referralEntry(new Request(`http://localhost:3000/r/${code}`), { params: Promise.resolve({ code }) });
  const value = response.cookies.get(PLATFORM_REFERRAL_COOKIE)?.value;
  if (!value) throw new Error("the link set no referral cookie");
  browser.cookies.set(PLATFORM_REFERRAL_COOKIE, value);
  return value;
}

const planPage = (browser: Browser) => browsers.run(browser, async () => renderToStaticMarkup(await BillingPlansPage({})));
const offeredClickId = (html: string) => /name="platformReferralClickId" value="([^"]+)"/u.exec(html)?.[1] ?? null;

/** Submits the plan form with the click id the plan page offered (or the one given). */
async function choosePlan(browser: Browser, planId: string, formClickId?: string | null) {
  const html = await planPage(browser);
  const clickId = formClickId === undefined ? offeredClickId(html) : formClickId;
  const form = new FormData();
  form.set("planId", planId);
  form.set("shownFirstPaymentCents", new RegExp(`name="planId" value="${planId}"/><input type="hidden" name="shownFirstPaymentCents" value="(\\d+)"`, "u").exec(html)?.[1] ?? "");
  if (clickId) form.set("platformReferralClickId", clickId);
  return browsers.run(browser, async () => {
    try {
      await selectBillingPlanAction(form);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith("redirect:")) return message.slice("redirect:".length);
      throw error;
    }
    throw new Error("the plan action did not redirect");
  });
}

function checkoutId(path: string) {
  const id = /transactionId=([^&]+)/u.exec(path)?.[1];
  if (!id) throw new Error(`no checkout in ${path}`);
  return decodeURIComponent(id);
}

async function callback(eventType: "paid" | "failed", transactionId: string, extra: Record<string, unknown> = {}) {
  const transaction = await db.paymentTransaction.findUniqueOrThrow({ where: { id: transactionId } });
  return processPaymentWebhook(PaymentWebhookPayload.parse({
    provider: "demo", eventId: `evt-retry-${randomUUID()}`, eventType, vendorId: transaction.vendorId,
    orderNumber: transaction.orderNumber, grossAmountCents: transaction.grossAmountCents, currency: "TWD", ...extra,
  }));
}

async function chooseAndFailSetup(browser: Browser, planId: string, formClickId?: string | null) {
  runtime.onProviderSetup = async () => {
    throw new Error("provider unavailable");
  };
  try {
    expect(await choosePlan(browser, planId, formClickId)).toBe("/billing/plans?error=checkout");
  } finally {
    runtime.onProviderSetup = null;
  }
}

/** One failed plan checkout, either while it is set up or reported by the provider. */
async function failCheckout(how: "setup" | "callback", browser: Browser, planId: string) {
  if (how === "setup") return chooseAndFailSetup(browser, planId);
  await callback("failed", checkoutId(await choosePlan(browser, planId)));
}

const attributionsOf = (vendorId: string) => db.platformReferralAttribution.findMany({
  where: { subscription: { vendorId } },
  select: { clickId: true, ownerUserId: true, subscription: { select: { status: true } } },
});
const commissionsOf = (vendorId: string) => db.platformReferralCommission.findMany({
  where: { vendorId },
  select: { ownerUserId: true, paymentTransactionId: true, commissionAmountCents: true, kind: true },
});
const held = (clickId: string, ownerUserId: string, status: string) => [{ clickId, ownerUserId, subscription: { status } }];

beforeEach(() => {
  runtime.onProviderSetup = null;
});

afterEach(async () => {
  const users = userIds.splice(0);
  const vendors = vendorIds.splice(0);
  const plans = planIds.splice(0);
  await db.platformReferralCommission.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.webhookEvent.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.platformReferralAttribution.deleteMany({ where: { OR: [{ ownerUserId: { in: users } }, { subscription: { vendorId: { in: vendors } } }] } });
  await db.auditLog.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.paymentTransaction.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.vendorSubscription.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.platformReferralCode.deleteMany({ where: { ownerUserId: { in: users } } });
  await db.vendorMember.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.vendor.deleteMany({ where: { id: { in: vendors } } });
  await db.billingPlan.deleteMany({ where: { id: { in: plans } } });
  await db.user.deleteMany({ where: { id: { in: users } } });
});

describe("a failed plan checkout keeps the vendor's platform referral (PostgreSQL, A20-03)", () => {
  it.each(["setup", "callback"] as const)("earns the referrer once after repeated %s failures, retried on a device without the referral cookie", async (how) => {
    const referrer = await createReferrer();
    const [planA, planB] = [await createPlan(), await createPlan()];
    const store = await createStore("friend");
    const clickId = await clickLink(store.browser, referrer.code.code);

    await failCheckout(how, store.browser, planA.id);
    expect(await attributionsOf(store.vendor.id)).toEqual(held(clickId, referrer.user.id, "payment_failed"));
    // The same plan again, another plan, and a different kind of failure in between.
    await failCheckout(how, otherDevice(store.browser), planA.id);
    await failCheckout(how === "setup" ? "callback" : "setup", otherDevice(store.browser), planB.id);
    await failCheckout(how, otherDevice(store.browser), planB.id);
    expect(await attributionsOf(store.vendor.id)).toEqual(held(clickId, referrer.user.id, "payment_failed"));

    const paidId = checkoutId(await choosePlan(otherDevice(store.browser), planA.id));
    await callback("paid", paidId);

    expect(await attributionsOf(store.vendor.id)).toEqual(held(clickId, referrer.user.id, "active"));
    expect(await commissionsOf(store.vendor.id)).toEqual([{ ownerUserId: referrer.user.id, paymentTransactionId: paidId, commissionAmountCents: COMMISSION_CENTS, kind: "first_payment" }]);
  });

  it("keeps an old free plan's referral that a failed checkout had already moved (review scenario A)", async () => {
    const referrer = await createReferrer();
    const [free, plan] = [await createPlan(0), await createPlan()];
    const store = await createStore("free-friend");
    const clickId = await clickLink(store.browser, referrer.code.code);
    const subscription = await db.vendorSubscription.create({ data: { vendorId: store.vendor.id, planId: free.id, paymentMode: "platform", status: "active" } });
    await db.platformReferralAttribution.create({
      data: { referralCodeId: referrer.code.id, clickId, subscriptionId: subscription.id, ownerUserId: referrer.user.id, codeSnapshot: referrer.code.code, commissionRateBpsSnapshot: 2_000 },
    });

    await failCheckout("setup", otherDevice(store.browser), plan.id);
    const paidId = checkoutId(await choosePlan(otherDevice(store.browser), plan.id));
    await callback("paid", paidId);

    expect(await commissionsOf(store.vendor.id)).toMatchObject([{ ownerUserId: referrer.user.id, paymentTransactionId: paidId }]);
  });

  it("does not extend the click's 30 days: a retry after them records no referrer", async () => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    const store = await createStore("late-friend");
    const clickId = await clickLink(store.browser, referrer.code.code);
    await failCheckout("callback", store.browser, plan.id);
    await db.platformReferralClick.update({ where: { id: clickId }, data: { expiresAt: new Date(Date.now() - 1_000) } });

    await callback("paid", checkoutId(await choosePlan(otherDevice(store.browser), plan.id)));

    expect(await commissionsOf(store.vendor.id)).toEqual([]);
  });
});

describe("the last valid click before paying still decides (PostgreSQL, A20-03)", () => {
  it("replaces the referral a failed checkout kept with a link clicked afterwards", async () => {
    const [first, second] = [await createReferrer("first"), await createReferrer("second")];
    const plan = await createPlan();
    const store = await createStore("friend");
    await clickLink(store.browser, first.code.code);
    await failCheckout("callback", store.browser, plan.id);

    const secondClick = await clickLink(store.browser, second.code.code);
    expect(offeredClickId(await planPage(store.browser))).toBe(secondClick);
    const paidId = checkoutId(await choosePlan(store.browser, plan.id));
    expect(await attributionsOf(store.vendor.id)).toEqual(held(secondClick, second.user.id, "pending_payment"));
    await callback("paid", paidId);

    expect(await commissionsOf(store.vendor.id)).toMatchObject([{ ownerUserId: second.user.id, paymentTransactionId: paidId }]);
    expect(await db.platformReferralAttribution.count({ where: { ownerUserId: first.user.id } })).toBe(0);
  });

  it.each(["the same discount", "no discount"])("uses the link opened last when an old page is submitted, also when the amount is the same (%s; A20-03 review MINOR-1)", async (label) => {
    const create = () => label === "no discount" ? createAdminReferrer() : createReferrer();
    const [first, second] = [await create(), await create()];
    const plan = await createPlan();
    const store = await createStore("friend");
    const firstClick = await clickLink(store.browser, first.code.code);
    await failCheckout("callback", store.browser, plan.id);
    const oldPage = offeredClickId(await planPage(store.browser));
    expect(oldPage).toBe(firstClick);
    const secondClick = await clickLink(store.browser, second.code.code);

    expect(await choosePlan(store.browser, plan.id, oldPage)).toBe("/billing/plans?error=confirm_price");
    expect(await attributionsOf(store.vendor.id)).toEqual(held(firstClick, first.user.id, "payment_failed"));

    const paidId = checkoutId(await choosePlan(store.browser, plan.id));
    await callback("paid", paidId);
    expect(await attributionsOf(store.vendor.id)).toEqual(held(secondClick, second.user.id, "active"));
    expect(await commissionsOf(store.vendor.id)).toMatchObject([{ ownerUserId: second.user.id, paymentTransactionId: paidId }]);
  });

  it("falls back to the kept referral when the newer click was taken by another store after the page was shown", async () => {
    const [first, second] = [await createReferrer("first"), await createReferrer("second")];
    const plan = await createPlan();
    const store = await createStore("friend");
    const firstClick = await clickLink(store.browser, first.code.code);
    await failCheckout("callback", store.browser, plan.id);
    const secondClick = await clickLink(store.browser, second.code.code);
    const offered = offeredClickId(await planPage(store.browser));
    expect(offered).toBe(secondClick);
    // Same browser, another store: it uses the second click first.
    const other = await createStore("other", store.browser.cookies);
    await choosePlan(other.browser, plan.id);

    await choosePlan(store.browser, plan.id, offered);

    expect(await attributionsOf(other.vendor.id)).toEqual(held(secondClick, second.user.id, "pending_payment"));
    expect(await attributionsOf(store.vendor.id)).toEqual(held(firstClick, first.user.id, "pending_payment"));
  });

  it("never changes the referrer of a store that has paid, also when its next plan checkout fails", async () => {
    const [first, second] = [await createReferrer("first"), await createReferrer("second")];
    const [plan, upgrade] = [await createPlan(), await createPlan()];
    const store = await createStore("friend");
    const firstClick = await clickLink(store.browser, first.code.code);
    await callback("paid", checkoutId(await choosePlan(store.browser, plan.id)));
    const secondClick = await clickLink(store.browser, second.code.code);
    expect(offeredClickId(await planPage(store.browser))).toBeNull();

    await chooseAndFailSetup(store.browser, upgrade.id, secondClick);
    await callback("paid", checkoutId(await choosePlan(store.browser, upgrade.id, secondClick)));

    expect(await attributionsOf(store.vendor.id)).toEqual(held(firstClick, first.user.id, "ended"));
    expect(await commissionsOf(store.vendor.id)).toMatchObject([{ ownerUserId: first.user.id }]);
  });
});

describe("the first payment of a plan that was chosen twice (PostgreSQL, A21-11)", () => {
  it("earns the referrer the commission although the referral had moved to the second selection", async () => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    const store = await createStore("friend");
    const clickId = await clickLink(store.browser, referrer.code.code);
    const first = checkoutId(await choosePlan(store.browser, plan.id));
    await callback("failed", first);
    const second = checkoutId(await choosePlan(store.browser, plan.id));

    await callback("paid", first);

    expect(await attributionsOf(store.vendor.id)).toEqual(held(clickId, referrer.user.id, "active"));
    const earned = [{ ownerUserId: referrer.user.id, paymentTransactionId: first, commissionAmountCents: COMMISSION_CENTS, kind: "first_payment" }];
    expect(await commissionsOf(store.vendor.id)).toEqual(earned);
    // The second collection goes back to the merchant and earns nothing.
    await callback("paid", second);
    expect(await commissionsOf(store.vendor.id)).toEqual(earned);
    expect(await db.webhookEvent.count({ where: { vendorId: store.vendor.id, eventId: `manual:plan-superseded:${second}` } })).toBe(1);
  });
});

describe("one click earns from one store only (PostgreSQL, A20-03)", () => {
  it("lets another store on the same browser use a failed checkout's click; the first store's referral is released", async () => {
    const referrer = await createAdminReferrer();
    const plan = await createPlan();
    const storeA = await createStore("a");
    const clickId = await clickLink(storeA.browser, referrer.code.code);
    const storeB = await createStore("b", storeA.browser.cookies);

    // While A's checkout is live, B cannot use the click.
    const firstCheckout = checkoutId(await choosePlan(storeA.browser, plan.id));
    expect(offeredClickId(await planPage(storeB.browser))).toBeNull();
    await callback("failed", firstCheckout);

    // After it failed, B can (as before), and A no longer holds it.
    expect(offeredClickId(await planPage(storeB.browser))).toBe(clickId);
    const checkoutB = checkoutId(await choosePlan(storeB.browser, plan.id));
    expect(await attributionsOf(storeA.vendor.id)).toEqual([]);
    expect(await attributionsOf(storeB.vendor.id)).toEqual(held(clickId, referrer.user.id, "pending_payment"));
    expect(offeredClickId(await planPage(storeA.browser))).toBeNull();

    // A pays without a referral, B earns the referrer the click's only commission.
    await callback("paid", checkoutId(await choosePlan(storeA.browser, plan.id, clickId)));
    await callback("paid", checkoutB);
    expect(await commissionsOf(storeA.vendor.id)).toEqual([]);
    expect(await commissionsOf(storeB.vendor.id)).toMatchObject([{ ownerUserId: referrer.user.id, paymentTransactionId: checkoutB }]);
  });

  it("keeps a platform audit record of the takeover that neither store can see (A20-03 review MINOR-2)", async () => {
    const referrer = await createAdminReferrer();
    const plan = await createPlan();
    const storeA = await createStore("a");
    const clickId = await clickLink(storeA.browser, referrer.code.code);
    const storeB = await createStore("b", storeA.browser.cookies);
    await failCheckout("callback", storeA.browser, plan.id);
    const released = await db.platformReferralAttribution.findFirstOrThrow({ where: { clickId } });
    const takeovers = () => db.auditLog.findMany({ where: { action: REFERRAL_TAKEOVER_AUDIT_ACTION, targetId: released.id } });

    // Moving its own referral to another selection is no takeover.
    await failCheckout("callback", storeA.browser, (await createPlan()).id);
    const own = await db.platformReferralAttribution.findFirstOrThrow({ where: { clickId } });
    expect(await db.auditLog.count({ where: { action: REFERRAL_TAKEOVER_AUDIT_ACTION, targetId: { in: [released.id, own.id] } } })).toBe(0);

    // The takeover fails after the release: the record goes with it.
    await expect(db.$transaction(async (tx) => {
      const subscription = await tx.vendorSubscription.create({ data: { vendorId: storeB.vendor.id, planId: plan.id, paymentMode: "platform", status: "pending_payment" } });
      await capturePlatformReferralAttribution(tx, { clickId, subscriptionId: subscription.id, buyer: { userId: storeB.user.id, vendorId: storeB.vendor.id }, pricing: { listPriceCents: PRICE_CENTS, discountBps: 0 } });
      expect(await tx.auditLog.count({ where: { action: REFERRAL_TAKEOVER_AUDIT_ACTION, targetId: own.id } })).toBe(1);
      throw new Error("checkout failed");
    })).rejects.toThrow("checkout failed");
    expect(await db.auditLog.count({ where: { action: REFERRAL_TAKEOVER_AUDIT_ACTION, targetId: own.id } })).toBe(0);
    expect(await attributionsOf(storeA.vendor.id)).toEqual(held(clickId, referrer.user.id, "payment_failed"));

    checkoutId(await choosePlan(storeB.browser, plan.id));
    expect(await takeovers()).toEqual([]);
    const today = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
    const search = async (vendor: string) => (await searchAuditLogs(db, parseAuditLogSearchParams({ vendor, from: today, to: today, action: REFERRAL_TAKEOVER_AUDIT_ACTION }).filters)).rows;
    const found = (await search("platform")).filter((row) => row.targetId === own.id);
    expect(found).toMatchObject([{ vendorId: null, actionLabel: "推薦點擊改由另一家商家使用，移除原商家的推薦歸因" }]);
    // What a merchant can ever read is bound to its own vendor id.
    for (const { vendor } of [storeA, storeB]) {
      expect(await search(vendor.id)).toEqual([]);
      expect(await db.auditLog.count({ where: { vendorId: vendor.id, action: REFERRAL_TAKEOVER_AUDIT_ACTION } })).toBe(0);
    }
    expect(JSON.stringify(await db.auditLog.findMany({ where: { vendorId: storeB.vendor.id } }))).not.toContain(storeA.vendor.id);

    // The platform's detail page shows who, whom and why.
    const { filters } = parseAuditLogSearchParams({ vendor: "platform", from: today, to: today, action: REFERRAL_TAKEOVER_AUDIT_ACTION });
    expect(await getAuditLogDetail(db, filters, found[0]!.id)).toMatchObject({
      before: { clickId, referrerUserId: referrer.user.id, vendorId: storeA.vendor.id, status: "payment_failed" },
      after: { clickId, referrerUserId: referrer.user.id, vendorId: storeB.vendor.id, previousVendorId: storeA.vendor.id, reason: "click_used_by_another_vendor" },
    });
  });

  it("gives the click back when the second store fails too, and never once a store paid with it", async () => {
    const referrer = await createAdminReferrer();
    const plan = await createPlan();
    const storeA = await createStore("a");
    const clickId = await clickLink(storeA.browser, referrer.code.code);
    const storeB = await createStore("b", storeA.browser.cookies);
    await failCheckout("setup", storeA.browser, plan.id);
    await failCheckout("callback", storeB.browser, plan.id);
    expect(await attributionsOf(storeB.vendor.id)).toEqual(held(clickId, referrer.user.id, "payment_failed"));

    await callback("paid", checkoutId(await choosePlan(storeA.browser, plan.id)));
    expect(await attributionsOf(storeB.vendor.id)).toEqual([]);
    expect(offeredClickId(await planPage(storeB.browser))).toBeNull();
    await callback("paid", checkoutId(await choosePlan(storeB.browser, plan.id, clickId)));

    expect(await commissionsOf(storeA.vendor.id)).toHaveLength(1);
    expect(await commissionsOf(storeB.vendor.id)).toEqual([]);
  });

  it("does not take another store's failed referral when the click is not usable by the buyer", async () => {
    const plan = await createPlan();
    // The referrer's own store must not take the click its friend still holds.
    const referrerStore = await createStore("self");
    const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: referrerStore.user.id });
    const friend = await createStore("friend");
    const clickId = await clickLink(friend.browser, code.code);
    await failCheckout("callback", friend.browser, plan.id);

    await choosePlan({ ...referrerStore.browser, cookies: friend.browser.cookies }, plan.id, clickId);

    expect(await attributionsOf(referrerStore.vendor.id)).toEqual([]);
    expect(await attributionsOf(friend.vendor.id)).toEqual(held(clickId, referrerStore.user.id, "payment_failed"));
  });
});

describe("a failed checkout's referral is not shown as a chosen plan (PostgreSQL, A20-03)", () => {
  const listed = async (query: string) => (await listReferredVendors(db, parseReferredVendorFilters({ q: query })));
  const adminPage = () => AdminPlatformReferralPayoutsPage({ searchParams: Promise.resolve({}) }).then((page) => renderToStaticMarkup(page));
  /** The "歸因數" cell of this code's row. */
  const attributionCount = (html: string, code: string) => {
    const row = html.split("<tr").find((part) => part.includes(`>${code}<`) && part.includes('name="active"'));
    return /tabular-nums text-slate-700">(\d+)</u.exec(row ?? "")?.[1];
  };

  it("counts and lists the store only while a plan is chosen, not after the checkout failed", async () => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    const store = await createStore("friend");
    await clickLink(store.browser, referrer.code.code);
    const pending = checkoutId(await choosePlan(store.browser, plan.id));
    expect((await loadPlatformReferralDashboard(db, referrer.user.id)).referredVendorCount).toBe(1);
    expect(await listed(store.vendor.slug)).toMatchObject({ total: 1, rows: [{ codeSnapshot: referrer.code.code, selectedAt: expect.any(Date) }] });
    expect(attributionCount(await adminPage(), referrer.code.code)).toBe("1");

    await callback("failed", pending);
    expect(await loadPlatformReferralDashboard(db, referrer.user.id)).toMatchObject({ referredVendorCount: 0, paidVendorCount: 0, commissionCount: 0 });
    expect(await listed(store.vendor.slug)).toMatchObject({ total: 0, rows: [] });
    expect(await listed(referrer.user.email)).toMatchObject({ total: 0, rows: [] });
    expect(attributionCount(await adminPage(), referrer.code.code)).toBe("0");

    await callback("paid", checkoutId(await choosePlan(otherDevice(store.browser), plan.id)));
    expect(await loadPlatformReferralDashboard(db, referrer.user.id)).toMatchObject({ referredVendorCount: 1, paidVendorCount: 1, commissionCount: 1 });
    expect(await listed(referrer.user.email)).toMatchObject({ total: 1, rows: [{ vendorId: store.vendor.id, selectedAt: expect.any(Date) }] });
    expect(attributionCount(await adminPage(), referrer.code.code)).toBe("1");
  });

  it.each([["after the checkout failed", true], ["while the checkout still waited", false]])("counts nobody once the store chose a free plan %s, and another store can use the click (A21-11 review MINOR-1)", async (_label, failed) => {
    const referrer = await createReferrer();
    const [plan, free] = [await createPlan(), await createPlan(0)];
    const store = await createStore("friend");
    const clickId = await clickLink(store.browser, referrer.code.code);
    const other = await createStore("other", store.browser.cookies);
    const pending = checkoutId(await choosePlan(store.browser, plan.id));
    if (failed) await callback("failed", pending);

    expect(await choosePlan(store.browser, free.id)).toBe("/billing/plans?status=changed");

    expect(await attributionsOf(store.vendor.id)).toEqual(held(clickId, referrer.user.id, "payment_superseded"));
    expect(await loadPlatformReferralDashboard(db, referrer.user.id)).toMatchObject({ referredVendorCount: 0, paidVendorCount: 0, commissionCount: 0 });
    expect(await listed(store.vendor.slug)).toMatchObject({ total: 0, rows: [] });
    expect(attributionCount(await adminPage(), referrer.code.code)).toBe("0");

    expect(offeredClickId(await planPage(other.browser))).toBe(clickId);
    await callback("paid", checkoutId(await choosePlan(other.browser, plan.id)));
    expect(await attributionsOf(store.vendor.id)).toEqual([]);
    expect(await attributionsOf(other.vendor.id)).toEqual(held(clickId, referrer.user.id, "active"));
    expect(await loadPlatformReferralDashboard(db, referrer.user.id)).toMatchObject({ referredVendorCount: 1, commissionCount: 1 });
  });

  it("stops and resumes a store across failed checkouts, still naming its referrer", async () => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    const store = await createStore("friend");
    await clickLink(store.browser, referrer.code.code);
    await failCheckout("callback", store.browser, plan.id);
    const serializable = { isolationLevel: "Serializable" } as const;

    await db.$transaction((tx) => stopPlatformReferralForVendor(tx, { vendorId: store.vendor.id, reason: "查核中", actorId: "synthetic-admin", now: new Date() }), serializable);
    expect(await listed(referrer.user.email)).toMatchObject({
      total: 1,
      rows: [{ vendorId: store.vendor.id, codeSnapshot: referrer.code.code, ownerEmail: referrer.user.email, selectedAt: null, stopReason: "查核中", resumedAt: null }],
    });
    // A checkout made during the stop fails too; the resume then works and only a new checkout earns.
    await failCheckout("callback", otherDevice(store.browser), plan.id);
    await db.$transaction((tx) => resumePlatformReferralForVendor(tx, { vendorId: store.vendor.id, actorId: "synthetic-admin", now: new Date() }), serializable);
    const paidId = checkoutId(await choosePlan(otherDevice(store.browser), plan.id));
    await callback("paid", paidId);
    expect(await commissionsOf(store.vendor.id)).toMatchObject([{ ownerUserId: referrer.user.id, paymentTransactionId: paidId }]);
  });

  it("earns nothing on a retry paid while the store is stopped", async () => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    const store = await createStore("friend");
    await clickLink(store.browser, referrer.code.code);
    await failCheckout("callback", store.browser, plan.id);
    await stopPlatformReferralForVendor(db, { vendorId: store.vendor.id, reason: "分身", actorId: "synthetic-admin", now: new Date() });

    await callback("paid", checkoutId(await choosePlan(otherDevice(store.browser), plan.id)));

    expect(await commissionsOf(store.vendor.id)).toEqual([]);
  });
});

describe("a paid callback after the failure (PostgreSQL, A20-03)", () => {
  // A21-02 F-3: a verified collection after the failure is no longer refused.
  it.each(["setup", "callback"] as const)("activates the plan after a %s failure and earns the referrer once", async (how) => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    const store = await createStore("friend");
    const clickId = await clickLink(store.browser, referrer.code.code);
    await failCheckout(how, store.browser, plan.id);
    const failed = await db.paymentTransaction.findFirstOrThrow({ where: { vendorId: store.vendor.id } });

    await callback("paid", failed.id);
    await callback("paid", failed.id);

    expect(await commissionsOf(store.vendor.id)).toMatchObject([{ ownerUserId: referrer.user.id, paymentTransactionId: failed.id }]);
    expect(await attributionsOf(store.vendor.id)).toEqual(held(clickId, referrer.user.id, "active"));
  });

  it.each(["setup", "callback"] as const)("earns nothing for the failed selection (%s) once another plan was chosen, before and after that one is paid", async (how) => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    const store = await createStore("friend");
    const clickId = await clickLink(store.browser, referrer.code.code);
    await failCheckout(how, store.browser, plan.id);
    const failed = await db.paymentTransaction.findFirstOrThrow({ where: { vendorId: store.vendor.id } });

    expect(await commissionsOf(store.vendor.id)).toEqual([]);
    expect(await attributionsOf(store.vendor.id)).toEqual(held(clickId, referrer.user.id, "payment_failed"));

    const paidId = checkoutId(await choosePlan(otherDevice(store.browser), (await createPlan()).id));
    // Recorded as paid with a work item for platform finance; the newer selection keeps the referral.
    await callback("paid", failed.id);
    expect(await commissionsOf(store.vendor.id)).toEqual([]);
    expect(await db.webhookEvent.count({ where: { vendorId: store.vendor.id, eventId: `manual:plan-superseded:${failed.id}` } })).toBe(1);
    await callback("paid", paidId);
    await callback("paid", failed.id);
    expect(await commissionsOf(store.vendor.id)).toMatchObject([{ paymentTransactionId: paidId }]);
    expect(await attributionsOf(store.vendor.id)).toEqual(held(clickId, referrer.user.id, "active"));
  });

  it("earns nothing when the callback names another payment mode, which skips the plan activation", async () => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    const store = await createStore("friend");
    await clickLink(store.browser, referrer.code.code);
    await failCheckout("callback", store.browser, plan.id);
    const failed = await db.paymentTransaction.findFirstOrThrow({ where: { vendorId: store.vendor.id } });

    await callback("paid", failed.id, { paymentMode: "byo" }).catch(() => undefined);

    expect(await commissionsOf(store.vendor.id)).toEqual([]);
    expect(await db.vendorSubscription.findMany({ where: { vendorId: store.vendor.id }, select: { status: true } })).toEqual([{ status: "payment_failed" }]);
  });
});

describe("failure, retry and payment at the same time (PostgreSQL, A20-03)", () => {
  it("keeps the referral of a checkout that was paid before its setup was reported as failed", async () => {
    const referrer = await createReferrer();
    const plan = await createPlan();
    const store = await createStore("friend");
    const clickId = await clickLink(store.browser, referrer.code.code);
    runtime.onProviderSetup = async (transaction) => {
      await callback("paid", transaction.id);
      throw new Error("the provider's answer was lost");
    };

    expect(await choosePlan(store.browser, plan.id)).toBe("/billing/plans?error=checkout");

    // Renewal commissions read this attribution every month.
    expect(await attributionsOf(store.vendor.id)).toEqual(held(clickId, referrer.user.id, "active"));
    expect(await commissionsOf(store.vendor.id)).toHaveLength(1);
  });

  it.each([
    ["failed and paid", ["failed", "paid"]],
    ["paid and failed", ["paid", "failed"]],
    ["two failed", ["failed", "failed"]],
    ["one failed", ["failed"]],
  ] as const)("ends with one referral and one commission when %s callbacks and two retries overlap", async (_label, events) => {
    for (let round = 0; round < 3; round += 1) {
      const referrer = await createReferrer();
      const [plan, otherPlan] = [await createPlan(), await createPlan()];
      const store = await createStore("friend");
      const clickId = await clickLink(store.browser, referrer.code.code);
      const first = checkoutId(await choosePlan(store.browser, plan.id));

      // A callback may be refused (paid after failed) or give up after its retries; the provider sends it again.
      const callbacks = Promise.allSettled(events.map((eventType) => callback(eventType, first)));
      // The buyer always gets an answer from the plan form, never an unhandled database error.
      await Promise.all([
        choosePlan(store.browser, plan.id, clickId),
        choosePlan(otherDevice(store.browser), otherPlan.id, null),
      ]);
      await callbacks;
      expect(await attributionsOf(store.vendor.id)).toMatchObject([{ clickId, ownerUserId: referrer.user.id }]);

      // Whatever checkout is still open then gets paid. (The first one may have
      // been paid after a retry replaced it: that payment earns nothing.)
      // When one retry got the first checkout back just before its failure
      // arrived and the other was asked to try again, nothing is open: the
      // buyer chooses once more.
      const undecided = { where: { vendorId: store.vendor.id, status: { in: ["pending_payment", "active"] } } };
      if (await db.vendorSubscription.count(undecided) === 0) checkoutId(await choosePlan(store.browser, plan.id, clickId));
      const open = await db.vendorSubscription.findFirst({ where: { vendorId: store.vendor.id, status: "pending_payment" } });
      if (open) {
        const payment = await db.paymentTransaction.findFirstOrThrow({ where: { vendorId: store.vendor.id, metadata: { path: ["platformSubscriptionId"], equals: open.id } } });
        await callback("paid", payment.id);
      }
      expect(await commissionsOf(store.vendor.id)).toMatchObject([{ ownerUserId: referrer.user.id, commissionAmountCents: COMMISSION_CENTS }]);
      expect(await attributionsOf(store.vendor.id)).toMatchObject([{ clickId, ownerUserId: referrer.user.id }]);
    }
  });

  it.each([1, 2, 3, 4])("gives a failed checkout's click to exactly one store when both choose a plan at once (round %i)", async () => {
    const referrer = await createAdminReferrer();
    const plan = await createPlan();
    const storeA = await createStore("a");
    const clickId = await clickLink(storeA.browser, referrer.code.code);
    const storeB = await createStore("b", new Map(storeA.browser.cookies));
    const storeC = await createStore("c", new Map(storeA.browser.cookies));
    await failCheckout("callback", storeA.browser, plan.id);

    const outcomes = await Promise.all([
      choosePlan(otherDevice(storeA.browser), plan.id, null),
      choosePlan(storeB.browser, plan.id, clickId),
      choosePlan(storeC.browser, plan.id, clickId),
    ]);
    expect(await db.platformReferralAttribution.findMany({ where: { clickId }, select: { ownerUserId: true, subscription: { select: { status: true } } } }))
      .toEqual([{ ownerUserId: referrer.user.id, subscription: { status: "pending_payment" } }]);

    for (const outcome of outcomes) if (outcome.includes("transactionId=")) await callback("paid", checkoutId(outcome));
    const vendors = [storeA, storeB, storeC].map((store) => store.vendor.id);
    expect(await db.platformReferralCommission.count({ where: { vendorId: { in: vendors } } })).toBe(1);
  });
});
