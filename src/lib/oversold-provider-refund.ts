import type { Prisma } from "@prisma/client";
import { auditSnapshot } from "@/lib/audit";
import { SETTLEMENT_REVENUE_TRANSACTION_WHERE } from "@/lib/billing";
import { applyPaymentRefundAccounting, calculateNetReferenceAmountCents } from "@/lib/payment-refund-accounting";
import { applyPostRefundInTransaction, type PostRefundCommerceOrderRefund } from "@/lib/payment-post-refund";
import { OVERSOLD_PROVIDER_REFUND_EVENT_PREFIX } from "@/lib/payment-webhook-invariants";
import { paymentOversoldMarker } from "@/lib/payment-webhook-manual-reconciliation";
import { refundSettlementMonthKey } from "@/lib/settlement-period";

/**
 * A9-01: platform finance refunded an oversold payment in full in the PayUni
 * back office and closes its A8 refund work item as `refunded_at_provider`.
 *
 * Before A9-01 that close wrote nothing, so the payment stayed `paid` and the
 * monthly settlement kept its whole amount as merchant revenue and its gateway
 * and platform fees as merchant cost. A platform refund of the same payment
 * (the PayUni refund API) books a RefundRecord that returns the amount and,
 * under the 2026-12-05 policy (an oversold payment was never a sale, so the
 * merchant bears no fee), both remaining fees. This books the same thing, so
 * the two ways of finishing the work item give the merchant the same
 * settlement.
 *
 * The refund's settlement month follows D-32 / F-039 like every other refund:
 * the month the close happens (past any locked month), not the month the money
 * was collected. When the collection month was already locked and paid out,
 * the merchant was paid for the payment then, and this month deducts it back
 * (A9-01 review MAJOR-1, option B).
 *
 * Every amount comes from server records: the payment row (bound to its
 * vendor) minus its processed refunds. Nothing is taken from the form and no
 * provider is called. One booking per payment: the RefundRecord's
 * `providerEventId` is keyed by the payment id under the partial unique index
 * ("paymentTransactionId","providerEventId"), and the caller only books while
 * closing a still-open work item, so a replay or a second close books nothing.
 * A later PayUni notice of the same refund is a processed duplicate
 * (payment-webhook-invariants.ts).
 */
const REFUND_REASON = "售完退款：已在金流後台全額退款（平台財務結案記帳）";
const REFUNDABLE_STATUSES = new Set(["paid", "partially_refunded"]);
export const OVERSOLD_PROVIDER_REFUND_AUDIT_ACTION = "refund_payment_transaction";

/** The RefundRecord.providerEventId of the booking for one payment. */
export function oversoldProviderRefundEventId(paymentTransactionId: string) {
  return `${OVERSOLD_PROVIDER_REFUND_EVENT_PREFIX}${paymentTransactionId}`;
}

export type OversoldProviderRefundBooking = {
  refundRecordId: string;
  refundAmountCents: number;
  gatewayFeeRefundCents: number;
  platformFeeRefundCents: number;
  monthKey: string;
};

export type OversoldProviderRefundOutcome =
  /** Booked; `postRefund` is what the caller passes to `applyPostRefundAfterCommit`. */
  | { status: "booked"; booking: OversoldProviderRefundBooking; postRefund: OversoldProviderPostRefund }
  /** A platform refund to this payment is still waiting for PayUni; nothing may be booked beside it. */
  | { status: "refund_in_progress" }
  /** Not an oversold buyer-order payment of this vendor, or nothing left to refund: nothing is booked. */
  | { status: "not_applicable" };

export type OversoldProviderPostRefund = {
  vendorId: string;
  paymentTransactionId: string;
  eventType: "refunded";
  occurredAt: Date;
  refundAmountCents: number;
  previousRefundedAmountCents: number;
  commerceOrderRefund: PostRefundCommerceOrderRefund;
};

/** Who books the refund; written to the payment's own audit trail. */
export type OversoldProviderRefundActor = {
  actorId: string;
  actorLabel: string;
  ipAddress: string | null;
  userAgent: string | null;
  /** The finance note (PayUni refund number or date), required by the close. */
  note: string | null;
};

export class OversoldProviderRefundConflictError extends Error {
  constructor() {
    super("Oversold payment changed while booking the provider-side refund.");
    this.name = "OversoldProviderRefundConflictError";
  }
}

/** Whether a platform refund of this payment is reserved and still waiting for PayUni. */
export async function oversoldPaymentHasPendingRefund(
  tx: Pick<Prisma.TransactionClient, "refundRecord">,
  input: { vendorId: string; paymentTransactionId: string },
) {
  return await tx.refundRecord.count({
    where: { vendorId: input.vendorId, paymentTransactionId: input.paymentTransactionId, status: "pending" },
  }) > 0;
}

/** The fields of a payment its refund audit rows show (no buyer data). */
function transactionAuditFields(transaction: { status: string; grossAmountCents: number; refundedAmountCents: number; gatewayFeeCents: number; platformFeeCents: number }) {
  return {
    status: transaction.status,
    grossAmountCents: transaction.grossAmountCents,
    refundedAmountCents: transaction.refundedAmountCents,
    gatewayFeeCents: transaction.gatewayFeeCents,
    platformFeeCents: transaction.platformFeeCents,
  };
}

/**
 * Books the provider-side full refund of one oversold payment inside the
 * caller's Serializable transaction. Call it only while closing that payment's
 * open oversold work item as `refunded_at_provider`.
 */
