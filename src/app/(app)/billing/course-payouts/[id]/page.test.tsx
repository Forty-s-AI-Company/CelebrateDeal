import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorFinance: vi.fn(),
  payoutFindFirst: vi.fn(),
  allocationFindMany: vi.fn(),
  readCourseSharesOfMonth: vi.fn(),
  ledgerGroupBy: vi.fn(),
  ledgerFindMany: vi.fn(),
  settlementFindFirst: vi.fn(),
  notFound: vi.fn(() => { throw new Error("not-found"); }),
}));

vi.mock("@/lib/auth", () => ({ requireVendorFinance: mocks.requireVendorFinance }));
vi.mock("@/lib/course-share-month", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/course-share-month")>()), readCourseSharesOfMonth: mocks.readCourseSharesOfMonth,
}));
vi.mock("@/lib/db", () => ({ getDb: () => ({
  coursePayout: { findFirst: mocks.payoutFindFirst },
  courseCommissionAllocation: { findMany: mocks.allocationFindMany },
  courseCommissionLedgerEntry: { groupBy: mocks.ledgerGroupBy, findMany: mocks.ledgerFindMany },
  settlement: { findFirst: mocks.settlementFindFirst },
}) }));
vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));

import MerchantCoursePayoutDetailPage from "./page";

const payout = {
  id: "payout-current", vendorId: "vendor-current", recipientMembershipId: "recipient-f", monthKey: "2026-07", recipientRole: "promoter", payer: "platform",
  commissionAmountCents: 400, adjustmentAmountCents: 0, finalAmountCents: 400,
  grossSalesAmountCents: 10_000, netReferenceAmountCents: 8_600, status: "paid",
  outcomeReference: "manual-reference-2026-07", outcomeReason: null, paidAt: new Date("2026-08-02T00:00:00.000Z"),
  recipient: { vendorMember: { user: { name: "課程推廣者 F" } } },
};
const allocations = [{
  id: "allocation-current", vendorId: "vendor-current", recipientMembershipId: "recipient-f", recipientRole: "promoter",
  shareBps: 4000, policyVersion: 2, grossAmountCents: 1_000, amountCents: 400, currency: "TWD",
  createdAt: new Date("2026-07-02T00:00:00.000Z"), product: { name: "測試課程" },
  paymentTransaction: { orderNumber: "ORDER-1", occurredAt: new Date("2026-07-02T00:00:00.000Z") },
  ledgerEntries: [
    { id: "ledger-accrual", courseCommissionAllocationId: "allocation-current", entryType: "accrual", amountCents: 500, providerName: "synthetic", eventIdentity: "sale-1", disputeCaseId: null, occurredAt: new Date("2026-07-02T00:00:00.000Z") },
    { id: "ledger-refund", courseCommissionAllocationId: "allocation-current", entryType: "dispute_lost", amountCents: -100, providerName: "synthetic", eventIdentity: "refund-1", disputeCaseId: "case-123", occurredAt: new Date("2026-07-03T00:00:00.000Z") },
  ],
}];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireVendorFinance.mockResolvedValue({ vendor: { id: "vendor-current", betaFeatureGrants: ["billing"] } });
  mocks.payoutFindFirst.mockResolvedValue(payout);
  mocks.allocationFindMany.mockResolvedValue(allocations);
  mocks.readCourseSharesOfMonth.mockResolvedValue([
    { recipientMembershipId: "recipient-f", recipientRole: "promoter", payer: "platform", amountCents: 400 },
    { recipientMembershipId: "recipient-f", recipientRole: "content_owner", payer: "settlement", amountCents: 9_000 },
  ]);
  mocks.ledgerGroupBy.mockResolvedValue([{ courseCommissionAllocationId: "allocation-current", _sum: { amountCents: 400 } }]);
  mocks.ledgerFindMany.mockResolvedValue(allocations[0]?.ledgerEntries ?? []);
  mocks.settlementFindFirst.mockResolvedValue({ coursePromoterPayer: "platform" });
});

