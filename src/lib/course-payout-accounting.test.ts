import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  reconcileCoursePayoutForAllocation,
  summarizeCoursePayoutReferences,
  syncCoursePayoutsForSettlement,
} from "@/lib/course-payout-accounting";

const db = {
  courseCommissionAllocation: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
  },
  courseCommissionLedgerEntry: {
    groupBy: vi.fn(),
  },
  coursePayout: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    createMany: vi.fn(),
    updateMany: vi.fn(),
  },
};

const period = {
  vendorId: "vendor-1",
  monthKey: "2026-07",
  start: new Date("2026-07-01T00:00:00.000Z"),
  end: new Date("2026-08-01T00:00:00.000Z"),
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

beforeEach(() => {
  vi.clearAllMocks();
  db.coursePayout.findUnique.mockResolvedValue(null);
  db.coursePayout.findUniqueOrThrow.mockResolvedValue({ id: "course-payout-1" });
  db.coursePayout.findMany.mockResolvedValue([]);
  db.coursePayout.createMany.mockResolvedValue({ count: 1 });
  db.coursePayout.updateMany.mockResolvedValue({ count: 1 });
});

describe("syncCoursePayoutsForSettlement", () => {
  it("groups immutable allocation ledger balances by recipient and creates pending read models", async () => {
    db.courseCommissionAllocation.findMany.mockResolvedValueOnce([
      { recipientMembershipId: "membership-f", ...allocationReference("allocation-f1", "transaction-1", 10_000, 9_500) },
      { recipientMembershipId: "membership-g", ...allocationReference("allocation-g1", "transaction-1", 10_000, 9_500) },
      { recipientMembershipId: "membership-f", ...allocationReference("allocation-f2", "transaction-2", 5_000, 4_700) },
      { recipientMembershipId: "membership-zero", ...allocationReference("allocation-zero", "transaction-3", 1_000, 900) },
    ]);
    db.courseCommissionLedgerEntry.groupBy.mockResolvedValueOnce([
      { courseCommissionAllocationId: "allocation-f1", _sum: { amountCents: 8_000 } },
      { courseCommissionAllocationId: "allocation-f2", _sum: { amountCents: 4_000 } },
      { courseCommissionAllocationId: "allocation-g1", _sum: { amountCents: 2_000 } },
      { courseCommissionAllocationId: "allocation-zero", _sum: { amountCents: 0 } },
    ]);

    await syncCoursePayoutsForSettlement(db as never, period);

    const payout = (recipientMembershipId: string, amountCents: number, grossSalesAmountCents: number, netReferenceAmountCents: number) => ({
      vendorId: "vendor-1", recipientMembershipId, monthKey: "2026-07", commissionAmountCents: amountCents, adjustmentAmountCents: 0,
      finalAmountCents: amountCents, grossSalesAmountCents, netReferenceAmountCents, status: "pending",
    });
    expect(db.coursePayout.createMany).toHaveBeenCalledExactlyOnceWith({
      data: [payout("membership-f", 12_000, 15_000, 14_200), payout("membership-g", 2_000, 10_000, 9_500)],
    });
    // Every read is bound to the vendor and covers all recipients at once.
    expect(db.courseCommissionAllocation.findMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: expect.objectContaining({ vendorId: "vendor-1" }) }));
    expect(db.courseCommissionLedgerEntry.groupBy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { vendorId: "vendor-1", courseCommissionAllocationId: { in: ["allocation-f1", "allocation-g1", "allocation-f2", "allocation-zero"] } },
    }));
    expect(db.coursePayout.findMany).toHaveBeenCalledExactlyOnceWith({ where: { vendorId: "vendor-1", monthKey: "2026-07" } });
  });

  it("refreshes a payout that is still pending instead of creating another", async () => {
    db.courseCommissionAllocation.findMany.mockResolvedValueOnce([{ recipientMembershipId: "membership-f", ...allocationReference("allocation-f", "transaction-f", 10_000, 9_500) }]);
    db.courseCommissionLedgerEntry.groupBy.mockResolvedValue([{ courseCommissionAllocationId: "allocation-f", _sum: { amountCents: 9_000 } }]);
    db.coursePayout.findMany.mockResolvedValue([{ id: "course-payout-1", recipientMembershipId: "membership-f", status: "pending", finalAmountCents: 8_000 }]);

    await syncCoursePayoutsForSettlement(db as never, period);

    expect(db.coursePayout.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "course-payout-1", vendorId: "vendor-1", status: "pending" }, data: expect.objectContaining({ finalAmountCents: 9_000 }),
    });
    expect(db.coursePayout.createMany).not.toHaveBeenCalled();
    db.courseCommissionAllocation.findMany.mockResolvedValueOnce([{ recipientMembershipId: "membership-f", ...allocationReference("allocation-f", "transaction-f", 10_000, 9_500) }]);
    db.coursePayout.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(syncCoursePayoutsForSettlement(db as never, period)).rejects.toThrow("已被其他交易變更");
  });

  it("fails closed when an existing paid payout would change amount", async () => {
    db.courseCommissionAllocation.findMany.mockResolvedValueOnce([{ recipientMembershipId: "membership-f", ...allocationReference("allocation-f", "transaction-f", 10_000, 9_500) }]);
    db.courseCommissionLedgerEntry.groupBy.mockResolvedValue([{ courseCommissionAllocationId: "allocation-f", _sum: { amountCents: 9_000 } }]);
    db.coursePayout.findMany.mockResolvedValue([{ recipientMembershipId: "membership-f", status: "paid", finalAmountCents: 8_000 }]);

    await expect(syncCoursePayoutsForSettlement(db as never, period)).rejects.toThrow("不可被重算");
    expect(db.coursePayout.updateMany).not.toHaveBeenCalled();
    expect(db.coursePayout.createMany).not.toHaveBeenCalled();
  });
});

describe("reconcileCoursePayoutForAllocation", () => {
  it("updates only an existing pending payout after a refund ledger change", async () => {
    db.courseCommissionAllocation.findUnique.mockResolvedValue({ recipientMembershipId: "membership-f" });
    db.coursePayout.findUnique.mockResolvedValue({ id: "course-payout-1", status: "pending" });
    db.courseCommissionAllocation.findMany.mockResolvedValue([{ recipientMembershipId: "membership-f", ...allocationReference("allocation-f", "transaction-f", 10_000, 9_500) }]);
    db.courseCommissionLedgerEntry.groupBy.mockResolvedValue([{ courseCommissionAllocationId: "allocation-f", _sum: { amountCents: 6_000 } }]);
    db.coursePayout.findUniqueOrThrow.mockResolvedValue({ id: "course-payout-1", finalAmountCents: 6_000 });

    await reconcileCoursePayoutForAllocation(db as never, {
      vendorId: "vendor-1",
      allocationId: "allocation-f",
      monthKey: "2026-07",
      start: period.start,
      end: period.end,
    });

    expect(db.coursePayout.updateMany).toHaveBeenCalledWith({
      where: { id: "course-payout-1", vendorId: "vendor-1", status: "pending" },
      data: {
        commissionAmountCents: 6_000,
        adjustmentAmountCents: 0,
        finalAmountCents: 6_000,
        grossSalesAmountCents: 10_000,
        netReferenceAmountCents: 9_500,
      },
    });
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
