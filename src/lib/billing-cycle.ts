import { Prisma, type Invoice, type Settlement } from "@prisma/client";
import { writeAuditLogInTransaction } from "@/lib/audit";
import {
  calculateSettlement,
  invoiceNumber,
  invoicePaymentDeadline,
  StreamUsageReconciliationRequiredError,
  UnclassifiedPaymentPurposeError,
} from "@/lib/billing";
import { UnsupportedCurrencyError } from "@/lib/checkout-currency";
import { getDb } from "@/lib/db";
import { ledgerCentsToNumber } from "@/lib/ledger-cents";
import {
  assertSettlementInputsUnchanged,
  SettlementCarryForwardError,
  SettlementInputsChangedError,
  settleNetPayable,
} from "@/lib/settlement-period";
import { DEFAULT_BILLING_CYCLE_DAY, MissingSubscriptionError } from "@/lib/settlement-plan";
import { upsertUsageSnapshot } from "@/lib/usage-estimation";

const TERMINAL_INVOICE_STATUSES = new Set(["paid", "partially_refunded", "refunded"]);

const INVOICE_AMOUNT_FIELDS = [
  "monthlyFeeCents",
  "overflowFeeCents",
  "paymentServiceFeeCents",
  "transactionServiceFeeCents",
  "affiliateManagementFeeCents",
  "subtotalCents",
  "taxCents",
  "totalCents",
] as const;

export type BillingCycleErrorCode =
  | "invalid_month"
  | "missing_vendor"
  | "missing_subscription"
  | "locked"
  | "negative_payout"
  | "conflict"
  | "stream_reconciliation_required"
  | "unsupported_currency"
  | "unclassified_payment_purpose"
  | "carry_forward_target_locked";

/**
 * Domain errors are intentionally finite so server actions and jobs can map
 * them to safe user-facing outcomes without exposing database details.
 */
export class BillingCycleError extends Error {
  readonly code: BillingCycleErrorCode;

  constructor(code: BillingCycleErrorCode) {
    super(code);
    this.name = "BillingCycleError";
    this.code = code;
  }
}

export function isBillingCycleError(error: unknown): error is BillingCycleError {
  return error instanceof BillingCycleError;
}

export function isTerminalInvoiceStatus(status: string) {
  return TERMINAL_INVOICE_STATUSES.has(status);
}

type SettlementCalculation = Awaited<ReturnType<typeof calculateSettlement>>;
type InvoiceAmountSnapshot = ReturnType<typeof invoiceAmountSnapshot>;

function invoiceAmountSnapshot(calculation: SettlementCalculation) {
  const subtotalCents = calculation.monthlyFeeCents
    + calculation.overflowFeeCents
    + calculation.paymentServiceFeeCents
    + calculation.transactionServiceFeeCents
    + calculation.affiliateManagementFeeCents;

  return {
    monthlyFeeCents: calculation.monthlyFeeCents,
    overflowFeeCents: calculation.overflowFeeCents,
    paymentServiceFeeCents: calculation.paymentServiceFeeCents,
    transactionServiceFeeCents: calculation.transactionServiceFeeCents,
    affiliateManagementFeeCents: calculation.affiliateManagementFeeCents,
    subtotalCents,
    taxCents: 0,
    totalCents: subtotalCents,
  };
}

export function invoiceAmountsMatch(
  invoice: Pick<Invoice, typeof INVOICE_AMOUNT_FIELDS[number]>,
  expected: Pick<InvoiceAmountSnapshot, typeof INVOICE_AMOUNT_FIELDS[number]>,
) {
  return INVOICE_AMOUNT_FIELDS.every((field) => invoice[field] === expected[field]);
}

/** The invoice amounts a paid or refunded invoice keeps although the month now adds up to something else. */
export type InvoiceDifference = Partial<Record<typeof INVOICE_AMOUNT_FIELDS[number], { invoice: number; calculated: number }>>;

