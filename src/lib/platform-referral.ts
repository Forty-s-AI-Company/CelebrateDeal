import { Prisma } from "@prisma/client";
import { latePaymentCanActivate, laterPlanSelections } from "@/lib/platform-late-plan-payment";
import { PLATFORM_PAYMENT_WORK_ITEM_METADATA_KEY } from "@/lib/platform-payment-work-items";
import { selfServeDiscountBpsAt, type PlatformReferralTierDb } from "@/lib/platform-referral-tier";
import { VENDOR_FINANCE_ROLES } from "@/lib/vendor-roles";

export const PLATFORM_REFERRAL_COOKIE = "celebratedeal_platform_referral";
export const PLATFORM_REFERRAL_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The cookie only carries the id of a server-recorded click; the 30-day
 * window is the click's database `expiresAt`, which nothing extends. Only
 * `/r/<code>` sets it, so no query parameter can name or replace a referrer.
 */
export function platformReferralCookieOptions(request: Request) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: new URL(request.url).protocol === "https:",
    path: "/",
    maxAge: Math.floor(PLATFORM_REFERRAL_TTL_MS / 1000),
  };
}

type PlatformReferralDb = Pick<
  Prisma.TransactionClient,
  "platformReferralCode" | "platformReferralClick" | "platformReferralAttribution" | "paymentTransaction" | "vendorSubscription"
>;

const ACTIVE_USER_STATUS = "active";

/**
 * A plan selection whose checkout failed, while it was set up or by a failed
 * payment callback, or closed after it was abandoned (A21-02). A verified paid
 * callback may still activate it later, unless the vendor chose a plan since
 * (platform-payment-reconcile.ts).
 *
 * Its attribution stays (A19-06 review MINOR-2), so choosing a plan again on
 * any device carries the referral over (unpaidPlatformReferralClickId). It is
 * only kept for that retry:
 * - it earns nothing by itself (accruePlatformReferralCommission);
 * - it holds the click against another vendor only while a discounted
 *   checkout could still activate its plan (otherVendorHoldsClick);
 * - referral counts and the administrator's referred vendor list leave it out.
 */
export const FAILED_PLATFORM_SUBSCRIPTION_STATUS = "payment_failed";

const SUPERSEDED_PLATFORM_SUBSCRIPTION_STATUS = "payment_superseded";

/**
 * A21-11: selections nobody is waiting for any more: the checkout failed or
 * was closed, or the vendor chose again. While one of these keeps an
 * attribution (the vendor's later choice took no referral, such as a free
 * plan), it counts for nobody, and it holds the click against another vendor
 * only as long as its discounted checkout could still be paid
 * (otherVendorHoldsClick).
 */
export const GIVEN_UP_PLATFORM_SUBSCRIPTION_STATUSES = [FAILED_PLATFORM_SUBSCRIPTION_STATUS, SUPERSEDED_PLATFORM_SUBSCRIPTION_STATUS] as const;
const GIVEN_UP_STATUSES: readonly string[] = GIVEN_UP_PLATFORM_SUBSCRIPTION_STATUSES;

/**
 * Plan selections that never became a paid subscription: a checkout still
 * waiting for payment, one replaced by a later selection, or one whose
 * payment failed. Their attribution does not count as the vendor's referral
 * and is released when the vendor selects a plan again.
 */
export const UNPAID_PLATFORM_SUBSCRIPTION_STATUSES = ["pending_payment", SUPERSEDED_PLATFORM_SUBSCRIPTION_STATUS, FAILED_PLATFORM_SUBSCRIPTION_STATUS] as const;

/**
 * Review R-4: a selection that is not a purchase, so its referral neither
 * uses up the vendor's one referral nor stays when the vendor selects a paid
 * plan. Besides the unpaid statuses this is any subscription to a free plan:
 * free plans stopped capturing referrals in #892, but the ones captured
 * before are still attached to `active` or `ended` subscriptions of vendors
 * that never paid. Whether the vendor ever paid is always checked separately
 * (platformReferralVendorHasPaidPlan) before anything is released, so a plan
 * whose price later became 0 cannot reopen a paid vendor's referral.
 */
const NOT_PURCHASED_SUBSCRIPTION_WHERE: Prisma.VendorSubscriptionWhereInput = {
  OR: [
    { status: { in: [...UNPAID_PLATFORM_SUBSCRIPTION_STATUSES] } },
    { plan: { monthlyPriceCents: { lte: 0 } } },
  ],
};

