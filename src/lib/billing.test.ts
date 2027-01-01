import { beforeEach, describe, expect, it, vi } from "vitest";

const dependencies = vi.hoisted(() => ({
  estimateVendorUsage: vi.fn(),
  planFeePrepaid: vi.fn(async () => false),
  betaPlanCoveredMonth: vi.fn(async () => false),
  db: {
    vendorSubscription: { findFirst: vi.fn() },
    usageRecord: { findMany: vi.fn() },
    streamUsageLedgerEntry: { findMany: vi.fn() },
    streamUsageAllocationEntry: { findMany: vi.fn() },
    streamUsageReconciliation: { findFirst: vi.fn() },
    paymentTransaction: { findMany: vi.fn(), count: vi.fn() },
    refundRecord: { aggregate: vi.fn(), count: vi.fn() },
    // count() is called for non-TWD refunds and for unclassified refunds (M-3).
    affiliateCommissionLedgerEntry: { aggregate: vi.fn() },
    settlementAdjustmentLedgerEntry: { aggregate: vi.fn() },
    settlement: { findUnique: vi.fn() },
    // The month's course shares (A22-06), already grouped by recipient, role and payer.
    $queryRaw: vi.fn(),
  },
}));

vi.mock("@/lib/db", () => ({ getDb: () => dependencies.db }));
// A21-01: read from the plan payments and plans; covered on PostgreSQL in invoice-amount-rules.db.test.ts.
vi.mock("@/lib/plan-fee-month", () => ({ planFeePrepaid: dependencies.planFeePrepaid, betaPlanCoveredMonth: dependencies.betaPlanCoveredMonth }));
vi.mock("@/lib/usage-estimation", () => ({
  estimateVendorUsage: dependencies.estimateVendorUsage,
  MONTHLY_USAGE_SNAPSHOT_RECORD_TYPE: "monthly_usage_snapshot",
}));

import {
  calculateSettlement,
  calculateStreamUsageMinutes,
  INVOICE_PAYMENT_TERM_DAYS,
  invoiceDueAt,
  invoiceIssueAt,
  invoiceNumber,
  invoicePaymentDeadline,
  taiwanDayStart,
  monthRange,
} from "@/lib/billing";
import { formatDate } from "@/lib/format";
import { resolveWebhookPaymentAmounts } from "@/lib/payment-gateway-fee";

const subscription = {
  paymentMode: "platform",
  customFeeRateBps: 9_999,
  plan: {
    includedStreamMinutes: 0,
    includedEvents: 0,
    includedAffiliates: 0,
    includedStorageMinutes: 0,
    overflowWatchHourPriceCents: 0,
    overflowEventUnitPriceCents: 0,
    overflowAffiliateUnitPriceCents: 0,
    overflowStorageMinutePriceCents: 0,
    paymentServiceFeeCents: 0,
    affiliateManagementFeeCents: 0,
    monthlyPriceCents: 0,
    transactionFeeRateBps: 1,
  },
};

const transactions = [
  { grossAmountCents: 10_000, gatewayFeeCents: 300, platformFeeCents: 400, currency: "TWD" },
  { grossAmountCents: 5_000, gatewayFeeCents: 150, platformFeeCents: 200, currency: "TWD" },
];

