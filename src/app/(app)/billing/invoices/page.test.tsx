import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorFinance: vi.fn(),
  invoiceFindMany: vi.fn(),
  planFeePrepaidReader: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireVendorFinance: mocks.requireVendorFinance }));
vi.mock("@/lib/plan-fee-month", () => ({ planFeePrepaidReader: mocks.planFeePrepaidReader }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({ invoice: { findMany: mocks.invoiceFindMany } }),
}));

import BillingInvoicesPage from "./page";

const invoice = {
  id: "invoice-current",
  vendorId: "vendor-current",
  invoiceNumber: "CD-2026-07-0001",
  invoiceType: "monthly",
  monthKey: "2026-07",
  monthlyFeeCents: 10000,
  overflowFeeCents: 0,
  paymentServiceFeeCents: 0,
  transactionServiceFeeCents: 0,
  affiliateManagementFeeCents: 0,
  subtotalCents: 10000,
  taxCents: 0,
  totalCents: 10000,
  status: "issued",
  // Payment deadline 12 August: 00:00 UTC is 08:00 on the same day in Taiwan.
  dueAt: new Date("2026-08-12T00:00:00.000Z"),
  paidAt: null,
  createdAt: new Date("2026-08-05T17:22:00.000Z"),
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireVendorFinance.mockResolvedValue({
    vendor: { betaFeatureGrants: ["billing"], id: "vendor-current", name: "賀成交測試商店" },
  });
  mocks.invoiceFindMany.mockResolvedValue([invoice]);
  mocks.planFeePrepaidReader.mockResolvedValue(() => false);
});

describe("/billing/invoices route", () => {
  it("lists only the current vendor's invoices and shows the payment deadline as a date", async () => {
    const html = renderToStaticMarkup(await BillingInvoicesPage());

    expect(mocks.invoiceFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { vendorId: "vendor-current" } }));
    expect(html).toContain("繳費期限");
    expect(html).toContain("2026年8月12日");
    expect(html).not.toContain("2026年8月12日 上午8:00");
    expect(html).not.toMatch(/2026年8月12日\s*[上下]午/);
  });

  it("lists a void invoice without adding it up, and explains a prepaid month (A21-01)", async () => {
    mocks.planFeePrepaidReader.mockResolvedValue(({ monthKey }: { monthKey: string }) => monthKey === "2026-06");
    mocks.invoiceFindMany.mockResolvedValue([invoice, { ...invoice, id: "void", status: "void", totalCents: 77_700 }, { ...invoice, id: "prepaid", monthKey: "2026-06", monthlyFeeCents: 0 }]);

    const html = renderToStaticMarkup(await BillingInvoicesPage());

    expect(html).toContain("已作廢");
    expect(html).toMatch(/累計帳單金額<\/p><p[^>]*>NT\$200</u);
    expect(html.match(/本月月費已在選方案時付清。/gu)).toHaveLength(1);
    expect(mocks.planFeePrepaidReader).toHaveBeenCalledWith(expect.any(Object), "vendor-current");
  });

  it("says what to do about an overdue invoice, and only for one with an amount", async () => {
    mocks.invoiceFindMany.mockResolvedValue([
      { ...invoice, status: "overdue" },
      { ...invoice, id: "zero", status: "overdue", totalCents: 0 },
      { ...invoice, id: "open" },
    ]);

    const html = renderToStaticMarkup(await BillingInvoicesPage());

    expect(html.match(/已超過繳費期限，帳單仍可付款，請打開帳單盡快繳清。/gu)).toHaveLength(1);
    // One link per invoice: the phone layout restyles the same rows.
    expect(html.match(/href="\/billing\/invoices\/invoice-current"/gu)).toHaveLength(1);
  });

  it("has columns for the cancelled fees only while an older invoice has them (A22-01)", async () => {
    const current = renderToStaticMarkup(await BillingInvoicesPage());
    expect(current).not.toContain("金流 / 交易");
    expect(current).not.toContain("聯盟管理");
    expect(current.match(/<th /gu)).toHaveLength(current.match(/<td /gu)!.length);

    mocks.invoiceFindMany.mockResolvedValue([invoice, { ...invoice, id: "older", paymentServiceFeeCents: 49_900, transactionServiceFeeCents: 100, affiliateManagementFeeCents: 99_000 }]);
    const older = renderToStaticMarkup(await BillingInvoicesPage());
    expect(older).toContain("金流 / 交易");
    expect(older).toContain("NT$500<");
    expect(older).toContain("聯盟管理");
    expect(older).toContain("NT$990<");
    expect(older.match(/<th /gu)!.length * 2).toBe(older.match(/<td /gu)!.length);
  });

  it("shows an unset deadline as 未設定", async () => {
    mocks.invoiceFindMany.mockResolvedValue([{ ...invoice, dueAt: null }]);

    const html = renderToStaticMarkup(await BillingInvoicesPage());

    expect(html).toContain("未設定");
  });
});
