import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  applyDuePlanChangeForVendor: vi.fn(),
  calculateSettlement: vi.fn(),
  invoicePaymentDeadline: vi.fn(),
  invoiceNumber: vi.fn(),
  billingOpenForMonth: vi.fn(),
  paymentTransactionFindFirst: vi.fn(),
  vendorFindUnique: vi.fn(),
  settlementFindUnique: vi.fn(),
  settlementUpdateMany: vi.fn(),
  settlementFindUniqueInTransaction: vi.fn(),
  settlementCreate: vi.fn(),
  invoiceFindMany: vi.fn(),
  invoiceFindUnique: vi.fn(),
  invoiceUpdate: vi.fn(),
  invoiceCreate: vi.fn(),
  invoiceUpdateMany: vi.fn(),
  reconciliationFindFirstInTransaction: vi.fn(),
  upsertUsageSnapshot: vi.fn(),
  writeAuditLogInTransaction: vi.fn(),
  transaction: vi.fn(),
  StreamUsageReconciliationRequiredError: class StreamUsageReconciliationRequiredError extends Error {
    readonly code = "stream_reconciliation_required";
    constructor() {
      super("stream_reconciliation_required");
      this.name = "StreamUsageReconciliationRequiredError";
    }
  },
  UnclassifiedPaymentPurposeError: class UnclassifiedPaymentPurposeError extends Error {
    readonly code = "unclassified_payment_purpose";
  },
  assertSettlementInputsUnchanged: vi.fn(),
  settleNetPayable: vi.fn(),
  SettlementInputsChangedError: class SettlementInputsChangedError extends Error {
    readonly code = "stale_settlement";
  },
  SettlementCarryForwardError: class SettlementCarryForwardError extends Error {
    readonly code = "carry_forward_target_locked";
  },
}));

vi.mock("@/lib/billing", () => ({
  calculateSettlement: mocks.calculateSettlement,
  invoicePaymentDeadline: mocks.invoicePaymentDeadline,
  invoiceNumber: mocks.invoiceNumber,
  monthRange: () => ({ start: new Date("2026-07-01T00:00:00.000Z"), end: new Date("2026-08-01T00:00:00.000Z") }),
  StreamUsageReconciliationRequiredError: mocks.StreamUsageReconciliationRequiredError,
  UnclassifiedPaymentPurposeError: mocks.UnclassifiedPaymentPurposeError,
}));

// A22-03: covered on PostgreSQL in scheduled-plan-change.db.test.ts.
vi.mock("@/lib/scheduled-plan-change", () => ({ applyDuePlanChangeForVendor: mocks.applyDuePlanChangeForVendor }));
vi.mock("@/lib/plan-fee-month", () => ({ billingOpenForMonth: mocks.billingOpenForMonth }));

vi.mock("@/lib/db", () => ({
  getDb: () => ({
    vendor: { findUnique: mocks.vendorFindUnique },
    settlement: { findUnique: mocks.settlementFindUnique },
    $transaction: mocks.transaction,
  }),
}));
vi.mock("@/lib/usage-estimation", () => ({ upsertUsageSnapshot: mocks.upsertUsageSnapshot }));
vi.mock("@/lib/audit", () => ({ writeAuditLogInTransaction: mocks.writeAuditLogInTransaction }));
vi.mock("@/lib/settlement-period", () => ({
  settlementMonthEnded: (_monthKey: string, now: Date) => now.getTime() >= Date.UTC(2026, 7, 1),
  assertSettlementInputsUnchanged: mocks.assertSettlementInputsUnchanged,
  settleNetPayable: mocks.settleNetPayable,
  SettlementInputsChangedError: mocks.SettlementInputsChangedError,
  SettlementCarryForwardError: mocks.SettlementCarryForwardError,
}));

import { BillingCycleError, generateSettlementForVendor } from "./billing-cycle";
import { UnsupportedCurrencyError } from "@/lib/checkout-currency";
import { MissingSubscriptionError } from "@/lib/settlement-plan";

