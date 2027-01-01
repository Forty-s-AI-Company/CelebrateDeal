import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// M-1: a platform referral survives the real path a new friend takes —
// click /r/<code>, sign up or log in (the URL loses ?referral=1), open the
// plan page from the menu, pass the MFA step-up, choose a plan — and the
// attribution is created in PostgreSQL. Only the session, CSRF, step-up,
// navigation and payment-provider boundaries are synthetic; the click,
// the cookie value, the plan page decision and the checkout run for real.
const runtime = vi.hoisted(() => ({
  cookies: new Map<string, string>(),
  actor: null as null | { user: { id: string; mfaFactor: { id: string } }; vendor: Record<string, unknown>; member: { id: string; role: string } },
  mfaRequired: false,
}));

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers()),
  cookies: vi.fn(async () => ({
    get: (name: string) => (runtime.cookies.has(name) ? { name, value: runtime.cookies.get(name)! } : undefined),
    getAll: () => [...runtime.cookies].map(([name, value]) => ({ name, value })),
  })),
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
vi.mock("@/lib/recent-mfa", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/recent-mfa")>()),
  requireRecentMfa: vi.fn(() => {
    if (runtime.mfaRequired) throw new Error("redirect:/mfa/verify?reason=step_up&next=%2Fbilling%2Fplans");
  }),
}));
vi.mock("@/lib/app-url", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/app-url")>()),
  getCanonicalAppUrl: () => "http://localhost:3000",
}));
// A local-only provider without an adapter: the checkout stays pending, no money moves.
vi.mock("@/lib/payment-providers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payment-providers")>()),
  getPaymentProvider: () => ({ id: "demo", checkoutReadiness: () => "local_only" }),
}));
vi.mock("@/lib/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/auth")>();
  const finance = async () => {
    if (!runtime.actor) throw new Error("redirect:/login");
    return { ...runtime.actor, session: { id: "synthetic-session", mfaVerifiedAt: new Date() } };
  };
  return { ...original, requireVendorFinance: finance, requireVendorOwnerFinance: finance };
});

import { GET as referralEntry } from "@/app/r/[code]/route";
import { BETA_PLAN, BETA_PLAN_CODE } from "@/lib/beta-plan";
import { applyBetaPlan } from "@/lib/beta-plan-admin";
import { getDb } from "@/lib/db";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { PLATFORM_REFERRAL_COOKIE } from "@/lib/platform-referral";
import { getOrCreateSelfServePlatformReferralCode } from "@/lib/platform-referral-self-serve";
import { selectBillingPlanAction } from "./actions";
import BillingPlansPage from "./page";

const db = getDb();
const userIds: string[] = [];
const vendorIds: string[] = [];
const planIds: string[] = [];
/** NT$990 with the 5% a new referrer's friends get, rounded up to whole dollars (A21-10). */
const FIRST_PAYMENT_CENTS = 94_100;

async function createUser(label: string) {
  const suffix = randomUUID();
  const user = await db.user.create({ data: { name: `Flow ${label} ${suffix}`, email: `flow-${label}-${suffix}@example.test`, passwordHash: "synthetic" } });
  userIds.push(user.id);
  return user;
}

/** "Sign up": a new account with its own store, as the onboarding creates it. */
async function signUp(label: string) {
  const user = await createUser(label);
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `Flow store ${suffix}`, slug: `flow-${suffix}`, email: `flow-store-${suffix}@example.test` } });
  vendorIds.push(vendor.id);
  const member = await db.vendorMember.create({ data: { vendorId: vendor.id, userId: user.id, role: "owner", status: "active" } });
  runtime.actor = {
    user: { id: user.id, mfaFactor: { id: `factor-${user.id}` } },
    vendor: { ...vendor, betaFeatureGrants: ["billing"] },
    member: { id: member.id, role: "owner" },
  };
  return { user, vendor };
}