describe("/billing/course-payouts/[id]", () => {
  it("binds both payout and allocation ledger queries to the current vendor", async () => {
    await MerchantCoursePayoutDetailPage({ params: Promise.resolve({ id: "payout-current" }) });

    expect(mocks.requireVendorFinance).toHaveBeenCalledExactlyOnceWith("/billing/course-payouts/payout-current");
    expect(mocks.payoutFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "payout-current", vendorId: "vendor-current" } }));
    const range = { gte: new Date("2026-07-01T00:00:00.000Z"), lt: new Date("2026-08-01T00:00:00.000Z") };
    const monthEntries = {
      OR: [
        { settlementMonthKey: "2026-07" },
        { settlementMonthKey: null, allocation: { paymentTransaction: { OR: [{ settlementMonthKey: "2026-07" }, { settlementMonthKey: null, occurredAt: range }] } } },
      ],
    };
    expect(mocks.allocationFindMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-current", recipientMembershipId: "recipient-f", recipientRole: "promoter", ledgerEntries: { some: monthEntries } },
      orderBy: { createdAt: "desc" }, take: 251,
      include: {
        product: { select: { name: true } },
        paymentTransaction: { select: { orderNumber: true, occurredAt: true } },
      },
    });
    expect(mocks.readCourseSharesOfMonth).toHaveBeenCalledWith(expect.anything(), { vendorId: "vendor-current", monthKey: "2026-07", recipientMembershipId: "recipient-f" });
    expect(mocks.ledgerGroupBy).toHaveBeenCalledWith({
      by: ["courseCommissionAllocationId"],
      where: { vendorId: "vendor-current", courseCommissionAllocationId: { in: ["allocation-current"] }, ...monthEntries },
      _sum: { amountCents: true },
    });
    expect(mocks.ledgerFindMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-current", courseCommissionAllocationId: { in: ["allocation-current"] }, ...monthEntries },
      orderBy: [{ occurredAt: "asc" }, { id: "asc" }],
      take: 501,
    });
  });

  it("renders the allowlisted refund ledger, reconciliation and payout outcome", async () => {
    const html = renderToStaticMarkup(await MerchantCoursePayoutDetailPage({ params: Promise.resolve({ id: "payout-current" }) }));

    expect(html).toContain("課程推廣者 F");
    expect(html).toContain("測試課程");
    expect(html).toContain("拒付敗訴扣回");
    expect(html).toContain("由平台付款");
    expect(html).toContain("refund-1");
    expect(html).toContain("case-123");
    expect(html).toContain("manual-reference-2026-07");
    expect(html).toContain("金額一致");
    expect(html).not.toContain("<form");
    expect(html).toContain("銷售總額扣掉金流手續費和退款，只供參考");
    // A student's row is paid by the platform; the note about the merchant payout is for the teacher's row.
    expect(html).not.toContain("還沒扣金流手續費");
    expect(html).not.toContain("/billing/settlements");
    expect(mocks.settlementFindFirst).not.toHaveBeenCalled();
  });

  describe("the teacher's share against the merchant payout (A23)", () => {
    const teacherRow = {
      ...payout, recipientRole: "content_owner", payer: "settlement", status: "pending", outcomeReference: null, paidAt: null,
      commissionAmountCents: 9_000, finalAmountCents: 9_000,
    };
    const renderTeacher = async () => {
      mocks.payoutFindFirst.mockResolvedValue(teacherRow);
      mocks.allocationFindMany.mockResolvedValue([]);
      return renderToStaticMarkup(await MerchantCoursePayoutDetailPage({ params: Promise.resolve({ id: "payout-current" }) }));
    };

    it("says it is before the payment fee and links to the month's settlement when the platform collected the month", async () => {
      const html = await renderTeacher();
      expect(mocks.settlementFindFirst).toHaveBeenCalledExactlyOnceWith({ where: { vendorId: "vendor-current", monthKey: "2026-07" }, select: { coursePromoterPayer: true } });
      expect(html).toContain(">隨商家月結撥款</h2>");
      expect(html).not.toContain("商家已自行收款");
      expect(html).toContain("這是講師分到的金額，還沒扣金流手續費。商家實際收到的撥款是整月銷售額扣掉金流手續費和學生分潤");
      expect(html).toContain('href="/billing/settlements#settlement-2026-07"');
      expect(html).toContain("2026-07 月結");
      // The amounts stay what the payout row says.
      expect(html).toContain("NT$90");
      expect(html).toContain("金額一致");
    });

    it("says there is no platform payout in a month the merchant collected itself (review MINOR-1)", async () => {
      mocks.settlementFindFirst.mockResolvedValue({ coursePromoterPayer: "merchant" });
      const html = await renderTeacher();
      expect(html).toContain("這個月由商家自己收款，平台沒有撥款，也不會從撥款扣學生分潤。");
      expect(html).toContain(">商家已自行收款</h2>");
      for (const text of ["隨商家月結撥款", "由平台付款", "待處理", "待匯款"]) expect(html).not.toContain(text);
      expect(html).not.toContain("還沒扣金流手續費");
      expect(html).not.toContain("/billing/settlements");
    });

    it("explains nothing for a month whose mode was not recorded", async () => {
      mocks.settlementFindFirst.mockResolvedValue({ coursePromoterPayer: null });
      const html = await renderTeacher();
      expect(html).not.toContain("還沒扣金流手續費");
      expect(html).not.toContain("商家自己收款");
    });

    it("keeps the month's name but no link while the billing module is off (review NIT-3)", async () => {
      mocks.requireVendorFinance.mockResolvedValue({ vendor: { id: "vendor-current", betaFeatureGrants: [] } });
      const html = await renderTeacher();
      expect(html).toContain("還沒扣金流手續費");
      expect(html).toContain("2026-07 月結");
      expect(html).not.toContain("/billing/settlements");
    });
  });

  it("does not query allocations for an invalid payout month", async () => {
    mocks.payoutFindFirst.mockResolvedValue({ ...payout, monthKey: "invalid-month" });

    const html = renderToStaticMarkup(await MerchantCoursePayoutDetailPage({ params: Promise.resolve({ id: "payout-current" }) }));

    expect(mocks.allocationFindMany).not.toHaveBeenCalled();
    expect(mocks.readCourseSharesOfMonth).not.toHaveBeenCalled();
    expect(mocks.ledgerGroupBy).not.toHaveBeenCalled();
    expect(mocks.ledgerFindMany).not.toHaveBeenCalled();
    expect(html).toContain("月份格式無效");
  });

  it("returns not found for a payout outside the current tenant", async () => {
    mocks.payoutFindFirst.mockResolvedValue(null);

    await expect(MerchantCoursePayoutDetailPage({ params: Promise.resolve({ id: "payout-other" }) })).rejects.toThrow("not-found");
    expect(mocks.allocationFindMany).not.toHaveBeenCalled();
  });

  it("uses the complete aggregate and warns when allocation display is truncated", async () => {
    mocks.payoutFindFirst.mockResolvedValue({ ...payout, commissionAmountCents: 25_100, finalAmountCents: 25_100 });
    mocks.allocationFindMany.mockResolvedValue(Array.from({ length: 251 }, (_, index) => ({
      ...allocations[0], id: `allocation-${index}`,
    })));
    mocks.readCourseSharesOfMonth.mockResolvedValue([{ recipientMembershipId: "recipient-f", recipientRole: "promoter", payer: "platform", amountCents: 25_100 }]);
    mocks.ledgerGroupBy.mockResolvedValue([]);
    mocks.ledgerFindMany.mockResolvedValue([]);

    const html = renderToStaticMarkup(await MerchantCoursePayoutDetailPage({ params: Promise.resolve({ id: "payout-current" }) }));

    expect(html).toContain("銷售超過 250 筆");
    expect(html).toContain("金額一致");
    expect(html).not.toContain("金額不一致");
  });
});
