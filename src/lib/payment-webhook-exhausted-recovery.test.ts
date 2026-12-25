import type { WebhookEvent } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import type { getDb } from "@/lib/db";
import {
  claimExhaustedPaymentWebhookEvent,
  exhaustedPaidRecoveryBlocker,
  findExhaustedPaidRecoveryPaymentStatus,
  isExhaustedPaymentWebhookEvent,
  isPaymentWebhookEventInProgress,
  isRecoverableExhaustedPaidEvent,
  releaseFailedExhaustedRecoveryClaim,
} from "@/lib/payment-webhook-exhausted-recovery";
import type { PaymentWebhookPayloadInput } from "@/lib/payment-webhooks";

// Money audit 2026-12-16 F-5: the pure rules and the conditional claim of the
// exhausted paid-event recovery. The database behaviour (pipeline, races,
// tenants) is covered in payment-pending-reconciliation.db.test.ts.

function event(overrides: Partial<WebhookEvent> = {}): WebhookEvent {
  return {
    id: "event-1", vendorId: null, provider: "payuni", eventId: "TRADE-1:1", eventType: "paid", status: "exhausted",
    payload: { normalized: { orderNumber: "CD-ORDER-1" } }, errorMessage: null, processedAt: null,
    retryCount: 5, maxRetries: 5, nextRetryAt: null, createdAt: new Date(0), updatedAt: new Date(0),
    ...overrides,
  };
}

const payload: PaymentWebhookPayloadInput = {
  provider: "payuni", eventId: "TRADE-1:1", eventType: "paid", orderNumber: "CD-ORDER-1", paymentMode: "platform",
  grossAmountCents: 2_000, gatewayFeeCents: 0, platformFeeCents: 0, refundAmountCents: 0, gatewayFeeRefundCents: 0, platformFeeRefundCents: 0,
};

/** As the recovery reads it: a payment nothing was booked for has no provider trade yet. */
const transaction = {
  id: "transaction-1", vendorId: "vendor-a", providerName: "payuni", providerTradeNo: null, orderNumber: "CD-ORDER-1",
  grossAmountCents: 2_000, currency: "TWD", status: "pending",
};

describe("exhausted paid-event recovery rules (F-5)", () => {
  it.each([
    [{ status: "exhausted", retryCount: 5 }, true],
    [{ status: "failed", retryCount: 5 }, true],
    [{ status: "failed", retryCount: 6 }, true],
    [{ status: "failed", retryCount: 4 }, false],
    [{ status: "retrying", retryCount: 6 }, false],
    [{ status: "processed", retryCount: 5 }, false],
    [{ status: "needs_manual_reconciliation", retryCount: 5 }, false],
  ] as const)("treats %o as exhausted: %s", (overrides, expected) => {
    expect(isExhaustedPaymentWebhookEvent(event(overrides))).toBe(expected);
  });

  it.each([
    ["retrying", true],
    ["exhausted", false],
    ["failed", false],
    ["received", false],
    ["processed", false],
    ["needs_manual_reconciliation", false],
  ] as const)("treats an event in status %s as held by another caller: %s", (status, expected) => {
    expect(isPaymentWebhookEventInProgress(event({ status }))).toBe(expected);
  });

  it("offers recovery only for a provable paid event", () => {
    expect(isRecoverableExhaustedPaidEvent(event())).toBe(true);
    expect(isRecoverableExhaustedPaidEvent(event({ eventType: "refunded" }))).toBe(false);
    expect(isRecoverableExhaustedPaidEvent(event({ eventId: "LEGACY-TRADE" }))).toBe(false);
  });

  it("accepts the paid event of this undecided payment", () => {
    expect(exhaustedPaidRecoveryBlocker(event(), payload, transaction)).toBeNull();
    expect(exhaustedPaidRecoveryBlocker(event({ vendorId: "vendor-a" }), { ...payload, vendorId: "vendor-a", currency: "TWD" }, { ...transaction, status: "expired" })).toBeNull();
  });

  it("accepts the event of another trade than the one already booked (A21-02 F-4)", () => {
    const booked = { ...transaction, status: "paid", providerTradeNo: "TRADE-0" };
    expect(exhaustedPaidRecoveryBlocker(event(), { ...payload, providerTradeNo: "TRADE-1" }, booked)).toBeNull();
  });

  it.each([
    ["not_paid_event", event({ eventType: "failed" }), payload, transaction],
    ["not_exhausted", event({ status: "failed", retryCount: 2 }), payload, transaction],
    ["legacy_unprovable", event({ eventId: "LEGACY" }), { ...payload, eventId: "LEGACY" }, transaction],
    ["event_mismatch", event(), { ...payload, eventId: "TRADE-2:1" }, transaction],
    ["vendor_mismatch", event({ vendorId: "vendor-b" }), payload, transaction],
    ["vendor_mismatch", event(), { ...payload, vendorId: "vendor-b" }, transaction],
    ["transaction_mismatch", event(), payload, { ...transaction, orderNumber: "CD-ORDER-2" }],
    ["transaction_mismatch", event({ payload: { normalized: { orderNumber: "CD-ORDER-2" } } }), payload, transaction],
    ["transaction_mismatch", event(), payload, { ...transaction, providerName: "demo" }],
    ["transaction_not_pending", event(), { ...payload, providerTradeNo: "TRADE-1" }, { ...transaction, status: "paid", providerTradeNo: "TRADE-1" }],
    ["amount_mismatch", event(), { ...payload, grossAmountCents: 2_100 }, transaction],
    ["amount_mismatch", event(), { ...payload, currency: "USD" }, transaction],
  ] as const)("blocks %s", (reason, candidate, candidatePayload, candidateTransaction) => {
    expect(exhaustedPaidRecoveryBlocker(candidate, candidatePayload, candidateTransaction)).toBe(reason);
  });
});

