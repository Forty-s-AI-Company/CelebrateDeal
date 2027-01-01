import { applyPlatformBillingRefund, platformBillingRefundAudit, repairPlatformBillingRefund } from "@/lib/platform-billing-refund";
import { applyPlatformSubscriptionRefundProjection } from "@/lib/platform-subscription-refund";
import { alertDuePlanResult, type PlanScheduleAlert } from "@/lib/scheduled-plan-change";
import { createHash } from "node:crypto";
import { Prisma, type PaymentTransaction, type PrismaClient, type RefundRecord } from "@prisma/client";
import {
  applyPaymentRefundAccounting,
  calculateNetReferenceAmountCents,
} from "@/lib/payment-refund-accounting";
import type { PaymentQueryResult } from "@/lib/payment-providers/types";
import {
  applyPostRefundAfterCommit,
  applyPostRefundInTransaction,
  postRefundEventType,
} from "@/lib/payment-post-refund";
import { refundSettlementMonthKey } from "@/lib/settlement-period";

export type RefundReconciliationDisposition = "reconciled" | "already_reconciled";

export type RefundReconciliationResult = {
  disposition: RefundReconciliationDisposition;
  transactionId: string;
  processedRefundRecordCount: number;
  refundedAmountCents: number;
};

export class PayUniRefundReconciliationError extends Error {
  constructor(public readonly reason:
    | "provider_mismatch"
    | "transaction_not_found"
    | "unsupported_status"
    | "provider_amount_mismatch"
    | "provider_ref_mismatch"
    | "local_amount_mismatch"
    | "local_state_ambiguous") {
    super("PayUni refund reconciliation failed.");
  }
}

export type RefundReconciliationActor = {
  id: string;
  label: string;
};

export function validatePayUniRefundSnapshot(
  transaction: Pick<PaymentTransaction, "providerName" | "providerTradeNo" | "orderNumber" | "grossAmountCents">,
  snapshot: PaymentQueryResult,
) {
  if (transaction.providerName !== "payuni") {
    throw new PayUniRefundReconciliationError("provider_mismatch");
  }
  if (!transaction.providerTradeNo || snapshot.providerTradeNo !== transaction.providerTradeNo) {
    throw new PayUniRefundReconciliationError("provider_ref_mismatch");
  }
  if (!transaction.orderNumber || snapshot.orderNumber !== transaction.orderNumber) {
    throw new PayUniRefundReconciliationError("provider_ref_mismatch");
  }
  if (snapshot.grossAmountCents !== transaction.grossAmountCents) {
    throw new PayUniRefundReconciliationError("provider_amount_mismatch");
  }
  const isFullRefund = snapshot.status === "refunded"
    && snapshot.refundedAmountCents === snapshot.grossAmountCents
    && snapshot.remainingRefundableAmountCents === 0;
  const isPartialRefund = snapshot.status === "partially_refunded"
    && snapshot.refundedAmountCents > 0
    && snapshot.refundedAmountCents < snapshot.grossAmountCents
    && snapshot.remainingRefundableAmountCents === snapshot.grossAmountCents - snapshot.refundedAmountCents;
  const isPaid = snapshot.status === "paid"
    && snapshot.refundedAmountCents === 0
    && snapshot.remainingRefundableAmountCents === snapshot.grossAmountCents;
  if (!isFullRefund && !isPartialRefund && !isPaid) {
    throw new PayUniRefundReconciliationError("unsupported_status");
  }
}

type ReconciliationDb = Pick<PrismaClient,
  | "paymentTransaction" | "refundRecord" | "auditLog" | "$transaction"
  | "commerceOrder" | "electronicInvoice" | "electronicInvoiceAllowance">;

type TransactionRow = Pick<PaymentTransaction,
  "id" | "vendorId" | "providerName" | "providerTradeNo" | "orderNumber" | "grossAmountCents" | "netAmountCents" | "refundedAmountCents" | "status" | "refundReason" | "refundedAt" | "occurredAt" | "paymentMode" | "metadata"
>;

type RefundRow = Pick<RefundRecord, "id" | "refundAmountCents" | "status" | "providerEventId">;

function isRequestReservationId(value: string | null): value is string {
  return typeof value === "string" && /^request:[a-f0-9]{32}$/.test(value);
}

function isAmbiguousReservationId(value: string | null): value is string {
  return typeof value === "string" && /^ambiguous:[a-f0-9]{32}$/.test(value);
}