/** Payment transaction states that prove money was received at least once. */
const PAID_PAYMENT_TRANSACTION_STATUSES = ["paid", "partially_refunded", "refunded"] as const;
const PLATFORM_PLAN_BILLING_PURPOSE = "platform_subscription_checkout";

export async function recordPlatformReferralClick(
  db: Pick<Prisma.TransactionClient, "platformReferralCode" | "platformReferralClick">,
  input: { code: string; visitorId: string; landingPath: string; now?: Date },
) {
  const now = input.now ?? new Date();
  // A code whose owner account is held or disabled records nothing (m-5).
  const code = await db.platformReferralCode.findFirst({
    where: { code: input.code, isActive: true, owner: { status: ACTIVE_USER_STATUS } },
    select: { id: true },
  });
  if (!code) return null;

  return db.platformReferralClick.create({
    data: {
      referralCodeId: code.id,
      visitorId: input.visitorId,
      landingPath: input.landingPath,
      expiresAt: new Date(now.getTime() + PLATFORM_REFERRAL_TTL_MS),
    },
  });
}

/**
 * Who is buying the plan: the signed-in user who selects it and the vendor
 * the subscription belongs to. Both come from the server session.
 */
export type PlatformReferralBuyer = { userId: string; vendorId: string };

/**
 * Self-referral rule (owner decisions 2026-12): a referrer earns nothing from
 * a purchase they control. The referral does not count when the code's owner
 * is the user selecting the plan, or holds a role in the buying vendor that
 * can manage its money (VENDOR_FINANCE_ROLES: owner, admin, accountant), in
 * any membership status. Other roles (support, editors) still count.
 * A second account with no membership cannot be detected here; payouts check
 * the referrer's and buyer's identity and payout account by hand
 * (docs/domain-workflows.md).
 */
export function isSelfPlatformReferral(
  referrer: { ownerUserId: string; managesBuyerVendor: boolean },
  buyer: PlatformReferralBuyer,
) {
  return referrer.ownerUserId === buyer.userId || referrer.managesBuyerVendor;
}

/** Selects the code owner's account status and whether they hold a finance role in `vendorId`. */
export function referralOwnerBuyerVendorRoleSelect(vendorId: string) {
  return {
    status: true,
    memberships: {
      where: { vendorId, role: { in: [...VENDOR_FINANCE_ROLES] } },
      select: { id: true },
      take: 1,
    },
  } satisfies Prisma.UserSelect;
}

function referralClickSelect(vendorId: string) {
  return {
    id: true,
    expiresAt: true,
    referralCode: {
      select: {
        id: true,
        code: true,
        ownerUserId: true,
        commissionRateBps: true,
        isActive: true,
        selfServeOwnerUserId: true,
        owner: { select: { name: true, ...referralOwnerBuyerVendorRoleSelect(vendorId) } },
      },
    },
    attribution: { select: { id: true, discountBpsSnapshot: true, subscription: { select: { id: true, vendorId: true, planId: true, status: true, createdAt: true, plan: { select: { monthlyPriceCents: true } } } } } },
  } satisfies Prisma.PlatformReferralClickSelect;
}

export type PlatformReferralClickWithCode = Prisma.PlatformReferralClickGetPayload<{
  select: ReturnType<typeof referralClickSelect>;
}>;

/**
 * - recorded: this purchase will be attributed to the click's referrer.
 * - expired: the click is past its 30 days, the code was deactivated, or its
 *   owner's account is no longer active.
 * - self: see isSelfPlatformReferral.
 * - ineligible: the vendor already paid for a platform plan, or already has
 *   a referral that became a paid plan's subscription (only a vendor's first
 *   purchase is referred; changing plans later earns nothing new).
 * - used: this click already belongs to another vendor's or a paid purchase.
 *   See otherVendorHoldsClick for another vendor's unpaid selections.
 * - unrecorded: no click.
 */
export type PlatformReferralClickStatus = "recorded" | "expired" | "self" | "ineligible" | "used" | "unrecorded";

const UNPAID_STATUSES: readonly string[] = UNPAID_PLATFORM_SUBSCRIPTION_STATUSES;

/**
 * Whether the vendor ever paid for a platform plan (refunded payments
 * included). A payment for a selection that a later one had already replaced
 * is not a purchase: the plan was never activated and the money goes back
 * (A21-02 F-1).
 */
