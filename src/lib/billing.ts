import type { BillingPlan, PaymentTransaction, Prisma, UsageRecord, VendorSubscription } from "@prisma/client";
import { createHash } from "node:crypto";
import { isSupportedCheckoutCurrency, SUPPORTED_CHECKOUT_CURRENCY, UnsupportedCurrencyError } from "@/lib/checkout-currency";
import { readCourseSharesOfMonth, withheldPromoterShareCents } from "@/lib/course-share-month";
import { getDb } from "@/lib/db";
import { ledgerCentsToNumber } from "@/lib/ledger-cents";
import { betaPlanCoveredMonth, planFeePrepaid } from "@/lib/plan-fee-month";
import { SETTLED_PAYMENT_STATUSES, settlementMonthPaymentWhere } from "@/lib/settlement-month-scope";
import { courseSharePayerOf, MissingSubscriptionError, platformCollects, settlementMonthPlan } from "@/lib/settlement-plan";
import { blockingStreamUsageReconciliation } from "@/lib/stream-usage-reconciliation";
import { estimateVendorUsage, MONTHLY_USAGE_SNAPSHOT_RECORD_TYPE } from "@/lib/usage-estimation";

type SubscriptionWithPlan = VendorSubscription & { plan: BillingPlan };

export class StreamUsageReconciliationRequiredError extends Error {
  readonly code = "stream_reconciliation_required" as const;

  constructor() {
    super("stream_reconciliation_required");
    this.name = "StreamUsageReconciliationRequiredError";
  }
}

/**
 * F-038: a monthly settlement counts only buyer orders as merchant revenue.
 * Platform plan and invoice payments are money the merchant paid the
 * platform. A legacy unclassified row counts only when a CommerceOrder names
 * it as its primary payment (the buyer checkout writes both together).
 */
export const SETTLEMENT_REVENUE_TRANSACTION_WHERE = {
  OR: [
    { purpose: "buyer_order" },
    { purpose: "unclassified", primaryCommerceOrder: { isNot: null } },
  ],
} satisfies Prisma.PaymentTransactionWhereInput;

export class UnclassifiedPaymentPurposeError extends Error {
  readonly code = "unclassified_payment_purpose" as const;

  constructor() {
    super("unclassified_payment_purpose");
    this.name = "UnclassifiedPaymentPurposeError";
  }
}

export function monthRange(monthKey: string) {
  const [yearValue, monthValue] = monthKey.split("-").map((part) => Number.parseInt(part, 10));
  const year = yearValue !== undefined && Number.isFinite(yearValue)
    ? yearValue
    : new Date().getFullYear();
  const month = monthValue !== undefined && Number.isFinite(monthValue)
    ? monthValue
    : new Date().getMonth() + 1;
  const start = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0));
  const end = new Date(Date.UTC(year, month, 1, 0, 0, 0));

  return { start, end };
}

/**
 * Days a merchant has to pay a monthly invoice after it is issued. An issued
 * invoice becomes `overdue` only once this payment term has passed.
 */
export const INVOICE_PAYMENT_TERM_DAYS = 7;

/**
 * The day a monthly invoice is issued: the subscription's billing cycle day in
 * the month after the settled month. Clamp an out-of-range cycle day to the
 * last day of that month so February and short months never roll into a
 * second month. The billing-cycle job generates the invoice on this day.
 */
