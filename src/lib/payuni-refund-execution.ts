import { applyPlatformBillingRefund, platformBillingRefundAudit } from "@/lib/platform-billing-refund";
import { applyPlatformSubscriptionRefundProjection } from "@/lib/platform-subscription-refund";
import { alertDuePlanResult, type PlanScheduleAlert } from "@/lib/scheduled-plan-change";
import { randomBytes } from "node:crypto";
import { Prisma, type PaymentTransaction, type PrismaClient } from "@prisma/client";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { getPaymentProvider } from "@/lib/payment-providers";
import { RefundProviderError, type RefundFailureCategory } from "@/lib/payment-providers/types";
import {
  applyPaymentRefundAccounting,
  calculateNetReferenceAmountCents,
} from "@/lib/payment-refund-accounting";
import {
  applyPostRefundAfterCommit,
  applyPostRefundInTransaction,
  postRefundEventType,
  type PostRefundCommerceOrderRefund,
  type PostRefundEventType,
} from "@/lib/payment-post-refund";
import { refundSettlementMonthKey, settlementMonthKeyOf } from "@/lib/settlement-period";
import {
  assertPayUniRefundBookable,
  PayUniRefundIneligibleError,
  type PayUniRefundEligibilityInput,
} from "@/lib/payuni-refund-eligibility";
import { recordPayUniRefundCompletionFailure } from "@/lib/payuni-refund-completion-failure";
import type { PayUniRefundValidationReason } from "@/lib/payuni-refund-outcome";
// A17 MINOR-3: only whole database transactions are retried with this; none of
// them contains the PayUni call, and an aborted attempt committed nothing.
import { isRetryableTransactionConflict } from "@/lib/serializable-retry";

export type PayUniRefundExecutionInput = {
  db: PrismaClient;
  /**
   * The vendor the caller resolved from server records for this payment.
   * Every read and write of the refund is bound to it; a payment of another
   * vendor is refused before PayUni is called.
   */
  vendorId: string;
  transactionId: string;
  refundAmountCents: number;
  gatewayFeeRefundCents: number;
  platformFeeRefundCents: number;
  reason: string | null;
  actor: { id: string; label: string };
};

export type PayUniRefundExecutionResult =
  | { disposition: "completed"; transaction: PaymentTransaction }
  /** Refused before PayUni was called; `reason` is a fixed code the refund pages explain. */
  | { disposition: "validation_failed"; reason: PayUniRefundValidationReason }
  | { disposition: "provider_unavailable" }
  | { disposition: "provider_request_rejected"; category: RefundFailureCategory }
  | { disposition: "provider_result_ambiguous"; category: RefundFailureCategory }
  | { disposition: "completion_pending_reconciliation" };

const MAX_COMPLETION_ATTEMPTS = 3;
/** A8-03 (review n-3): a serialization abort before PayUni is retried; nothing was sent yet. */
const MAX_RESERVATION_ATTEMPTS = 3;

/** F-062: the provider answered with a refund serial already booked on this payment. */
class PayUniRefundEventAlreadyBookedError extends Error {
  constructor() {
    super("payuni_refund_event_already_booked");
    this.name = "PayUniRefundEventAlreadyBookedError";
  }
}

function isDatabaseTransactionConflict(error: unknown) {
  return isRetryableTransactionConflict(error)
    || (typeof error === "object" && error !== null && "code" in error && error.code === "P2025");
}

type PayUniRefundReservation = { transaction: PaymentTransaction; refundId: string };

/**
 * A8-03: checks every rule the completion books with and reserves the refund
 * as a pending RefundRecord, before PayUni is asked to move money.
 */
