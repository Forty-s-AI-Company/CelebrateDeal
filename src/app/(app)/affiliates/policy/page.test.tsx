import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorManagerContext: vi.fn(),
  getMerchantAffiliatePolicy: vi.fn(),
  productFindMany: vi.fn(),
  productFindFirst: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireVendorManagerContext: mocks.requireVendorManagerContext }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ product: { findMany: mocks.productFindMany, findFirst: mocks.productFindFirst } }) }));
vi.mock("@/lib/merchant-affiliate-policy-service", () => ({ getMerchantAffiliatePolicy: mocks.getMerchantAffiliatePolicy }));
vi.mock("@/lib/csrf", () => ({ getCsrfToken: async () => "csrf-test-token", CSRF_FIELD_NAME: "_csrf" }));
vi.mock("@/components/merchant-affiliate-policy-form", () => ({ MerchantAffiliatePolicyForm: () => <form data-policy-form="" /> }));

import AffiliatePolicyPage from "./page";

const terms = { schemaVersion: 1, currency: "TWD", maxTotalBps: 10000, tiers: [{ minQuantity: 1, maxQuantity: null, rateBps: 1000 }], uplines: [], productOverrides: [] };

async function html(ignoredLegacyUplines: boolean) {
  mocks.getMerchantAffiliatePolicy.mockResolvedValue({ revision: 2, policy: { id: "policy-1", version: 2, terms, ignoredLegacyUplines } });
  return renderToStaticMarkup(await AffiliatePolicyPage({ searchParams: Promise.resolve({}) }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireVendorManagerContext.mockResolvedValue({ vendor: { id: "vendor-1", enabledFeatureModules: ["affiliate_program"] }, auth: { user: { id: "user-1" } } });
  mocks.productFindMany.mockResolvedValue([]);
});

describe("聯盟佣金政策頁：舊上線設定提示（D-35）", () => {
  it("舊政策原本有上線層級時顯示已停用提示，並以 vendor 查詢政策", async () => {
    const markup = await html(true);
    expect(markup).toContain("data-legacy-uplines-notice");
    expect(markup).toContain("團隊上線佣金已停用");
    expect(mocks.getMerchantAffiliatePolicy).toHaveBeenCalledWith(expect.anything(), { vendorId: "vendor-1", userId: "user-1" });
  });

  it("政策沒有舊上線設定時不顯示提示", async () => {
    const markup = await html(false);
    expect(markup).not.toContain("data-legacy-uplines-notice");
    expect(markup).not.toContain("團隊上線佣金已停用");
  });
});
