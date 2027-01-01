import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorManager: vi.fn(),
  affiliateFindMany: vi.fn(),
  clickGroupBy: vi.fn(),
  ledgerAggregate: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireVendorManager: mocks.requireVendorManager }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    affiliate: { findMany: mocks.affiliateFindMany },
    affiliateClick: { groupBy: mocks.clickGroupBy },
    affiliateCommissionLedgerEntry: { aggregate: mocks.ledgerAggregate },
  }),
}));

import AffiliatesPage from "./page";

const render = async (deactivated: string) => renderToStaticMarkup(await AffiliatesPage({ searchParams: Promise.resolve({ deactivated }) }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireVendorManager.mockResolvedValue({ id: "vendor-1", enabledFeatureModules: ["affiliate_program", "tax_remuneration"] });
  mocks.affiliateFindMany.mockResolvedValue([
    { id: "affiliate-1", name: "合作夥伴", code: "PARTNER1", source: "社群", isActive: true, commissionRateBps: 1250, _count: { clicks: 10 } },
    { id: "affiliate-2", name: "停用夥伴", code: "PARTNER2", source: null, isActive: false, commissionRateBps: 800, _count: { clicks: 0 } },
  ]);
  mocks.clickGroupBy.mockResolvedValue([{ affiliateId: "affiliate-1", _count: { _all: 2 } }]);
});

describe("/affiliates route", () => {
  it("scopes partner and conversion queries and renders safe performance metrics", async () => {
    const html = renderToStaticMarkup(await AffiliatesPage({ searchParams: Promise.resolve({}) }));

    expect(mocks.requireVendorManager).toHaveBeenCalledExactlyOnceWith();
    expect(mocks.affiliateFindMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1" },
      orderBy: { createdAt: "desc" },
      include: { _count: { select: { clicks: true } } },
    });
    expect(mocks.clickGroupBy).toHaveBeenCalledWith({
      by: ["affiliateId"],
      where: { vendorId: "vendor-1", affiliateId: { in: ["affiliate-1", "affiliate-2"] }, convertedAt: { not: null } },
      _count: { _all: true },
    });
    expect(html).toContain("推廣夥伴");
    expect(html).toContain("合作夥伴");
    expect(html).toContain("PARTNER1");
    expect(html).toContain("2");
    expect(html).toContain("20%");
    expect(html).toContain("停用");
    expect(html).toContain("未設定");
  });

  it("says once what stops and what is still paid after a partner was switched off, from its own read", async () => {
    mocks.ledgerAggregate.mockResolvedValue({ _sum: { amountCents: 123_400 } });
    const html = await render("affiliate-2");
    expect(html).toContain(">停用夥伴的推廣資格已停用，之後付款的訂單不計佣金。已成立的 NT$1,234 會照常付款<");
    expect(html).toContain(">知道了<");
    expect(mocks.ledgerAggregate).toHaveBeenCalledWith(expect.objectContaining({
      where: { vendorId: "vendor-1", commission: { vendorId: "vendor-1", affiliateId: "affiliate-2", status: { in: ["pending", "approved", "locked"] } } },
    }));

    mocks.ledgerAggregate.mockResolvedValue({ _sum: { amountCents: null } });
    expect(await render("affiliate-2")).toContain(">停用夥伴的推廣資格已停用，之後付款的訂單不計佣金<");
  });

  it.each(["affiliate-1", "another-merchants-partner", ""])("shows no dialog for %j: still active, not this merchant's, or not named", async (id) => {
    expect(await render(id)).not.toContain("alertdialog");
    expect(mocks.ledgerAggregate).not.toHaveBeenCalled();
  });

  it("renders the empty state when the vendor has no partners", async () => {
    mocks.affiliateFindMany.mockResolvedValue([]);
    mocks.clickGroupBy.mockResolvedValue([]);

    const html = renderToStaticMarkup(await AffiliatesPage({ searchParams: Promise.resolve({}) }));

    expect(html).toContain("還沒有聯盟夥伴");
    expect(html).toContain("建立推廣碼後");
    expect(mocks.clickGroupBy).toHaveBeenCalledWith({
      by: ["affiliateId"],
      where: { vendorId: "vendor-1", affiliateId: { in: [] }, convertedAt: { not: null } },
      _count: { _all: true },
    });
  });
});
