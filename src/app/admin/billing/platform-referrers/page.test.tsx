import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requireFinanceAdmin: vi.fn(), list: vi.fn() }));
vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/lib/db", () => ({ getDb: () => ({}) }));
vi.mock("@/lib/admin-platform-referrers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/admin-platform-referrers")>()), listPlatformReferrers: mocks.list,
}));
vi.mock("@/app/actions/platform-referral-terms-actions", () => ({ setPlatformReferralTermsAction: vi.fn(), endPlatformReferralTermsAction: vi.fn() }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => <input type="hidden" name="csrfToken" value="csrf-test" /> }));

import AdminPlatformReferrersPage from "./page";

const level = {
  monthKey: "2026-12", tier: "advanced", payingVendorCount: 11, currentPayingVendorCount: 12, commissionRateBps: 2_200, discountBps: 800, negotiated: false, nextMonthCommissionRateBps: null,
};
const referrer = {
  ownerUserId: "referrer-1", name: "推薦人甲", email: "referrer@example.test", accountStatus: "active", codes: [{ code: "k7p3mx9qrt", selfServe: true, isActive: true }],
  commissionCents: 123_400, payingVendorCount: 12, level, terms: null as null | Record<string, unknown>,
};
const render = async (params: Record<string, string | string[]> = {}) => renderToStaticMarkup(await AdminPlatformReferrersPage({ searchParams: Promise.resolve(params) }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireFinanceAdmin.mockResolvedValue({ member: { id: "finance-admin" } });
  mocks.list.mockResolvedValue({ rows: [referrer], total: 1, page: 1, pageCount: 1 });
});

describe("/admin/billing/platform-referrers", () => {
  it("reads nothing before the finance administrator guard", async () => {
    mocks.requireFinanceAdmin.mockRejectedValue(new Error("redirect:/login"));
    await expect(render()).rejects.toThrow("redirect:/login");
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("shows the level, merchants, total commission and a form without an agreement to end", async () => {
    const html = await render();
    for (const text of ["推薦人甲", "referrer@example.test", "k7p3mx9qrt", "12 家", "進階", "92 折／22%", "NT$1,234", "設定個別約定"]) expect(html).toContain(text);
    expect(html).toContain('name="ownerUserId" value="referrer-1"');
    expect(html).toContain('name="expectedTermsId" value=""');
    expect(html).toContain('max="15"');
    expect(html).toContain('max="35"');
    expect(html).not.toContain("結束個別約定");
  });

  it("shows the agreement with its reason, and sends the one that was shown", async () => {
    mocks.list.mockResolvedValue({
      rows: [{ ...referrer, level: { ...level, negotiated: true, nextMonthCommissionRateBps: 3_500 }, terms: { id: "terms-1", discountBps: 1_200, commissionRateBps: 3_500, reason: "<b>合作夥伴</b>", startedAt: new Date("2026-12-10T00:00:00Z") } }],
      total: 60, page: 2, pageCount: 3,
    });
    const html = await render({ q: "推薦", page: "2" });
    expect(mocks.list).toHaveBeenCalledWith(expect.anything(), { query: "推薦", page: 2 });
    expect(html).toContain("約定折扣 12%、佣金 35%。原因：&lt;b&gt;合作夥伴&lt;/b&gt;");
    expect(html).toContain("下個月 1 日起佣金 35%。");
    expect(html.match(/name="expectedTermsId" value="terms-1"/gu)).toHaveLength(2);
    expect(html).toContain('name="listPage" value="2"');
    expect(html).toContain("q=%E6%8E%A8%E8%96%A6");
    expect(html).toContain("page=3");
    expect(html).toContain("第 2 頁，共 3 頁");
  });

  it("offers no agreement to a referrer without a self-serve code", async () => {
    mocks.list.mockResolvedValue({ rows: [{ ...referrer, level: null, codes: [{ code: "ADMIN10", selfServe: false, isActive: false }] }], total: 1, page: 1, pageCount: 1 });
    const html = await render();
    expect(html).toContain("管理員建立，已停用");
    expect(html).toContain("沒有自助推薦碼，不能設定個別約定。");
    expect(html).not.toContain('name="discountPercent"');
  });

  it("shows fixed messages only, never the text of the URL", async () => {
    expect(await render({ status: "terms_set" })).toContain("折扣立即生效，佣金比例從下個月 1 日開始");
    expect(await render({ error: "invalid_rate" })).toContain("佣金比例要填 1 到 35 的整數");
    const html = await render({ error: "<script>alert(1)</script>" });
    expect(html).toContain("操作沒有完成");
    expect(html).not.toContain("alert(1)");
    mocks.list.mockResolvedValue({ rows: [], total: 0, page: 1, pageCount: 1 });
    expect(await render({ q: "沒有人" })).toContain("找不到符合的推薦人");
    expect(await render()).toContain("還沒有使用者取得推薦碼。");
  });
});
