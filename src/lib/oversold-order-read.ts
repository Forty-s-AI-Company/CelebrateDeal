import type { PrismaClient } from "@prisma/client";
import { hasOversoldEvent } from "@/lib/oversold-payment-state";
import {
  manualReconciliationCloseResolution,
  MANUAL_RECONCILIATION_RESOLVED_STATUS,
  OVERSOLD_RECONCILIATION_EVENT_PREFIX,
  oversoldReconciliationEventId,
} from "@/lib/payment-webhook-manual-reconciliation";

/**
 * A7 PR ③ review M-2: which oversold payments had their A8 refund work item
 * (`manual:oversold:<payment id>`) closed by platform finance as "refunded in
 * full at the provider". Read from server records only: the event's vendor,
 * id, status and close resolution; never its payload or the payment's
 * metadata. Every lookup is bound to the order's own vendor.
 */
type Db = Pick<PrismaClient, "webhookEvent">;

const CLOSED_AT_PROVIDER_WHERE = {
  status: MANUAL_RECONCILIATION_RESOLVED_STATUS,
  errorMessage: manualReconciliationCloseResolution("refunded_at_provider"),
};

/** Bounded: the merchant filter excludes at most this many closed work items of one vendor. */
const CLOSED_AT_PROVIDER_FILTER_LIMIT = 1_000;

/**
 * The ids of the given orders' primary payments whose oversold work item was
 * closed as refunded at the provider. Orders without the oversold event are
 * not looked up.
 */
export async function oversoldPaymentsClosedAtProvider(
  db: Db,
  orders: ReadonlyArray<{
    vendorId: string;
    status: string;
    primaryPaymentTransactionId: string | null;
    events?: ReadonlyArray<unknown> | null;
  }>,
): Promise<Set<string>> {
  const byVendor = new Map<string, string[]>();
  for (const order of orders) {
    if (!order.primaryPaymentTransactionId || !hasOversoldEvent(order)) continue;
    byVendor.set(order.vendorId, [...(byVendor.get(order.vendorId) ?? []), order.primaryPaymentTransactionId]);
  }
  if (byVendor.size === 0) return new Set();
  const rows = await db.webhookEvent.findMany({
    where: {
      ...CLOSED_AT_PROVIDER_WHERE,
      OR: [...byVendor].map(([vendorId, paymentIds]) => ({
        vendorId,
        eventId: { in: paymentIds.map(oversoldReconciliationEventId) },
      })),
    },
    select: { eventId: true },
  });
  return new Set(rows.map((row) => row.eventId.slice(OVERSOLD_RECONCILIATION_EVENT_PREFIX.length)));
}

/** One vendor's payments whose oversold work item was closed as refunded at the provider (merchant filter). */
export async function vendorOversoldPaymentIdsClosedAtProvider(db: Db, vendorId: string) {
  const rows = await db.webhookEvent.findMany({
    where: { ...CLOSED_AT_PROVIDER_WHERE, vendorId, eventId: { startsWith: OVERSOLD_RECONCILIATION_EVENT_PREFIX } },
    select: { eventId: true },
    orderBy: { createdAt: "desc" },
    take: CLOSED_AT_PROVIDER_FILTER_LIMIT,
  });
  return rows.map((row) => row.eventId.slice(OVERSOLD_RECONCILIATION_EVENT_PREFIX.length));
}
