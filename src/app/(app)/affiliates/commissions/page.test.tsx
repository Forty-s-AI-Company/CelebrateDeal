import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  commissionFindMany: vi.fn(),
  commissionCount: vi.fn(),
  ledgerAggregate: vi.fn(),
  ledgerGroupBy: vi.fn(),
  ledgerFindMany: vi.fn(),
  payoutFindMany: vi.fn(),
  payoutPolicyFindUnique: vi.fn(),
  snapshotFindMany: vi.fn(),
  requireVendorFinance: vi.fn(),
  getCsrfToken: vi.fn(),
  zeroAffiliatePayoutState: vi.fn(),
  queryRaw: vi.fn(),
}));

vi.mock("@/lib/affiliate-payout-accounting", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/affiliate-payout-accounting")>()), zeroAffiliatePayoutState: mocks.zeroAffiliatePayoutState }));

vi.mock("@/app/actions", () => ({ recordAffiliatePayoutOutcomeAction: vi.fn() }));
vi.mock("@/app/actions/affiliate-commission-notice-actions", () => ({ dismissAffiliateCommissionVoidNoticeAction: vi.fn() }));
vi.mock("@/lib/auth", () => ({ requireVendorFinance: mocks.requireVendorFinance }));
vi.mock("@/components/csrf-field", () => ({
  CsrfField: () => <input type="hidden" name="_csrf" value="csrf-affiliate" />,
}));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    $queryRaw: mocks.queryRaw,
    affiliateCommission: { findMany: mocks.commissionFindMany, count: mocks.commissionCount },
    affiliateCommissionLedgerEntry: { aggregate: mocks.ledgerAggregate, groupBy: mocks.ledgerGroupBy, findMany: mocks.ledgerFindMany },
    affiliatePayout: { findMany: mocks.payoutFindMany },
    merchantAffiliatePayoutPolicy: { findUnique: mocks.payoutPolicyFindUnique },
    affiliateRemunerationSnapshot: { findMany: mocks.snapshotFindMany },
  }),
}));

import AffiliateCommissionsPage from "./page";

const vendor = { id: "vendor-current", enabledFeatureModules: ["affiliate_program", "tax_remuneration"] };
const commissions = [
  {
    id: "commission-1",
    affiliateId: "affiliate-1",
    referralCode: "PARTNER-1",
    merchantLevel: null,
    orderNumber: "ORDER-1",
    orderAmountCents: 10000,
    commissionBaseAmountCents: 10000,
    netReferenceAmountCents: 8600,
    commissionRateBps: 500,
    commissionAmountCents: 500,
    status: "locked",
    attributedAt: new Date("2026-07-01T00:00:00.000Z"),
    affiliate: { id: "affiliate-1", name: "推廣夥伴" },
  },
];
const pendingPayout = {
  id: "affiliate-payout-pending",
  vendorId: "vendor-current",
  monthKey: "2026-07",
  commissionAmountCents: 500,
  adjustmentAmountCents: 0,
  heldAmountCents: 0,
  finalAmountCents: 500,
  status: "pending",
  payoutItemId: null,
  outcomeReference: null,
  outcomeReason: null,
  affiliate: { id: "affiliate-1", name: "推廣夥伴" },
  createdAt: new Date("2026-07-31T00:00:00.000Z"),
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireVendorFinance.mockResolvedValue({
    vendor,
    member: { id: "member-finance", role: "accountant", status: "active" },
  });
  mocks.getCsrfToken.mockResolvedValue("csrf-affiliate");
  mocks.commissionFindMany.mockResolvedValue(commissions);
  // Rows without ledger entries are counted through the same `count` mock.
  mocks.commissionCount.mockImplementation(async ({ where }: { where: { status?: string } }) => (where.status ? 0 : 1));
  mocks.ledgerAggregate.mockResolvedValue({ _sum: { amountCents: 0 } });
  mocks.ledgerGroupBy.mockResolvedValue([{ affiliateCommissionId: "commission-1", entryType: "accrual", _sum: { amountCents: 500 } }]);
  mocks.payoutFindMany.mockResolvedValue([pendingPayout]);
  mocks.payoutPolicyFindUnique.mockResolvedValue(null);
  mocks.snapshotFindMany.mockResolvedValue([]);
  mocks.zeroAffiliatePayoutState.mockResolvedValue("closable");
  mocks.queryRaw.mockResolvedValue([]);
});

