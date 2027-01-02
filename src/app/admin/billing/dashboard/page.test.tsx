import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireFinanceAdmin: vi.fn(),
  findMany: vi.fn(),
  count: vi.fn(),
  queryRaw: vi.fn(),
  voided: vi.fn(),
}));

vi.mock("@/app/actions", () => ({ refundPaymentTransactionAction: vi.fn() }));
vi.mock("@/app/actions/admin-billing-actions", () => ({ retryWebhookEventAction: vi.fn() }));
vi.mock("@/app/actions/affiliate-actions", () => ({ voidAffiliateCommissionAction: vi.fn() }));
vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => <input type="hidden" name="_csrf" value="csrf-admin" /> }));
vi.mock("@/components/form-submit-button", () => ({
  FormSubmitButton: ({ children, className, pendingMessage, confirmMessage }: { children: React.ReactNode; className?: string; pendingMessage: string; confirmMessage?: string }) => <button className={className} type="submit" data-pending-message={pendingMessage} data-confirm-message={confirmMessage}>{children}</button>,
}));
vi.mock("@/components/billing/refund-result-notice", () => ({ RefundResultNotice: () => <div data-testid="refund-result-notice" /> }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    vendorSubscription: { findMany: mocks.findMany },
    settlement: { findMany: mocks.findMany },
    payoutItem: { count: mocks.count },
    paymentTransaction: { findMany: mocks.findMany },
    webhookEvent: { findMany: mocks.findMany, count: mocks.count },
    auditLog: { findMany: mocks.findMany },
    $queryRaw: mocks.queryRaw,
    affiliateCommission: { findFirst: mocks.voided },
  }),
}));

import AdminBillingDashboardPage from "./page";

const transaction = {
  id: "transaction-1",
  orderNumber: "ORDER-1",
  providerTradeNo: "PROVIDER-1",
  providerName: "payuni",
  status: "paid",
  occurredAt: new Date("2026-08-01T00:00:00.000Z"),
  refundedAmountCents: 0,
  grossAmountCents: 10000,
  vendor: { name: "示範商家" },
  _count: { refunds: 0 },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireFinanceAdmin.mockResolvedValue({ member: { id: "admin-1", role: "platform_admin" } });
  mocks.findMany
    .mockResolvedValueOnce([{ plan: { monthlyPriceCents: 9900 } }])
    .mockResolvedValueOnce([{ id: "settlement-unlocked", status: "reviewing", monthKey: "2026-08", finalPayoutAmountCents: 0, vendor: { name: "示範商家" } }])
    .mockResolvedValueOnce([{ id: "settlement-ready", status: "locked", monthKey: "2026-07", finalPayoutAmountCents: 8000, vendor: { name: "示範商家" } }])
    .mockResolvedValueOnce([transaction])
    .mockResolvedValueOnce([{ id: "webhook-1", provider: "payuni", eventId: "event-1", eventType: "payment.succeeded", status: "failed", errorMessage: "重試測試", nextRetryAt: null, createdAt: new Date("2026-08-01T00:00:00.000Z"), vendor: { name: "示範商家" } }])
    .mockResolvedValueOnce([{ id: "audit-1", action: "refund", targetType: "PaymentTransaction", targetId: "transaction-1", actorLabel: "admin", createdAt: new Date("2026-08-01T00:00:00.000Z") }]);
  mocks.count.mockResolvedValueOnce(2).mockResolvedValueOnce(1);
  mocks.queryRaw.mockResolvedValue([{ id: "commission-1", referralCode: "REF-1", monthKey: "2026-07", commissionAmountCents: 500, vendorName: "示範商家", affiliateName: "推廣夥伴", status: "approved" }]);
});