export function invoiceIssueAt(monthKey: string, billingCycleDay: number) {
  const { end } = monthRange(monthKey);
  const year = end.getUTCFullYear();
  const month = end.getUTCMonth();
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const normalizedDay = Number.isInteger(billingCycleDay)
    ? Math.min(lastDay, Math.max(1, billingCycleDay))
    : 5;
  return new Date(Date.UTC(year, month, normalizedDay));
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Taiwan is UTC+8 all year (no daylight saving time). */
const TAIWAN_OFFSET_MS = 8 * 60 * 60 * 1000;

/**
 * 00:00 Taiwan time of the Taiwan calendar day that contains `at`. An invoice
 * is overdue once its deadline is before today's Taiwan midnight: the merchant
 * has the whole due day (as shown on the invoice page) to pay. Comparing days
 * instead of `dueAt < now` gives the same answer for the end-of-day deadlines
 * stored now and also gives invoices stored before 2026-12-24 (deadline at
 * 00:00 UTC = 08:00 Taiwan time) their whole due day, without rewriting them.
 */
export function taiwanDayStart(at: Date) {
  return new Date(Math.floor((at.getTime() + TAIWAN_OFFSET_MS) / DAY_MS) * DAY_MS - TAIWAN_OFFSET_MS);
}

/**
 * The due day is the UTC calendar day of `value` plus the payment term (the
 * same day the invoice pages have always shown); the deadline is the last
 * millisecond of that day in Taiwan, 23:59:59.999 (15:59:59.999 UTC).
 */
function utcDayPlusPaymentTerm(value: Date) {
  return new Date(Date.UTC(
    value.getUTCFullYear(),
    value.getUTCMonth(),
    value.getUTCDate() + INVOICE_PAYMENT_TERM_DAYS + 1,
  ) - TAIWAN_OFFSET_MS - 1);
}

/**
 * The scheduled payment deadline of a month: the end (Taiwan time) of the
 * issue day plus the payment term. An invoice issued on time gets exactly this
 * deadline.
 */
export function invoiceDueAt(monthKey: string, billingCycleDay: number) {
  return utcDayPlusPaymentTerm(invoiceIssueAt(monthKey, billingCycleDay));
}

/**
 * The payment deadline stored as `Invoice.dueAt`: the scheduled deadline, but
 * never earlier than the payment term counted from the UTC day the invoice was
 * first created, always at the end of that day in Taiwan. An invoice issued
 * late (the job was down, a Stream usage mismatch held the month, or an admin
 * generated an old month by hand) still
 * gets the full term, so no invoice is overdue the moment it is created. The
 * anchor is `Invoice.createdAt`, which never changes after the first insert,
 * so regenerating an invoice never moves its deadline.
 */
export function invoicePaymentDeadline(monthKey: string, billingCycleDay: number, firstCreatedAt: Date) {
  const scheduled = invoiceDueAt(monthKey, billingCycleDay);
  const fromCreation = utcDayPlusPaymentTerm(firstCreatedAt);
  return fromCreation > scheduled ? fromCreation : scheduled;
}

function ceilCharge(units: number, blockSize: number, unitPriceCents: number) {
  if (units <= 0 || unitPriceCents <= 0) return 0;
  return Math.ceil(units / blockSize) * unitPriceCents;
}

type UsageAggregateRecord = Pick<UsageRecord, "recordType" | "quantity" | "totalWatchMinutes" | "totalEvents" | "totalAffiliates" | "totalStorageMinutes">;

export function calculateStreamUsageMinutes(
  records: Pick<UsageAggregateRecord, "recordType" | "quantity" | "totalWatchMinutes">[],
  streamUsageSeconds = 0,
) {
  const streamQuantity = records
    .filter((record) => record.recordType === "stream_minutes")
    .reduce((sum, record) => sum + record.quantity, 0);
  const ledgerStreamMinutes = Math.ceil(Math.max(0, streamUsageSeconds) / 60);
  return Math.max(0, streamQuantity, ledgerStreamMinutes, ...records.map((record) => record.totalWatchMinutes));
}

function usageTotals(records: UsageAggregateRecord[], streamUsageSeconds = 0) {
  const storageQuantity = records
    .filter((record) => record.recordType === "storage_minutes")
    .reduce((sum, record) => sum + record.quantity, 0);

  return {
    totalWatchMinutes: calculateStreamUsageMinutes(records, streamUsageSeconds),
    totalEvents: Math.max(0, ...records.map((record) => record.totalEvents)),
    totalAffiliates: Math.max(0, ...records.map((record) => record.totalAffiliates)),
    totalStorageMinutes: Math.max(storageQuantity, ...records.map((record) => record.totalStorageMinutes)),
  };
}

type InternalStreamUsageAllocationRow = {
  recipientKey: string;
  recipientType: string;
  recipientMembershipId: string | null;
  allocatedWatchSeconds: number;
};

function isMissingAllocationTable(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2021";
}

async function readInternalStreamUsageAllocations(db: ReturnType<typeof getDb>, vendorId: string, monthKey: string) {
  try {
    return {
      status: "AVAILABLE" as const,
      rows: await db.streamUsageAllocationEntry.findMany({
        where: { vendorId, monthKey },
        select: {
          recipientKey: true,
          recipientType: true,
          recipientMembershipId: true,
          allocatedWatchSeconds: true,
        },
      }),
    };
  } catch (error) {
    // A rolling deployment may run the new binary before the forward-only
    // migration reaches its database. Keep provider billing available, but
    // expose the missing internal read model instead of claiming allocation.
    if (isMissingAllocationTable(error)) return { status: "MIGRATION_REQUIRED" as const, rows: [] as InternalStreamUsageAllocationRow[] };
    throw error;
  }
}

type StreamUsageBillingDecision = {
  status: "NO_EVIDENCE" | "MIGRATION_REQUIRED" | "MATCHED" | "ACCEPT_INTERNAL" | "ACCEPT_PROVIDER";
  reconciliationId: string | null;
  providerWatchMinutes: number | null;
  providerStorageMinutes: number | null;
};

async function readStreamUsageBillingDecision(
  db: ReturnType<typeof getDb>,
  vendorId: string,
  monthKey: string,
): Promise<StreamUsageBillingDecision> {
  let reconciliation;
  try {
    if (await blockingStreamUsageReconciliation(db, { vendorId, monthKey })) throw new StreamUsageReconciliationRequiredError();
    reconciliation = await db.streamUsageReconciliation.findFirst({
      where: { vendorId, monthKey },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        status: true,
        resolution: true,
        providerWatchMinutes: true,
        providerStorageMinutes: true,
      },
    });
  } catch (error) {
    if (error instanceof StreamUsageReconciliationRequiredError) throw error;
    if (isMissingAllocationTable(error)) {
      return { status: "MIGRATION_REQUIRED", reconciliationId: null, providerWatchMinutes: null, providerStorageMinutes: null };
    }
    throw error;
  }

  if (!reconciliation) {
    return { status: "NO_EVIDENCE", reconciliationId: null, providerWatchMinutes: null, providerStorageMinutes: null };
  }
  if (reconciliation.status === "MISMATCH" || reconciliation.resolution === "ESCALATED") {
    throw new StreamUsageReconciliationRequiredError();
  }
  if (reconciliation.status === "MATCHED") {
    return { status: "MATCHED", reconciliationId: reconciliation.id, providerWatchMinutes: null, providerStorageMinutes: null };
  }
  if (reconciliation.status === "RESOLVED" && reconciliation.resolution === "ACCEPT_PROVIDER") {
    return {
      status: "ACCEPT_PROVIDER",
      reconciliationId: reconciliation.id,
      providerWatchMinutes: reconciliation.providerWatchMinutes,
      providerStorageMinutes: reconciliation.providerStorageMinutes,
    };
  }
  if (reconciliation.status === "RESOLVED" && reconciliation.resolution === "ACCEPT_INTERNAL") {
    return { status: "ACCEPT_INTERNAL", reconciliationId: reconciliation.id, providerWatchMinutes: null, providerStorageMinutes: null };
  }

  throw new StreamUsageReconciliationRequiredError();
}

