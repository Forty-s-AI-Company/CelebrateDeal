import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireFinanceAdmin: vi.fn(),
  findUnique: vi.fn(),
  auditFindMany: vi.fn(),
  reconcileWebhookEvent: vi.fn(),
  redactSensitivePayload: vi.fn((value: unknown) => value),
  notFound: vi.fn(() => { throw new Error("not-found"); }),
  retryWebhookEventAction: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    webhookEvent: { findUnique: mocks.findUnique },
    auditLog: { findMany: mocks.auditFindMany },
  }),
}));
vi.mock("@/lib/reconciliation", () => ({ reconcileWebhookEvent: mocks.reconcileWebhookEvent }));
vi.mock("@/lib/redaction", () => ({ redactSensitivePayload: mocks.redactSensitivePayload }));
vi.mock("@/app/actions/admin-billing-actions", () => ({ retryWebhookEventAction: mocks.retryWebhookEventAction }));
vi.mock("@/app/actions/webhook-reconciliation-actions", () => ({ closeManualReconciliationAction: vi.fn() }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));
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
  mocks.auditFindMany.mockResolvedValue([
    { id: "audit-1", action: "refund_reconciliation", actorLabel: "finance", ipAddress: null, createdAt: new Date("2026-08-05T00:00:00.000Z") },
  ]);
  mocks.reconcileWebhookEvent.mockResolvedValue([
    { key: "provider", label: "Provider", status: "warning", expected: "payuni", actual: "payuni", detail: "synthetic check" },
  ]);
});

describe("/admin/billing/webhooks/[id] route", () => {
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
    expect(html).toContain("Webhook 詳情");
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
    expect(html).toContain("Reconciliation Checks");
    expect(html).toContain("refund_reconciliation");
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
