import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireFinanceAdmin: vi.fn(),
  findUnique: vi.fn(),
  auditFindMany: vi.fn(),
  paymentFindFirst: vi.fn(),
  paymentFindMany: vi.fn(),
  webhookFindMany: vi.fn(),
  refundGroupBy: vi.fn(),
  reconcileWebhookEvent: vi.fn(),
  redactSensitivePayload: vi.fn((value: unknown) => value),
  notFound: vi.fn(() => { throw new Error("not-found"); }),
  retryWebhookEventAction: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    webhookEvent: { findUnique: mocks.findUnique, findMany: mocks.webhookFindMany },
    refundRecord: { groupBy: mocks.refundGroupBy },
    auditLog: { findMany: mocks.auditFindMany },
    paymentTransaction: { findFirst: mocks.paymentFindFirst, findMany: mocks.paymentFindMany },
  }),
}));
vi.mock("@/lib/reconciliation", () => ({ reconcileWebhookEvent: mocks.reconcileWebhookEvent }));
vi.mock("@/lib/redaction", () => ({ redactSensitivePayload: mocks.redactSensitivePayload }));
vi.mock("@/app/actions/admin-billing-actions", () => ({
  retryWebhookEventAction: mocks.retryWebhookEventAction,
  recoverExhaustedPaidWebhookAction: vi.fn(),
}));
vi.mock("@/app/actions/webhook-reconciliation-actions", () => ({ closeManualReconciliationAction: vi.fn() }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));
vi.mock("@/app/actions", () => ({ refundPaymentTransactionAction: vi.fn() }));
vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));

import AdminBillingWebhookDetailPage from "./page";

const event = {
  id: "webhook-failed",
  provider: "payuni",
  eventId: "event-failed",
  status: "failed",
  retryCount: 2,
  maxRetries: 5,
  errorMessage: "synthetic processing failure",
  processedAt: null,
  payload: {
    raw: { orderNumber: "ORDER-SYNTHETIC" },
    normalized: { status: "failed" },
    diagnostics: {
      payuni: {
        receivedFields: ["Status"],
        expectedCheckoutFormFields: ["MerchantTradeNo"],
        encryptInfo: { present: true, length: 12 },
        hashInfo: { present: true, length: 16 },
        hashInfoVerification: "fail",
        dashboardChecklist: ["sandbox"]
      },
    },
  },
  vendor: { name: "測試商家" },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireFinanceAdmin.mockResolvedValue({ member: { id: "finance-admin" } });
  mocks.findUnique.mockResolvedValue(event);
  mocks.paymentFindMany.mockResolvedValue([]);
  mocks.auditFindMany.mockResolvedValue([
    { id: "audit-1", action: "refund_reconciliation", actorLabel: "finance", ipAddress: null, createdAt: new Date("2026-08-05T00:00:00.000Z") },
  ]);
  mocks.reconcileWebhookEvent.mockResolvedValue([
    { key: "provider", label: "Provider", status: "warning", expected: "payuni", actual: "payuni", detail: "synthetic check" },
  ]);
});