/**
 * A20-11: a month that no plan covered is still settled while there is money
 * or a draft, with the payments' own fees only. Every fee of the plan is 0,
 * and no usage is over a limit.
 */
const NO_PLAN = {
  monthlyPriceCents: 0, paymentServiceFeeCents: 0, affiliateManagementFeeCents: 0,
  includedStreamMinutes: Infinity, includedEvents: Infinity, includedAffiliates: Infinity, includedStorageMinutes: Infinity,
  overflowWatchHourPriceCents: 0, overflowEventUnitPriceCents: 0, overflowAffiliateUnitPriceCents: 0, overflowStorageMinutePriceCents: 0,
};

/** `money`: the payment count, the refunds booked into the month, the balance carried into it and the students' course shares. */
async function assertSomethingToSettle(db: ReturnType<typeof getDb>, vendorId: string, monthKey: string, money: Array<number | bigint | null>) {
  if (money.some(Boolean)) return;
  const draft = await db.settlement.findUnique({ where: { vendorId_monthKey: { vendorId, monthKey } }, select: { id: true } });
  if (!draft) throw new MissingSubscriptionError();
}

/** A21-01: a month paid at the plan checkout has no monthly fee, and a month of the free beta plan no overage. */
async function planFeeExceptions(db: ReturnType<typeof getDb>, vendorId: string, monthKey: string, subscription: SubscriptionWithPlan | null) {
  const [monthlyFeePrepaid, overageFree] = await Promise.all([
    planFeePrepaid(db, vendorId, subscription, monthKey),
    betaPlanCoveredMonth(db, vendorId, monthRange(monthKey)),
  ]);
  return { monthlyFeePrepaid, overageFree };
}

