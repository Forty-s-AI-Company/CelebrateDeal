import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireFinanceAdmin: vi.fn(),
  payoutFindMany: vi.fn(),
  codeFindMany: vi.fn(),
  attributionFindMany: vi.fn(),
  stopFindMany: vi.fn(),
  commissionFindMany: vi.fn(),
  createPlatformReferralPayoutBatchAction: vi.fn(),
  recordPlatformReferralPayoutOutcomeAction: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    platformReferralPayout: { findMany: mocks.payoutFindMany },
    platformReferralCode: { findMany: mocks.codeFindMany },
    platformReferralAttribution: { findMany: mocks.attributionFindMany },
    platformReferralVendorStop: { findMany: mocks.stopFindMany },
    platformReferralCommission: { findMany: mocks.commissionFindMany },
  }),
}));
vi.mock("@/app/actions/platform-referral-payout-actions", () => ({
  createPlatformReferralPayoutBatchAction: mocks.createPlatformReferralPayoutBatchAction,
  recordPlatformReferralPayoutOutcomeAction: mocks.recordPlatformReferralPayoutOutcomeAction,
  setPlatformReferralCodeActiveAction: vi.fn(),
  setPlatformReferralVendorStopAction: vi.fn(),
}));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));

import AdminPlatformReferralPayoutsPage from "./page";

const owner = { id: "owner-1", name: "推薦人", email: "owner@example.test" };
const payout = (id: string, status: string, overrides: Record<string, unknown> = {}) => ({
  id,
  monthKey: "2026-07",
  createdAt: new Date("2026-08-01T00:00:00.000Z"),
  owner,
  status,
  commissionAmountCents: 3000,
  adjustmentAmountCents: 0,
  finalAmountCents: 3000,
  outcomeReference: null,
  outcomeReason: null,
  payoutBatch: null,
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireFinanceAdmin.mockResolvedValue({ member: { id: "finance-admin" } });
  mocks.codeFindMany.mockResolvedValue([]);
  mocks.attributionFindMany.mockResolvedValue([]);
  mocks.stopFindMany.mockResolvedValue([]);
  mocks.commissionFindMany.mockResolvedValue([]);
  mocks.payoutFindMany.mockResolvedValue([
    payout("ref-pending", "pending"),
    payout("ref-batched", "batched", { payoutBatch: { batchNumber: "PRP-202607-001" } }),
    payout("ref-paid", "paid", { outcomeReference: "transfer-ref-1" }),
    payout("ref-void", "void", { outcomeReason: "owner verification failed" }),
  ]);
});

