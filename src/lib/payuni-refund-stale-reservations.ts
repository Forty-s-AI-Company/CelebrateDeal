import type { PrismaClient } from "@prisma/client";

import { getDb } from "@/lib/db";
import { captureOperationalError } from "@/lib/monitoring";
import { refundCompletionReconciliationEventId } from "@/lib/payment-webhook-manual-reconciliation";

/**
 * A8-03 (recheck r-2): a neutral warning for a platform PayUni refund whose
 * `request:` reservation is still pending long after it was sent.
 *
 * That happens when the request stopped while waiting for PayUni or before the
 * completion was booked (a platform timeout or crash): no completion failure
 * was recorded, so there is no A8 item and no alert. The result is unknown —
 * PayUni may or may not have refunded — so this only says "look it up on the
 * refund reconciliation page"; it never creates a reconciliation event or
 * changes any record.
 *
 * Runs from the payment-reconcile job (every 5 minutes). Each reservation is
 * reported only while its age is inside a fixed window, i.e. a few times and
 * then never again, without storing anything. Reservations whose completion
 * failure is already on the A8 queue had their own error alert and are
 * skipped. `ambiguous:` reservations are a known, surfaced state and are not
 * included.
 */
export const STALE_REFUND_RESERVATION_MINUTES = 30;
export const STALE_REFUND_RESERVATION_ALERT_WINDOW_MINUTES = 15;
const STALE_REFUND_RESERVATION_SCAN_LIMIT = 50;
const MINUTE_MS = 60_000;

type StaleReservationDb = Pick<PrismaClient, "refundRecord" | "webhookEvent">;

export async function alertStalePayUniRefundReservations(options: { db?: StaleReservationDb; now?: Date } = {}) {
  const db = options.db ?? getDb();
  const now = options.now ?? new Date();
  const newest = new Date(now.getTime() - STALE_REFUND_RESERVATION_MINUTES * MINUTE_MS);
  const oldest = new Date(newest.getTime() - STALE_REFUND_RESERVATION_ALERT_WINDOW_MINUTES * MINUTE_MS);
  const stale = await db.refundRecord.findMany({
    where: { status: "pending", providerEventId: { startsWith: "request:" }, createdAt: { gte: oldest, lt: newest } },
    orderBy: { createdAt: "asc" },
    take: STALE_REFUND_RESERVATION_SCAN_LIMIT,
    select: { id: true },
  });
  if (stale.length === 0) return { alerted: 0 };

  const recorded = new Set((await db.webhookEvent.findMany({
    where: { provider: "payuni", eventId: { in: stale.map((reservation) => refundCompletionReconciliationEventId(reservation.id)) } },
    select: { eventId: true },
  })).map((event) => event.eventId));

  let alerted = 0;
  for (const reservation of stale) {
    if (recorded.has(refundCompletionReconciliationEventId(reservation.id))) continue;
    try {
      captureOperationalError(new Error("PayUni refund reservation still in flight; result unknown"), {
        source: "payuni_refund",
        operation: "refund_reservation_stale",
        provider: "payuni",
        status: "result_unknown",
        refundRecordId: reservation.id,
      }, { level: "warning", fingerprint: ["payuni-refund-reservation-stale"] });
      alerted += 1;
    } catch {
      // An alert transport failure never fails the job.
    }
  }
  return { alerted };
}
