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
import { getDb } from "@/lib/db";
import { PLATFORM_REFERRAL_COOKIE } from "@/lib/platform-referral";
import { getOrCreateSelfServePlatformReferralCode } from "@/lib/platform-referral-self-serve";
import { selectBillingPlanAction } from "./actions";
import BillingPlansPage from "./page";

const db = getDb();
const userIds: string[] = [];
const vendorIds: string[] = [];
const planIds: string[] = [];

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

async function choosePlan(planId: string, platformReferralClickId: string | null) {
  const form = new FormData();
  form.set("planId", planId);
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
    expect(firstVisit).toContain("已記錄");
    expect(firstVisit).toContain("透過推薦連結");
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

    await choosePlan(plan.id, foreignClick.id);

    const subscription = await db.vendorSubscription.findFirstOrThrow({ where: { vendorId: vendor.id, planId: plan.id } });
    expect(await db.platformReferralAttribution.findUnique({ where: { subscriptionId: subscription.id } })).toBeNull();
    expect(clickId).not.toBe(foreignClick.id);
  });
});
