import { describe, expect, it } from "vitest";
import {
  formatReferralCommissionRate,
  formatReferralDiscount,
  nextPlatformReferralTier,
  PLATFORM_REFERRAL_MAX_COMMISSION_RATE_BPS,
  PLATFORM_REFERRAL_MAX_DISCOUNT_BPS,
  PLATFORM_REFERRAL_TIERS,
  platformReferralTierById,
  platformReferralTierForCount,
  referralDiscountedPriceCents,
  resolvePlatformReferralRateBps,
  selfServeReferralCommissionRateBps,
} from "./platform-referral-program";

describe("platform referral program (A21-10, owner decision)", () => {
  it.each([
    [0, "新手", 500, 2_000], [9, "新手", 500, 2_000],
    [10, "進階", 800, 2_200], [29, "進階", 800, 2_200],
    [30, "高手", 1_000, 2_500], [99, "高手", 1_000, 2_500],
    [100, "大師", 1_000, 3_000], [5_000, "大師", 1_000, 3_000],
  ])("%i paying merchants: %s, friends get %i bps off, commission %i bps", (count, label, discountBps, commissionRateBps) => {
    expect(platformReferralTierForCount(count)).toMatchObject({ label, discountBps, commissionRateBps });
  });

  it("names the next level, none at the top, and refuses an unknown one", () => {
    expect(PLATFORM_REFERRAL_TIERS.map((tier) => nextPlatformReferralTier(tier.id)?.label ?? null)).toEqual(["進階", "高手", "大師", null]);
    expect(platformReferralTierById("expert").label).toBe("高手");
    expect(() => platformReferralTierById("gold")).toThrow();
  });

  it("keeps every level inside the limits of individually agreed rates (15% / 35%)", () => {
    expect([PLATFORM_REFERRAL_MAX_DISCOUNT_BPS, PLATFORM_REFERRAL_MAX_COMMISSION_RATE_BPS]).toEqual([1_500, 3_500]);
    for (const tier of PLATFORM_REFERRAL_TIERS) {
      expect(tier.discountBps).toBeLessThanOrEqual(PLATFORM_REFERRAL_MAX_DISCOUNT_BPS);
      expect(tier.commissionRateBps).toBeLessThanOrEqual(PLATFORM_REFERRAL_MAX_COMMISSION_RATE_BPS);
    }
  });

  it("uses the month's rate for self-serve codes and the code's own rate for administrator codes", () => {
    expect(selfServeReferralCommissionRateBps()).toBe(2_000);
    expect(resolvePlatformReferralRateBps({ kind: "self_serve", monthlyCommissionRateBps: 2_500 })).toBe(2_500);
    expect(resolvePlatformReferralRateBps({ kind: "admin_code", codeRateBpsSnapshot: 1_250 })).toBe(1_250);
  });

  it.each([
    [248_000, 500, 235_600], // the owner's example: NT$2,480 -> NT$2,356
    [248_000, 800, 228_200], // 2,281.6 -> 2,282
    [248_000, 1_000, 223_200],
    [248_000, 1_500, 210_800],
    [248_000, 0, 248_000],
    [100, 500, 100], // never below NT$1
    [300, 1_000, 300], // 2.7 -> 3
    [2_000, 500, 1_900], // exact: not rounded up further
    [99_050, 500, 94_100], // a list price with cents still charges whole dollars
    [50, 500, 50], // never above the list price
  ])("%i cents with %i bps off costs %i cents", (price, discountBps, expected) => {
    expect(referralDiscountedPriceCents(price, discountBps)).toBe(expected);
  });

  it("refuses a discount over the limit and a price that is not a positive whole number of cents", () => {
    for (const discountBps of [-1, 1_501, 10_000, 1.5, Number.NaN]) expect(() => referralDiscountedPriceCents(248_000, discountBps)).toThrow();
    for (const price of [0, -100, 1.5, Number.NaN]) expect(() => referralDiscountedPriceCents(price, 500)).toThrow();
  });

  it("formats rates and discounts the way prices are quoted in Taiwan", () => {
    expect([500, 800, 1_000, 1_500, 1_200, 1_250, 0].map(formatReferralDiscount)).toEqual(["95 折", "92 折", "9 折", "85 折", "88 折", "87.5 折", "沒有折扣"]);
    expect([2_000, 2_250, 3_000].map(formatReferralCommissionRate)).toEqual(["20%", "22.5%", "30%"]);
  });
});
