import { Prisma, type Invoice, type Settlement } from "@prisma/client";
import { writeAuditLogInTransaction } from "@/lib/audit";
import {
  calculateSettlement,
  invoiceNumber,
  invoicePaymentDeadline,
  monthRange,
  StreamUsageReconciliationRequiredError,
  UnclassifiedPaymentPurposeError,
} from "@/lib/billing";
import { UnsupportedCurrencyError } from "@/lib/checkout-currency";
import { getDb } from "@/lib/db";
import { ledgerCentsToNumber } from "@/lib/ledger-cents";
import { billingOpenForMonth } from "@/lib/plan-fee-month";
import { applyDuePlanChangeForVendor } from "@/lib/scheduled-plan-change";
import { isRetryableTransactionConflict } from "@/lib/serializable-retry";
import {
  assertSettlementInputsUnchanged,
  SettlementCarryForwardError,
  SettlementInputsChangedError,
  settlementMonthEnded,
  settleNetPayable,
} from "@/lib/settlement-period";
import { DEFAULT_BILLING_CYCLE_DAY, MissingSubscriptionError, settlementMonthPlan } from "@/lib/settlement-plan";
import { blockingStreamUsageReconciliation } from "@/lib/stream-usage-reconciliation";
import { upsertUsageSnapshot } from "@/lib/usage-estimation";

const TERMINAL_INVOICE_STATUSES = new Set(["paid", "partially_refunded", "refunded"]);

