import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireFinanceAdmin: vi.fn(),
  settlementFindMany: vi.fn(),
  vendorFindMany: vi.fn(),
  queryRaw: vi.fn(),
  planFeePrepaidReader: vi.fn(),
  readOpenInvoiceDifferences: vi.fn(),
  readDuplicateMonthInvoices: vi.fn(),
  readOverdueAffiliateCommissions: vi.fn(),
  readMonthsWithoutSettlement: vi.fn(),
  adjustmentFindMany: vi.fn(),
  settlementFindUnique: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));
vi.mock("@/lib/settlement-money", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settlement-money")>()),
  readMonthsWithoutSettlement: mocks.readMonthsWithoutSettlement,
}));
// Read on PostgreSQL in invoice-amount-rules.db.test.ts.
vi.mock("@/lib/plan-fee-month", () => ({ planFeePrepaidReader: mocks.planFeePrepaidReader }));
vi.mock("@/lib/invoice-amount-differences", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/invoice-amount-differences")>()), readOpenInvoiceDifferences: mocks.readOpenInvoiceDifferences,
  readDuplicateMonthInvoices: mocks.readDuplicateMonthInvoices,
}));
vi.mock("@/lib/overdue-affiliate-commissions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/overdue-affiliate-commissions")>()), readOverdueAffiliateCommissions: mocks.readOverdueAffiliateCommissions,
}));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    settlement: { findMany: mocks.settlementFindMany, findUnique: mocks.settlementFindUnique },
    settlementAdjustmentLedgerEntry: { findMany: mocks.adjustmentFindMany },
    vendor: { findMany: mocks.vendorFindMany },
    payoutItem: { findMany: async () => [] },
    $queryRaw: mocks.queryRaw,
  }),
}));

import AdminBillingSettlementsPage from "./page";

const vendor = {
  id: "vendor-1",
  name: "示範商家",
  createdAt: new Date("2026-07-01T00:00:00.000Z"),
  subscriptions: [{ status: "active", plan: { name: "專業方案" } }],
};

const settlement = (overrides: Record<string, unknown> = {}) => ({
  id: "settlement-1",
  vendorId: vendor.id,
  vendor,
  monthKey: "2026-07",
  status: "locked",
  createdAt: new Date("2026-08-01T00:00:00.000Z"),
  lockedAt: new Date("2026-08-02T00:00:00.000Z"),
  payoutBatchId: null,
  payoutBatch: null,
  monthlyFeeCents: 10000,
  overflowFeeCents: 2000,
  paymentServiceFeeCents: 1500,
  transactionServiceFeeCents: 1000,
  paymentGatewayFeeCents: 750,
  adjustmentAmountCents: -250,
  coursePromoterShareCents: 0,
  adjustmentReason: "退款手續費調整",
  finalPayoutAmountCents: 234250,
  adjustmentRequests: [],
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.queryRaw.mockResolvedValue([]);
  mocks.planFeePrepaidReader.mockResolvedValue(() => false);
  mocks.readOpenInvoiceDifferences.mockResolvedValue({ rows: [], truncated: false });
  mocks.readDuplicateMonthInvoices.mockResolvedValue({ rows: [], truncated: false });
  mocks.readOverdueAffiliateCommissions.mockResolvedValue({ rows: [], truncated: false });
  mocks.readMonthsWithoutSettlement.mockResolvedValue({ rows: [], truncated: false });
  mocks.requireFinanceAdmin.mockResolvedValue({ member: { id: "finance-admin" } });
  mocks.vendorFindMany.mockResolvedValue([vendor, {
    ...vendor,
    id: "vendor-2",
    name: "未設定方案商家",
    subscriptions: [],
  }]);
  mocks.settlementFindMany.mockResolvedValue([
    settlement(),
    settlement({
      id: "settlement-paid",
      status: "paid",
      payoutBatchId: "batch-1",
      payoutBatch: { batchNumber: "PAYOUT-2026-07" },
      finalPayoutAmountCents: 100000,
    }),
    settlement({ id: "settlement-ready", status: "ready_for_payout", lockedAt: null }),
    settlement({ id: "settlement-reviewing", status: "reviewing", lockedAt: null }),
    settlement({ id: "settlement-failed", status: "failed", lockedAt: null, finalPayoutAmountCents: 0 }),
    settlement({ id: "settlement-draft", status: "draft", lockedAt: null, finalPayoutAmountCents: 0 }),
  ]);
});

