import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// A8-03 (recheck r-2) against PostgreSQL: a platform PayUni refund whose
// `request:` reservation is still pending 30 minutes after it was sent gets a
// neutral "result unknown" warning a few times, and nothing is written. Only
// monitoring is a spy; all rows are synthetic in the disposable database.
const spies = vi.hoisted(() => ({ captureOperationalError: vi.fn() }));
vi.mock("@/lib/monitoring", async (original) => ({
  ...(await original<typeof import("@/lib/monitoring")>()),
  captureOperationalError: spies.captureOperationalError,
}));

import { getDb } from "@/lib/db";
import { refundCompletionReconciliationEventId } from "@/lib/payment-webhook-manual-reconciliation";
import { alertStalePayUniRefundReservations } from "@/lib/payuni-refund-stale-reservations";

const db = getDb();
const vendorIds: string[] = [];
// A unique minute in 2020 per run: no other suite's (real-clock) reservation,
// nor an earlier run of this file, falls into this run's window.
const NOW = new Date(Date.UTC(2020, 0, 1) + Math.floor(Math.random() * 300_000) * 60_000);
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

async function payment() {
  const key = randomUUID();
  const vendor = await db.vendor.create({ data: { name: "逾時保留", slug: `stale-refund-${key}`, email: `stale-refund-${key}@example.test` } });
  vendorIds.push(vendor.id);
  const transaction = await db.paymentTransaction.create({
    data: {
      vendorId: vendor.id, providerName: "payuni", providerTradeNo: `TRADE-${key.slice(0, 12)}`, orderNumber: `STALE-${key}`,
      grossAmountCents: 10_000, netAmountCents: 10_000, status: "paid",
    },
  });
  return { vendorId: vendor.id, transactionId: transaction.id };
}

async function reservation(owner: { vendorId: string; transactionId: string }, createdAt: Date, providerEventId = `request:${randomUUID().replaceAll("-", "")}`, status = "pending") {
  return db.refundRecord.create({
    data: {
      vendorId: owner.vendorId, paymentTransactionId: owner.transactionId, providerEventId, monthKey: "2026-12",
      refundAmountCents: 1_000, status, createdAt,
    },
  });
}

function alertedIds() {
  return spies.captureOperationalError.mock.calls.map((call) => (call[1] as { refundRecordId: string }).refundRecordId);
}

beforeEach(() => {
  spies.captureOperationalError.mockReset();
});

afterAll(async () => {
  await db.webhookEvent.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.$disconnect();
});

describe("stale PayUni refund reservation warning (A8-03 recheck r-2)", () => {
  it("warns once per in-window request reservation, neutrally, without writing anything", async () => {
    const owner = await payment();
    const inWindow = await reservation(owner, minutesAgo(35));
    const tooRecent = await reservation(owner, minutesAgo(10));
    const alreadyReported = await reservation(owner, minutesAgo(50));
    const ambiguous = await reservation(owner, minutesAgo(35), `ambiguous:${randomUUID().replaceAll("-", "")}`);
    const processed = await reservation(owner, minutesAgo(35), `request:${randomUUID().replaceAll("-", "")}`, "processed");
    const before = await db.refundRecord.findMany({ where: { paymentTransactionId: owner.transactionId }, orderBy: { id: "asc" } });

    await expect(alertStalePayUniRefundReservations({ now: NOW })).resolves.toEqual({ alerted: 1 });

    expect(alertedIds()).toEqual([inWindow.id]);
    expect(alertedIds()).not.toEqual(expect.arrayContaining([tooRecent.id, alreadyReported.id, ambiguous.id, processed.id]));
    expect(spies.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), {
      source: "payuni_refund",
      operation: "refund_reservation_stale",
      provider: "payuni",
      status: "result_unknown",
      refundRecordId: inWindow.id,
    }, { level: "warning", fingerprint: ["payuni-refund-reservation-stale"] });
    expect(await db.refundRecord.findMany({ where: { paymentTransactionId: owner.transactionId }, orderBy: { id: "asc" } })).toEqual(before);
    expect(await db.webhookEvent.count({ where: { vendorId: owner.vendorId } })).toBe(0);
  });

  it("skips a reservation whose completion failure is already on the A8 queue", async () => {
    const owner = await payment();
    const recorded = await reservation(owner, minutesAgo(40));
    await db.webhookEvent.create({
      data: {
        provider: "payuni", eventId: refundCompletionReconciliationEventId(recorded.id), eventType: "manual_reconciliation",
        vendorId: owner.vendorId, status: "needs_manual_reconciliation", maxRetries: 0,
        payload: { reconciliation: { reason: "refund_completed_at_provider_not_booked", refundRecordId: recorded.id } },
      },
    });

    await alertStalePayUniRefundReservations({ now: NOW });

    expect(alertedIds()).not.toContain(recorded.id);
  });
});
