import { beforeEach, describe, expect, it, vi } from "vitest";

const providerMocks = vi.hoisted(() => ({
  getPaymentProvider: vi.fn(),
  refundPayment: vi.fn(),
  captureOperationalError: vi.fn(),
  applyPostRefundAfterCommit: vi.fn(),
}));

vi.mock("@/lib/payment-providers", () => ({
  getPaymentProvider: providerMocks.getPaymentProvider,
}));
vi.mock("@/lib/monitoring", () => ({
  captureOperationalError: providerMocks.captureOperationalError,
}));
vi.mock("@/lib/payment-post-refund", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payment-post-refund")>()),
  applyPostRefundAfterCommit: providerMocks.applyPostRefundAfterCommit,
}));

import { Prisma } from "@prisma/client";
import { RefundProviderError } from "@/lib/payment-providers/types";
import { recordPayUniRefundCompletionFailure } from "@/lib/payuni-refund-completion-failure";
import { executePayUniRefund } from "@/lib/payuni-refund-execution";
import { PayUniRefundIneligibleError } from "@/lib/payuni-refund-eligibility";

const input = {
  vendorId: "synthetic-vendor",
  transactionId: "synthetic-transaction",
  refundAmountCents: 100,
  gatewayFeeRefundCents: 0,
  platformFeeRefundCents: 0,
  reason: "synthetic",
  actor: { id: "synthetic-actor", label: "synthetic" },
};

const reservedTransaction = {
  id: "synthetic-transaction",
  vendorId: "synthetic-vendor",
  orderNumber: "SYNTHETIC-ORDER",
  providerTradeNo: "SYNTHETIC-TRADE",
};

function prismaError(code: string) {
  return Object.assign(new Error(`synthetic ${code}`), { code });
}

/**
 * A database double. `$transaction` never runs its callback: each call
 * resolves or rejects with the next scripted outcome, so the reservation and
 * completion transactions can be driven one by one.
 */
function fakeDb(options: {
  transactions: Array<{ resolve: unknown } | { reject: unknown }>;
  stillPending?: boolean;
  eventWriteError?: unknown;
}) {
  const $transaction = vi.fn();
  for (const outcome of options.transactions) {
    if ("resolve" in outcome) $transaction.mockResolvedValueOnce(outcome.resolve);
    else $transaction.mockRejectedValueOnce(outcome.reject);
  }
  const mocks = {
    $transaction,
    refundRecord: {
      update: vi.fn().mockResolvedValue({}),
      findFirst: vi.fn().mockResolvedValue(options.stillPending === false ? null : { id: "synthetic-refund" }),
    },
    webhookEvent: {
      createMany: options.eventWriteError
        ? vi.fn().mockRejectedValue(options.eventWriteError)
        : vi.fn().mockResolvedValue({ count: 1 }),
      findUnique: vi.fn().mockResolvedValue({ id: "synthetic-event" }),
    },
  };
  return { mocks, db: mocks as never };
}

const reservation = { resolve: { transaction: reservedTransaction, refundId: "synthetic-refund" } };

/** A17 MINOR-3: a deadlock as Prisma may surface it, without the P2034 mapping. */
function deadlockError(kind: "unknown" | "raw") {
  return kind === "unknown"
    ? new Prisma.PrismaClientUnknownRequestError("ConnectorError: deadlock detected (40P01)", { clientVersion: "synthetic" })
    : new Prisma.PrismaClientKnownRequestError("Raw query failed. Code: `40P01`. Message: `deadlock detected`", { code: "P2010", clientVersion: "synthetic", meta: { code: "40P01" } });
}

const completedBooking = {
  resolve: {
    transaction: { ...reservedTransaction, status: "partially_refunded", refundedAmountCents: 100 },
    eventType: "refund.partial",
    occurredAt: new Date("2026-12-23T00:00:00.000Z"),
    previousRefundedAmountCents: 0,
    commerceOrderRefund: null,
  },
};

beforeEach(() => {
  providerMocks.getPaymentProvider.mockReset();
  providerMocks.refundPayment.mockReset();
  providerMocks.captureOperationalError.mockReset();
  providerMocks.applyPostRefundAfterCommit.mockReset().mockResolvedValue(undefined);
  providerMocks.getPaymentProvider.mockReturnValue({ refundPayment: providerMocks.refundPayment });
  providerMocks.refundPayment.mockResolvedValue({ providerEventId: "SYNTHETIC-REFUND-NO" });
});

