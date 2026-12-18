import { describe, expect, it } from "vitest";
import { calculateMerchantAffiliatePlan, calculateMerchantAffiliateRefundTargets, hasIgnoredLegacyUplines, parseMerchantAffiliateTerms, parseNewMerchantAffiliateTerms, UPLINE_COMMISSION_DISABLED_MESSAGE, type StoredMerchantAffiliateTerms } from "./affiliate-tier-policy";
// A policy stored before upline commission was disabled (D-35): it still lists a
// level-1 upline, which must parse but never earn.
const terms: StoredMerchantAffiliateTerms = { schemaVersion: 1, currency: "TWD", maxTotalBps: 10_000, tiers: [{ minQuantity: 1, maxQuantity: 5, rateBps: 1000 }, { minQuantity: 6, maxQuantity: null, rateBps: 2000 }], uplines: [{ level: 1, rateBps: 500 }], productOverrides: [] };
const recipients = [{ affiliateId: "direct", level: 0 }, { affiliateId: "upline", level: 1 }];
const plan = (overrides: Partial<Parameters<typeof calculateMerchantAffiliatePlan>[0]> = {}) => calculateMerchantAffiliatePlan({ terms, recipients, lines: [{ productId: "p", quantity: 1, amountCents: 1000 }], qualifiedQuantityBefore: 0, netReferenceAmountCents: 900, ...overrides });
describe("immutable merchant quantity-tier monetary plan", () => {
  it("crosses the fifth-to-sixth unit individually and conserves the discounted payment", () => {
    const result = plan({ qualifiedQuantityBefore: "4", lines: [{ productId: "p", quantity: 2, amountCents: 1800 }], netReferenceAmountCents: 1700 });
    expect(result.selectedTiers.map(item => item.rateBps)).toEqual([1000, 2000]);
    expect(result.recipients.map(item => item.amountCents)).toEqual([270, 0]);
    expect(result.qualifiedQuantityBefore).toBe("4"); expect(result.qualifiedQuantityAfter).toBe("6");
    expect(result.grossAmountCents).toBe(1800); expect(result.commissionAmountCents).toBe(270);
  });
  it("applies a product override and pays nothing to a legacy frozen upline level", () => {
    const result = plan({ terms: { ...terms, productOverrides: [{ productId: "p", rateBps: 3000 }], uplines: [{ level: 1, rateBps: 500 }, { level: 2, rateBps: 700 }] }, recipients: [{ affiliateId: "direct", level: 0 }, { affiliateId: "second", level: 2 }] });
    expect(result.recipients.map(item => item.amountCents)).toEqual([300, 0]);
    expect(result.commissionAmountCents).toBe(300);
  });
  it("rounds a one-cent shared allocation once instead of paying two cents", () => {
    const result = plan({ terms: { ...terms, tiers: [{ minQuantity: 1, maxQuantity: null, rateBps: 5000 }], uplines: [{ level: 1, rateBps: 5000 }] }, lines: [{ productId: "p", quantity: 1, amountCents: 1 }], netReferenceAmountCents: 1 });
    expect(result.recipients.map(item => item.amountCents)).toEqual([1, 0]); expect(result.commissionAmountCents).toBe(1);
  });
  it("retains a zero monetary plan and advances count only in the returned immutable plan", () => {
    const result = plan({ lines: [{ productId: "p", quantity: 1, amountCents: 1 }] });
    expect(result.commissionAmountCents).toBe(0); expect(result.qualifiedQuantityAfter).toBe("1");
    expect(result.recipients.map(item => item.amountCents)).toEqual([0, 0]);
  });
  it.each([
    { tiers: [{ minQuantity: 2, maxQuantity: null, rateBps: 1000 }] },
    { tiers: [{ minQuantity: 1, maxQuantity: 5, rateBps: 1000 }, { minQuantity: 7, maxQuantity: null, rateBps: 1000 }] },
    { tiers: [{ minQuantity: 1, maxQuantity: 5, rateBps: 1000 }, { minQuantity: 5, maxQuantity: null, rateBps: 1000 }] },
    { tiers: [{ minQuantity: 1, maxQuantity: 5, rateBps: 1000 }] },
    { uplines: [{ level: 2, rateBps: 1000 }] },
    { uplines: [{ level: 1, rateBps: 9000 }] },
    { productOverrides: [{ productId: "p", rateBps: 9501 }] },
    { productOverrides: [{ productId: "p", rateBps: 1000 }, { productId: "p", rateBps: 2000 }] },
  ])("rejects malformed/ambiguous or over-budget terms %#", patch => { expect(() => parseMerchantAffiliateTerms({ ...terms, ...patch })).toThrow(); });
  it("rejects duplicate beneficiaries, cycles, unsafe integers, quantity/count overflow and invalid net reference", () => {
    expect(() => plan({ recipients: [{ affiliateId: "direct", level: 0 }, { affiliateId: "direct", level: 1 }] })).toThrow();
    expect(() => plan({ recipients: [{ affiliateId: "a", level: 0 }, { affiliateId: "b", level: 0 }] })).toThrow();
    expect(() => plan({ netReferenceAmountCents: -1 })).toThrow();
    expect(() => plan({ qualifiedQuantityBefore: Number.MAX_SAFE_INTEGER + 1 })).toThrow();
    expect(() => plan({ qualifiedQuantityBefore: "9223372036854775807" })).toThrow("成交件數");
    expect(() => plan({ lines: [{ productId: "p", quantity: 1001, amountCents: 1000 }] })).toThrow();
  });
  it.each([999, 0])("preserves gross commission when provider net reference is %i", netReferenceAmountCents => {
    const result = plan({ terms: { ...terms, tiers: [{ minQuantity: 1, maxQuantity: null, rateBps: 10000 }], uplines: [] }, recipients: [{ affiliateId: "direct", level: 0 }], netReferenceAmountCents });
    expect(result.commissionAmountCents).toBe(1000);
    expect(result.netReferenceAmountCents).toBe(netReferenceAmountCents);
  });
  it("still reads a legacy eight-level chain, pays only the promoter and preserves original frozen input", () => {
    const input = { ...terms, uplines: Array.from({ length: 8 }, (_, index) => ({ level: index + 1, rateBps: 100 })) };
    const frozen = JSON.stringify(input);
    const result = plan({ terms: input, recipients: [{ affiliateId: "direct", level: 0 }, ...input.uplines.map(item => ({ affiliateId: `upline-${item.level}`, level: item.level }))] });
    expect(result.recipients).toHaveLength(9);
    expect(result.recipients.map(item => item.amountCents)).toEqual([100, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(result.recipients.slice(1).every(item => item.effectiveRateBps === 0)).toBe(true);
    expect(result.commissionAmountCents).toBe(100);
    expect(JSON.stringify(input)).toBe(frozen);
    expect(() => parseMerchantAffiliateTerms({ ...input, uplines: [...input.uplines, { level: 9, rateBps: 100 }] })).toThrow();
  });
});
describe("team upline commission is disabled (D-35)", () => {
  it("reads stored legacy upline levels as zero levels without changing the stored JSON", () => {
    const stored = { ...terms, uplines: [{ level: 1, rateBps: 500 }, { level: 2, rateBps: 300 }] };
    const frozen = JSON.stringify(stored);
    expect(parseMerchantAffiliateTerms(stored).uplines).toEqual([]);
    expect(JSON.stringify(stored)).toBe(frozen);
  });
  it.each([
    [[{ level: 1, rateBps: 500 }]],
    [[{ level: 1, rateBps: 0 }]],
    [Array.from({ length: 8 }, (_, index) => ({ level: index + 1, rateBps: 0 }))],
  ])("rejects any upline level in a new policy, even 0%% %#", uplines => {
    expect(() => parseNewMerchantAffiliateTerms({ ...terms, uplines })).toThrow(UPLINE_COMMISSION_DISABLED_MESSAGE);
  });
  it("reports stored legacy upline levels so the policy page can say they no longer pay", () => {
    expect(hasIgnoredLegacyUplines(terms)).toBe(true);
    expect(hasIgnoredLegacyUplines({ ...terms, uplines: [] })).toBe(false);
    expect(hasIgnoredLegacyUplines({ malformed: true })).toBe(false);
  });
  it("gives a half-cent rounding remainder to the promoter, never to a legacy upline, at every chain length", () => {
    // 1 cent at 50% leaves exactly half a cent, which rounds up to one cent.
    for (let levels = 0; levels <= 8; levels += 1) {
      const legacy = { ...terms, tiers: [{ minQuantity: 1, maxQuantity: null, rateBps: 5000 }], uplines: Array.from({ length: levels }, (_, index) => ({ level: index + 1, rateBps: 0 })) };
      const chain = [{ affiliateId: "direct", level: 0 }, ...legacy.uplines.map(item => ({ affiliateId: `u${item.level}`, level: item.level }))];
      const result = plan({ terms: legacy, recipients: chain, lines: [{ productId: "p", quantity: 1, amountCents: 1 }], netReferenceAmountCents: 1 });
      expect(result.recipients.map(item => item.amountCents)).toEqual([1, ...Array.from({ length: levels }, () => 0)]);
      expect(result.commissionAmountCents).toBe(1);
    }
  });
  it("accepts a new policy without upline levels", () => {
    expect(parseNewMerchantAffiliateTerms({ ...terms, uplines: [] })).toEqual({ ...terms, uplines: [] });
  });
  it("never pays an upline across tiers, overrides and rounding, so totals equal the promoter-only plan", () => {
    const legacy = { ...terms, maxTotalBps: 10_000, productOverrides: [{ productId: "o", rateBps: 3333 }], uplines: Array.from({ length: 8 }, (_, index) => ({ level: index + 1, rateBps: 777 })) };
    const chain = [{ affiliateId: "direct", level: 0 }, ...legacy.uplines.map(item => ({ affiliateId: `u${item.level}`, level: item.level }))];
    for (let amountCents = 0; amountCents <= 400; amountCents += 7) {
      for (const productId of ["p", "o"]) {
        const lines = [{ productId, quantity: 3, amountCents }];
        const withChain = plan({ terms: legacy, recipients: chain, lines, qualifiedQuantityBefore: 4 });
        const promoterOnly = plan({ terms: { ...legacy, uplines: [] }, recipients: [{ affiliateId: "direct", level: 0 }], lines, qualifiedQuantityBefore: 4 });
        expect(withChain.recipients.slice(1).every(item => item.amountCents === 0)).toBe(true);
        expect(withChain.recipients[0]!.amountCents).toBe(promoterOnly.recipients[0]!.amountCents);
        expect(withChain.commissionAmountCents).toBe(promoterOnly.commissionAmountCents);
      }
    }
  });
});
describe("cumulative original-plan refund allocation", () => {
  it("conserves a one-cent refund and clears every original amount at full refund", () => {
    expect(calculateMerchantAffiliateRefundTargets({ grossAmountCents: 2, originalAmountsCents: [1, 1], cumulativeRefundCents: 1 })).toEqual([1, 0]);
    expect(calculateMerchantAffiliateRefundTargets({ grossAmountCents: 2, originalAmountsCents: [1, 1], cumulativeRefundCents: 2 })).toEqual([1, 1]);
  });
  it("never moves a beneficiary backwards when cumulative refunds increase, including the Alabama-paradox weights", () => {
    const weights = [1500, 1500, 900, 500, 500, 200]; let previous = weights.map(() => 0);
    for (let refunded = 0; refunded <= 1000; refunded += 1) {
      const next = calculateMerchantAffiliateRefundTargets({ grossAmountCents: 5100, originalAmountsCents: weights, cumulativeRefundCents: refunded });
      expect(next.reduce((sum, amount) => sum + amount, 0)).toBe(refunded);
      next.forEach((amount, index) => { expect(amount).toBeGreaterThanOrEqual(previous[index]!); expect(amount).toBeLessThanOrEqual(weights[index]!); }); previous = next;
    }
  });
  it("rejects invented original budgets and refund principal outside the paid transaction", () => {
    expect(() => calculateMerchantAffiliateRefundTargets({ grossAmountCents: 10, originalAmountsCents: [6, 6], cumulativeRefundCents: 1 })).toThrow();
    expect(() => calculateMerchantAffiliateRefundTargets({ grossAmountCents: 10, originalAmountsCents: [1, 2], cumulativeRefundCents: 11 })).toThrow();
  });
});