function invoiceDifferenceOf(invoice: Invoice, expected: InvoiceAmountSnapshot): InvoiceDifference | null {
  if (invoiceAmountsMatch(invoice, expected)) return null;
  return Object.fromEntries(INVOICE_AMOUNT_FIELDS
    .filter((field) => invoice[field] !== expected[field])
    .map((field) => [field, { invoice: invoice[field], calculated: expected[field] }]));
}

export type SettlementGenerationResult = {
  vendor: { id: string; slug: string };
  existingSettlement: Settlement | null;
  calculation: SettlementCalculation;
  settlement: Settlement;
  /** Null when no plan covered the month: nothing is billed and an existing invoice is left as it is. */
  invoice: Invoice | null;
  /** Set when a paid or refunded invoice kept its amounts while the settlement was recalculated. */
  invoiceDifference: InvoiceDifference | null;
  outcome: "created" | "updated" | "terminal_unchanged";
};

/**
 * Generate one vendor's settlement and invoice as one Serializable unit.
 *
 * This is deliberately provider-neutral: it creates an auditable invoice but
 * never attempts a payment-method charge. The existing invoice checkout flow
 * remains the explicit payment boundary until a provider charge contract has
 * been verified in sandbox.
 *
 * A20-11: a month with money can always be generated again. The plan is the
 * one that covered the month; without one the settlement is written and no
 * invoice is created or changed. A paid or refunded invoice never changes: the
 * settlement keeps that invoice's plan fees, takes the new payments, refunds,
 * payment fees and payout, and the difference is written to the audit log.
 */
