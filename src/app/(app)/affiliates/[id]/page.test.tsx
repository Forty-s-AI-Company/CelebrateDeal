import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorManager: vi.fn(),
  affiliateFindFirst: vi.fn(),
  ledgerAggregate: vi.fn(),
  notFound: vi.fn(() => { throw new Error("not-found"); }),
}));

vi.mock("@/lib/auth", () => ({ requireVendorManager: mocks.requireVendorManager }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ affiliate: { findFirst: mocks.affiliateFindFirst }, affiliateCommissionLedgerEntry: { aggregate: mocks.ledgerAggregate } }) }));
vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));

import AffiliateDetailPage from "./page";

const affiliate = {
  id: "affiliate-1",
  vendorId: "vendor-1",
  name: "合作夥伴",
  code: "PARTNER1",
  source: "社群",
  isActive: true,
  commissionRateBps: 1250,
  contactEmail: "partner@example.invalid",
  clicks: [
    { id: "click-1", landingPath: "/live/demo", createdAt: new Date("2026-08-01T00:00:00.000Z"), convertedAt: new Date("2026-08-02T00:00:00.000Z") },
    { id: "click-2", landingPath: "/live/demo", createdAt: new Date("2026-08-03T00:00:00.000Z"), convertedAt: null },
  ],
  commissions: [
    { id: "commission-1", orderNumber: "ORDER-SYNTHETIC", attributedAt: new Date("2026-08-02T00:00:00.000Z"), orderAmountCents: 10000, commissionBaseAmountCents: 10000, netReferenceAmountCents: 8600, commissionAmountCents: 1250, status: "approved" },
  ],
  payouts: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireVendorManager.mockResolvedValue({ id: "vendor-1", enabledFeatureModules: ["affiliate_program", "tax_remuneration"] });
  mocks.affiliateFindFirst.mockResolvedValue(affiliate);
});

describe("/affiliates/[id] route", () => {
  it("scopes the partner detail and renders conversion, commission and source states", async () => {
    const html = renderToStaticMarkup(await AffiliateDetailPage({ params: Promise.resolve({ id: affiliate.id }) }));

    expect(mocks.requireVendorManager).toHaveBeenCalledExactlyOnceWith();
    expect(mocks.affiliateFindFirst).toHaveBeenCalledWith({
      where: { id: affiliate.id, vendorId: "vendor-1" },
      include: {
        clicks: { orderBy: { createdAt: "desc" }, take: 20 },
        commissions: { orderBy: { attributedAt: "desc" }, take: 20 },
        payouts: { orderBy: { createdAt: "desc" }, take: 10 },
      },
    });
    expect(html).toContain("合作夥伴");
    expect(html).toContain("50%");
    expect(html).toContain("累計佣金");
    expect(html).toContain("分潤基礎金額");
    expect(html).toContain("參考淨額");
    expect(html).toContain("$13");
    expect(html).toContain("ORDER-SYNTHETIC");
    expect(html).toContain("已轉換");
    expect(html).toContain("未轉換");
  });

  it("keeps the unpaid commission visible once the partner is switched off (A21-04)", async () => {
    mocks.affiliateFindFirst.mockResolvedValue({ ...affiliate, isActive: false });
    mocks.ledgerAggregate.mockResolvedValue({ _sum: { amountCents: 123_400 } });

    const html = renderToStaticMarkup(await AffiliateDetailPage({ params: Promise.resolve({ id: affiliate.id }) }));

    expect(mocks.ledgerAggregate).toHaveBeenCalledWith(expect.objectContaining({
      where: { vendorId: "vendor-1", commission: { vendorId: "vendor-1", affiliateId: affiliate.id, status: { in: ["pending", "approved", "locked"] } } },
    }));
    expect(html).toContain("已停用，但仍未結清：這位夥伴還有 NT$1,234 佣金未付。");
  });

  it("fails closed through notFound for a missing or cross-tenant partner", async () => {
    mocks.affiliateFindFirst.mockResolvedValue(null);

    await expect(AffiliateDetailPage({ params: Promise.resolve({ id: "other-affiliate" }) })).rejects.toThrow("not-found");
    expect(mocks.notFound).toHaveBeenCalledOnce();
  });
});
