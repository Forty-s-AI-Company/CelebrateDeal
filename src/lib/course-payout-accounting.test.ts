import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCoursePayoutsForLockedMonth, summarizeCoursePayoutReferences } from "@/lib/course-payout-accounting";
import type { CourseShareGroup } from "@/lib/course-share-month";

const db = {
  courseCommissionAllocation: { findMany: vi.fn() },
  coursePayout: { groupBy: vi.fn(), createMany: vi.fn() },
};

const period = {
  vendorId: "vendor-1",
  monthKey: "2026-07",
  start: new Date("2026-07-01T00:00:00.000Z"),
  end: new Date("2026-08-01T00:00:00.000Z"),
  monthPayer: "platform" as const,
};

function allocationReference(id: string, transactionId: string, grossAmountCents: number, netAmountCents: number) {
  return {
    id,
    grossAmountCents,
    paymentTransaction: {
      id: transactionId,
      netAmountCents,
      refundedAmountCents: 0,
      refunds: [],
    },
  };
}

const teacher = (amountCents: number, recipientMembershipId = "teacher"): CourseShareGroup => ({ recipientMembershipId, recipientRole: "content_owner", payer: "settlement", amountCents });
const student = (amountCents: number, payer: "platform" | "merchant" = "platform", recipientMembershipId = "student"): CourseShareGroup => ({ recipientMembershipId, recipientRole: "promoter", payer, amountCents });

beforeEach(() => {
  vi.clearAllMocks();
  db.courseCommissionAllocation.findMany.mockResolvedValue([
    { recipientMembershipId: "teacher", recipientRole: "content_owner", ...allocationReference("allocation-1", "transaction-1", 10_000, 9_500) },
    { recipientMembershipId: "student", recipientRole: "promoter", ...allocationReference("allocation-2", "transaction-1", 10_000, 9_500) },
    { recipientMembershipId: "teacher", recipientRole: "content_owner", ...allocationReference("allocation-3", "transaction-2", 5_000, 4_700) },
  ]);
  db.coursePayout.groupBy.mockResolvedValue([]);
  db.coursePayout.createMany.mockResolvedValue({ count: 1 });
});

describe("createCoursePayoutsForLockedMonth (A22-06)", () => {
  it("creates one pending row per recipient, role and payer from the locked month's shares", async () => {
    await createCoursePayoutsForLockedMonth(db as never, { ...period, shares: [teacher(13_000), teacher(0, "teacher-refunded"), student(2_000), student(-300, "merchant")] });

    const row = { vendorId: "vendor-1", monthKey: "2026-07", status: "pending", adjustmentAmountCents: 0 };
    expect(db.coursePayout.createMany).toHaveBeenCalledExactlyOnceWith({
      data: [
        { ...row, recipientMembershipId: "teacher", recipientRole: "content_owner", payer: "settlement", commissionAmountCents: 13_000, finalAmountCents: 13_000, grossSalesAmountCents: 15_000, netReferenceAmountCents: 14_200 },
        { ...row, recipientMembershipId: "student", recipientRole: "promoter", payer: "platform", commissionAmountCents: 2_000, finalAmountCents: 2_000, grossSalesAmountCents: 10_000, netReferenceAmountCents: 9_500 },
        // Refunds of an older month that the merchant paid: no sales of this month.
        { ...row, recipientMembershipId: "student", recipientRole: "promoter", payer: "merchant", commissionAmountCents: -300, finalAmountCents: -300, grossSalesAmountCents: 0, netReferenceAmountCents: 0 },
      ],
    });
    expect(db.courseCommissionAllocation.findMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: expect.objectContaining({ vendorId: "vendor-1" }) }));
    expect(db.coursePayout.groupBy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { vendorId: "vendor-1", recipientRole: "promoter", payer: "platform", status: "void", voidSettlementMonthKey: "2026-07" },
    }));
  });

  it("puts back what a void already took from the student, so its reversal counts once", async () => {
    db.coursePayout.groupBy.mockResolvedValue([{ recipientMembershipId: "student", _sum: { finalAmountCents: 5_000 } }]);
    await createCoursePayoutsForLockedMonth(db as never, { ...period, shares: [student(-4_000)] });
    expect(db.coursePayout.createMany).toHaveBeenCalledExactlyOnceWith({ data: [expect.objectContaining({ commissionAmountCents: -4_000, adjustmentAmountCents: 5_000, finalAmountCents: 1_000 })] });

    // A void without its reversal in this month's ledger would pay the student and the merchant.
    await expect(createCoursePayoutsForLockedMonth(db as never, { ...period, shares: [teacher(1_000)] })).rejects.toThrow("沒有沖回紀錄");
  });

  it("writes nothing for a month without course shares", async () => {
    await createCoursePayoutsForLockedMonth(db as never, { ...period, shares: [] });
    expect(db.courseCommissionAllocation.findMany).not.toHaveBeenCalled();
    expect(db.coursePayout.createMany).not.toHaveBeenCalled();
  });
});

describe("summarizeCoursePayoutReferences", () => {
  it("deduplicates F/G rows and reflects processed refund fee returns", () => {
    expect(summarizeCoursePayoutReferences([
      {
        ...allocationReference("allocation-f", "transaction-1", 100_000, 95_000),
        paymentTransaction: {
          ...allocationReference("allocation-f", "transaction-1", 100_000, 95_000).paymentTransaction,
          refundedAmountCents: 10_000,
          refunds: [{ gatewayFeeRefundCents: 500, platformFeeRefundCents: 100 }],
        },
      },
      allocationReference("allocation-g", "transaction-1", 100_000, 95_000),
    ])).toEqual({
      grossSalesAmountCents: 100_000,
      netReferenceAmountCents: 85_600,
      transactionCount: 1,
    });
  });
});
