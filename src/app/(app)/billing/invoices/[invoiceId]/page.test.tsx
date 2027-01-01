import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorFinance: vi.fn(),
  invoiceFindFirst: vi.fn(),
  paymentTransactionFindFirst: vi.fn(),
  webhookEventFindFirst: vi.fn(),
  getCsrfToken: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("not-found");
  }),
}));

vi.mock("@/lib/auth", () => ({ requireVendorFinance: mocks.requireVendorFinance }));
vi.mock("@/lib/csrf", () => ({ getCsrfToken: mocks.getCsrfToken }));
vi.mock("@/lib/plan-fee-month", () => ({ planFeePrepaidReader: async () => () => true }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    invoice: { findFirst: mocks.invoiceFindFirst },
    paymentTransaction: { findFirst: mocks.paymentTransactionFindFirst },
    webhookEvent: { findFirst: mocks.webhookEventFindFirst },
  }),
}));
// PayUni is configured: it can be asked about an old checkout.
vi.mock("@/lib/payment-pending-reconciliation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payment-pending-reconciliation")>()),
  pendingPaymentReconcileAdapter: () => ({ id: "payuni" }),
}));
vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));

import InvoiceDetailPage from "./page";

const invoice = {
  id: "invoice-current",
  vendorId: "vendor-current",
  invoiceNumber: "INV-2026-07-001",
  monthKey: "2026-07",
  monthlyFeeCents: 10000,
  overflowFeeCents: 2500,
  paymentServiceFeeCents: 300,
  transactionServiceFeeCents: 400,
  affiliateManagementFeeCents: 500,
  subtotalCents: 13700,
  taxCents: 685,
  totalCents: 14385,
  status: "paid",
  dueAt: new Date("2026-07-10T00:00:00.000Z"),
  paidAt: new Date("2026-07-08T00:00:00.000Z"),
  createdAt: new Date("2026-07-01T00:00:00.000Z"),
  providerTradeNo: "must-not-render",
  HashInfo: "must-not-render",
};

/** The payment that owns the invoice's checkout key while its payment page is still being created. */
const pendingCheckout = (overrides: Record<string, unknown> = {}) => ({
  providerName: "payuni", paymentMode: "platform", createdAt: new Date(), grossAmountCents: invoice.totalCents,
  metadata: { billingPurpose: "invoice_payment", invoiceId: invoice.id }, ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireVendorFinance.mockResolvedValue({
    vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-current", name: "賀成交測試商店" },
  });
  mocks.invoiceFindFirst.mockResolvedValue(invoice);
  mocks.paymentTransactionFindFirst.mockResolvedValue(null);
  mocks.webhookEventFindFirst.mockResolvedValue(null);
  mocks.getCsrfToken.mockResolvedValue("test-csrf-token");
});

