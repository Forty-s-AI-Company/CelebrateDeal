import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  refundPayment: vi.fn(async (input: { transaction: { providerTradeNo: string | null } }) => ({
    providerEventId: input.transaction.providerTradeNo as string | null,
  })),
  applyPaymentRefundAccounting: vi.fn(async (database: unknown, input: { eventIdentity: string }) => {
    void database;
    void input;
    return {};
  }),
}));

vi.mock("@/lib/payment-providers", () => ({
  getPaymentProvider: () => ({ refundPayment: mocks.refundPayment }),
}));
vi.mock("@/lib/payment-refund-accounting", () => ({
  applyPaymentRefundAccounting: mocks.applyPaymentRefundAccounting,
  calculateNetReferenceAmountCents: () => 0,
}));

import { executePayUniRefund } from "@/lib/payuni-refund-execution";

const db = new PrismaClient();
const suffix = randomBytes(8).toString("hex");
const vendorId = `refund_identity_vendor_${suffix}`;
const transactionId = `refund_identity_tx_${suffix}`;
const tradeNo = `synthetic-trade-${suffix}`;

beforeAll(async () => {
  await db.vendor.create({
    data: {
      id: vendorId,
      name: "Synthetic refund identity vendor",
      slug: `refund-identity-${suffix}`,
      email: `refund-identity-${suffix}@example.test`,
    },
  });
  await db.paymentTransaction.create({
    data: {
      id: transactionId,
      vendorId,
      providerName: "payuni",
      providerTradeNo: tradeNo,
      orderNumber: `synthetic-order-${suffix}`,
      grossAmountCents: 10_000,
      netAmountCents: 10_000,
      status: "paid",
    },
  });
});

afterAll(async () => {
  await db.auditLog.deleteMany({ where: { vendorId } });
  await db.webhookEvent.deleteMany({ where: { vendorId } });
  await db.refundRecord.deleteMany({ where: { paymentTransactionId: transactionId } });
  await db.paymentTransaction.delete({ where: { id: transactionId } });
  await db.vendor.delete({ where: { id: vendorId } });
  await db.$disconnect();
});

describe("PayUni refund accounting identity on disposable PostgreSQL", () => {
  const base = {
    db,
    vendorId,
    transactionId,
    gatewayFeeRefundCents: 0,
    platformFeeRefundCents: 0,
    reason: "synthetic",
    actor: { id: "synthetic-actor", label: "synthetic" },
  };

  it("keeps the local reservation identity when a second refund only repeats the TradeNo fallback", async () => {
    mocks.refundPayment.mockClear();
    mocks.applyPaymentRefundAccounting.mockClear();
    // No CloseNo/RefundNo in either answer: PayUni identifies both by TradeNo.
    mocks.refundPayment.mockImplementation(async (input) => ({ providerEventId: input.transaction.providerTradeNo }));

    const first = await executePayUniRefund({ ...base, refundAmountCents: 2_000 });
    const second = await executePayUniRefund({ ...base, refundAmountCents: 3_000 });

    expect(first.disposition).toBe("completed");
    expect(second.disposition).toBe("completed");
    expect(mocks.refundPayment).toHaveBeenCalledTimes(2);
    const identities = mocks.applyPaymentRefundAccounting.mock.calls.map(([, input]) => input.eventIdentity);
    expect(identities).toHaveLength(2);
    expect(new Set(identities).size).toBe(2);
    expect(identities.every((identity) => identity.startsWith("refund:payuni:"))).toBe(true);
    // F-062: a provider event is booked once per payment. The first refund
    // keeps the trade-only identity (the webhook ambiguity marker); the second
    // keeps its own local reservation identity.
    const processed = await db.refundRecord.findMany({
      where: { paymentTransactionId: transactionId, status: "processed" },
      orderBy: { createdAt: "asc" },
      select: { providerEventId: true, refundAmountCents: true },
    });
    expect(processed).toHaveLength(2);
    expect(processed[0]).toEqual({ providerEventId: tradeNo, refundAmountCents: 2_000 });
    expect(processed[1]?.refundAmountCents).toBe(3_000);
    expect(processed[1]?.providerEventId).toMatch(/^request:[0-9a-f]{32}$/);
    await expect(db.refundRecord.create({
      data: { vendorId, paymentTransactionId: transactionId, providerEventId: tradeNo, monthKey: "2026-10", refundAmountCents: 1, status: "processed" },
    })).rejects.toMatchObject({ code: "P2002" });
    await expect(db.paymentTransaction.findUnique({ where: { id: transactionId } })).resolves.toMatchObject({
      status: "partially_refunded",
      refundedAmountCents: 5_000,
    });
  });

  it("leaves a refund pending for reconciliation when PayUni repeats a refund serial already booked", async () => {
    mocks.refundPayment.mockClear();
    mocks.applyPaymentRefundAccounting.mockClear();
    mocks.refundPayment.mockImplementation(async () => ({ providerEventId: `close-${suffix}` }));

    const first = await executePayUniRefund({ ...base, refundAmountCents: 1_000 });
    const repeated = await executePayUniRefund({ ...base, refundAmountCents: 500 });

    expect(first.disposition).toBe("completed");
    expect(repeated).toEqual({ disposition: "completion_pending_reconciliation" });
    expect(mocks.refundPayment).toHaveBeenCalledTimes(2);
    expect(mocks.applyPaymentRefundAccounting).toHaveBeenCalledTimes(1);
    await expect(db.refundRecord.findMany({
      where: { paymentTransactionId: transactionId, refundAmountCents: { in: [1_000, 500] } },
      orderBy: { createdAt: "asc" },
      select: { providerEventId: true, refundAmountCents: true, status: true },
    })).resolves.toEqual([
      { providerEventId: `close-${suffix}`, refundAmountCents: 1_000, status: "processed" },
      { providerEventId: expect.stringMatching(/^request:[0-9a-f]{32}$/), refundAmountCents: 500, status: "pending" },
    ]);
    // A8-03: PayUni moved money that was not booked: an A8 manual reconciliation item names the reservation.
    const pending = await db.refundRecord.findFirstOrThrow({ where: { paymentTransactionId: transactionId, status: "pending" } });
    await expect(db.webhookEvent.findMany({ where: { vendorId }, select: { eventId: true, status: true, payload: true } })).resolves.toEqual([{
      eventId: `manual:refund-completion:${pending.id}`,
      status: "needs_manual_reconciliation",
      payload: { reconciliation: expect.objectContaining({ failure: "provider_event_already_booked", matchedTransaction: transactionId, refundRecordId: pending.id, refundAmountCents: 500 }) },
    }]);
    // Only the first refund is booked on the payment.
    await expect(db.paymentTransaction.findUnique({ where: { id: transactionId } })).resolves.toMatchObject({
      status: "partially_refunded",
      refundedAmountCents: 6_000,
    });
  });
});
