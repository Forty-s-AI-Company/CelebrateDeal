import { describe, expect, it } from "vitest";
import { affiliateCommissionSnapshotForCheckout, affiliateCommissionSnapshotFromMetadata, hasUnreadableAffiliateCommissionSnapshot } from "./affiliate-commission-snapshot";

const promoter = { affiliateId: "affiliate-1", commissionRateBps: 1_000 };
const course = { commerceDomain: "course" };
const goods = { commerceDomain: "merchant" };

describe("affiliateCommissionSnapshotForCheckout", () => {
  it("freezes the promoter for any order that contains a course", () => {
    expect(affiliateCommissionSnapshotForCheckout(promoter, [course])).toEqual(promoter);
    expect(affiliateCommissionSnapshotForCheckout(promoter, [goods, course])).toEqual(promoter);
    expect(affiliateCommissionSnapshotForCheckout({ ...promoter, commissionRateBps: 0 }, [course])).toEqual({ ...promoter, commissionRateBps: 0 });
  });

  it("adds nothing to goods-only orders or without a verified promoter", () => {
    expect(affiliateCommissionSnapshotForCheckout(promoter, [goods])).toBeNull();
    expect(affiliateCommissionSnapshotForCheckout(promoter, [goods, goods])).toBeNull();
    expect(affiliateCommissionSnapshotForCheckout(promoter, [goods, null])).toBeNull();
    expect(affiliateCommissionSnapshotForCheckout(null, [course])).toBeNull();
  });
});

describe("affiliateCommissionSnapshotFromMetadata", () => {
  it("reads back a stored snapshot, including 0%", () => {
    expect(affiliateCommissionSnapshotFromMetadata({ affiliateCommissionSnapshot: promoter })).toEqual(promoter);
    expect(affiliateCommissionSnapshotFromMetadata({ affiliateCommissionSnapshot: { ...promoter, commissionRateBps: 0 } })).toEqual({ ...promoter, commissionRateBps: 0 });
  });

  it.each([
    null, undefined, "text", [], {}, { referralCode: "CODE" },
    { affiliateCommissionSnapshot: null },
    { affiliateCommissionSnapshot: { affiliateId: "affiliate-1" } },
    { affiliateCommissionSnapshot: { affiliateId: "", commissionRateBps: 1_000 } },
    { affiliateCommissionSnapshot: { ...promoter, commissionRateBps: 10_001 } },
    { affiliateCommissionSnapshot: { ...promoter, commissionRateBps: -1 } },
    { affiliateCommissionSnapshot: { ...promoter, commissionRateBps: 12.5 } },
    { affiliateCommissionSnapshot: { ...promoter, extra: true } },
  ])("returns null for %j", (metadata) => {
    expect(affiliateCommissionSnapshotFromMetadata(metadata)).toBeNull();
  });
});

describe("hasUnreadableAffiliateCommissionSnapshot", () => {
  it.each([null, undefined, "text", [], {}, { referralCode: "CODE" }, { affiliateCommissionSnapshot: promoter }])("is false for %j", (metadata) => {
    expect(hasUnreadableAffiliateCommissionSnapshot(metadata)).toBe(false);
  });

  it.each([null, "text", { affiliateId: "affiliate-1" }, { ...promoter, commissionRateBps: 10_001 }, { ...promoter, addedLater: true }])("is true for a stored %j", (snapshot) => {
    expect(hasUnreadableAffiliateCommissionSnapshot({ affiliateCommissionSnapshot: snapshot })).toBe(true);
  });
});
