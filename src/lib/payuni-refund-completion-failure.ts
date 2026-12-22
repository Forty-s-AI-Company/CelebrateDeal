import type { PaymentTransaction, Prisma, PrismaClient } from "@prisma/client";

import { captureOperationalError } from "@/lib/monitoring";
import {
  MANUAL_RECONCILIATION_EVENT_TYPE,
  MANUAL_RECONCILIATION_STATUS,
  refundCompletionReconciliationEventId,
  REFUND_COMPLETION_RECONCILIATION_REASON,
} from "@/lib/payment-webhook-manual-reconciliation";
import { PayUniRefundIneligibleError } from "@/lib/payuni-refund-eligibility";
import { isTransientTransactionConflict } from "@/lib/serializable-retry";

/**
 * A8-03: PayUni accepted a refund, but booking it failed (a rule changed
 * between the pre-provider check and the completion, a repeated provider
 * refund serial, or exhausted transaction conflicts). The money has left;
 * the system must not lose track of it.
 *
 * - The `pending` RefundRecord reservation stays: it blocks every further
 *   refund of the payment, is listed under "refunds in progress", and is the
 *   input of the existing PayUni refund reconciliation.
 * - One `needs_manual_reconciliation` WebhookEvent per reservation
 *   (`manual:refund-completion:<RefundRecord id>`, server ids only) puts it on
 *   the A8 manual reconciliation queue, bound to the payment's vendor.
 * - One operational alert with allowlisted, PII-free context.
 *
 * Nothing here throws: the caller has already returned the refund as
 * "pending reconciliation", and a failing alert or queue write must not hide
 * that answer (the pending reservation remains either way).
 */
export type PayUniRefundCompletionFailure =
  | PayUniRefundIneligibleError["reason"]
  | "provider_event_already_booked"
  | "transaction_conflict"
  | "unexpected";

function completionFailure(error: unknown): PayUniRefundCompletionFailure {
  if (error instanceof PayUniRefundIneligibleError) return error.reason;
  if (error instanceof Error && error.message === "payuni_refund_event_already_booked") return "provider_event_already_booked";
  if (typeof error === "object" && error !== null && "code" in error
    && (error.code === "P2025" || error.code === "P2034")) return "transaction_conflict";
  // A17 MINOR-3: exhausted 40001 / 40P01 retries are the same conflict as P2034.
  if (isTransientTransactionConflict(error)) return "transaction_conflict";
  return "unexpected";
}

type FailureDb = Pick<PrismaClient, "refundRecord" | "webhookEvent">;

export async function recordPayUniRefundCompletionFailure(
  db: FailureDb,
  input: {
    vendorId: string;
    transaction: Pick<PaymentTransaction, "id" | "orderNumber" | "providerTradeNo">;
    refundRecordId: string;
    refundAmountCents: number;
    error: unknown;
  },
) {
  const failure = completionFailure(input.error);
  let webhookEventId: string | null = null;
  try {
    // A reservation that another path (the refund reconciliation) has
    // already booked or released needs no reconciliation item.
    const stillPending = await db.refundRecord.findFirst({
      where: { id: input.refundRecordId, vendorId: input.vendorId, paymentTransactionId: input.transaction.id, status: "pending" },
      select: { id: true },
    });
    if (!stillPending) return { recorded: false, failure, webhookEventId: null };
    const eventId = refundCompletionReconciliationEventId(input.refundRecordId);
    await db.webhookEvent.createMany({
      data: [{
        provider: "payuni",
        eventId,
        eventType: MANUAL_RECONCILIATION_EVENT_TYPE,
        vendorId: input.vendorId,
        status: MANUAL_RECONCILIATION_STATUS,
        maxRetries: 0,
        errorMessage: `Manual reconciliation required: ${REFUND_COMPLETION_RECONCILIATION_REASON} (${failure})`,
        payload: {
          reconciliation: {
            reason: REFUND_COMPLETION_RECONCILIATION_REASON,
            failure,
            orderNumber: input.transaction.orderNumber,
            providerTradeNo: input.transaction.providerTradeNo,
            matchedTransaction: input.transaction.id,
            refundRecordId: input.refundRecordId,
            refundAmountCents: input.refundAmountCents,
          },
        } satisfies Prisma.InputJsonObject,
      }],
      skipDuplicates: true,
    });
    const event = await db.webhookEvent.findUnique({
      where: { provider_eventId: { provider: "payuni", eventId } },
      select: { id: true },
    });
    webhookEventId = event?.id ?? null;
  } catch {
    // The pending reservation still records the refund; the alert below still fires.
  }
  try {
    captureOperationalError(new Error("PayUni refund completed at the provider but not booked"), {
      source: "payuni_refund",
      operation: REFUND_COMPLETION_RECONCILIATION_REASON,
      provider: "payuni",
      status: failure,
      refundRecordId: input.refundRecordId,
      ...(webhookEventId ? { webhookEventId } : {}),
    }, { level: "error", fingerprint: ["payuni-refund-completion-failed", failure] });
  } catch {
    // An alert transport failure never changes the refund answer.
  }
  return { recorded: webhookEventId !== null, failure, webhookEventId };
}
