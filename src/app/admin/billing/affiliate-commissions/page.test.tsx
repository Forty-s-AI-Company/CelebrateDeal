import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requireFinanceAdmin: vi.fn(), list: vi.fn(), closures: vi.fn() }));

vi.mock("@/app/actions/affiliate-actions", () => ({ voidAffiliateCommissionAction: vi.fn() }));
vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/lib/db", () => ({ getDb: () => ({}) }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => <input type="hidden" name="_csrf" value="csrf-admin" /> }));
vi.mock("@/components/form-submit-button", () => ({
  FormSubmitButton: ({ children, confirmMessage }: { children: React.ReactNode; confirmMessage?: string }) => <button type="submit" data-confirm-message={confirmMessage}>{children}</button>,
}));
vi.mock("@/lib/admin-affiliate-commissions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/admin-affiliate-commissions")>()),
  listAdminAffiliateCommissions: mocks.list,
  listTransferredClosures: mocks.closures,
}));

import AdminAffiliateCommissionsPage from "./page";

const row = {
  id: "commission-1", vendorName: "示範商家", affiliateName: "推廣夥伴", code: "REF-1", orderNumber: "CD-1", monthKey: "2026-07",
  commissionAmountCents: 50_000, balanceCents: 30_000 as number | null, status: "pending", createdAt: new Date("2026-07-02T04:00:00.000Z"),
};
const page = (params: Record<string, string | string[]> = {}) => AdminAffiliateCommissionsPage({ searchParams: Promise.resolve(params) });
const render = async (params: Record<string, string | string[]> = {}) => renderToStaticMarkup(await page(params));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireFinanceAdmin.mockResolvedValue({ member: { id: "admin-1", role: "platform_admin" } });
  mocks.list.mockResolvedValue({ rows: [row], total: 1, page: 1, pageCount: 1, truncated: false });
  mocks.closures.mockResolvedValue({ rows: [], total: 0 });
});

describe("/admin/billing/affiliate-commissions", () => {
  it("reads nothing before the platform finance guard lets the visitor in", async () => {
    mocks.requireFinanceAdmin.mockRejectedValue(new Error("redirect:/dashboard"));
    await expect(page()).rejects.toThrow("redirect:/dashboard");
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.closures).not.toHaveBeenCalled();
  });

  it("shows every column, and says before confirming that a void means not paying the affiliate", async () => {
    const html = await render();
    for (const text of ["示範商家", "推廣夥伴", "REF-1", "CD-1", "2026-07", "$500", "$300", "待核准", "作廢佣金"]) expect(html).toContain(text);
    expect(html).toContain("作廢等於不付這筆錢，推廣者不會收到這筆佣金");
    expect(html).toContain("不要為了讓商家的出款結案而作廢正常的佣金");
    expect(html).toContain("目前沒有這種出款。");
  });

  it("keeps the search, filters and page in the void form and the paging links", async () => {
    mocks.list.mockResolvedValue({ rows: [row], total: 140, page: 2, pageCount: 3, truncated: false });
    const html = await render({ q: "星光", by: "affiliate", month: "2026-07", status: "pending", page: "2" });
    expect(mocks.list).toHaveBeenCalledWith(expect.anything(), { query: "星光", field: "affiliate", month: "2026-07", status: "pending", page: 2 });
    for (const [name, value] of [["origin", "affiliate-commissions"], ["listQuery", "星光"], ["listBy", "affiliate"], ["listMonth", "2026-07"], ["listStatus", "pending"], ["listPage", "2"]]) {
      expect(html).toContain(`name="${name}" value="${value}"`);
    }
    const query = "q=%E6%98%9F%E5%85%89&amp;by=affiliate&amp;month=2026-07&amp;status=pending";
    expect(html).toContain(`href="/admin/billing/affiliate-commissions?${query}"`);
    expect(html).toContain(`href="/admin/billing/affiliate-commissions?${query}&amp;page=3"`);
    expect(html).toContain("清除搜尋條件");
  });

  it("offers the void only where the action accepts it, with its own text for a paid commission", async () => {
    mocks.list.mockResolvedValue({ rows: [{ ...row, status: "paid" }], total: 1, page: 1, pageCount: 1, truncated: false });
    const paid = await render();
    expect(paid).toContain("這筆佣金已經付給推廣者");
    expect(paid).not.toContain("推廣者不會收到這筆佣金");

    mocks.list.mockResolvedValue({ rows: [{ ...row, status: "paid", balanceCents: 0 }, { ...row, id: "c2", status: "void", balanceCents: 0 }], total: 2, page: 1, pageCount: 1, truncated: false });
    const closed = await render();
    expect(closed).not.toContain("作廢佣金");
    expect(closed).toContain("帳目餘額已經是 0");
    expect(closed).toContain("已作廢，不能再操作。");
  });

  it("does not show an unknown balance as 0", async () => {
    mocks.list.mockResolvedValue({ rows: [{ ...row, balanceCents: null }], total: 1, page: 1, pageCount: 1, truncated: false });
    expect(await render()).toContain("尚無帳目");
  });

  it("tells apart no commission at all, no match and a page past the end", async () => {
    mocks.list.mockResolvedValue({ rows: [], total: 0, page: 1, pageCount: 1, truncated: false });
    expect(await render()).toContain("目前還沒有任何聯盟佣金。");
    expect(await render({ q: "nobody" })).toContain("找不到符合條件的佣金");
    mocks.list.mockResolvedValue({ rows: [row], total: 60, page: 2, pageCount: 2, truncated: false });
    expect(await render({ page: "9" })).toContain("指定的第 9 頁已超出範圍");
  });

  it("shows fixed messages for the void's outcome and never echoes the parameter", async () => {
    expect(await render({ result: "voided" })).toContain("已作廢這筆聯盟佣金並寫入沖回紀錄");
    expect(await render({ result: "reversed" })).toContain("已沖回這筆已付款佣金的帳目");
    for (const [error, message] of [["commission", "已作廢或找不到"], ["already_reversed", "系統沒有重複沖回"], ["conflict", "作廢沒有完成"], ["dispute_open", "尚未結案的拒付爭議"]]) {
      const html = await render({ error: error!, result: "voided" });
      expect(html).toContain('role="alert"');
      expect(html).toContain(message);
      expect(html).not.toContain("已作廢這筆聯盟佣金並寫入沖回紀錄");
    }
    for (const params of [{ error: "constructor" }, { error: "<b>x</b>" }, { error: ["conflict", "x"] }]) {
      const html = await render(params);
      expect(html).not.toContain('role="alert"');
      expect(html).not.toContain("&lt;b&gt;");
    }
  });

  it("lists payouts the merchant closed after saying the money was already transferred", async () => {
    mocks.closures.mockResolvedValue({
      total: 1,
      rows: [{ id: "log-1", closedAt: new Date("2026-08-01T00:00:00.000Z"), vendorName: "已轉帳商家", affiliateName: "已收款夥伴", monthKey: "2026-06", outcomeReason: "商家回報已經轉帳：8/1 匯款", exportedNetCents: 12_300, total: 1 }],
    });
    const html = await render();
    for (const text of ["已轉帳商家", "已收款夥伴", "$123", "8/1 匯款", 'href="#transferred-closures"']) expect(html).toContain(text);
  });
});