async function clickReferralLink(code: string) {
  const response = await referralEntry(new Request(`http://localhost:3000/r/${code}`), { params: Promise.resolve({ code }) });
  const value = response.cookies.get(PLATFORM_REFERRAL_COOKIE)?.value;
  if (value) runtime.cookies.set(PLATFORM_REFERRAL_COOKIE, value);
  return { response, value };
}

async function choosePlan(planId: string, platformReferralClickId: string | null, forgedAmount?: string) {
  const form = new FormData();
  form.set("planId", planId);
  const shown = new RegExp(`name="planId" value="${planId}"/><input type="hidden" name="shownFirstPaymentCents" value="(\\d+)"`, "u").exec(renderToStaticMarkup(await BillingPlansPage({})))?.[1];
  if (forgedAmount ?? shown) form.set("shownFirstPaymentCents", (forgedAmount ?? shown)!);
  if (platformReferralClickId) form.set("platformReferralClickId", platformReferralClickId);
  try {
    await selectBillingPlanAction(form);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "no-redirect";
}

function renderedClickId(html: string) {
  return /name="platformReferralClickId" value="([^"]+)"/u.exec(html)?.[1] ?? null;
}

beforeEach(() => {
  runtime.cookies.clear();
  runtime.actor = null;
  runtime.mfaRequired = false;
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

describe("platform referral from link to attribution (PostgreSQL, M-1)", () => {
  it("keeps the referral through sign-up, a plain plan-page visit and the MFA step-up, then attributes the purchase", async () => {
    const referrer = await createUser("referrer");
    const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: referrer.id });
    const plan = await db.billingPlan.create({ data: { code: `flow-${randomUUID()}`, name: "Flow plan", monthlyPriceCents: 99_000, includedStreamMinutes: 60 } });
    planIds.push(plan.id);

    // 1. The friend, not signed in, clicks the link.
    const { response, value: clickId } = await clickReferralLink(code.code);
    expect(response.headers.get("location")).toContain("/billing/plans");
    expect(clickId).toBeTruthy();
    const click = await db.platformReferralClick.findUniqueOrThrow({ where: { id: clickId! } });
    const expiresAt = click.expiresAt;

    // 2. The plan page needs a session: the friend is sent to log in / sign up.
    await expect(BillingPlansPage({})).rejects.toThrow("redirect:/login");

    // 3. They sign up and later open the plan page from the menu (no ?referral=1).
    const { user, vendor } = await signUp("friend");
    const firstVisit = renderToStaticMarkup(await BillingPlansPage({}));
    expect(firstVisit).toContain("你是透過朋友的推薦連結來的");
    expect(firstVisit).not.toContain(referrer.name);
    expect(renderedClickId(firstVisit)).toBe(clickId);

    // 4. Choosing a plan first asks for a fresh MFA; they come back to the plain page.
    runtime.mfaRequired = true;
    await expect(choosePlan(plan.id, renderedClickId(firstVisit))).resolves.toBe("redirect:/mfa/verify?reason=step_up&next=%2Fbilling%2Fplans");
    expect(await db.vendorSubscription.count({ where: { vendorId: vendor.id } })).toBe(0);
    runtime.mfaRequired = false;
    const afterMfa = renderToStaticMarkup(await BillingPlansPage({}));
    expect(renderedClickId(afterMfa)).toBe(clickId);

    // 5. Choosing the plan creates the attribution for the friend's store.
    const outcome = await choosePlan(plan.id, renderedClickId(afterMfa));
    expect(outcome).toMatch(/^redirect:\/billing\/plans\?status=checkout&transactionId=/u);
    const subscription = await db.vendorSubscription.findFirstOrThrow({ where: { vendorId: vendor.id, planId: plan.id } });
    expect(subscription.status).toBe("pending_payment");
    const attribution = await db.platformReferralAttribution.findUniqueOrThrow({ where: { subscriptionId: subscription.id } });
    expect(attribution).toMatchObject({ ownerUserId: referrer.id, clickId, codeSnapshot: code.code, commissionRateBpsSnapshot: code.commissionRateBps });
    expect(attribution.ownerUserId).not.toBe(user.id);
    // The 30-day window was not extended along the way.
    expect((await db.platformReferralClick.findUniqueOrThrow({ where: { id: clickId! } })).expiresAt).toEqual(expiresAt);
  });

  it("does not let a form field or another click id stand in for the cookie", async () => {
    const referrer = await createUser("referrer-a");
    const other = await createUser("referrer-b");
    const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: referrer.id });
    const otherCode = (await getOrCreateSelfServePlatformReferralCode(db, { userId: other.id })).code;
    const plan = await db.billingPlan.create({ data: { code: `flow-${randomUUID()}`, name: "Flow plan", monthlyPriceCents: 99_000, includedStreamMinutes: 60 } });
    planIds.push(plan.id);

    const { value: clickId } = await clickReferralLink(code.code);
    // Another referrer's click exists in the database but is not this browser's cookie.
    const foreignClick = await db.platformReferralClick.create({
      data: { referralCodeId: otherCode.id, visitorId: randomUUID(), landingPath: "/billing/plans", expiresAt: new Date(Date.now() + 60_000) },
    });
    const { vendor } = await signUp("friend-forged");

    // Neither with the amount of the page nor with a forged one.
    expect(await choosePlan(plan.id, foreignClick.id)).toBe("redirect:/billing/plans?error=confirm_price");
    expect(await db.vendorSubscription.count({ where: { vendorId: vendor.id } })).toBe(0);
    expect(await choosePlan(plan.id, foreignClick.id, "99000")).toBe("redirect:/billing/plans?error=confirm_price");
    expect(await db.vendorSubscription.count({ where: { vendorId: vendor.id } })).toBe(0);
    // Without this browser's cookie the foreign click still gives no referral and no discount.
    runtime.cookies.clear();
    expect(await choosePlan(plan.id, foreignClick.id)).toContain("status=checkout");
    const subscription = await db.vendorSubscription.findFirstOrThrow({ where: { vendorId: vendor.id, planId: plan.id } });
    expect(await db.platformReferralAttribution.findUnique({ where: { subscriptionId: subscription.id } })).toBeNull();
    expect(clickId).not.toBe(foreignClick.id);
  });
});

