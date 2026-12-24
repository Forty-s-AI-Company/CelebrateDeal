import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requireFinanceAdmin: vi.fn(), list: vi.fn(), closures: vi.fn(), voided: vi.fn() }));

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
  findVoidedCommission: mocks.voided,
}));

import AdminAffiliateCommissionsPage from "./page";

const row = {
  id: "commission-1", vendorName: "示範商家", affiliateName: "推廣夥伴", code: "REF-1", orderNumber: "CD-1", monthKey: "2026-07",
  commissionAmountCents: 50_000, balanceCents: 30_000 as number | null, status: "pending", hasOpenDispute: false, createdAt: new Date("2026-07-02T04:00:00.000Z"),
};
const page = (params: Record<string, string | string[]> = {}) => AdminAffiliateCommissionsPage({ searchParams: Promise.resolve(params) });
const render = async (params: Record<string, string | string[]> = {}) => renderToStaticMarkup(await page(params));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireFinanceAdmin.mockResolvedValue({ member: { id: "admin-1", role: "platform_admin" } });
  mocks.list.mockResolvedValue({ rows: [row], total: 1, page: 1, pageCount: 1, truncated: false });
  mocks.closures.mockResolvedValue({ rows: [], total: 0 });
  mocks.voided.mockResolvedValue(null);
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
    for (const text of ["正常付清的佣金不需要作廢或沖回", "沖回後不能復原", "商家的佣金明細會顯示金額不一致", "推廣者帳本的淨額會減少", ">沖回已付款佣金</button>"]) expect(paid).toContain(text);
    expect(paid).not.toContain(">作廢佣金</button>");

    mocks.list.mockResolvedValue({ rows: [{ ...row, status: "paid", balanceCents: 0 }, { ...row, id: "c2", status: "void", balanceCents: 0 }], total: 2, page: 1, pageCount: 1, truncated: false });
    const closed = await render();
    expect(closed).not.toContain("作廢佣金");
    expect(closed).not.toContain("沖回已付款佣金");
    expect(closed).toContain("帳目餘額已經是 0");
    expect(closed).toContain("已作廢，不能再操作。");
  });

  it("does not show an unknown balance as 0", async () => {
    mocks.list.mockResolvedValue({ rows: [{ ...row, balanceCents: null }], total: 1, page: 1, pageCount: 1, truncated: false });
    const html = await render();
    expect(html).toContain("尚無帳目");
    expect(html).toContain("金額待確認，不是 0 元");
    mocks.list.mockResolvedValue({ rows: [row], total: 1, page: 1, pageCount: 1, truncated: false });
    expect(await render()).not.toContain("金額待確認");
  });

  it("does not show a normally paid commission as money still owed", async () => {
    expect(await render()).toContain("目前剩餘餘額");
    mocks.list.mockResolvedValue({ rows: [{ ...row, status: "paid", balanceCents: 50_000 }], total: 1, page: 1, pageCount: 1, truncated: false });
    const html = await render();
    expect(html).toContain("帳上已付金額（扣除退款後）");
    expect(html).toContain("已付清，不是未付金額");
    expect(html).not.toContain("目前剩餘餘額");
    // The page's own reminder covers paid commissions too.
    expect(html).toContain("正常付清的不需要作廢");
  });

  it.each(["pending", "locked", "paid"])("offers no void for a %s commission while a chargeback is unresolved", async (status) => {
    mocks.list.mockResolvedValue({ rows: [{ ...row, status, hasOpenDispute: true }], total: 1, page: 1, pageCount: 1, truncated: false });
    const html = await render();
    expect(html).toContain("拒付處理中，暫時不能作廢");
    expect(html).not.toContain('name="reason"');
  });

  it("requires a reason in the form", async () => {
    const pattern = /<input required="" pattern="([^"]+)"[^>]*maxLength="500"[^>]*name="reason"/u.exec(await render())?.[1];
    // The browser anchors the pattern; the server applies the same rule after trimming.
    const accepts = (value: string) => new RegExp(`^(?:${pattern})$`, "v").test(value);
    expect([" 錯 ", "  ", "錯帳", " a b "].map(accepts)).toEqual([false, false, true, true]);
  });

  it("tells apart no commission at all, no match and a page past the end", async () => {
    mocks.list.mockResolvedValue({ rows: [], total: 0, page: 1, pageCount: 1, truncated: false });
    expect(await render()).toContain("目前還沒有任何聯盟佣金。");
    expect(await render({ q: "nobody" })).toContain("找不到符合條件的佣金");
    mocks.list.mockResolvedValue({ rows: [row], total: 60, page: 2, pageCount: 2, truncated: false });
    expect(await render({ page: "9" })).toContain("指定的第 9 頁已超出範圍");
  });

  it("shows fixed messages for the void's outcome and never echoes the parameter", async () => {
    mocks.voided.mockResolvedValue({ vendorName: "甲商家", affiliateName: "乙夥伴", monthKey: "2026-05" });
    expect(await render({ result: "voided", commission: "c-9" })).toContain("已作廢這筆聯盟佣金並寫入沖回紀錄");
    expect(await render({ result: "reversed", commission: "c-9" })).toContain("已沖回這筆已付款佣金的帳目");
    const without = await render({ result: "voided_without_entry", commission: "c-9" });
    expect(without).toContain("沒有新增沖回紀錄");
    expect(without).not.toContain("並寫入沖回紀錄");
    for (const [error, message] of [["void_reason", "請填寫原因"], ["commission", "已作廢或找不到"], ["already_reversed", "系統沒有重複沖回"], ["conflict", "作廢沒有完成"], ["dispute_open", "尚未結案的拒付爭議"]]) {
      const html = await render({ error: error!, result: "voided" });
      expect(html).toContain('role="alert"');
      expect(html).toContain(message);
      expect(html).not.toContain("已作廢這筆聯盟佣金並寫入沖回紀錄");
    }
    const unknown: Record<string, string | string[]>[] = [{ error: "constructor" }, { error: "<b>x</b>" }, { error: ["conflict", "x"] }, { result: "constructor" }, { result: "<b>x</b>" }];
    for (const params of unknown) {
      const html = await render(params);
      expect(html).not.toContain('role="alert"');
      expect(html).not.toContain("&lt;b&gt;");
    }
  });

  it("says which commission was voided, read from the server and never from the URL", async () => {
    mocks.voided.mockResolvedValue({ vendorName: "甲商家", affiliateName: "乙夥伴", monthKey: "2026-05" });
    expect(await render({ result: "reversed", commission: "commission-9" })).toContain("甲商家 · 乙夥伴 · 2026-05：已沖回這筆已付款佣金的帳目");
    expect(mocks.voided).toHaveBeenCalledExactlyOnceWith(expect.anything(), "commission-9", "reversed");
    mocks.voided.mockResolvedValue(null);
    // Nothing the server can confirm: no success message at all.
    for (const params of [{ result: "voided", commission: "<b>x</b>" }, { result: "voided", commission: ["a", "b"] }, { result: "voided" }, { result: "reversed" }] as Record<string, string | string[]>[]) {
      const html = await render(params);
      expect(html).not.toContain("已作廢這筆聯盟佣金");
      expect(html).not.toContain("已沖回這筆已付款佣金");
      expect(html).not.toContain("&lt;b&gt;");
    }
    mocks.voided.mockClear();
    await render({ error: "conflict", result: "voided", commission: "commission-9" });
    await render({ commission: "commission-9" });
    expect(mocks.voided).not.toHaveBeenCalled();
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