const calculation = {
  subscription: { billingCycleDay: 5 },
  streamUsageReconciliationStatus: "NO_EVIDENCE",
  streamUsageReconciliationId: null,
  monthlyFeeCents: 1_000,
  overflowFeeCents: 200,
  paymentServiceFeeCents: 300,
  // Billed by the invoice, as for a merchant that collects by itself.
  transactionServiceFeeCents: 400,
  invoicedTransactionServiceFeeCents: 400,
  affiliateManagementFeeCents: 500,
  paymentGatewayFeeCents: 600,
  grossRevenueCents: 10_000,
  payoutableAmountCents: 8_000,
  refundAmountCents: 0,
  carriedInCents: 0,
  coursePromoterShareCents: 700,
  coursePromoterPayer: "platform",
};

const settlement = {
  id: "settlement-1",
  vendorId: "vendor-1",
  monthKey: "2026-07",
  adjustmentAmountCents: 0,
  adjustmentReason: null,
  updatedAt: new Date("2026-07-01T00:00:00.000Z"),
  lockedAt: null,
};

// The payment deadline (issue day 2026-08-05 plus the seven-day term). The
// deadline rule itself is covered in billing.test.ts; here it is mocked and
// the tests pin which anchor it receives and how its result is used.
const paymentDeadline = new Date("2026-08-12T23:59:59.999+08:00");
const issueRunAt = new Date("2026-08-05T17:22:00.000Z");

const invoice = {
  id: "invoice-1",
  vendorId: "vendor-1",
  invoiceNumber: "vendor-2026-07-vendor-1",
  status: "issued",
  createdAt: issueRunAt,
  monthlyFeeCents: 1_000,
  overflowFeeCents: 200,
  paymentServiceFeeCents: 300,
  transactionServiceFeeCents: 400,
  affiliateManagementFeeCents: 500,
  subtotalCents: 2_400,
  taxCents: 0,
  totalCents: 2_400,
};

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.vendorFindUnique.mockResolvedValue({ id: "vendor-1", slug: "vendor" });
  mocks.settlementFindUnique.mockResolvedValue(null);
  mocks.calculateSettlement.mockResolvedValue(calculation);
  mocks.invoicePaymentDeadline.mockReturnValue(paymentDeadline);
  mocks.invoiceNumber.mockReturnValue("vendor-2026-07-vendor-1");
  mocks.settlementCreate.mockResolvedValue(settlement);
  mocks.settlementUpdateMany.mockResolvedValue({ count: 1 });
  mocks.settlementFindUniqueInTransaction.mockResolvedValue(settlement);
  mocks.invoiceFindMany.mockResolvedValue([]);
  mocks.invoiceFindUnique.mockResolvedValue(null);
  mocks.billingOpenForMonth.mockResolvedValue(true);
  mocks.paymentTransactionFindFirst.mockResolvedValue(null);
  mocks.invoiceUpdate.mockResolvedValue(invoice);
  mocks.invoiceCreate.mockResolvedValue(invoice);
  mocks.invoiceUpdateMany.mockResolvedValue({ count: 1 });
  mocks.reconciliationFindFirstInTransaction.mockResolvedValue(null);
  mocks.assertSettlementInputsUnchanged.mockResolvedValue(undefined);
  mocks.settleNetPayable.mockImplementation(async (_tx: unknown, input: { payableCents: number; adjustmentCents: number }) => ({
    finalPayoutAmountCents: Math.max(0, input.payableCents + input.adjustmentCents),
    carriedOutCents: Math.min(0, input.payableCents + input.adjustmentCents),
  }));
  mocks.upsertUsageSnapshot.mockResolvedValue({ snapshot: {}, record: { id: "usage-snapshot" } });
  mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({
    settlement: {
      create: mocks.settlementCreate,
      findUnique: mocks.settlementFindUniqueInTransaction,
      updateMany: mocks.settlementUpdateMany,
    },
    invoice: {
      findMany: mocks.invoiceFindMany,
      findUnique: mocks.invoiceFindUnique,
      update: mocks.invoiceUpdate,
      create: mocks.invoiceCreate,
      updateMany: mocks.invoiceUpdateMany,
    },
    paymentTransaction: { findFirst: mocks.paymentTransactionFindFirst },
    streamUsageReconciliation: { findFirst: mocks.reconciliationFindFirstInTransaction },
  }));
});

