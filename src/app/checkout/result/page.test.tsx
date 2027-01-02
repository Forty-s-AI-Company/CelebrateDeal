import { renderToStaticMarkup } from "react-dom/server";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cookies: vi.fn(),
  getDb: vi.fn(),
  resolveBuyerSupportGrants: vi.fn(),
  recoveryAvailable: vi.fn(),
  webhookFindMany: vi.fn(),
  creditFindMany: vi.fn(),
}));

vi.mock("next/headers", () => ({ cookies: mocks.cookies }));
vi.mock("@/lib/db", () => ({ getDb: mocks.getDb }));
vi.mock("@/lib/buyer-support-access", () => ({ resolveBuyerSupportGrants: mocks.resolveBuyerSupportGrants }));
vi.mock("@/lib/post-purchase-checkout-recovery", () => ({ postPurchaseRecoveryAvailable: mocks.recoveryAvailable }));

import { paymentReturnOutcome } from "@/lib/payment-return-outcome";

vi.mock("@/components/csrf-field", () => ({ CsrfField: () => <input type="hidden" name="_csrf" value="synthetic-csrf" /> }));
vi.mock("@/app/actions/student-portal-actions", () => ({ enterStudentPortalFromCheckoutAction: vi.fn() }));
import PaymentResultPage from "./page";

function findElementByHref(node: ReactNode, href: string): ReactElement<{ children?: ReactNode; href?: string }> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findElementByHref(child, href);
      if (match) return match;
    }
    return null;
  }
  if (!isValidElement<{ children?: ReactNode; href?: string }>(node)) return null;
  if (node.props.href === href) return node;
  return findElementByHref(node.props.children, href);
}

function grant(status = "paid", createdAt = new Date("2026-08-08T00:00:00.000Z")) {
  return {
    id: `grant-${status}`,
    order: {
      id: `order-${status}`,
      vendorId: "vendor-1",
      createdAt,
      status,
      orderNumber: "CD-SAFE-001",
      buyerMaskedEmail: "b***@example.test",
      totalAmountCents: 120000,
      refundedAmountCents: 0,
      currency: "TWD",
      vendor: { name: "合成測試商家" },
      items: [{ productId: "product-1" }],
    },
  };
}

type RepayRow = { status?: string; closedAt?: Date; events?: Array<{ id: string }>; credited?: boolean };
/** What the repay guard re-reads per order id; by default the checkout closed long ago. */
let repayRows: Record<string, RepayRow> = {};
async function repayOrders({ where }: { where: { OR: Array<{ vendorId: string; id: string }> } }) {
  return where.OR.map(({ vendorId, id }) => {
    const { closedAt = new Date("2026-08-08T00:30:00.000Z"), ...row } = repayRows[id] ?? {};
    const status = row.status ?? (id.includes("payment_failed") ? "payment_failed" : "expired");
    return {
      id, vendorId, status, createdAt: new Date(closedAt.getTime() - 30 * 60_000), events: row.events ?? [],
      items: [{ productId: "product-1" }], postPurchaseCreditReceived: row.credited ? { id: "credit-1" } : null,
      primaryPaymentTransaction: {
        id: `payment-${id}`, vendorId, providerName: "payuni", orderNumber: `CD-${id}`, grossAmountCents: 120000, currency: "TWD",
        createdAt: new Date(closedAt.getTime() - 30 * 60_000), status: status === "payment_failed" ? "failed" : "expired",
        inventoryReservation: { expiresAt: closedAt, releasedAt: closedAt }, pendingReconciliation: null,
      },
    };
  });
}

beforeEach(() => {
  repayRows = {};
  vi.clearAllMocks();
  mocks.cookies.mockResolvedValue({ getAll: () => [] });
  mocks.getDb.mockReturnValue({
    buyerSupportOrderGrant: {}, webhookEvent: { findMany: mocks.webhookFindMany },
    commerceOrder: { findMany: repayOrders }, postPurchaseCredit: { findMany: mocks.creditFindMany },
  });
  mocks.creditFindMany.mockResolvedValue([]);
  mocks.webhookFindMany.mockResolvedValue([]);
  mocks.resolveBuyerSupportGrants.mockResolvedValue([grant()]);
  mocks.recoveryAvailable.mockResolvedValue(true);
});

