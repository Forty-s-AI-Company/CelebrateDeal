import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireFinanceAdmin: vi.fn(),
  search: vi.fn(),
  detail: vi.fn(),
  recordSearch: vi.fn(),
  recordDetail: vi.fn(),
  vendors: vi.fn(),
  vendorName: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  redirect: vi.fn((path: string) => {
    throw new Error(`redirect:${path}`);
  }),
}));
vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ synthetic: true }) }));
vi.mock("@/lib/audit-log-search", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/audit-log-search")>()),
  searchAuditLogs: mocks.search,
  getAuditLogDetail: mocks.detail,
  recordAuditLogSearch: mocks.recordSearch,
  recordAuditLogDetailView: mocks.recordDetail,
  listAuditLogVendorOptions: mocks.vendors,
  getAuditLogVendorName: mocks.vendorName,
}));

import AdminAuditLogsPage from "./page";

async function render(searchParams: Record<string, string> = {}) {
  return renderToStaticMarkup(await AdminAuditLogsPage({ searchParams: Promise.resolve(searchParams) }));
}

const admin = { user: { id: "admin-1", mfaFactor: { id: "factor-1" } }, session: { mfaVerifiedAt: new Date() } };

const row = {
  id: "log_1",
  createdAt: new Date("2026-12-05T02:00:00.000Z"),
  vendorId: "vendor_a",
  vendorName: "Synthetic Vendor A",
  actorId: "user_1",
  actorDisplay: "商家負責人",
  action: "login_success",
  actionLabel: "登入成功",
  targetType: "User",
  targetId: "user_1",
  maskedIp: "203.0.113.*",
};

beforeEach(() => {
  mocks.requireFinanceAdmin.mockReset().mockResolvedValue(admin);
  mocks.search.mockReset().mockResolvedValue({ rows: [], nextCursor: null });
  mocks.detail.mockReset().mockResolvedValue(null);
  mocks.recordSearch.mockReset().mockResolvedValue(undefined);
  mocks.recordDetail.mockReset().mockResolvedValue(undefined);
  mocks.vendors.mockReset().mockResolvedValue({ vendors: [{ id: "vendor_a", name: "Synthetic Vendor A" }], page: 1, hasPrev: false, hasNext: false });
  mocks.vendorName.mockReset().mockResolvedValue(null);
});

