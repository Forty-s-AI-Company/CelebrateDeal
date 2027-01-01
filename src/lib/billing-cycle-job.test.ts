import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  BillingCycleError: class BillingCycleError extends Error {
    code: string;

    constructor(code: string) {
      super(code);
      this.name = "BillingCycleError";
      this.code = code;
    }
  },
  invoiceIssueAt: vi.fn(),
  monthRange: vi.fn(),
  generateSettlementForVendor: vi.fn(),
  subscriptionFindMany: vi.fn(),
  applyDuePlanChanges: vi.fn(),
  vendorIdsWithSettlementMoney: vi.fn(),
  invoiceUpdateMany: vi.fn(),
}));

// invoiceDueAt is deliberately not mocked: the job must decide when to issue
// from the issue day, never from the payment deadline (A6).
vi.mock("@/lib/billing", async (importOriginal) => ({
  invoiceIssueAt: mocks.invoiceIssueAt,
  monthRange: mocks.monthRange,
  taiwanDayStart: (await importOriginal<typeof import("@/lib/billing")>()).taiwanDayStart,
}));
vi.mock("@/lib/billing-cycle", () => ({
  BillingCycleError: mocks.BillingCycleError,
  generateSettlementForVendor: mocks.generateSettlementForVendor,
}));
vi.mock("@/lib/scheduled-plan-change", () => ({ applyDuePlanChanges: mocks.applyDuePlanChanges }));
vi.mock("@/lib/settlement-money", () => ({ vendorIdsWithSettlementMoney: mocks.vendorIdsWithSettlementMoney }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    vendorSubscription: { findMany: mocks.subscriptionFindMany },
    invoice: { updateMany: mocks.invoiceUpdateMany },
  }),
}));

import { runBillingCycleJob } from "./billing-cycle-job";

const now = new Date("2026-08-06T12:00:00.000Z");
/** 2026-08-06 00:00 Taiwan time: deadlines before today are overdue, today's are not. */
const taiwanToday = new Date("2026-08-05T16:00:00.000Z");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.monthRange.mockReturnValue({
    start: new Date("2026-07-01T00:00:00.000Z"),
    end: new Date("2026-08-01T00:00:00.000Z"),
  });
  mocks.invoiceIssueAt.mockImplementation((_monthKey: string, billingCycleDay: number) => (
    new Date(`2026-08-${String(billingCycleDay).padStart(2, "0")}T00:00:00.000Z`)
  ));
  mocks.subscriptionFindMany.mockResolvedValue([
    { vendorId: "vendor-due", billingCycleDay: 5, startedAt: new Date("2026-01-01T00:00:00.000Z") },
    { vendorId: "vendor-due", billingCycleDay: 5, startedAt: new Date("2025-01-01T00:00:00.000Z") },
    { vendorId: "vendor-not-due", billingCycleDay: 10, startedAt: new Date("2026-01-01T00:00:00.000Z") },
  ]);
  mocks.vendorIdsWithSettlementMoney.mockResolvedValue([]);
  mocks.generateSettlementForVendor.mockResolvedValue({ outcome: "created", invoiceOutcome: "created", invoiceDifference: null });
  mocks.invoiceUpdateMany.mockResolvedValue({ count: 3 });
});