describe("generateSettlementForVendor", () => {
  it("creates a settlement and an issued invoice in one Serializable transaction", async () => {
    const result = await generateSettlementForVendor("vendor-1", "2026-07", { now: issueRunAt });

    expect(result.outcome).toBe("created");
    expect(mocks.upsertUsageSnapshot).toHaveBeenCalledWith("vendor-1", "2026-07");
    expect(mocks.calculateSettlement).toHaveBeenCalledWith("vendor-1", "2026-07");
    expect(mocks.settlementCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ vendorId: "vendor-1", monthKey: "2026-07", finalPayoutAmountCents: 8_000 }),
    });
    // A new invoice anchors its deadline on this run and pins createdAt to it.
    expect(mocks.invoicePaymentDeadline).toHaveBeenCalledWith("2026-07", 5, issueRunAt);
    expect(mocks.invoiceCreate).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        vendorId: "vendor-1", monthKey: "2026-07", invoiceType: "monthly", invoiceNumber: "vendor-2026-07-vendor-1",
        status: "issued", totalCents: 2_400, dueAt: paymentDeadline, createdAt: issueRunAt,
      }),
    });
    expect(mocks.invoiceUpdate).not.toHaveBeenCalled();
    expect(mocks.invoiceUpdateMany).not.toHaveBeenCalled();
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
  });

  it("defaults the run time to the current time for the admin generation path", async () => {
    const systemNow = new Date("2026-09-20T03:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(systemNow);

    await generateSettlementForVendor("vendor-1", "2026-07");

    expect(mocks.invoicePaymentDeadline).toHaveBeenCalledWith("2026-07", 5, systemNow);
    expect(mocks.invoiceCreate.mock.calls[0]?.[0].data).toMatchObject({ createdAt: systemNow });
  });

  it("anchors a regenerated invoice's deadline on its stored createdAt, so the deadline never moves", async () => {
    const lateCreatedAt = new Date("2026-08-20T17:22:00.000Z");
    mocks.invoiceFindMany.mockResolvedValue([{ ...invoice, createdAt: lateCreatedAt }]);
    mocks.invoicePaymentDeadline.mockReturnValue(new Date("2026-08-27T23:59:59.999+08:00"));

    await generateSettlementForVendor("vendor-1", "2026-07", { now: new Date("2026-08-25T17:22:00.000Z") });

    expect(mocks.invoicePaymentDeadline).toHaveBeenCalledWith("2026-07", 5, lateCreatedAt);
    expect(mocks.invoiceUpdate.mock.calls[0]?.[0].data).toMatchObject({ dueAt: new Date("2026-08-27T23:59:59.999+08:00") });
  });

  it("finds the month's invoice by merchant and month, and changes only this merchant's", async () => {
    mocks.invoiceNumber.mockReturnValue("renamed-2026-07-vendor-1");
    mocks.invoiceFindMany.mockResolvedValue([invoice]);

    await generateSettlementForVendor("vendor-1", "2026-07", { now: issueRunAt });

    expect(mocks.invoiceFindMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: { vendorId: "vendor-1", monthKey: "2026-07", invoiceType: "monthly" } }));
    expect(mocks.invoiceUpdate).toHaveBeenCalledExactlyOnceWith({ where: { id: invoice.id, vendorId: "vendor-1" }, data: { dueAt: paymentDeadline } });
    expect(mocks.invoiceCreate).not.toHaveBeenCalled();
  });

  it("writes nothing when another merchant already has the invoice number", async () => {
    mocks.invoiceCreate.mockRejectedValue(Object.assign(new Error("unique"), { code: "P2002" }));

    await expect(generateSettlementForVendor("vendor-1", "2026-07", { now: issueRunAt }))
      .rejects.toMatchObject({ name: "BillingCycleError", code: "conflict" });

    expect(mocks.invoiceUpdate).not.toHaveBeenCalled();
    expect(mocks.invoiceUpdateMany).not.toHaveBeenCalled();
  });

  it("reopens an overdue invoice whose payment deadline has not passed with a guarded update (A6)", async () => {
    const now = new Date("2026-08-06T12:00:00.000Z");
    const overdue = { ...invoice, status: "overdue" };
    const reopened = { ...invoice, status: "issued", dueAt: paymentDeadline };
    mocks.invoiceFindMany.mockResolvedValue([overdue]);
    mocks.invoiceFindUnique.mockResolvedValueOnce(reopened);
    mocks.invoiceUpdate.mockResolvedValue({ ...overdue, dueAt: paymentDeadline });

    const result = await generateSettlementForVendor("vendor-1", "2026-07", { now });

    expect(result.outcome).toBe("created");
    expect(result.invoice).toBe(reopened);
    // The update never writes status; only the conditional update can, and
    // only from overdue, for this vendor, while the deadline has not passed.
    expect(mocks.invoiceUpdate.mock.calls[0]?.[0].data).not.toHaveProperty("status");
    expect(mocks.invoiceUpdate.mock.calls[0]?.[0].data).not.toHaveProperty("paidAt");
    expect(mocks.invoiceUpdateMany).toHaveBeenCalledWith({
      where: { id: invoice.id, vendorId: "vendor-1", status: "overdue", dueAt: { gte: now } },
      data: { status: "issued" },
    });
    expect(mocks.invoiceFindUnique).toHaveBeenLastCalledWith({ where: { id: invoice.id } });
  });

  it("keeps the updated invoice when the guarded reopen matches nothing (a payment landed first)", async () => {
    const overdue = { ...invoice, status: "overdue" };
    mocks.invoiceFindMany.mockResolvedValueOnce([overdue]);
    mocks.invoiceUpdateMany.mockResolvedValueOnce({ count: 0 });

    const result = await generateSettlementForVendor("vendor-1", "2026-07", { now: new Date("2026-08-06T12:00:00.000Z") });

    expect(result.invoice).toBe(invoice);
    expect(mocks.invoiceFindUnique).not.toHaveBeenCalled();
  });

  it("reopens an overdue invoice at the exact deadline, the last moment of the due day in Taiwan, when the job does not mark it overdue either", async () => {
    mocks.invoiceFindMany.mockResolvedValue([{ ...invoice, status: "overdue" }]);
    mocks.invoiceFindUnique.mockResolvedValue(invoice);

    await generateSettlementForVendor("vendor-1", "2026-07", { now: paymentDeadline });

    expect(mocks.invoiceUpdateMany).toHaveBeenCalledWith({
      where: { id: invoice.id, vendorId: "vendor-1", status: "overdue", dueAt: { gte: paymentDeadline } },
      data: { status: "issued" },
    });
  });

  it("keeps an overdue invoice overdue once its payment deadline has passed", async () => {
    mocks.invoiceFindMany.mockResolvedValue([{ ...invoice, status: "overdue" }]);

    await generateSettlementForVendor("vendor-1", "2026-07", { now: new Date("2026-08-13T00:00:00.000+08:00") });

    expect(mocks.invoiceUpdate.mock.calls[0]?.[0].data).toMatchObject({ dueAt: paymentDeadline });
    expect(mocks.invoiceUpdate.mock.calls[0]?.[0].data).not.toHaveProperty("status");
    expect(mocks.invoiceUpdateMany).not.toHaveBeenCalled();
  });

  it("does not reopen a legacy overdue invoice whose recomputed deadline has also passed", async () => {
    // Issued on time long ago: the anchor gives the scheduled deadline, which is in the past.
    mocks.invoiceFindMany.mockResolvedValue([{ ...invoice, status: "overdue", createdAt: new Date("2026-08-05T01:00:00.000Z") }]);

    await generateSettlementForVendor("vendor-1", "2026-07", { now: new Date("2026-09-01T00:00:00.000Z") });

    expect(mocks.invoicePaymentDeadline).toHaveBeenCalledWith("2026-07", 5, new Date("2026-08-05T01:00:00.000Z"));
    expect(mocks.invoiceUpdateMany).not.toHaveBeenCalled();
  });

  it.each(["issued", "draft"])("never changes the status of a %s invoice on regeneration", async (status) => {
    mocks.invoiceFindMany.mockResolvedValue([{ ...invoice, status }]);

    await generateSettlementForVendor("vendor-1", "2026-07", { now: new Date("2026-08-06T12:00:00.000Z") });

    expect(mocks.invoiceUpdate.mock.calls[0]?.[0].data).toMatchObject({ dueAt: paymentDeadline });
    expect(mocks.invoiceUpdate.mock.calls[0]?.[0].data).not.toHaveProperty("status");
    expect(mocks.invoiceUpdateMany).not.toHaveBeenCalled();
  });

  it("never changes a paid invoice whose amounts drifted: the settlement is updated and the difference audited (A20-11)", async () => {
    mocks.settlementFindUnique.mockResolvedValue(settlement);
    mocks.settlementFindUniqueInTransaction.mockResolvedValue(settlement);
    const paid = { ...invoice, status: "paid", monthlyFeeCents: 900, transactionServiceFeeCents: 100, subtotalCents: 2_000, totalCents: 2_000 };
    mocks.invoiceFindMany.mockResolvedValue([paid]);

    const difference = {
      monthlyFeeCents: { invoice: 900, calculated: 1_000 },
      transactionServiceFeeCents: { invoice: 100, calculated: 400 },
      subtotalCents: { invoice: 2_000, calculated: 2_400 },
      totalCents: { invoice: 2_000, calculated: 2_400 },
    };
    await expect(generateSettlementForVendor("vendor-1", "2026-07"))
      .resolves.toMatchObject({ outcome: "terminal_unchanged", invoice: paid, invoiceDifference: difference });

    expect(mocks.invoiceCreate).not.toHaveBeenCalled();
    expect(mocks.invoiceUpdate).not.toHaveBeenCalled();
    expect(mocks.invoiceUpdateMany).not.toHaveBeenCalled();
    // The plan's fees are the invoice's; the fees the payout deducts are the calculated ones.
    expect(mocks.settlementUpdateMany.mock.calls[0]?.[0].data).toMatchObject({
      monthlyFeeCents: 900, transactionServiceFeeCents: 400, paymentGatewayFeeCents: 600, payoutableAmountCents: 8_000, finalPayoutAmountCents: 8_000,
    });
    expect(mocks.writeAuditLogInTransaction).toHaveBeenCalledExactlyOnceWith(expect.any(Object), {
      vendorId: "vendor-1", actorLabel: "settlement_generation", action: "settlement_paid_invoice_kept", targetType: "Settlement", targetId: settlement.id,
      after: { monthKey: "2026-07", invoiceId: invoice.id, invoiceStatus: "paid", difference },
    });
  });

  it("writes no invoice, and changes none, when no plan covered the month (A20-11)", async () => {
    mocks.calculateSettlement.mockResolvedValue({ ...calculation, subscription: null });
    for (const existing of [null, invoice, { ...invoice, status: "paid", totalCents: 1 }]) {
      mocks.invoiceFindMany.mockResolvedValue(existing ? [existing] : []);
      await expect(generateSettlementForVendor("vendor-1", "2026-07")).resolves.toMatchObject({ invoice: null, invoiceOutcome: "no_plan", invoiceDifference: null, outcome: "created" });
    }
    expect(mocks.invoiceCreate).not.toHaveBeenCalled();
    expect(mocks.invoiceUpdate).not.toHaveBeenCalled();
    expect(mocks.invoiceUpdateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLogInTransaction).not.toHaveBeenCalled();
  });

  it.each([
    ["billingOpenForMonth false", "issued", false, false, 2_401, "billing_closed"],
    ["a void invoice", "void", true, false, 2_401, "kept_void"],
  ])("writes nothing to the invoice: %s (A21-01)", async (_label, status, open, scheduled, totalCents, invoiceOutcome) => {
    mocks.billingOpenForMonth.mockResolvedValue(open);
    mocks.invoiceFindMany.mockResolvedValue([{ ...invoice, status, totalCents }]);
    await expect(generateSettlementForVendor("vendor-1", "2026-07", { scheduled })).resolves.toMatchObject({ invoiceOutcome });
    expect(mocks.billingOpenForMonth).toHaveBeenCalledExactlyOnceWith(expect.any(Object), "vendor-1", new Date("2026-08-01T00:00:00.000Z"));
    expect(mocks.invoiceCreate).not.toHaveBeenCalled();
    expect(mocks.invoiceUpdate).not.toHaveBeenCalled();
    expect(mocks.invoiceUpdateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["the scheduled job", true, null, "kept_scheduled"],
    ["finance while a payment is pending", false, { id: "payment-1" }, "kept_pending_payment"],
    ["finance otherwise", false, null, "updated"],
  ])("changes an issued invoice's amounts only for finance: %s (A21-01)", async (_label, scheduled, payment, invoiceOutcome) => {
    mocks.invoiceFindMany.mockResolvedValue([{ ...invoice, monthlyFeeCents: 900, subtotalCents: 2_300, totalCents: 2_300 }]);
    mocks.paymentTransactionFindFirst.mockResolvedValue(payment);
    const result = await generateSettlementForVendor("vendor-1", "2026-07", { now: issueRunAt, scheduled });
    expect(result).toMatchObject({ invoiceOutcome, invoiceDifference: invoiceOutcome === "updated" ? null : { totalCents: { invoice: 2_300, calculated: 2_400 } } });
    const update = mocks.invoiceUpdate.mock.calls[0]?.[0].data;
    if (invoiceOutcome === "updated") expect(update).toMatchObject({ monthlyFeeCents: 1_000, totalCents: 2_400, dueAt: paymentDeadline });
    else expect(update).toEqual({ dueAt: paymentDeadline });
    // The settlement always follows the month.
    expect(mocks.settlementCreate.mock.calls[0]?.[0].data).toMatchObject({ monthlyFeeCents: 1_000 });
  });

  it("does not void an invoice that was paid while it was being regenerated (A21-01)", async () => {
    mocks.calculateSettlement.mockResolvedValue({ ...calculation, monthlyFeeCents: 0, overflowFeeCents: 0, paymentServiceFeeCents: 0, invoicedTransactionServiceFeeCents: 0, affiliateManagementFeeCents: 0 });
    mocks.invoiceFindMany.mockResolvedValue([invoice]);
    mocks.invoiceUpdateMany.mockResolvedValueOnce({ count: 0 });
    await expect(generateSettlementForVendor("vendor-1", "2026-07")).rejects.toMatchObject({ code: "conflict" });
    expect(mocks.invoiceUpdateMany).toHaveBeenCalledExactlyOnceWith({ where: { id: invoice.id, vendorId: "vendor-1", status: "issued", paidAt: null }, data: { status: "void" } });
  });

  it("maps a month without a plan and without money to its own code (A20-11)", async () => {
    mocks.calculateSettlement.mockRejectedValueOnce(new MissingSubscriptionError());
    await expect(generateSettlementForVendor("vendor-1", "2026-07")).rejects.toMatchObject({ name: "BillingCycleError", code: "missing_subscription" });
    expect(mocks.settlementCreate).not.toHaveBeenCalled();
  });

  it.each(["paid", "partially_refunded", "refunded"])("only refreshes dueAt when a %s invoice has the same amounts, even before its deadline", async (status) => {
    mocks.invoiceFindMany.mockResolvedValue([{ ...invoice, status }]);

    const result = await generateSettlementForVendor("vendor-1", "2026-07", { now: new Date("2026-08-06T12:00:00.000Z") });

    expect(result.outcome).toBe("terminal_unchanged");
    expect(mocks.invoicePaymentDeadline).toHaveBeenCalledWith("2026-07", 5, issueRunAt);
    expect(mocks.invoiceUpdate).toHaveBeenCalledWith({
      where: { id: invoice.id, vendorId: "vendor-1" },
      data: { dueAt: paymentDeadline },
    });
    expect(mocks.invoiceCreate).not.toHaveBeenCalled();
    expect(mocks.invoiceUpdateMany).not.toHaveBeenCalled();
  });

  it("rejects an invalid month before any database access", async () => {
    await expect(generateSettlementForVendor("vendor-1", "2026-13"))
      .rejects.toMatchObject({ name: "BillingCycleError", code: "invalid_month" });

    expect(mocks.vendorFindUnique).not.toHaveBeenCalled();
    expect(mocks.calculateSettlement).not.toHaveBeenCalled();
  });

  it("exposes a finite domain error for a locked settlement", async () => {
    mocks.settlementFindUnique.mockResolvedValue({ ...settlement, lockedAt: new Date("2026-08-01T00:00:00.000Z") });

    await expect(generateSettlementForVendor("vendor-1", "2026-07"))
      .rejects.toEqual(expect.objectContaining({ code: "locked" } satisfies Partial<BillingCycleError>));

    expect(mocks.calculateSettlement).not.toHaveBeenCalled();
  });

  it("does not create a settlement or invoice while a known Stream provider mismatch is unresolved", async () => {
    mocks.calculateSettlement.mockRejectedValueOnce(new mocks.StreamUsageReconciliationRequiredError());

    await expect(generateSettlementForVendor("vendor-1", "2026-07"))
      .rejects.toMatchObject({ name: "BillingCycleError", code: "stream_reconciliation_required" });

    expect(mocks.settlementCreate).not.toHaveBeenCalled();
    expect(mocks.invoiceCreate).not.toHaveBeenCalled();
  });

  it("maps a non-TWD settlement refusal to a bounded billing error without writes (F-041)", async () => {
    mocks.calculateSettlement.mockRejectedValueOnce(new UnsupportedCurrencyError("Monthly settlement"));

    await expect(generateSettlementForVendor("vendor-1", "2026-07"))
      .rejects.toMatchObject({ name: "BillingCycleError", code: "unsupported_currency" });

    expect(mocks.settlementCreate).not.toHaveBeenCalled();
    expect(mocks.invoiceCreate).not.toHaveBeenCalled();
  });

  it("carries a negative payable forward instead of refusing the settlement (F-039, D-32)", async () => {
    mocks.calculateSettlement.mockResolvedValueOnce({ ...calculation, grossRevenueCents: -5_000, payoutableAmountCents: -6_500, refundAmountCents: 15_000, carriedInCents: -1_000 });

    const result = await generateSettlementForVendor("vendor-1", "2026-07");

    expect(result.outcome).toBe("created");
    expect(mocks.assertSettlementInputsUnchanged).toHaveBeenCalledWith(expect.any(Object), {
      vendorId: "vendor-1", monthKey: "2026-07", refundAmountCents: 15_000, carriedInCents: -1_000,
    });
    expect(mocks.settleNetPayable).toHaveBeenCalledWith(expect.any(Object), { vendorId: "vendor-1", monthKey: "2026-07", payableCents: -6_500, adjustmentCents: 0 });
    expect(mocks.settlementCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        payoutableAmountCents: -6_500,
        finalPayoutAmountCents: 0,
        carriedOutCents: -6_500,
        carriedInCents: -1_000,
        refundAmountCents: 15_000,
      }),
    });
  });

  it("maps refunds booked between calculation and write to a conflict, and a locked carry target to its own code", async () => {
    mocks.assertSettlementInputsUnchanged.mockRejectedValueOnce(new mocks.SettlementInputsChangedError());
    await expect(generateSettlementForVendor("vendor-1", "2026-07")).rejects.toMatchObject({ code: "conflict" });

    mocks.settleNetPayable.mockRejectedValueOnce(new mocks.SettlementCarryForwardError());
    await expect(generateSettlementForVendor("vendor-1", "2026-07")).rejects.toMatchObject({ code: "carry_forward_target_locked" });
    expect(mocks.settlementCreate).not.toHaveBeenCalled();
  });

  it("maps an unclassified payment purpose to a bounded billing error without writes (F-038)", async () => {
    mocks.calculateSettlement.mockRejectedValueOnce(new mocks.UnclassifiedPaymentPurposeError());

    await expect(generateSettlementForVendor("vendor-1", "2026-07"))
      .rejects.toMatchObject({ name: "BillingCycleError", code: "unclassified_payment_purpose" });

    expect(mocks.settlementCreate).not.toHaveBeenCalled();
    expect(mocks.invoiceCreate).not.toHaveBeenCalled();
  });

  it("rechecks unresolved Stream mismatches inside the invoice transaction to close the race window", async () => {
    mocks.reconciliationFindFirstInTransaction.mockResolvedValueOnce({ id: "concurrent-mismatch" });

    await expect(generateSettlementForVendor("vendor-1", "2026-07"))
      .rejects.toMatchObject({ code: "stream_reconciliation_required" });

    expect(mocks.reconciliationFindFirstInTransaction).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-1",
        monthKey: "2026-07",
        OR: [
          { status: "MISMATCH" },
          { status: "RESOLVED", resolution: "ESCALATED" },
        ],
      },
      select: { id: true },
    });
    expect(mocks.settlementCreate).not.toHaveBeenCalled();
    expect(mocks.invoiceCreate).not.toHaveBeenCalled();
  });

  it("uses the reconciliation id as a CAS snapshot when evidence changes after calculation", async () => {
    mocks.reconciliationFindFirstInTransaction
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "newer-reconciliation" });

    await expect(generateSettlementForVendor("vendor-1", "2026-07"))
      .rejects.toMatchObject({ code: "conflict" });

    expect(mocks.reconciliationFindFirstInTransaction).toHaveBeenNthCalledWith(2, {
      where: { vendorId: "vendor-1", monthKey: "2026-07" },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    expect(mocks.settlementCreate).not.toHaveBeenCalled();
    expect(mocks.invoiceCreate).not.toHaveBeenCalled();
  });
});
