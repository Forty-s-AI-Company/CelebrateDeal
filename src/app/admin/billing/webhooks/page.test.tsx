import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireFinanceAdmin: vi.fn(),
  findMany: vi.fn(),
  count: vi.fn(),
  retryWebhookEventAction: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({ webhookEvent: { findMany: mocks.findMany, count: mocks.count } }),
}));
vi.mock("@/app/actions/admin-billing-actions", () => ({ retryWebhookEventAction: mocks.retryWebhookEventAction }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));

import AdminBillingWebhooksPage from "./page";

const events = [
  {
    id: "webhook-failed",
    provider: "payuni",
    eventId: "event-failed",
    eventType: "refund",
    status: "failed",
    retryCount: 2,
    maxRetries: 5,
    errorMessage: "synthetic validation failure",
    nextRetryAt: new Date("2026-08-06T00:00:00.000Z"),
    createdAt: new Date("2026-08-05T00:00:00.000Z"),
    vendor: { name: "測試商家" },
  },
  {
    id: "webhook-processed",
    provider: "ecpay",
    eventId: "event-processed",
    eventType: "payment",
    status: "processed",
    retryCount: 0,
    maxRetries: 5,
    errorMessage: null,
    nextRetryAt: null,
    createdAt: new Date("2026-08-04T00:00:00.000Z"),
    vendor: null,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireFinanceAdmin.mockResolvedValue({ member: { id: "finance-admin" } });
  mocks.findMany.mockResolvedValue(events);
  mocks.count.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
});

describe("/admin/billing/webhooks route", () => {
  it("loads bounded webhook summaries and exposes retry only for failed events", async () => {
    const html = renderToStaticMarkup(await AdminBillingWebhooksPage({}));

    expect(mocks.requireFinanceAdmin).toHaveBeenCalledExactlyOnceWith();
    expect(mocks.findMany).toHaveBeenCalledWith({
      include: { vendor: true },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    expect(mocks.count).toHaveBeenNthCalledWith(1, { where: { status: "failed" } });
    expect(mocks.count).toHaveBeenNthCalledWith(2, { where: { nextRetryAt: { not: null } } });
    expect(html).toContain("Webhook 對帳中心");
    expect(html).toContain("payuni");
    expect(html).toContain("synthetic validation failure");
    expect(html).toContain("Retry");
    expect(html.match(/aria-busy="false"/gu) ?? []).toHaveLength(1);
    expect(html).toContain('aria-disabled="false"');
    expect(html).toContain("查看");
    expect(html).toContain("事件列表");
  });

  it("filters to events awaiting manual reconciliation and shows their count (A8-b)", async () => {
    mocks.findMany.mockResolvedValue([{
      ...events[0], id: "webhook-manual", eventId: "manual:CD-1:1:none", status: "needs_manual_reconciliation", errorMessage: "Manual reconciliation required",
    }]);
    mocks.count.mockReset().mockResolvedValueOnce(0).mockResolvedValueOnce(0).mockResolvedValueOnce(3);

    const html = renderToStaticMarkup(await AdminBillingWebhooksPage({ searchParams: Promise.resolve({ filter: "needs_manual_reconciliation" }) }));

    expect(mocks.findMany).toHaveBeenCalledWith({
      where: { status: "needs_manual_reconciliation" },
      include: { vendor: true },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    expect(mocks.count).toHaveBeenNthCalledWith(3, { where: { status: "needs_manual_reconciliation" } });
    expect(html).toContain("待人工對帳（3）");
    expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*>待人工對帳（3）<\/a>/u);
    expect(html).toContain("查看並結案");
    // A reconciliation event is never retried from the list: no submit button.
    expect(html.match(/aria-busy="false"/gu) ?? []).toHaveLength(0);
  });

  it("filters to open oversold refund work items with a fixed value and shows their count (A7 PR ③)", async () => {
    mocks.findMany.mockResolvedValue([{
      ...events[0], id: "webhook-oversold", eventId: "manual:oversold:payment-1", status: "needs_manual_reconciliation", errorMessage: "Manual reconciliation required: oversold_after_expiry",
    }]);
    // Answer by the query, not by call order (review NIT).
    mocks.count.mockReset().mockImplementation(async ({ where }: { where: { status?: string; eventId?: unknown } }) => (
      where.eventId ? 2 : where.status === "needs_manual_reconciliation" ? 4 : 0
    ));

    const html = renderToStaticMarkup(await AdminBillingWebhooksPage({ searchParams: Promise.resolve({ filter: "oversold" }) }));

    const oversoldWhere = { status: "needs_manual_reconciliation", eventId: { startsWith: "manual:oversold:" } };
    expect(mocks.findMany).toHaveBeenCalledWith({ where: oversoldWhere, include: { vendor: true }, orderBy: { createdAt: "desc" }, take: 50 });
    expect(mocks.count).toHaveBeenCalledWith({ where: oversoldWhere });
    expect(html).toMatch(/<a[^>]*>待人工對帳（4）<\/a>/u);
    expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*>超賣待退款（2）<\/a>/u);
    expect(html).toMatch(/<a[^>]*href="\/admin\/billing\/webhooks"[^>]*>全部<\/a>/u);
    expect(html).not.toMatch(/<a[^>]*aria-current="page"[^>]*>全部<\/a>/u);
    expect(html).toContain("manual:oversold:payment-1");

    mocks.findMany.mockResolvedValue([]);
    const empty = renderToStaticMarkup(await AdminBillingWebhooksPage({ searchParams: Promise.resolve({ filter: "oversold" }) }));
    expect(empty).toContain("目前沒有超賣待退款的事件。");
  });
  it("tells the operator when the event to close was not found", async () => {
    const html = renderToStaticMarkup(await AdminBillingWebhooksPage({ searchParams: Promise.resolve({ error: "reconciliation_not_found" }) }));
    expect(html).toContain("找不到要結案的事件");
    const other = renderToStaticMarkup(await AdminBillingWebhooksPage({ searchParams: Promise.resolve({ error: "<b>x</b>" }) }));
    expect(other).not.toContain("找不到要結案的事件");
    expect(other).not.toContain("<b>x</b>");
  });

  it("ignores an unknown filter value and lists every event", async () => {
    await AdminBillingWebhooksPage({ searchParams: Promise.resolve({ filter: "processed' OR 1=1" }) });
    expect(mocks.findMany).toHaveBeenCalledWith({ include: { vendor: true }, orderBy: { createdAt: "desc" }, take: 50 });
  });

  it("renders an empty event table without leaking unknown payload data", async () => {
    mocks.findMany.mockResolvedValue([]);
    mocks.count.mockReset().mockResolvedValueOnce(0).mockResolvedValueOnce(0);

    const html = renderToStaticMarkup(await AdminBillingWebhooksPage({}));

    expect(html).toContain(">0<");
    expect(html).toContain("Retry Queue");
    expect(html).not.toContain("event-failed");
    expect(html).not.toContain("raw-provider-secret");
  });
});