/** `request:` (in flight / completion pending) or `ambiguous:` reservation ids. */
export function isRefundReservationId(value: string | null): value is string {
  return isRequestReservationId(value) || isAmbiguousReservationId(value);
}

function reconciliationEventId(providerTradeNo: string, refundRecordId: string, requestReservationId: string) {
  // PayUni's query snapshot is cumulative and does not expose a stable
  // provider-side ID for each refund. Bind the durable event identity to the
  // locally reserved refund instead, so two legitimate partial refunds on the
  // same trade remain distinct while a retry of either reservation is stable.
  const identity = `${providerTradeNo}\u0000${refundRecordId}\u0000${requestReservationId}`;
  return `reconcile:payuni:${createHash("sha256").update(identity, "utf8").digest("hex")}`;
}

export async function reconcilePayUniRefund(input: {
  db: ReconciliationDb;
  transactionId: string;
  providerSnapshot: PaymentQueryResult;
  actor: RefundReconciliationActor;
  now?: Date;
}): Promise<RefundReconciliationResult> {
  // A22-03: alerted after the commit.
  const planAlerts: PlanScheduleAlert[] = [];
  const outcome = await input.db.$transaction(async (tx) => {
    planAlerts.length = 0;
    const transaction = await tx.paymentTransaction.findUnique({ where: { id: input.transactionId } }) as TransactionRow | null;
    if (!transaction) throw new PayUniRefundReconciliationError("transaction_not_found");
    validatePayUniRefundSnapshot(transaction, input.providerSnapshot);

    const pending = await tx.refundRecord.findMany({
      where: { paymentTransactionId: transaction.id, status: "pending" },
      orderBy: { createdAt: "asc" },
      select: { id: true, refundAmountCents: true, status: true, providerEventId: true },
    }) as RefundRow[];
    const records = await tx.refundRecord.aggregate({
      where: { paymentTransactionId: transaction.id, status: { in: ["pending", "processed"] } },
      _sum: { refundAmountCents: true, gatewayFeeRefundCents: true, platformFeeRefundCents: true },
    });
    const reservedAmountCents = records._sum.refundAmountCents ?? 0;
    const pendingAmountCents = pending.reduce((sum, refund) => sum + refund.refundAmountCents, 0);
    const processedAmountCents = reservedAmountCents - pendingAmountCents;

    if (
      pending.length === 0
      && (transaction.status === "refunded" || transaction.status === "partially_refunded")
      && processedAmountCents === transaction.refundedAmountCents
      && transaction.refundedAmountCents === input.providerSnapshot.refundedAmountCents
      && reservedAmountCents === input.providerSnapshot.refundedAmountCents
    ) {
      // Historical refunds can have a complete ledger but no entitlement projection.
      // Repair inside this same transaction; replay never creates another refund.
      await applyPlatformSubscriptionRefundProjection(tx, transaction, input.now ?? new Date(), planAlerts);
      await repairPlatformBillingRefund(tx, transaction, input.now ?? new Date());
      return {
        result: {
          disposition: "already_reconciled",
          transactionId: transaction.id,
          processedRefundRecordCount: 0,
          refundedAmountCents: transaction.refundedAmountCents,
        } satisfies RefundReconciliationResult,
        postRefund: null,
      };
    }
    if (pending.length === 0 && (transaction.status === "refunded" || transaction.status === "partially_refunded")) {
      throw new PayUniRefundReconciliationError("local_amount_mismatch");
    }
    if (transaction.status !== "paid" && transaction.status !== "partially_refunded") {
      throw new PayUniRefundReconciliationError("local_state_ambiguous");
    }
    if (pending.length !== 1 || pendingAmountCents <= 0) {
      throw new PayUniRefundReconciliationError("local_state_ambiguous");
    }
    const pendingRefund = pending[0];
    if (!pendingRefund || !isRefundReservationId(pendingRefund.providerEventId)) {
      throw new PayUniRefundReconciliationError("local_state_ambiguous");
    }
    if (processedAmountCents !== transaction.refundedAmountCents) {
      throw new PayUniRefundReconciliationError("local_amount_mismatch");
    }
    const now = input.now ?? new Date();
    // PayUni's cumulative query may lag a successful close. An unchanged
    // snapshot cannot prove that an ambiguous refund did not happen.
    if (
      input.providerSnapshot.status === transaction.status
      && input.providerSnapshot.refundedAmountCents === transaction.refundedAmountCents
    ) {
      throw new PayUniRefundReconciliationError("local_state_ambiguous");
    }
    if (reservedAmountCents !== input.providerSnapshot.refundedAmountCents) {
      throw new PayUniRefundReconciliationError("local_amount_mismatch");
    }
    if (transaction.refundedAmountCents + pendingAmountCents !== input.providerSnapshot.refundedAmountCents) {
      throw new PayUniRefundReconciliationError("local_amount_mismatch");
    }

    const eventIdentity = reconciliationEventId(
      input.providerSnapshot.providerTradeNo,
      pendingRefund.id,
      pendingRefund.providerEventId,
    );
    // F-039: the month the refund was confirmed, past any locked month.
    const settlementMonthKey = await refundSettlementMonthKey(tx, transaction.vendorId, now);
    await tx.refundRecord.update({
      where: {
        id: pendingRefund.id,
        status: "pending",
        providerEventId: pendingRefund.providerEventId,
      },
      data: {
        status: "processed",
        processedAt: now,
        providerEventId: eventIdentity,
        monthKey: settlementMonthKey,
      },
    });
    const updated = await tx.paymentTransaction.update({
      where: { id: transaction.id },
      data: {
        status: input.providerSnapshot.status,
        refundedAmountCents: input.providerSnapshot.refundedAmountCents,
        refundedAt: now,
      },
    });
    const accounting = await applyPaymentRefundAccounting(tx, {
      vendorId: transaction.vendorId,
      transactionId: transaction.id,
      orderNumber: transaction.orderNumber,
      providerName: transaction.providerName,
      eventIdentity,
      refundRecordId: pendingRefund.id,
      refundAmountCents: pendingAmountCents,
      netReferenceAmountCents: calculateNetReferenceAmountCents({
        netAmountCents: Number.isSafeInteger(transaction.netAmountCents)
          ? transaction.netAmountCents
          : transaction.grossAmountCents,
        refundedAmountCents: updated.refundedAmountCents,
        gatewayFeeRefundCents: records._sum.gatewayFeeRefundCents ?? 0,
        platformFeeRefundCents: records._sum.platformFeeRefundCents ?? 0,
      }),
      isFullRefund: updated.status === "refunded",
      transactionOccurredAt: transaction.occurredAt instanceof Date ? transaction.occurredAt : now,
      occurredAt: now,
      settlementMonthKey,
    });
    const eventType = postRefundEventType(updated.refundedAmountCents, transaction.grossAmountCents);
    // F-045: a reconciled refund gets the same post-refund hook as the
    // webhook and admin PayUni paths.
    await applyPostRefundInTransaction(tx, {
      transaction: updated,
      eventType,
      trustedCheckoutMetadata: transaction.metadata,
      occurredAt: now,
    });
    await applyPlatformSubscriptionRefundProjection(tx, updated, now, planAlerts);
    // A21-03: the referral commission and invoice of a platform payment.
    const billingRefund = await applyPlatformBillingRefund(tx, {
      payment: updated,
      eventIdentity,
      refundAmountCents: pendingAmountCents,
      occurredAt: now,
    });
    await tx.auditLog.create({
      data: {
        vendorId: transaction.vendorId,
        actorId: input.actor.id,
        actorLabel: input.actor.label,
        action: "reconcile_payuni_refund",
        targetType: "PaymentTransaction",
        targetId: transaction.id,
        before: {
          status: transaction.status,
          refundedAmountCents: transaction.refundedAmountCents,
          pendingRefundRecordCount: pending.length,
        } satisfies Prisma.InputJsonValue,
        after: {
          status: updated.status,
          refundedAmountCents: updated.refundedAmountCents,
          processedRefundRecordCount: pending.length,
          ...platformBillingRefundAudit(billingRefund),
        } satisfies Prisma.InputJsonValue,
      },
    });

    return {
      result: {
        disposition: "reconciled",
        transactionId: transaction.id,
        processedRefundRecordCount: pending.length,
        refundedAmountCents: updated.refundedAmountCents,
      } satisfies RefundReconciliationResult,
      postRefund: {
        vendorId: transaction.vendorId,
        eventType,
        occurredAt: now,
        refundAmountCents: pendingAmountCents,
        previousRefundedAmountCents: transaction.refundedAmountCents,
        commerceOrderRefund: accounting.commerceOrderRefund,
      },
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

  planAlerts.forEach(alertDuePlanResult);
  if (outcome.postRefund) {
    await applyPostRefundAfterCommit(input.db, { ...outcome.postRefund, paymentTransactionId: outcome.result.transactionId });
  }
  return outcome.result;
}