export async function calculateSettlement(vendorId: string, monthKey: string) {
  const db = getDb();
  const { start, end } = monthRange(monthKey);
  const [subscription, usageRecords, measuredUsage, streamUsageLedgerEntries, streamUsageAllocationResult, streamUsageBillingDecision, transactions, refundTotal, commissionTotal, nonTwdRefundCount, unclassifiedTransactionCount, unclassifiedRefundCount, carriedIn, courseShares] = await Promise.all([
    settlementMonthPlan(db, vendorId, { start, end }) as Promise<SubscriptionWithPlan | null>,
    db.usageRecord.findMany({ where: { vendorId, monthKey } }),
    estimateVendorUsage(vendorId, monthKey),
    db.streamUsageLedgerEntry.findMany({
      where: { vendorId, monthKey },
      select: { watchSeconds: true },
    }),
    readInternalStreamUsageAllocations(db, vendorId, monthKey),
    readStreamUsageBillingDecision(db, vendorId, monthKey),
    db.paymentTransaction.findMany({
      where: {
        vendorId,
        status: { in: SETTLED_PAYMENT_STATUSES },
        AND: [SETTLEMENT_REVENUE_TRANSACTION_WHERE, settlementMonthPaymentWhere(monthKey, { start, end })],
      },
    }),
    db.refundRecord.aggregate({
      where: {
        vendorId,
        monthKey,
        status: "processed",
        // A refund of a platform plan or invoice payment is the platform
        // returning its own revenue; it never reduces the merchant payout.
        paymentTransaction: SETTLEMENT_REVENUE_TRANSACTION_WHERE,
      },
      _sum: {
        refundAmountCents: true,
        gatewayFeeRefundCents: true,
        platformFeeRefundCents: true,
      },
    }),
    // F-039 (review M-1): a refund reversal is settled in its refund's month;
    // every other entry in its commission's month. A commission voided by a
    // full refund still counts, because its reversal now counts as well.
    // F-044 / D-31 A: this total is reported only. Merchants pay their
    // affiliates themselves and record the outcome; the platform never
    // withholds it from the merchant payout (see
    // docs/operations/affiliate-commission-settlement-runbook.md).
    db.affiliateCommissionLedgerEntry.aggregate({
      where: {
        vendorId,
        OR: [
          { settlementMonthKey: monthKey },
          { settlementMonthKey: null, commission: { monthKey, status: { in: ["pending", "approved", "locked", "void"] } } },
        ],
      },
      _sum: { amountCents: true },
    }),
    // A refund booked this month can belong to an earlier non-TWD payment
    // whose own month was already refused; never subtract its cents here.
    db.refundRecord.count({
      where: { vendorId, monthKey, status: "processed", paymentTransaction: { currency: { not: SUPPORTED_CHECKOUT_CURRENCY } } },
    }),
    // F-038: never guess whether an unclassified payment is merchant revenue.
    db.paymentTransaction.count({
      where: {
        vendorId,
        status: { in: SETTLED_PAYMENT_STATUSES },
        ...settlementMonthPaymentWhere(monthKey, { start, end }),
        purpose: "unclassified",
        primaryCommerceOrder: { is: null },
      },
    }),
    // Review M-3: a refund booked this month can belong to an older payment
    // whose purpose is unknown; refuse instead of silently excluding it.
    db.refundRecord.count({
      where: {
        vendorId,
        monthKey,
        status: "processed",
        paymentTransaction: { purpose: "unclassified", primaryCommerceOrder: { is: null } },
      },
    }),
    // F-039 (D-32): negative balances carried in from earlier months.
    db.settlementAdjustmentLedgerEntry.aggregate({
      where: { vendorId, targetMonthKey: monthKey },
      _sum: { amountCents: true },
    }),
    readCourseSharesOfMonth(db, { vendorId, monthKey }),
  ]);

  const platformCollected = platformCollects(subscription);
  // Review m-3: only a platform-collected month pays out merchant revenue; a
  // merchant-collected (byo) month pays 0 either way and is not blocked.
  if (platformCollected && (unclassifiedTransactionCount > 0 || unclassifiedRefundCount > 0)) {
    throw new UnclassifiedPaymentPurposeError();
  }
  // Settlement sums cents across transactions; mixing currencies would pay out
  // a meaningless total. Refuse instead of adding non-TWD cents to TWD.
  if (nonTwdRefundCount > 0
    || transactions.some((transaction: PaymentTransaction) => !isSupportedCheckoutCurrency(transaction.currency))) {
    throw new UnsupportedCurrencyError("Monthly settlement");
  }

  // A22-06: the students' course shares that the platform pays. A month the
  // merchant collected itself takes nothing, but still gives back what an
  // earlier platform-collected month took for a share that was refunded or voided.
  const coursePromoterShareCents = withheldPromoterShareCents(courseShares);

  if (!subscription) {
    await assertSomethingToSettle(db, vendorId, monthKey, [transactions.length, refundTotal._sum.refundAmountCents, carriedIn._sum.amountCents, coursePromoterShareCents]);
  }
  const plan = subscription?.plan ?? NO_PLAN;
  const { monthlyFeePrepaid, overageFree } = await planFeeExceptions(db, vendorId, monthKey, subscription);
  const internalStreamUsageAllocations = [...streamUsageAllocationResult.rows.reduce((totals, allocation) => {
    const existing = totals.get(allocation.recipientKey);
    if (existing) {
      existing.allocatedWatchSeconds += allocation.allocatedWatchSeconds;
    } else {
      totals.set(allocation.recipientKey, {
        recipientKey: allocation.recipientKey,
        recipientType: allocation.recipientType,
        recipientMembershipId: allocation.recipientMembershipId,
        allocatedWatchSeconds: allocation.allocatedWatchSeconds,
      });
    }
    return totals;
  }, new Map<string, {
    recipientKey: string;
    recipientType: string;
    recipientMembershipId: string | null;
    allocatedWatchSeconds: number;
  }>()).values()].sort((left, right) => left.recipientKey.localeCompare(right.recipientKey));
  const internalTotals = usageTotals(
    [
      ...usageRecords,
      {
        recordType: MONTHLY_USAGE_SNAPSHOT_RECORD_TYPE,
        quantity: measuredUsage.totalWatchMinutes,
        totalWatchMinutes: measuredUsage.totalWatchMinutes,
        totalEvents: measuredUsage.totalEvents,
        totalAffiliates: measuredUsage.totalAffiliates,
        totalStorageMinutes: measuredUsage.totalStorageMinutes,
      },
    ],
    streamUsageLedgerEntries.reduce((sum, entry) => sum + entry.watchSeconds, 0),
  );
  const totals = streamUsageBillingDecision.status === "ACCEPT_PROVIDER"
    ? {
        ...internalTotals,
        totalWatchMinutes: streamUsageBillingDecision.providerWatchMinutes ?? internalTotals.totalWatchMinutes,
        totalStorageMinutes: streamUsageBillingDecision.providerStorageMinutes ?? internalTotals.totalStorageMinutes,
      }
    : internalTotals;
  const overflowWatchMinutes = Math.max(0, totals.totalWatchMinutes - plan.includedStreamMinutes);
  const overflowEvents = Math.max(0, totals.totalEvents - plan.includedEvents);
  const overflowAffiliates = Math.max(0, totals.totalAffiliates - plan.includedAffiliates);
  const overflowStorageMinutes = Math.max(0, totals.totalStorageMinutes - plan.includedStorageMinutes);

  const overflowFeeCents = overageFree ? 0 :
    ceilCharge(overflowWatchMinutes / 60, 100, plan.overflowWatchHourPriceCents) +
    ceilCharge(overflowEvents, 10, plan.overflowEventUnitPriceCents) +
    ceilCharge(overflowAffiliates, 10, plan.overflowAffiliateUnitPriceCents) +
    ceilCharge(overflowStorageMinutes, 100, plan.overflowStorageMinutePriceCents * 100);

  const refundAmountCents = refundTotal._sum.refundAmountCents ?? 0;
  const gatewayFeeRefundCents = refundTotal._sum.gatewayFeeRefundCents ?? 0;
  const platformFeeRefundCents = refundTotal._sum.platformFeeRefundCents ?? 0;
  const grossRevenueBeforeRefundCents = transactions.reduce((sum: number, transaction: PaymentTransaction) => sum + transaction.grossAmountCents, 0);
  // F-039: a refund above this month's revenue is not truncated; the
  // negative payable carries into the next open month (billing-cycle.ts).
  const grossRevenueCents = grossRevenueBeforeRefundCents - refundAmountCents;
  // F-068: the carry ledger is BigInt; settlement arithmetic stays in exact numbers.
  const carriedInCents = ledgerCentsToNumber(carriedIn._sum.amountCents ?? 0);
  const recordedGatewayFeeCents = transactions.reduce((sum: number, transaction: PaymentTransaction) => sum + transaction.gatewayFeeCents, 0);
  const recordedPlatformFeeCents = transactions.reduce(
    (sum: number, transaction: PaymentTransaction) => sum + transaction.platformFeeCents,
    0,
  );
  // Review M-2 (D-32): a fee refund often lands in a month without the
  // matching fee. The payout uses the untruncated net fee; only the stored
  // fee fields and the invoice keep a non-negative amount.
  const netGatewayFeeCents = recordedGatewayFeeCents - gatewayFeeRefundCents;
  const netPlatformFeeCents = recordedPlatformFeeCents - platformFeeRefundCents;
  const paymentGatewayFeeCents = platformCollected ? Math.max(0, netGatewayFeeCents) : 0;
  const transactionServiceFeeCents = Math.max(0, netPlatformFeeCents);
  // A21-01 (M-6 b): the payout of a platform-collected month already deducted
  // this fee, so only a merchant that collects by itself (byo) is invoiced for it.
  const invoicedTransactionServiceFeeCents = platformCollected ? 0 : transactionServiceFeeCents;
  const paymentServiceFeeCents = platformCollected ? plan.paymentServiceFeeCents : 0;
  const affiliateManagementFeeCents = plan.affiliateManagementFeeCents;
  const monthlyFeeCents = monthlyFeePrepaid ? 0 : plan.monthlyPriceCents;
  // F-044 / D-31 A: affiliate commissions are merchant-paid, so they are not
  // deducted here; the platform has no path that pays an affiliate.
  const affiliateCommissionCents = commissionTotal._sum.amountCents ?? 0;
  const payoutableAmountCents = (platformCollected
    ? grossRevenueCents - netGatewayFeeCents - netPlatformFeeCents
    : 0) - coursePromoterShareCents + carriedInCents;

  return {
    subscription,
    totals,
    internalStreamUsageAllocations,
    internalStreamUsageAllocationStatus: streamUsageAllocationResult.status,
    streamUsageReconciliationStatus: streamUsageBillingDecision.status,
    streamUsageReconciliationId: streamUsageBillingDecision.reconciliationId,
    overflowWatchMinutes,
    overflowEvents,
    overflowAffiliates,
    overflowStorageMinutes,
    monthlyFeeCents,
    overflowFeeCents,
    paymentServiceFeeCents,
    transactionServiceFeeCents,
    invoicedTransactionServiceFeeCents,
    affiliateManagementFeeCents,
    paymentGatewayFeeCents,
    grossRevenueCents,
    grossRevenueBeforeRefundCents,
    refundAmountCents,
    gatewayFeeRefundCents,
    platformFeeRefundCents,
    carriedInCents,
    /** Merchant-paid affiliate commission for the month; informational, never deducted (D-31 A). */
    affiliateCommissionCents,
    /** Taken from the payout for students' course shares (A22-06); negative gives back. */
    coursePromoterShareCents,
    coursePromoterPayer: courseSharePayerOf(subscription),
    payoutableAmountCents,
    // Before any manual adjustment; a negative payable carries forward.
    finalPayoutAmountCents: Math.max(0, payoutableAmountCents),
  };
}

export function invoiceNumber(vendorSlug: string, monthKey: string, vendorId: string) {
  const vendorKey = createHash("sha256").update(vendorId).digest("hex").slice(0, 8).toUpperCase();
  return `INV-${monthKey.replace("-", "")}-${vendorSlug.toUpperCase().slice(0, 12)}-${vendorKey}`;
}

export function payoutBatchNumber(date = new Date()) {
  const stamp = date.toISOString().slice(0, 10).replaceAll("-", "");
  const suffix = date.getTime().toString().slice(-5);
  return `PB-${stamp}-${suffix}`;
}
