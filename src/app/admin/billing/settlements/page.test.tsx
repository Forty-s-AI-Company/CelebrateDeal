import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getCsrfToken: vi.fn(),
  requireFinanceAdmin: vi.fn(),
  settlementFindMany: vi.fn(),
  vendorFindMany: vi.fn(),
  queryRaw: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/lib/csrf", () => ({
  CSRF_FIELD_NAME: "_csrf",
  getCsrfToken: mocks.getCsrfToken,
}));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    settlement: { findMany: mocks.settlementFindMany },
    vendor: { findMany: mocks.vendorFindMany },
    $queryRaw: mocks.queryRaw,
  }),
}));

import AdminBillingSettlementsPage from "./page";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getCsrfToken.mockResolvedValue("synthetic-csrf-token");
  mocks.requireFinanceAdmin.mockResolvedValue({ member: { id: "finance-admin" } });
  mocks.settlementFindMany.mockResolvedValue([]);
  mocks.vendorFindMany.mockResolvedValue([]);
  mocks.queryRaw.mockResolvedValue([]);
});

describe("/admin/billing/settlements feedback", () => {
  it.each([
    ["negative_payout", "調整後的結算金額不可小於 0 元，資料未儲存。"],
    ["conflict", "月結資料已被其他操作更新，請重新整理後再試一次。"],
    ["invalid_payout_account", "每個商家都必須恰好設定一筆有效的平台出款帳戶。"],
    ["invalid_adjustment", "調整金額必須是整數新台幣"],
    ["adjustment_reason_required", "請填寫調整原因"],
    ["same_approver", "申請人不能自行核准"],
    ["unclassified_payment_purpose", "無法判定用途的付款"],
    ["stale_settlement", "請先重新產生月結再鎖定"],
    ["stale_settlement", "新的付款、手續費、退款或上期結轉"],
    ["missing_subscription", "沒有生效中的方案，也沒有收款、退款或上期結轉"],
    ["carry_source_unlocked", "請先鎖定較早的月份"],
    ["draft_before_month_end", "請先重新產生這個月份的月結再鎖定"],
    ["invoice_missing", "還沒有開帳單"],
    ["month_not_ended", "請在台灣時間次月 1 日上午 8 點之後重新產生月結再鎖定"],
    ["stream_reconciliation_required", "影片服務使用量和平台帳本不一致"],
    ["stream_usage_changed", "請先手動重新產生這個月份的月結再鎖定"],
    ["lock_busy", "沒有任何變更。請稍後再鎖定一次"],
    ["carry_forward_target_locked", "下一期已經鎖定，因此不能再重新計算或調整。資料未變更"],
  ])("renders safe feedback for %s", async (error, expectedMessage) => {
    const html = renderToStaticMarkup(await AdminBillingSettlementsPage({
      searchParams: Promise.resolve({ error }),
    }));

    expect(html).toContain('role="alert"');
    expect(html).toContain(expectedMessage);
    expect(html).not.toContain("synthetic-account-number");
  });

  it.each([
    ["generated_without_plan", "沒有開立或修改帳單"],
    ["invoice_kept", "帳單金額沒有變"],
    ["generated_without_billing", "之後才開放不會補開以前月份的帳單"],
    ["generated_month_not_ended", "才會開帳單"],
    ["generated_without_amount", "沒有開立帳單"],
    ["invoice_payment_pending", "商家正在支付這張帳單"],
    ["invoice_voided", "帳單已改為作廢，商家不用再付款"],
    ["invoice_void_kept", "作廢的帳單不會恢復"],
  ])("says what a generated settlement left alone: %s (A20-11)", async (status, expectedMessage) => {
    const html = renderToStaticMarkup(await AdminBillingSettlementsPage({ searchParams: Promise.resolve({ status }) }));
    expect(html).toContain('role="status"');
    expect(html).toContain(expectedMessage);
  });

  it("leads from an unresolved usage reconciliation to its page and keeps the month in the form (A21-01 MINOR-B)", async () => {
    mocks.vendorFindMany.mockResolvedValue([{ id: "vendor-2", name: "示範商家", subscriptions: [] }]);
    const page = async (vendor: string) => renderToStaticMarkup(await AdminBillingSettlementsPage({
      searchParams: Promise.resolve({ error: "stream_reconciliation_required", vendor, month: "2026-07" }),
    }));
    const html = await page("vendor-2");
    expect(html).toContain('href="/admin/billing/stream-reconciliation"');
    expect(html).toContain("示範商家 2026-07");
    expect(html).toContain('value="2026-07"');
    expect(await page("unknown-vendor")).not.toContain("unknown-vendor");
  });

  it("does not reflect an unknown error value", async () => {
    const html = renderToStaticMarkup(await AdminBillingSettlementsPage({
      searchParams: Promise.resolve({ error: "raw-provider-error" }),
    }));

    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain("raw-provider-error");
  });
});