async function reservePayUniRefund(
  input: PayUniRefundExecutionInput,
  eligibility: PayUniRefundEligibilityInput,
  requestReservationEventId: string,
): Promise<PayUniRefundReservation | Extract<PayUniRefundExecutionResult, { disposition: "validation_failed" }>> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await input.db.$transaction(async (tx) => {
        const transaction = await assertPayUniRefundBookable(tx, eligibility);
        const refund = await tx.refundRecord.create({
          data: {
            vendorId: transaction.vendorId,
            paymentTransactionId: transaction.id,
            providerEventId: requestReservationEventId,
            // Provisional: pending reservations are never settled. The month is
            // fixed from the server completion time when it becomes processed.
            monthKey: settlementMonthKeyOf(new Date()),
            refundAmountCents: input.refundAmountCents,
            gatewayFeeRefundCents: input.gatewayFeeRefundCents,
            platformFeeRefundCents: input.platformFeeRefundCents,
            reason: input.reason,
            status: "pending",
          },
        });
        return { transaction, refundId: refund.id };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      // A concurrent reservation of the same payment either is seen as pending
      // (refund_in_progress) or aborts this Serializable transaction (P2034):
      // at most one request per payment reaches PayUni at a time. An aborted
      // attempt committed nothing, so it is re-checked from the start.
      if (error instanceof PayUniRefundIneligibleError) {
        return { disposition: "validation_failed", reason: error.reason };
      }
      if (isRetryableTransactionConflict(error) && attempt < MAX_RESERVATION_ATTEMPTS) continue;
      if (isDatabaseTransactionConflict(error)) {
        return { disposition: "validation_failed", reason: "transaction_conflict" };
      }
      throw error;
    }
  }
}

/**
 * Executes the only provider-writing PayUni refund path. It deliberately
 * accepts a server-owned transaction id and validated integer amounts; HTTP
 * routes must select these values themselves and never forward caller input.
 */