describe("/admin/billing/webhooks/[id] route", () => {
  it("shows statuses and placeholders of the checks in Chinese (A21-12)", async () => {
    mocks.reconcileWebhookEvent.mockResolvedValue([
      { key: "invoice_status", label: "Invoice status", status: "warning", expected: "issued or overdue while payment is not settled", actual: "draft" },
      { key: "invoice_identity", label: "Invoice identity", status: "fail", expected: "invoice-1", actual: "missing" },
    ]);

    const html = renderToStaticMarkup(await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: event.id }) }));

    expect(html).toContain("付款完成前應為待付款或已逾期");
    expect(html).toContain(">草稿</span>");
    expect(html).toContain(">找不到</span>");
    expect(html).toContain(">invoice-1</span>");
    expect(html).toContain("重試次數");
    expect(html).not.toMatch(/>(draft|missing|Retry)</u);
  });

  it("says a system reconciliation item has no notice to check, without a comparison or badge (A21-16)", async () => {
    mocks.reconcileWebhookEvent.mockResolvedValue([{
      key: "system_reconciliation_item", label: "System reconciliation item", status: "warning", expected: "none", actual: "none",
      detail: "這是系統建立的待人工對帳事項，沒有金流通知內容可檢查。",
    }]);
    const html = await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: event.id }) }).then(renderToStaticMarkup);
    const section = html.slice(html.indexOf("對帳檢查"), html.indexOf("相關稽核紀錄"));
    expect(section).toContain("待人工對帳事項");
    expect(section).toContain("沒有金流通知內容可檢查");
    expect(section).not.toMatch(/應為|目前：|System/u);
    expect(section).toContain("min-w-0");
  });

  it("renders failed diagnostics, redacted payload blocks and reconciliation checks", async () => {
    const html = renderToStaticMarkup(await AdminBillingWebhookDetailPage({
      params: Promise.resolve({ id: event.id }),
    }));

    expect(mocks.requireFinanceAdmin).toHaveBeenCalledExactlyOnceWith();
    expect(mocks.findUnique).toHaveBeenCalledWith({ where: { id: event.id }, include: { vendor: true } });
    expect(mocks.auditFindMany).toHaveBeenCalledWith({
      where: { targetType: "WebhookEvent", targetId: event.id },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
    expect(mocks.reconcileWebhookEvent).toHaveBeenCalledExactlyOnceWith(event);
    expect(html).toContain("系統通知詳情");
    expect(html).toContain("匯出對帳 JSON");
    // A9-a: a plain navigation (no `download`) so a stale step-up can reach
    // /mfa/verify; the route itself sends content-disposition: attachment.
    const exportLink = html.match(/<a[^>]*href="\/admin\/billing\/webhooks\/[^"]+\/reconciliation"[^>]*>/u)?.[0];
    expect(exportLink).toBeDefined();
    expect(exportLink).not.toMatch(/\sdownload(?:[\s=>]|$)/u);
    expect(html.match(/<a[^>]*\sdownload(?:[\s=>]|$)/gu) ?? []).toEqual([]);
    expect(html).toContain("處理失敗");
    expect(html).toContain("手動重送");
    expect(html.match(/aria-busy="false"/gu) ?? []).toHaveLength(1);
    expect(html).toContain('aria-disabled="false"');
    expect(html).toContain("PayUni EncryptInfo / HashInfo 診斷");
    expect(html).toContain("ORDER-SYNTHETIC");
    expect(html).toContain("對帳檢查");
    expect(html).toContain("refund_reconciliation");
  });

  it.each([
    ["exhausted", 5],
    ["failed", 5],
  ])("offers the confirmed re-booking (not the plain retry) for a %s paid event at its retry limit (F-5)", async (status, retryCount) => {
    mocks.findUnique.mockResolvedValue({ ...event, id: "webhook-paid", eventId: "TRADE-1:1", eventType: "paid", status, retryCount });

    const html = renderToStaticMarkup(await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: "webhook-paid" }) }));

    expect(html).toContain("付款通知重試已用盡：確認付款後重新入帳");
    expect(html).toContain("重新入帳");
    expect(html).not.toContain("手動重送");
    expect(html).toContain('name="id" value="webhook-paid"');
    const confirm = html.match(/<input[^>]*name="confirm"[^>]*>/u)?.[0];
    expect(confirm).toContain('type="checkbox"');
    expect(confirm).toContain('value="yes"');
    expect(confirm).toContain("required");
  });

  it.each([
    ["a paid event with retries left", { eventType: "paid", status: "failed", retryCount: 2 }],
    ["an exhausted refund event", { eventType: "refunded", status: "exhausted", retryCount: 5 }],
    ["a processed paid event", { eventType: "paid", status: "processed", retryCount: 5 }],
    ["a legacy PayUni paid event that cannot be re-proven", { eventType: "paid", status: "exhausted", retryCount: 5, eventId: "LEGACY-TRADE" }],
  ])("does not offer re-booking for %s", async (_label, overrides) => {
    mocks.findUnique.mockResolvedValue({ ...event, eventId: "TRADE-2:1", ...overrides });

    const html = renderToStaticMarkup(await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: event.id }) }));

    expect(html).not.toContain("確認付款後重新入帳");
  });

  it("shows only known re-booking results and errors from the query string (F-5)", async () => {
    mocks.findUnique.mockResolvedValue({ ...event, eventId: "TRADE-3:1", eventType: "paid", status: "exhausted", retryCount: 6 });
    const failed = renderToStaticMarkup(await AdminBillingWebhookDetailPage({
      params: Promise.resolve({ id: event.id }),
      searchParams: Promise.resolve({ recoverError: "amount_mismatch" }),
    }));
    expect(failed).toContain("通知的金額或幣別和本系統的交易紀錄不一致");

    const unknown = renderToStaticMarkup(await AdminBillingWebhookDetailPage({
      params: Promise.resolve({ id: event.id }),
      searchParams: Promise.resolve({ recoverError: "toString", recover: "constructor" }),
    }));
    expect(unknown).toContain("確認付款後重新入帳");
    expect(unknown).not.toMatch(/<p role="alert"[^>]*>[^<]*(入帳|勾選)/u);
    expect(unknown).not.toContain("data-testid=\"webhook-recover-result\"");
    expect(unknown).not.toContain("data-testid=\"webhook-recover-error\"");

    mocks.findUnique.mockResolvedValue({ ...event, eventId: "TRADE-3:1", eventType: "paid", status: "processed", retryCount: 6 });
    const recovered = renderToStaticMarkup(await AdminBillingWebhookDetailPage({
      params: Promise.resolve({ id: event.id }),
      searchParams: Promise.resolve({ recover: "recovered" }),
    }));
    expect(recovered).toContain("已重新入帳");
    expect(recovered).not.toContain("確認付款後重新入帳");

    // F-5 review m-1: the administrator's own booking, with a failed step after it.
    const followUp = renderToStaticMarkup(await AdminBillingWebhookDetailPage({
      params: Promise.resolve({ id: event.id }),
      searchParams: Promise.resolve({ recover: "recovered_post_commit_failed" }),
    }));
    expect(followUp).toContain("這次已重新入帳");
    expect(followUp).toContain("入帳之後的步驟");
  });

  // F-5 race review MINOR-1: the administrator lost the race to another
  // recovery, so the event is `retrying` (or already `processed`) when the
  // page reloads and the re-booking card is gone; the outcome must still show.
  it.each([
    ["retrying", 6],
    ["processed", 6],
    ["exhausted", 6],
  ])("shows the claimed-elsewhere outcome outside the card for a %s event (F-5 race review)", async (status, retryCount) => {
    mocks.findUnique.mockResolvedValue({ ...event, eventId: "TRADE-6:1", eventType: "paid", status, retryCount });

    const html = renderToStaticMarkup(await AdminBillingWebhookDetailPage({
      params: Promise.resolve({ id: event.id }),
      searchParams: Promise.resolve({ recoverError: "claimed_elsewhere" }),
    }));

    const banner = html.match(/<p role="alert" data-testid="webhook-recover-error"[^>]*>([^<]*)<\/p>/u)?.[1];
    expect(banner).toContain("正在由補單排程，或另一位管理員的重新入帳處理中");
    expect(banner).toContain("約 10～15 分鐘後");
    expect(banner).toContain("超過 30 分鐘仍沒有變化");
    expect(html.match(/data-testid="webhook-recover-error"/gu) ?? []).toHaveLength(1);
    if (status === "exhausted") expect(html).toContain("確認付款後重新入帳");
    else expect(html).not.toContain("確認付款後重新入帳");
  });

  it.each([
    ["paid", "已付款"],
    ["partially_refunded", "部分退款"],
    ["refunded", "已退款"],
  ])("says a %s payment is already booked instead of offering re-booking (F-5 review n-3)", async (status, label) => {
    mocks.findUnique.mockResolvedValue({
      ...event, id: "webhook-paid", eventId: "TRADE-4:1", eventType: "paid", status: "exhausted", retryCount: 5,
      payload: { normalized: { orderNumber: "CD-ORDER-4" } },
    });
    mocks.paymentFindMany.mockResolvedValue([{ status }]);

    const html = renderToStaticMarkup(await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: "webhook-paid" }) }));

    expect(html).not.toContain("確認付款後重新入帳");
    expect(html).not.toContain('name="confirm"');
    expect(html).not.toContain("手動重送");
    expect(html).toContain('data-testid="webhook-recover-already-booked"');
    expect(html).toContain(`這筆付款通知對應的交易已經入帳（目前狀態：${label}），不需要重新入帳。`);
    expect(mocks.paymentFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { providerName: "payuni", orderNumber: "CD-ORDER-4" },
      take: 2,
    }));
  });

  it("still offers re-booking while the payment is pending or expired (F-5 review n-3)", async () => {
    mocks.findUnique.mockResolvedValue({
      ...event, id: "webhook-paid", eventId: "TRADE-5:1", eventType: "paid", status: "exhausted", retryCount: 5,
      payload: { normalized: { orderNumber: "CD-ORDER-5" } },
    });
    for (const status of ["pending", "expired"]) {
      mocks.paymentFindMany.mockResolvedValue([{ status }]);
      const html = renderToStaticMarkup(await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: "webhook-paid" }) }));
      expect(html).toContain("確認付款後重新入帳");
      expect(html).not.toContain('data-testid="webhook-recover-already-booked"');
    }
  });

  it("offers the close form only for an event awaiting manual reconciliation (A8-b)", async () => {
    const failedHtml = renderToStaticMarkup(await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: event.id }) }));
    expect(failedHtml).not.toContain("待人工對帳：結案");

    mocks.findUnique.mockResolvedValue({ ...event, id: "webhook-manual", status: "needs_manual_reconciliation" });
    const html = renderToStaticMarkup(await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: "webhook-manual" }) }));

    expect(html).toContain("待人工對帳：結案");
    expect(html).not.toContain("手動重送");
    expect(html).toMatch(/<select[^>]*name="reason"[^>]*required/u);
    for (const reason of ["provider_not_collected", "refunded_at_provider", "duplicate_or_test", "other"]) {
      expect(html).toContain(`value="${reason}"`);
    }
    const note = html.match(/<textarea[^>]*name="note"[^>]*>/u)?.[0];
    expect(note).toContain('maxLength="500"');
    const confirm = html.match(/<input[^>]*name="confirm"[^>]*>/u)?.[0];
    expect(confirm).toContain('type="checkbox"');
    expect(confirm).toContain('value="yes"');
    expect(confirm).toContain("required");
    expect(html).toContain('name="id" value="webhook-manual"');
    expect(html).toContain("不會更改任何金額、付款狀態或退款紀錄");
  });

  it("shows finance the whole digits-only number of the refused second trade next to the booked one (A21-14)", async () => {
    const [booked, second] = ["10000000000000000001", "10000000000000000002"];
    mocks.findUnique.mockResolvedValue({
      ...event, eventId: `manual:${second}:1:2`, status: "needs_manual_reconciliation",
      payload: { raw: { TradeNo: second }, reconciliation: { reason: "payment_type_not_allowed", providerTradeNo: second, bookedProviderTradeNo: booked } },
    });

    const html = await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: event.id }) }).then(renderToStaticMarkup);

    expect(html).toContain(`manual:${second}:1:2`);
    expect(html).toContain(`&quot;TradeNo&quot;: &quot;${second}&quot;`);
    expect(html).toContain(`&quot;providerTradeNo&quot;: &quot;${second}&quot;`);
    expect(html).toContain(`&quot;bookedProviderTradeNo&quot;: &quot;${booked}&quot;`);
  });

  it.each([
    ["booked with another trade since", "paid", "10000000000000000001", "不要因為這個事件退這一筆"],
    ["still waiting", "pending", null, "這筆付款還沒有入帳"],
  ])("shows the trade number the matched payment is %s, not the one stored on the event (A21-14 review MINOR-2)", async (_label, status, booked, text) => {
    mocks.findUnique.mockResolvedValue({
      ...event, vendorId: "vendor-a", eventId: "manual:CD-1:1:1", status: "needs_manual_reconciliation",
      payload: { raw: {}, reconciliation: { reason: "trade_number_missing", providerTradeNo: null, matchedTransaction: "payment-1" } },
    });
    mocks.paymentFindFirst.mockResolvedValue({ orderNumber: "CD-1", status, providerTradeNo: booked, createdAt: new Date(), pendingReconciliation: null });

    const html = await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: event.id }) }).then(renderToStaticMarkup);

    expect(mocks.paymentFindFirst).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: { id: "payment-1", vendorId: "vendor-a" } }));
    const card = html.match(/data-testid="reconciliation-matched-payment"[\s\S]*?<\/section>/u)?.[0] ?? "";
    expect(card).toContain("CD-1");
    expect(card).toContain(text);
    if (booked) {
      expect(card).toContain(booked);
      expect(card).toContain("另有待退款事項");
    } else expect(card).not.toContain("退這一筆");
    expect(card).not.toContain("系統不會再自動查詢");
    expect(card).toContain("金流沒有提供");
  });

  const HOUR = 60 * 60_000;
  it.each([
    ["the payment failed", "failed", 1 * HOUR, null, true],
    ["PayUni already answered that it expired", "pending", 1 * HOUR, "closed", true],
    ["the system left it to finance", "pending", 1 * HOUR, "needs_manual_review", true],
    ["the checkout is over three days old", "pending", 73 * HOUR, "active", true],
    ["the system is still asking", "pending", 1 * HOUR, "active", false],
    ["only the stock reservation expired", "expired", 1 * HOUR, null, false],
  ])("says whether closing would leave the money unbooked when %s (A21-14 recheck MINOR-2)", async (_label, status, ageMs, row, ended) => {
    mocks.findUnique.mockResolvedValue({
      ...event, vendorId: "vendor-a", status: "needs_manual_reconciliation",
      payload: { reconciliation: { reason: "trade_number_missing", providerTradeNo: null, matchedTransaction: "payment-1" } },
    });
    mocks.paymentFindFirst.mockResolvedValue({
      orderNumber: "CD-1", status, providerTradeNo: null, createdAt: new Date(Date.now() - ageMs), pendingReconciliation: row ? { status: row } : null,
    });
    const html = await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: event.id }) }).then(renderToStaticMarkup);
    expect(html.includes("系統不會再自動查詢")).toBe(ended);
    expect(html).toContain("這筆付款還沒有入帳");
  });

  it("reads no matched payment for a manual event without a vendor", async () => {
    mocks.findUnique.mockResolvedValue({
      ...event, vendorId: null, status: "needs_manual_reconciliation", payload: { reconciliation: { reason: "payment_type_not_allowed", matchedTransaction: "payment-1" } },
    });
    const html = await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: event.id }) }).then(renderToStaticMarkup);
    expect(mocks.paymentFindFirst).not.toHaveBeenCalled();
    expect(html).not.toContain("reconciliation-matched-payment");
  });

  it("shows only known close results and errors from the query string", async () => {
    mocks.findUnique.mockResolvedValue({ ...event, status: "manual_reconciliation_resolved" });
    const closed = renderToStaticMarkup(await AdminBillingWebhookDetailPage({
      params: Promise.resolve({ id: event.id }),
      searchParams: Promise.resolve({ close: "already_closed" }),
    }));
    expect(closed).toContain("先前已經結案");
    expect(closed).not.toContain("待人工對帳：結案");

    mocks.findUnique.mockResolvedValue({ ...event, status: "needs_manual_reconciliation" });
    const invalid = renderToStaticMarkup(await AdminBillingWebhookDetailPage({
      params: Promise.resolve({ id: event.id }),
      searchParams: Promise.resolve({ closeError: "confirm" }),
    }));
    expect(invalid).toContain("請勾選確認後再結案");

    // A7: an oversold refund work item refused a reason that denies the collection.
    const notAllowed = renderToStaticMarkup(await AdminBillingWebhookDetailPage({
      params: Promise.resolve({ id: event.id }),
      searchParams: Promise.resolve({ closeError: "reason_not_allowed" }),
    }));
    expect(notAllowed).toContain("付款後商品已售完");
    expect(notAllowed).toContain('role="alert"');

    const unknown = renderToStaticMarkup(await AdminBillingWebhookDetailPage({
      params: Promise.resolve({ id: event.id }),
      searchParams: Promise.resolve({ close: "<script>x</script>", closeError: "toString" }),
    }));
    expect(unknown).not.toContain("<script>x</script>");
    expect(unknown).not.toContain('role="alert"');
    // The submit button's own sr-only status region is the only status element.
    expect(unknown.match(/role="status"/gu) ?? []).toHaveLength(1);
    expect(unknown).not.toContain("已結案");
  });

  it.each([
    ["removed", "交易的人工對帳保留已移除"],
    ["kept", "還有其他待人工對帳事件"],
    ["none", "沒有需要移除的交易保留"],
    ["forged", "沒有需要移除的交易保留"],
  ])("describes a close whose hold outcome is %s", async (hold, text) => {
    mocks.findUnique.mockResolvedValue({ ...event, status: "manual_reconciliation_resolved" });
    const html = renderToStaticMarkup(await AdminBillingWebhookDetailPage({
      params: Promise.resolve({ id: event.id }),
      searchParams: Promise.resolve({ close: "closed", hold }),
    }));
    expect(html).toContain(text);
    expect(html).toContain('role="status"');
  });

  it("explains a conflict, the reopen behaviour and the refund-at-provider choice", async () => {
    mocks.findUnique.mockResolvedValue({ ...event, status: "needs_manual_reconciliation" });
    const html = renderToStaticMarkup(await AdminBillingWebhookDetailPage({
      params: Promise.resolve({ id: event.id }),
      searchParams: Promise.resolve({ closeError: "conflict" }),
    }));
    expect(html).toContain("這次沒有任何變更");
    expect(html).toContain("補單排程再次查到同樣的異常");
    expect(html).toContain("結案不會在本系統建立退款紀錄");

    // A conflict is explained even when the event is no longer open; other errors are not.
    mocks.findUnique.mockResolvedValue({ ...event, status: "manual_reconciliation_resolved" });
    const closedConflict = renderToStaticMarkup(await AdminBillingWebhookDetailPage({
      params: Promise.resolve({ id: event.id }),
      searchParams: Promise.resolve({ closeError: "conflict" }),
    }));
    expect(closedConflict).toContain("這次沒有任何變更");
    const closedConfirm = renderToStaticMarkup(await AdminBillingWebhookDetailPage({
      params: Promise.resolve({ id: event.id }),
      searchParams: Promise.resolve({ closeError: "confirm" }),
    }));
    expect(closedConfirm).not.toContain("請勾選確認後再結案");
  });

  it("fails closed through notFound when the event does not exist", async () => {
    mocks.findUnique.mockResolvedValue(null);

    await expect(AdminBillingWebhookDetailPage({
      params: Promise.resolve({ id: "missing-event" }),
    })).rejects.toThrow("not-found");
    expect(mocks.notFound).toHaveBeenCalledOnce();
    expect(mocks.auditFindMany).not.toHaveBeenCalled();
    expect(mocks.reconcileWebhookEvent).not.toHaveBeenCalled();
  });
});

