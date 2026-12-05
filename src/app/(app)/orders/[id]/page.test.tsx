import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorManagerMember: vi.fn(),
  findFirst: vi.fn(),
  findMany: vi.fn(),
  notFound: vi.fn(),
  detail: vi.fn<(props: Record<string, unknown>) => null>(() => null),
}));

vi.mock("@/lib/auth", () => ({ requireVendorManagerMember: mocks.requireVendorManagerMember }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ commerceOrder: { findFirst: mocks.findFirst }, commerceOrderItem: { findMany: mocks.findMany } }) }));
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
    const props = await render({ status: "expired", events: [{ id: "event-1" }], primaryPaymentTransaction: { status: "paid", refundedAmountCents: 0 } });
    expect(mocks.findFirst).toHaveBeenNthCalledWith(2, {
      where: { id: "order-current", vendorId: "vendor-current" },
      select: {
        status: true,
        primaryPaymentTransaction: { select: { status: true, refundedAmountCents: true } },
        events: { where: { vendorId: "vendor-current", eventType: "payment.oversold" }, take: 1, select: { id: true } },
      },
    });
    expect(props.oversold).toEqual({ state: "pending_refund", refundedAmountCents: 0 });
  });

  it("passes the payment's refunded amount once refunded, and nothing for an ordinary order", async () => {
    expect((await render({ status: "expired", events: [{ id: "event-1" }], primaryPaymentTransaction: { status: "refunded", refundedAmountCents: 5000 } })).oversold)
      .toEqual({ state: "refunded", refundedAmountCents: 5000 });
    expect((await render({ status: "expired", events: [], primaryPaymentTransaction: { status: "paid", refundedAmountCents: 0 } })).oversold).toBeNull();
    expect((await render(null)).oversold).toBeNull();
  });
});