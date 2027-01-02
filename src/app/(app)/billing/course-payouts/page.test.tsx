import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorFinance: vi.fn(),
  payoutFindMany: vi.fn(),
  payoutAggregate: vi.fn(),
  settlementFindMany: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireVendorFinance: mocks.requireVendorFinance }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ coursePayout: { findMany: mocks.payoutFindMany, aggregate: mocks.payoutAggregate }, settlement: { findMany: mocks.settlementFindMany } }) }));

import MerchantCoursePayoutsPage from "./page";

const payout = {
  id: "payout-current",
  vendorId: "vendor-current",
  recipientMembershipId: "recipient-f",
  monthKey: "2026-07",
  recipientRole: "promoter",
  payer: "platform",
  commissionAmountCents: 500,
  adjustmentAmountCents: -100,
  finalAmountCents: 400,
  grossSalesAmountCents: 10_000,
  netReferenceAmountCents: 8_600,
  status: "pending",
  outcomeReference: null,
  outcomeReason: null,
  createdAt: new Date("2026-08-01T00:00:00.000Z"),
  recipient: { vendorMember: { user: { name: "課程推廣者 F" } } },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireVendorFinance.mockResolvedValue({ vendor: { id: "vendor-current", betaFeatureGrants: ["billing"] } });
  mocks.payoutFindMany.mockResolvedValue([payout]);
  mocks.payoutAggregate.mockResolvedValue({ _sum: { finalAmountCents: null } });
  mocks.settlementFindMany.mockResolvedValue([]);
});

const teacher = { ...payout, id: "teacher-row", recipientRole: "content_owner", payer: "settlement", finalAmountCents: 630_000, recipient: { vendorMember: { user: { name: "合成講師" } } } };