describe("/admin/billing/webhooks/[id] collected payments that were not used (A21-02)", () => {
  const payment = { id: "payment-1", orderNumber: "CD-UNUSED-1", providerTradeNo: "BOOKED-1", currency: "TWD", grossAmountCents: 99000, refundedAmountCents: 0 };
  const workItem = (reason: string, eventId: string, details = {}) => ({
    ...event, id: "webhook-work-item", vendorId: "vendor-a", eventId, status: "needs_manual_reconciliation",
    payload: { reconciliation: { reason, matchedTransaction: "payment-1", ...details } },
  });
  const render = async (query: Record<string, string> = {}) => renderToStaticMarkup(await AdminBillingWebhookDetailPage({
    params: Promise.resolve({ id: "webhook-work-item" }), searchParams: Promise.resolve(query),
  }));

  beforeEach(() => mocks.paymentFindFirst.mockResolvedValue(payment));

  it.each([
    ["plan_superseded_payment", "manual:plan-superseded:payment-1", "這筆方案付款沒有用上"],
    ["invoice_amount_mismatch", "manual:invoice-payment:payment-1", "帳單付款金額與帳單總額不同"],
    ["invoice_already_paid", "manual:invoice-payment:payment-1", "帳單已由另一筆付款付清"],
    ["invoice_not_payable", "manual:invoice-payment:payment-1", "收到款項時帳單不能付款"],
  ])("explains %s, links the refund and offers only the reasons that fit collected money", async (reason, eventId, title) => {
    mocks.findUnique.mockResolvedValue(workItem(reason, eventId));
    const html = await render();
    expect(html).toContain(title);
    expect(html).toContain('href="/admin/billing/refunds?q=CD-UNUSED-1"');
    expect(html).toContain('value="refunded_at_provider"');
    expect(html).not.toContain('value="provider_not_collected"');
    expect(html).not.toContain('value="duplicate_or_test"');
    expect(html).toContain("備註（選「其他」或「已在金流後台全額退款」時必填）");
    expect(mocks.paymentFindFirst).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: { id: "payment-1", vendorId: "vendor-a" } }));
  });

  it("names the second trade to refund at PayUni and offers no platform refund for it", async () => {
    mocks.findUnique.mockResolvedValue(workItem("duplicate_capture", "manual:duplicate-capture:payment-1:SECOND-1", { providerTradeNo: "SECOND-1", reportedAmountCents: 88000 }));
    const html = await render();
    expect(html).toContain("同一訂單被扣款兩次");
    expect(html).toContain("SECOND-1");
    expect(html).toContain("BOOKED-1");
    expect(html).toContain("NT$880");
    expect(html).toContain('data-testid="duplicate-capture-instructions"');
    expect(html).not.toContain("前往退款");
  });

  it("words the close errors for these events, not for sold-out orders", async () => {
    mocks.findUnique.mockResolvedValue(workItem("plan_superseded_payment", "manual:plan-superseded:payment-1"));
    expect(await render({ closeError: "reason_not_allowed" })).toContain("這筆款項已確認收到，只能選");
    const noteRequired = await render({ closeError: "note_required_provider_refund" });
    expect(noteRequired).toContain("請在備註填寫金流的退款編號或退款日期");
    expect(noteRequired).not.toContain("會在本系統記下這筆退款");
  });

  it("reads no payment for an event without a vendor", async () => {
    mocks.findUnique.mockResolvedValue({ ...workItem("plan_superseded_payment", "manual:plan-superseded:payment-1"), vendorId: null });
    expect(await render()).toContain("找不到這筆事件對應的交易");
    expect(mocks.paymentFindFirst).not.toHaveBeenCalled();
  });
});

