import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  capturePlatformReferralAttribution,
  evaluatePlatformReferralClick,
  isSelfPlatformReferral,
  PLATFORM_REFERRAL_TTL_MS,
  recordPlatformReferralClick,
} from "@/lib/platform-referral";

/** A selection charged at the list price. */
const PRICING = { listPriceCents: 100_000, discountBps: 0 };

const db = {
  platformReferralCode: { findFirst: vi.fn() },
  platformReferralClick: { create: vi.fn(), findUnique: vi.fn() },
  platformReferralAttribution: { upsert: vi.fn(), findFirst: vi.fn(), deleteMany: vi.fn() },
  paymentTransaction: { findFirst: vi.fn() },
  auditLog: { create: vi.fn() },
};

const buyer = { userId: "user-buyer", vendorId: "vendor-buyer" };

/** Selections that are not a purchase: unpaid ones and free plans (review R-4). */
const NOT_PURCHASED = {
  OR: [
    { status: { in: ["pending_payment", "payment_superseded", "payment_failed"] } },
    { plan: { monthlyPriceCents: { lte: 0 } } },
  ],
};

function clickRow(overrides: {
  id?: string;
  expiresAt?: Date;
  ownerUserId?: string;
  commissionRateBps?: number;
  isActive?: boolean;
  ownerStatus?: string;
  memberships?: { id: string }[];
  selfServeOwnerUserId?: string | null;
  attribution?: { discountBpsSnapshot?: number; subscription: { vendorId: string; status: string; plan: { monthlyPriceCents: number } } } | null;
} = {}) {
  return {
    id: overrides.id ?? "click-1",
    expiresAt: overrides.expiresAt ?? new Date("2026-08-08T00:00:00.000Z"),
    referralCode: {
      id: "ref-code-1",
      code: "EDEN10",
      ownerUserId: overrides.ownerUserId ?? "user-referrer",
      commissionRateBps: overrides.commissionRateBps ?? 1_000,
      isActive: overrides.isActive ?? true,
      selfServeOwnerUserId: overrides.selfServeOwnerUserId ?? null,
      owner: { name: "推薦人", status: overrides.ownerStatus ?? "active", memberships: overrides.memberships ?? [] },
    },
    attribution: overrides.attribution ?? null,
  };
}

const capturedAt = new Date("2026-08-07T00:00:00.000Z");

beforeEach(() => {
  vi.clearAllMocks();
  db.platformReferralCode.findFirst.mockResolvedValue({ id: "ref-code-1" });
  db.platformReferralClick.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "click-1", ...data }));
  db.platformReferralClick.findUnique.mockResolvedValue(clickRow());
  db.platformReferralAttribution.upsert.mockResolvedValue({ id: "attribution-1" });
  db.platformReferralAttribution.findFirst.mockResolvedValue(null);
  db.platformReferralAttribution.deleteMany.mockResolvedValue({ count: 0 });
  db.paymentTransaction.findFirst.mockResolvedValue(null);
});

