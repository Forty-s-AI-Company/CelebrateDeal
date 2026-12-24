import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ grant: vi.fn(), confirming: vi.fn(), offer: vi.fn() }));
const db = vi.hoisted(() => ({ synthetic: true }));
vi.mock("next/headers", () => ({ cookies: async () => ({ getAll: () => [] }) }));
vi.mock("next/navigation", () => ({ notFound: (): never => { throw new Error("not_found"); } }));
vi.mock("@/lib/db", () => ({ getDb: () => db }));
vi.mock("@/lib/csrf", () => ({ getCsrfToken: async () => "csrf-synthetic" }));
vi.mock("@/lib/buyer-support-access", () => ({ resolveBuyerSupportGrant: mocks.grant }));
vi.mock("@/lib/buyer-repay-guard", () => ({ sourceOrdersWithAddOnConfirming: mocks.confirming }));
vi.mock("@/lib/post-purchase-upsell-access", () => ({ resolvePaidOrderPostPurchaseOffer: mocks.offer }));
vi.mock("@/app/checkout/upsell/upsell-offer", () => ({ UpsellOffer: ({ grantId }: { grantId: string }) => <p>offer:{grantId}</p> }));

import CheckoutUpsellPage from "./page";

const open = async () => renderToStaticMarkup(await CheckoutUpsellPage({ searchParams: Promise.resolve({ grant: "grant-1" }) }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.grant.mockResolvedValue({ id: "grant-1", vendorId: "vendor-1", orderId: "order-1", order: { status: "paid" } });
  mocks.confirming.mockResolvedValue(new Set());
  mocks.offer.mockResolvedValue({ offer: { productId: "add-on" } });
});

describe("post-purchase offer page (PAY-09)", () => {
  it("does not offer the add-on while its earlier payment is being confirmed", async () => {
    mocks.confirming.mockResolvedValue(new Set(["order-1"]));
    const html = await open();
    expect(html).toContain("加購付款結果確認中");
    expect(html).toContain("請先不要重複加購");
    expect(html).toContain('href="/checkout/result"');
    expect(html).not.toContain("offer:");
    expect(mocks.offer).not.toHaveBeenCalled();
    expect(mocks.confirming).toHaveBeenCalledWith(db, [{ vendorId: "vendor-1", id: "order-1" }], expect.any(Date));
  });

  it("offers it otherwise, and only for a paid order of this buyer", async () => {
    expect(await open()).toContain("offer:grant-1");
    mocks.grant.mockResolvedValue({ id: "grant-1", vendorId: "vendor-1", orderId: "order-1", order: { status: "expired" } });
    await expect(open()).rejects.toThrow("not_found");
    mocks.grant.mockResolvedValue(null);
    await expect(open()).rejects.toThrow("not_found");
    expect(mocks.confirming).toHaveBeenCalledOnce();
  });
});