describe("/admin/billing/webhooks/[id] oversold refund work item (A7 PR ③)", () => {
  const oversoldEvent = {
    ...event,
    id: "webhook-oversold",
    vendorId: "vendor-a",
    eventId: "manual:oversold:payment-1",
    status: "needs_manual_reconciliation",
    errorMessage: "Manual reconciliation required: oversold_after_expiry",
    payload: { reconciliation: { reason: "oversold_after_expiry", matchedTransaction: "payment-1", orderNumber: "CD-OVERSOLD-1" } },
  };
  const payment = {
    id: "payment-1", vendorId: "vendor-a", status: "paid", orderNumber: "CD-OVERSOLD-1", providerName: "payuni", currency: "TWD",
    grossAmountCents: 120000, refundedAmountCents: 0, gatewayFeeCents: 3383, platformFeeCents: 1200, _count: { refunds: 0 },
  };

  async function render(query: Record<string, string> = {}) {
    return renderToStaticMarkup(await AdminBillingWebhookDetailPage({
      params: Promise.resolve({ id: "webhook-oversold" }),
      searchParams: Promise.resolve(query),
    }));
  }

  beforeEach(() => {
    mocks.findUnique.mockResolvedValue(oversoldEvent);
    mocks.paymentFindFirst.mockResolvedValue(payment);
    mocks.webhookFindMany.mockResolvedValue([{ eventId: "manual:oversold:payment-1" }]);
    mocks.refundGroupBy.mockResolvedValue([]);
  });

  it("reads the named payment bound to the event's vendor and offers the refund with a return to this page", async () => {
    const html = await render();
    expect(mocks.paymentFindFirst).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { id: "payment-1", vendorId: "vendor-a" },
    }));
    expect(JSON.stringify(mocks.paymentFindFirst.mock.calls[0][0].select)).not.toContain("metadata");
    expect(html).toContain("付款後商品已售完：待退款");
    expect(html).toContain("在本系統完成全額退款後，這筆事件會自動結案");
    expect(html).toMatch(/<a[^>]*href="\/admin\/billing\/refunds\?q=CD-OVERSOLD-1"[^>]*>前往退款 →<\/a>/u);
    expect(html).toContain('data-testid="billing-refund-payment-1"');
    expect(html).toContain('name="returnTo" value="/admin/billing/webhooks/webhook-oversold"');
    expect(html).toMatch(/<input[^>]*name="refundAmount"[^>]*value="1200"/u);
    // Review M-1: both remaining fees go back to the merchant as well.
    expect(html).toMatch(/<input[^>]*name="gatewayFeeRefund"[^>]*value="33.83"/u);
    expect(html).toMatch(/<input[^>]*name="platformFeeRefund"[^>]*value="12"/u);
    expect(html).toContain("已預填全額退款，金流費與平台費也全數退回商家");
    expect(mocks.webhookFindMany).toHaveBeenCalledWith({
      where: { status: "needs_manual_reconciliation", OR: [{ vendorId: "vendor-a", eventId: { in: ["manual:oversold:payment-1"] } }] },
      select: { eventId: true },
    });
    expect(html).toContain("NT$1,200");
  });

  it("words a cancelled order's payment from the order status, the same basis as the buyer and merchant pages (A8-04)", async () => {
    mocks.paymentFindFirst.mockResolvedValue({ ...payment, primaryCommerceOrder: { status: "cancelled" } });
    const cancelled = await render();
    expect(JSON.stringify(mocks.paymentFindFirst.mock.calls[0][0].select)).toContain("primaryCommerceOrder");
    expect(cancelled).toContain("訂單取消後才收到款項：待退款");
    expect(cancelled).not.toContain("付款後商品已售完：待退款");

    // The work item's cause does not decide the wording: an expired order reads as sold out.
    mocks.findUnique.mockResolvedValue({ ...oversoldEvent, payload: { reconciliation: { ...oversoldEvent.payload.reconciliation, cause: "order_cancelled" } } });
    mocks.paymentFindFirst.mockResolvedValue({ ...payment, primaryCommerceOrder: { status: "expired" } });
    const expired = await render();
    expect(expired).toContain("付款後商品已售完：待退款");
    expect(expired).not.toContain("訂單取消後才收到款項");
  });

  it("offers only the close reasons that fit a verified collection", async () => {
    const html = await render();
    expect(html).toContain('value="refunded_at_provider"');
    expect(html).toContain('value="other"');
    expect(html).not.toContain('value="provider_not_collected"');
    expect(html).not.toContain('value="duplicate_or_test"');
  });

  it("does not offer a second refund while one is pending, or once the work item is closed", async () => {
    mocks.paymentFindFirst.mockResolvedValue({ ...payment, _count: { refunds: 1 } });
    const pending = await render();
    expect(pending).not.toContain('data-testid="billing-refund-payment-1"');
    expect(pending).toContain('href="/admin/billing/refund-reconciliation/payment-1"');

    mocks.paymentFindFirst.mockResolvedValue({ ...payment, status: "refunded", refundedAmountCents: 120000 });
    mocks.findUnique.mockResolvedValue({ ...oversoldEvent, status: "manual_reconciliation_resolved" });
    const closed = await render();
    expect(closed).toContain("付款後商品已售完（已結案）");
    expect(closed).not.toContain("付款後商品已售完：待退款");
    expect(closed).not.toContain('data-testid="billing-refund-payment-1"');
    expect(closed).not.toContain("待人工對帳：結案");
  });

  it("never reads a payment for an event without a vendor, and says it found none", async () => {
    mocks.findUnique.mockResolvedValue({ ...oversoldEvent, vendorId: null });
    const html = await render();
    expect(mocks.paymentFindFirst).not.toHaveBeenCalled();
    expect(html).toContain("找不到這筆事件對應的交易");
    expect(html).toContain('href="/admin/billing/refunds"');
    expect(html).not.toContain('name="returnTo"');
  });

  it("shows a payment of another vendor as not found (the query is vendor-bound)", async () => {
    mocks.paymentFindFirst.mockResolvedValue(null);
    const html = await render();
    expect(html).toContain("找不到這筆事件對應的交易");
    expect(html).not.toContain("CD-OVERSOLD-1</dd>");
  });

  it("shows only known refund outcomes the refund action returns with", async () => {
    expect(await render({ result: "refunded" })).toContain('data-testid="webhook-refund-completed"');
    expect(await render({ error: "refund_reconciliation_required" })).toContain("請使用該交易的退款終態對帳");
    for (const error of ["toString", "__proto__", "<b>x</b>"]) {
      const html = await render({ error, result: "nope" });
      expect(html).not.toContain('data-testid="webhook-refund-error"');
      expect(html).not.toContain('data-testid="webhook-refund-completed"');
      expect(html).not.toContain("<b>x</b>");
    }
  });

  it("leaves other reconciliation events without the oversold block, reading only their payment's identity", async () => {
    mocks.findUnique.mockResolvedValue({ ...event, status: "needs_manual_reconciliation", vendorId: "vendor-a", eventId: "manual:CD-1:1:none", payload: { reconciliation: { reason: "signature_mismatch", matchedTransaction: "payment-1" } } });
    const html = await render();
    expect(mocks.paymentFindFirst).toHaveBeenCalledExactlyOnceWith({
      where: { id: "payment-1", vendorId: "vendor-a" },
      select: { orderNumber: true, status: true, providerTradeNo: true, createdAt: true, pendingReconciliation: { select: { status: true } } },
    });
    expect(html).not.toContain("付款後商品已售完：待退款");
    expect(html).toContain('value="provider_not_collected"');
  });
});