function processedRefund(platformFeeRefundCents: number) {
  return {
    _sum: {
      refundAmountCents: 0,
      gatewayFeeRefundCents: 0,
      platformFeeRefundCents,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  dependencies.db.vendorSubscription.findFirst.mockResolvedValue(subscription);
  dependencies.estimateVendorUsage.mockResolvedValue({
    totalWatchMinutes: 0,
    totalEvents: 0,
    totalAffiliates: 0,
    totalStorageMinutes: 0,
  });
  dependencies.db.usageRecord.findMany.mockResolvedValue([]);
  dependencies.db.streamUsageLedgerEntry.findMany.mockResolvedValue([]);
  dependencies.db.streamUsageAllocationEntry.findMany.mockResolvedValue([]);
  dependencies.db.streamUsageReconciliation.findFirst.mockResolvedValue(null);
  dependencies.db.paymentTransaction.findMany.mockResolvedValue(transactions);
  dependencies.db.paymentTransaction.count.mockResolvedValue(0);
  dependencies.db.refundRecord.aggregate.mockResolvedValue(processedRefund(0));
  dependencies.db.refundRecord.count.mockResolvedValue(0);
  dependencies.db.affiliateCommissionLedgerEntry.aggregate.mockResolvedValue({
    _sum: { amountCents: 0 },
  });
  dependencies.db.settlementAdjustmentLedgerEntry.aggregate.mockResolvedValue({ _sum: { amountCents: null } });
  dependencies.db.$queryRaw.mockResolvedValue([]);
});

describe("monthRange", () => {
  it("builds a UTC month window from a valid key", () => {
    expect(monthRange("2026-07")).toEqual({
      start: new Date("2026-07-01T00:00:00.000Z"),
      end: new Date("2026-08-01T00:00:00.000Z"),
    });
  });

  it("falls back safely when the key does not contain numeric parts", () => {
    const currentYear = new Date().getFullYear();
    const currentMonth = new Date().getMonth();

    expect(monthRange("not-a-month")).toEqual({
      start: new Date(Date.UTC(currentYear, currentMonth, 1)),
      end: new Date(Date.UTC(currentYear, currentMonth + 1, 1)),
    });
  });
});

describe("calculateStreamUsageMinutes", () => {
  it("reconciles legacy usage aggregates with immutable ledger seconds without undercounting", () => {
    expect(calculateStreamUsageMinutes([
      { recordType: "stream_minutes", quantity: 3, totalWatchMinutes: 2 },
      { recordType: "storage_minutes", quantity: 99, totalWatchMinutes: 4 },
    ], 61)).toBe(4);
  });

  it("never turns negative or malformed ledger seconds into negative usage", () => {
    expect(calculateStreamUsageMinutes([], -1)).toBe(0);
  });
});

describe("invoiceNumber", () => {
  it("keeps invoices unique when vendor slugs share the same first twelve characters", () => {
    const first = invoiceNumber("celebrate-deal-alpha", "2026-07", "vendor-alpha");
    const second = invoiceNumber("celebrate-deal-beta", "2026-07", "vendor-beta");

    expect(first).not.toBe(second);
    expect(first).toMatch(/^INV-202607-CELEBRATE-DE-[A-F0-9]{8}$/);
  });

  it("is stable for the same vendor and month", () => {
    expect(invoiceNumber("celebrate-deal", "2026-07", "vendor-1")).toBe(
      invoiceNumber("celebrate-deal", "2026-07", "vendor-1"),
    );
  });
});

describe("invoiceIssueAt", () => {
  it("uses the next month's billing cycle day", () => {
    expect(invoiceIssueAt("2026-07", 5)).toEqual(new Date("2026-08-05T00:00:00.000Z"));
  });

  it("clamps a 31st billing cycle to February's last day", () => {
    expect(invoiceIssueAt("2026-01", 31)).toEqual(new Date("2026-02-28T00:00:00.000Z"));
  });

  it("issues a December invoice in January of the next year", () => {
    expect(invoiceIssueAt("2026-12", 5)).toEqual(new Date("2027-01-05T00:00:00.000Z"));
  });

  it("clamps out-of-range and non-integer cycle days", () => {
    expect(invoiceIssueAt("2026-07", 0)).toEqual(new Date("2026-08-01T00:00:00.000Z"));
    expect(invoiceIssueAt("2026-07", 2.5)).toEqual(new Date("2026-08-05T00:00:00.000Z"));
  });
});

describe("invoiceDueAt", () => {
  it("gives a seven-day payment term after the issue day", () => {
    expect(INVOICE_PAYMENT_TERM_DAYS).toBe(7);
    expect(invoiceDueAt("2026-07", 5)).toEqual(new Date("2026-08-12T15:59:59.999Z"));
  });

  it("is never the issue day itself", () => {
    for (const [monthKey, day] of [["2026-07", 5], ["2026-01", 31], ["2026-11", 30]] as const) {
      const issueAt = invoiceIssueAt(monthKey, day);
      expect(invoiceDueAt(monthKey, day).getTime() - issueAt.getTime()).toBe((INVOICE_PAYMENT_TERM_DAYS * 24 + 16) * 60 * 60 * 1000 - 1);
    }
  });

  it("adds the term after clamping a 31st billing cycle to February's last day", () => {
    expect(invoiceDueAt("2026-01", 31)).toEqual(new Date("2026-03-07T15:59:59.999Z"));
    // 2028 is a leap year: issue on 29 February, due on 7 March.
    expect(invoiceDueAt("2028-01", 31)).toEqual(new Date("2028-03-07T15:59:59.999Z"));
  });

  it("rolls across month and year boundaries", () => {
    expect(invoiceDueAt("2026-10", 28)).toEqual(new Date("2026-12-05T15:59:59.999Z"));
    expect(invoiceDueAt("2026-11", 28)).toEqual(new Date("2027-01-04T15:59:59.999Z"));
  });
});

describe("invoicePaymentDeadline", () => {
  it("is the end of the due day in Taiwan, and shows the same date as the UTC-midnight deadline it replaced", () => {
    // On time, one day late, half a year late, and across a year boundary.
    for (const [monthKey, day, createdAt, dueDay] of [
      ["2026-07", 5, "2026-08-05T17:22:00.000Z", "2026-08-12"],
      ["2026-07", 5, "2026-08-06T17:22:00.000Z", "2026-08-13"],
      ["2026-01", 5, "2026-07-15T03:00:00.000Z", "2026-07-22"],
      ["2026-11", 28, "2026-12-30T17:22:00.000Z", "2027-01-06"],
    ] as const) {
      const deadline = invoicePaymentDeadline(monthKey, day, new Date(createdAt));
      expect(deadline).toEqual(new Date(`${dueDay}T23:59:59.999+08:00`));
      expect(formatDate(deadline)).toBe(formatDate(new Date(`${dueDay}T00:00:00.000Z`)));
      // One millisecond later is the next day in Taiwan.
      expect(formatDate(new Date(deadline.getTime() + 1))).not.toBe(formatDate(deadline));
    }
  });

  it("is exactly the scheduled deadline for an invoice created any time on its issue day", () => {
    for (const createdAt of ["2026-08-05T00:00:00.000Z", "2026-08-05T17:22:00.000Z", "2026-08-05T23:59:59.999Z"]) {
      expect(invoicePaymentDeadline("2026-07", 5, new Date(createdAt))).toEqual(invoiceDueAt("2026-07", 5));
    }
  });

  it("is the scheduled deadline for an invoice created before its issue day", () => {
    expect(invoicePaymentDeadline("2026-07", 5, new Date("2026-07-31T10:00:00.000Z"))).toEqual(new Date("2026-08-12T15:59:59.999Z"));
  });

  it("gives a full term to an invoice created one day late", () => {
    expect(invoicePaymentDeadline("2026-07", 5, new Date("2026-08-06T17:22:00.000Z"))).toEqual(new Date("2026-08-13T15:59:59.999Z"));
  });

  it("gives a full term to an invoice first created after the scheduled deadline has passed", () => {
    // The job was down, or a Stream mismatch held the month for two weeks.
    expect(invoicePaymentDeadline("2026-07", 5, new Date("2026-08-20T17:22:00.000Z"))).toEqual(new Date("2026-08-27T15:59:59.999Z"));
    // An admin generates a month that is half a year old.
    expect(invoicePaymentDeadline("2026-01", 5, new Date("2026-07-15T03:00:00.000Z"))).toEqual(new Date("2026-07-22T15:59:59.999Z"));
  });

  it("does not move when the same invoice is regenerated later, because the anchor is its creation time", () => {
    const createdAt = new Date("2026-08-20T17:22:00.000Z");
    const first = invoicePaymentDeadline("2026-07", 5, createdAt);
    // Regeneration passes the stored createdAt, not the later run time.
    expect(invoicePaymentDeadline("2026-07", 5, createdAt)).toEqual(first);
    expect(first).toEqual(new Date("2026-08-27T15:59:59.999Z"));
  });

  it("rolls a late creation across month and year boundaries, including short months", () => {
    // Billing day 31 in February 2026 clamps to the 28th: created a month late, then on time.
    expect(invoicePaymentDeadline("2026-01", 31, new Date("2026-03-27T17:22:00.000Z"))).toEqual(new Date("2026-04-03T15:59:59.999Z"));
    expect(invoicePaymentDeadline("2026-01", 31, new Date("2026-02-28T17:22:00.000Z"))).toEqual(new Date("2026-03-07T15:59:59.999Z"));
    expect(invoicePaymentDeadline("2026-11", 28, new Date("2026-12-30T17:22:00.000Z"))).toEqual(new Date("2027-01-06T15:59:59.999Z"));
  });
});

describe("taiwanDayStart", () => {
  it("changes at Taiwan midnight, not at UTC midnight", () => {
    const august12 = new Date("2026-08-12T00:00:00.000+08:00");
    expect(taiwanDayStart(august12)).toEqual(august12);
    expect(taiwanDayStart(new Date("2026-08-12T08:00:00.000+08:00"))).toEqual(august12);
    expect(taiwanDayStart(new Date("2026-08-12T23:59:59.999+08:00"))).toEqual(august12);
    expect(taiwanDayStart(new Date("2026-08-13T00:00:00.000+08:00"))).toEqual(new Date("2026-08-13T00:00:00.000+08:00"));
  });

  it("puts a due day behind only once that day is over, for the stored deadlines of both the current and the earlier code", () => {
    const lastMoment = new Date("2026-08-12T23:59:59.999+08:00");
    const nextDay = new Date("2026-08-13T00:00:00.000+08:00");
    for (const dueAt of [invoiceDueAt("2026-07", 5), new Date("2026-08-12T00:00:00.000Z")]) {
      expect(dueAt < taiwanDayStart(lastMoment)).toBe(false);
      expect(dueAt < taiwanDayStart(nextDay)).toBe(true);
    }
  });
});

describe("calculateSettlement transaction service fee", () => {
  it("deducts a partial processed platform-fee refund from recorded transaction fees", async () => {
    dependencies.db.refundRecord.aggregate.mockResolvedValueOnce(processedRefund(125));

    const settlement = await calculateSettlement("vendor-1", "2026-07");

    expect(settlement.transactionServiceFeeCents).toBe(475);
  });

  it("deducts a full processed platform-fee refund from recorded transaction fees", async () => {
    dependencies.db.refundRecord.aggregate.mockResolvedValueOnce(processedRefund(600));

    const settlement = await calculateSettlement("vendor-1", "2026-07");

    expect(settlement.transactionServiceFeeCents).toBe(0);
  });

  it("does not deduct an unprocessed platform-fee refund", async () => {
    const settlement = await calculateSettlement("vendor-1", "2026-07");

    expect(settlement.transactionServiceFeeCents).toBe(600);
    expect(dependencies.db.refundRecord.aggregate).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-1",
        monthKey: "2026-07",
        status: "processed",
        paymentTransaction: {
          OR: [
            { purpose: "buyer_order" },
            { purpose: "unclassified", primaryCommerceOrder: { isNot: null } },
          ],
        },
      },
      _sum: {
        refundAmountCents: true,
        gatewayFeeRefundCents: true,
        platformFeeRefundCents: true,
      },
    });
  });

  it("never makes transaction service fees negative when processed refunds exceed recorded fees", async () => {
    dependencies.db.refundRecord.aggregate.mockResolvedValueOnce(processedRefund(750));

    const settlement = await calculateSettlement("vendor-1", "2026-07");

    expect(settlement.transactionServiceFeeCents).toBe(0);
  });
});

