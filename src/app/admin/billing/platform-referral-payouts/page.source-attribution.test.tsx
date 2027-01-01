import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireFinanceAdmin: vi.fn(),
  payoutFindMany: vi.fn(),
  codeFindMany: vi.fn(),
  queryRaw: vi.fn(),
  listDifferences: vi.fn(),
  createPlatformReferralPayoutBatchAction: vi.fn(),
  recordPlatformReferralPayoutOutcomeAction: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    platformReferralPayout: { findMany: mocks.payoutFindMany },
    platformReferralCode: { findMany: mocks.codeFindMany },
    $queryRaw: mocks.queryRaw,
  }),
}));
vi.mock("@/app/actions/platform-referral-payout-actions", () => ({
  createPlatformReferralPayoutBatchAction: mocks.createPlatformReferralPayoutBatchAction,
  recordPlatformReferralPayoutOutcomeAction: mocks.recordPlatformReferralPayoutOutcomeAction,
  recalculatePlatformReferralPayoutAction: vi.fn(),
  setPlatformReferralCodeActiveAction: vi.fn(),
  setPlatformReferralVendorStopAction: vi.fn(),
}));
vi.mock("@/lib/platform-referral-payout", () => ({ listPlatformReferralPayoutDifferences: mocks.listDifferences }));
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
  mocks.queryRaw.mockResolvedValue([{ total: 0 }]);
  mocks.listDifferences.mockResolvedValue([]);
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
    // Creating a batch works without JavaScript. The outcomes cannot be undone and
    // ask first, so the server HTML keeps them disabled until the page can ask.
    expect(html.match(/<button[^>]*aria-disabled="false"[^>]*>[^<]*/gu) ?? []).toEqual([expect.stringMatching(/>建立批次$/u)]);
    expect(html.match(/<button[^>]*aria-disabled="true"[^>]*>[^<]*/gu) ?? []).toEqual([
      // Pending payout: void only. Batched payout: paid or void.
      expect.stringMatching(/ disabled="".*>記錄作廢$/u),
      expect.stringMatching(/ disabled="".*>記錄已付款$/u),
      expect.stringMatching(/ disabled="".*>記錄作廢$/u),
    ]);
  });

  it("lists changed payouts, offers recalculation only for a batched one, and asks for it before paying (A21-03)", async () => {
    const changed = (payoutId: string, status: string, ledgerAmountCents: number) => ({
      payoutId, status, ledgerAmountCents, ownerUserId: owner.id, ownerName: `推薦人 ${payoutId}`, ownerEmail: `${payoutId}@example.test`, monthKey: "2026-07",
      payoutBatchId: null, payoutAmountCents: 3000, differenceCents: ledgerAmountCents - (status === "void" ? 0 : 3000),
    });
    mocks.listDifferences.mockResolvedValue([changed("ref-batched", "batched", 1000), changed("ref-paid", "paid", 0), changed("ref-void", "void", 500)]);

    const html = renderToStaticMarkup(await AdminPlatformReferralPayoutsPage({ searchParams: Promise.resolve({}) }));

    expect(html).toContain("金額和佣金帳目不同的出款");
    for (const id of ["ref-batched", "ref-paid", "ref-void"]) expect(html).toContain(`${id}@example.test`);
    expect(html).toContain("-NT$20");
    expect(html).toContain("系統不會自動追回");
    expect(html).toContain("已作廢，之後又有新佣金");
    expect(html).not.toContain("差額會併入下一個還沒進批次的月份");
    expect(html.match(/>重算這筆<\/button>/gu)).toHaveLength(1);
    expect(html.match(/name="id" value="ref-batched"/gu)).toHaveLength(1);
    // The changed batched payout can be neither paid nor voided before it is recalculated.
    expect(html).not.toContain("記錄已付款");
    expect(html).toContain("請先在上方清單重算這筆");
  });

  it("shows what a payout includes for earlier months, and that a paid month's late commission goes to a later one (A22-05)", async () => {
    mocks.payoutFindMany.mockResolvedValue([payout("ref-carry", "batched", { adjustmentAmountCents: 500, finalAmountCents: 3500 }), payout("ref-paid", "paid")]);
    mocks.listDifferences.mockResolvedValue([{
      payoutId: "ref-paid", status: "paid", ownerUserId: owner.id, ownerName: owner.name, ownerEmail: owner.email, monthKey: "2026-07",
      payoutBatchId: null, payoutAmountCents: 3000, ledgerAmountCents: 3700, differenceCents: 700,
    }]);

    const html = renderToStaticMarkup(await AdminPlatformReferralPayoutsPage({ searchParams: Promise.resolve({}) }));

    expect(html.match(/含補前期差額 NT\$5(?!\d)/gu)).toHaveLength(1);
    expect(html).toContain("已出款，之後又有新佣金。差額會併入下一個還沒進批次的月份。");
  });

  it("explains each payout refusal and confirms a recalculation at the top (A21-03)", async () => {
    const render = async (params: Record<string, string>) => renderToStaticMarkup(await AdminPlatformReferralPayoutsPage({ searchParams: Promise.resolve(params) }));
    for (const [error, message] of [
      ["ledger_changed", "請先重算這筆"], ["ledger_unchanged", "不需要重算"], ["month_not_ended", "這個月份還沒結束"], ["nothing_to_batch", "沒有可以進批次的出款"],
    ] as const) {
      const html = await render({ error });
      expect(html).toContain(message);
      expect(html).not.toContain("平台推薦出款操作未完成");
    }
    const html = await render({ status: "payout_recalculated" });
    expect(html.indexOf("已依目前的佣金帳目重算")).toBeGreaterThan(0);
    expect(html.indexOf("已依目前的佣金帳目重算")).toBeLessThan(html.indexOf('id="referred-vendors"'));
    expect(await render({ status: "payout_recalculated", error: "conflict" })).not.toContain("已依目前的佣金帳目重算");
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

  // Which vendors are listed, in what order, and what the search matches is
  // covered on PostgreSQL in src/lib/admin-referred-vendors.db.test.ts.
  describe("referred vendors", () => {
    const row = (vendorId: string, vendorName: string, overrides: Record<string, unknown> = {}) => ({
      vendorId,
      vendorName,
      vendorSlug: `slug-${vendorId}`,
      codeSnapshot: `code-${vendorId}`,
      ownerEmail: `referrer-${vendorId}@example.test`,
      selectedAt: new Date("2026-12-20T00:00:00.000Z"),
      stopReason: null,
      stoppedAt: null,
      resumedAt: null,
      ...overrides,
    });
    const rows = [
      row("vendor-stopped", "分身商家", { stopReason: "推薦人自己的分身", stoppedAt: new Date("2026-12-10T00:00:00.000Z") }),
      row("vendor-stop-only", "只剩停止列", { codeSnapshot: null, ownerEmail: null, selectedAt: null, stopReason: "舊原因", stoppedAt: new Date("2026-12-09T00:00:00.000Z") }),
      row("vendor-normal", "照常商家"),
      row("vendor-resumed", "恢復商家", { stopReason: "已查明", stoppedAt: new Date("2026-12-10T00:00:00.000Z"), resumedAt: new Date("2026-12-12T00:00:00.000Z") }),
    ];
    const render = async (params: Record<string, string | string[]> = {}) => (
      renderToStaticMarkup(await AdminPlatformReferralPayoutsPage({ searchParams: Promise.resolve(params) }))
    );

    it("offers stop (reason required) or resume for every vendor, with its referrer and stop state", async () => {
      mocks.queryRaw.mockResolvedValueOnce([{ total: 4 }]).mockResolvedValueOnce(rows);

      const html = await render();

      expect(html).toContain("被推薦商家");
      expect(html).toContain('id="referred-vendors"');
      expect(html).toContain("共 4 家");
      expect(html).not.toContain('aria-label="被推薦商家分頁"');
      for (const vendorId of ["vendor-stopped", "vendor-stop-only", "vendor-normal", "vendor-resumed"]) {
        expect(html.match(new RegExp(`name="vendorId" value="${vendorId}"`, "gu"))).toHaveLength(1);
      }
      expect(html).toContain("slug-vendor-stopped");
      expect(html).toContain("code-vendor-stopped");
      expect(html).toContain("referrer-vendor-stopped@example.test");
      expect(html).toContain("停止：推薦人自己的分身");
      // A resumed vendor shows when it was resumed, not the old reason.
      expect(html).not.toContain("已查明");
      expect(html).toContain("已停止");
      expect(html).toContain("照常");
      expect(html.match(/name="mode" value="resume"/gu)).toHaveLength(2);
      expect(html.match(/name="mode" value="stop"/gu)).toHaveLength(2);
      expect(html.match(/<input required="" maxLength="500" placeholder="停止原因（必填）"[^>]*name="reason"\/>/gu)).toHaveLength(2);
      expect(html).toContain("停止推薦佣金");
      expect(html).toContain("已記帳的佣金與出款不會變動");
      expect(html).toContain("停止期間的月份不補發");
      // Review A8 MINOR-1: a checkout created before the resume never earns, even when reused.
      expect(html).toContain("恢復前就建立的結帳（包括停止前開好、商家之後重選同一方案時沿用的那筆）");
      expect(html).toContain("不是金流通知的付款時間");
      // A21-07: plain wording only, no role codes or provider jargon.
      expect(html).not.toContain("accountant");
      expect(html).not.toContain("金流回報");
      expect(html).not.toContain("credential");
      // Nothing to carry back when the list is unfiltered.
      expect(html).not.toContain('name="listQuery"');
      expect(html).not.toContain('name="listPage"');
    });

    it("pages through more vendors than fit on one page and keeps the search in every link and form", async () => {
      mocks.queryRaw.mockResolvedValueOnce([{ total: 230 }]).mockResolvedValueOnce(rows.slice(2, 3));

      const html = await render({ q: " 小明 & 店 ", page: "3" });

      expect(html).toContain('name="q"');
      expect(html).toContain('value="小明 &amp; 店"');
      expect(html).toContain("符合「小明 &amp; 店」的商家共 230 家，每頁 50 家，目前第 3 頁。");
      expect(html).toContain("第 3 頁，共 5 頁");
      const query = "q=%E5%B0%8F%E6%98%8E+%26+%E5%BA%97";
      expect(html).toContain(`href="/admin/billing/platform-referral-payouts?${query}&amp;page=2#referred-vendors"`);
      expect(html).toContain(`href="/admin/billing/platform-referral-payouts?${query}&amp;page=4#referred-vendors"`);
      expect(html).toContain('href="/admin/billing/platform-referral-payouts#referred-vendors"');
      expect(html).toContain('type="hidden" name="listQuery" value="小明 &amp; 店"');
      expect(html).toContain('type="hidden" name="listPage" value="3"');
    });

    it("confirms a stop or resume next to the list, and shows nothing for an unknown status or beside an error", async () => {
      for (const [status, message] of [["vendor_stopped", "已停止這家商家的平台推薦佣金"], ["vendor_resumed", "已恢復這家商家的平台推薦佣金"]] as const) {
        const html = await render({ status });
        expect(html.indexOf(message)).toBeGreaterThan(html.indexOf('id="referred-vendors"'));
        expect(await render({ status, error: "conflict" })).not.toContain(message);
      }
      const unknown = await render({ status: "<b>constructor</b>" });
      expect(unknown).toBe(await render());
      expect(await render({ error: "vendor_not_stopped" })).toContain("目前沒有停止推薦佣金，沒有做任何變更");
    });

    it("shows a stop or resume failure under the list heading, not at the top (A20-10)", async () => {
      for (const error of ["invalid_vendor_stop", "vendor_not_referred", "vendor_already_stopped", "vendor_not_stopped", "vendor_conflict"]) {
        const html = await render({ error });
        expect(html.match(/role="alert"/gu)).toHaveLength(1);
        expect(html.indexOf('role="alert"')).toBeGreaterThan(html.indexOf('id="referred-vendors"'));
      }
      const payoutError = await render({ error: "conflict" });
      expect(payoutError.indexOf('role="alert"')).toBeLessThan(payoutError.indexOf('id="referred-vendors"'));
    });

    it("says nothing matched instead of claiming there are no referred vendors", async () => {
      const html = await render({ q: "不存在" });

      expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
      expect(html).toContain("找不到符合的被推薦商家");
      expect(html).toContain("清除搜尋條件");
      expect(html).not.toContain("還沒有透過平台推薦選方案的商家。");
    });

    it("reads nothing for a user who is not a platform administrator", async () => {
      mocks.requireFinanceAdmin.mockRejectedValueOnce(new Error("redirect:/dashboard"));

      await expect(render({ q: "商家" })).rejects.toThrow("redirect:/dashboard");

      expect(mocks.queryRaw).not.toHaveBeenCalled();
      expect(mocks.payoutFindMany).not.toHaveBeenCalled();
      expect(mocks.codeFindMany).not.toHaveBeenCalled();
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
      mocks.listDifferences.mockImplementationOnce(slow([]));
      mocks.codeFindMany.mockImplementationOnce(slow([]));
      mocks.queryRaw.mockImplementationOnce(slow([{ total: 4 }])).mockImplementationOnce(slow(rows));

      await render();

      expect(mocks.queryRaw).toHaveBeenCalledTimes(2);
      expect(maxInFlight).toBe(1);
    });
  });
});