describe("/billing/invoices/[invoiceId] route", () => {
  it("loads a tenant-scoped paid invoice and renders a printable receipt", async () => {
    const html = renderToStaticMarkup(await InvoiceDetailPage({
      params: Promise.resolve({ invoiceId: invoice.id }),
    }));

    expect(mocks.requireVendorFinance).toHaveBeenCalledExactlyOnceWith("/billing/invoices");
    expect(mocks.invoiceFindFirst).toHaveBeenCalledWith({
      where: { id: invoice.id, vendorId: "vendor-current" },
    });
    expect(html).toContain("付款收據");
    expect(html).toContain("已付款");
    expect(html).toContain("賀成交測試商店");
    expect(html).toContain(invoice.invoiceNumber);
    expect(html).toContain("平台月費");
    expect(html).toContain("超額用量費");
    expect(html).toContain("金流服務費");
    expect(html).toContain("交易服務費");
    expect(html).toContain("聯盟結算管理費");
    expect(html).toContain("繳費期限");
    // The deadline is shown as a Taiwan date only; created/paid times keep their time.
    expect(html).toContain("2026年7月10日");
    expect(html).not.toContain("2026年7月10日 上午8:00");
    expect(html).toContain("2026年7月8日 上午8:00");
    expect(html).toContain("小計");
    expect(html).toContain("稅額");
    expect(html).toContain("總額");
    expect(html).toContain("列印／另存 PDF");
    expect(html).toContain('href="/billing/invoices"');
    expect(html).toContain("不是財政部電子發票");
    expect(html).not.toContain("must-not-render");
  });

  it("does not list a cancelled platform fee that is 0 (A22-01)", async () => {
    mocks.invoiceFindFirst.mockResolvedValue({ ...invoice, overflowFeeCents: 0, paymentServiceFeeCents: 0, transactionServiceFeeCents: 0, affiliateManagementFeeCents: 0 });

    const html = renderToStaticMarkup(await InvoiceDetailPage({ params: Promise.resolve({ invoiceId: invoice.id }) }));

    expect(html).toContain("平台月費");
    expect(html).toContain("超額用量費");
    for (const label of ["金流服務費", "交易服務費", "聯盟結算管理費"]) expect(html).not.toContain(label);
  });

  it.each([
    ["issued", "帳單明細", "待付款"],
    ["overdue", "帳單明細", "已逾期"],
    ["draft", "帳單明細", "草稿"],
  ])("localizes the %s state without calling it a paid receipt", async (status, title, label) => {
    mocks.invoiceFindFirst.mockResolvedValue({ ...invoice, status, paidAt: null });

    const html = renderToStaticMarkup(await InvoiceDetailPage({
      params: Promise.resolve({ invoiceId: invoice.id }),
    }));

    expect(html).toContain(title);
    expect(html).toContain(label);
    expect(html).toContain("尚未付款");
    expect(html.includes("已超過繳費期限，帳單仍可付款，請在這裡盡快繳清。")).toBe(status === "overdue");
  });

  it("explains a month whose fee the plan checkout collected, and a void invoice that needs no payment (A21-01)", async () => {
    const render = async (data: object) => {
      mocks.invoiceFindFirst.mockResolvedValue({ ...invoice, ...data });
      return renderToStaticMarkup(await InvoiceDetailPage({ params: Promise.resolve({ invoiceId: invoice.id }) }));
    };
    const charged = await render({ status: "issued", paidAt: null });
    expect(charged).not.toContain("本月月費已在選方案時付清");
    expect(charged).not.toContain("已作廢");
    await expect(render({ status: "issued", paidAt: null, monthlyFeeCents: 0 })).resolves.toContain("本月月費已在選方案時付清。");

    const voided = await render({ status: "void", paidAt: null });
    expect(voided).toContain("這張帳單已作廢，不用付款");
    expect(voided).not.toContain("建立付款交易");
  });

  it("offers no second payment while a collected one needs platform finance (A21-02)", async () => {
    mocks.invoiceFindFirst.mockResolvedValue({ ...invoice, status: "issued", paidAt: null });
    const render = async (query = {}) => renderToStaticMarkup(await InvoiceDetailPage({ params: Promise.resolve({ invoiceId: invoice.id }), searchParams: Promise.resolve(query) }));
    expect(await render()).toContain("建立付款交易");

    mocks.webhookEventFindFirst.mockResolvedValue({ id: "work-item" });
    const html = await render({ status: "paid" });

    expect(html).toContain("需要平台處理");
    expect(html).not.toContain("建立付款交易");
    expect(html).not.toContain("已更新為已付款");
    expect(mocks.webhookEventFindFirst).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ vendorId: "vendor-current", payload: { path: ["reconciliation", "invoiceId"], equals: invoice.id } }),
    }));
  });

  it.each([
    ["confirming", "上一筆付款還在確認中"],
    ["manual_review", "正在由平台人工確認"],
    ["query_failed", "目前無法向金流確認上一筆付款的結果"],
  ])("explains error=%s", async (error, message) => {
    mocks.invoiceFindFirst.mockResolvedValue({ ...invoice, status: "issued", paidAt: null });
    const html = renderToStaticMarkup(await InvoiceDetailPage({ params: Promise.resolve({ invoiceId: invoice.id }), searchParams: Promise.resolve({ error }) }));
    expect(html).toContain(message);
  });

  it("renders only a tenant-scoped, allowlisted provider checkout snapshot", async () => {
    mocks.invoiceFindFirst.mockResolvedValue({ ...invoice, status: "issued", paidAt: null });
    mocks.paymentTransactionFindFirst.mockResolvedValue({
      id: "transaction-invoice-checkout",
      metadata: {
        billingPurpose: "invoice_payment",
        invoiceId: invoice.id,
        checkoutSession: {
          provider: "payuni",
          mode: "form_post",
          formAction: "https://sandbox-api.payuni.com.tw/api/upp",
          formPayload: {
            MerID: "synthetic-merchant",
            Version: "2.0",
            EncryptInfo: "synthetic-encrypted",
            HashInfo: "synthetic-hash",
          },
          nextAction: "submit_payuni_upp_form",
        },
      },
    });

    const html = renderToStaticMarkup(await InvoiceDetailPage({
      params: Promise.resolve({ invoiceId: invoice.id }),
      searchParams: Promise.resolve({ status: "checkout", transactionId: "transaction-invoice-checkout" }),
    }));

    expect(mocks.paymentTransactionFindFirst).toHaveBeenCalledWith({
      where: {
        id: "transaction-invoice-checkout",
        vendorId: "vendor-current",
        paymentMode: "platform",
        status: "pending",
      },
      select: { id: true, metadata: true },
    });
    expect(html).toContain("前往安全付款頁");
    expect(html).toContain('action="https://sandbox-api.payuni.com.tw/api/upp"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('aria-disabled="false"');
    expect(html).toContain('name="MerID" value="synthetic-merchant"');
    expect(html).not.toContain("providerTradeNo");
  });

  it("fails closed when redirect checkout metadata contains a non-allowlisted URL", async () => {
    mocks.invoiceFindFirst.mockResolvedValue({ ...invoice, status: "issued", paidAt: null });
    mocks.paymentTransactionFindFirst.mockResolvedValue({
      id: "transaction-unsafe-redirect",
      metadata: {
        billingPurpose: "invoice_payment",
        invoiceId: invoice.id,
        checkoutSession: {
          provider: "payuni",
          mode: "redirect",
          checkoutUrl: "javascript:alert(1)",
          nextAction: "redirect_to_provider",
        },
      },
    });

    const html = renderToStaticMarkup(await InvoiceDetailPage({
      params: Promise.resolve({ invoiceId: invoice.id }),
      searchParams: Promise.resolve({ status: "checkout", transactionId: "transaction-unsafe-redirect" }),
    }));

    expect(html).not.toContain("javascript:alert(1)");
    expect(html).not.toContain("前往安全付款頁");
  });

  it("explains a provider without an external payment page in plain words (A20-10)", async () => {
    mocks.invoiceFindFirst.mockResolvedValue({ ...invoice, status: "issued", paidAt: null });
    mocks.paymentTransactionFindFirst.mockResolvedValue({
      id: "transaction-manual",
      metadata: { billingPurpose: "invoice_payment", invoiceId: invoice.id, checkoutSession: { provider: "demo", mode: "manual", nextAction: "await_manual_confirmation" } },
    });

    const html = renderToStaticMarkup(await InvoiceDetailPage({
      params: Promise.resolve({ invoiceId: invoice.id }),
      searchParams: Promise.resolve({ status: "checkout", transactionId: "transaction-manual" }),
    }));

    expect(html).toContain("目前的付款服務還沒有提供外部付款頁面");
    expect(html).not.toContain("adapter");
  });

  it("does not expose a stale pending checkout after the invoice is no longer payable", async () => {
    mocks.paymentTransactionFindFirst.mockResolvedValue({
      id: "transaction-stale-checkout",
      metadata: {
        billingPurpose: "invoice_payment",
        invoiceId: invoice.id,
        checkoutSession: {
          provider: "payuni",
          mode: "redirect",
          checkoutUrl: "https://sandbox-api.payuni.com.tw/api/upp",
          nextAction: "redirect_to_provider",
        },
      },
    });

    const html = renderToStaticMarkup(await InvoiceDetailPage({
      params: Promise.resolve({ invoiceId: invoice.id }),
      searchParams: Promise.resolve({ status: "checkout", transactionId: "transaction-stale-checkout" }),
    }));

    expect(mocks.paymentTransactionFindFirst).not.toHaveBeenCalled();
    expect(html).not.toContain("前往安全付款頁");
    expect(html).not.toContain("付款交易已建立");
  });

  it("does not trust a paid query parameter when the invoice is still unpaid", async () => {
    mocks.invoiceFindFirst.mockResolvedValue({ ...invoice, status: "issued", paidAt: null });

    const html = renderToStaticMarkup(await InvoiceDetailPage({
      params: Promise.resolve({ invoiceId: invoice.id }),
      searchParams: Promise.resolve({ status: "paid" }),
    }));

    expect(html).toContain("待付款");
    expect(html).not.toContain("已收到付款通知");
  });

  it("fails closed in the checkout-in-progress state without offering a duplicate checkout", async () => {
    mocks.invoiceFindFirst.mockResolvedValue({ ...invoice, status: "issued", paidAt: null });
    mocks.paymentTransactionFindFirst.mockResolvedValue(pendingCheckout());

    const html = renderToStaticMarkup(await InvoiceDetailPage({
      params: Promise.resolve({ invoiceId: invoice.id }),
      searchParams: Promise.resolve({ error: "checkout_in_progress" }),
    }));

    expect(html).toContain("付款交易正在建立中。請等幾分鐘，再回帳單列表重新打開這張帳單。");
    expect(html).toMatch(/<a [^>]*href="\/billing\/invoices"[^>]*>(?:(?!<\/a>)[\s\S])*返回帳單列表<\/a>/u);
    expect(html).not.toContain("建立付款交易");
    expect(mocks.paymentTransactionFindFirst).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { vendorId: "vendor-current", checkoutIdempotencyKey: `invoice-payment:v1:vendor-current:${invoice.id}`, status: "pending" },
    }));
  });

  it.each([
    ["the payment is no longer pending", () => null],
    ["its payment page was stored", () => pendingCheckout({ metadata: { ...pendingCheckout().metadata, checkoutSession: { provider: "payuni", mode: "form_post", nextAction: "submit_form" } } })],
    ["PayUni can be asked about it by now", () => pendingCheckout({ createdAt: new Date(Date.now() - 16 * 60_000) })],
  ])("offers the payment again on the same address once %s (A21-16)", async (_label, payment) => {
    mocks.invoiceFindFirst.mockResolvedValue({ ...invoice, status: "issued", paidAt: null });
    mocks.paymentTransactionFindFirst.mockResolvedValue(payment());

    const html = renderToStaticMarkup(await InvoiceDetailPage({
      params: Promise.resolve({ invoiceId: invoice.id }),
      searchParams: Promise.resolve({ error: "checkout_in_progress" }),
    }));

    expect(html).toContain("建立付款交易");
    expect(html).not.toContain("付款交易正在建立中");
  });

  it("tells the merchant a refunded invoice needs no payment (A21-16)", async () => {
    const note = "這張帳單的款項已由平台退款，不需要再付款。如有疑問請聯絡客服。";
    const page = async () => renderToStaticMarkup(await InvoiceDetailPage({ params: Promise.resolve({ invoiceId: invoice.id }) }));
    await expect(page()).resolves.not.toContain(note);
    mocks.invoiceFindFirst.mockResolvedValue({ ...invoice, status: "refunded" });
    const html = await page();
    expect(html).toContain(note);
    expect(html).not.toContain("建立付款交易");
  });

  it("returns not found for a missing or cross-tenant invoice", async () => {
    mocks.invoiceFindFirst.mockResolvedValue(null);

    await expect(InvoiceDetailPage({
      params: Promise.resolve({ invoiceId: "invoice-other-vendor" }),
    })).rejects.toThrow("not-found");

    expect(mocks.invoiceFindFirst).toHaveBeenCalledWith({
      where: { id: "invoice-other-vendor", vendorId: "vendor-current" },
    });
    expect(mocks.notFound).toHaveBeenCalledOnce();
  });

  it("rejects an invalid oversized invoice identifier before querying", async () => {
    await expect(InvoiceDetailPage({
      params: Promise.resolve({ invoiceId: "x".repeat(65) }),
    })).rejects.toThrow("not-found");

    expect(mocks.invoiceFindFirst).not.toHaveBeenCalled();
  });
});