describe("F-038 settlement counts only buyer orders", () => {
  it("selects buyer-order transactions and refunds only, never platform plan or invoice payments", async () => {
    await calculateSettlement("vendor-1", "2026-07");

    const buyerOrderScope = {
      OR: [
        { purpose: "buyer_order" },
        { purpose: "unclassified", primaryCommerceOrder: { isNot: null } },
      ],
    };
    expect(dependencies.db.paymentTransaction.findMany).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-1",
        status: { in: ["paid", "partially_refunded", "refunded"] },
        AND: [
          buyerOrderScope,
          // A20-11: the month's own payments plus the late ones that an earlier locked month handed over.
          { OR: [{ settlementMonthKey: "2026-07" }, { settlementMonthKey: null, occurredAt: { gte: new Date("2026-07-01T00:00:00.000Z"), lt: new Date("2026-08-01T00:00:00.000Z") } }] },
        ],
      },
    });
    expect(dependencies.db.refundRecord.aggregate).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ paymentTransaction: buyerOrderScope }),
    }));
  });

  it("fails closed when a refund of the month belongs to a payment with no known purpose (review M-3)", async () => {
    dependencies.db.refundRecord.count.mockImplementation(async ({ where }: { where: { paymentTransaction?: { purpose?: string } } }) =>
      where.paymentTransaction?.purpose === "unclassified" ? 1 : 0);

    await expect(calculateSettlement("vendor-1", "2026-07")).rejects.toMatchObject({ code: "unclassified_payment_purpose" });
    expect(dependencies.db.refundRecord.count).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-1",
        monthKey: "2026-07",
        status: "processed",
        paymentTransaction: { purpose: "unclassified", primaryCommerceOrder: { is: null } },
      },
    });
  });

  it("does not block a merchant-collected (byo) month that pays out nothing (review m-3)", async () => {
    dependencies.db.vendorSubscription.findFirst.mockResolvedValueOnce({ ...subscription, paymentMode: "byo" });
    dependencies.db.paymentTransaction.count.mockResolvedValueOnce(1);

    await expect(calculateSettlement("vendor-1", "2026-07")).resolves.toMatchObject({ payoutableAmountCents: 0 });
  });

  it("fails closed when a paid transaction of the month has no known purpose", async () => {
    dependencies.db.paymentTransaction.count.mockResolvedValueOnce(1);

    await expect(calculateSettlement("vendor-1", "2026-07")).rejects.toMatchObject({ code: "unclassified_payment_purpose" });
    expect(dependencies.db.paymentTransaction.count).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-1",
        status: { in: ["paid", "partially_refunded", "refunded"] },
        OR: [{ settlementMonthKey: "2026-07" }, { settlementMonthKey: null, occurredAt: { gte: new Date("2026-07-01T00:00:00.000Z"), lt: new Date("2026-08-01T00:00:00.000Z") } }],
        purpose: "unclassified",
        primaryCommerceOrder: { is: null },
      },
    });
  });
});