describe("platform referral payout page source attribution", () => {
  it("renders batch creation, open totals, owner identity, and status-specific outcomes", async () => {
    const html = renderToStaticMarkup(await AdminPlatformReferralPayoutsPage({
      searchParams: Promise.resolve({}),
    }));

    expect(mocks.requireFinanceAdmin).toHaveBeenCalledExactlyOnceWith();
    expect(mocks.payoutFindMany).toHaveBeenCalledWith({
      orderBy: [{ monthKey: "desc" }, { createdAt: "desc" }],
      include: { owner: true, payoutBatch: true },
    });
    expect(html).toContain("平台推薦應付款");
    expect(html).toContain("待處理筆數");
    expect(html).toContain("$60");
    expect(html).toContain("推薦人");
    expect(html).toContain("owner@example.test");
    expect(html).toContain("PRP-202607-001");
    expect(html).toContain("transfer-ref-1");
    expect(html).toContain("owner verification failed");
    expect(html).toContain("建立批次");
    expect(html).toContain("記錄已付款");
    expect(html).toContain("記錄作廢");
    expect(html).toContain('name="monthKey"');
    expect(html).toContain('name="batchNumber"');
    expect(html.match(/aria-busy="false"/gu) ?? []).toHaveLength(4);
    expect(html.match(/aria-disabled="false"/gu) ?? []).toHaveLength(4);
  });

  it("renders a safe error and explicit empty state", async () => {
    mocks.payoutFindMany.mockResolvedValue([]);

    const html = renderToStaticMarkup(await AdminPlatformReferralPayoutsPage({
      searchParams: Promise.resolve({ error: "raw-provider-error" }),
    }));

    expect(html).toContain('role="alert"');
    expect(html).toContain("平台推薦出款操作未完成");
    expect(html).not.toContain("raw-provider-error");
    expect(html).toContain("尚無平台推薦應付款");
    expect(html).toContain("還沒有透過平台推薦選方案的商家。");
    expect(html).toContain("建立批次");
    expect(html).not.toContain("記錄已付款");
  });

  it("lists self-serve codes with owner email, status and attribution count, and offers deactivate / reactivate", async () => {
    mocks.codeFindMany.mockResolvedValue([
      { id: "code-on", code: "k7p3mx9qrt", isActive: true, createdAt: new Date("2026-12-19T00:00:00.000Z"), owner: { email: "referrer@example.test", status: "active" }, _count: { attributions: 3 } },
      { id: "code-off", code: "zz23456789", isActive: false, createdAt: new Date("2026-12-18T00:00:00.000Z"), owner: { email: "held@example.test", status: "held" }, _count: { attributions: 0 } },
    ]);

    const html = renderToStaticMarkup(await AdminPlatformReferralPayoutsPage({ searchParams: Promise.resolve({}) }));

    // Only self-serve codes, newest first, bounded.
    expect(mocks.codeFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { selfServeOwnerUserId: { not: null } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 200,
    }));
    expect(html).toContain("自助推薦碼");
    expect(html).toContain("k7p3mx9qrt");
    expect(html).toContain("referrer@example.test");
    expect(html).toContain("啟用中");
    expect(html).toContain("已停用");
    expect(html).toContain("擁有者帳號已停用");
    expect(html).toContain('name="id" value="code-on"');
    expect(html).toContain('name="active" value="false"');
    expect(html).toContain('name="active" value="true"');
    expect(html).toContain("重新啟用");
  });

  it("shows the fixed message of a known error code", async () => {
    const html = renderToStaticMarkup(await AdminPlatformReferralPayoutsPage({ searchParams: Promise.resolve({ error: "invalid_vendor_stop" }) }));
    expect(html).toContain("停止推薦佣金要填寫原因（最多 500 字）。");
    const unknown = renderToStaticMarkup(await AdminPlatformReferralPayoutsPage({ searchParams: Promise.resolve({ error: "constructor" }) }));
    expect(unknown).toContain("平台推薦出款操作未完成");
  });

  it("shows a plain message when a stopped vendor is stopped again", async () => {
    const html = renderToStaticMarkup(await AdminPlatformReferralPayoutsPage({ searchParams: Promise.resolve({ error: "vendor_already_stopped" }) }));
    expect(html).toContain("這家商家已經是停止狀態，原因沒有變更。");
    expect(html).not.toContain("平台推薦出款操作未完成");
  });

  describe("referred vendors", () => {
    const attribution = (vendorId: string, name: string, stop: Record<string, unknown> | null, createdAt: string) => ({
      createdAt: new Date(createdAt),
      codeSnapshot: `code-${vendorId}`,
      owner: { email: `referrer-${vendorId}@example.test` },
      subscription: { vendor: { id: vendorId, name, platformReferralVendorStop: stop } },
    });
    const stopRow = (vendorId: string, name: string, reason: string, resumedAt: string | null) => ({
      reason,
      stoppedAt: new Date("2026-12-10T00:00:00.000Z"),
      resumedAt: resumedAt ? new Date(resumedAt) : null,
      vendor: { id: vendorId, name },
    });
    // Stop rows: stopped now (one only reachable through an older attribution,
    // one with commissions but no attribution), then resumed (one among the
    // newest selections, one not).
    const stops = [
      stopRow("vendor-stopped", "分身商家", "推薦人自己的分身", null),
      stopRow("vendor-commission-only", "只有佣金商家", "只有佣金的停止原因", null),
      stopRow("vendor-resumed", "恢復商家", "已查明", "2026-12-12T00:00:00.000Z"),
      stopRow("vendor-old-resumed", "早期恢復商家", "早期已查明", "2026-12-11T00:00:00.000Z"),
    ];
    const recent = [
      attribution("vendor-normal", "照常商家", null, "2026-12-20T00:00:00.000Z"),
      attribution("vendor-resumed", "恢復商家", { reason: "已查明", stoppedAt: new Date("2026-12-10T00:00:00.000Z"), resumedAt: new Date("2026-12-12T00:00:00.000Z") }, "2026-12-05T00:00:00.000Z"),
    ];
    const older = [
      attribution("vendor-stopped", "分身商家", null, "2026-06-01T00:00:00.000Z"),
      attribution("vendor-old-resumed", "早期恢復商家", null, "2026-05-01T00:00:00.000Z"),
    ];
    const commissions = [{ vendorId: "vendor-commission-only", codeSnapshot: "code-commission", owner: { email: "commission-referrer@example.test" } }];

    it("lists every vendor with a stop row once, stopped first, and offers stop (reason required) or resume", async () => {
      mocks.stopFindMany.mockResolvedValueOnce(stops);
      mocks.attributionFindMany.mockResolvedValueOnce(recent).mockResolvedValueOnce(older);
      mocks.commissionFindMany.mockResolvedValueOnce(commissions);

      const html = renderToStaticMarkup(await AdminPlatformReferralPayoutsPage({ searchParams: Promise.resolve({}) }));

      expect(mocks.stopFindMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        orderBy: [{ resumedAt: { sort: "desc", nulls: "first" } }, { stoppedAt: "desc" }, { id: "desc" }],
        take: 200,
      }));
      expect(mocks.attributionFindMany).toHaveBeenNthCalledWith(1, expect.objectContaining({ orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 200 }));
      // One query for all stopped vendors missing from the newest selections, not one per vendor.
      expect(mocks.attributionFindMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
        where: { subscription: { vendorId: { in: ["vendor-stopped", "vendor-commission-only", "vendor-old-resumed"] } } },
        take: 200,
      }));
      expect(mocks.attributionFindMany).toHaveBeenCalledTimes(2);
      expect(mocks.commissionFindMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        where: { vendorId: { in: ["vendor-commission-only"] } },
        distinct: ["vendorId"],
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 1,
      }));

      expect(html).toContain("被推薦商家");
      expect(html).toContain('id="referred-vendors"');
      for (const vendorId of ["vendor-stopped", "vendor-commission-only", "vendor-resumed", "vendor-old-resumed", "vendor-normal"]) {
        expect(html.match(new RegExp(`name="vendorId" value="${vendorId}"`, "gu"))).toHaveLength(1);
      }
      // Stopped now first, then the newest selections, then other resumed vendors.
      const order = ["分身商家", "只有佣金商家", "照常商家", "恢復商家", "早期恢復商家"].map((name) => html.indexOf(`>${name}<`));
      expect(order.every((index) => index >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      // A vendor with only commissions can still be resumed, with its code and referrer from the commission.
      expect(html).toContain("code-commission");
      expect(html).toContain("commission-referrer@example.test");
      expect(html).toContain("只有佣金的停止原因");
      expect(html).toContain("code-vendor-stopped");
      expect(html).toContain("推薦人自己的分身");
      expect(html).toContain("已停止");
      expect(html).toContain("照常");
      expect(html.match(/name="mode" value="resume"/gu)).toHaveLength(2);
      expect(html.match(/name="mode" value="stop"/gu)).toHaveLength(3);
      expect(html.match(/<input required="" maxLength="500" placeholder="停止原因（必填）"[^>]*name="reason"\/>/gu)).toHaveLength(3);
      expect(html).toContain("停止推薦佣金");
      expect(html).toContain("已記帳的佣金與出款不會變動");
      expect(html).toContain("停止期間的月份不補發");
      // Review A8 MINOR-1: a checkout created before the resume never earns, even when reused.
      expect(html).toContain("恢復前就建立的結帳（包括停止前開好、商家之後重選同一方案時沿用的那筆）");
      expect(html).toContain("不是金流回報的付款時間");
    });

    it("takes the newest commission of each vendor that has only commissions, so every such vendor gets its code and referrer (review A8 NIT-C)", async () => {
      mocks.stopFindMany.mockResolvedValueOnce([
        stopRow("vendor-many", "很多佣金商家", "原因一", null),
        stopRow("vendor-few", "一筆佣金商家", "原因二", null),
      ]);
      mocks.attributionFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      // What Prisma returns for distinct: ["vendorId"]: one row per vendor, newest first.
      mocks.commissionFindMany.mockResolvedValueOnce([
        { vendorId: "vendor-few", codeSnapshot: "code-few", owner: { email: "few-referrer@example.test" } },
        { vendorId: "vendor-many", codeSnapshot: "code-many-newest", owner: { email: "many-referrer@example.test" } },
      ]);

      const html = renderToStaticMarkup(await AdminPlatformReferralPayoutsPage({ searchParams: Promise.resolve({}) }));

      expect(mocks.commissionFindMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        where: { vendorId: { in: ["vendor-many", "vendor-few"] } },
        distinct: ["vendorId"],
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 2,
      }));
      for (const text of ["code-many-newest", "many-referrer@example.test", "code-few", "few-referrer@example.test"]) {
        expect(html).toContain(text);
      }
      expect(html.match(/name="mode" value="resume"/gu)).toHaveLength(2);
    });

    it("skips the follow-up queries when the newest selections cover every stop row", async () => {
      mocks.stopFindMany.mockResolvedValueOnce([stopRow("vendor-resumed", "恢復商家", "已查明", "2026-12-12T00:00:00.000Z")]);
      mocks.attributionFindMany.mockResolvedValueOnce(recent);

      const html = renderToStaticMarkup(await AdminPlatformReferralPayoutsPage({ searchParams: Promise.resolve({}) }));

      expect(mocks.attributionFindMany).toHaveBeenCalledTimes(1);
      expect(mocks.commissionFindMany).not.toHaveBeenCalled();
      expect(html.match(/name="vendorId" value="vendor-resumed"/gu)).toHaveLength(1);
    });

    it("runs one query at a time (staging's pool has a single connection, review A8 MINOR-2)", async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      const slow = <T,>(value: T) => async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 2));
        inFlight -= 1;
        return value;
      };
      mocks.payoutFindMany.mockImplementationOnce(slow([]));
      mocks.codeFindMany.mockImplementationOnce(slow([]));
      mocks.stopFindMany.mockImplementationOnce(slow(stops));
      mocks.attributionFindMany.mockImplementationOnce(slow(recent)).mockImplementationOnce(slow(older));
      mocks.commissionFindMany.mockImplementationOnce(slow(commissions));

      await AdminPlatformReferralPayoutsPage({ searchParams: Promise.resolve({}) });

      expect(mocks.commissionFindMany).toHaveBeenCalledTimes(1);
      expect(maxInFlight).toBe(1);
    });
  });
});
