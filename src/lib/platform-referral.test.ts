import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  capturePlatformReferralAttribution,
  isSelfPlatformReferral,
  PLATFORM_REFERRAL_TTL_MS,
  recordPlatformReferralClick,
} from "@/lib/platform-referral";

const db = {
  platformReferralCode: { findFirst: vi.fn() },
  platformReferralClick: { create: vi.fn(), findUnique: vi.fn() },
  platformReferralAttribution: { upsert: vi.fn() },
};

const buyer = { userId: "user-buyer", vendorId: "vendor-buyer" };

beforeEach(() => {
  vi.clearAllMocks();
  db.platformReferralCode.findFirst.mockResolvedValue({ id: "ref-code-1" });
  db.platformReferralClick.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "click-1", ...data }));
  db.platformReferralAttribution.upsert.mockResolvedValue({ id: "attribution-1" });
});

describe("platform referral attribution boundary", () => {
  it("records a click only for an active platform code with bounded expiry", async () => {
    const now = new Date("2026-08-07T00:00:00.000Z");
    const click = await recordPlatformReferralClick(db as never, {
      code: "EDEN10",
      visitorId: "visitor-1",
      landingPath: "/billing/plans",
      now,
    });

    expect(click).toMatchObject({ id: "click-1", referralCodeId: "ref-code-1" });
    expect(db.platformReferralCode.findFirst).toHaveBeenCalledWith({
      where: { code: "EDEN10", isActive: true },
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
    const capturedAt = new Date("2026-08-07T00:00:00.000Z");
    db.platformReferralClick.findUnique.mockResolvedValue({
      id: "click-1",
      expiresAt: new Date("2026-08-08T00:00:00.000Z"),
      referralCode: {
        id: "ref-code-1",
        code: "EDEN10",
        ownerUserId: "user-referrer",
        commissionRateBps: 1_000,
        isActive: true,
        owner: { memberships: [] },
      },
    });

    await capturePlatformReferralAttribution(db as never, {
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
      },
      update: {},
    });
  });

  it("fails closed for missing, expired or inactive attribution", async () => {
    await expect(capturePlatformReferralAttribution(db as never, { clickId: null, subscriptionId: "subscription-1", buyer })).resolves.toBeNull();

    db.platformReferralClick.findUnique.mockResolvedValueOnce({
      id: "click-1",
      expiresAt: new Date("2026-08-06T00:00:00.000Z"),
      referralCode: { id: "ref-code-1", code: "EDEN10", ownerUserId: "user-referrer", commissionRateBps: 1_000, isActive: true, owner: { memberships: [] } },
    }).mockResolvedValueOnce({
      id: "click-2",
      expiresAt: new Date("2026-08-08T00:00:00.000Z"),
      referralCode: { id: "ref-code-1", code: "EDEN10", ownerUserId: "user-referrer", commissionRateBps: 1_000, isActive: false, owner: { memberships: [] } },
    });

    await expect(capturePlatformReferralAttribution(db as never, { clickId: "click-1", subscriptionId: "subscription-1", buyer, capturedAt: new Date("2026-08-07T00:00:00.000Z") })).resolves.toBeNull();
    await expect(capturePlatformReferralAttribution(db as never, { clickId: "click-2", subscriptionId: "subscription-2", buyer, capturedAt: new Date("2026-08-07T00:00:00.000Z") })).resolves.toBeNull();
    expect(db.platformReferralAttribution.upsert).not.toHaveBeenCalled();
  });

  it("fails closed for an invalid future commission rate snapshot", async () => {
    db.platformReferralClick.findUnique.mockResolvedValue({
      id: "click-invalid-rate",
      expiresAt: new Date("2026-08-08T00:00:00.000Z"),
      referralCode: { id: "ref-code-1", code: "EDEN10", ownerUserId: "user-referrer", commissionRateBps: 10_001, isActive: true, owner: { memberships: [] } },
    });

    await expect(capturePlatformReferralAttribution(db as never, {
      clickId: "click-invalid-rate",
      subscriptionId: "subscription-invalid-rate",
      buyer,
      capturedAt: new Date("2026-08-07T00:00:00.000Z"),
    })).resolves.toBeNull();
    expect(db.platformReferralAttribution.upsert).not.toHaveBeenCalled();
  });

  it("does not capture a self-referral by the buyer or by an owner of the buying vendor", async () => {
    const validClick = (ownerUserId: string, memberships: { id: string }[]) => ({
      id: "click-self",
      expiresAt: new Date("2026-08-08T00:00:00.000Z"),
      referralCode: { id: "ref-code-1", code: "selfcode22", ownerUserId, commissionRateBps: 2_000, isActive: true, owner: { memberships } },
    });
    const capturedAt = new Date("2026-08-07T00:00:00.000Z");

    db.platformReferralClick.findUnique.mockResolvedValueOnce(validClick("user-buyer", []));
    await expect(capturePlatformReferralAttribution(db as never, { clickId: "click-self", subscriptionId: "subscription-self", buyer, capturedAt })).resolves.toBeNull();

    db.platformReferralClick.findUnique.mockResolvedValueOnce(validClick("user-co-owner", [{ id: "member-co-owner" }]));
    await expect(capturePlatformReferralAttribution(db as never, { clickId: "click-self", subscriptionId: "subscription-self", buyer, capturedAt })).resolves.toBeNull();

    expect(db.platformReferralAttribution.upsert).not.toHaveBeenCalled();
    // The owner lookup is bound to the buying vendor from the session.
    expect(db.platformReferralClick.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      include: { referralCode: { select: expect.objectContaining({
        owner: { select: { memberships: { where: { vendorId: "vendor-buyer", role: "owner" }, select: { id: true }, take: 1 } } },
      }) } },
    }));
  });

  it("isSelfPlatformReferral counts only the buyer and owners of the buying vendor", () => {
    expect(isSelfPlatformReferral({ ownerUserId: "user-buyer", ownsBuyerVendor: false }, buyer)).toBe(true);
    expect(isSelfPlatformReferral({ ownerUserId: "user-other", ownsBuyerVendor: true }, buyer)).toBe(true);
    expect(isSelfPlatformReferral({ ownerUserId: "user-other", ownsBuyerVendor: false }, buyer)).toBe(false);
  });
});