describe("platform referral attribution boundary", () => {
  it("records a click only for an active code of an active account, with bounded expiry", async () => {
    const now = new Date("2026-08-07T00:00:00.000Z");
    const click = await recordPlatformReferralClick(db as never, {
      code: "EDEN10",
      visitorId: "visitor-1",
      landingPath: "/billing/plans",
      now,
    });

    expect(click).toMatchObject({ id: "click-1", referralCodeId: "ref-code-1" });
    expect(db.platformReferralCode.findFirst).toHaveBeenCalledWith({
      where: { code: "EDEN10", isActive: true, owner: { status: "active" } },
      select: { id: true },
    });
    expect(db.platformReferralClick.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        visitorId: "visitor-1",
        landingPath: "/billing/plans",
        expiresAt: new Date(now.getTime() + PLATFORM_REFERRAL_TTL_MS),
      }),
    });
  });

  it("captures an immutable code and rate snapshot only before expiry", async () => {
    await capturePlatformReferralAttribution(db as never, { pricing: PRICING,
      clickId: "click-1",
      subscriptionId: "subscription-1",
      buyer,
      capturedAt,
    });

    expect(db.platformReferralAttribution.upsert).toHaveBeenCalledWith({
      where: { subscriptionId: "subscription-1" },
      create: {
        referralCodeId: "ref-code-1",
        clickId: "click-1",
        subscriptionId: "subscription-1",
        ownerUserId: "user-referrer",
        codeSnapshot: "EDEN10",
        commissionRateBpsSnapshot: 1_000,
        discountBpsSnapshot: 0,
        listPriceCentsSnapshot: 100_000,
      },
      update: {},
    });
    // Older unpaid selections of the same vendor release their attribution first.
    expect(db.platformReferralAttribution.deleteMany).toHaveBeenCalledWith({
      where: {
        subscriptionId: { not: "subscription-1" },
        subscription: { vendorId: "vendor-buyer", ...NOT_PURCHASED },
      },
    });
  });

  it.each([
    ["an expired click", clickRow({ expiresAt: new Date("2026-08-06T00:00:00.000Z") })],
    ["an inactive code", clickRow({ isActive: false })],
    ["a held referrer account", clickRow({ ownerStatus: "held" })],
    ["a disabled referrer account", clickRow({ ownerStatus: "disabled" })],
    ["an invalid commission rate", clickRow({ commissionRateBps: 10_001 })],
  ])("fails closed for %s", async (_label, row) => {
    db.platformReferralClick.findUnique.mockResolvedValueOnce(row);

    await expect(capturePlatformReferralAttribution(db as never, { pricing: PRICING, clickId: "click-1", subscriptionId: "subscription-1", buyer, capturedAt })).resolves.toBeNull();
    expect(db.platformReferralAttribution.upsert).not.toHaveBeenCalled();
    expect(db.platformReferralAttribution.deleteMany).not.toHaveBeenCalled();
  });

  it("fails closed without a click", async () => {
    await expect(capturePlatformReferralAttribution(db as never, { pricing: PRICING, clickId: null, subscriptionId: "subscription-1", buyer })).resolves.toBeNull();
    expect(db.platformReferralClick.findUnique).not.toHaveBeenCalled();
  });

  it("does not capture a self-referral by the buyer or by a finance role of the buying vendor", async () => {
    db.platformReferralClick.findUnique.mockResolvedValueOnce(clickRow({ ownerUserId: "user-buyer" }));
    await expect(capturePlatformReferralAttribution(db as never, { pricing: PRICING, clickId: "click-self", subscriptionId: "subscription-self", buyer, capturedAt })).resolves.toBeNull();

    db.platformReferralClick.findUnique.mockResolvedValueOnce(clickRow({ ownerUserId: "user-accountant", memberships: [{ id: "member-accountant" }] }));
    await expect(capturePlatformReferralAttribution(db as never, { pricing: PRICING, clickId: "click-self", subscriptionId: "subscription-self", buyer, capturedAt })).resolves.toBeNull();

    expect(db.platformReferralAttribution.upsert).not.toHaveBeenCalled();
    // The role lookup is bound to the buying vendor from the session and covers every finance role.
    expect(db.platformReferralClick.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({
        referralCode: { select: expect.objectContaining({
          owner: { select: { name: true, status: true, memberships: { where: { vendorId: "vendor-buyer", role: { in: ["owner", "admin", "accountant"] } }, select: { id: true }, take: 1 } } },
        }) },
      }),
    }));
  });

  it("does not capture for a vendor that already paid for a platform plan", async () => {
    db.paymentTransaction.findFirst.mockResolvedValueOnce({ id: "paid-before" });

    await expect(capturePlatformReferralAttribution(db as never, { pricing: PRICING, clickId: "click-1", subscriptionId: "subscription-2", buyer, capturedAt })).resolves.toBeNull();
    expect(db.paymentTransaction.findFirst).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-buyer",
        status: { in: ["paid", "partially_refunded", "refunded"] },
        // A21-02: a collected payment that activated nothing is no purchase.
        metadata: { path: ["platformPaymentWorkItem"], equals: Prisma.DbNull },
        OR: [{ purpose: "platform_subscription" }, { metadata: { path: ["billingPurpose"], equals: "platform_subscription_checkout" } }],
      },
      select: { id: true },
    });
    expect(db.platformReferralAttribution.upsert).not.toHaveBeenCalled();
  });

  it("does not capture for a vendor whose earlier referral became a subscription", async () => {
    db.platformReferralAttribution.findFirst.mockResolvedValueOnce({ id: "attribution-earlier" });

    await expect(capturePlatformReferralAttribution(db as never, { pricing: PRICING, clickId: "click-1", subscriptionId: "subscription-2", buyer, capturedAt })).resolves.toBeNull();
    expect(db.platformReferralAttribution.findFirst).toHaveBeenCalledWith({
      where: { subscription: { vendorId: "vendor-buyer", NOT: NOT_PURCHASED } },
      select: { id: true },
    });
    expect(db.platformReferralAttribution.upsert).not.toHaveBeenCalled();
  });

  it("reuses a click held by this vendor's unpaid selection but not one used elsewhere", async () => {
    db.platformReferralClick.findUnique.mockResolvedValueOnce(clickRow({ attribution: { subscription: { vendorId: "vendor-buyer", status: "payment_superseded", plan: { monthlyPriceCents: 99_000 } } } }));
    await expect(capturePlatformReferralAttribution(db as never, { pricing: PRICING, clickId: "click-1", subscriptionId: "subscription-3", buyer, capturedAt })).resolves.toEqual({ id: "attribution-1" });

    db.platformReferralClick.findUnique.mockResolvedValueOnce(clickRow({ attribution: { subscription: { vendorId: "vendor-other", status: "pending_payment", plan: { monthlyPriceCents: 99_000 } } } }));
    await expect(evaluatePlatformReferralClick(db as never, { clickId: "click-1", buyer, now: capturedAt })).resolves.toEqual({ status: "used", click: null });

    db.platformReferralClick.findUnique.mockResolvedValueOnce(clickRow({ attribution: { subscription: { vendorId: "vendor-buyer", status: "active", plan: { monthlyPriceCents: 99_000 } } } }));
    await expect(evaluatePlatformReferralClick(db as never, { clickId: "click-1", buyer, now: capturedAt })).resolves.toEqual({ status: "used", click: null });
  });

  it("takes over a click kept by another vendor's failed checkout, releasing exactly that attribution (A20-03)", async () => {
    db.platformReferralAttribution.deleteMany.mockResolvedValue({ count: 0 });
    db.platformReferralClick.findUnique.mockResolvedValueOnce(clickRow({ attribution: { discountBpsSnapshot: 0, subscription: { vendorId: "vendor-other", status: "payment_failed", plan: { monthlyPriceCents: 99_000 } } } }));

    await expect(capturePlatformReferralAttribution(db as never, { pricing: PRICING, clickId: "click-1", subscriptionId: "subscription-4", buyer, capturedAt })).resolves.toEqual({ id: "attribution-1" });

    expect(db.platformReferralAttribution.deleteMany.mock.calls).toEqual([
      [{ where: { subscriptionId: { not: "subscription-4" }, subscription: { vendorId: "vendor-buyer", ...NOT_PURCHASED } } }],
      [{ where: { clickId: "click-1", subscription: { vendorId: "vendor-other", status: { in: ["payment_failed", "payment_superseded"] } } } }],
    ]);
    // Nothing was released after all: no audit record.
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  it("reuses a click held by this vendor's own free plan, never another vendor's or a paid vendor's (review R-4)", async () => {
    const freePlan = { status: "active", plan: { monthlyPriceCents: 0 } };
    db.platformReferralClick.findUnique.mockResolvedValueOnce(clickRow({ attribution: { subscription: { vendorId: "vendor-buyer", ...freePlan } } }));
    await expect(evaluatePlatformReferralClick(db as never, { clickId: "click-1", buyer, now: capturedAt })).resolves.toMatchObject({ status: "recorded" });

    db.platformReferralClick.findUnique.mockResolvedValueOnce(clickRow({ attribution: { subscription: { vendorId: "vendor-other", ...freePlan } } }));
    await expect(evaluatePlatformReferralClick(db as never, { clickId: "click-1", buyer, now: capturedAt })).resolves.toEqual({ status: "used", click: null });

    db.platformReferralClick.findUnique.mockResolvedValueOnce(clickRow({ attribution: { subscription: { vendorId: "vendor-buyer", ...freePlan } } }));
    db.paymentTransaction.findFirst.mockResolvedValueOnce({ id: "paid-before" });
    await expect(evaluatePlatformReferralClick(db as never, { clickId: "click-1", buyer, now: capturedAt })).resolves.toEqual({ status: "ineligible", click: null });
  });

  it("isSelfPlatformReferral counts the buyer and anyone who manages the buying vendor's money", () => {
    expect(isSelfPlatformReferral({ ownerUserId: "user-buyer", managesBuyerVendor: false }, buyer)).toBe(true);
    expect(isSelfPlatformReferral({ ownerUserId: "user-other", managesBuyerVendor: true }, buyer)).toBe(true);
    expect(isSelfPlatformReferral({ ownerUserId: "user-other", managesBuyerVendor: false }, buyer)).toBe(false);
  });
});