/** The pending plan checkout the redirect points at. */
function checkoutTransactionId(outcome: string) {
  const id = /transactionId=([^&]+)/u.exec(outcome)?.[1];
  if (!id) throw new Error(`no checkout in ${outcome}`);
  return decodeURIComponent(id);
}

async function createPlan(label: string) {
  const plan = await db.billingPlan.create({ data: { code: `flow-${label}-${randomUUID()}`, name: `Flow ${label}`, monthlyPriceCents: 99_000, includedStreamMinutes: 60 } });
  planIds.push(plan.id);
  return plan;
}

describe("platform referral is not lost between plan selections (PostgreSQL, review R-1)", () => {
  it("(a) carries the referral to a plan chosen again on a device without the referral cookie, and the payment earns the referrer", async () => {
    const referrer = await createUser("r1a-referrer");
    const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: referrer.id });
    const planA = await createPlan("a");
    const planB = await createPlan("b");

    const { value: clickId } = await clickReferralLink(code.code);
    const { vendor } = await signUp("r1a-friend");
    await choosePlan(planA.id, clickId!);
    const firstSelection = await db.vendorSubscription.findFirstOrThrow({ where: { vendorId: vendor.id, planId: planA.id } });
    expect(await db.platformReferralAttribution.findUnique({ where: { subscriptionId: firstSelection.id } })).toMatchObject({ clickId });

    // Another device: no referral cookie, no click id in the form.
    runtime.cookies.clear();
    const outcome = await choosePlan(planB.id, null);
    expect(outcome).toMatch(/^redirect:\/billing\/plans\?status=checkout&transactionId=/u);

    const secondSelection = await db.vendorSubscription.findFirstOrThrow({ where: { vendorId: vendor.id, planId: planB.id } });
    expect(await db.vendorSubscription.findUniqueOrThrow({ where: { id: firstSelection.id } })).toMatchObject({ status: "payment_superseded" });
    expect(await db.platformReferralAttribution.findMany({ where: { subscription: { vendorId: vendor.id } }, select: { subscriptionId: true, clickId: true, ownerUserId: true } }))
      .toEqual([{ subscriptionId: secondSelection.id, clickId, ownerUserId: referrer.id }]);

    // Paying the new selection earns the referrer the first-payment commission.
    const transaction = await db.paymentTransaction.findUniqueOrThrow({ where: { id: checkoutTransactionId(outcome) } });
    await processPaymentWebhook(PaymentWebhookPayload.parse({
      provider: "demo", eventId: `evt-r1a-${randomUUID()}`, eventType: "paid", vendorId: vendor.id,
      orderNumber: transaction.orderNumber, grossAmountCents: FIRST_PAYMENT_CENTS, currency: "TWD",
    }));
    await expect(db.platformReferralCommission.findUniqueOrThrow({ where: { paymentTransactionId: transaction.id } }))
      .resolves.toMatchObject({ ownerUserId: referrer.id, subscriptionId: secondSelection.id, kind: "first_payment", commissionAmountCents: 18_820 });
  });

  it("(a) does not carry a referral whose click expired, or whose code was deactivated", async () => {
    const referrer = await createUser("r1a-expired-referrer");
    const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: referrer.id });
    const planA = await createPlan("a");
    const planB = await createPlan("b");
    const planC = await createPlan("c");

    const { value: clickId } = await clickReferralLink(code.code);
    const { vendor } = await signUp("r1a-expired-friend");
    await choosePlan(planA.id, clickId!);
    runtime.cookies.clear();

    await db.platformReferralClick.update({ where: { id: clickId! }, data: { expiresAt: new Date(Date.now() - 1_000) } });
    await choosePlan(planB.id, null);
    const planBSelection = await db.vendorSubscription.findFirstOrThrow({ where: { vendorId: vendor.id, planId: planB.id } });
    expect(await db.platformReferralAttribution.findUnique({ where: { subscriptionId: planBSelection.id } })).toBeNull();

    await db.platformReferralClick.update({ where: { id: clickId! }, data: { expiresAt: new Date(Date.now() + 60_000) } });
    await db.platformReferralCode.update({ where: { id: code.id }, data: { isActive: false } });
    await choosePlan(planC.id, null);
    const planCSelection = await db.vendorSubscription.findFirstOrThrow({ where: { vendorId: vendor.id, planId: planC.id } });
    expect(await db.platformReferralAttribution.findUnique({ where: { subscriptionId: planCSelection.id } })).toBeNull();
  });

  it("(a) the referral cookie wins over the carried referral: the last click counts", async () => {
    const first = await createUser("r1a-first-referrer");
    const second = await createUser("r1a-second-referrer");
    const firstCode = (await getOrCreateSelfServePlatformReferralCode(db, { userId: first.id })).code;
    const secondCode = (await getOrCreateSelfServePlatformReferralCode(db, { userId: second.id })).code;
    const planA = await createPlan("a");
    const planB = await createPlan("b");

    const { value: firstClick } = await clickReferralLink(firstCode.code);
    const { vendor } = await signUp("r1a-last-click-friend");
    await choosePlan(planA.id, firstClick!);
    const { value: secondClick } = await clickReferralLink(secondCode.code);
    await choosePlan(planB.id, secondClick!);

    expect(await db.platformReferralAttribution.findMany({ where: { subscription: { vendorId: vendor.id } }, select: { ownerUserId: true, clickId: true } }))
      .toEqual([{ ownerUserId: second.id, clickId: secondClick }]);
  });

  it("(b) adds the referral to a reused checkout that was chosen before the friend clicked the link", async () => {
    const referrer = await createUser("r1b-referrer");
    // An administrator's code gives no discount, so the pending checkout still has the right price.
    const code = await db.platformReferralCode.create({ data: { code: `flow-admin-${randomUUID()}`, ownerUserId: referrer.id, commissionRateBps: 1_500 } });
    const plan = await createPlan("p");

    // The friend signed up and chose the plan on their own, without paying.
    const { vendor } = await signUp("r1b-friend");
    const firstOutcome = await choosePlan(plan.id, null);
    const subscription = await db.vendorSubscription.findFirstOrThrow({ where: { vendorId: vendor.id, planId: plan.id } });
    expect(await db.platformReferralAttribution.findUnique({ where: { subscriptionId: subscription.id } })).toBeNull();

    // Then they click the link; the plan page says the referral is recorded.
    const { value: clickId } = await clickReferralLink(code.code);
    const page = renderToStaticMarkup(await BillingPlansPage({}));
    expect(page).toContain("你是透過朋友的推薦連結來的");
    expect(renderedClickId(page)).toBe(clickId);

    // Choosing the same plan reuses the pending checkout and now records the referral.
    const secondOutcome = await choosePlan(plan.id, renderedClickId(page));
    expect(checkoutTransactionId(secondOutcome)).toBe(checkoutTransactionId(firstOutcome));
    expect(await db.vendorSubscription.count({ where: { vendorId: vendor.id } })).toBe(1);
    await expect(db.platformReferralAttribution.findUnique({ where: { subscriptionId: subscription.id } }))
      .resolves.toMatchObject({ ownerUserId: referrer.id, clickId, codeSnapshot: code.code });

    // Choosing it once more neither duplicates nor replaces the attribution.
    await choosePlan(plan.id, renderedClickId(page));
    expect(await db.platformReferralAttribution.count({ where: { subscription: { vendorId: vendor.id } } })).toBe(1);
  });

  it("(b) replaces the checkout when the link brings a discount, instead of reusing the old price (A21-10)", async () => {
    const referrer = await createUser("r1b-discount-referrer");
    const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: referrer.id });
    const plan = await createPlan("p");
    const { vendor } = await signUp("r1b-discount-friend");
    const before = checkoutTransactionId(await choosePlan(plan.id, null));
    const { value: clickId } = await clickReferralLink(code.code);

    const outcome = await choosePlan(plan.id, clickId!);
    expect(checkoutTransactionId(outcome)).not.toBe(before);
    expect(await db.paymentTransaction.findMany({ where: { vendorId: vendor.id }, orderBy: { createdAt: "asc" }, select: { id: true, status: true, grossAmountCents: true } }))
      .toEqual([{ id: before, status: "expired", grossAmountCents: 99_000 }, { id: checkoutTransactionId(outcome), status: "pending", grossAmountCents: FIRST_PAYMENT_CENTS }]);
    expect(await vendorAttributions(vendor.id)).toMatchObject([{ clickId, ownerUserId: referrer.id }]);
    // The same press again gets the same discounted checkout.
    expect(checkoutTransactionId(await choosePlan(plan.id, clickId!))).toBe(checkoutTransactionId(outcome));
  });

  it("(b) still refuses a self-referral on a reused checkout", async () => {
    const { user, vendor } = await signUp("r1b-self");
    const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: user.id });
    const plan = await createPlan("self");
    await choosePlan(plan.id, null);
    const { value: clickId } = await clickReferralLink(code.code);
    await choosePlan(plan.id, clickId!);
    expect(await db.platformReferralAttribution.count({ where: { subscription: { vendorId: vendor.id } } })).toBe(0);
  });
});