export async function generateSettlementForVendor(
  vendorId: string,
  monthKey: string,
  options: { now?: Date } = {},
): Promise<SettlementGenerationResult> {
  const now = options.now ?? new Date();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(monthKey)) {
    throw new BillingCycleError("invalid_month");
  }

  const db = getDb();
  const vendor = await db.vendor.findUnique({
    where: { id: vendorId },
    select: { id: true, slug: true },
  });
  if (!vendor) throw new BillingCycleError("missing_vendor");

  const existingSettlement = await db.settlement.findUnique({
    where: { vendorId_monthKey: { vendorId, monthKey } },
  });
  if (existingSettlement?.lockedAt) throw new BillingCycleError("locked");

  await upsertUsageSnapshot(vendorId, monthKey);
  let calculation: SettlementCalculation;
  try {
    calculation = await calculateSettlement(vendorId, monthKey);
  } catch (error) {
    if (error instanceof StreamUsageReconciliationRequiredError) {
      throw new BillingCycleError("stream_reconciliation_required");
    }
    if (error instanceof UnsupportedCurrencyError) throw new BillingCycleError("unsupported_currency");
    if (error instanceof MissingSubscriptionError) throw new BillingCycleError("missing_subscription");
    if (error instanceof UnclassifiedPaymentPurposeError) throw new BillingCycleError("unclassified_payment_purpose");
    throw error;
  }
  // F-068: Settlement amounts are BigInt; the calculation stays in exact numbers.
  const adjustmentAmountCents = existingSettlement ? ledgerCentsToNumber(existingSettlement.adjustmentAmountCents) : 0;
  const adjustmentReason = existingSettlement?.adjustmentReason ?? null;

  const calculatedAmounts = {
    monthlyFeeCents: calculation.monthlyFeeCents,
    overflowFeeCents: calculation.overflowFeeCents,
    paymentServiceFeeCents: calculation.paymentServiceFeeCents,
    transactionServiceFeeCents: calculation.transactionServiceFeeCents,
    affiliateManagementFeeCents: calculation.affiliateManagementFeeCents,
    paymentGatewayFeeCents: calculation.paymentGatewayFeeCents,
    grossRevenueCents: calculation.grossRevenueCents,
    payoutableAmountCents: calculation.payoutableAmountCents,
    refundAmountCents: calculation.refundAmountCents,
    carriedInCents: calculation.carriedInCents,
    status: "draft",
  } as const;
  const expectedInvoiceAmounts = invoiceAmountSnapshot(calculation);
  const invoiceNo = invoiceNumber(vendor.slug, monthKey, vendorId);
  const billingCycleDay = calculation.subscription?.billingCycleDay ?? DEFAULT_BILLING_CYCLE_DAY;

  try {
    const result = await db.$transaction(async (tx) => {
      // Recheck inside the same Serializable transaction that writes the
      // settlement/invoice. A mismatch imported after calculateSettlement()
      // must either be observed here or force a serialization conflict; it
      // cannot slip through the calculation-to-write race window.
      if (calculation.streamUsageReconciliationStatus !== "MIGRATION_REQUIRED") {
        const blockingStreamReconciliation = await tx.streamUsageReconciliation.findFirst({
          where: {
            vendorId,
            monthKey,
            OR: [
              { status: "MISMATCH" },
              { status: "RESOLVED", resolution: "ESCALATED" },
            ],
          },
          select: { id: true },
        });
        if (blockingStreamReconciliation) {
          throw new BillingCycleError("stream_reconciliation_required");
        }
        const latestStreamReconciliation = await tx.streamUsageReconciliation.findFirst({
          where: { vendorId, monthKey },
          orderBy: { createdAt: "desc" },
          select: { id: true },
        });
        if ((latestStreamReconciliation?.id ?? null) !== calculation.streamUsageReconciliationId) {
          throw new BillingCycleError("conflict");
        }
      }

      // F-039: the refunds and carries must be the ones the calculation read;
      // the settlement stores them as the snapshot the lock re-checks.
      await assertSettlementInputsUnchanged(tx, {
        vendorId,
        monthKey,
        refundAmountCents: calculation.refundAmountCents,
        carriedInCents: calculation.carriedInCents,
      });
      // F-039 (D-32): a negative payable pays 0 and carries to the next open month.
      const { finalPayoutAmountCents, carriedOutCents } = await settleNetPayable(tx, {
        vendorId,
        monthKey,
        payableCents: calculation.payoutableAmountCents,
        adjustmentCents: adjustmentAmountCents,
      });

      const currentInvoice = await tx.invoice.findUnique({ where: { invoiceNumber: invoiceNo } });
      // The invoice number is derived from this vendor, but a (vanishingly
      // unlikely) collision must never let one vendor's run rewrite another
      // vendor's invoice.
      if (currentInvoice && currentInvoice.vendorId !== vendorId) {
        throw new BillingCycleError("conflict");
      }
      const paidInvoice = calculation.subscription && currentInvoice && isTerminalInvoiceStatus(currentInvoice.status) ? currentInvoice : null;
      const invoiceDifference = paidInvoice ? invoiceDifferenceOf(paidInvoice, expectedInvoiceAmounts) : null;
      const amounts = {
        ...calculatedAmounts,
        // Not the transaction service fee: the payout deducts what the payments recorded.
        ...(paidInvoice ? {
          monthlyFeeCents: paidInvoice.monthlyFeeCents,
          overflowFeeCents: paidInvoice.overflowFeeCents,
          paymentServiceFeeCents: paidInvoice.paymentServiceFeeCents,
          affiliateManagementFeeCents: paidInvoice.affiliateManagementFeeCents,
        } : {}),
        finalPayoutAmountCents,
        carriedOutCents,
      };

      let settlement;
      if (existingSettlement) {
        const updated = await tx.settlement.updateMany({
          where: { id: existingSettlement.id, lockedAt: null, updatedAt: existingSettlement.updatedAt },
          data: amounts,
        });
        if (updated.count !== 1) throw new BillingCycleError("conflict");
        settlement = await tx.settlement.findUnique({ where: { id: existingSettlement.id } });
        if (!settlement) throw new BillingCycleError("conflict");
      } else {
        settlement = await tx.settlement.create({
          data: {
            vendorId,
            monthKey,
            ...amounts,
            adjustmentAmountCents,
            adjustmentReason,
          },
        });
      }

      const outcome = existingSettlement ? "updated" as const : "created" as const;
      if (!calculation.subscription) return { settlement, invoice: null, invoiceDifference, outcome };
      if (paidInvoice && invoiceDifference) {
        await writeAuditLogInTransaction(tx, {
          vendorId,
          actorLabel: "settlement_generation",
          action: "settlement_paid_invoice_kept",
          targetType: "Settlement",
          targetId: settlement.id,
          after: { monthKey, invoiceId: paidInvoice.id, invoiceStatus: paidInvoice.status, difference: invoiceDifference },
        });
        return { settlement, invoice: paidInvoice, invoiceDifference, outcome: "terminal_unchanged" as const };
      }
      // A6: the deadline counts from the invoice's first creation (its
      // createdAt never changes, so regeneration never moves the deadline)
      // and is never earlier than the month's scheduled deadline.
      const dueAt = invoicePaymentDeadline(monthKey, billingCycleDay, currentInvoice?.createdAt ?? now);
      if (paidInvoice) {
        const invoice = await tx.invoice.update({ where: { id: paidInvoice.id }, data: { dueAt } });
        return { settlement, invoice, invoiceDifference, outcome: "terminal_unchanged" as const };
      }

      let invoice = await tx.invoice.upsert({
        where: { invoiceNumber: invoiceNo },
        create: {
          vendorId,
          monthKey,
          invoiceNumber: invoiceNo,
          invoiceType: "monthly",
          ...expectedInvoiceAmounts,
          dueAt,
          status: "issued",
          // The deadline anchor: pinned to the run time so a regeneration
          // computes the same deadline as this first insert.
          createdAt: now,
        },
        update: {
          ...expectedInvoiceAmounts,
          // Regeneration refreshes an open invoice's amounts and deadline but
          // never its status or paidAt here. Terminal invoices use the guarded
          // branch above; reopening an overdue invoice is the guarded update
          // below.
          dueAt,
        },
      });

      // An invoice is overdue only once its due day in Taiwan is over (the
      // billing-cycle job marks `issued` with `dueAt < taiwanDayStart(now)`;
      // `dueAt` was just stored as the end of that day, so `dueAt >= now` here
      // is the exact complement). Before the payment term existed,
      // dueAt was the issue day itself, so an invoice could be `overdue` the
      // moment it was issued. When its deadline has not passed yet, reopen it
      // to `issued`. The conditional update only ever moves `overdue` to
      // `issued` for this vendor's invoice, so a payment committed in between
      // can never be overwritten even without relying on the isolation level.
      if (currentInvoice?.status === "overdue" && dueAt.getTime() >= now.getTime()) {
        const reopened = await tx.invoice.updateMany({
          where: { id: invoice.id, vendorId, status: "overdue", dueAt: { gte: now } },
          data: { status: "issued" },
        });
        if (reopened.count === 1) {
          const refreshed = await tx.invoice.findUnique({ where: { id: invoice.id } });
          if (!refreshed) throw new BillingCycleError("conflict");
          invoice = refreshed;
        }
      }

      return { settlement, invoice, invoiceDifference, outcome };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    return { vendor, existingSettlement, calculation, ...result };
  } catch (error) {
    if (error instanceof BillingCycleError) throw error;
    if (error instanceof SettlementInputsChangedError) throw new BillingCycleError("conflict");
    if (error instanceof SettlementCarryForwardError) throw new BillingCycleError("carry_forward_target_locked");
    if (typeof error === "object" && error !== null && "code" in error
      && ["P2002", "P2025", "P2034"].includes(String(error.code))) {
      throw new BillingCycleError("conflict");
    }
    throw error;
  }
}