export async function executePayUniRefund(input: PayUniRefundExecutionInput): Promise<PayUniRefundExecutionResult> {
  // Reject malformed monetary values before reserving a refund or contacting PayUni.
  if (!Number.isSafeInteger(input.refundAmountCents) || input.refundAmountCents <= 0
    || !Number.isSafeInteger(input.gatewayFeeRefundCents) || input.gatewayFeeRefundCents < 0
    || !Number.isSafeInteger(input.platformFeeRefundCents) || input.platformFeeRefundCents < 0) {
    return { disposition: "validation_failed", reason: "invalid_amount" };
  }
  const provider = getPaymentProvider("payuni");
  if (!provider.refundPayment) return { disposition: "provider_unavailable" };
  const eligibility: PayUniRefundEligibilityInput = {
    vendorId: input.vendorId,
    transactionId: input.transactionId,
    refundAmountCents: input.refundAmountCents,
    gatewayFeeRefundCents: input.gatewayFeeRefundCents,
    platformFeeRefundCents: input.platformFeeRefundCents,
  };

  const requestId = randomBytes(16).toString("hex");
  const requestReservationEventId = `request:${requestId}`;
  const ambiguousReservationEventId = `ambiguous:${requestId}`;
  const reservation = await reservePayUniRefund(input, eligibility, requestReservationEventId);
  if ("disposition" in reservation) return reservation;
  const reserved = reservation;

  let providerResult: Awaited<ReturnType<NonNullable<typeof provider.refundPayment>>>;
  try {
    providerResult = await provider.refundPayment({
      transaction: reserved.transaction,
      refundAmountCents: input.refundAmountCents,
      requestId,
    });
  } catch (error) {
    const category = error instanceof RefundProviderError ? error.category : "unknown";
    const ambiguous = category !== "request_contract";
    await input.db.refundRecord.update({
      where: {
        id: reserved.refundId,
        vendorId: reserved.transaction.vendorId,
        status: "pending",
        providerEventId: requestReservationEventId,
      },
      data: ambiguous ? { providerEventId: ambiguousReservationEventId } : { status: "failed" },
    });
    return ambiguous
      ? { disposition: "provider_result_ambiguous", category }
      : { disposition: "provider_request_rejected", category };
  }

  // A22-03: alerted after the commit; each attempt starts again.
  const planAlerts: PlanScheduleAlert[] = [];
  let completion: {
    transaction: PaymentTransaction;
    eventType: PostRefundEventType;
    occurredAt: Date;
    previousRefundedAmountCents: number;
    commerceOrderRefund: PostRefundCommerceOrderRefund;
  } | null = null;
  try {
    for (let attempt = 1; attempt <= MAX_COMPLETION_ATTEMPTS && !completion; attempt += 1) {
      try {
        completion = await input.db.$transaction(async (tx) => {
          planAlerts.length = 0;
          // A8-03: the same rules as before the provider call, against what
          // changed meanwhile; this reservation is the one being booked.
          const currentTransaction = await assertPayUniRefundBookable(tx, { ...eligibility, ownReservationId: reserved.refundId });
          const refundedAmountCents = currentTransaction.refundedAmountCents + input.refundAmountCents;
          const refundOccurredAt = new Date();
          // F-039: the server completion month, past any locked month.
          const settlementMonthKey = await refundSettlementMonthKey(tx, currentTransaction.vendorId, refundOccurredAt);
          // F-062: a provider event is booked at most once per payment
          // (RefundRecord_paymentTransactionId_providerEventId_key).
          // - A repeated TradeNo is only PayUni's fallback when the answer has
          //   no CloseNo/RefundNo (a second partial refund of the same trade):
          //   this refund keeps its unique local reservation identity, and the
          //   earlier row keeps the trade-only identity that the webhook
          //   ambiguity check relies on.
          // - A repeated real refund serial means the provider reported a
          //   refund that is already booked. Nothing is completed: the
          //   reservation stays pending for reconciliation (fail closed).
          const providerEventId = providerResult.providerEventId ?? requestReservationEventId;
          const providerEventIdTaken = providerEventId !== requestReservationEventId
            && await tx.refundRecord.count({
              where: {
                vendorId: currentTransaction.vendorId,
                paymentTransactionId: currentTransaction.id,
                providerEventId,
                id: { not: reserved.refundId },
              },
            }) > 0;
          if (providerEventIdTaken && providerEventId !== currentTransaction.providerTradeNo) {
            throw new PayUniRefundEventAlreadyBookedError();
          }
          await tx.refundRecord.update({
            where: { id: reserved.refundId, vendorId: currentTransaction.vendorId, status: "pending", providerEventId: requestReservationEventId },
            data: {
              status: "processed",
              providerEventId: providerEventIdTaken ? requestReservationEventId : providerEventId,
              monthKey: settlementMonthKey,
              processedAt: refundOccurredAt,
            },
          });
          const transaction = await tx.paymentTransaction.update({
            where: { id: currentTransaction.id, vendorId: currentTransaction.vendorId },
            data: {
              status: refundedAmountCents >= currentTransaction.grossAmountCents ? "refunded" : "partially_refunded",
              refundedAmountCents,
              refundReason: input.reason,
              refundedAt: refundOccurredAt,
            },
          });
          const refundedFeeTotals = await tx.refundRecord.aggregate({
            where: { vendorId: transaction.vendorId, paymentTransactionId: transaction.id, status: "processed" },
            _sum: { gatewayFeeRefundCents: true, platformFeeRefundCents: true },
          });
          // A provider response may identify only the trade, so it is not a
          // unique accounting event for two partial refunds on that trade.
          const accountingEventIdentity = `refund:payuni:${reserved.refundId}`;
          const accounting = await applyPaymentRefundAccounting(tx, {
            vendorId: currentTransaction.vendorId,
            transactionId: currentTransaction.id,
            orderNumber: currentTransaction.orderNumber,
            providerName: currentTransaction.providerName,
            eventIdentity: accountingEventIdentity,
            refundRecordId: reserved.refundId,
            refundAmountCents: input.refundAmountCents,
            netReferenceAmountCents: calculateNetReferenceAmountCents({
              netAmountCents: transaction.netAmountCents,
              refundedAmountCents: transaction.refundedAmountCents,
              gatewayFeeRefundCents: refundedFeeTotals._sum.gatewayFeeRefundCents ?? 0,
              platformFeeRefundCents: refundedFeeTotals._sum.platformFeeRefundCents ?? 0,
            }),
            isFullRefund: refundedAmountCents >= currentTransaction.grossAmountCents,
            transactionOccurredAt: currentTransaction.occurredAt,
            occurredAt: refundOccurredAt,
            settlementMonthKey,
          });
          const eventType = postRefundEventType(refundedAmountCents, currentTransaction.grossAmountCents);
          // F-045: the same post-refund hook as the provider webhook path.
          await applyPostRefundInTransaction(tx, {
            transaction,
            eventType,
            trustedCheckoutMetadata: currentTransaction.metadata,
            occurredAt: refundOccurredAt,
          });
          await applyPlatformSubscriptionRefundProjection(tx, transaction, refundOccurredAt, planAlerts);
          // A21-03: the referral commission and invoice of a platform payment.
          const billingRefund = await applyPlatformBillingRefund(tx, {
            payment: transaction,
            eventIdentity: accountingEventIdentity,
            refundAmountCents: input.refundAmountCents,
            occurredAt: refundOccurredAt,
          });
          const auditData = {
            vendorId: reserved.transaction.vendorId,
            actorId: input.actor.id,
            actorLabel: input.actor.label,
            action: "refund_payment_transaction",
            targetType: "PaymentTransaction",
            targetId: reserved.transaction.id,
            before: auditSnapshot(reserved.transaction),
            after: auditSnapshot({
              ...transaction,
              ...platformBillingRefundAudit(billingRefund),
            }),
          };
          // The application transaction always owns AuditLog. The fallback is
          // retained for the narrow transaction double used by legacy action
          // tests, and keeps the audit write after a successful DB commit.
          const auditLog = (tx as unknown as { auditLog?: { create?: (args: { data: typeof auditData }) => Promise<unknown> } }).auditLog;
          if (typeof auditLog?.create === "function") {
            await auditLog.create({ data: auditData });
          } else {
            await writeAuditLog(auditData);
          }
          return {
            transaction,
            eventType,
            occurredAt: refundOccurredAt,
            previousRefundedAmountCents: currentTransaction.refundedAmountCents,
            commerceOrderRefund: accounting.commerceOrderRefund,
          };
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      } catch (error) {
        // The completion transaction is safe to re-run as a whole: PayUni was
        // already called once above and is not called again here; the
        // reservation update is conditional on status pending + its request
        // identity, and every ledger entry has a deduplication key, so a
        // rolled-back attempt leaves nothing to double. A deadlock (40P01)
        // is now possible against the platform commission void, which writes
        // the affiliate payout before the commission (refund accounting writes
        // the commission first).
        if (isRetryableTransactionConflict(error) && attempt < MAX_COMPLETION_ATTEMPTS) continue;
        throw error;
      }
    }
  } catch (error) {
    // PayUni already moved the money. The reservation stays pending (it blocks
    // further refunds of this payment and is listed as in progress), and a
    // manual reconciliation item plus an operational alert make it visible.
    await recordPayUniRefundCompletionFailure(input.db, {
      vendorId: reserved.transaction.vendorId,
      transaction: reserved.transaction,
      refundRecordId: reserved.refundId,
      refundAmountCents: input.refundAmountCents,
      error,
    });
    return { disposition: "completion_pending_reconciliation" };
  }
  if (!completion) return { disposition: "completion_pending_reconciliation" };
  planAlerts.forEach(alertDuePlanResult);

  // After commit, exactly like the webhook path: invoice void/allowance never
  // rolls back or hides the completed refund.
  await applyPostRefundAfterCommit(input.db, {
    vendorId: completion.transaction.vendorId,
    paymentTransactionId: completion.transaction.id,
    eventType: completion.eventType,
    occurredAt: completion.occurredAt,
    refundAmountCents: input.refundAmountCents,
    previousRefundedAmountCents: completion.previousRefundedAmountCents,
    commerceOrderRefund: completion.commerceOrderRefund,
  });
  return { disposition: "completed", transaction: completion.transaction };
}
