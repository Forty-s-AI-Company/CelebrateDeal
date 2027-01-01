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
import { splitNetPayable } from "@/lib/settlement-period";

/** Amounts of a month built the way billing.ts and settleNetPayable build them. */
function month(input: {
  salesCents: number; refundCents?: number; gatewayFeeCents?: number; platformFeeCents?: number;
  carriedInCents?: number; adjustmentCents?: number; courseShareCents?: number; merchantCollected?: boolean;
}) {
  const { salesCents, refundCents = 0, gatewayFeeCents = 0, platformFeeCents = 0, carriedInCents = 0, adjustmentCents = 0, courseShareCents = 0, merchantCollected = false } = input;
  const grossRevenueCents = salesCents - refundCents;
  const payoutableAmountCents = (merchantCollected ? 0 : grossRevenueCents - gatewayFeeCents - platformFeeCents) - courseShareCents + carriedInCents;
  return {
    ...settlement,
    grossRevenueCents,
    refundAmountCents: refundCents,
    paymentGatewayFeeCents: merchantCollected ? 0 : Math.max(0, gatewayFeeCents),
    transactionServiceFeeCents: Math.max(0, platformFeeCents),
    coursePromoterShareCents: courseShareCents,
    payoutableAmountCents,
    carriedInCents,
    adjustmentAmountCents: adjustmentCents,
    ...splitNetPayable(payoutableAmountCents, adjustmentCents),
  };
}

const cents = (text: string) => Math.round(Number(text.replace("NT$", "").replaceAll(",", "")) * 100);

/** The amounts a group shows, in order; the last one is its total. */
function groupAmounts(html: string, testId: string) {
  const start = html.indexOf(`data-testid="${testId}"`);
  const section = html.slice(start, html.indexOf("</dl>", start));
  return [...section.matchAll(/<dt[^>]*>([^<]*)<\/dt><dd[^>]*>([^<]*)<\/dd>/gu)].map((match) => [match[1], cents(match[2]!)] as const);
}