describe("F-040 contract-rate PayUni fee", () => {
  it("deducts the fee the paid webhook recorded from the merchant payout", async () => {
    const policy = { feeBps: 280, taxBps: 500 };
    const paid = [120_000, 99_900].map((grossAmountCents) => {
      const amounts = resolveWebhookPaymentAmounts({ provider: "payuni", eventType: "paid", grossAmountCents, currency: "TWD", reported: {}, stored: null, policy });
      return { grossAmountCents, gatewayFeeCents: amounts.gatewayFeeCents, platformFeeCents: 0, currency: "TWD" };
    });
    // Whole NT$ per transaction (D-30 pending accountant): NT$35.28 -> 35, NT$29.37 -> 29.
    expect(paid.map((transaction) => transaction.gatewayFeeCents)).toEqual([3_500, 2_900]);
    dependencies.db.paymentTransaction.findMany.mockResolvedValueOnce(paid);

    const settlement = await calculateSettlement("vendor-1", "2026-07");

    expect(settlement.paymentGatewayFeeCents).toBe(6_400);
    expect(settlement.payoutableAmountCents).toBe(219_900 - 6_400);
    expect(settlement.payoutableAmountCents % 100).toBe(0);
  });
});

describe("FIN-01 settlement boundary coverage", () => {
  it("refuses to add non-TWD transactions into a TWD settlement (F-041)", async () => {
    dependencies.db.paymentTransaction.findMany.mockResolvedValueOnce([
      { grossAmountCents: 10_000, gatewayFeeCents: 300, platformFeeCents: 400, currency: "TWD" },
      { grossAmountCents: 5_000, gatewayFeeCents: 150, platformFeeCents: 200, currency: "USD" },
    ]);
    await expect(calculateSettlement("vendor-1", "2026-07")).rejects.toMatchObject({ code: "unsupported_currency" });
  });

  it("refuses a TWD settlement whose processed refunds belong to an earlier non-TWD payment (F-041)", async () => {
    dependencies.db.refundRecord.count.mockResolvedValueOnce(1);
    await expect(calculateSettlement("vendor-1", "2026-08")).rejects.toMatchObject({ code: "unsupported_currency" });
    expect(dependencies.db.refundRecord.count).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", monthKey: "2026-08", status: "processed", paymentTransaction: { currency: { not: "TWD" } } },
    });
  });

  it("fails closed when no plan covered the month and there is nothing to settle", async () => {
    dependencies.db.vendorSubscription.findFirst.mockResolvedValueOnce(null);
    dependencies.db.paymentTransaction.findMany.mockResolvedValueOnce([]);

    await expect(calculateSettlement("vendor-1", "2026-07")).rejects.toThrow(
      "找不到有效訂閱方案，無法產生月結。",
    );
    expect(dependencies.db.settlement.findUnique).toHaveBeenCalledWith({
      where: { vendorId_monthKey: { vendorId: "vendor-1", monthKey: "2026-07" } }, select: { id: true },
    });
  });

  it("selects the newest plan that was activated and covered the month, whatever its status is today (A20-11)", async () => {
    await calculateSettlement("vendor-1", "2026-07");
    expect(dependencies.db.vendorSubscription.findFirst).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-1",
        status: { in: ["active", "ended"] },
        startedAt: { lt: new Date("2026-08-01T00:00:00.000Z") },
        OR: [{ endedAt: null }, { endedAt: { gte: new Date("2026-08-01T00:00:00.000Z") } }],
      },
      include: { plan: true },
      orderBy: [{ startedAt: "desc" }, { createdAt: "desc" }],
    });
  });

  it("settles a month with money but no plan as platform-collected, with the payments' own fees only (A20-11)", async () => {
    dependencies.db.vendorSubscription.findFirst.mockResolvedValueOnce(null);
    dependencies.estimateVendorUsage.mockResolvedValue({ totalWatchMinutes: 9_000, totalEvents: 9_000, totalAffiliates: 90, totalStorageMinutes: 9_000 });

    await expect(calculateSettlement("vendor-1", "2026-07")).resolves.toMatchObject({
      subscription: null,
      monthlyFeeCents: 0, overflowFeeCents: 0, paymentServiceFeeCents: 0, affiliateManagementFeeCents: 0,
      overflowWatchMinutes: 0, overflowEvents: 0,
      paymentGatewayFeeCents: 450, transactionServiceFeeCents: 600, payoutableAmountCents: 13_950,
    });
  });

  it.each([
    ["a refund", () => dependencies.db.refundRecord.aggregate.mockResolvedValueOnce({ _sum: { refundAmountCents: 1_000, gatewayFeeRefundCents: 0, platformFeeRefundCents: 0 } }), -1_000],
    ["a carried balance", () => dependencies.db.settlementAdjustmentLedgerEntry.aggregate.mockResolvedValueOnce({ _sum: { amountCents: BigInt(-700) } }), -700],
    ["a voided course share to give back", () => dependencies.db.$queryRaw.mockResolvedValueOnce([{ recipientRole: "promoter", payer: "platform", amountCents: BigInt(-900) }]), 900],
    ["a draft", () => dependencies.db.settlement.findUnique.mockResolvedValueOnce({ id: "settlement-1" }), 0],
  ])("settles a month without a plan that has only %s (A20-11)", async (_label, arrange, payoutableAmountCents) => {
    dependencies.db.vendorSubscription.findFirst.mockResolvedValueOnce(null);
    dependencies.db.paymentTransaction.findMany.mockResolvedValueOnce([]);
    arrange();
    await expect(calculateSettlement("vendor-1", "2026-07")).resolves.toMatchObject({ subscription: null, payoutableAmountCents });
  });

  it("does not create a payout amount for a non-platform payment mode", async () => {
    dependencies.db.vendorSubscription.findFirst.mockResolvedValueOnce({
      ...subscription,
      paymentMode: "byo",
    });
    dependencies.db.paymentTransaction.findMany.mockResolvedValueOnce([
      ...transactions,
      { grossAmountCents: 50_000, gatewayFeeCents: 500, platformFeeCents: 700, currency: "TWD" },
    ]);
    dependencies.db.affiliateCommissionLedgerEntry.aggregate.mockResolvedValueOnce({
      _sum: { amountCents: 9_999 },
    });

    const settlement = await calculateSettlement("vendor-1", "2026-07");

    expect(settlement.paymentGatewayFeeCents).toBe(0);
    // M-6 (b): nothing was paid out, so this fee is collected by the invoice instead.
    expect(settlement.transactionServiceFeeCents).toBe(1_300);
    expect(settlement.invoicedTransactionServiceFeeCents).toBe(1_300);
    expect(settlement.paymentServiceFeeCents).toBe(0);
    expect(settlement.payoutableAmountCents).toBe(0);
    expect(settlement.finalPayoutAmountCents).toBe(0);
  });

  it("takes only the students' course shares that the platform pays from the payout (A22-06)", async () => {
    const shares = [
      { recipientMembershipId: "teacher", recipientRole: "content_owner", payer: "settlement", amountCents: BigInt(9_000) },
      { recipientMembershipId: "student-1", recipientRole: "promoter", payer: "platform", amountCents: BigInt(1_000) },
      { recipientMembershipId: "student-2", recipientRole: "promoter", payer: "platform", amountCents: BigInt(-300) },
      { recipientMembershipId: "student-1", recipientRole: "promoter", payer: "merchant", amountCents: BigInt(-50) },
    ];
    dependencies.db.$queryRaw.mockResolvedValue(shares);
    await expect(calculateSettlement("vendor-1", "2026-07")).resolves.toMatchObject({
      coursePromoterShareCents: 700, coursePromoterPayer: "platform", grossRevenueCents: 15_000, payoutableAmountCents: 13_950 - 700, finalPayoutAmountCents: 13_250,
    });
    dependencies.db.vendorSubscription.findFirst.mockResolvedValueOnce({ ...subscription, paymentMode: "byo" });
    dependencies.db.$queryRaw.mockResolvedValue(shares.filter((share) => share.amountCents === BigInt(-300)));
    await expect(calculateSettlement("vendor-1", "2026-07")).resolves.toMatchObject({ coursePromoterShareCents: -300, coursePromoterPayer: "merchant", payoutableAmountCents: 300 });
  });

  it("never invoices the transaction fee a platform payout already deducted (A21-01)", async () => {
    dependencies.db.paymentTransaction.findMany.mockResolvedValueOnce(transactions);
    await expect(calculateSettlement("vendor-1", "2026-07")).resolves.toMatchObject({ transactionServiceFeeCents: 600, invoicedTransactionServiceFeeCents: 0 });
  });

  it("drops only the monthly fee of a month paid at the plan checkout, and only the overage of a beta month (A21-01)", async () => {
    const plan = { ...subscription.plan, monthlyPriceCents: 99_900, paymentServiceFeeCents: 300, affiliateManagementFeeCents: 200, overflowEventUnitPriceCents: 1_000 };
    const usage = { totalWatchMinutes: 0, totalEvents: 5, totalAffiliates: 0, totalStorageMinutes: 0 };
    const calculate = () => {
      dependencies.db.vendorSubscription.findFirst.mockResolvedValueOnce({ ...subscription, plan });
      dependencies.estimateVendorUsage.mockResolvedValueOnce(usage);
      return calculateSettlement("vendor-1", "2026-07");
    };
    const fees = { monthlyFeeCents: 99_900, overflowFeeCents: 1_000, paymentServiceFeeCents: 300, affiliateManagementFeeCents: 200 };
    await expect(calculate()).resolves.toMatchObject(fees);
    dependencies.planFeePrepaid.mockResolvedValueOnce(true);
    await expect(calculate()).resolves.toMatchObject({ ...fees, monthlyFeeCents: 0 });
    dependencies.betaPlanCoveredMonth.mockResolvedValueOnce(true);
    await expect(calculate()).resolves.toMatchObject({ ...fees, overflowFeeCents: 0 });
  });

  it("keeps a refund above revenue negative instead of truncating it (F-039)", async () => {
    dependencies.db.paymentTransaction.findMany.mockResolvedValueOnce([
      { grossAmountCents: 1_000, gatewayFeeCents: 300, platformFeeCents: 100, currency: "TWD" },
    ]);
    dependencies.db.refundRecord.aggregate.mockResolvedValueOnce({
      _sum: {
        refundAmountCents: 1_500,
        gatewayFeeRefundCents: 450,
        platformFeeRefundCents: 50,
      },
    });

    const settlement = await calculateSettlement("vendor-1", "2026-07");

    expect(settlement.grossRevenueCents).toBe(-500);
    expect(settlement.paymentGatewayFeeCents).toBe(0);
    expect(settlement.transactionServiceFeeCents).toBe(50);
    // Review M-2: the 150 of gateway fee refunded beyond this month's fee is
    // returned to the merchant, not truncated: -500 - (300 - 450) - 50.
    expect(settlement.payoutableAmountCents).toBe(-400);
    expect(settlement.finalPayoutAmountCents).toBe(0);
  });

  it("deducts a negative balance carried in from an earlier month (F-039, D-32)", async () => {
    dependencies.db.settlementAdjustmentLedgerEntry.aggregate.mockResolvedValueOnce({ _sum: { amountCents: -2_000 } });

    const settlement = await calculateSettlement("vendor-1", "2026-07");

    expect(dependencies.db.settlementAdjustmentLedgerEntry.aggregate).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", targetMonthKey: "2026-07" },
      _sum: { amountCents: true },
    });
    // 15,000 gross - 450 gateway - 600 platform fee - 2,000 carried in.
    expect(settlement).toMatchObject({ carriedInCents: -2_000, payoutableAmountCents: 11_950, finalPayoutAmountCents: 11_950 });
  });

  it("uses the highest observed usage totals and charges only positive overflow", async () => {
    dependencies.db.usageRecord.findMany.mockResolvedValueOnce([
      {
        recordType: "stream_minutes",
        quantity: 6_100,
        totalWatchMinutes: 5_000,
        totalEvents: 12,
        totalAffiliates: 4,
        totalStorageMinutes: 2_000,
      },
      {
        recordType: "storage_minutes",
        quantity: 7_200,
        totalWatchMinutes: 5_500,
        totalEvents: 15,
        totalAffiliates: 8,
        totalStorageMinutes: 6_000,
      },
    ]);
    dependencies.db.paymentTransaction.findMany.mockResolvedValueOnce([]);

    const settlement = await calculateSettlement("vendor-1", "2026-07");

    expect(settlement.totals).toEqual({
      totalWatchMinutes: 6_100,
      totalEvents: 15,
      totalAffiliates: 8,
      totalStorageMinutes: 7_200,
    });
    expect(settlement.overflowWatchMinutes).toBe(6_100);
    expect(settlement.overflowEvents).toBe(15);
    expect(settlement.overflowAffiliates).toBe(8);
    expect(settlement.overflowStorageMinutes).toBe(7_200);
  });

  it("includes the immutable page/member stream ledger without double-counting aggregates", async () => {
    dependencies.db.usageRecord.findMany.mockResolvedValueOnce([]);
    dependencies.db.streamUsageLedgerEntry.findMany.mockResolvedValueOnce([
      { watchSeconds: 60 },
      { watchSeconds: 45 },
    ]);

    const settlement = await calculateSettlement("vendor-1", "2026-07");

    expect(settlement.totals.totalWatchMinutes).toBe(2);
    expect(dependencies.db.streamUsageLedgerEntry.findMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", monthKey: "2026-07" },
      select: { watchSeconds: true },
    });
  });

  it("uses the current server-owned usage estimate when legacy records are absent", async () => {
    dependencies.db.usageRecord.findMany.mockResolvedValueOnce([]);
    dependencies.estimateVendorUsage.mockResolvedValueOnce({
      totalWatchMinutes: 12,
      totalEvents: 15,
      totalAffiliates: 4,
      totalStorageMinutes: 28,
    });

    const settlement = await calculateSettlement("vendor-1", "2026-07");

    expect(settlement.totals).toEqual({
      totalWatchMinutes: 12,
      totalEvents: 15,
      totalAffiliates: 4,
      totalStorageMinutes: 28,
    });
    expect(dependencies.estimateVendorUsage).toHaveBeenCalledWith("vendor-1", "2026-07");
  });

  it("returns internal stream allocation totals without changing provider aggregate usage", async () => {
    dependencies.db.usageRecord.findMany.mockResolvedValueOnce([]);
    dependencies.db.streamUsageLedgerEntry.findMany.mockResolvedValueOnce([{ watchSeconds: 60 }]);
    dependencies.db.streamUsageAllocationEntry.findMany.mockResolvedValueOnce([
      { recipientKey: "MEMBERSHIP:team-1:owner-1", recipientType: "MEMBERSHIP", recipientMembershipId: "owner-1", allocatedWatchSeconds: 18 },
      { recipientKey: "MEMBERSHIP:team-1:promoter-1", recipientType: "MEMBERSHIP", recipientMembershipId: "promoter-1", allocatedWatchSeconds: 42 },
    ]);

    const settlement = await calculateSettlement("vendor-1", "2026-07");

    expect(settlement.totals.totalWatchMinutes).toBe(1);
    expect(settlement.internalStreamUsageAllocations).toEqual([
      { recipientKey: "MEMBERSHIP:team-1:owner-1", recipientType: "MEMBERSHIP", recipientMembershipId: "owner-1", allocatedWatchSeconds: 18 },
      { recipientKey: "MEMBERSHIP:team-1:promoter-1", recipientType: "MEMBERSHIP", recipientMembershipId: "promoter-1", allocatedWatchSeconds: 42 },
    ]);
    expect(dependencies.db.streamUsageAllocationEntry.findMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", monthKey: "2026-07" },
      select: {
        recipientKey: true,
        recipientType: true,
        recipientMembershipId: true,
        allocatedWatchSeconds: true,
      },
    });
  });

  it("keeps provider settlement usable while explicitly exposing a pending allocation migration", async () => {
    dependencies.db.usageRecord.findMany.mockResolvedValueOnce([]);
    dependencies.db.streamUsageLedgerEntry.findMany.mockResolvedValueOnce([{ watchSeconds: 60 }]);
    dependencies.db.streamUsageAllocationEntry.findMany.mockRejectedValueOnce({ code: "P2021" });

    const settlement = await calculateSettlement("vendor-1", "2026-07");

    expect(settlement.totals.totalWatchMinutes).toBe(1);
    expect(settlement.internalStreamUsageAllocations).toEqual([]);
    expect(settlement.internalStreamUsageAllocationStatus).toBe("MIGRATION_REQUIRED");
  });

  it("uses an explicitly accepted provider snapshot as the authoritative Stream billing total", async () => {
    dependencies.db.usageRecord.findMany.mockResolvedValueOnce([{
      recordType: "stream_minutes",
      quantity: 180,
      totalWatchMinutes: 180,
      totalEvents: 2,
      totalAffiliates: 1,
      totalStorageMinutes: 90,
    }]);
    dependencies.db.streamUsageReconciliation.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
      id: "provider-resolution",
      status: "RESOLVED",
      resolution: "ACCEPT_PROVIDER",
      providerWatchMinutes: 120,
      providerStorageMinutes: 75,
      });

    const settlement = await calculateSettlement("vendor-1", "2026-07");

    expect(settlement.totals.totalWatchMinutes).toBe(120);
    expect(settlement.totals.totalStorageMinutes).toBe(75);
    expect(settlement.totals.totalEvents).toBe(2);
    expect(settlement.streamUsageReconciliationStatus).toBe("ACCEPT_PROVIDER");
    expect(settlement.streamUsageReconciliationId).toBe("provider-resolution");
  });

  it("keeps internal usage authoritative after an explicit ACCEPT_INTERNAL resolution", async () => {
    dependencies.db.streamUsageLedgerEntry.findMany.mockResolvedValueOnce([{ watchSeconds: 7_200 }]);
    dependencies.db.streamUsageReconciliation.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
      id: "internal-resolution",
      status: "RESOLVED",
      resolution: "ACCEPT_INTERNAL",
      providerWatchMinutes: 80,
      providerStorageMinutes: null,
      });

    const settlement = await calculateSettlement("vendor-1", "2026-07");

    expect(settlement.totals.totalWatchMinutes).toBe(120);
    expect(settlement.streamUsageReconciliationStatus).toBe("ACCEPT_INTERNAL");
  });

  it.each([
    { status: "MISMATCH", resolution: null },
    { status: "RESOLVED", resolution: "ESCALATED" },
  ])("fails closed when a known provider discrepancy still requires review", async (reconciliation) => {
    dependencies.db.streamUsageReconciliation.findFirst.mockResolvedValueOnce({
      ...reconciliation,
      providerWatchMinutes: 80,
      providerStorageMinutes: null,
    });

    await expect(calculateSettlement("vendor-1", "2026-07")).rejects.toMatchObject({
      name: "StreamUsageReconciliationRequiredError",
      code: "stream_reconciliation_required",
    });
  });

  it("keeps the pre-migration billing path explicit during a rolling deployment", async () => {
    dependencies.db.streamUsageReconciliation.findFirst.mockRejectedValueOnce({ code: "P2021" });

    const settlement = await calculateSettlement("vendor-1", "2026-07");

    expect(settlement.streamUsageReconciliationStatus).toBe("MIGRATION_REQUIRED");
  });

  it("does not let a newer matched digest hide an older unresolved mismatch", async () => {
    dependencies.db.streamUsageReconciliation.findFirst.mockResolvedValueOnce({ id: "older-mismatch" });

    await expect(calculateSettlement("vendor-1", "2026-07")).rejects.toMatchObject({
      code: "stream_reconciliation_required",
    });
    expect(dependencies.db.streamUsageReconciliation.findFirst).toHaveBeenCalledWith({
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
  });
});