/**
 * What a free plan chosen through a referral link left behind before #892: an
 * attribution on a subscription that became active without any payment.
 */
async function legacyFreePlanReferral(input: { vendorId: string; clickId: string; codeId: string; ownerUserId: string; code: string; status: "active" | "ended" }) {
  const plan = await db.billingPlan.create({ data: { code: `flow-free-${randomUUID()}`, name: "Flow free", monthlyPriceCents: 0, includedStreamMinutes: 10 } });
  planIds.push(plan.id);
  const subscription = await db.vendorSubscription.create({
    data: { vendorId: input.vendorId, planId: plan.id, paymentMode: "platform", billingCycleDay: 5, status: input.status, startedAt: new Date(Date.now() - 86_400_000) },
  });
  await db.platformReferralAttribution.create({
    data: { referralCodeId: input.codeId, clickId: input.clickId, subscriptionId: subscription.id, ownerUserId: input.ownerUserId, codeSnapshot: input.code, commissionRateBpsSnapshot: 2_000 },
  });
  return subscription;
}

async function payCheckout(vendorId: string, outcome: string, amountCents: number) {
  const transaction = await db.paymentTransaction.findUniqueOrThrow({ where: { id: checkoutTransactionId(outcome) } });
  await processPaymentWebhook(PaymentWebhookPayload.parse({
    provider: "demo", eventId: `evt-r4-${randomUUID()}`, eventType: "paid", vendorId,
    orderNumber: transaction.orderNumber, grossAmountCents: amountCents, currency: "TWD",
  }));
  return transaction;
}