const currentVendor = { id: "vendor-current", name: "目前商家", betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"] };
const settlement = {
  id: "settlement-1",
  vendorId: currentVendor.id,
  monthKey: "2026-07",
  status: "locked",
  grossRevenueCents: 236250,
  refundAmountCents: 0,
  payoutableAmountCents: 234500,
  carriedInCents: 0,
  coursePromoterShareCents: 0,
  carriedOutCents: 0,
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

  it.each<[string, Parameters<typeof month>[0]]>([
    ["sales, a refund and both fees", { salesCents: 500_000, refundCents: 50_000, gatewayFeeCents: 14_000, platformFeeCents: 9_000 }],
    ["a carry from earlier months", { salesCents: 500_000, gatewayFeeCents: 14_000, carriedInCents: -30_000 }],
    ["refunds above sales, carried on", { salesCents: 100_000, refundCents: 300_000, gatewayFeeCents: 2_000, carriedInCents: -10_000 }],
    ["a carry larger than the sales", { salesCents: 100_000, carriedInCents: -400_000 }],
    ["a negative month with a positive adjustment", { salesCents: 100_000, refundCents: 300_000, adjustmentCents: 50_000 }],
    ["a positive adjustment", { salesCents: 500_000, adjustmentCents: 12_300 }],
    ["a negative adjustment", { salesCents: 500_000, carriedInCents: -100, adjustmentCents: -20_000 }],
    ["an adjustment larger than the month can take", { salesCents: 100_000, adjustmentCents: -300_000 }],
    ["a negative adjustment on a negative month", { salesCents: 0, refundCents: 80_000, adjustmentCents: -5_000 }],
    ["returned fees above the fees paid", { salesCents: 100_000, gatewayFeeCents: -3_000, platformFeeCents: -1_000 }],
    ["a merchant-collected month", { salesCents: 900_000, refundCents: 40_000, platformFeeCents: 9_000, carriedInCents: -20_000, merchantCollected: true }],
    ["students' course shares and returned fees", { salesCents: 500_000, gatewayFeeCents: -3_000, courseShareCents: 50_000 }],
    ["more course shares given back than taken", { salesCents: 100_000, refundCents: 300_000, courseShareCents: -20_000 }],
    ["a merchant-collected month that gets course shares back", { salesCents: 100_000, courseShareCents: -7_000, merchantCollected: true }],
    ["an empty month", { salesCents: 0 }],
  ])("shows payout rows that add up to the payout: %s", async (_name, input) => {
    const row = month(input);
    mocks.settlementFindMany.mockResolvedValue([row]);
    if (input.merchantCollected) {
      mocks.queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
        strings.join("").includes('FROM "Settlement"') ? [{ monthKey: row.monthKey, platformCollects: false }] : []);
    }

    const rows = groupAmounts(renderToStaticMarkup(await BillingSettlementsPage()), "settlement-payout-group");
    const [totalLabel, total] = rows.at(-1)!;

    expect(totalLabel).toBe("撥款金額");
    expect(total).toBe(row.finalPayoutAmountCents);
    expect(rows.slice(0, -1).reduce((sum, [, amount]) => sum + amount, 0)).toBe(total);
  });

  it("shows the students' course shares only in a month that has some (A22-06)", async () => {
    const payoutRows = async (courseShareCents: number) => {
      mocks.settlementFindMany.mockResolvedValue([month({ salesCents: 100_000, gatewayFeeCents: 3_000, courseShareCents })]);
      return Object.fromEntries(groupAmounts(renderToStaticMarkup(await BillingSettlementsPage()), "settlement-payout-group"));
    };
    await expect(payoutRows(10_000)).resolves.toMatchObject({ "學生分潤（平台代付）": -10_000, 撥款金額: 87_000 });
    await expect(payoutRows(-2_000)).resolves.toMatchObject({ 退回的學生分潤: 2_000, 撥款金額: 99_000 });
    expect(Object.keys(await payoutRows(-2_000))).not.toContain("學生分潤（平台代付）");
    expect(Object.keys(await payoutRows(0)).filter((label) => label.includes("學生分潤"))).toEqual([]);
  });

  it("explains a negative month, and keeps separately invoiced fees out of the payout", async () => {
    mocks.settlementFindMany.mockResolvedValue([month({ salesCents: 100_000, refundCents: 300_000, adjustmentCents: -5_000 })]);

    const html = renderToStaticMarkup(await BillingSettlementsPage());

    expect(Object.fromEntries(groupAmounts(html, "settlement-payout-group"))).toMatchObject({ 退款金額: -300_000, 調整金額: 0, 結轉至下一期扣抵: 200_000, 撥款金額: 0 });
    expect(html).toContain("待扣款 NT$2,000 結轉至下一期扣抵，本期不撥款。");
    expect(html).toContain("原本的調整是 -NT$50，超過本期可扣的金額，實際只計入 NT$0。");
    expect(Object.fromEntries(groupAmounts(html, "settlement-invoiced-group"))).toEqual({ 月費: 10_000, 超額用量: 2_000, 金流服務費: 1_500, 聯盟管理費: 500, 合計: 14_000 });
  });

  it("lists the monthly fee and overage only when the cancelled platform fees are 0 (A22-01)", async () => {
    mocks.settlementFindMany.mockResolvedValue([{
      ...month({ salesCents: 100_000, refundCents: 0, platformFeeCents: 0 }), paymentServiceFeeCents: 0, affiliateManagementFeeCents: 0,
    }]);

    const html = renderToStaticMarkup(await BillingSettlementsPage());

    expect(Object.fromEntries(groupAmounts(html, "settlement-invoiced-group"))).toEqual({ 月費: 10_000, 超額用量: 2_000, 合計: 12_000 });
    expect(html).not.toContain("交易服務費");
  });

  it("invoices the transaction fee, and takes no sales into the payout, when the merchant collected", async () => {
    mocks.settlementFindMany.mockResolvedValue([month({ salesCents: 900_000, platformFeeCents: 9_000, merchantCollected: true })]);
    mocks.queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join("").includes('FROM "Settlement"') ? [{ monthKey: "2026-07", platformCollects: false }] : []);

    const html = renderToStaticMarkup(await BillingSettlementsPage());

    expect(groupAmounts(html, "settlement-payout-group").map(([label]) => label)).toEqual(["上期負餘額扣抵", "調整金額", "結轉至下一期扣抵", "撥款金額"]);
    expect(Object.fromEntries(groupAmounts(html, "settlement-invoiced-group"))).toMatchObject({ 交易服務費: 9_000 });
    expect(html).toContain("款項不經過平台。成交額 NT$9,000、退款金額 NT$0 僅供參考");
    // Read with the current vendor's id only.
    const read = mocks.queryRaw.mock.calls.find(([strings]) => (strings as TemplateStringsArray).join("").includes('FROM "Settlement"'))!;
    expect(read.slice(1).flatMap((value) => value?.values ?? [value])).toContain(currentVendor.id);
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