afterEach(() => vi.unstubAllEnvs());

const exportedSnapshot = { id: "snapshot-current", payoutId: pendingPayout.id, status: "exported", netPayoutAmountCents: 399 };

describe("/affiliates/commissions route", () => {
  it("shows one closable notice per paid commission the platform voided, without the platform's reason (A22-05)", async () => {
    expect(renderToStaticMarkup(await AffiliateCommissionsPage({}))).not.toContain("知道了");

    mocks.queryRaw.mockResolvedValue([
      { commissionId: "commission-1", affiliateName: "小明", orderNumber: "ORDER-1", amountCents: 50_000 },
      { commissionId: "commission-2", affiliateName: null, orderNumber: null, amountCents: 12_300 },
    ]);
    const html = renderToStaticMarkup(await AffiliateCommissionsPage({}));
    expect(html).toContain("平台已作廢一筆你付過的佣金：小明，訂單 ORDER-1，NT$500。這筆錢請自行和推廣者處理。");
    expect(html).toContain("平台已作廢一筆你付過的佣金：未綁定推廣者，NT$123。這筆錢請自行和推廣者處理。");
    expect(html).toContain('name="commissionId" value="commission-1"');
    expect(html.match(/知道了/gu)).toHaveLength(2);
  });

  it("requires the exported snapshot's exact net payment confirmation", async () => {
    mocks.payoutPolicyFindUnique.mockResolvedValue({ enabled: true });
    mocks.snapshotFindMany.mockResolvedValue([{ id: "snapshot-current", payoutId: pendingPayout.id, status: "exported", netPayoutAmountCents: 399 }]);
    const html = renderToStaticMarkup(await AffiliateCommissionsPage({}));
    expect(html).toContain('name="remunerationSnapshotId" value="snapshot-current"');
    expect(html).toContain('name="paidNetAmountCents" value="399"');
    expect(html).toContain("3.99");
    const confirmation = html.match(/<input\b[^>]*\bname="paidNetConfirmed"[^>]*>/u)?.[0];
    expect(confirmation).toBeDefined();
    expect(confirmation).toMatch(/\brequired(?:="")?(?:\s|\/?>)/u);
  });

  it("stacks the pending-payout explanation above its forms (A20-10)", async () => {
    const html = renderToStaticMarkup(await AffiliateCommissionsPage({}));

    expect(html).toContain('<div class="grid gap-2 md:col-span-3"><p');
    expect(html).not.toContain("md:grid-cols-[1fr_auto] md:items-end");
  });

  it("blocks marking enrolled payouts paid before export", async () => {
    mocks.payoutPolicyFindUnique.mockResolvedValue({ enabled: true });
    const html = renderToStaticMarkup(await AffiliateCommissionsPage({}));
    expect(html).not.toContain("標記已付款");
    expect(html).toContain("請先完成報酬簽署與匯出");
    expect(html).toContain("標記作廢並沖回佣金");
  });
  it("shows what was taken back from a paid commission and labels the awaiting-payment total (A21-07)", async () => {
    mocks.commissionFindMany.mockResolvedValue([{ ...commissions[0], status: "paid", settledAt: new Date("2026-08-01T00:00:00.000Z") }]);
    mocks.ledgerGroupBy.mockResolvedValue([{ affiliateCommissionId: "commission-1", entryType: "accrual", _sum: { amountCents: 300 } }]);
    mocks.ledgerFindMany.mockResolvedValue([{ affiliateCommissionId: "commission-1", amountCents: -200, createdAt: new Date("2026-08-05T00:00:00.000Z") }]);

    const html = renderToStaticMarkup(await AffiliateCommissionsPage({}));

    expect(html).toContain("已進月結、待付款");
    expect(html).toContain("付款後扣回");
    expect(html).toContain("爭議處理中的金額仍算在內，處理完才會付款");
    expect(mocks.ledgerFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ vendorId: vendor.id }) }));
  });

  it("scopes commissions and payout records to the current vendor", async () => {
    await AffiliateCommissionsPage({});

    expect(mocks.requireVendorFinance).toHaveBeenCalledExactlyOnceWith("/affiliates/commissions");
    expect(mocks.commissionFindMany).toHaveBeenCalledWith({
      where: { vendorId: vendor.id },
      orderBy: [{ attributedAt: "desc" }, { id: "desc" }],
      skip: 0,
      take: 50,
      include: { affiliate: true },
    });
    expect(mocks.commissionCount).toHaveBeenCalledWith({ where: { vendorId: vendor.id } });
    for (const status of [{ in: ["approved", "locked"] }, { in: ["pending"] }]) {
      expect(mocks.ledgerAggregate).toHaveBeenCalledWith({ where: { vendorId: vendor.id, commission: { vendorId: vendor.id, status } }, _sum: { amountCents: true } });
    }
    expect(mocks.ledgerGroupBy).toHaveBeenCalledWith(expect.objectContaining({ where: { vendorId: vendor.id, affiliateCommissionId: { in: ["commission-1"] } } }));
    expect(mocks.payoutFindMany).toHaveBeenCalledWith({
      where: { vendorId: vendor.id },
      orderBy: [{ monthKey: "desc" }, { createdAt: "desc" }],
      include: { affiliate: true },
    });
  });

  it("offers no paid control without an enabled payout policy and exported withholding snapshot (F-052)", async () => {
    const html = renderToStaticMarkup(await AffiliateCommissionsPage({}));
    expect(html).not.toContain("標記已付款");
    expect(html).not.toContain('name="status" value="paid"');
    expect(html).toContain("請先啟用提領政策，並完成扣繳快照簽署與匯出，再記錄付款");
    expect(html).toContain('href="/affiliates/payout-policy"');
    // Void does not pay anyone and stays available, with an explicit warning.
    expect(html).toContain("標記作廢並沖回佣金");
    expect(html).toContain("作廢會讓推廣者這期佣金歸零，若已實際付款請勿作廢。");
  });

  it("explains which modules to enable instead of linking to an unreachable payout policy (F-052)", async () => {
    mocks.requireVendorFinance.mockResolvedValue({ vendor: { ...vendor, enabledFeatureModules: ["affiliate_program"] }, member: { id: "member-finance", role: "accountant", status: "active" } });
    const html = renderToStaticMarkup(await AffiliateCommissionsPage({}));
    expect(html).not.toContain('href="/affiliates/payout-policy"');
    expect(html).toContain("勞報單與稅務出款");
    expect(html).toContain('href="/settings/features"');
    expect(html).not.toContain('name="status" value="paid"');
  });

  it("shows the MFA step-up hint only while a payout outcome can be recorded (F-025)", async () => {
    const pending = renderToStaticMarkup(await AffiliateCommissionsPage({}));
    expect(pending).toContain("需要驗證");
    mocks.payoutFindMany.mockResolvedValue([{ ...pendingPayout, status: "paid", paidAt: new Date("2026-08-01T00:00:00.000Z") }]);
    const settled = renderToStaticMarkup(await AffiliateCommissionsPage({}));
    expect(settled).not.toContain("需要驗證");
  });

  it("explains and hides the paid control while the platform payout switch is on (F-052)", async () => {
    vi.stubEnv("AFFILIATE_PAYOUTS_DISABLED", "true");
    mocks.payoutPolicyFindUnique.mockResolvedValue({ enabled: true });
    mocks.snapshotFindMany.mockResolvedValue([exportedSnapshot]);
    const html = renderToStaticMarkup(await AffiliateCommissionsPage({}));
    expect(html).toContain("平台目前暫停聯盟出款");
    expect(html).toContain("平台暫停聯盟出款，無法標記已付款。");
    expect(html).not.toContain("標記已付款</");
    expect(html).not.toContain('name="status" value="paid"');
    expect(html).toContain('name="status" value="void"');
    const disabledError = renderToStaticMarkup(await AffiliateCommissionsPage({ searchParams: Promise.resolve({ error: "payouts_disabled" }) }));
    expect(disabledError).toContain('role="alert"');
  });

  it("renders deterministic paid and void controls only for an actionable pending payout", async () => {
    mocks.payoutPolicyFindUnique.mockResolvedValue({ enabled: true });
    mocks.snapshotFindMany.mockResolvedValue([exportedSnapshot]);
    const html = renderToStaticMarkup(await AffiliateCommissionsPage({}));

    expect(html).toContain("推廣夥伴");
    expect(html).toContain("分潤基礎金額");
    expect(html).toContain("參考淨額");
    expect(html).toContain("NT$86");
    expect(html).toContain("標記已付款");
    expect(html).toContain("標記作廢");
    expect(html).toContain('name="id" value="affiliate-payout-pending"');
    expect(html).toContain('name="status" value="paid"');
    expect(html).toContain('name="status" value="void"');
    expect(html).toContain('name="_csrf" value="csrf-affiliate"');
    expect(html).toContain('name="outcomeReference"');
    expect(html).toContain("人工出款編號");
    expect(html).toContain("查看帳目與出款明細");
    expect(html).toContain("/affiliates/commissions/affiliate-payout-pending");
    expect(html).toContain('name="reason"');
  });

  it("keeps a payout visible when the commission list is empty and shows its preserved outcome note", async () => {
    mocks.commissionFindMany.mockResolvedValue([]);
    mocks.commissionCount.mockResolvedValue(0);
    mocks.payoutFindMany.mockResolvedValue([{
      ...pendingPayout,
      status: "paid",
      outcomeReference: "affiliate-transfer-reference",
      outcomeReason: "synthetic merchant transfer note",
      paidAt: new Date("2026-08-01T00:00:00.000Z"),
    }]);

    const html = renderToStaticMarkup(await AffiliateCommissionsPage({}));

    expect(html).toContain("尚無分潤資料");
    expect(html).toContain("affiliate-transfer-reference");
    expect(html).toContain("synthetic merchant transfer note");
    expect(html).toContain("查看帳目與出款明細");
  });

  it("does not render outcome controls for a paid, void, or linked payout", async () => {
    mocks.payoutFindMany.mockResolvedValue([
      { ...pendingPayout, id: "paid-payout", status: "paid", paidAt: new Date("2026-08-01T00:00:00.000Z") },
      { ...pendingPayout, id: "void-payout", status: "void" },
      { ...pendingPayout, id: "linked-payout", payoutItemId: "platform-item-1" },
      { ...pendingPayout, id: "mismatched-payout", finalAmountCents: 600 },
      { ...pendingPayout, id: "other-vendor-payout", vendorId: "vendor-other" },
    ]);

    const html = renderToStaticMarkup(await AffiliateCommissionsPage({}));

    expect(html).not.toContain("標記已付款");
    expect(html).not.toContain("標記作廢");
    expect(html).not.toContain('name="reason"');
    expect(html).not.toContain('placeholder="付款備註"');
    expect(html).not.toContain('placeholder="作廢原因"');
  });

  it("offers only a close-without-payment control for a zero payout left pending (A19-03)", async () => {
    mocks.payoutPolicyFindUnique.mockResolvedValue({ enabled: true });
    mocks.snapshotFindMany.mockResolvedValue([exportedSnapshot]);
    const zero = { ...pendingPayout, commissionAmountCents: 0, finalAmountCents: 0 };
    mocks.payoutFindMany.mockResolvedValue([zero]);
    const html = renderToStaticMarkup(await AffiliateCommissionsPage({}));
    expect(html).toContain("這期佣金已全數沖回，沒有應付款項，不需要轉帳。");
    expect(html).toContain("結案（無應付款項）");
    expect(html).toContain('name="status" value="void"');
    expect(html).not.toContain('name="status" value="paid"');
    expect(html).not.toContain("標記已付款");
    expect(html).not.toContain("標記作廢並沖回佣金");

    mocks.payoutFindMany.mockResolvedValue([
      { ...zero, status: "void" },
      { ...zero, id: "zero-other-vendor", vendorId: "vendor-other" },
      { ...zero, id: "zero-mismatched", commissionAmountCents: 500 },
    ]);
    const closed = renderToStaticMarkup(await AffiliateCommissionsPage({}));
    expect(closed).not.toContain("結案（無應付款項）");
    expect(closed).not.toContain('name="status" value=');
  });

  it.each([
    ["amount_unknown", "這期有佣金的金額尚待確認"],
    ["unsettled_commission", "同月份還有尚未結算的佣金"],
  ])("explains and hides the close control while a zero payout is %s (A19-03)", async (state, message) => {
    mocks.zeroAffiliatePayoutState.mockResolvedValue(state);
    const zero = { ...pendingPayout, affiliateId: "affiliate-1", commissionAmountCents: 0, finalAmountCents: 0 };
    mocks.payoutFindMany.mockResolvedValue([zero]);
    const html = renderToStaticMarkup(await AffiliateCommissionsPage({}));
    expect(html).toContain(message);
    expect(html).toContain("請聯絡平台客服");
    expect(html).not.toContain("已全數沖回，沒有應付款項");
    expect(html).not.toContain("結案（無應付款項）");
    expect(html).not.toContain('name="status" value=');
    expect(mocks.zeroAffiliatePayoutState).toHaveBeenCalledWith(expect.anything(), zero);
  });

  it("asks whether the exported amount was transferred before a zero payout is closed (A19-03)", async () => {
    mocks.zeroAffiliatePayoutState.mockResolvedValue("exported_quote");
    mocks.payoutPolicyFindUnique.mockResolvedValue({ enabled: true });
    mocks.snapshotFindMany.mockResolvedValue([exportedSnapshot]);
    mocks.payoutFindMany.mockResolvedValue([{ ...pendingPayout, commissionAmountCents: 0, finalAmountCents: 0 }]);
    const html = renderToStaticMarkup(await AffiliateCommissionsPage({}));
    expect(html).toContain("扣繳試算已匯出後，這期佣金才全數沖回");
    expect(html).toContain("3.99");
    for (const value of ["not_transferred", "transferred"]) {
      const radio = html.match(new RegExp(`<input\\b[^>]*value="${value}"[^>]*>`, "u"))?.[0];
      expect(radio).toContain('name="exportedTransfer"');
      expect(radio).toContain("required");
    }
    expect(html).toContain("確認並結案");
    expect(html).toContain('name="status" value="void"');
    expect(html).not.toContain('name="status" value="paid"');
  });

  it("shows ledger balances, the original amount when it differs, and database totals (A21-07)", async () => {
    mocks.ledgerAggregate.mockImplementation(async ({ where }: { where: { commission: { status: { in: string[] } } } }) => ({ _sum: { amountCents: where.commission.status.in.includes("locked") ? 123_400 : 5_600 } }));
    mocks.commissionFindMany.mockResolvedValue([
      { ...commissions[0], id: "refunded", commissionAmountCents: 100_000 },
      { ...commissions[0], id: "unchanged", commissionAmountCents: 700 },
      { ...commissions[0], id: "no-ledger", commissionAmountCents: 900 },
      { ...commissions[0], id: "void-before-ledger", status: "void", commissionAmountCents: 1_100 },
    ]);
    mocks.ledgerGroupBy.mockResolvedValue([
      { affiliateCommissionId: "refunded", entryType: "accrual", _sum: { amountCents: 100_000 } },
      { affiliateCommissionId: "refunded", entryType: "refund", _sum: { amountCents: -40_000 } },
      { affiliateCommissionId: "unchanged", entryType: "accrual", _sum: { amountCents: 700 } },
      { affiliateCommissionId: "void-before-ledger", entryType: "opening_balance", _sum: { amountCents: 1_100 } },
    ]);

    const html = renderToStaticMarkup(await AffiliateCommissionsPage({}));

    expect(html).toContain("NT$1,234");
    expect(html).toContain("NT$56");
    expect(html).toContain("NT$600");
    expect(html).toContain("原始 NT$1,000");
    expect(html).not.toContain("原始 NT$7<");
    expect(html).toContain("尚待確認");
    expect(html).toContain("原始 NT$9<");
    expect(html).toContain("原始 NT$11<");
  });

  it("says when a total leaves out amounts that are still unknown (A21-07)", async () => {
    mocks.commissionCount.mockImplementation(async ({ where }: { where: { status?: { in: string[] } } }) => (where.status?.in.includes("locked") ? 2 : 1));
    const html = renderToStaticMarkup(await AffiliateCommissionsPage({}));
    expect(html).toContain("另有 3 筆佣金的金額尚待確認");
  });

  it("pages the commission list 50 at a time and keeps the page in range (A21-07)", async () => {
    mocks.commissionCount.mockImplementation(async ({ where }: { where: { status?: string } }) => (where.status ? 0 : 120));
    const render = async (page: string) => renderToStaticMarkup(await AffiliateCommissionsPage({ searchParams: Promise.resolve({ page }) }));

    const second = await render("2");
    expect(mocks.commissionFindMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { vendorId: vendor.id }, skip: 50, take: 50 }));
    expect(second).toContain("第 2 / 3 頁，共 120 筆");
    expect(second).toContain("?page=1#commission-list");
    expect(second).toContain("?page=3#commission-list");

    await render("999");
    expect(mocks.commissionFindMany).toHaveBeenLastCalledWith(expect.objectContaining({ skip: 100 }));
    await render("abc");
    expect(mocks.commissionFindMany).toHaveBeenLastCalledWith(expect.objectContaining({ skip: 0 }));
  });

  it("reports a saved outcome, but not together with an error (A21-07)", async () => {
    const render = async (query: { success?: string; error?: string }) => renderToStaticMarkup(await AffiliateCommissionsPage({ searchParams: Promise.resolve(query) }));
    await expect(render({ success: "saved" })).resolves.toContain("已儲存，這期聯盟月結的狀態已更新。");
    await expect(render({ success: "saved", error: "conflict" })).resolves.not.toContain("已儲存");
    await expect(render({})).resolves.not.toContain("已儲存");
  });

  it("shows dispute holds and refuses payment controls while the payout is held", async () => {
    mocks.payoutFindMany.mockResolvedValue([{ ...pendingPayout, heldAmountCents: 500 }]);
    const html = renderToStaticMarkup(await AffiliateCommissionsPage({}));
    expect(html).toContain("爭議暫扣：NT$5");
    expect(html).not.toContain("標記已付款");
    expect(html).not.toContain('name="status" value="paid"');
  });

  it("labels each commission's level as direct or the upline tier", async () => {
    mocks.commissionFindMany.mockResolvedValue([
      { ...commissions[0], id: "commission-legacy", merchantLevel: null, referralCode: "LEGACY-1" },
      { ...commissions[0], id: "commission-direct", merchantLevel: 0, referralCode: "TESTP1" },
      { ...commissions[0], id: "commission-upline", merchantLevel: 1, referralCode: "TESTP2" },
      { ...commissions[0], id: "commission-upline-2", merchantLevel: 2, referralCode: "TESTP3" },
    ]);
    const html = renderToStaticMarkup(await AffiliateCommissionsPage({}));

    expect(html).toContain(">層級</th>");
    const levels = [...html.matchAll(/<td\b[^>]*\bdata-testid="commission-level"[^>]*>([^<]*)<\/td>/gu)].map((match) => match[1]);
    expect(levels).toEqual(["直接", "直接", "第 1 層", "第 2 層"]);
    expect(mocks.commissionFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { vendorId: vendor.id } }));
  });

  it.each([
    ["transfer_answer_required", "請先選擇「沒有轉帳」或「已經轉帳」"],
    ["reason_too_long", "結案說明太長"],
  ])("explains %s instead of blaming another operation (A20-04)", async (error, message) => {
    const html = renderToStaticMarkup(await AffiliateCommissionsPage({ searchParams: Promise.resolve({ error }) }));
    expect(html).toContain(message);
    expect(html).not.toContain("已被其他操作更新");
  });

  it("renders only allowlisted action errors", async () => {
    const conflictHtml = renderToStaticMarkup(await AffiliateCommissionsPage({
      searchParams: Promise.resolve({ error: "conflict" }),
    }));
    const unknownHtml = renderToStaticMarkup(await AffiliateCommissionsPage({
      searchParams: Promise.resolve({ error: "unexpected-secret" }),
    }));

    expect(conflictHtml).toContain("已被其他操作更新");
    expect(unknownHtml).not.toContain("unexpected-secret");
  });
});
