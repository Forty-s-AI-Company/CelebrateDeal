import { describe, expect, it } from "vitest";
import {
  calculateCourseAllocationPlan,
  calculateCourseRefundDistribution,
} from "@/lib/course-commission";

describe("course F/G allocation policy", () => {
  it("allocates a direct F sale entirely to F without inventing G", () => {
    const plan = calculateCourseAllocationPlan({
      grossAmountCents: 100_000,
      policyVersion: 3,
      contentOwnerMembershipId: "member-f",
      promoterMembershipId: null,
      promoterShareBps: 2_000,
    });

    expect(plan).toEqual({
      grossAmountCents: 100_000,
      policyVersion: 3,
      allocations: [{
        recipientMembershipId: "member-f",
        recipientRole: "content_owner",
        shareBps: 10_000,
        amountCents: 100_000,
      }],
    });
  });

  it("allocates a G sale to only the configured F and actual G", () => {
    const plan = calculateCourseAllocationPlan({
      grossAmountCents: 100_001,
      policyVersion: 1,
      contentOwnerMembershipId: "member-f",
      promoterMembershipId: "member-g1",
      promoterShareBps: 2_000,
    });

    expect(plan.allocations).toEqual([
      { recipientMembershipId: "member-f", recipientRole: "content_owner", shareBps: 8_000, amountCents: 80_001 },
      { recipientMembershipId: "member-g1", recipientRole: "promoter", shareBps: 2_000, amountCents: 20_000 },
    ]);
    expect(plan.allocations.reduce((sum, allocation) => sum + allocation.amountCents, 0)).toBe(100_001);
    expect(plan.allocations.map((allocation) => allocation.recipientMembershipId)).not.toContain("member-g2");
  });

  it("rejects an invalid split", () => {
    expect(() => calculateCourseAllocationPlan({
      grossAmountCents: 100,
      policyVersion: 1,
      contentOwnerMembershipId: "member-f",
      promoterMembershipId: "member-g",
      promoterShareBps: 10_001,
    })).toThrow();
    expect(() => calculateCourseAllocationPlan({
      grossAmountCents: 100,
      policyVersion: 1,
      contentOwnerMembershipId: "member-f",
      promoterMembershipId: "member-g",
      promoterShareBps: 0,
    })).toThrow();
  });

  // C4-1: a zero-cent recipient used to throw, which rolled back the whole
  // paid callback. The recipient who earns nothing now gets no row.
  it("gives F the whole payment when G's share rounds to zero cents", () => {
    const plan = calculateCourseAllocationPlan({
      grossAmountCents: 100,
      policyVersion: 2,
      contentOwnerMembershipId: "member-f",
      promoterMembershipId: "member-g",
      promoterShareBps: 49,
    });

    expect(plan).toEqual({
      grossAmountCents: 100,
      policyVersion: 2,
      allocations: [{ recipientMembershipId: "member-f", recipientRole: "content_owner", shareBps: 10_000, amountCents: 100 }],
    });
  });

  it("gives G the whole payment when F's share rounds to zero cents", () => {
    const plan = calculateCourseAllocationPlan({
      grossAmountCents: 100,
      policyVersion: 2,
      contentOwnerMembershipId: "member-f",
      promoterMembershipId: "member-g",
      promoterShareBps: 9_951,
    });

    expect(plan.allocations).toEqual([
      { recipientMembershipId: "member-g", recipientRole: "promoter", shareBps: 10_000, amountCents: 100 },
    ]);
  });

  it("gives G the whole payment at exactly 99.5% because half a cent rounds up", () => {
    const plan = calculateCourseAllocationPlan({
      grossAmountCents: 100,
      policyVersion: 2,
      contentOwnerMembershipId: "member-f",
      promoterMembershipId: "member-g",
      promoterShareBps: 9_950,
    });

    expect(plan.allocations).toEqual([
      { recipientMembershipId: "member-g", recipientRole: "promoter", shareBps: 10_000, amountCents: 100 },
    ]);
  });

  it("keeps both rows at the smallest amounts that still give each side a cent", () => {
    const plan = calculateCourseAllocationPlan({
      grossAmountCents: 100,
      policyVersion: 1,
      contentOwnerMembershipId: "member-f",
      promoterMembershipId: "member-g",
      promoterShareBps: 50,
    });

    expect(plan.allocations).toEqual([
      { recipientMembershipId: "member-f", recipientRole: "content_owner", shareBps: 9_950, amountCents: 99 },
      { recipientMembershipId: "member-g", recipientRole: "promoter", shareBps: 50, amountCents: 1 },
    ]);
  });

  it("refunds a sole-recipient allocation in full", () => {
    expect(calculateCourseRefundDistribution(100, [
      { recipientRole: "content_owner", shareBps: 10_000, currentBalanceCents: 100 },
    ])).toEqual([
      { recipientRole: "content_owner", shareBps: 10_000, currentBalanceCents: 100, amountCents: 100 },
    ]);
  });

  it("refunds by the immutable share snapshot and keeps the event total exact", () => {
    const distribution = calculateCourseRefundDistribution(1, [
      { recipientRole: "content_owner", shareBps: 8_000, currentBalanceCents: 80_001 },
      { recipientRole: "promoter", shareBps: 2_000, currentBalanceCents: 20_000 },
    ]);

    expect(distribution).toEqual([
      { recipientRole: "content_owner", shareBps: 8_000, currentBalanceCents: 80_001, amountCents: 1 },
      { recipientRole: "promoter", shareBps: 2_000, currentBalanceCents: 20_000, amountCents: 0 },
    ]);
    expect(distribution.reduce((sum, allocation) => sum + allocation.amountCents, 0)).toBe(1);
  });

  it("does not permit a refund to exceed the remaining snapshot ledger", () => {
    expect(() => calculateCourseRefundDistribution(101, [
      { recipientRole: "content_owner", shareBps: 8_000, currentBalanceCents: 80 },
      { recipientRole: "promoter", shareBps: 2_000, currentBalanceCents: 20 },
    ])).toThrow(/餘額/);
  });
});
