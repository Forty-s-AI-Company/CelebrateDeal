import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorFinance: vi.fn(),
  settlementFindMany: vi.fn(),
  queryRaw: vi.fn(),
  planFeePrepaidReader: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireVendorFinance: mocks.requireVendorFinance }));
vi.mock("@/lib/plan-fee-month", () => ({ planFeePrepaidReader: mocks.planFeePrepaidReader }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({ settlement: { findMany: mocks.settlementFindMany }, $queryRaw: mocks.queryRaw }),
}));

import BillingSettlementsPage from "./page";

const currentVendor = { id: "vendor-current", name: "目前商家", betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"] };
const settlement = {
  id: "settlement-1",
  vendorId: currentVendor.id,
  monthKey: "2026-07",
  status: "locked",
  grossRevenueCents: 250000,
  monthlyFeeCents: 10000,
  overflowFeeCents: 2000,
  paymentServiceFeeCents: 1500,
  transactionServiceFeeCents: 1000,
  affiliateManagementFeeCents: 500,
  paymentGatewayFeeCents: 750,
  adjustmentAmountCents: -250,
  finalPayoutAmountCents: 234250,
  lockedAt: new Date("2026-08-01T00:00:00.000Z"),
  batchNumber: "PAYOUT-2026-07",
  payoutDate: new Date("2026-08-05T00:00:00.000Z"),
  payoutBatch: { batchNumber: "PAYOUT-2026-07", status: "exported" },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireVendorFinance.mockResolvedValue({ vendor: currentVendor });
  mocks.settlementFindMany.mockResolvedValue([settlement]);
  mocks.queryRaw.mockResolvedValue([]);
  mocks.planFeePrepaidReader.mockResolvedValue(() => false);
});

describe("/billing/settlements route", () => {
  it("loads only the current vendor settlements and renders the financial summary", async () => {
    const html = renderToStaticMarkup(await BillingSettlementsPage());

    expect(mocks.requireVendorFinance).toHaveBeenCalledExactlyOnceWith("/billing/settlements");
    expect(mocks.settlementFindMany).toHaveBeenCalledWith({
      where: { vendorId: currentVendor.id },
      orderBy: [{ monthKey: "desc" }],
      include: { payoutBatch: true },
    });
    expect(html).toContain("本期成交額");
    expect(html).toContain("平台費用");
    expect(html).toContain("預計撥款");
    expect(html).toContain("2026-07 月結");
    expect(html).toContain("PAYOUT-2026-07");
    expect(html).toContain("已鎖單");
    expect(html).toContain("已連結出款批次");
    expect(html).toContain("$2,343");
  });

  it("says that the plan checkout already collected the month's fee (A21-01)", async () => {
    await expect(BillingSettlementsPage().then(renderToStaticMarkup)).resolves.not.toContain("本月月費已在選方案時付清");
    mocks.planFeePrepaidReader.mockResolvedValue(({ monthKey }: { monthKey: string }) => monthKey === "2026-07");
    await expect(BillingSettlementsPage().then(renderToStaticMarkup)).resolves.toContain("本月月費已在選方案時付清。");
    expect(mocks.planFeePrepaidReader).toHaveBeenLastCalledWith(expect.any(Object), currentVendor.id);
  });

  it("says which payments of an earlier, locked month a settlement includes (A20-11)", async () => {
    await expect(BillingSettlementsPage().then(renderToStaticMarkup)).resolves.not.toContain("本期包含先前月份的付款");
    mocks.queryRaw.mockResolvedValue([
      { vendorId: currentVendor.id, settlementMonthKey: "2026-07", paidMonthKey: "2026-06", paymentCount: 2, grossAmountCents: BigInt(300_000), orderNumbers: ["LATE-1", "LATE-2"] },
      { vendorId: currentVendor.id, settlementMonthKey: "2026-08", paidMonthKey: "2026-06", paymentCount: 1, grossAmountCents: BigInt(10_000), orderNumbers: ["LATE-3"] },
    ]);

    const html = renderToStaticMarkup(await BillingSettlementsPage());

    expect(html).toContain("本期包含先前月份的付款");
    expect(html).toContain("2026-06 付款 2 筆，付款金額合計 NT$3,000；訂單編號：LATE-1、LATE-2");
    expect(html).not.toContain("LATE-3");
    expect(html).toContain("手續費與撥款");
    // Bound to the current vendor; the other two are the plan statuses that say who collected the month.
    expect(mocks.queryRaw.mock.lastCall?.slice(1).flatMap((value) => value?.values ?? [])).toEqual(["active", "ended", currentVendor.id]);
  });

  it("never speaks of a payout in a month the merchant collected itself (A20-11, review MAJOR-2)", async () => {
    mocks.queryRaw.mockResolvedValue([
      { vendorId: currentVendor.id, settlementMonthKey: "2026-07", paidMonthKey: "2026-06", paymentCount: 1, grossAmountCents: BigInt(300_000), orderNumbers: ["LATE-1"], platformCollects: false },
    ]);
    const html = renderToStaticMarkup(await BillingSettlementsPage());
    const note = html.slice(html.indexOf("本期包含先前月份的付款"), html.indexOf("LATE-1"));
    expect(note).toContain("這個月份由商家自行收款，款項不經過平台。");
    expect(note).not.toContain("撥款");
  });

  it("renders an explicit empty state when no settlement exists", async () => {
    mocks.settlementFindMany.mockResolvedValue([]);

    const html = renderToStaticMarkup(await BillingSettlementsPage());

    expect(html).toContain("尚無月結資料");
    expect(html).toContain("月結批次建立後");
    expect(html).not.toContain("本期成交額");
    expect(html).not.toContain("PAYOUT-2026-07");
  });
});