describe("exhausted recovery claim (F-5)", () => {
  function fakeDb(count: number, latest: WebhookEvent | null = null) {
    const updateMany = vi.fn(async () => ({ count }));
    const findUnique = vi.fn(async () => latest);
    return { db: { webhookEvent: { updateMany, findUnique } } as unknown as ReturnType<typeof getDb>, updateMany, findUnique };
  }

  it("claims conditionally on the status and counts read, keeping the event past its limit", async () => {
    const { db, updateMany } = fakeDb(1);

    await expect(claimExhaustedPaymentWebhookEvent(db, event())).resolves.toEqual({
      status: "claimed", event: expect.objectContaining({ status: "retrying", retryCount: 6, maxRetries: 5 }),
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "event-1", status: "exhausted", retryCount: 5, maxRetries: 5 },
      data: { status: "retrying", retryCount: { increment: 1 }, nextRetryAt: null },
    });
  });

  it("reports a lost race as processed or unavailable and never claims an event with retries left", async () => {
    await expect(claimExhaustedPaymentWebhookEvent(fakeDb(0, event({ status: "processed" })).db, event())).resolves.toMatchObject({ status: "processed" });
    await expect(claimExhaustedPaymentWebhookEvent(fakeDb(0, event({ status: "retrying", retryCount: 6 })).db, event())).resolves.toMatchObject({ status: "unavailable" });
    const unclaimable = fakeDb(1);
    await expect(claimExhaustedPaymentWebhookEvent(unclaimable.db, event({ status: "failed", retryCount: 1 }))).resolves.toMatchObject({ status: "unavailable" });
    expect(unclaimable.updateMany).not.toHaveBeenCalled();
  });

  it("reads the payment status for the page by provider and stored order number, and only for a single match (F-5 review n-3)", async () => {
    const findMany = vi.fn(async (): Promise<{ status: string; providerTradeNo?: string }[]> => [{ status: "paid" }]);
    const db = { paymentTransaction: { findMany } } as unknown as ReturnType<typeof getDb>;
    await expect(findExhaustedPaidRecoveryPaymentStatus(db, event())).resolves.toBe("paid");
    expect(findMany).toHaveBeenCalledWith({ where: { providerName: "payuni", orderNumber: "CD-ORDER-1" }, select: { status: true, providerTradeNo: true }, take: 2 });

    // A21-02 F-4: another trade was booked, so this event's own money is still unrecorded.
    const secondTrade = event({ payload: { normalized: { orderNumber: "CD-ORDER-1", providerTradeNo: "SECOND-1" } } });
    findMany.mockResolvedValueOnce([{ status: "paid", providerTradeNo: "FIRST-1" }]);
    await expect(findExhaustedPaidRecoveryPaymentStatus(db, secondTrade)).resolves.toBeNull();
    findMany.mockResolvedValueOnce([{ status: "paid", providerTradeNo: "SECOND-1" }]);
    await expect(findExhaustedPaidRecoveryPaymentStatus(db, secondTrade)).resolves.toBe("paid");

    findMany.mockResolvedValueOnce([{ status: "paid" }, { status: "pending" }]);
    await expect(findExhaustedPaidRecoveryPaymentStatus(db, event())).resolves.toBeNull();
    findMany.mockClear();
    await expect(findExhaustedPaidRecoveryPaymentStatus(db, event({ payload: { normalized: {} } }))).resolves.toBeNull();
    expect(findMany).not.toHaveBeenCalled();
  });

  it("hands a failed attempt back as exhausted only while its own claim holds", async () => {
    const { db, updateMany } = fakeDb(1);
    await releaseFailedExhaustedRecoveryClaim(db, event({ status: "retrying", retryCount: 6 }), "synthetic failure");
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "event-1", status: "retrying", retryCount: 6 },
      data: { status: "exhausted", errorMessage: "synthetic failure", nextRetryAt: null },
    });
  });
});
