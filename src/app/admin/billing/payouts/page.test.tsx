import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireFinanceAdmin: vi.fn(),
  payoutBatchFindMany: vi.fn(),
  markPayoutBatchExportedAction: vi.fn(),
  updatePayoutItemStatusAction: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({ payoutBatch: { findMany: mocks.payoutBatchFindMany } }),
}));
vi.mock("@/app/actions", () => ({
  markPayoutBatchExportedAction: mocks.markPayoutBatchExportedAction,
  updatePayoutItemStatusAction: mocks.updatePayoutItemStatusAction,
}));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));

vi.mock("@/app/actions/payout-reissue-actions", () => ({ cancelFailedPayoutItemAction: vi.fn() }));

import { formatCancelledPayoutNote } from "@/lib/payout-state";
import AdminBillingPayoutsPage from "./page";

const batch = {
  id: "batch-1",
  batchNumber: "PAYOUT-2026-07",
  batchDate: new Date("2026-07-01T00:00:00.000Z"),
  totalCount: 2,
  totalAmountCents: 30000,
  status: "draft",
  exportedAt: null,
  items: [
    {
      id: "item-pending",
      bankAccountDisplayName: "收款戶名",
      bankCodeDisplay: "812",
      bankAccountDisplayNumber: "1234567890",
      payoutAmountCents: 10000,
      status: "pending",
      retryCount: 0,
      failReason: null,
      outcomeReference: null,
      createdAt: new Date("2026-07-02T00:00:00.000Z"),
      vendor: { name: "目前商家" },
      settlement: { monthKey: "2026-07" },
    },
    {
      id: "item-failed",
      bankAccountDisplayName: "失敗戶名",
      bankCodeDisplay: "013",
      bankAccountDisplayNumber: "9876543210",
      payoutAmountCents: 20000,
      status: "failed",
      retryCount: 2,
      failReason: "銀行拒絕",
      outcomeReference: null,
      createdAt: new Date("2026-07-03T00:00:00.000Z"),
      vendor: { name: "另一商家" },
      settlement: null,
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireFinanceAdmin.mockResolvedValue({ member: { id: "finance-admin" } });
  mocks.payoutBatchFindMany.mockResolvedValue([batch]);
});

describe("/admin/billing/payouts route", () => {
  it("authenticates finance staff and renders masked payout actions for each status", async () => {
    const html = renderToStaticMarkup(await AdminBillingPayoutsPage({
      searchParams: Promise.resolve({}),
    }));

    expect(mocks.requireFinanceAdmin).toHaveBeenCalledExactlyOnceWith();
    expect(mocks.payoutBatchFindMany).toHaveBeenCalledWith({
      orderBy: { batchDate: "desc" },
      include: {
        items: {
          include: { vendor: true, settlement: true },
          orderBy: { createdAt: "desc" },
        },
      },
    });
    expect(html).toContain("標記已匯出");
    expect(html).toContain("標記已付款");
    expect(html).toContain("人工出款編號");
    expect(html).toContain("標記 failed");
    expect(html).toContain("標記 retry");
    expect(html).toContain("****3210");
    expect(html).not.toContain("1234567890");
    expect(html).not.toContain("收款戶名");
    expect(html).toContain("重送 2 次");
    expect(html).toContain("銀行拒絕");
    // A21-04: only the pending item goes into the file, and an item without a settlement cannot be reissued.
    expect(html).toContain("下載匯款檔（1 筆）");
    expect(html).toContain('href="/admin/billing/payouts/batch-1/csv"');
    expect(html).not.toContain("取消並重新出款");
  });

  it("offers cancel and reissue for a returned payout only, and no file when nothing is payable (A21-04)", async () => {
    const [pending, failed] = batch.items;
    mocks.payoutBatchFindMany.mockResolvedValue([{
      ...batch,
      status: "failed",
      items: [
        { ...pending, status: "paid" },
        { ...failed, settlement: { monthKey: "2026-06" } },
        { ...failed, id: "item-cancelled", status: "cancelled", failReason: formatCancelledPayoutNote({ settlementId: "settlement-old", monthKey: "2026-05", bankReason: "帳號錯誤", cancelReason: "改用新帳戶" }) },
      ],
    }]);

    const html = renderToStaticMarkup(await AdminBillingPayoutsPage({ searchParams: Promise.resolve({ error: "nothing_to_transfer" }) }));

    expect(html.match(/取消並重新出款/gu)).toHaveLength(1);
    expect(html).toContain('name="bankReturnConfirmed"');
    expect(html).toContain("沒有待匯款的項目");
    expect(html).not.toContain("/csv");
    expect(html).toContain("所以沒有產生匯款檔");
    expect(html).toContain("另有 1 筆已取消（不計入）");
    expect(html).toContain("原 2026-05 月結");
    expect(html).toContain("銀行退回：帳號錯誤");
    expect(html).toContain("取消原因：改用新帳戶");
    expect(html).toContain("已取消");
    expect(html).not.toContain("settlement-old");
  });

  it("renders the safe error message and empty state without reflecting raw input", async () => {
    mocks.payoutBatchFindMany.mockResolvedValue([]);

    const html = renderToStaticMarkup(await AdminBillingPayoutsPage({
      searchParams: Promise.resolve({ error: "raw-provider-error" }),
    }));

    expect(html).toContain("出款狀態更新未執行");
    expect(html).not.toContain("raw-provider-error");
    expect(html).toContain("尚無出款批次");
    expect(html).not.toContain("標記已匯出");
  });
});