const vendorAttributions = (vendorId: string) => db.platformReferralAttribution.findMany({
  where: { subscription: { vendorId } },
  select: { subscriptionId: true, clickId: true, ownerUserId: true },
});

describe("a referral left on a free plan does not block a vendor that never paid (PostgreSQL, review R-4)", () => {
  it.each(["active", "ended"] as const)("records another referrer's link when the old referral is on an %s free plan, and the payment earns only the new referrer", async (status) => {
    const first = await createUser("r4-first");
    const second = await createUser("r4-second");
    const firstCode = (await getOrCreateSelfServePlatformReferralCode(db, { userId: first.id })).code;
    const secondCode = (await getOrCreateSelfServePlatformReferralCode(db, { userId: second.id })).code;
    const plan = await createPlan("paid");
    const { value: firstClick } = await clickReferralLink(firstCode.code);
    const { vendor } = await signUp("r4-friend");
    await legacyFreePlanReferral({ vendorId: vendor.id, clickId: firstClick!, codeId: firstCode.id, ownerUserId: first.id, code: firstCode.code, status });

    const { value: secondClick } = await clickReferralLink(secondCode.code);
    const page = renderToStaticMarkup(await BillingPlansPage({}));
    expect(page).toContain("你是透過朋友的推薦連結來的");
    expect(renderedClickId(page)).toBe(secondClick);

    const outcome = await choosePlan(plan.id, renderedClickId(page));
    const selection = await db.vendorSubscription.findFirstOrThrow({ where: { vendorId: vendor.id, planId: plan.id } });
    // One referrer only: the free plan's referral is released.
    expect(await vendorAttributions(vendor.id)).toEqual([{ subscriptionId: selection.id, clickId: secondClick, ownerUserId: second.id }]);

    const transaction = await payCheckout(vendor.id, outcome, FIRST_PAYMENT_CENTS);
    expect(await db.platformReferralCommission.findMany({ where: { vendorId: vendor.id }, select: { ownerUserId: true, paymentTransactionId: true, commissionAmountCents: true } }))
      .toEqual([{ ownerUserId: second.id, paymentTransactionId: transaction.id, commissionAmountCents: 18_820 }]);
  });

  it.each(["with the same cookie", "without a referral cookie"])("moves the free plan's referral to the first paid plan %s", async (label) => {
    const referrer = await createUser("r4-same");
    const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: referrer.id });
    const plan = await createPlan("paid");
    const { value: clickId } = await clickReferralLink(code.code);
    const { vendor } = await signUp("r4-same-friend");
    await legacyFreePlanReferral({ vendorId: vendor.id, clickId: clickId!, codeId: code.id, ownerUserId: referrer.id, code: code.code, status: "active" });

    if (label === "without a referral cookie") runtime.cookies.clear();
    const outcome = await choosePlan(plan.id, renderedClickId(renderToStaticMarkup(await BillingPlansPage({}))));

    const selection = await db.vendorSubscription.findFirstOrThrow({ where: { vendorId: vendor.id, planId: plan.id } });
    expect(await vendorAttributions(vendor.id)).toEqual([{ subscriptionId: selection.id, clickId, ownerUserId: referrer.id }]);
    const transaction = await payCheckout(vendor.id, outcome, FIRST_PAYMENT_CENTS);
    await expect(db.platformReferralCommission.findUniqueOrThrow({ where: { paymentTransactionId: transaction.id } }))
      .resolves.toMatchObject({ ownerUserId: referrer.id, kind: "first_payment" });
  });

  // Known limitation (A19-06 review MINOR-1): "free" is the plan's price today.
  // docs/domain-workflows.md therefore forbids raising a free plan's price;
  // a paid plan is a new plan. This pins what happens if someone does it.
  it("counts an old free plan's referral as a purchase once that plan's own price is raised, so a new link earns nothing", async () => {
    const first = await createUser("r4-price-first");
    const second = await createUser("r4-price-second");
    const firstCode = (await getOrCreateSelfServePlatformReferralCode(db, { userId: first.id })).code;
    const secondCode = (await getOrCreateSelfServePlatformReferralCode(db, { userId: second.id })).code;
    const plan = await createPlan("paid");
    const { value: firstClick } = await clickReferralLink(firstCode.code);
    const { vendor } = await signUp("r4-price-friend");
    const free = await legacyFreePlanReferral({ vendorId: vendor.id, clickId: firstClick!, codeId: firstCode.id, ownerUserId: first.id, code: firstCode.code, status: "active" });
    await db.billingPlan.update({ where: { id: free.planId }, data: { monthlyPriceCents: 50_000 } });

    const { value: secondClick } = await clickReferralLink(secondCode.code);
    const page = renderToStaticMarkup(await BillingPlansPage({}));
    expect(page).toContain("推薦只算第一次購買");
    expect(page).not.toContain("platformReferralClickId");
    const outcome = await choosePlan(plan.id, secondClick!);
    // No referral, no discount.
    await payCheckout(vendor.id, outcome, plan.monthlyPriceCents);

    expect(await vendorAttributions(vendor.id)).toEqual([{ subscriptionId: free.id, clickId: firstClick, ownerUserId: first.id }]);
    expect(await db.platformReferralCommission.count({ where: { vendorId: vendor.id } })).toBe(0);
  });

  it("does not revive a free plan's referral whose 30 days are over", async () => {
    const referrer = await createUser("r4-expired");
    const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: referrer.id });
    const plan = await createPlan("paid");
    const { value: clickId } = await clickReferralLink(code.code);
    const { vendor } = await signUp("r4-expired-friend");
    const free = await legacyFreePlanReferral({ vendorId: vendor.id, clickId: clickId!, codeId: code.id, ownerUserId: referrer.id, code: code.code, status: "active" });
    await db.platformReferralClick.update({ where: { id: clickId! }, data: { expiresAt: new Date(Date.now() - 1_000) } });
    runtime.cookies.clear();

    await choosePlan(plan.id, null);

    expect(await vendorAttributions(vendor.id)).toEqual([{ subscriptionId: free.id, clickId, ownerUserId: referrer.id }]);
  });

  it("still refuses a new referral once the vendor has paid, even when its plan is free today", async () => {
    const first = await createUser("r4-paid-first");
    const second = await createUser("r4-paid-second");
    const firstCode = (await getOrCreateSelfServePlatformReferralCode(db, { userId: first.id })).code;
    const secondCode = (await getOrCreateSelfServePlatformReferralCode(db, { userId: second.id })).code;
    const plan = await createPlan("paid");
    const otherPlan = await createPlan("other");
    const { value: firstClick } = await clickReferralLink(firstCode.code);
    const { vendor } = await signUp("r4-paid-friend");
    const outcome = await choosePlan(plan.id, firstClick!);
    await payCheckout(vendor.id, outcome, FIRST_PAYMENT_CENTS);
    const before = await vendorAttributions(vendor.id);
    expect(before).toHaveLength(1);
    // The paid plan becomes free later: its referral must still not move.
    await db.billingPlan.update({ where: { id: plan.id }, data: { monthlyPriceCents: 0 } });

    const { value: secondClick } = await clickReferralLink(secondCode.code);
    expect(renderToStaticMarkup(await BillingPlansPage({}))).not.toContain("platformReferralClickId");
    await choosePlan(otherPlan.id, secondClick!);

    expect(await vendorAttributions(vendor.id)).toEqual(before);
    expect(await db.platformReferralCommission.count({ where: { ownerUserId: second.id } })).toBe(0);
  });
});