export async function bookOversoldProviderRefund(
  tx: Prisma.TransactionClient,
  input: { vendorId: string; paymentTransactionId: string; now: Date; actor: OversoldProviderRefundActor },
): Promise<OversoldProviderRefundOutcome> {
  // Only a buyer-order payment is ever oversold (A7 / A8-04): the same filter
  // the settlement uses for merchant revenue (a buyer order, or an unclassified
  // payment with a commerce order). So no plan subscription refund projection
  // is needed here; any other payment is refused.
  const transaction = await tx.paymentTransaction.findFirst({
    where: { id: input.paymentTransactionId, vendorId: input.vendorId, ...SETTLEMENT_REVENUE_TRANSACTION_WHERE },
  });
  // Only a payment the payment pipeline itself marked as oversold is refunded here.
  if (!transaction || !paymentOversoldMarker(transaction.metadata) || !REFUNDABLE_STATUSES.has(transaction.status)) {
    return { status: "not_applicable" };
  }
  if (await oversoldPaymentHasPendingRefund(tx, input)) return { status: "refund_in_progress" };

  const refundAmountCents = transaction.grossAmountCents - transaction.refundedAmountCents;
  // RefundRecord requires a positive amount; a fully refunded payment has nothing left to book.
  if (refundAmountCents <= 0) return { status: "not_applicable" };

  const processed = await tx.refundRecord.aggregate({
    where: { vendorId: input.vendorId, paymentTransactionId: transaction.id, status: "processed" },
    _sum: { gatewayFeeRefundCents: true, platformFeeRefundCents: true },
  });
  // 2026-12-05 policy: the merchant bears no fee of an oversold payment, so
  // everything not yet returned is returned now (never negative).
  const gatewayFeeRefundCents = Math.max(0, transaction.gatewayFeeCents - (processed._sum.gatewayFeeRefundCents ?? 0));
  const platformFeeRefundCents = Math.max(0, transaction.platformFeeCents - (processed._sum.platformFeeRefundCents ?? 0));
  // D-32 / F-039: the server's completion month, past any locked month (same as every other refund path).
  const monthKey = await refundSettlementMonthKey(tx, transaction.vendorId, input.now);
  const eventIdentity = oversoldProviderRefundEventId(transaction.id);

  const refund = await tx.refundRecord.create({
    data: {
      vendorId: transaction.vendorId,
      paymentTransactionId: transaction.id,
      providerEventId: eventIdentity,
      monthKey,
      processedAt: input.now,
      refundAmountCents,
      gatewayFeeRefundCents,
      platformFeeRefundCents,
      reason: REFUND_REASON,
      status: "processed",
    },
    select: { id: true },
  });
  const updated = await tx.paymentTransaction.updateMany({
    where: {
      id: transaction.id,
      vendorId: transaction.vendorId,
      status: transaction.status,
      refundedAmountCents: transaction.refundedAmountCents,
    },
    data: {
      status: "refunded",
      refundedAmountCents: transaction.grossAmountCents,
      refundReason: REFUND_REASON,
      refundedAt: input.now,
    },
  });
  if (updated.count !== 1) throw new OversoldProviderRefundConflictError();

  // The same accounting as the platform refund and the refund webhook: for an
  // oversold order it writes the `refund.oversold` order event and no
  // CommerceOrderRefund (the order was never paid).
  const accounting = await applyPaymentRefundAccounting(tx, {
    vendorId: transaction.vendorId,
    transactionId: transaction.id,
    orderNumber: transaction.orderNumber,
    providerName: transaction.providerName,
    eventIdentity,
    refundRecordId: refund.id,
    refundAmountCents,
    netReferenceAmountCents: calculateNetReferenceAmountCents({
      netAmountCents: transaction.netAmountCents,
      refundedAmountCents: transaction.grossAmountCents,
      gatewayFeeRefundCents: (processed._sum.gatewayFeeRefundCents ?? 0) + gatewayFeeRefundCents,
      platformFeeRefundCents: (processed._sum.platformFeeRefundCents ?? 0) + platformFeeRefundCents,
    }),
    isFullRefund: true,
    transactionOccurredAt: transaction.occurredAt,
    occurredAt: input.now,
    settlementMonthKey: monthKey,
  });
  await applyPostRefundInTransaction(tx, {
    transaction: { id: transaction.id, vendorId: transaction.vendorId },
    eventType: "refunded",
    trustedCheckoutMetadata: transaction.metadata,
    occurredAt: input.now,
  });

  const booking = { refundRecordId: refund.id, refundAmountCents, gatewayFeeRefundCents, platformFeeRefundCents, monthKey };
  // A9-01 review MINOR-4: the payment's own audit trail shows this refund, like
  // the platform PayUni refund's `refund_payment_transaction` row.
  await tx.auditLog.create({
    data: {
      vendorId: transaction.vendorId,
      actorId: input.actor.actorId,
      actorLabel: input.actor.actorLabel,
      action: OVERSOLD_PROVIDER_REFUND_AUDIT_ACTION,
      targetType: "PaymentTransaction",
      targetId: transaction.id,
      before: auditSnapshot(transactionAuditFields(transaction)),
      after: auditSnapshot({
        ...transactionAuditFields({ ...transaction, status: "refunded", refundedAmountCents: transaction.grossAmountCents }),
        source: "oversold_refunded_at_provider_close",
        providerRefund: booking,
        closeNote: input.actor.note,
      }),
      ipAddress: input.actor.ipAddress,
      userAgent: input.actor.userAgent,
    },
  });

  return {
    status: "booked",
    booking,
    postRefund: {
      vendorId: transaction.vendorId,
      paymentTransactionId: transaction.id,
      eventType: "refunded",
      occurredAt: input.now,
      refundAmountCents,
      previousRefundedAmountCents: transaction.refundedAmountCents,
      commerceOrderRefund: accounting.commerceOrderRefund,
    },
  };
}