describe("/admin/billing/webhooks/[id] PayUni refund not booked (A8-03)", () => {
  const completionEvent = {
    ...event,
    id: "webhook-refund-completion",
    vendorId: "vendor-a",
    eventId: "manual:refund-completion:clrefund0000000000000001",
    status: "needs_manual_reconciliation",
    errorMessage: "Manual reconciliation required: refund_completed_at_provider_not_booked (transaction_not_refundable)",
    payload: { reconciliation: { reason: "refund_completed_at_provider_not_booked", failure: "transaction_not_refundable", matchedTransaction: "payment-1", refundRecordId: "refund-1", refundAmountCents: 4000 } },
  };

  async function render(query: Record<string, string> = {}) {
    return renderToStaticMarkup(await AdminBillingWebhookDetailPage({
      params: Promise.resolve({ id: completionEvent.id }),
      searchParams: Promise.resolve(query),
    }));
  }

  beforeEach(() => {
    mocks.findUnique.mockResolvedValue(completionEvent);
    mocks.paymentFindFirst.mockResolvedValue({ id: "payment-1", orderNumber: "CD-REFUND-1" });
  });

  it("explains the unbooked refund, links the refund reconciliation of the vendor-bound payment and offers only an explained close", async () => {
    const html = await render();
    expect(mocks.paymentFindFirst).toHaveBeenCalledExactlyOnceWith({
      where: { id: "payment-1", vendorId: "vendor-a" },
      select: { id: true, orderNumber: true },
    });
    expect(html).toContain("金流已退款，本系統尚未記帳");
    expect(html).toContain("CD-REFUND-1");
    expect(html).toContain('href="/admin/billing/refund-reconciliation/payment-1"');
    expect(html).not.toContain("付款後商品已售完");
    expect(html).toContain('value="other"');
    expect(html).not.toContain('value="refunded_at_provider"');
    expect(html).not.toContain('value="provider_not_collected"');
    expect(html).not.toContain('value="duplicate_or_test"');
    expect(await render({ closeError: "reason_not_allowed" })).toContain("只能選「其他（請在備註說明）」");
  });

  it("shows the recorded failure as a fixed plain-language cause and reminds that closing keeps the refund hold (review m-3)", async () => {
    const html = await render();
    expect(html).toContain('data-testid="refund-completion-failure"');
    expect(html).toContain("送出後這筆交易的狀態或已退金額變了");
    expect(html).not.toContain("transaction_not_refundable</");
    expect(html).toContain('data-testid="refund-completion-hold-reminder"');
    expect(html).toContain("結案只會關閉這張對帳工作，不會解除退款保留");
    expect(html).toContain("請勿再退款");
    // n-1: no misleading example of a concurrent refund notification.
    expect(html).not.toContain("同時有其他退款");

    mocks.findUnique.mockResolvedValue({ ...completionEvent, payload: { reconciliation: { ...completionEvent.payload.reconciliation, failure: "transaction_conflict" } } });
    expect(await render()).toContain("通常可以直接到退款對帳頁向 PayUni 查詢後記帳");

    for (const failure of ["<b>raw database error</b>", "toString", 42, undefined]) {
      mocks.findUnique.mockResolvedValue({ ...completionEvent, payload: { reconciliation: { ...completionEvent.payload.reconciliation, failure } } });
      const unknown = await render();
      expect(unknown).toContain("失敗原因沒有記錄或無法辨識");
      // Only the escaped payload dump shows the raw value; the cause line never does.
      expect(unknown).not.toContain("<b>raw database error</b>");
    }
  });

  it("treats an event as an unbooked refund only when both its exact id and its reason match (review n-4)", async () => {
    for (const eventId of ["manual:refund-completion:", "manual:refund-completion:refund-1", "manual:refund-completion:clrefund0000000000000001:extra"]) {
      mocks.findUnique.mockResolvedValue({ ...completionEvent, eventId });
      const html = await render();
      expect(html).not.toContain("金流已退款，本系統尚未記帳");
      expect(html).toContain('value="provider_not_collected"');
    }
    mocks.findUnique.mockResolvedValue({ ...completionEvent, payload: { reconciliation: { ...completionEvent.payload.reconciliation, reason: "signature_mismatch" } } });
    expect(await render()).not.toContain("金流已退款，本系統尚未記帳");
  });

  it("explains the dedicated refund outcome codes when the refund action returns here (review M-1)", async () => {
    expect(await render({ error: "refund_completion_pending" })).toContain("PayUni 已退款、尚未記帳，請勿再退");
    expect(await render({ error: "refund_in_progress" })).toContain("這筆交易有處理中的退款");
  });

  it("never reads a payment without a vendor, and keeps the card after close without the close form", async () => {
    mocks.findUnique.mockResolvedValue({ ...completionEvent, vendorId: null });
    expect(await render()).toContain("找不到這筆事件對應的交易");
    expect(mocks.paymentFindFirst).not.toHaveBeenCalled();

    mocks.findUnique.mockResolvedValue({ ...completionEvent, status: "manual_reconciliation_resolved" });
    const closed = await render();
    expect(closed).toContain("金流已退款、本系統未記帳（已結案）");
    expect(closed).not.toContain("待人工對帳：結案");
  });
});
