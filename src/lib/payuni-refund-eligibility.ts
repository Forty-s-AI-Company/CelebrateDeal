import type { PaymentTransaction, Prisma } from "@prisma/client";

import { assertCommerceOrderAcceptsPaymentRefund } from "@/lib/commerce-orders";
import { courseRefundDistribution } from "@/lib/course-refund-distribution";
import { merchantAffiliateCalculationForRefund } from "@/lib/merchant-affiliate-refund-scope";
import { assertInvoiceRefundProjectable } from "@/lib/platform-billing-refund";
import { assertPlatformSubscriptionRefundProjectable } from "@/lib/platform-subscription-refund";
import { isRetryableTransactionConflict } from "@/lib/serializable-retry";

/**
 * A8-03 (#769 review MINOR-3): the rules a PayUni refund must pass to be
 * booked. `executePayUniRefund` checks them twice with this one function:
 *
 * 1. before PayUni is asked to move money, in the transaction that reserves
 *    the refund (a refund that cannot be booked is never sent to PayUni);
 * 2. again in the completion transaction after PayUni answered, because
 *    another writer (a provider refund webhook, a reconciliation) may have
 *    changed the payment or its order in between.
 *
 * Both phases see the payment before this refund is booked: the reservation
 * is a `pending` RefundRecord that the completion excludes by id
 * (`ownReservationId`), and neither the payment nor its order counts it yet.
 *
 * Every read is bound to the vendor the caller resolved from server records.
 * Amounts are the server-validated integers of the request; nothing here
 * reads a client value. A failed rule throws PayUniRefundIneligibleError
 * with a fixed reason; a failing accounting precondition (order, platform
 * subscription, merchant invoice, merchant affiliate calculation, course commission ledger)
 * maps to its own reason.
 *
 * Not covered here (they never refuse a refund, or only on data corruption
 * that the completion still reports for manual reconciliation): a locked
 * settlement month moves the refund to the next open month (F-039, D-32);
 * locked or exported affiliate/course payouts are left unchanged by design.
 */
export type PayUniRefundIneligibleReason =
  | "transaction_not_found"
  | "provider_mismatch"
  | "transaction_not_refundable"
  | "refund_in_progress"
  | "amount_exceeds_remaining"
  | "fee_exceeds_remaining"
  | "order_not_refundable"
  | "platform_subscription_mismatch"
  | "invoice_mismatch"
  | "affiliate_calculation_mismatch"
  | "course_allocation_mismatch";

export class PayUniRefundIneligibleError extends Error {
  constructor(public readonly reason: PayUniRefundIneligibleReason) {
    super(`payuni_refund_ineligible:${reason}`);
    this.name = "PayUniRefundIneligibleError";
  }
}

export type PayUniRefundEligibilityInput = {
  vendorId: string;
  transactionId: string;
  refundAmountCents: number;
  gatewayFeeRefundCents: number;
  platformFeeRefundCents: number;
  /** Completion phase only: the reservation being booked, left out of the other reservations. */
  ownReservationId?: string;
};

async function accountingPrecondition<T>(reason: PayUniRefundIneligibleReason, check: () => Promise<T>) {
  try {
    return await check();
  } catch (error) {
    // A transaction conflict is not a business rule: the caller retries or
    // fails closed on it. Prisma can report one without a `code`
    // (PrismaClientUnknownRequestError), so it is recognised separately.
    if (isRetryableTransactionConflict(error)) throw error;
    if (typeof error === "object" && error !== null && "code" in error) throw error;
    throw new PayUniRefundIneligibleError(reason);
  }
}

/** Returns the payment, read inside the caller's transaction, when the refund may be booked. */
export async function assertPayUniRefundBookable(
  tx: Prisma.TransactionClient,
  input: PayUniRefundEligibilityInput,
): Promise<PaymentTransaction> {
  const transaction = await tx.paymentTransaction.findFirst({ where: { id: input.transactionId, vendorId: input.vendorId } });
  if (!transaction) throw new PayUniRefundIneligibleError("transaction_not_found");
  if (transaction.providerName !== "payuni" || !transaction.providerTradeNo) {
    throw new PayUniRefundIneligibleError("provider_mismatch");
  }
  if (transaction.status !== "paid" && transaction.status !== "partially_refunded") {
    throw new PayUniRefundIneligibleError("transaction_not_refundable");
  }

  const otherRefunds = {
    vendorId: transaction.vendorId,
    paymentTransactionId: transaction.id,
    ...(input.ownReservationId ? { id: { not: input.ownReservationId } } : {}),
  } satisfies Prisma.RefundRecordWhereInput;
  // One PayUni refund in flight per payment: a second request waits until
  // the first is completed, failed or reconciled.
  const pendingReservations = await tx.refundRecord.count({ where: { ...otherRefunds, status: "pending" } });
  if (pendingReservations > 0) throw new PayUniRefundIneligibleError("refund_in_progress");

  const reserved = await tx.refundRecord.aggregate({
    where: { ...otherRefunds, status: { in: ["pending", "processed"] } },
    _sum: { refundAmountCents: true, gatewayFeeRefundCents: true, platformFeeRefundCents: true },
  });
  const reservedAmountCents = reserved._sum.refundAmountCents ?? 0;
  if (input.refundAmountCents <= 0
    || input.refundAmountCents > transaction.grossAmountCents - reservedAmountCents
    || transaction.refundedAmountCents + input.refundAmountCents > transaction.grossAmountCents) {
    throw new PayUniRefundIneligibleError("amount_exceeds_remaining");
  }
  if ((reserved._sum.gatewayFeeRefundCents ?? 0) + input.gatewayFeeRefundCents > transaction.gatewayFeeCents
    || (reserved._sum.platformFeeRefundCents ?? 0) + input.platformFeeRefundCents > transaction.platformFeeCents) {
    throw new PayUniRefundIneligibleError("fee_exceeds_remaining");
  }

  // The accounting the completion runs (payment-refund-accounting.ts and
  // platform-subscription-refund.ts), checked with the same shared rules.
  await accountingPrecondition("order_not_refundable", () => assertCommerceOrderAcceptsPaymentRefund(tx, {
    vendorId: transaction.vendorId,
    paymentTransactionId: transaction.id,
    amountCents: input.refundAmountCents,
  }));
  await accountingPrecondition("platform_subscription_mismatch", () => assertPlatformSubscriptionRefundProjectable(
    tx,
    transaction,
    input.refundAmountCents,
  ));
  await accountingPrecondition("invoice_mismatch", () => assertInvoiceRefundProjectable(tx, transaction));
  const commission = await tx.affiliateCommission.findFirst({
    where: { vendorId: transaction.vendorId, sourceType: "webhook", sourceId: transaction.id },
    select: { merchantCalculationId: true },
  });
  if (commission?.merchantCalculationId) {
    const merchantCalculationId = commission.merchantCalculationId;
    await accountingPrecondition("affiliate_calculation_mismatch", () => merchantAffiliateCalculationForRefund(tx, {
      vendorId: transaction.vendorId,
      transactionId: transaction.id,
      merchantCalculationId,
    }));
  }
  // Review m-1: a course allocation already reversed (dispute_lost) cannot
  // absorb the refund; the accounting would throw after PayUni refunded.
  await accountingPrecondition("course_allocation_mismatch", () => courseRefundDistribution(tx, {
    vendorId: transaction.vendorId,
    transactionId: transaction.id,
    refundAmountCents: input.refundAmountCents,
    isFullRefund: transaction.refundedAmountCents + input.refundAmountCents >= transaction.grossAmountCents,
  }));
  return transaction;
}
