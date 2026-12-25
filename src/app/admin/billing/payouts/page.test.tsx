import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireFinanceAdmin: vi.fn(),
  payoutBatchFindMany: vi.fn(),
  auditLogFindMany: vi.fn(),
  userFindMany: vi.fn(),
  markPayoutBatchExportedAction: vi.fn(),
  updatePayoutItemStatusAction: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({ payoutBatch: { findMany: mocks.payoutBatchFindMany }, auditLog: { findMany: mocks.auditLogFindMany }, user: { findMany: mocks.userFindMany } }),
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
  mocks.auditLogFindMany.mockResolvedValue([]);
  mocks.userFindMany.mockResolvedValue([]);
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
    expect(html).toMatch(/href="\/admin\/billing\/payouts\/batch-1\/csv\?seen=[0-9a-f]{32}"/u);
    expect(html).toContain("還沒有下載過匯款檔");
    expect(html).not.toContain("重新下載整批");
    expect(mocks.auditLogFindMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: { action: "download_payout_csv", targetType: "PayoutBatch", targetId: { in: ["batch-1"] } } }));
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

  it("shows the last download and keeps returned and already downloaded payouts apart (A21-04 review)", async () => {
    const [pending, failed] = batch.items;
    mocks.payoutBatchFindMany.mockResolvedValue([{ ...batch, items: [pending, { ...failed, status: "retrying" }] }]);
    mocks.auditLogFindMany.mockResolvedValue([
      { id: "audit-1", actorId: "finance-1", targetId: "batch-1", createdAt: new Date("2026-07-05T01:00:00.000Z"), after: { itemCount: 2, totalAmountCents: 30000, items: [{ id: "item-pending", attempt: 0 }, { id: "item-failed", attempt: 1 }] } },
      { id: "audit-other", actorId: "finance-2", targetId: "batch-other", createdAt: new Date("2026-07-06T01:00:00.000Z"), after: { itemCount: 9 } },
    ]);
    mocks.userFindMany.mockResolvedValue([{ id: "finance-1", name: "財務小林" }]);

    const html = renderToStaticMarkup(await AdminBillingPayoutsPage({ searchParams: Promise.resolve({ error: "confirm_repeat", batch: "batch-1" }) }));

    expect(html).toMatch(/上次下載：2026[^<]*（2 筆，NT\$300），下載者 財務小林/u);
    expect(html).toContain("下載需要再匯的項目（1 筆）");
    expect(html).toMatch(/銀行退回後要重匯（1 筆）.*另一商家[^<]*（銀行退回後第 2 次重匯） NT\$200/u);
    expect(html).toMatch(/已經下載過、還沒標記結果（1 筆，NT\$100）.*目前商家 2026-07 NT\$100/u);
    const checkbox = /<input[^>]*name="confirm"[^>]*>/u.exec(html)?.[0];
    expect(checkbox).toMatch(/type="checkbox"/u);
    expect(checkbox).toMatch(/required=""/u);
    expect(checkbox).toMatch(/value="[0-9a-f]{32}"/u);
    expect(html).toContain("重新下載整批（2 筆）");
    // The refusal names them at the top as well; an unknown batch in the address names nothing.
    expect(html).toContain("再下載整批會重複的項目（1 筆）");
    expect(html).toContain('href="#batch-batch-1"');
    expect(html).toContain('id="batch-batch-1"');
    const unknown = renderToStaticMarkup(await AdminBillingPayoutsPage({ searchParams: Promise.resolve({ error: "confirm_repeat", batch: "<script>" }) }));
    expect(unknown).not.toContain("再下載整批會重複的項目");
    expect(unknown).not.toContain("查看批次");
    expect(unknown).not.toContain("&lt;script");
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