export async function platformReferralVendorHasPaidPlan(db: Pick<PlatformReferralDb, "paymentTransaction">, vendorId: string) {
  const paid = await db.paymentTransaction.findFirst({
    where: {
      vendorId,
      status: { in: [...PAID_PAYMENT_TRANSACTION_STATUSES] },
      // DbNull with a path also matches a payment whose metadata has no such key.
      metadata: { path: [PLATFORM_PAYMENT_WORK_ITEM_METADATA_KEY], equals: Prisma.DbNull },
      OR: [
        { purpose: "platform_subscription" },
        // The demo provider records purpose "demo"; the checkout metadata still names the plan purchase.
        { metadata: { path: ["billingPurpose"], equals: PLATFORM_PLAN_BILLING_PURPOSE } },
      ],
    },
    select: { id: true },
  });
  return paid !== null;
}

/**
 * Whether another vendor's plan selection still needs its referral click
 * (A21-10 review MINOR-2). One waiting for payment, paid, or once active does.
 * One that failed or was replaced does only when it was discounted and a late
 * payment could still activate it (latePaymentCanActivate), because the
 * discount was given for exactly this referral.
 */
async function otherVendorHoldsClick(
  db: Pick<PlatformReferralDb, "vendorSubscription">,
  held: { discountBps: number; subscription: { vendorId: string; planId: string; status: string; createdAt: Date } },
) {
  if (!GIVEN_UP_STATUSES.includes(held.subscription.status)) return true;
  if (held.discountBps <= 0) return false;
  return latePaymentCanActivate(held.subscription, await laterPlanSelections(db, held.subscription));
}

/**
 * Read-only decision shared by the plan page (what it shows) and the
 * checkout (what it stores), so both apply the same rules. Every fact is read
 * from the database; the buyer comes from the session.
 */
export async function evaluatePlatformReferralClick(
  db: PlatformReferralDb,
  input: { clickId: string | null | undefined; buyer: PlatformReferralBuyer; now?: Date },
): Promise<{ status: PlatformReferralClickStatus; click: PlatformReferralClickWithCode | null }> {
  if (!input.clickId || input.clickId.length > 64) return { status: "unrecorded", click: null };
  const now = input.now ?? new Date();
  const click = await db.platformReferralClick.findUnique({
    where: { id: input.clickId },
    select: referralClickSelect(input.buyer.vendorId),
  });
  if (!click) return { status: "unrecorded", click: null };
  const code = click.referralCode;
  if (
    !code.isActive
    || code.owner.status !== ACTIVE_USER_STATUS
    || click.expiresAt <= now
    || !Number.isSafeInteger(code.commissionRateBps)
    || code.commissionRateBps < 0
    || code.commissionRateBps > 10_000
  ) return { status: "expired", click: null };
  if (isSelfPlatformReferral({
    ownerUserId: code.ownerUserId,
    managesBuyerVendor: code.owner.memberships.length > 0,
  }, input.buyer)) return { status: "self", click: null };

  const heldBy = click.attribution?.subscription;
  // The same rule as NOT_PURCHASED_SUBSCRIPTION_WHERE.
  const heldByPurchase = heldBy && !UNPAID_STATUSES.includes(heldBy.status) && heldBy.plan.monthlyPriceCents > 0;
  const heldByOtherVendor = click.attribution && heldBy && heldBy.vendorId !== input.buyer.vendorId
    && await otherVendorHoldsClick(db, { discountBps: click.attribution.discountBpsSnapshot, subscription: heldBy });
  if (heldByOtherVendor || heldByPurchase) {
    return { status: "used", click: null };
  }

  const [paidPlan, earlierReferral] = await Promise.all([
    platformReferralVendorHasPaidPlan(db, input.buyer.vendorId),
    db.platformReferralAttribution.findFirst({
      where: { subscription: { vendorId: input.buyer.vendorId, NOT: NOT_PURCHASED_SUBSCRIPTION_WHERE } },
      select: { id: true },
    }),
  ]);
  if (paidPlan || earlierReferral) return { status: "ineligible", click: null };
  return { status: "recorded", click };
}

/**
 * Review R-1 (a): the click of the vendor's newest referral that is still
 * waiting on an unpaid plan selection (pending, superseded by a later
 * selection, failed, or a free plan: review R-4). A plan chosen again on a
 * device without the referral cookie carries this click over, so the referral
 * is not lost. resolvePlatformReferralClick still runs the click through
 * evaluatePlatformReferralClick (30 days, active code and owner, self
 * referral, first purchase only) before anything is shown or stored.
 */
