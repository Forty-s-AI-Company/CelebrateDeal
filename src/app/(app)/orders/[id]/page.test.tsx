import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorManagerMember: vi.fn(),
  findFirst: vi.fn(),
  findMany: vi.fn(),
  webhookFindMany: vi.fn(),
  notFound: vi.fn(),
  detail: vi.fn<(props: Record<string, unknown>) => null>(() => null),
}));

vi.mock("@/lib/auth", () => ({ requireVendorManagerMember: mocks.requireVendorManagerMember }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ commerceOrder: { findFirst: mocks.findFirst }, commerceOrderItem: { findMany: mocks.findMany }, webhookEvent: { findMany: mocks.webhookFindMany } }) }));
vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));
vi.mock("@/components/commerce-order-detail", () => ({ CommerceOrderDetail: mocks.detail }));
vi.mock("@/lib/commerce-order-pii", () => ({ revealCommerceOrderPii: () => null }));
vi.mock("@/components/ui", () => ({ PageHeader: () => <header /> }));

import OrderDetailPage from "./page";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireVendorManagerMember.mockResolvedValue({ vendor: { id: "vendor-current" } });
  mocks.findFirst.mockResolvedValue(null);
  mocks.findMany.mockResolvedValue([]);
  mocks.webhookFindMany.mockResolvedValue([]);
  mocks.notFound.mockImplementation(() => {
    throw new Error("NEXT_NOT_FOUND");
  });
});

describe("/orders/[id] tenant boundary", () => {
  it("queries by both order id and current vendor before rendering not-found", async () => {
    await expect(OrderDetailPage({
      params: Promise.resolve({ id: "order-foreign" }),
      searchParams: Promise.resolve({}),
    })).rejects.toThrow("NEXT_NOT_FOUND");

    expect(mocks.requireVendorManagerMember).toHaveBeenCalledExactlyOnceWith("/orders/order-foreign");
    expect(mocks.findFirst).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { id: "order-foreign", vendorId: "vendor-current" },
    }));
    expect(mocks.notFound).toHaveBeenCalledExactlyOnceWith();
  });
});

describe("/orders/[id] oversold state (A7 PR ③)", () => {
  async function render(oversoldRecord: unknown) {
    mocks.findFirst
      .mockResolvedValueOnce({ id: "order-current", orderNumber: "CD-1", status: "expired", buyerEncryptedEnvelope: "x", shippingEncryptedEnvelope: null })
      .mockResolvedValueOnce(oversoldRecord);
    const element = await OrderDetailPage({ params: Promise.resolve({ id: "order-current" }), searchParams: Promise.resolve({}) });
    // Render the fragment's children so the mocked detail receives its props.
    renderToStaticMarkup(element);
    return mocks.detail.mock.calls.at(-1)?.[0] as { oversold: unknown };
  }

  it("reads the oversold event and payment status in a second query bound to the current vendor", async () => {
    const props = await render({ vendorId: "vendor-current", status: "expired", primaryPaymentTransactionId: "payment-1", events: [{ id: "event-1" }], primaryPaymentTransaction: { status: "paid", refundedAmountCents: 0 } });
    expect(mocks.findFirst).toHaveBeenNthCalledWith(2, {
      where: { id: "order-current", vendorId: "vendor-current" },
      select: {
        vendorId: true,
        status: true,
        primaryPaymentTransactionId: true,
        primaryPaymentTransaction: { select: { status: true, refundedAmountCents: true } },
        events: { where: { vendorId: "vendor-current", eventType: "payment.oversold" }, take: 1, select: { id: true } },
      },
    });
    expect(props.oversold).toEqual({ state: "pending_refund", refund: { kind: "platform", cents: 0 } });
    // The work-item lookup is bound to the order's vendor and reads no payload.
    expect(mocks.webhookFindMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        status: "manual_reconciliation_resolved",
        errorMessage: "Closed manually by platform finance (refunded_at_provider)",
        OR: [{ vendorId: "vendor-current", eventId: { in: ["manual:oversold:payment-1"] } }],
      },
      select: { eventId: true },
    });
  });

  it("shows a work item closed as refunded at the provider as refunded (review M-2)", async () => {
    mocks.webhookFindMany.mockResolvedValue([{ eventId: "manual:oversold:payment-1" }]);
    const props = await render({ vendorId: "vendor-current", status: "expired", primaryPaymentTransactionId: "payment-1", events: [{ id: "event-1" }], primaryPaymentTransaction: { status: "paid", refundedAmountCents: 0 } });
    expect(props.oversold).toEqual({ state: "refunded", refund: { kind: "provider" } });
  });

  it("passes the payment's refunded amount once refunded, and nothing for an ordinary order", async () => {
    expect((await render({ vendorId: "vendor-current", status: "expired", primaryPaymentTransactionId: "payment-1", events: [{ id: "event-1" }], primaryPaymentTransaction: { status: "refunded", refundedAmountCents: 5000 } })).oversold)
      .toEqual({ state: "refunded", refund: { kind: "platform", cents: 5000 } });
    mocks.webhookFindMany.mockClear();
    expect((await render({ vendorId: "vendor-current", status: "expired", primaryPaymentTransactionId: "payment-1", events: [], primaryPaymentTransaction: { status: "paid", refundedAmountCents: 0 } })).oversold).toBeNull();
    // No oversold event: the work item is never looked up.
    expect(mocks.webhookFindMany).not.toHaveBeenCalled();
    expect((await render(null)).oversold).toBeNull();
  });
});