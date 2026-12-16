import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/actions/support-case-actions", () => ({ createSupportCaseAction: vi.fn() }));
vi.mock("@/app/actions/commerce-order-actions", () => ({
  grantCommerceEntitlementAction: vi.fn(),
  transitionServiceFulfillmentAction: vi.fn(),
}));
vi.mock("@/components/csrf-field", () => ({
  CsrfField: () => <input type="hidden" name="_csrf" value="synthetic" />,
}));
vi.mock("@/components/form-submit-button", () => ({
  FormSubmitButton: ({ children, pendingChildren, pendingMessage, className }: {
    children: React.ReactNode; pendingChildren?: React.ReactNode; pendingMessage?: string; className?: string;
  }) => <button type="submit" className={className} data-pending-label={String(pendingChildren)} data-pending-message={pendingMessage}>{children}</button>,
}));

import { CommerceOrderDetail } from "@/components/commerce-order-detail";
import type { CommerceOrderDetailRecord } from "@/lib/commerce-order-read-model";

function order(overrides: Partial<CommerceOrderDetailRecord> = {}) {
  return {
    id: "order-1", vendorId: "vendor-1", orderNumber: "CD-100", status: "paid",
    currency: "TWD", totalAmountCents: 10_000, refundedAmountCents: 0,
    buyerMaskedName: "王＊明", buyerMaskedEmail: "w***@example.test", buyerMaskedPhone: null,
    shippingMaskedSummary: null, createdAt: new Date("2026-08-08T00:00:00.000Z"),
    items: [], events: [], refunds: [], supportCases: [],
    ...overrides,
  } as unknown as CommerceOrderDetailRecord;
}

describe("CommerceOrderDetail support workflow", () => {
  it("renders an encrypted case intake with pending feedback instead of a URL-only escape hatch", () => {
    const html = renderToStaticMarkup(<CommerceOrderDetail order={order()} pii={null} />);

    expect(html).toContain("客服案件");
    expect(html).toContain('name="category"');
    expect(html).toContain('name="priority"');
    expect(html).toContain('name="summary"');
    expect(html).toContain('name="intakeKey"');
    expect(html).toContain('data-pending-label="建立中…"');
    expect(html).toContain("退款請求只會交給平台財務，不會直接呼叫付款服務");
  });

  it("links an existing case using only its persisted tenant projection", () => {
    const html = renderToStaticMarkup(<CommerceOrderDetail order={order({
      supportCases: [{
        id: "case-1", caseNumber: "SC-20260808-A1B2C3D4", category: "access", priority: "p1",
        status: "in_progress", assignedMember: { user: { name: "客服一號" } }, refundHandoff: null,
      }] as CommerceOrderDetailRecord["supportCases"],
    })} pii={null} />);

    expect(html).toContain('href="/support-cases/case-1"');
    expect(html).toContain("SC-20260808-A1B2C3D4");
    expect(html).toContain("客服一號");
  });

  it("keeps a refunded shipped parcel actionable until the merchant records its real outcome", () => {
    const html = renderToStaticMarkup(<CommerceOrderDetail order={order({
      status: "refunded",
      refundedAmountCents: 10_000,
      items: [{
        id: "item-1",
        productName: "實體商品",
        quantity: 1,
        unitPriceCents: 10_000,
        fulfillmentType: "physical",
        shippingFulfillment: {
          id: "shipping-1",
          status: "refund_review",
          revision: 4,
          carrierName: "測試物流",
          trackingNumber: "TRACK-1234",
          trackingUrl: null,
        },
        entitlement: null,
        serviceFulfillment: null,
      }] as unknown as CommerceOrderDetailRecord["items"],
    })} pii={null} />);

    expect(html).toContain("退款後待物流確認");
    expect(html).toContain('action="/api/orders/shipping"');
    expect(html).toContain('method="post"');
    expect(html).toContain("這筆訂單已全額退款，但包裹先前已出貨");
    expect(html).toContain('name="nextStatus" value="returned"');
    expect(html).toContain('name="nextStatus" value="delivered"');
    expect(html).toContain("標記包裹已退回");
    expect(html).toContain("標記仍已送達");
    expect(html).toContain('data-pending-label="結案中…"');
    expect(html).toContain("正在記錄包裹退回結果，請勿重複送出");
  });

  it("renders decrypted custom answers but never an unavailable envelope", () => {
    const html = renderToStaticMarkup(<CommerceOrderDetail order={order({
      items: [{ id: "item-1", productName: "客製商品", quantity: 1, unitPriceCents: 100, fulfillmentType: "physical", shippingFulfillment: null, entitlement: null, serviceFulfillment: null }] as unknown as CommerceOrderDetailRecord["items"],
    })} pii={null} customCheckoutAnswersByItemId={{
      "item-1": { fields: [{ key: "engraving", label: "刻字內容", type: "text", required: true }], answers: { engraving: "生日快樂" }, unavailable: false },
    }} />);
    expect(html).toContain("買家自訂資料");
    expect(html).toContain("生日快樂");

    const unavailable = renderToStaticMarkup(<CommerceOrderDetail order={order({
      items: [{ id: "item-1", productName: "客製商品", quantity: 1, unitPriceCents: 100, fulfillmentType: "physical", shippingFulfillment: null, entitlement: null, serviceFulfillment: null }] as unknown as CommerceOrderDetailRecord["items"],
    })} pii={null} customCheckoutAnswersByItemId={{
      "item-1": { fields: [], answers: null, unavailable: true },
    }} />);
    expect(unavailable).toContain("暫時無法解密");
    expect(unavailable).not.toContain("v1.fake-envelope");
  });
});