describe("runBillingCycleJob", () => {
  it("still settles every vendor when starting the scheduled cheaper plans fails (A22-03)", async () => {
    mocks.applyDuePlanChanges.mockRejectedValueOnce(new Error("synthetic"));
    await expect(runBillingCycleJob(now)).resolves.toMatchObject({ processed: 1, failed: 0 });
    expect(mocks.generateSettlementForVendor).toHaveBeenCalledOnce();
  });

  it("processes each vendor with a plan once, skips future cycle days, and marks overdue invoices", async () => {
    await expect(runBillingCycleJob(now)).resolves.toEqual({
      monthKey: "2026-07",
      processed: 1,
      settledWithoutPlan: 0,
      skippedNotDue: 1,
      locked: 0,
      conflicts: 0,
      terminalInvoiceConflicts: 0,
      openInvoiceDifferences: 0,
      voidInvoiceDifferences: 0,
      settledWithoutInvoice: 0,
      streamReconciliationRequired: 0,
      unsupportedCurrency: 0,
      missingSubscription: 0,
      failed: 0,
      overdueMarked: 3,
      automaticCharges: 0,
    });

    expect(mocks.generateSettlementForVendor).toHaveBeenCalledOnce();
    expect(mocks.generateSettlementForVendor).toHaveBeenCalledWith("vendor-due", "2026-07", { now, scheduled: true });
    expect(mocks.invoiceIssueAt).toHaveBeenCalledWith("2026-07", 5);
    expect(mocks.invoiceIssueAt).toHaveBeenCalledWith("2026-07", 10);
    expect(mocks.invoiceUpdateMany).toHaveBeenCalledWith({
      where: { status: "issued", totalCents: { gt: 0 }, dueAt: { lt: taiwanToday } },
      data: { status: "overdue" },
    });
  });

  it("is platform-wide without options: no vendor filter on subscriptions or the overdue sweep", async () => {
    await runBillingCycleJob(now);

    expect(mocks.subscriptionFindMany).toHaveBeenCalledOnce();
    const subscriptionWhere = mocks.subscriptionFindMany.mock.calls[0]?.[0].where;
    expect(subscriptionWhere).not.toHaveProperty("vendorId");
    expect(mocks.vendorIdsWithSettlementMoney).toHaveBeenCalledExactlyOnceWith(expect.any(Object), "2026-07", undefined);
    expect(subscriptionWhere).toMatchObject({ status: { in: ["active", "ended"] }, startedAt: { lt: new Date("2026-08-01T00:00:00.000Z") } });
    expect(mocks.invoiceUpdateMany.mock.calls[0]?.[0].where).toEqual({ status: "issued", totalCents: { gt: 0 }, dueAt: { lt: taiwanToday } });
  });

  it("limits issuing and the overdue sweep to the given vendors for internal callers", async () => {
    const vendorIds = ["vendor-due", "vendor-not-due"];

    await runBillingCycleJob(now, { vendorIds });

    expect(mocks.subscriptionFindMany.mock.calls[0]?.[0].where).toMatchObject({
      vendorId: { in: vendorIds },
      status: { in: ["active", "ended"] },
    });
    expect(mocks.vendorIdsWithSettlementMoney).toHaveBeenCalledWith(expect.any(Object), "2026-07", vendorIds);
    expect(mocks.invoiceUpdateMany).toHaveBeenCalledWith({
      where: { vendorId: { in: vendorIds }, status: "issued", totalCents: { gt: 0 }, dueAt: { lt: taiwanToday } },
      data: { status: "overdue" },
    });
  });

  it("issues on the issue day itself and passes the run time to invoice generation (A6)", async () => {
    mocks.subscriptionFindMany.mockResolvedValueOnce([
      { vendorId: "vendor-issue-today", billingCycleDay: 6, startedAt: new Date("2026-01-01T00:00:00.000Z") },
      { vendorId: "vendor-issue-tomorrow", billingCycleDay: 7, startedAt: new Date("2026-01-01T00:00:00.000Z") },
    ]);

    await expect(runBillingCycleJob(now)).resolves.toMatchObject({ processed: 1, skippedNotDue: 1 });

    expect(mocks.generateSettlementForVendor).toHaveBeenCalledOnce();
    expect(mocks.generateSettlementForVendor).toHaveBeenCalledWith("vendor-issue-today", "2026-07", { now, scheduled: true });
    // The overdue sweep still only moves `issued` invoices whose deadline has passed.
    expect(mocks.invoiceUpdateMany).toHaveBeenCalledWith({
      where: { status: "issued", totalCents: { gt: 0 }, dueAt: { lt: taiwanToday } },
      data: { status: "overdue" },
    });
  });

  it("adds every vendor with money but without a plan once, on the default issue day (A20-11)", async () => {
    mocks.vendorIdsWithSettlementMoney.mockResolvedValue(["vendor-due", "vendor-not-due", "vendor-without-plan"]);

    await expect(runBillingCycleJob(now)).resolves.toMatchObject({ processed: 2, settledWithoutPlan: 1, skippedNotDue: 1 });
    expect(mocks.generateSettlementForVendor.mock.calls.map(([vendorId]) => vendorId)).toEqual(["vendor-due", "vendor-without-plan"]);

    mocks.invoiceIssueAt.mockReturnValue(new Date("2026-08-07T00:00:00.000Z"));
    await expect(runBillingCycleJob(now)).resolves.toMatchObject({ processed: 0, settledWithoutPlan: 0, skippedNotDue: 3 });
    expect(mocks.invoiceIssueAt).toHaveBeenLastCalledWith("2026-07", 5);
  });

  it("counts a kept paid invoice as processed, and a locked or failed settlement not", async () => {
    mocks.subscriptionFindMany.mockResolvedValue([
      { vendorId: "vendor-locked", billingCycleDay: 5, startedAt: new Date("2026-01-01T00:00:00.000Z") },
      { vendorId: "vendor-drift", billingCycleDay: 5, startedAt: new Date("2026-01-01T00:00:00.000Z") },
      { vendorId: "vendor-failed", billingCycleDay: 5, startedAt: new Date("2026-01-01T00:00:00.000Z") },
    ]);
    mocks.generateSettlementForVendor
      .mockRejectedValueOnce(new mocks.BillingCycleError("locked"))
      .mockResolvedValueOnce({ outcome: "terminal_unchanged", invoiceOutcome: "kept_paid", invoiceDifference: { totalCents: { invoice: 1, calculated: 2 } } })
      .mockRejectedValueOnce(new Error("database failure"));

    await expect(runBillingCycleJob(now)).resolves.toMatchObject({
      processed: 1,
      locked: 1,
      terminalInvoiceConflicts: 1,
      failed: 1,
      automaticCharges: 0,
    });
  });

  it("reports non-TWD settlements separately from infrastructure failures (F-041)", async () => {
    mocks.subscriptionFindMany.mockResolvedValueOnce([
      { vendorId: "vendor-non-twd", billingCycleDay: 5, startedAt: new Date("2026-01-01T00:00:00.000Z") },
    ]);
    mocks.generateSettlementForVendor.mockRejectedValueOnce(new mocks.BillingCycleError("unsupported_currency"));

    await expect(runBillingCycleJob(now)).resolves.toMatchObject({ processed: 0, unsupportedCurrency: 1, failed: 0 });
  });

  it("reports unresolved Stream reconciliation separately from infrastructure failures", async () => {
    mocks.subscriptionFindMany.mockResolvedValueOnce([
      { vendorId: "vendor-stream-review", billingCycleDay: 5, startedAt: new Date("2026-01-01T00:00:00.000Z") },
    ]);
    mocks.generateSettlementForVendor.mockRejectedValueOnce(new mocks.BillingCycleError("stream_reconciliation_required"));

    await expect(runBillingCycleJob(now)).resolves.toMatchObject({
      processed: 0,
      streamReconciliationRequired: 1,
      failed: 0,
      automaticCharges: 0,
    });
  });
});