export async function unpaidPlatformReferralClickId(
  db: Pick<PlatformReferralDb, "platformReferralAttribution">,
  input: { vendorId: string },
) {
  const attribution = await db.platformReferralAttribution.findFirst({
    where: {
      subscription: { vendorId: input.vendorId, ...NOT_PURCHASED_SUBSCRIPTION_WHERE },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { clickId: true },
  });
  return attribution?.clickId ?? null;
}

/**
 * The referral that counts for this buyer now, for the plan page (what it
 * shows) and the checkout (what it charges and stores) alike: this browser's
 * referral cookie, or else the click of the vendor's newest unpaid plan
 * selection (review R-1 (a): the friend chose a plan through the link, did not
 * pay, and now chooses again on another device). The cookie wins when both are
 * valid: the last click counts. A cookie click that is no longer valid
 * (another store used it, or it expired) falls back to the carried one.
 *
 * `status` is the cookie's own result when nothing is valid, so the page can
 * say why; `carried` tells that the click did not come from the cookie.
 */
export async function resolvePlatformReferralClick(
  db: PlatformReferralDb,
  input: { cookieClickId: string | null; buyer: PlatformReferralBuyer; now: Date },
): Promise<{ status: PlatformReferralClickStatus; click: PlatformReferralClickWithCode | null; carried: boolean }> {
  const fromCookie = await evaluatePlatformReferralClick(db, { clickId: input.cookieClickId, buyer: input.buyer, now: input.now });
  if (fromCookie.click) return { ...fromCookie, carried: false };
  const carriedClickId = await unpaidPlatformReferralClickId(db, { vendorId: input.buyer.vendorId });
  if (!carriedClickId || carriedClickId === input.cookieClickId) return { ...fromCookie, carried: false };
  const carried = await evaluatePlatformReferralClick(db, { clickId: carriedClickId, buyer: input.buyer, now: input.now });
  return carried.click ? { ...carried, carried: true } : { ...fromCookie, carried: false };
}

/**
 * Whether the merchant opened another referrer's link after the plan page that
 * was submitted: the last click counts, so it has to see that page first
 * (A20-03 review MINOR-1). `submittedClickId` is the click the page offered,
 * null when it showed no referral or one carried over from an earlier
 * selection. A new click of the same referrer changes nothing worth asking
 * about; it is simply used. Without a new valid click nothing is asked. The
 * submitted id is only looked up, never used for the referral.
 */
export async function referrerChangedSincePage(
  db: PlatformReferralDb,
  input: { submittedClickId: string | null; buyer: PlatformReferralBuyer; current: Awaited<ReturnType<typeof resolvePlatformReferralClick>> },
) {
  const { click, carried } = input.current;
  if (!click || carried || click.id === input.submittedClickId) return false;
  const shownClickId = input.submittedClickId ?? await unpaidPlatformReferralClickId(db, { vendorId: input.buyer.vendorId });
  if (!shownClickId || shownClickId.length > 64) return true;
  const shown = await db.platformReferralClick.findUnique({ where: { id: shownClickId }, select: { referralCode: { select: { ownerUserId: true } } } });
  return shown?.referralCode.ownerUserId !== click.referralCode.ownerUserId;
}

/**
 * The discount (basis points) this referral gives on the vendor's first plan
 * payment (A21-10): the self-serve referrer's level of the month, or the rates
 * agreed with them. A code an administrator created gives none. The click must
 * come from resolvePlatformReferralClick with the same buyer, so exactly the
 * purchases that count for the referrer are discounted. `store` writes the
 * month's level when it does not exist yet; pages only read.
 */
export async function platformReferralDiscountBps(
  db: PlatformReferralTierDb,
  input: { click: PlatformReferralClickWithCode | null; now: Date; store: boolean },
): Promise<number> {
  const ownerUserId = input.click?.referralCode.selfServeOwnerUserId;
  return ownerUserId ? selfServeDiscountBpsAt(db, { ownerUserId, now: input.now, store: input.store }) : 0;
}

export const REFERRAL_TAKEOVER_AUDIT_ACTION = "release_platform_referral_attribution";

/**
 * A20-03 review MINOR-2: another vendor took over the click, so the first
 * vendor lost its referral. Kept for a referral dispute, in the takeover's own
 * transaction. A platform record (`vendorId` null): neither vendor may learn
 * about the other from its own audit log.
 */
async function recordReferralTakeover(
  db: Pick<Prisma.TransactionClient, "auditLog">,
  { click, heldBy, input }: {
    click: PlatformReferralClickWithCode;
    heldBy: { id: string; vendorId: string; status: string };
    input: { subscriptionId: string; buyer: PlatformReferralBuyer };
  },
) {
  const { id: attributionId, discountBpsSnapshot } = click.attribution!;
  const shared = { clickId: click.id, referralCodeId: click.referralCode.id, referrerUserId: click.referralCode.ownerUserId };
  await db.auditLog.create({
    data: {
      vendorId: null,
      actorId: null,
      actorLabel: "system",
      action: REFERRAL_TAKEOVER_AUDIT_ACTION,
      targetType: "PlatformReferralAttribution",
      targetId: attributionId,
      before: { ...shared, vendorId: heldBy.vendorId, subscriptionId: heldBy.id, status: heldBy.status, discountBps: discountBpsSnapshot },
      after: {
        ...shared, vendorId: input.buyer.vendorId, subscriptionId: input.subscriptionId, previousVendorId: heldBy.vendorId,
        reason: "click_used_by_another_vendor",
      },
    },
  });
}

/**
 * Captures only server-validated referral facts. This is attribution evidence,
 * not a commission accrual: a plan selection has no payment proof yet.
 * Nothing is captured unless evaluatePlatformReferralClick says "recorded";
 * the plan purchase itself continues unchanged.
 *
 * The checkout calls this after it marked the vendor's older pending plan
 * selections as superseded. Attributions of those unpaid selections (and of
 * free plans, review R-4) are released here, so choosing another plan before
 * paying keeps the referral instead of losing it.
 *
 * One click belongs to one vendor (unique index on the click). When the click
 * is kept by another vendor's selection that no longer needs it (otherVendorHoldsClick), that attribution is
 * released too: the vendor that uses the click now has it, and the other one
 * has no referral left unless it clicks a link again. Run in a Serializable
 * transaction: when both vendors choose at once, one of them retries and sees
 * the other's result. The takeover is audited (recordReferralTakeover).
 */
export async function capturePlatformReferralAttribution(
  db: PlatformReferralDb & Pick<Prisma.TransactionClient, "auditLog">,
  input: {
    clickId: string | null | undefined;
    subscriptionId: string;
    buyer: PlatformReferralBuyer;
    capturedAt?: Date;
    /** The plan's list price and the discount this selection's checkout was created with. */
    pricing: { listPriceCents: number; discountBps: number };
  },
) {
  if (!input.clickId) return null;
  const { status, click } = await evaluatePlatformReferralClick(db, {
    clickId: input.clickId,
    buyer: input.buyer,
    now: input.capturedAt ?? new Date(),
  });
  if (status !== "recorded" || !click) return null;

  await db.platformReferralAttribution.deleteMany({
    where: {
      subscriptionId: { not: input.subscriptionId },
      subscription: { vendorId: input.buyer.vendorId, ...NOT_PURCHASED_SUBSCRIPTION_WHERE },
    },
  });

  const heldBy = click.attribution?.subscription;
  if (heldBy && heldBy.vendorId !== input.buyer.vendorId) {
    const released = await db.platformReferralAttribution.deleteMany({
      where: { clickId: click.id, subscription: { vendorId: heldBy.vendorId, status: { in: [...GIVEN_UP_PLATFORM_SUBSCRIPTION_STATUSES] } } },
    });
    if (released.count > 0) await recordReferralTakeover(db, { click, heldBy, input });
  }

  return db.platformReferralAttribution.upsert({
    where: { subscriptionId: input.subscriptionId },
    create: {
      referralCodeId: click.referralCode.id,
      clickId: click.id,
      subscriptionId: input.subscriptionId,
      ownerUserId: click.referralCode.ownerUserId,
      codeSnapshot: click.referralCode.code,
      commissionRateBpsSnapshot: click.referralCode.commissionRateBps,
      discountBpsSnapshot: input.pricing.discountBps,
      listPriceCentsSnapshot: input.pricing.listPriceCents,
    },
    update: {},
  });
}

/**
 * The price snapshot of an attribution follows the checkout that was paid. A
 * vendor that chose the same plan again moved its referral to the newer
 * selection; when the older checkout is paid first, the referral moves back to
 * it (replaceLaterAttempts in platform-payment-reconcile.ts) and must describe
 * that checkout's discount. Who referred the vendor, the code and its rate
 * stay with the attribution. Pass the payment as the server stored it, never
 * the provider's callback.
 */
export function referralPriceSnapshot(payment: { metadata: unknown; grossAmountCents: number }) {
  const metadata = payment.metadata && typeof payment.metadata === "object" && !Array.isArray(payment.metadata) ? payment.metadata as Record<string, unknown> : {};
  const { referralDiscountBps, referralListPriceCents } = metadata;
  return typeof referralDiscountBps === "number" && typeof referralListPriceCents === "number"
    ? { discountBpsSnapshot: referralDiscountBps, listPriceCentsSnapshot: referralListPriceCents }
    : { discountBpsSnapshot: 0, listPriceCentsSnapshot: payment.grossAmountCents };
}