describe("CommerceOrderDetail oversold presentation (A7 PR ③)", () => {
  const events = [
    { id: "event-refund", eventType: "refund.oversold", occurredAt: new Date("2026-12-05T02:00:00.000Z") },
    { id: "event-oversold", eventType: "payment.oversold", occurredAt: new Date("2026-12-05T01:00:00.000Z") },
    { id: "event-created", eventType: "order.created", occurredAt: new Date("2026-12-05T00:00:00.000Z") },
  ];

  it("tells the merchant not to fulfil and labels the timeline in Chinese", () => {
    const html = renderToStaticMarkup(<CommerceOrderDetail
      order={order({ status: "expired", events } as never)}
      pii={null}
      oversold={{ state: "pending_refund", refund: { kind: "platform", cents: 0 } }}
    />);
    expect(html).toMatch(/<span class="[^"]*text-red-700[^"]*">超賣待處理<\/span>/u);
    expect(html).toContain("已收款、平台將退款，不需出貨");
    expect(html).toContain("請不要出貨或開通");
    expect(html).not.toContain("付款逾期");
    expect(html).toContain("已收款，但商品已售完（待平台退款）");
    expect(html).toContain("平台退款（售完訂單）");
    // Other event types keep their stored code.
    expect(html).toContain("order.created");
    expect(html).not.toContain(">payment.oversold<");
  });

  it("shows the payment's refunded amount and 超賣已退款 once refunded", () => {
    const html = renderToStaticMarkup(<CommerceOrderDetail
      order={order({ status: "expired", refundedAmountCents: 0, events } as never)}
      pii={null}
      oversold={{ state: "refunded", refund: { kind: "platform", cents: 10_000 } }}
    />);
    expect(html).toMatch(/<span class="[^"]*text-slate-600[^"]*">超賣已退款<\/span>/u);
    expect(html).toMatch(/累計退款<\/p><p[^>]*>NT\$100<\/p>/u);
    expect(html).toContain("平台已退款給買家");
    expect(html).not.toContain("平台會把款項全額退給買家");
  });

  it("says 已由金流退款 when finance closed the work item as refunded at the provider (review M-2)", () => {
    const html = renderToStaticMarkup(<CommerceOrderDetail
      order={order({ status: "expired", refundedAmountCents: 0, events } as never)}
      pii={null}
      oversold={{ state: "refunded", refund: { kind: "provider" } }}
    />);
    expect(html).toContain("超賣已退款");
    expect(html).toMatch(/累計退款<\/p><p[^>]*>已由金流退款<\/p>/u);
  });

  it("shows a partial platform refund while the order is still waiting for the rest", () => {
    const html = renderToStaticMarkup(<CommerceOrderDetail
      order={order({ status: "expired", refundedAmountCents: 0, events } as never)}
      pii={null}
      oversold={{ state: "pending_refund", refund: { kind: "platform", cents: 4_000 } }}
    />);
    expect(html).toContain("超賣待處理");
    expect(html).toMatch(/累計退款<\/p><p[^>]*>NT\$40<\/p>/u);
    expect(html).toContain("平台會把款項全額退給買家");
  });

  it("keeps the ordinary badge without an oversold state", () => {
    const html = renderToStaticMarkup(<CommerceOrderDetail order={order({ status: "expired" } as never)} pii={null} />);
    expect(html).toContain("付款逾期");
    expect(html).not.toContain("超賣");
  });
});