describe("/admin/billing/dashboard route", () => {
  it("renders finance summaries, refund controls, commission controls, webhooks and audits", async () => {
    const html = renderToStaticMarkup(await AdminBillingDashboardPage({ searchParams: Promise.resolve({}) }));

    expect(mocks.requireFinanceAdmin).toHaveBeenCalledExactlyOnceWith();
    expect(html).toContain("財務總覽");
    expect(html).toContain("$99");
    expect(html).toContain("示範商家");
    expect(html).toContain("ORDER-1");
    // A6: the 7-day quick list links to the full search and the pending refunds.
    expect(html).toContain('href="/admin/billing/refunds"');
    expect(html).toContain("搜尋全部訂單／看處理中退款");
    expect(html).toContain('data-testid="billing-refund-transaction-1"');
    // A6: the dashboard form returns to the dashboard after the refund.
    expect(html).toContain('name="returnTo" value="/admin/billing/dashboard"');
    // F-039: the refund month is set by the server, never posted by the form.
    expect(html).not.toContain('name="monthKey"');
    expect(html).toContain("退款計入完成當月的月結");
    expect(html).toContain('aria-label="退金流費"');
    expect(html).toContain('aria-label="退平台費"');
    expect(html).toContain('aria-label="退款原因"');
    expect(html).toContain("bg-orange-700");
    expect(html).toContain("推廣夥伴");
    expect(html).toContain("作廢佣金");
    expect(html).toContain("正在作廢聯盟佣金，請勿重複送出。");
    // The reason is required here as on the commission list.
    expect(html).toMatch(/<input required=""[^>]*aria-label="作廢「推廣夥伴」佣金的原因（必填）"[^>]*name="reason"/u);
    expect(html).toContain("確認作廢這筆聯盟佣金");
    // A20-10 (L4): the confirmation says whose commission and how much.
    for (const detail of ["推廣者：推廣夥伴", "商家：示範商家", "入帳月份：2026-07", "原始佣金：NT$5"]) expect(html).toContain(detail);
    // A20-07: the confirmation says what a void costs, and older commissions are reachable.
    expect(html).toContain("作廢等於不付這筆錢，推廣者不會收到這筆佣金");
    expect(html).toContain("不要為了讓商家的出款結案而作廢正常的佣金");
    expect(html).toContain('href="/admin/billing/affiliate-commissions"');
    expect(html).toContain("查看全部佣金");
    expect(html).toContain("event-1");
    // No database codes on screen: the provider, the event type and the audit target read as Chinese.
    expect(html).toContain(">統一金流 PAYUNi</td>");
    expect(html).toContain(">其他（payment.succeeded）</p>");
    expect(html).toContain("付款交易 · transaction-1");
    expect(html).not.toContain(">payuni<");
    expect(html).not.toContain("PaymentTransaction ·");
    expect(html).toContain(">重試</button>");
    expect(html).toContain("正在重新處理系統通知");
    expect(html).toContain("refund");
    expect(html).toContain('name="_csrf" value="csrf-admin"');
  });

  it("renders safely with empty operational collections", async () => {
    mocks.findMany.mockReset()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mocks.count.mockReset().mockResolvedValue(0);
    mocks.queryRaw.mockResolvedValue([]);

    const html = renderToStaticMarkup(await AdminBillingDashboardPage({ searchParams: Promise.resolve({}) }));

    expect(html).toContain("財務總覽");
    expect(html).toContain("每月固定月費");
    expect(html).not.toContain("billing-refund-");
    expect(html).not.toContain("Retry");
  });

  it("offers no void while a chargeback on the commission is unresolved", async () => {
    mocks.queryRaw.mockResolvedValue([{ id: "commission-1", referralCode: "REF-1", monthKey: "2026-07", commissionAmountCents: 500, vendorName: "示範商家", affiliateName: "推廣夥伴", status: "locked", hasOpenDispute: true }]);
    const html = renderToStaticMarkup(await AdminBillingDashboardPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("拒付處理中，暫時不能作廢");
    expect(html).not.toContain("作廢佣金");
  });

  // A17 MINOR-1: every ?error= code the dashboard's own actions return with.
  it.each([
    ["commission", "billing-dashboard-error-commission", "這筆聯盟佣金已作廢或找不到"],
    ["conflict", "billing-dashboard-error-conflict", "同時有其他出款或退款正在處理這筆聯盟佣金"],
    ["void_reason", "billing-dashboard-error-void-reason", "請填寫原因"],
    ["already_reversed", "billing-dashboard-error-already-reversed", "這筆已付款的聯盟佣金餘額已經是 0"],
    ["dispute_open", "billing-dashboard-error-dispute-open", "這筆聯盟佣金有尚未結案的拒付爭議，作廢沒有執行；請等爭議結案後再處理。"],
    ["webhook", "billing-dashboard-error-webhook", "找不到這筆系統通知事件"],
    ["max_retries", "billing-dashboard-error-max-retries", "這筆系統通知已達重試上限"],
  ])("shows the fixed message for ?error=%s", async (code, testId, message) => {
    const html = renderToStaticMarkup(await AdminBillingDashboardPage({ searchParams: Promise.resolve({ error: code }) }));

    expect(html).toContain(`data-testid="${testId}"`);
    expect(html).toContain('role="alert"');
    expect(html).toContain(message);
    expect(mocks.requireFinanceAdmin).toHaveBeenCalledExactlyOnceWith();
  });

  it.each([
    ["no error", {}],
    ["an unknown code", { error: "<script>alert(1)</script>" }],
    ["an inherited object key", { error: "constructor" }],
    ["a repeated parameter", { error: ["conflict", "commission"] }],
    ["a refund code owned by RefundResultNotice", { error: "refund_in_progress" }],
  ])("shows no dashboard error for %s and never echoes the parameter", async (_label, params) => {
    const html = renderToStaticMarkup(await AdminBillingDashboardPage({ searchParams: Promise.resolve(params) }));

    expect(html).not.toContain("billing-dashboard-error-");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("&lt;script&gt;");
    expect(html).not.toContain("refund_in_progress");
    expect(html).toContain("財務總覽");
  });

  it("routes an ambiguous PayUni refund to reconciliation and hides refund controls for terminal states", async () => {
    const pending = { ...transaction, id: "transaction-pending", _count: { refunds: 1 } };
    const terminal = { ...transaction, id: "transaction-refunded", status: "refunded", refundedAmountCents: 10_000 };
    mocks.findMany.mockReset()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([pending, terminal])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mocks.count.mockReset().mockResolvedValue(0);
    mocks.queryRaw.mockResolvedValue([]);

    const html = renderToStaticMarkup(await AdminBillingDashboardPage({ searchParams: Promise.resolve({}) }));

    expect(html).toContain('data-testid="billing-refund-reconciliation-transaction-pending"');
    expect(html).toContain('href="/admin/billing/refund-reconciliation/transaction-pending"');
    expect(html).not.toContain('data-testid="billing-refund-transaction-pending"');
    expect(html).toContain('data-testid="billing-refund-unavailable-transaction-refunded"');
    expect(html).not.toContain('data-testid="billing-refund-transaction-refunded"');
  });
});

describe("/admin/billing/dashboard plain-language records", () => {
  it("names a payment notice, its result and its audit record in Chinese (A23)", async () => {
    mocks.findMany.mockReset()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "webhook-2", provider: "payuni", eventId: "event-2", eventType: "paid", status: "processed", errorMessage: null, nextRetryAt: null, createdAt: new Date("2026-08-01T00:00:00.000Z"), vendor: null }])
      .mockResolvedValueOnce([{ id: "audit-2", action: "payment_webhook_paid", targetType: "WebhookEvent", targetId: "webhook-2", actorLabel: "system", createdAt: new Date("2026-08-01T00:00:00.000Z") }]);

    const html = renderToStaticMarkup(await AdminBillingDashboardPage({ searchParams: Promise.resolve({}) }));

    expect(html).toContain(">統一金流 PAYUNi</td>");
    expect(html).toContain(">已付款</p>");
    expect(html).toContain(">已處理</span>");
    expect(html).toContain("付款通知：已付款");
    expect(html).toContain("付款通知 · webhook-2 · 系統");
    for (const code of ["WebhookEvent", ">payuni<", ">paid<", ">processed<"]) expect(html, code).not.toContain(code);
  });
});

describe("/admin/billing/dashboard void result (A20-10)", () => {
  const render = async (params: Record<string, string>) => renderToStaticMarkup(await AdminBillingDashboardPage({ searchParams: Promise.resolve(params) }));

  it("names the voided commission only when the database agrees", async () => {
    mocks.voided.mockResolvedValue({ monthKey: "2026-05", referralCode: "REF-9", vendor: { name: "甲商家" }, affiliate: { name: "乙夥伴", code: "REF-9" } });
    const html = await render({ result: "voided", commission: "commission-9" });
    expect(html).toContain("甲商家 · 乙夥伴 · 2026-05：已作廢這筆聯盟佣金並寫入沖回紀錄");
    expect(mocks.voided).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "commission-9", status: "void" }) }));
  });

  it("says nothing when the commission does not match", async () => {
    mocks.voided.mockResolvedValue(null);
    expect(await render({ result: "voided", commission: "commission-9" })).not.toContain("已作廢這筆聯盟佣金");
  });

  it("does not look anything up beside an error or for an unknown result", async () => {
    await render({ error: "conflict", result: "voided", commission: "commission-9" });
    expect(mocks.voided).not.toHaveBeenCalled();
  });
});