describe("payment result page", () => {
  it.each(["payment_failed", "expired"])("never offers a retry or recovery for an oversold %s order (A7: already paid, to be refunded)", async status => {
    const oversold = grant(status);
    const control = { ...grant(status), id: "grant-control" };
    mocks.resolveBuyerSupportGrants.mockResolvedValue([
      { ...oversold, order: { ...oversold.order, events: [{ id: "event-oversold" }] } },
      { ...control, order: { ...control.order, id: `order-control-${status}`, events: [] } },
    ]);
    const page = await PaymentResultPage({});
    const html = renderToStaticMarkup(page);
    // The control order of the same state still gets its retry link; the oversold one gets none.
    expect(html.match(/href="\/checkout\/vendor-1\/product-1"/gu)).toHaveLength(1);
    expect(html.match(/回到商品重新嘗試付款/gu)).toHaveLength(1);

    const credited = grant(status);
    mocks.resolveBuyerSupportGrants.mockResolvedValue([{ ...credited, order: { ...credited.order, id: "order-credited", postPurchaseCreditReceived: { id: "credit-1" }, events: [{ id: "event-oversold" }] } }]);
    const creditedPage = await PaymentResultPage({});
    expect(findElementByHref(creditedPage, `/checkout/recover/${credited.id}`)).toBeNull();
    expect(renderToStaticMarkup(creditedPage)).not.toContain("恢復原加購訂單");
  });
  it.each(["payment_failed", "expired"])("tells the buyer an oversold %s order was collected and will be refunded, with no fulfilment entry (A7 PR ③)", async status => {
    const oversold = grant(status);
    mocks.resolveBuyerSupportGrants.mockResolvedValue([{
      ...oversold,
      order: { ...oversold.order, events: [{ id: "event-oversold" }], primaryPaymentTransaction: { status: "paid", refundedAmountCents: 0 } },
    }]);
    const page = await PaymentResultPage({ searchParams: Promise.resolve({ payment: "updated" }) });
    const html = renderToStaticMarkup(page);
    expect(html).toContain("已收款・商品已售完");
    expect(html).toContain("bg-orange-100 text-orange-800");
    expect(html).toContain("這筆訂單不會出貨或開通。客服會與你聯絡並全額退款，請勿重新付款。");
    // The status badge never claims a completed, expired or failed payment.
    for (const label of ["付款完成", "付款逾期", "付款失敗"]) expect(html).not.toContain(`>${label}</span>`);
    expect(html).not.toContain("付款逾期");
    for (const hidden of ["重新嘗試付款", "恢復原加購訂單", "查看購買後加購", "前往學員中心", "LINE 開播提醒"]) {
      expect(html).not.toContain(hidden);
    }
    expect(html).not.toContain('name="grantId"');
    // Support and order help stay available.
    expect(html).toContain('href="/support/requests"');
    expect(html).toContain(`href="/support/orders/${oversold.id}"`);
  });

  it("shows the payment's refunded amount once an oversold order is refunded (the order itself is never refunded)", async () => {
    const refunded = grant("expired");
    mocks.resolveBuyerSupportGrants.mockResolvedValue([{
      ...refunded,
      order: { ...refunded.order, refundedAmountCents: 0, events: [{ id: "event-oversold" }], primaryPaymentTransaction: { status: "refunded", refundedAmountCents: 120000 } },
    }]);
    const html = renderToStaticMarkup(await PaymentResultPage({}));
    expect(html).toContain("已退款（商品售完）");
    expect(html).toMatch(/退款金額<\/dt><dd[^>]*>NT\$1,200<\/dd>/u);
    for (const hidden of ["重新嘗試付款", "查看購買後加購", "前往學員中心", "LINE 開播提醒", "付款逾期"]) {
      expect(html).not.toContain(hidden);
    }
  });

  it("shows 已退款 and 已由金流退款 once finance closed the work item as refunded at the provider (review M-2)", async () => {
    const closed = grant("expired");
    mocks.resolveBuyerSupportGrants.mockResolvedValue([{
      ...closed,
      order: { ...closed.order, primaryPaymentTransactionId: "payment-1", events: [{ id: "event-oversold" }], primaryPaymentTransaction: { status: "paid", refundedAmountCents: 0 } },
    }]);
    mocks.webhookFindMany.mockResolvedValue([{ eventId: "manual:oversold:payment-1" }]);
    const html = renderToStaticMarkup(await PaymentResultPage({}));
    expect(mocks.webhookFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ OR: [{ vendorId: "vendor-1", eventId: { in: ["manual:oversold:payment-1"] } }] }),
      select: { eventId: true },
    }));
    expect(html).toContain("已退款（商品售完）");
    expect(html).toMatch(/退款金額<\/dt><dd[^>]*>已由金流退款<\/dd>/u);
    expect(html).not.toContain("已收款・商品已售完");
  });

  it("keeps a partially refunded oversold order waiting for the rest, with the partial amount", async () => {
    const partial = grant("expired");
    mocks.resolveBuyerSupportGrants.mockResolvedValue([{
      ...partial,
      order: { ...partial.order, primaryPaymentTransactionId: "payment-2", events: [{ id: "event-oversold" }], primaryPaymentTransaction: { status: "partially_refunded", refundedAmountCents: 40000 } },
    }]);
    const html = renderToStaticMarkup(await PaymentResultPage({}));
    expect(html).toContain("已收款・商品已售完");
    expect(html).toMatch(/退款金額<\/dt><dd[^>]*>NT\$400<\/dd>/u);
    expect(html).not.toContain("重新嘗試付款");
  });

  it("keeps the ordinary presentation for an expired order without the oversold event", async () => {
    const expired = grant("expired");
    mocks.resolveBuyerSupportGrants.mockResolvedValue([{ ...expired, order: { ...expired.order, events: [], primaryPaymentTransaction: { status: "expired", refundedAmountCents: 0 } } }]);
    const html = renderToStaticMarkup(await PaymentResultPage({}));
    expect(html).toContain("付款逾期");
    expect(html).toContain("LINE 開播提醒");
    expect(html).not.toContain("已收款・商品已售完");
  });

  describe("while the buyer may already have paid (PAY-09)", () => {
    const justClosed = () => new Date(Date.now() - 60_000);
    function expectConfirming(html: string) {
      expect(html).toContain("正在確認付款結果，請先不要重複付款");
      expect(html).not.toContain("重新購買");
      expect(html).toContain(">付款結果確認中</span>");
      expect(html).toContain("聯絡客服 →");
      for (const hidden of ["重新嘗試付款", "恢復原加購訂單", 'href="/checkout/vendor-1/product-1"', ">付款逾期</span>", ">付款失敗</span>"]) expect(html).not.toContain(hidden);
    }

    it("asks the buyer of a just expired order to wait, with a confirmed repurchase as the secondary action", async () => {
      mocks.resolveBuyerSupportGrants.mockResolvedValue([grant("expired")]);
      repayRows["order-expired"] = { closedAt: justClosed() };
      const html = renderToStaticMarkup(await PaymentResultPage({}));
      expect(html).toContain("正在確認付款結果，若已完成付款請不要重複付款");
      expect(html).toContain(">付款結果確認中</span>");
      expect(html).toContain("聯絡客服 →");
      expect(html).toMatch(/<button[^>]*aria-haspopup="dialog"[^>]*>我確定還沒付款，重新購買<\/button>/u);
      // Only through the confirmation: never as a plain link.
      expect(html).not.toContain('href="/checkout/vendor-1/product-1"');
      expect(html).not.toContain("重新嘗試付款");
    });

    it.each(["payment_failed", "expired"])("keeps a %s order waiting while its paid notification is still being processed", async status => {
      mocks.resolveBuyerSupportGrants.mockResolvedValue([grant(status)]);
      mocks.webhookFindMany.mockImplementation(async ({ where }: { where: { eventType?: string } }) => where.eventType === "paid" ? [{
        provider: "payuni", eventType: "paid", status: "failed", vendorId: null, updatedAt: new Date(),
        payload: { normalized: { provider: "payuni", eventType: "paid", orderNumber: `CD-order-${status}`, grossAmountCents: 120000 } },
      }] : []);
      expectConfirming(renderToStaticMarkup(await PaymentResultPage({})));
    });

    it("offers the payment again after the window, with a reminder only for the expired order", async () => {
      mocks.resolveBuyerSupportGrants.mockResolvedValue([grant("expired")]);
      const expired = renderToStaticMarkup(await PaymentResultPage({}));
      expect(expired).toContain("回到商品重新嘗試付款");
      expect(expired).toContain("若你已完成付款，請先聯絡我們確認，不要重複付款。");
      expect(expired).not.toContain("正在確認付款結果");
      mocks.resolveBuyerSupportGrants.mockResolvedValue([grant("payment_failed")]);
      const failed = renderToStaticMarkup(await PaymentResultPage({}));
      expect(failed).toContain("回到商品重新嘗試付款");
      expect(failed).not.toContain("若你已完成付款");
    });

    it("neither offers nor evaluates recovery of a credited order meanwhile", async () => {
      const credited = grant("expired");
      mocks.resolveBuyerSupportGrants.mockResolvedValue([{ ...credited, order: { ...credited.order, postPurchaseCreditReceived: { id: "credit-1" } } }]);
      repayRows["order-expired"] = { closedAt: justClosed(), credited: true };
      expectConfirming(renderToStaticMarkup(await PaymentResultPage({})));
      expect(mocks.recoveryAvailable).not.toHaveBeenCalled();
    });

    it("does not offer the add-on again on the paid order whose earlier add-on may have been paid", async () => {
      mocks.creditFindMany.mockResolvedValue([{ vendorId: "vendor-1", sourceOrderId: "order-paid", targetOrderId: "order-add-on",
        sourceOrder: { paidAt: new Date(Date.now() - 2 * 60 * 60_000), items: [{ shippingFulfillment: null }] } }]);
      repayRows["order-add-on"] = { closedAt: justClosed() };
      const waiting = renderToStaticMarkup(await PaymentResultPage({}));
      expect(waiting).not.toContain("查看購買後加購");
      expect(waiting).toContain("請先不要重複加購");
      repayRows = {};
      const later = renderToStaticMarkup(await PaymentResultPage({}));
      expect(later).toContain("查看購買後加購");
      expect(later).not.toContain("請先不要重複加購");
    });

    it("says the add-on has ended once the order is past its 24 hours, unless there is evidence of a payment (A20-06 r-2)", async () => {
      mocks.creditFindMany.mockResolvedValue([{ vendorId: "vendor-1", sourceOrderId: "order-paid", targetOrderId: "order-add-on",
        sourceOrder: { paidAt: new Date(Date.now() - 25 * 60 * 60_000), items: [{ shippingFulfillment: null }] } }]);
      repayRows["order-add-on"] = { closedAt: justClosed() };
      const ended = renderToStaticMarkup(await PaymentResultPage({}));
      expect(ended).toContain("加購期限已過");
      expect(ended).not.toContain("請先不要重複加購");
      expect(ended).not.toContain("查看購買後加購");
      mocks.webhookFindMany.mockImplementation(async ({ where }: { where: { eventType?: string } }) => where.eventType === "paid" ? [{
        provider: "payuni", eventType: "paid", status: "failed", vendorId: null, updatedAt: new Date(),
        payload: { normalized: { provider: "payuni", eventType: "paid", orderNumber: "CD-order-add-on", grossAmountCents: 120000 } },
      }] : []);
      const evidence = renderToStaticMarkup(await PaymentResultPage({}));
      expect(evidence).toContain("請先不要重複加購");
      expect(evidence).not.toContain("加購期限已過");
    });
  });

  it.each(["payment_failed", "expired"])("routes credited %s orders to the exact grant instead of a full-price catalog checkout", async status => {
    const credited = grant(status);
    mocks.resolveBuyerSupportGrants.mockResolvedValue([{ ...credited, order: { ...credited.order, postPurchaseCreditReceived: { id: "credit-1" } } }]);
    const page = await PaymentResultPage({});
    const html = renderToStaticMarkup(page);
    expect(findElementByHref(page, `/checkout/recover/${credited.id}`)?.type).toBe("a");
    expect(html).toContain("恢復原加購訂單");
    expect(html).toContain("原金額與抵扣額");
    expect(html).not.toContain('href="/checkout/vendor-1/product-1"');
  });
  it.each(["payment_failed", "expired"])("hides credited %s recovery when the provider cannot resume it, without a full-price fallback", async status => {
    const credited = grant(status);
    mocks.resolveBuyerSupportGrants.mockResolvedValue([{ ...credited, order: { ...credited.order, id: `order-credited-${status}`, postPurchaseCreditReceived: { id: "credit-1" } } }]);
    mocks.recoveryAvailable.mockResolvedValue(false);
    const page = await PaymentResultPage({});
    const html = renderToStaticMarkup(page);
    expect(mocks.recoveryAvailable).toHaveBeenCalledWith(expect.anything(), { vendorId: "vendor-1", orderId: `order-credited-${status}` });
    expect(findElementByHref(page, `/checkout/recover/${credited.id}`)).toBeNull();
    expect(html).not.toContain("恢復原加購訂單");
    expect(html).not.toContain('href="/checkout/vendor-1/product-1"');
  });
  it("shows the verified callback notice and actual order state without raw identifiers", async () => {
    const html = renderToStaticMarkup(await PaymentResultPage({ searchParams: Promise.resolve({ payment: "updated" }) }));

    expect(html).toContain("已收到付款結果");
    expect(html).toContain("付款完成");
    expect(html).toContain("CD-SAFE-001");
    expect(html).toContain("b***@example.test");
    expect(html).toContain('href="/support/requests"');
    expect(html).toContain('href="/support/orders/grant-paid"');
    expect(html).toContain("查看商品與履約進度");
    expect(html).toContain("text-blue-700");
    expect(html).toContain("underline-offset-2");
    expect(html).not.toContain(">grant-paid<");
  });

  it("keeps a delayed callback neutral and shows the persisted pending order state", async () => {
    mocks.resolveBuyerSupportGrants.mockResolvedValue([grant("pending_payment")]);

    const html = renderToStaticMarkup(await PaymentResultPage({ searchParams: Promise.resolve({ payment: "pending" }) }));

    expect(html).toContain("付款結果仍在確認");
    expect(html).toContain("等待付款確認");
    expect(html).toContain("請稍後重新整理");
    expect(html).not.toContain("付款完成");
    expect(html).not.toContain("重新嘗試付款");
  });

  it.each(["payment_failed", "expired"])("offers a server-derived fresh checkout path for %s without retrying the old transaction", async (status) => {
    mocks.resolveBuyerSupportGrants.mockResolvedValue([grant(status)]);

    const page = await PaymentResultPage({ searchParams: Promise.resolve({ payment: "updated" }) });
    const retryCta = findElementByHref(page, "/checkout/vendor-1/product-1");
    const supportLink = findElementByHref(page, "/support/requests");
    const html = renderToStaticMarkup(page);

    expect(html).toContain('href="/checkout/vendor-1/product-1"');
    expect(retryCta?.type, "payment retry must use a native anchor for hard navigation").toBe("a");
    expect(supportLink?.type, "non-checkout navigation must remain a Next Link").not.toBe("a");
    expect(html).toContain("回到商品重新嘗試付款");
    expect(html).toContain("建立新的安全付款嘗試");
    expect(html).toContain("不會直接重送舊交易");
  });

  it.each(["paid", "pending_payment", "partially_refunded", "refunded", "cancelled"])("does not offer duplicate payment for %s", async (status) => {
    mocks.resolveBuyerSupportGrants.mockResolvedValue([grant(status)]);

    const html = renderToStaticMarkup(await PaymentResultPage({ searchParams: Promise.resolve({ payment: "updated" }) }));

    expect(html).not.toContain("重新嘗試付款");
    expect(html).not.toContain('href="/checkout/vendor-1/product-1"');
  });

  it("fails safely for an unknown outcome or a browser without an order capability", async () => {
    mocks.resolveBuyerSupportGrants.mockResolvedValue([]);

    const html = renderToStaticMarkup(await PaymentResultPage({ searchParams: Promise.resolve({ payment: "private-marker" }) }));

    expect(paymentReturnOutcome("private-marker")).toBe("unknown");
    expect(html).toContain("查看訂單付款狀態");
    expect(html).toContain("目前瀏覽器找不到可顯示的訂單");
    expect(html).toContain('href="/support"');
    expect(html).not.toContain("private-marker");
  });
});