describe("/billing/course-payouts", () => {
  it("requires merchant finance access and scopes the list to the current vendor", async () => {
    await MerchantCoursePayoutsPage();

    expect(mocks.requireVendorFinance).toHaveBeenCalledExactlyOnceWith("/billing/course-payouts");
    expect(mocks.payoutFindMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-current" },
      orderBy: [{ monthKey: "desc" }, { createdAt: "desc" }],
      take: 100,
      include: {
        recipient: {
          include: { vendorMember: { include: { user: { select: { name: true } } } } },
        },
      },
    });
  });

  it("renders gross, payable and a tenant-owned ledger link without mutation controls", async () => {
    const html = renderToStaticMarkup(await MerchantCoursePayoutsPage());

    expect(html).toContain("課程推廣者 F");
    expect(html).toContain("學生");
    expect(html).toContain("銷售總額");
    expect(html).toContain("$100");
    expect(html).toContain("$4");
    expect(html).toContain('href="/billing/course-payouts/payout-current"');
    expect(html).toContain("由平台付款");
    expect(html).toContain("待處理");
    expect(html).not.toContain("記錄已付款");
    expect(html).not.toContain("記錄作廢");
    expect(html).not.toContain("<form");
  });

  it("fits the key columns on a desktop without sideways scrolling and stacks each row as a card on a phone (A23)", async () => {
    const html = renderToStaticMarkup(await MerchantCoursePayoutsPage());
    const headers = [...html.matchAll(/<th[^>]*>([^<]*)<\/th>/gu)].map((match) => match[1]);

    expect(headers).toEqual(["月份", "收款人", "銷售總額", "分潤金額", "狀態", "明細"]);
    expect(html).not.toMatch(/min-w-\[/u);
    expect(html).not.toContain("overflow-x-auto");
    expect(html).toContain("lg:table-header-group");
    expect(html).toMatch(/<th class="hidden[^"]*xl:table-cell">銷售總額<\/th>/u);
    // The reference net moved to the detail page, where it is explained.
    expect(html).not.toContain("參考淨額");
    // On a phone each row says what its month and gross figures are.
    expect(html).toContain("lg:hidden\">月份</span>");
    expect(html).toContain("lg:hidden\">銷售總額</span>");
    // A student's row only: nothing about the teacher's share or the merchant payout.
    expect(mocks.settlementFindMany).not.toHaveBeenCalled();
    expect(html).not.toContain("講師分潤還沒扣金流手續費");
  });

  it("explains the teacher's share against the payout only for months the platform collected (A23 review MINOR-1, NIT-3)", async () => {
    mocks.payoutFindMany.mockResolvedValue([teacher, payout]);
    mocks.settlementFindMany.mockResolvedValue([{ monthKey: "2026-07" }]);
    const html = renderToStaticMarkup(await MerchantCoursePayoutsPage());
    // The month's mode comes from this merchant's own settlement rows.
    expect(mocks.settlementFindMany).toHaveBeenCalledExactlyOnceWith({
      where: { vendorId: "vendor-current", monthKey: { in: ["2026-07"] }, coursePromoterPayer: "platform" },
      select: { monthKey: true },
    });
    expect(html).toContain("平台代收款的月份，講師分潤還沒扣金流手續費；商家實際收到的撥款是銷售額扣掉金流手續費和學生分潤");
    expect(html).toContain('href="/billing/settlements"');

    // A merchant-collected month has no payout to explain.
    mocks.settlementFindMany.mockResolvedValue([]);
    expect(renderToStaticMarkup(await MerchantCoursePayoutsPage())).not.toContain("講師分潤還沒扣金流手續費");

    // With the billing module off the settlements page is a 404: the name stays, the link goes.
    mocks.settlementFindMany.mockResolvedValue([{ monthKey: "2026-07" }]);
    mocks.requireVendorFinance.mockResolvedValue({ vendor: { id: "vendor-current", betaFeatureGrants: [] } });
    const noBilling = renderToStaticMarkup(await MerchantCoursePayoutsPage());
    expect(noBilling).toContain("講師分潤還沒扣金流手續費");
    expect(noBilling).not.toContain("/billing/settlements");
  });

  it("names the amount and status on a phone card and each ledger link for screen readers (A23 review NIT-1/2)", async () => {
    mocks.payoutFindMany.mockResolvedValue([teacher, payout]);
    const html = renderToStaticMarkup(await MerchantCoursePayoutsPage());
    expect(html).toContain('<span class="sr-only lg:hidden">分潤金額：</span>');
    expect(html).toContain('<span class="sr-only lg:hidden">狀態：</span>');
    expect(html).toContain('查看帳目<span class="sr-only">：2026-07 合成講師</span>');
    expect(html).toContain('查看帳目<span class="sr-only">：2026-07 課程推廣者 F</span>');
  });

  it("says the merchant already collected a teacher's month it took itself, month by month (A23)", async () => {
    mocks.payoutFindMany.mockResolvedValue([teacher]);
    const html = renderToStaticMarkup(await MerchantCoursePayoutsPage());
    expect(html).toContain('<span class="text-slate-700">商家已自行收款</span>');
    for (const text of ["隨商家月結撥款", "由平台付款", "待處理", "待匯款"]) expect(html).not.toContain(text);

    mocks.payoutFindMany.mockResolvedValue([teacher, { ...teacher, id: "teacher-byo", monthKey: "2026-06" }]);
    mocks.settlementFindMany.mockResolvedValue([{ monthKey: "2026-07" }]);
    const mixed = renderToStaticMarkup(await MerchantCoursePayoutsPage());
    const states = [...mixed.matchAll(/<span class="text-slate-700">([^<]*)<\/span>/gu)].map((match) => match[1]);
    expect(states).toEqual(["隨商家月結撥款", "商家已自行收款"]);
  });

  it("says who pays each share, and never calls a teacher's or a merchant-paid share pending or paid (A22-06)", async () => {
    mocks.payoutFindMany.mockResolvedValue([
      { ...payout, id: "teacher", recipientRole: "content_owner", payer: "settlement", finalAmountCents: 90_000 },
      { ...payout, id: "byo-student", payer: "merchant", finalAmountCents: 12_300 },
      { ...payout, id: "old-row", recipientRole: null, payer: null, finalAmountCents: 45_600 },
    ]);
    mocks.settlementFindMany.mockResolvedValue([{ monthKey: "2026-07" }]);
    mocks.payoutAggregate.mockImplementation(async ({ where }: { where: { payer: string; status?: string } }) => ({ _sum: { finalAmountCents: where.payer === "merchant" ? 12_300 : null } }));
    const html = renderToStaticMarkup(await MerchantCoursePayoutsPage());
    expect(mocks.payoutAggregate).toHaveBeenCalledWith({ where: { vendorId: "vendor-current", recipientRole: "promoter", payer: "platform", status: "pending" }, _sum: { finalAmountCents: true } });
    expect(mocks.payoutAggregate).toHaveBeenCalledWith({ where: { vendorId: "vendor-current", recipientRole: "promoter", payer: "merchant" }, _sum: { finalAmountCents: true } });
    expect(html).toContain("隨商家月結撥款");
    expect(html).toContain("由商家付款");
    expect(html).not.toContain("待處理");
    expect(html).not.toContain("已付款");
    expect(html).toMatch(/學生分潤，平台待付<\/p><p[^>]*>NT\$0</u);
    expect(html).toMatch(/學生分潤累計，由商家付款<\/p><p[^>]*>NT\$123</u);
  });
});
