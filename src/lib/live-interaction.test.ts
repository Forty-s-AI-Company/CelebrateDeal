import type { PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/sensitive-data", () => ({
  deriveSensitiveDataKey: vi.fn(() => Buffer.alloc(32, 11)),
}));

import {
  calculateVoucherDiscount,
  createLuckyDrawClaimCode,
  excludeLuckyDrawWinners,
  filterEligibleLuckyDrawEntries,
  hashLuckyDrawClaimCode,
  isLuckyDrawClaimCode,
  luckyDrawClaimHashesMatch,
  maskCustomerName,
  pickLuckyDrawWinner,
  pollPercentages,
  resolveEligibleAutomationVoucherClaim,
  resolveEligibleVoucherClaim,
  LiveVoucherAlreadyUsedError,
} from "./live-interaction";

describe("advanced live interaction algorithms", () => {
  it("rejects a consumed matching voucher even after expiry, without rejecting other tenant/product scope", async () => {
    const findUnique = vi.fn().mockResolvedValue({
      id: "used-claim", vendorId: "vendor-1", productId: "product-1", eventType: "flash_voucher",
      usedOrderId: "earlier-order", expiresAt: new Date(0), run: { eventType: "flash_voucher" },
    });
    const db = { liveInteractionResponse: { findUnique }, commerceOrder: { findFirst: vi.fn().mockResolvedValue(null) } } as unknown as PrismaClient;
    const input = { vendorId: "vendor-1", productId: "product-1", priceCents: 1200, currency: "TWD", rejectUsed: true };
    await expect(resolveEligibleVoucherClaim(db, "A".repeat(43), input)).rejects.toBeInstanceOf(LiveVoucherAlreadyUsedError);
    await expect(resolveEligibleVoucherClaim(db, "A".repeat(43), { ...input, vendorId: "other" })).resolves.toBeNull();
    await expect(resolveEligibleVoucherClaim(db, "A".repeat(43), { ...input, productId: "other" })).resolves.toBeNull();
  });

  it.each(["product-1", null])("allows normal repurchase after confirmed payment without reactivating a %s voucher", async (productId) => {
    const findUnique = vi.fn().mockResolvedValue({
      id: "used-claim", vendorId: "vendor-1", productId, eventType: "flash_voucher",
      usedOrderId: "paid-order", expiresAt: new Date(0), run: { eventType: "flash_voucher" },
    });
    const findFirst = vi.fn().mockResolvedValue({ id: "paid-order" });
    const db = { liveInteractionResponse: { findUnique }, commerceOrder: { findFirst } } as unknown as PrismaClient;
    await expect(resolveEligibleVoucherClaim(db, "A".repeat(43), {
      vendorId: "vendor-1", productId: "product-1", priceCents: 1200, currency: "TWD", rejectUsed: true,
    })).resolves.toBeNull();
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: "paid-order", vendorId: "vendor-1", paidAt: { not: null }, status: { in: ["paid", "partially_refunded", "refunded"] } },
      select: { id: true },
    });
  });

  it("calculates bounded percentage and fixed discounts without producing a free order", () => {
    expect(calculateVoucherDiscount(10_000, {
      kind: "flash_voucher", durationSec: 60, maxClaims: 10,
      discountType: "percentage", discountValue: 15, productId: null,
    })).toBe(1_500);
    expect(calculateVoucherDiscount(1_000, {
      kind: "flash_voucher", durationSec: 60, maxClaims: 10,
      discountType: "fixed", discountValue: 5_000, productId: null,
    })).toBe(999);
    expect(calculateVoucherDiscount(9_900, {
      kind: "flash_voucher", durationSec: 60, maxClaims: 10,
      discountType: "percentage", discountValue: 15, productId: null,
    }, "TWD")).toBe(1_400);
  });

  it("selects only an existing draw entry and handles an empty draw", () => {
    expect(pickLuckyDrawWinner(["a", "b", "c"], () => 1)).toBe("b");
    expect(pickLuckyDrawWinner([], () => 0)).toBeNull();
  });

  it("excludes previous winners by admission-token hash or by verified registration, never by a missing one (A10-03)", () => {
    const entries = [
      { id: "same-token", participantHash: "hash-winner", formSubmissionId: null },
      { id: "same-registration-new-token", participantHash: "hash-new", formSubmissionId: "submission-winner" },
      { id: "anonymous", participantHash: "hash-anonymous", formSubmissionId: null },
      { id: "other-registration", participantHash: "hash-other", formSubmissionId: "submission-other" },
    ];
    const winners = [
      { participantHash: "hash-winner", formSubmissionId: null },
      { participantHash: "hash-elsewhere", formSubmissionId: "submission-winner" },
    ];
    expect(excludeLuckyDrawWinners(entries, winners).map((entry) => entry.id)).toEqual(["anonymous", "other-registration"]);
    expect(excludeLuckyDrawWinners(entries, []).map((entry) => entry.id)).toEqual(entries.map((entry) => entry.id));
  });

  it("creates CSPRNG-shaped claim codes that are verifiable only by their stored hash", () => {
    const codes = new Set(Array.from({ length: 32 }, () => createLuckyDrawClaimCode()));
    expect(codes).toHaveLength(32);
    for (const code of codes) {
      expect(code).toMatch(/^CD-WIN-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/u);
      expect(isLuckyDrawClaimCode(code)).toBe(true);
      expect(luckyDrawClaimHashesMatch(hashLuckyDrawClaimCode(code), code)).toBe(true);
      expect(luckyDrawClaimHashesMatch(hashLuckyDrawClaimCode(code), "CD-WIN-0000-0000")).toBe(code === "CD-WIN-0000-0000");
    }
  });

  it("projects dynamic poll percentages from canonical option identifiers", () => {
    expect(pollPercentages([
      { id: "option-1", label: "藍色" },
      { id: "option-2", label: "紅色" },
    ], ["option-1", "option-1", "option-2"])).toEqual([
      { id: "option-1", label: "藍色", votes: 2, percentage: 67 },
      { id: "option-2", label: "紅色", votes: 1, percentage: 33 },
    ]);
  });

  it("accepts only a matching, unused and unexpired voucher bearer", async () => {
    const findUnique = vi.fn().mockResolvedValue({
      id: "claim-1",
      vendorId: "vendor-1",
      eventType: "flash_voucher",
      usedOrderId: null,
      expiresAt: new Date("2026-09-07T00:00:00.000Z"),
      productId: "product-1",
      run: {
        eventType: "flash_voucher",
        title: "限時紅包",
        configuration: {
          kind: "flash_voucher", durationSec: 60, maxClaims: 10,
          discountType: "percentage", discountValue: 15, productId: "product-1",
        },
      },
    });
    const db = { liveInteractionResponse: { findUnique } } as unknown as PrismaClient;

    await expect(resolveEligibleVoucherClaim(db, "A".repeat(43), {
      vendorId: "vendor-1",
      productId: "product-1",
      priceCents: 9_900,
      currency: "TWD",
      now: new Date("2026-09-06T00:00:00.000Z"),
    })).resolves.toEqual({ id: "claim-1", discountAmountCents: 1_400 });

    await expect(resolveEligibleVoucherClaim(db, "A".repeat(43), {
      vendorId: "vendor-1",
      productId: "another-product",
      priceCents: 9_900,
      currency: "TWD",
      now: new Date("2026-09-06T00:00:00.000Z"),
    })).resolves.toBeNull();
  });

  it("resolves automation vouchers with tenant, product, currency and bounded-price checks", async () => {
    const findUnique = vi.fn().mockResolvedValue({
      id: "grant-1",
      vendorId: "vendor-1",
      productId: "product-1",
      claimTokenHash: "ignored",
      discountType: "percentage",
      discountValue: 15,
      currency: "TWD",
      usedOrderId: null,
      expiresAt: new Date("2026-09-07T00:00:00.000Z"),
    });
    const db = { automationVoucherGrant: { findUnique } } as unknown as PrismaClient;
    const input = {
      vendorId: "vendor-1",
      productId: "product-1",
      priceCents: 9_900,
      currency: "TWD",
      now: new Date("2026-09-06T00:00:00.000Z"),
    };

    await expect(resolveEligibleAutomationVoucherClaim(db, "A".repeat(43), input))
      .resolves.toEqual({ id: "grant-1", source: "automation", discountAmountCents: 1_400 });
    await expect(resolveEligibleAutomationVoucherClaim(db, "A".repeat(43), { ...input, currency: "USD" }))
      .resolves.toBeNull();
    await expect(resolveEligibleAutomationVoucherClaim(db, "invalid", input)).resolves.toBeNull();
  });

  it("masks customer names cleanly for real-time broadcasts without leaking plaintext PII", () => {
    expect(maskCustomerName("王")).toBe("王*");
    expect(maskCustomerName("陳明")).toBe("陳*");
    expect(maskCustomerName("張小芬")).toBe("張*芬");
    expect(maskCustomerName("諸葛孔明")).toBe("諸**明");
    expect(maskCustomerName("")).toBe("熱門學員");
  });

  it("filters eligible lucky draw entries excluding previous winner participant hashes", () => {
    const entries = [
      { id: "1", participantHash: "hash-a" },
      { id: "2", participantHash: "hash-b" },
      { id: "3", participantHash: "hash-c" },
    ];
    const excluded = new Set(["hash-a", "hash-c"]);
    const eligible = filterEligibleLuckyDrawEntries(entries, { excludedParticipantHashes: excluded });
    expect(eligible).toEqual([{ id: "2", participantHash: "hash-b" }]);

    expect(filterEligibleLuckyDrawEntries(entries)).toHaveLength(3);
  });
});