it("offers mailbox verification for paid orders without exposing a portal capability", async () => {
  const html = renderToStaticMarkup(await PaymentResultPage({}));
  expect(html).toContain("前往學員中心，驗證 Email"); expect(html).toContain('name="grantId"'); expect(html).not.toContain("purpose=checkout"); expect(html).not.toContain("/access?token=");
});

describe("learner-centre entry left open past its CSRF token", () => {
  it("explains the stale entry and keeps the page's payment outcome on the form", async () => {
    const html = renderToStaticMarkup(await PaymentResultPage({ searchParams: Promise.resolve({ payment: "updated", error: "form_expired" }) }));
    expect(html).toContain("頁面停留太久，為了安全已經失效。請再按一次下方的「前往學員中心，驗證 Email」。");
    expect(html).toMatch(/<p role="alert"[^>]*>頁面停留太久/u);
    expect(html).toContain('<input type="hidden" name="payment" value="updated"/>');
    expect(html).toContain("已收到付款結果");
  });

  it("adds no notice for other error values and no payment field for an unknown outcome", async () => {
    const html = renderToStaticMarkup(await PaymentResultPage({ searchParams: Promise.resolve({ payment: "private-marker", error: "other" }) }));
    expect(html).not.toContain("頁面停留太久");
    expect(html).not.toContain('name="payment"');
    expect(html).not.toContain("private-marker");
  });
});
