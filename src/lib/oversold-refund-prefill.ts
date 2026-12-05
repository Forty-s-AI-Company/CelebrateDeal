import type { PrismaClient } from "@prisma/client";
import {
  MANUAL_RECONCILIATION_STATUS,
  oversoldReconciliationEventId,
} from "@/lib/payment-webhook-manual-reconciliation";

/**
 * A7 PR ③ review M-1 (2026-12-05, decided by the main session for the owner):
 * an oversold payment was never a sale, so the merchant bears no fee. Its
 * refund returns the whole remaining amount and the whole remaining gateway
 * and platform fees to the merchant (the platform absorbs the provider's fee).
 *
 * These are only form defaults, computed from the server's payment record and
 * its processed refunds; `refundPaymentTransactionAction` still re-reads the
 * payment and validates every posted amount against it.
 */
export type RefundFormDefaults = {
  /** Whole NT$ (the action accepts whole yuan only). */
  refundAmount?: string;
  /** NT$ with up to two decimals. */
  gatewayFeeRefund?: string;
  platformFeeRefund?: string;
};

export type OversoldRefundPayment = {
  id: string;
  vendorId: string;
  grossAmountCents: number;
  refundedAmountCents: number;
  gatewayFeeCents: number;
  platformFeeCents: number;
};

function yuanField(cents: number) {
  const amount = Math.max(0, cents);
  return amount % 100 === 0 ? String(amount / 100) : (amount / 100).toFixed(2);
}

export function oversoldRefundDefaults(
  payment: Omit<OversoldRefundPayment, "id" | "vendorId">,
  refundedFees: { gatewayFeeRefundCents: number; platformFeeRefundCents: number },
): RefundFormDefaults {
  const remainingCents = payment.grossAmountCents - payment.refundedAmountCents;
  return {
    refundAmount: remainingCents > 0 && remainingCents % 100 === 0 ? String(remainingCents / 100) : undefined,
    gatewayFeeRefund: yuanField(payment.gatewayFeeCents - refundedFees.gatewayFeeRefundCents),
    platformFeeRefund: yuanField(payment.platformFeeCents - refundedFees.platformFeeRefundCents),
  };
}

/**
 * Refund form defaults for the given payments that have an open oversold
 * refund work item of their own vendor; other payments get no entry (their
 * refund form stays empty).
 */
export async function loadOversoldRefundDefaults(
  db: Pick<PrismaClient, "webhookEvent" | "refundRecord">,
  payments: ReadonlyArray<OversoldRefundPayment>,
): Promise<Map<string, RefundFormDefaults>> {
  const defaults = new Map<string, RefundFormDefaults>();
  if (payments.length === 0) return defaults;
  const byVendor = new Map<string, OversoldRefundPayment[]>();
  for (const payment of payments) byVendor.set(payment.vendorId, [...(byVendor.get(payment.vendorId) ?? []), payment]);
  const open = await db.webhookEvent.findMany({
    where: {
      status: MANUAL_RECONCILIATION_STATUS,
      OR: [...byVendor].map(([vendorId, vendorPayments]) => ({
        vendorId,
        eventId: { in: vendorPayments.map((payment) => oversoldReconciliationEventId(payment.id)) },
      })),
    },
    select: { eventId: true },
  });
  const openEventIds = new Set(open.map((event) => event.eventId));
  const oversold = payments.filter((payment) => openEventIds.has(oversoldReconciliationEventId(payment.id)));
  if (oversold.length === 0) return defaults;
  const refunded = await db.refundRecord.groupBy({
    by: ["paymentTransactionId"],
    where: {
      vendorId: { in: [...new Set(oversold.map((payment) => payment.vendorId))] },
      paymentTransactionId: { in: oversold.map((payment) => payment.id) },
      status: "processed",
    },
    _sum: { gatewayFeeRefundCents: true, platformFeeRefundCents: true },
  });
  const feesByPayment = new Map(refunded.map((row) => [row.paymentTransactionId, row._sum]));
  for (const payment of oversold) {
    const fees = feesByPayment.get(payment.id);
    defaults.set(payment.id, oversoldRefundDefaults(payment, {
      gatewayFeeRefundCents: fees?.gatewayFeeRefundCents ?? 0,
      platformFeeRefundCents: fees?.platformFeeRefundCents ?? 0,
    }));
  }
  return defaults;
}
