import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorFinance: vi.fn(),
  invoiceFindMany: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireVendorFinance: mocks.requireVendorFinance }));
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

  it("shows an unset deadline as 未設定", async () => {
    mocks.invoiceFindMany.mockResolvedValue([{ ...invoice, dueAt: null }]);

    const html = renderToStaticMarkup(await BillingInvoicesPage());

    expect(html).toContain("未設定");
  });
});