describe("PayUni refund amount boundary", () => {
  it.each([
    { refundAmountCents: -100 },
    { refundAmountCents: 50.5 },
    { refundAmountCents: Number.MAX_SAFE_INTEGER + 1 },
    { gatewayFeeRefundCents: -1 },
    { gatewayFeeRefundCents: 0.5 },
    { platformFeeRefundCents: -1 },
    { platformFeeRefundCents: Number.POSITIVE_INFINITY },
  ])("rejects invalid money before a provider call or reservation: %j", async (override) => {
    const transaction = vi.fn();

    const result = await executePayUniRefund({
      db: { $transaction: transaction } as never,
      ...input,
      ...override,
    });

    expect(result).toEqual({ disposition: "validation_failed", reason: "invalid_amount" });
    expect(providerMocks.getPaymentProvider).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe("PayUni refund reservation conflicts (A8-03 review n-3)", () => {
  it("re-checks after a serialization conflict and returns the fixed reason it then finds, without calling PayUni", async () => {
    const { mocks, db } = fakeDb({ transactions: [
      { reject: prismaError("P2034") },
      { reject: prismaError("P2034") },
      { reject: new PayUniRefundIneligibleError("refund_in_progress") },
    ] });

    await expect(executePayUniRefund({ db, ...input })).resolves.toEqual({ disposition: "validation_failed", reason: "refund_in_progress" });

    expect(mocks.$transaction).toHaveBeenCalledTimes(3);
    expect(providerMocks.refundPayment).not.toHaveBeenCalled();
  });

  it("sends PayUni exactly one request, for the reservation that finally committed (recheck n-3)", async () => {
    const { mocks, db } = fakeDb({ transactions: [{ reject: prismaError("P2034") }, reservation] });
    providerMocks.refundPayment.mockRejectedValue(new RefundProviderError("network"));

    await expect(executePayUniRefund({ db, ...input })).resolves.toEqual({ disposition: "provider_result_ambiguous", category: "network" });

    // One aborted and one committed reservation; no completion after a provider failure.
    expect(mocks.$transaction).toHaveBeenCalledTimes(2);
    expect(providerMocks.refundPayment).toHaveBeenCalledOnce();
    const { requestId } = providerMocks.refundPayment.mock.calls[0]![0] as { requestId: string };
    expect(requestId).toMatch(/^[0-9a-f]{32}$/);
    // The request PayUni received is the committed reservation's identity.
    expect(mocks.refundRecord.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: "synthetic-refund", vendorId: "synthetic-vendor", status: "pending", providerEventId: `request:${requestId}` },
      data: { providerEventId: `ambiguous:${requestId}` },
    });
  });

  it("gives up after three serialization conflicts with transaction_conflict, without calling PayUni", async () => {
    const { mocks, db } = fakeDb({ transactions: [
      { reject: prismaError("P2034") },
      { reject: prismaError("P2034") },
      { reject: prismaError("P2034") },
    ] });

    await expect(executePayUniRefund({ db, ...input })).resolves.toEqual({ disposition: "validation_failed", reason: "transaction_conflict" });

    expect(mocks.$transaction).toHaveBeenCalledTimes(3);
    expect(providerMocks.refundPayment).not.toHaveBeenCalled();
  });

  it.each(["unknown", "raw"] as const)("retries a deadlock (40P01, %s error) like P2034 and sends PayUni one request", async (kind) => {
    const { mocks, db } = fakeDb({ transactions: [{ reject: deadlockError(kind) }, reservation, completedBooking] });

    await expect(executePayUniRefund({ db, ...input })).resolves.toMatchObject({ disposition: "completed" });

    expect(mocks.$transaction).toHaveBeenCalledTimes(3);
    expect(providerMocks.refundPayment).toHaveBeenCalledOnce();
  });

  it("gives up after three deadlocks with transaction_conflict, without calling PayUni", async () => {
    const { mocks, db } = fakeDb({ transactions: [
      { reject: deadlockError("unknown") },
      { reject: deadlockError("raw") },
      { reject: deadlockError("unknown") },
    ] });

    await expect(executePayUniRefund({ db, ...input })).resolves.toEqual({ disposition: "validation_failed", reason: "transaction_conflict" });

    expect(mocks.$transaction).toHaveBeenCalledTimes(3);
    expect(providerMocks.refundPayment).not.toHaveBeenCalled();
  });

  it("does not retry a missing-row conflict (P2025)", async () => {
    const { mocks, db } = fakeDb({ transactions: [{ reject: prismaError("P2025") }] });

    await expect(executePayUniRefund({ db, ...input })).resolves.toEqual({ disposition: "validation_failed", reason: "transaction_conflict" });

    expect(mocks.$transaction).toHaveBeenCalledTimes(1);
    expect(providerMocks.refundPayment).not.toHaveBeenCalled();
  });
});

describe("PayUni refund provider failure (A8-03 review n-2)", () => {
  it.each([
    ["request_contract", { status: "failed" }, "provider_request_rejected"],
    ["network", { providerEventId: expect.stringMatching(/^ambiguous:[0-9a-f]{32}$/) }, "provider_result_ambiguous"],
  ] as const)("binds the reservation update to the payment's vendor (%s)", async (category, data, disposition) => {
    const { mocks, db } = fakeDb({ transactions: [reservation] });
    providerMocks.refundPayment.mockRejectedValue(new RefundProviderError(category));

    await expect(executePayUniRefund({ db, ...input })).resolves.toEqual({ disposition, category });

    expect(mocks.refundRecord.update).toHaveBeenCalledWith({
      where: {
        id: "synthetic-refund",
        vendorId: "synthetic-vendor",
        status: "pending",
        providerEventId: expect.stringMatching(/^request:[0-9a-f]{32}$/),
      },
      data,
    });
  });
});

describe("PayUni refunded but the completion could not book it (A8-03 review m-4)", () => {
  it("retries a serialization conflict three times, then records a transaction_conflict reconciliation item and alert", async () => {
    const { mocks, db } = fakeDb({ transactions: [
      reservation,
      { reject: prismaError("P2034") },
      { reject: prismaError("P2034") },
      { reject: prismaError("P2034") },
    ] });

    await expect(executePayUniRefund({ db, ...input })).resolves.toEqual({ disposition: "completion_pending_reconciliation" });

    expect(providerMocks.refundPayment).toHaveBeenCalledTimes(1);
    expect(mocks.$transaction).toHaveBeenCalledTimes(4);
    expect(mocks.webhookEvent.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({
        provider: "payuni",
        eventId: "manual:refund-completion:synthetic-refund",
        vendorId: "synthetic-vendor",
        status: "needs_manual_reconciliation",
        payload: { reconciliation: expect.objectContaining({ failure: "transaction_conflict", refundRecordId: "synthetic-refund" }) },
      })],
      skipDuplicates: true,
    });
    expect(providerMocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), {
      source: "payuni_refund",
      operation: "refund_completed_at_provider_not_booked",
      provider: "payuni",
      status: "transaction_conflict",
      refundRecordId: "synthetic-refund",
      webhookEventId: "synthetic-event",
    }, { level: "error", fingerprint: ["payuni-refund-completion-failed", "transaction_conflict"] });
  });

  it.each(["unknown", "raw"] as const)("re-runs the whole completion after a deadlock (40P01, %s error) without calling PayUni again", async (kind) => {
    const { mocks, db } = fakeDb({ transactions: [reservation, { reject: deadlockError(kind) }, completedBooking] });

    await expect(executePayUniRefund({ db, ...input })).resolves.toEqual({
      disposition: "completed",
      transaction: completedBooking.resolve.transaction,
    });

    // One reservation, one aborted and one committed completion; PayUni once.
    expect(mocks.$transaction).toHaveBeenCalledTimes(3);
    expect(providerMocks.refundPayment).toHaveBeenCalledOnce();
    expect(providerMocks.applyPostRefundAfterCommit).toHaveBeenCalledOnce();
    expect(mocks.webhookEvent.createMany).not.toHaveBeenCalled();
    expect(providerMocks.captureOperationalError).not.toHaveBeenCalled();
  });

  it("records the same transaction_conflict reconciliation item after three deadlocks as after three P2034s", async () => {
    const { mocks, db } = fakeDb({ transactions: [
      reservation,
      { reject: deadlockError("unknown") },
      { reject: deadlockError("raw") },
      { reject: deadlockError("unknown") },
    ] });

    await expect(executePayUniRefund({ db, ...input })).resolves.toEqual({ disposition: "completion_pending_reconciliation" });

    expect(providerMocks.refundPayment).toHaveBeenCalledTimes(1);
    expect(mocks.$transaction).toHaveBeenCalledTimes(4);
    expect(providerMocks.applyPostRefundAfterCommit).not.toHaveBeenCalled();
    expect(mocks.webhookEvent.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({
        eventId: "manual:refund-completion:synthetic-refund",
        payload: { reconciliation: expect.objectContaining({ failure: "transaction_conflict", refundRecordId: "synthetic-refund" }) },
      })],
      skipDuplicates: true,
    });
    expect(providerMocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      status: "transaction_conflict",
      refundRecordId: "synthetic-refund",
    }), { level: "error", fingerprint: ["payuni-refund-completion-failed", "transaction_conflict"] });
  });

  it("does not retry an unrelated database error during completion", async () => {
    const { mocks, db } = fakeDb({ transactions: [
      reservation,
      { reject: new Prisma.PrismaClientUnknownRequestError("synthetic connector failure", { clientVersion: "synthetic" }) },
    ] });

    await expect(executePayUniRefund({ db, ...input })).resolves.toEqual({ disposition: "completion_pending_reconciliation" });

    expect(mocks.$transaction).toHaveBeenCalledTimes(2);
    expect(providerMocks.refundPayment).toHaveBeenCalledOnce();
    expect(mocks.webhookEvent.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ payload: { reconciliation: expect.objectContaining({ failure: "unexpected" }) } })],
      skipDuplicates: true,
    });
  });

  it("still answers completion_pending_reconciliation and alerts with the refund id when the reconciliation item cannot be written", async () => {
    const { mocks, db } = fakeDb({
      transactions: [reservation, { reject: new PayUniRefundIneligibleError("order_not_refundable") }],
      eventWriteError: new Error("synthetic database outage"),
    });

    await expect(executePayUniRefund({ db, ...input })).resolves.toEqual({ disposition: "completion_pending_reconciliation" });

    expect(mocks.webhookEvent.createMany).toHaveBeenCalledTimes(1);
    expect(mocks.webhookEvent.findUnique).not.toHaveBeenCalled();
    expect(providerMocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), {
      source: "payuni_refund",
      operation: "refund_completed_at_provider_not_booked",
      provider: "payuni",
      status: "order_not_refundable",
      refundRecordId: "synthetic-refund",
    }, expect.anything());
  });

  it("still answers completion_pending_reconciliation when the alert transport fails as well", async () => {
    const { db } = fakeDb({
      transactions: [reservation, { reject: new Error("synthetic unexpected") }],
      eventWriteError: new Error("synthetic database outage"),
    });
    providerMocks.captureOperationalError.mockImplementation(() => { throw new Error("synthetic alert outage"); });

    await expect(executePayUniRefund({ db, ...input })).resolves.toEqual({ disposition: "completion_pending_reconciliation" });
    expect(providerMocks.captureOperationalError).toHaveBeenCalledTimes(1);
  });

  it("writes no item and no alert when another path already booked or released the reservation", async () => {
    const { mocks, db } = fakeDb({
      transactions: [reservation, { reject: prismaError("P2025") }],
      stillPending: false,
    });

    await expect(executePayUniRefund({ db, ...input })).resolves.toEqual({ disposition: "completion_pending_reconciliation" });

    expect(mocks.refundRecord.findFirst).toHaveBeenCalledWith({
      where: { id: "synthetic-refund", vendorId: "synthetic-vendor", paymentTransactionId: "synthetic-transaction", status: "pending" },
      select: { id: true },
    });
    expect(mocks.webhookEvent.createMany).not.toHaveBeenCalled();
    expect(providerMocks.captureOperationalError).not.toHaveBeenCalled();
  });
});

describe("recordPayUniRefundCompletionFailure", () => {
  it("reports recorded: false and still alerts when the pending check itself fails", async () => {
    const { mocks, db } = fakeDb({ transactions: [] });
    mocks.refundRecord.findFirst.mockRejectedValue(new Error("synthetic database outage"));

    await expect(recordPayUniRefundCompletionFailure(db, {
      vendorId: "synthetic-vendor",
      transaction: reservedTransaction,
      refundRecordId: "synthetic-refund",
      refundAmountCents: 100,
      error: new Error("payuni_refund_event_already_booked"),
    })).resolves.toEqual({ recorded: false, failure: "provider_event_already_booked", webhookEventId: null });

    expect(mocks.webhookEvent.createMany).not.toHaveBeenCalled();
    expect(providerMocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      status: "provider_event_already_booked",
      refundRecordId: "synthetic-refund",
    }), expect.anything());
  });
});