describe("admin settlement source attribution", () => {
  it("renders vendor, settlement states, reconciliation amounts, and available actions", async () => {
    const html = renderToStaticMarkup(await AdminBillingSettlementsPage({
      searchParams: Promise.resolve({}),
    }));

    expect(mocks.requireFinanceAdmin).toHaveBeenCalledExactlyOnceWith();
    expect(html).toContain("平台月結管理");
    expect(html).toContain("示範商家 · 2026-07");
    expect(html).toContain("專業方案");
    expect(html).toContain("未設定方案商家");
    expect(html).toContain("待出款月結");
    expect(html).toContain("建立出款");
    expect(html).toContain("鎖定月結");
    expect(html).toContain("PAYOUT-2026-07");
    expect(html).toContain("退款手續費調整");
    expect(html).toContain("已付款");
    expect(html).toContain("可出款");
    expect(html).toContain("reviewing");
    expect(html).toContain("failed");
    expect(html).toContain("draft");
    expect(html).toContain('name="settlementIds"');
    expect(html).toContain('name="adjustmentAmount"');
  });

  it("lists months billed twice and old commissions that are in no payout, only when there are any (A21-11)", async () => {
    const page = async () => renderToStaticMarkup(await AdminBillingSettlementsPage({ searchParams: Promise.resolve({}) }));
    const empty = await page();
    expect(empty).not.toContain("同一個月有兩張以上的帳單");
    expect(empty).not.toContain("推廣佣金還沒有進入出款");

    mocks.readDuplicateMonthInvoices.mockResolvedValue({
      rows: [{ vendorId: "vendor-1", vendorName: "示範商家", monthKey: "2026-05", invoices: [
        { id: "invoice-1", invoiceNumber: "INV-OLD-1", status: "paid", totalCents: 99_900 }, { id: "invoice-2", invoiceNumber: "INV-OLD-2", status: "refunded", totalCents: 99_900 },
      ] }],
      truncated: true,
    });
    const overdue = (monthKey: string, state: string) => ({ vendorId: "vendor-1", vendorName: "示範商家", monthKey, commissionCount: 3, balanceCents: 123_400, settlement: state });
    mocks.readOverdueAffiliateCommissions.mockResolvedValue({ rows: [overdue("2026-03", "none"), overdue("2026-04", "locked")], truncated: false });
    const html = await page();
    expect(html).toContain("INV-OLD-1");
    expect(html).toContain("INV-OLD-2");
    expect(html).toContain("NT$999");
    expect(html).toContain("已付款");
    expect(html).toContain("只列出前 50 個月份");
    expect(html).toContain("3 筆佣金，合計 NT$1,234");
    expect(html).toContain("/admin/billing/settlements?vendor=vendor-1&amp;month=2026-03#generate-settlement");
    expect(html).toContain("會自動併入");
    expect(html).not.toContain("month=2026-04");
  });

  it("shows a pending large adjustment with approve only for a different admin (F-049)", async () => {
    const request = { id: "request-1", amountCents: 6_000_000, reason: "年度保證金退還", requestedAt: new Date("2026-08-03T00:00:00.000Z"), requestedBy: "admin-a", status: "pending" };
    mocks.settlementFindMany.mockResolvedValue([
      settlement({ id: "settlement-review", status: "reviewing", lockedAt: null, adjustmentRequests: [request] }),
    ]);

    const html = renderToStaticMarkup(await AdminBillingSettlementsPage({ searchParams: Promise.resolve({ status: "adjustment_pending" }) }));
    expect(mocks.settlementFindMany).toHaveBeenCalledWith(expect.objectContaining({
      include: expect.objectContaining({
        adjustmentRequests: { where: { status: { in: ["pending", "rejected_by_lock"] } }, orderBy: { requestedAt: "desc" }, take: 5 },
      }),
    }));
    expect(html).toContain("待覆核調整");
    expect(html).toContain("年度保證金退還");
    expect(html).toContain("核准調整");
    expect(html).toContain("退回申請");
    expect(html).toContain('role="status"');
    expect(html).toContain("需由另一位平台管理員核准後才會生效");

    mocks.requireFinanceAdmin.mockResolvedValue({ member: { id: "admin-a" } });
    const own = renderToStaticMarkup(await AdminBillingSettlementsPage({ searchParams: Promise.resolve({}) }));
    expect(own).not.toContain("核准調整");
    expect(own).toContain("撤回申請");
  });

  it("lists a request that locking the settlement closed (review m-4)", async () => {
    mocks.requireFinanceAdmin.mockResolvedValue({ member: { id: "admin-a" } });
    mocks.settlementFindMany.mockResolvedValue([settlement({
      adjustmentRequests: [{
        id: "request-2", amountCents: -7_000_000, reason: "跨期追回", requestedAt: new Date("2026-08-03T00:00:00.000Z"),
        requestedBy: "admin-a", status: "rejected_by_lock",
      }],
    })]);
    const html = renderToStaticMarkup(await AdminBillingSettlementsPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("鎖定時自動退回");
    expect(html).toContain("跨期追回");
    expect(html).toContain("（由你申請）");
    expect(html).not.toContain("核准調整");
  });

  it.each([
    ["locked", "這筆月結已鎖定，不能再重新計算或調整。"],
    ["missing", "找不到指定的商家或月結資料。"],
  ])("renders allowlisted feedback for %s", async (error, message) => {
    const html = renderToStaticMarkup(await AdminBillingSettlementsPage({
      searchParams: Promise.resolve({ error }),
    }));

    expect(html).toContain('role="alert"');
    expect(html).toContain(message);
    expect(html).not.toContain("raw-provider-error");
  });

  it("lists collected months without a settlement and pre-fills the existing form (A20-11 round 2)", async () => {
    const render = async (query: Record<string, string> = {}) => renderToStaticMarkup(await AdminBillingSettlementsPage({ searchParams: Promise.resolve(query) }));
    await expect(render()).resolves.not.toContain("有款項但還沒有月結");
    mocks.readMonthsWithoutSettlement.mockResolvedValue({
      rows: [
        { vendorId: "vendor-2", vendorName: "未設定方案商家", monthKey: "2026-06", paymentCount: 3, grossAmountCents: 1_000_000, refundCount: 0, refundAmountCents: 0, carriedInCents: 0, courseShareReturnedCents: 0 },
        { vendorId: "vendor-1", vendorName: "示範商家", monthKey: "2026-06", paymentCount: 0, grossAmountCents: 0, refundCount: 2, refundAmountCents: 60_000, carriedInCents: -57_600, courseShareReturnedCents: 3_000 },
      ], truncated: true,
    });
    const html = await render();
    expect(html).toContain("有款項但還沒有月結");
    expect(html).toContain("未設定方案商家 · 2026-06");
    // Each row says whether money came in or has to be deducted.
    const [collected, deducted] = [html.split("示範商家 · 2026-06")[0], html.split("示範商家 · 2026-06")[1]!.split("</li>")[0]];
    expect(collected).toContain("有收款：3 筆付款，付款金額合計 NT$10,000");
    expect(collected).not.toContain("要扣回的退款：");
    expect(deducted).toContain("要扣回的退款：2 筆，退款金額合計 NT$600");
    expect(deducted).toContain("要扣回的結轉：前期負餘額 NT$576");
    expect(deducted).toContain("要還給商家的學生分潤：NT$30");
    expect(collected).not.toContain("要還給商家的學生分潤");
    expect(deducted).not.toContain("有收款：");
    expect(html).toContain('href="/admin/billing/settlements?vendor=vendor-2&amp;month=2026-06#generate-settlement"');
    expect(html).toContain("只列出前 50 筆");

    const filled = await render({ vendor: "vendor-2", month: "2026-06" });
    expect(filled).toMatch(/<option value="vendor-2" selected="">/);
    expect(filled).toMatch(/<input type="month"[^>]* name="monthKey" value="2026-06"/);
    // An address with anything else fills in nothing.
    const other = await render({ vendor: "vendor-x", month: "2026-13" });
    expect(other).not.toContain("vendor-x");
    expect(other).not.toContain("2026-13");
  });

  it("shows the students' course shares of a month that has some (A22-06)", async () => {
    const page = async () => renderToStaticMarkup(await AdminBillingSettlementsPage({ searchParams: Promise.resolve({}) }));
    await expect(page()).resolves.not.toContain("學生分潤（平台代付）");
    mocks.settlementFindMany.mockResolvedValue([settlement({ coursePromoterShareCents: BigInt(12_300) })]);
    await expect(page()).resolves.toMatch(/學生分潤（平台代付）<\/p><p[^>]*>(?:NT)?\$123</u);
    mocks.settlementFindMany.mockResolvedValue([settlement({ coursePromoterShareCents: BigInt(-4_500) })]);
    const given = await page();
    expect(given).toMatch(/退回的學生分潤<\/p><p[^>]*>(?:NT)?\$45</u);
    expect(given).not.toContain("學生分潤（平台代付）");
  });

  it("names the earlier month to lock first, read from the settlement (A20-11 round 2)", async () => {
    const page = async () => renderToStaticMarkup(await AdminBillingSettlementsPage({ searchParams: Promise.resolve({ error: "carry_source_unlocked", settlement: "settlement-1" }) }));
    mocks.settlementFindUnique.mockResolvedValue({ vendorId: vendor.id, monthKey: "2026-08", vendor: { name: vendor.name } });
    mocks.adjustmentFindMany.mockResolvedValue([{ sourceMonthKey: "2026-07" }]);
    mocks.settlementFindMany.mockResolvedValue([]);
    const blocked = await page();
    expect(blocked).toContain("請先鎖定較早的月份，再回來鎖這個月份");
    expect(blocked).toContain("示範商家 2026-08：請先鎖定 2026-07 的月結。");
    mocks.adjustmentFindMany.mockResolvedValue([]);
    await expect(page()).resolves.toContain("示範商家 2026-08：較早月份都已鎖定，請再鎖定一次。");
  });

  it("lists invoices whose amount differs from the latest calculation, and why a month has no monthly fee (A21-01)", async () => {
    const page = async () => renderToStaticMarkup(await AdminBillingSettlementsPage({ searchParams: Promise.resolve({}) }));
    mocks.settlementFindMany.mockResolvedValue([settlement({ monthlyFeeCents: BigInt(0) })]);
    const before = await page();
    expect(before).not.toContain("帳單金額和最新計算不同");
    expect(before).not.toContain("本月月費已在選方案時付清");

    const row = { invoiceId: "invoice-1", invoiceNumber: "INV-1", vendorId: vendor.id, vendorName: vendor.name, monthKey: "2026-07", settlementLocked: false, canRegenerate: true, invoiceTotalCents: 99_900, calculatedTotalCents: 120_000 };
    mocks.readOpenInvoiceDifferences.mockResolvedValue({ rows: [row, { ...row, invoiceId: "invoice-2", monthKey: "2026-06", settlementLocked: true, canRegenerate: false }, { ...row, invoiceId: "invoice-3", monthKey: "2026-05", canRegenerate: false }], truncated: true });
    mocks.planFeePrepaidReader.mockResolvedValue(() => true);
    const html = await page();
    expect(html).toContain("帳單金額：NT$999");
    expect(html).toContain("最新計算：NT$1,200");
    expect(html).toContain(`vendor=${vendor.id}&amp;month=2026-07#generate-settlement`);
    expect(html).not.toContain("month=2026-06#generate-settlement");
    expect(html).not.toContain("month=2026-05#generate-settlement");
    expect(html).toContain("重新產生不會改這張帳單");
    expect(html).toContain("月結已鎖定，不能重新產生；帳單維持原金額。");
    expect(html).toContain("只列出前 50 筆");
    expect(html).toContain("本月月費已在選方案時付清。");
    expect(mocks.planFeePrepaidReader).toHaveBeenCalledWith(expect.any(Object), "all-vendors");
  });

  it("warns next to the lock of the month whose invoice differs, and only there (A21-01)", async () => {
    const draft = { status: "draft", lockedAt: null };
    mocks.settlementFindMany.mockResolvedValue([settlement({ ...draft, monthKey: "2026-07" }), settlement({ ...draft, id: "settlement-2", monthKey: "2026-06" })]);
    mocks.readOpenInvoiceDifferences.mockResolvedValue({ truncated: false, rows: [{
      invoiceId: "invoice-1", invoiceNumber: "INV-1", vendorId: vendor.id, vendorName: vendor.name, monthKey: "2026-07", settlementLocked: false, canRegenerate: true, invoiceTotalCents: 99_900, calculatedTotalCents: 120_000,
    }] });
    const html = renderToStaticMarkup(await AdminBillingSettlementsPage({ searchParams: Promise.resolve({}) }));
    expect(html.match(/帳單金額是 NT\$999，最新計算是 NT\$1,200。鎖定後帳單就固定在原金額/gu)).toHaveLength(1);
  });

  it("names the month that was not locked because it has no invoice, read from the settlement (A21-01)", async () => {
    mocks.settlementFindUnique.mockResolvedValue({ vendorId: vendor.id, monthKey: "2026-08", vendor: { name: vendor.name } });
    for (const error of ["draft_before_month_end", "invoice_missing"]) {
      const html = renderToStaticMarkup(await AdminBillingSettlementsPage({ searchParams: Promise.resolve({ error, settlement: "settlement-1" }) }));
      expect(html).toContain("示範商家 2026-08</span> 沒有鎖定");
      expect(html).toContain(`vendor=${vendor.id}&amp;month=2026-08#generate-settlement`);
    }
  });

  it("offers the lock only after the month ended in UTC, and names late payments (A20-11)", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-07-31T23:59:59.999Z") });
    try {
      mocks.settlementFindMany.mockResolvedValue([settlement({ status: "draft", lockedAt: null })]);
      mocks.queryRaw.mockResolvedValue([{ vendorId: vendor.id, settlementMonthKey: "2026-07", paidMonthKey: "2026-06", paymentCount: 1, grossAmountCents: BigInt(10_000), orderNumbers: ["LATE-1"] }]);
      const open = renderToStaticMarkup(await AdminBillingSettlementsPage({ searchParams: Promise.resolve({}) }));
      expect(open).toContain("月份還沒結束，這是目前為止的草稿。台灣時間次月 1 日上午 8 點後才會開帳單，也才能鎖定月結。");
      expect(open).not.toContain("正在鎖定月結");
      expect(open).toContain("2026-06 付款 1 筆，付款金額合計 NT$100；訂單編號：LATE-1");
      vi.setSystemTime(new Date("2026-08-01T00:00:00.000Z"));
      const ended = renderToStaticMarkup(await AdminBillingSettlementsPage({ searchParams: Promise.resolve({}) }));
      expect(ended).toContain(">鎖定月結</button>");
      expect(ended).not.toContain("月份還沒結束");
    } finally {
      vi.useRealTimers();
    }
  });
});
