import type { PrismaClient } from "@prisma/client";
import { auditSnapshot } from "@/lib/audit";
import { paymentHeldForManualReconciliation } from "@/lib/payment-webhook-manual-reconciliation";
import { billingPurposeFromMetadata, platformSubscriptionIdFromMetadata } from "@/lib/platform-payment-reconcile";
import { isTransientTransactionConflict, runSerializable } from "@/lib/serializable-retry";

/**
 * A21-02 F-2: closes a plan or invoice checkout the merchant abandoned, after
 * the provider reported that no money was collected. Unlike a buyer order,
 * such a checkout has no stock reservation whose expiry would ever end it, so
 * its payment stayed `pending` and kept the plan's or invoice's checkout key.
 *
 * Shared by the merchant's own retry (platform-payment-retry.ts) and the
 * pending-payment reconciler. The payment becomes `expired`, the state of a
 * checkout without a provider decision: a verified paid callback, or the
 * reconciler, still books money that arrives later (platform-payment-reconcile.ts).
 */
export type UnpaidPlatformPaymentCloseReason = "provider_expired" | "provider_not_found" | "abandoned_unpaid" | "provider_failed" | "reviewed_by_finance";

export const UNPAID_PLATFORM_PAYMENT_CLOSED_AUDIT_ACTION = "platform_payment_closed_unpaid";

type ClosablePayment = { providerName: string; paymentMode: string; metadata: unknown };

/**
 * Whether a payment is a merchant's plan or invoice checkout at PayUni (never
 * a buyer order). None is on a Preview that uses the live PayUni merchant:
 * the staging plan test keeps its own permits (payuni-staging-plan-test.ts).
 */
export function isClosableMerchantCheckout(payment: ClosablePayment) {
  if (process.env.VERCEL_ENV === "preview" && process.env.PAYUNI_ENV === "production") return false;
  const purpose = billingPurposeFromMetadata(payment.metadata);
  return payment.providerName === "payuni" && payment.paymentMode === "platform"
    && (purpose === "platform_subscription_checkout" || purpose === "invoice_payment");
}

/**
 * `closed`: this call closed it. `unchanged`: it is not a pending merchant
 * checkout of this vendor (any more), is held for manual reconciliation, or
 * belongs to an order or a stock reservation; nothing was written.
 */
export async function closeUnpaidPlatformPayment(db: PrismaClient, input: {
  vendorId: string;
  transactionId: string;
  reason: UnpaidPlatformPaymentCloseReason;
  actor: { id?: string; label: string };
}): Promise<"closed" | "unchanged"> {
  return runSerializable(db, async (tx) => {
    const payment = await tx.paymentTransaction.findFirst({
      where: { id: input.transactionId, vendorId: input.vendorId, status: "pending" },
      select: {
        id: true, providerName: true, paymentMode: true, metadata: true,
        primaryCommerceOrder: { select: { id: true } }, inventoryReservation: { select: { id: true } },
      },
    });
    if (!payment || !isClosableMerchantCheckout(payment) || payment.primaryCommerceOrder || payment.inventoryReservation
      || paymentHeldForManualReconciliation(payment.metadata)) return "unchanged" as const;

    const closed = await tx.paymentTransaction.updateMany({
      where: { id: payment.id, vendorId: input.vendorId, status: "pending" },
      data: { status: "expired", checkoutIdempotencyKey: null },
    });
    if (closed.count !== 1) return "unchanged" as const;
    const subscriptionId = platformSubscriptionIdFromMetadata(payment.metadata);
    // A selection already replaced by a later one stays `payment_superseded`.
    if (subscriptionId) {
      await tx.vendorSubscription.updateMany({
        where: { id: subscriptionId, vendorId: input.vendorId, status: "pending_payment" },
        data: { status: "payment_failed" },
      });
    }
    await tx.auditLog.create({
      data: {
        vendorId: input.vendorId,
        actorId: input.actor.id ?? null,
        actorLabel: input.actor.label,
        action: UNPAID_PLATFORM_PAYMENT_CLOSED_AUDIT_ACTION,
        targetType: "PaymentTransaction",
        targetId: payment.id,
        before: auditSnapshot({ status: "pending" }),
        after: auditSnapshot({ status: "expired", reason: input.reason, billingPurpose: billingPurposeFromMetadata(payment.metadata) }),
      },
    });
    return "closed" as const;
  }, { attempts: 5, retryOn: isTransientTransactionConflict });
}