describe("/admin/audit-logs guard", () => {
  it("lets the platform-admin guard redirect a merchant away before reading anything", async () => {
    mocks.requireFinanceAdmin.mockRejectedValue(new Error("redirect:/dashboard"));
    await expect(render({ vendor: "vendor_a" })).rejects.toThrow("redirect:/dashboard");
    expect(mocks.vendors).not.toHaveBeenCalled();
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it("sends an admin without a recent MFA verification to the verify page", async () => {
    mocks.requireFinanceAdmin.mockResolvedValue({ ...admin, session: { mfaVerifiedAt: new Date(Date.now() - 16 * 60_000) } });
    // n1: the step-up returns to the same search (vendor and range kept).
    const next = encodeURIComponent("/admin/audit-logs?vendor=vendor_a&from=2026-12-01&to=2026-12-05");
    await expect(render({ vendor: "vendor_a", from: "2026-12-01", to: "2026-12-05" })).rejects.toThrow(`redirect:/mfa/verify?reason=step_up&next=${next}`);
    expect(mocks.vendors).not.toHaveBeenCalled();
    expect(mocks.search).not.toHaveBeenCalled();
    expect(mocks.recordSearch).not.toHaveBeenCalled();
  });

  it("sends an admin without a factor to MFA setup", async () => {
    mocks.requireFinanceAdmin.mockResolvedValue({ user: { id: "admin-1", mfaFactor: null }, session: { mfaVerifiedAt: new Date() } });
    await expect(render()).rejects.toThrow("redirect:/mfa/setup?reason=step_up&next=%2Fadmin%2Faudit-logs");
  });
});

describe("/admin/audit-logs required filters", () => {
  it("shows the form with a 7-day default and does not query without a vendor", async () => {
    const html = await render();
    expect(html).toContain("稽核紀錄查詢");
    expect(html).toContain('name="vendor"');
    expect(html).toContain("平台層級紀錄");
    expect(html).toMatch(/id="audit-search-from"[^>]*required/u);
    expect(html).toContain("沒有選商家時不會讀取任何紀錄");
    expect(html).not.toContain('role="alert"');
    expect(mocks.search).not.toHaveBeenCalled();
    expect(mocks.recordSearch).not.toHaveBeenCalled();
  });

  it("explains a missing vendor once other filters are given, without querying", async () => {
    const html = await render({ from: "2026-12-01", to: "2026-12-05" });
    expect(html).toContain("請先選擇商家");
    expect(html).toContain('role="alert"');
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it("refuses a range over 90 days or a reversed range without querying", async () => {
    expect(await render({ vendor: "vendor_a", from: "2026-01-01", to: "2026-12-05" })).toContain("時間範圍最長 90 天");
    expect(await render({ vendor: "vendor_a", from: "2026-12-05", to: "2026-12-01" })).toContain("開始日期不能晚於結束日期");
    expect(mocks.search).not.toHaveBeenCalled();
    expect(mocks.recordSearch).not.toHaveBeenCalled();
  });

  it("queries with the vendor and range, audits the search, and renders masked rows", async () => {
    mocks.search.mockResolvedValue({ rows: [row], nextCursor: { createdAt: row.createdAt, id: row.id } });
    const html = await render({ vendor: "vendor_a", from: "2026-12-01", to: "2026-12-05" });
    const filters = mocks.search.mock.calls[0][1];
    expect(filters).toMatchObject({ vendor: { kind: "vendor", vendorId: "vendor_a" }, from: "2026-12-01", to: "2026-12-05" });
    expect(mocks.recordSearch).toHaveBeenCalledWith({ userId: "admin-1" }, filters, 1);
    expect(html).toContain("203.0.113.*");
    expect(html).toContain("登入成功");
    expect(html).toContain("login_success");
    expect(html).toContain("展開詳情");
    expect(html).toContain("下一頁");
    expect(html).toContain("cursor=");
    expect(mocks.detail).not.toHaveBeenCalled();
  });

  it("shows an empty state when nothing matches", async () => {
    expect(await render({ vendor: "platform" })).toContain("沒有符合條件的紀錄");
    expect(mocks.search.mock.calls[0][1].vendor).toEqual({ kind: "platform" });
  });
});

describe("/admin/audit-logs when writing its own audit fails (m4)", () => {
  it("renders nothing when the search audit cannot be written", async () => {
    mocks.search.mockResolvedValue({ rows: [row], nextCursor: null });
    mocks.recordSearch.mockRejectedValue(new Error("audit write failed"));
    await expect(render({ vendor: "vendor_a" })).rejects.toThrow("audit write failed");
    expect(mocks.detail).not.toHaveBeenCalled();
  });

  it("renders nothing when the detail audit cannot be written", async () => {
    mocks.search.mockResolvedValue({ rows: [row], nextCursor: null });
    mocks.detail.mockResolvedValue({ ...row, ipAddress: "203.0.113.45", before: null, after: null });
    mocks.recordDetail.mockRejectedValue(new Error("audit write failed"));
    await expect(render({ vendor: "vendor_a", detail: "log_1" })).rejects.toThrow("audit write failed");
  });
});

describe("/admin/audit-logs detail", () => {
  it("shows the full IP and redacted snapshots only when expanded, and audits the view", async () => {
    mocks.search.mockResolvedValue({ rows: [row], nextCursor: null });
    mocks.detail.mockResolvedValue({ ...row, ipAddress: "203.0.113.45", before: { status: "active", email: "[已遮蔽]" }, after: null });
    const html = await render({ vendor: "vendor_a", detail: "log_1" });
    expect(mocks.detail).toHaveBeenCalledWith({ synthetic: true }, expect.objectContaining({ vendor: { kind: "vendor", vendorId: "vendor_a" } }), "log_1");
    expect(mocks.recordDetail).toHaveBeenCalledWith({ userId: "admin-1" }, expect.objectContaining({ id: "log_1" }));
    expect(html).toContain("稽核詳情");
    expect(html).toContain("203.0.113.45");
    expect(html).toContain("[已遮蔽]");
    expect(html).toContain("收合詳情");
  });

  it("does not show or audit a detail outside the current scope", async () => {
    const html = await render({ vendor: "vendor_a", detail: "log_other" });
    expect(html).toContain("找不到這筆紀錄");
    expect(mocks.recordDetail).not.toHaveBeenCalled();
  });

  it("does not leak the full IP in the list", async () => {
    mocks.search.mockResolvedValue({ rows: [row], nextCursor: null });
    const html = await render({ vendor: "vendor_a" });
    expect(html).not.toContain("203.0.113.45");
    expect(html).not.toContain('id="audit-detail"');
  });

  it("uses only approved wording", async () => {
    mocks.search.mockResolvedValue({ rows: [row], nextCursor: null });
    const html = await render({ vendor: "vendor_a" });
    // Visible text only: option values carry raw action codes, which are data.
    const text = html.replace(/<[^>]+>/gu, " ").replace(row.action, "");
    expect(text).not.toMatch(/CTA|Stream|Webinar|Funnel|Studio|Pixel|onboarding|stepper|Step \d/iu);
    expect(html).not.toMatch(/text-slate-(?:[1-5]00|400)\b/u);
  });
});

describe("/admin/audit-logs vendor picker (A9-04)", () => {
  it("passes the vendor search and page to the list and never reads audit rows while browsing", async () => {
    mocks.vendors.mockResolvedValue({ vendors: [{ id: "vendor_b", name: "Beta Shop" }], page: 2, hasPrev: true, hasNext: true });
    const html = await render({ vendorQ: "beta", vendorPage: "2", from: "2026-12-01", to: "2026-12-05" });
    expect(mocks.vendors).toHaveBeenCalledWith({ synthetic: true }, { query: "beta", page: 2 });
    expect(mocks.search).not.toHaveBeenCalled();
    expect(mocks.recordSearch).not.toHaveBeenCalled();
    expect(html).not.toContain('role="alert"');
    expect(html).toContain("Beta Shop");
    expect(html).toContain("第 2 頁");
    expect(html).toContain("還有更多商家");
    expect(html).toContain("上一頁商家");
    expect(html).toContain("下一頁商家");
    expect(html).toContain("vendorPage=3");
  });

  it("says when every matching vendor is listed and offers no paging for a single page", async () => {
    const html = await render();
    expect(html).toContain("已列出全部符合的商家");
    expect(html).not.toContain("下一頁商家");
  });

  it("keeps the chosen vendor selectable by name when it is not on the picker page", async () => {
    mocks.vendorName.mockResolvedValue("Gamma Studio");
    const html = await render({ vendor: "vendor_g", vendorQ: "alpha" });
    expect(mocks.vendorName).toHaveBeenCalledWith({ synthetic: true }, "vendor_g");
    expect(html).toContain("Gamma Studio");
    expect(mocks.search).toHaveBeenCalledTimes(1);
  });

  it("falls back to the vendor id when the chosen vendor no longer exists", async () => {
    expect(await render({ vendor: "vendor_gone" })).toContain("商家 ID：vendor_gone");
  });
});

describe("audit log payout actions (A20-10)", () => {
  it("has Chinese names for the merchant's payout outcomes", async () => {
    const html = await render();

    expect(html).toContain("聯盟出款標記已付款");
    expect(html).toContain("聯盟出款作廢並沖回佣金");
    expect(html).toContain('class="grid grid-cols-1 gap-5"');
  });
});