const MONTHLY_INVOICE = "monthly";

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
    + calculation.invoicedTransactionServiceFeeCents
    + calculation.affiliateManagementFeeCents;

  return {
    monthlyFeeCents: calculation.monthlyFeeCents,
    overflowFeeCents: calculation.overflowFeeCents,
    paymentServiceFeeCents: calculation.paymentServiceFeeCents,
    // M-6 (b): never the fee the payout already deducted (calculateSettlement).
    transactionServiceFeeCents: calculation.invoicedTransactionServiceFeeCents,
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

/** The amounts an invoice keeps although the month now adds up to something else. */
export type InvoiceDifference = Partial<Record<typeof INVOICE_AMOUNT_FIELDS[number], { invoice: number; calculated: number }>>;

function invoiceDifferenceOf(invoice: Pick<Invoice, typeof INVOICE_AMOUNT_FIELDS[number]>, expected: InvoiceAmountSnapshot): InvoiceDifference | null {
  if (invoiceAmountsMatch(invoice, expected)) return null;
  return Object.fromEntries(INVOICE_AMOUNT_FIELDS
    .filter((field) => invoice[field] !== expected[field])
    .map((field) => [field, { invoice: invoice[field], calculated: expected[field] }]));
}

/**
 * A21-01: what one generation does with the month's invoice.
 *
 * - `created`, `updated`, `unchanged`: the invoice has the calculated amounts.
 * - `no_plan`, `billing_closed`, `month_not_ended`, `nothing_to_bill`: the month
 *   is settled only. No invoice is created and an existing one is left as it
 *   is. A month that is not over (UTC) is only a draft for finance to look at:
 *   its invoice would miss the rest of the month and never change by itself.
 * - `voided`: finance regenerated an unpaid invoice and nothing is left to charge.
 * - `kept_paid`: paid or refunded; `kept_scheduled`: issued, and the scheduled
 *   job never changes the amounts of an issued invoice; `kept_pending_payment`:
 *   a payment of this invoice's amount is in progress; `kept_void`: void is final.
 */
export type InvoiceOutcome =
  | "created" | "updated" | "unchanged"
  | "no_plan" | "billing_closed" | "month_not_ended" | "nothing_to_bill"
  | "voided"
  | "kept_paid" | "kept_scheduled" | "kept_pending_payment" | "kept_void";

function decideInvoice(input: {
  hasPlan: boolean;
  billingOpen: boolean;
  monthEnded: boolean;
  invoice: Invoice | null;
  expected: InvoiceAmountSnapshot;
  scheduled: boolean;
  paymentPending: boolean;
}): InvoiceOutcome {
  const { invoice, expected } = input;
  // A20-11: an invoice issued before its plan was refunded in full stays payable as it is.
  if (!input.hasPlan) return "no_plan";
  if (invoice && isTerminalInvoiceStatus(invoice.status)) return "kept_paid";
  if (!input.billingOpen) return "billing_closed";
  if (!input.monthEnded) return "month_not_ended";
  if (!invoice) return expected.totalCents > 0 ? "created" : "nothing_to_bill";
  if (invoice.status === "void") return "kept_void";
  const matches = invoiceAmountsMatch(invoice, expected);
  if (input.scheduled) return matches ? "unchanged" : "kept_scheduled";
  if (matches && expected.totalCents > 0) return "unchanged";
  if (input.paymentPending) return "kept_pending_payment";
  return expected.totalCents > 0 ? "updated" : "voided";
}

const NO_AMOUNTS = Object.fromEntries(INVOICE_AMOUNT_FIELDS.map((field) => [field, 0])) as Record<typeof INVOICE_AMOUNT_FIELDS[number], number>;

const NO_INVOICE_OUTCOMES: ReadonlySet<InvoiceOutcome> = new Set(["no_plan", "billing_closed", "month_not_ended", "nothing_to_bill"]);
const DIFFERING_INVOICE_OUTCOMES: ReadonlySet<InvoiceOutcome> = new Set(["kept_paid", "kept_scheduled", "kept_pending_payment", "kept_void"]);

/**
 * The plan fees the settlement shows: what the merchant is billed for the
 * month. Null means the calculated ones. They are never part of the payout.
 */
function settlementPlanFees(outcome: InvoiceOutcome, invoice: Invoice | null) {
  if (outcome === "kept_paid" || (outcome === "billing_closed" && invoice)) {
    return invoice && {
      monthlyFeeCents: invoice.monthlyFeeCents,
      overflowFeeCents: invoice.overflowFeeCents,
      paymentServiceFeeCents: invoice.paymentServiceFeeCents,
      affiliateManagementFeeCents: invoice.affiliateManagementFeeCents,
    };
  }
  if (outcome === "billing_closed" || outcome === "kept_void") {
    return { monthlyFeeCents: 0, overflowFeeCents: 0, paymentServiceFeeCents: 0, affiliateManagementFeeCents: 0 };
  }
  return null;
}

/** A checkout of this invoice that may still be paid. Its amount was fixed when it started. */
async function invoicePaymentPending(tx: Pick<Prisma.TransactionClient, "paymentTransaction">, invoice: Pick<Invoice, "id" | "vendorId">) {
  const pending = await tx.paymentTransaction.findFirst({
    where: {
      vendorId: invoice.vendorId,
      status: "pending",
      AND: [
        { metadata: { path: ["billingPurpose"], equals: "invoice_payment" } },
        { metadata: { path: ["invoiceId"], equals: invoice.id } },
      ],
    },
    select: { id: true },
  });
  return pending !== null;
}

/** Void only while it is still unpaid; the invoice keeps the amounts it was issued with. */
async function voidInvoice(tx: Pick<Prisma.TransactionClient, "invoice">, invoice: Pick<Invoice, "id" | "vendorId" | "status">) {
  const voided = await tx.invoice.updateMany({
    where: { id: invoice.id, vendorId: invoice.vendorId, status: invoice.status, paidAt: null },
    data: { status: "void" },
  });
  const current = voided.count === 1 ? await tx.invoice.findUnique({ where: { id: invoice.id } }) : null;
  if (!current) throw new BillingCycleError("conflict");
  return current;
}

async function readInvoiceDecision(
  tx: Pick<Prisma.TransactionClient, "vendor" | "auditLog" | "paymentTransaction">,
  input: { vendorId: string; monthKey: string; hasPlan: boolean; invoice: Invoice | null; expected: InvoiceAmountSnapshot; scheduled: boolean; now: Date },
) {
  const { invoice, expected } = input;
  const invoiceOutcome = decideInvoice({
    ...input,
    monthEnded: settlementMonthEnded(input.monthKey, input.now),
    billingOpen: await billingOpenForMonth(tx, input.vendorId, monthRange(input.monthKey).end),
    paymentPending: invoice !== null && await invoicePaymentPending(tx, invoice),
  });
  // A void invoice collects nothing, whatever amounts it was issued with.
  const charged = invoiceOutcome === "kept_void" ? NO_AMOUNTS : invoice;
  return {
    invoiceOutcome,
    invoiceDifference: charged && DIFFERING_INVOICE_OUTCOMES.has(invoiceOutcome) ? invoiceDifferenceOf(charged, expected) : null,
    paidInvoice: invoiceOutcome === "kept_paid" ? invoice : null,
  };
}

/** The audit entry of a month that adds up to something its final (paid, refunded or void) invoice does not charge. */
const FINAL_INVOICE_KEPT_ACTIONS: Partial<Record<InvoiceOutcome, string>> = {
  kept_paid: "settlement_paid_invoice_kept",
  kept_void: "settlement_void_invoice_kept",
};

async function auditFinalInvoiceDifference(
  tx: Pick<Prisma.TransactionClient, "auditLog">,
  settlement: Pick<Settlement, "id" | "vendorId" | "monthKey">,
  input: { invoice: Invoice | null; invoiceOutcome: InvoiceOutcome; invoiceDifference: InvoiceDifference | null },
) {
  const action = FINAL_INVOICE_KEPT_ACTIONS[input.invoiceOutcome];
  if (!action || !input.invoice || !input.invoiceDifference) return;
  await writeAuditLogInTransaction(tx, {
    vendorId: settlement.vendorId,
    actorLabel: "settlement_generation",
    action,
    targetType: "Settlement",
    targetId: settlement.id,
    after: { monthKey: settlement.monthKey, invoiceId: input.invoice.id, invoiceStatus: input.invoice.status, difference: input.invoiceDifference },
  });
}

/**
 * The month's invoice, found by merchant and month and never by its number:
 * the number contains the merchant's address (slug), which the merchant can
 * change. One transaction per month writes the settlement row, whose
 * `(vendorId, monthKey)` is unique, before it creates an invoice; of two
 * Serializable generations that overlap, one aborts, so there is never a
 * second invoice. When an earlier version already issued two, the paid one is
 * used, then the open one.
 */
async function monthInvoice(tx: Pick<Prisma.TransactionClient, "invoice">, vendorId: string, monthKey: string) {
  const invoices = await tx.invoice.findMany({ where: { vendorId, monthKey, invoiceType: MONTHLY_INVOICE }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  return invoices.find((invoice) => isTerminalInvoiceStatus(invoice.status)) ?? invoices.find((invoice) => invoice.status !== "void") ?? invoices[0] ?? null;
}

/** The outcomes that neither create an invoice nor touch its amounts or deadline; null for every other one. */
async function invoiceWithoutNewTerms(tx: Pick<Prisma.TransactionClient, "invoice">, outcome: InvoiceOutcome, invoice: Invoice | null) {
  if (NO_INVOICE_OUTCOMES.has(outcome)) return { invoice: null };
  if (!invoice) return null;
  if (outcome === "voided") return { invoice: await voidInvoice(tx, invoice) };
  return outcome === "kept_void" ? { invoice } : null;
}

export type SettlementGenerationResult = {
  vendor: { id: string; slug: string };
  existingSettlement: Settlement | null;
  calculation: SettlementCalculation;
  settlement: Settlement;
  /** Null when the month is not billed (`no_plan`, `billing_closed`, `month_not_ended`, `nothing_to_bill`); an existing invoice is left as it is. */
  invoice: Invoice | null;
  invoiceOutcome: InvoiceOutcome;
  /**
   * Set when an invoice kept its amounts (`kept_paid`, `kept_scheduled`, `kept_pending_payment`) while the settlement was
   * recalculated, or is void (`kept_void`, charges 0) while the month adds up to something.
   */
  invoiceDifference: InvoiceDifference | null;
  outcome: "created" | "updated" | "terminal_unchanged";
};

/** The domain error of a refused calculation, or null for any other error. */
function calculationError(error: unknown) {
  if (error instanceof StreamUsageReconciliationRequiredError) return new BillingCycleError("stream_reconciliation_required");
  if (error instanceof UnsupportedCurrencyError) return new BillingCycleError("unsupported_currency");
  if (error instanceof MissingSubscriptionError) return new BillingCycleError("missing_subscription");
  if (error instanceof UnclassifiedPaymentPurposeError) return new BillingCycleError("unclassified_payment_purpose");
  return null;
}

/**
 * A21-01 (review MAJOR-1): whether locking this draft would lose platform
 * fees. A locked month is never generated again, so neither is its invoice.
 *
 * - `draft_before_month_end`: the draft was last written before the month was
 *   over, so the rest of the month is in neither it nor an invoice.
 * - `invoice_missing`: the month has no invoice but one is due. The month is
 *   calculated again instead of trusting the draft, whose fees can be 0 for a
 *   reason that no longer holds. A month that cannot be calculated is refused
 *   as well; generating it says why, and one that waits for its stream usage
 *   reconciliation is told so at once (A21-16). A month that is never billed (no plan, no
 *   billing module when it ended, nothing to charge) and one whose invoice is
 *   void are fine.
 *
 * Call right before the lock, whose write is conditional on the same
 * `updatedAt` and on the same `settlementInvoiceBasis`; an invoice is never
 * deleted. A month that is not over is left to `assertSettlementLockable`. The
 * daily job generates last month again (billing-cycle-job.ts), so a refused
 * lock of last month resolves itself; an older month has to be generated by hand.
 */
export async function settlementLockBillingError(
  settlement: Pick<Settlement, "vendorId" | "monthKey" | "updatedAt">,
  now = new Date(),
): Promise<"draft_before_month_end" | "invoice_missing" | "stream_reconciliation_required" | null> {
  const { vendorId, monthKey, updatedAt } = settlement;
  if (!settlementMonthEnded(monthKey, now)) return null;
  if (!settlementMonthEnded(monthKey, updatedAt)) return "draft_before_month_end";
  const db = getDb();
  const range = monthRange(monthKey);
  if (await monthInvoice(db, vendorId, monthKey)) return null;
  if (!await settlementMonthPlan(db, vendorId, range) || !await billingOpenForMonth(db, vendorId, range.end)) return null;
  try {
    return invoiceAmountSnapshot(await calculateSettlement(vendorId, monthKey)).totalCents > 0 ? "invoice_missing" : null;
  } catch (error) {
    const refused = calculationError(error);
    if (refused?.code === "stream_reconciliation_required") return refused.code;
    if (refused) return "invoice_missing";
    throw error;
  }
}

/**
 * What decides whether the month has, or needs, an invoice: the invoice, or
 * the plan that covered the month and whether it is billed. Read it before
 * `settlementLockBillingError` and again inside the lock transaction (A21-01
 * NIT-B): when it differs, a plan payment or an invoice was booked in between
 * and the check has to run again.
 */
export async function settlementInvoiceBasis(
  db: Pick<Prisma.TransactionClient, "invoice" | "vendorSubscription" | "vendor" | "auditLog">,
  { vendorId, monthKey }: Pick<Settlement, "vendorId" | "monthKey">,
) {
  const invoice = await monthInvoice(db, vendorId, monthKey);
  if (invoice) return `invoice:${invoice.id}`;
  const range = monthRange(monthKey);
  const plan = await settlementMonthPlan(db, vendorId, range);
  return plan ? `plan:${plan.id}:${await billingOpenForMonth(db, vendorId, range.end)}` : "no_plan";
}

/** The month's invoice in a `settlementInvoiceBasis`, or null when it has none. */
export function invoiceIdOfBasis(basis: string) {
  return basis.startsWith("invoice:") ? basis.slice("invoice:".length) : null;
}

/** Whether a month with this `settlementInvoiceBasis` is charged platform fees; one without a plan or the billing module never is. */
export function invoiceBasisIsBilled(basis: string) {
  return basis !== "no_plan" && !(basis.startsWith("plan:") && basis.endsWith(":false"));
}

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
 *
 * A21-01: `scheduled` is the daily job. Once an invoice is issued the job only
 * updates the settlement and the payout; its amounts change only when finance
 * generates the month by hand, and not while a payment of it is pending. The
 * pending payment is read in this Serializable transaction and the invoice
 * checkout reads the invoice in its own, so of two that overlap one aborts.
 */
export async function generateSettlementForVendor(
  vendorId: string,
  monthKey: string,
  options: { now?: Date; scheduled?: boolean } = {},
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

  // A22-03: the month belongs to the plan scheduled for it, also when no job started that plan yet.
  try {
    await applyDuePlanChangeForVendor(db, vendorId, now);
  } catch (error) {
    if (isRetryableTransactionConflict(error)) throw new BillingCycleError("conflict");
    throw error;
  }

  await upsertUsageSnapshot(vendorId, monthKey);
  let calculation: SettlementCalculation;
  try {
    calculation = await calculateSettlement(vendorId, monthKey);
  } catch (error) {
    throw calculationError(error) ?? error;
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
    coursePromoterShareCents: calculation.coursePromoterShareCents,
    coursePromoterPayer: calculation.coursePromoterPayer,
    status: "draft",
  } as const;
  const expectedInvoiceAmounts = invoiceAmountSnapshot(calculation);
  const billingCycleDay = calculation.subscription?.billingCycleDay ?? DEFAULT_BILLING_CYCLE_DAY;

  try {
    const result = await db.$transaction(async (tx) => {
      // Recheck inside the same Serializable transaction that writes the
      // settlement/invoice. A mismatch imported after calculateSettlement()
      // must either be observed here or force a serialization conflict; it
      // cannot slip through the calculation-to-write race window.
      if (calculation.streamUsageReconciliationStatus !== "MIGRATION_REQUIRED") {
        if (await blockingStreamUsageReconciliation(tx, { vendorId, monthKey })) {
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

      const currentInvoice = await monthInvoice(tx, vendorId, monthKey);
      const { invoiceOutcome, invoiceDifference, paidInvoice } = await readInvoiceDecision(tx, {
        vendorId, monthKey, hasPlan: calculation.subscription !== null, invoice: currentInvoice, expected: expectedInvoiceAmounts, scheduled: options.scheduled ?? false, now,
      });
      const amounts = {
        ...calculatedAmounts,
        // Not the transaction service fee: the payout deducts what the payments recorded.
        ...settlementPlanFees(invoiceOutcome, currentInvoice),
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

      const written = { settlement, invoiceOutcome, invoiceDifference, outcome: existingSettlement ? "updated" as const : "created" as const };
      await auditFinalInvoiceDifference(tx, settlement, { invoice: currentInvoice, invoiceOutcome, invoiceDifference });
      const settledOnly = await invoiceWithoutNewTerms(tx, invoiceOutcome, currentInvoice);
      if (settledOnly) return { ...written, invoice: settledOnly.invoice };
      if (paidInvoice && invoiceDifference) return { ...written, invoice: paidInvoice, outcome: "terminal_unchanged" as const };
      // A6: the deadline counts from the invoice's first creation (its
      // createdAt never changes, so regeneration never moves the deadline)
      // and is never earlier than the month's scheduled deadline.
      const dueAt = invoicePaymentDeadline(monthKey, billingCycleDay, currentInvoice?.createdAt ?? now);
      if (paidInvoice) {
        const invoice = await tx.invoice.update({ where: { id: paidInvoice.id, vendorId }, data: { dueAt } });
        return { ...written, invoice, outcome: "terminal_unchanged" as const };
      }

      if (!currentInvoice) {
        const created = await tx.invoice.create({
          data: {
            vendorId,
            monthKey,
            // Unique: should another merchant ever have the same number, nothing is written (P2002).
            invoiceNumber: invoiceNumber(vendor.slug, monthKey, vendorId),
            invoiceType: MONTHLY_INVOICE,
            ...expectedInvoiceAmounts,
            dueAt,
            status: "issued",
            // The deadline anchor: pinned to the run time so a regeneration
            // computes the same deadline as this first insert.
            createdAt: now,
          },
        });
        return { ...written, invoice: created };
      }

      let invoice = await tx.invoice.update({
        where: { id: currentInvoice.id, vendorId },
        data: {
          ...(invoiceOutcome === "updated" ? expectedInvoiceAmounts : {}),
          // Regeneration refreshes an open invoice's deadline, and its amounts
          // only when finance does it by hand (`updated`), but never its number,
          // status or paidAt here. Terminal invoices use the guarded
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
      if (currentInvoice.status === "overdue" && dueAt.getTime() >= now.getTime()) {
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

      return { ...written, invoice };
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
