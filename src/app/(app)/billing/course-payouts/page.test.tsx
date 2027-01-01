import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorFinance: vi.fn(),
  payoutFindMany: vi.fn(),
  payoutAggregate: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireVendorFinance: mocks.requireVendorFinance }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ coursePayout: { findMany: mocks.payoutFindMany, aggregate: mocks.payoutAggregate } }) }));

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
  mocks.requireVendorFinance.mockResolvedValue({ vendor: { id: "vendor-current" } });
  mocks.payoutFindMany.mockResolvedValue([payout]);
  mocks.payoutAggregate.mockResolvedValue({ _sum: { finalAmountCents: null } });
});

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
    expect(html).toContain("講師分潤還沒扣金流手續費");
    expect(html).toContain('href="/billing/settlements"');
  });

  it("says who pays each share, and never calls a teacher's or a merchant-paid share pending or paid (A22-06)", async () => {
    mocks.payoutFindMany.mockResolvedValue([
      { ...payout, id: "teacher", recipientRole: "content_owner", payer: "settlement", finalAmountCents: 90_000 },
      { ...payout, id: "byo-student", payer: "merchant", finalAmountCents: 12_300 },
      { ...payout, id: "old-row", recipientRole: null, payer: null, finalAmountCents: 45_600 },
    ]);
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