describe("the closed-beta plan is not the vendor's first purchase (PostgreSQL, A21-05)", () => {
  it("shows the beta plan as current, sells only paid plans, and the referred paid plan replaces it and earns the referrer", async () => {
    const referrer = await createUser("beta-referrer");
    const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: referrer.id });
    const paidPlan = await createPlan("after-beta");
    const { vendor } = await signUp("beta-friend");
    await expect(applyBetaPlan(db, { vendorId: vendor.id, actorUserId: "synthetic-platform-admin" })).resolves.toMatchObject({ status: "applied" });
    const beta = await db.billingPlan.findUniqueOrThrow({ where: { code: BETA_PLAN_CODE } });

    // The link is clicked while the store is already on the beta plan.
    const { value: clickId } = await clickReferralLink(code.code);
    const page = renderToStaticMarkup(await BillingPlansPage({}));
    expect(page).toContain(BETA_PLAN.name);
    expect(page).toContain("你是透過朋友的推薦連結來的");
    expect(renderedClickId(page)).toBe(clickId);
    // Not on sale: neither offered on the page nor accepted by the checkout.
    expect(page).toContain(`value="${paidPlan.id}"`);
    expect(page).not.toContain(`value="${beta.id}"`);
    await expect(choosePlan(beta.id, clickId!)).resolves.toBe("redirect:/billing/plans?error=unavailable");

    const outcome = await choosePlan(paidPlan.id, renderedClickId(page));
    // Until the payment arrives the store keeps its beta minutes.
    await expect(db.vendorUsageLimit.findUniqueOrThrow({ where: { vendorId: vendor.id } })).resolves.toMatchObject({ billingPlanId: beta.id, streamMinutesLimit: 60_000 });
    const transaction = await payCheckout(vendor.id, outcome, FIRST_PAYMENT_CENTS);

    await expect(db.platformReferralCommission.findUniqueOrThrow({ where: { paymentTransactionId: transaction.id } }))
      .resolves.toMatchObject({ ownerUserId: referrer.id, kind: "first_payment", commissionAmountCents: 18_820 });
    const subscriptions = await db.vendorSubscription.findMany({ where: { vendorId: vendor.id }, orderBy: { createdAt: "asc" }, select: { planId: true, status: true } });
    expect(subscriptions).toEqual([{ planId: beta.id, status: "ended" }, { planId: paidPlan.id, status: "active" }]);
    await expect(db.vendorUsageLimit.findUniqueOrThrow({ where: { vendorId: vendor.id } })).resolves.toMatchObject({ billingPlanId: paidPlan.id, streamMinutesLimit: 60 });
  });
});
