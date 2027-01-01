import { randomInt, randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

const providerMocks = vi.hoisted(() => ({ refundPayment: vi.fn() }));

vi.mock("@/lib/payment-providers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payment-providers")>()),
  getPaymentProvider: () => ({ id: "payuni", refundPayment: providerMocks.refundPayment }),
}));

import { getDb } from "@/lib/db";
import { executePayUniRefund } from "@/lib/payuni-refund-execution";
import { appendPlatformReferralCommissionLedgerEntry, applyPlatformReferralDispute, applyPlatformReferralRefund } from "@/lib/platform-referral-commission";
import {
  PLATFORM_REFERRAL_PAYOUT_NOTHING_LEFT_REASON,
  createPlatformReferralPayoutBatch,
  listPlatformReferralPayoutDifferences,
  markPlatformReferralPayoutPaid,
  recalculatePlatformReferralPayout,
  syncPlatformReferralPayoutsForMonth,
  voidPlatformReferralPayout,
} from "@/lib/platform-referral-payout";
import { isRetryableTransactionConflict } from "@/lib/serializable-retry";

// A21-03 (payout audit MAJOR-2): what a refund after batching does to a
// platform referral payout. Real PostgreSQL; refunds run through the real
// platform refund path, only the PayUni HTTP call is a double.

const db = getDb();
const SERIALIZABLE = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable };
const GROSS_CENTS = 10_000;

beforeEach(() => {
  providerMocks.refundPayment.mockReset().mockImplementation(async () => ({ providerEventId: `CLOSE-${randomUUID()}` }));
});

afterAll(async () => {
  // Append-only commission ledger rows stay in this disposable database.
  await db.$disconnect();
});

/**
 * A long-finished month no other test has used: the sync covers every referrer
 * of a month. Years 1000-1999; the payout action test uses 0100-0999.
 */
async function ownMonth(): Promise<string> {
  const monthKey = `${randomInt(1000, 2000)}-${String(randomInt(1, 13)).padStart(2, "0")}`;
  return await db.platformReferralCommission.count({ where: { monthKey } }) === 0 ? monthKey : ownMonth();
}

async function createOwner() {
  const suffix = randomUUID();
  return db.user.create({ data: { name: `Payout ${suffix}`, email: `payout-${suffix}@example.test`, passwordHash: "synthetic" } });
}

/** A paid PayUni payment that earned `ownerUserId` 10% (NT$10) in `monthKey`. */
async function earn(ownerUserId: string, monthKey: string) {
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `Payout vendor ${suffix}`, slug: `payout-${suffix}`, email: `payout-vendor-${suffix}@example.test` } });
  const plan = await db.billingPlan.create({ data: { code: `payout-${suffix}`, name: "Payout plan", monthlyPriceCents: GROSS_CENTS } });
  const subscription = await db.vendorSubscription.create({ data: { vendorId: vendor.id, planId: plan.id, paymentMode: "platform", status: "active" } });
  const payment = await db.paymentTransaction.create({
    data: {
      vendorId: vendor.id, providerName: "payuni", orderNumber: `PAYOUT-${suffix}`, providerTradeNo: `TRADE-${suffix}`, paymentMode: "platform",
      purpose: "platform_subscription", grossAmountCents: GROSS_CENTS, netAmountCents: GROSS_CENTS, currency: "TWD", status: "paid",
      metadata: { billingPurpose: "platform_subscription_checkout", platformSubscriptionId: subscription.id, billingPlanId: plan.id },
    },
  });
  const commission = await db.platformReferralCommission.create({
    data: {
      ownerUserId, vendorId: vendor.id, subscriptionId: subscription.id, paymentTransactionId: payment.id, codeSnapshot: "synthetic",
      commissionRateBpsSnapshot: 1000, grossAmountCents: GROSS_CENTS, paidAmountCents: GROSS_CENTS, commissionAmountCents: 1_000,
      currency: "TWD", monthKey, serviceMonthKey: monthKey,
    },
  });
  await appendPlatformReferralCommissionLedgerEntry(db, {
    commissionId: commission.id, entryType: "accrual", amountCents: 1_000, providerName: "payuni", eventIdentity: `paid:${suffix}`, occurredAt: new Date(),
  });
  return { vendorId: vendor.id, transactionId: payment.id };
}

const refund = (payment: { vendorId: string; transactionId: string }, refundAmountCents: number) => executePayUniRefund({
  db, ...payment, refundAmountCents, gatewayFeeRefundCents: 0, platformFeeRefundCents: 0, reason: "synthetic", actor: { id: "synthetic", label: "platform_admin" },
});

/** The batch action's transaction: refresh the month, then batch what is payable. */
function batchMonth(monthKey: string, now?: Date) {
  return db.$transaction(async (tx) => {
    const synced = await syncPlatformReferralPayoutsForMonth(tx, { monthKey });
    const batch = await createPlatformReferralPayoutBatch(tx, { monthKey, batchNumber: `PRP-${randomUUID()}`, batchDate: new Date(), now });
    return { synced, batch, differences: await listPlatformReferralPayoutDifferences(tx, { monthKey }) };
  }, SERIALIZABLE);
}

const payoutOf = (ownerUserId: string, monthKey: string) => db.platformReferralPayout.findUniqueOrThrow({ where: { ownerUserId_monthKey: { ownerUserId, monthKey } } });
const markPaid = (payoutId: string) => db.$transaction((tx) => markPlatformReferralPayoutPaid(tx, { payoutId, reference: "synthetic-transfer", paidAt: new Date() }), SERIALIZABLE);
const recalculate = (payoutId: string) => db.$transaction((tx) => recalculatePlatformReferralPayout(tx, { payoutId }), SERIALIZABLE);

const chargeback = (tx: Prisma.TransactionClient, paymentTransactionId: string, entryType: "dispute_opened" | "dispute_lost") => applyPlatformReferralDispute(tx, {
  paymentTransactionId, entryType, providerName: "payuni", eventIdentity: entryType, disputeCaseId: "synthetic-case", occurredAt: new Date(),
});

async function batchedPayout() {
  const monthKey = await ownMonth();
  const owner = await createOwner();
  const payments = [await earn(owner.id, monthKey), await earn(owner.id, monthKey)] as const;
  const { batch } = await batchMonth(monthKey);
  const payout = await payoutOf(owner.id, monthKey);
  expect(payout).toMatchObject({ status: "batched", finalAmountCents: 2_000, payoutBatchId: batch?.id });
  return { monthKey, owner, payments, batchId: batch!.id, payout };
}

const batchTotals = async (id: string) => {
  const { totalAmountCents, totalCount } = await db.platformReferralPayoutBatch.findUniqueOrThrow({ where: { id } });
  return { totalAmountCents, totalCount };
};

describe("marking a platform referral payout paid (A21-03)", () => {
  it("pays the batched amount when the ledger still matches", async () => {
    const { payout } = await batchedPayout();
    const result = await markPaid(payout.id);
    expect(result.before.status).toBe("batched");
    expect(result.payout).toMatchObject({ status: "paid", finalAmountCents: 2_000, outcomeReference: "synthetic-transfer", paidAt: expect.any(Date) });
    await expect(markPaid(payout.id)).rejects.toMatchObject({ code: "conflict" });
  });

  it.each([["partial", 5_000], ["full", GROSS_CENTS]])("refuses after a %s refund of one payment in the batch", async (_label, refundCents) => {
    const { payments, payout } = await batchedPayout();
    await expect(refund(payments[0], refundCents)).resolves.toMatchObject({ disposition: "completed" });

    await expect(markPaid(payout.id)).rejects.toMatchObject({ code: "ledger_changed", message: expect.stringContaining("請先重算這筆") });
    await expect(db.platformReferralPayout.findUniqueOrThrow({ where: { id: payout.id } })).resolves.toMatchObject({ status: "batched", paidAt: null });
  });

  it("aborts when a refund commits between its ledger check and its commit", async () => {
    const { payments, payout } = await batchedPayout();
    const paying = db.$transaction(async (tx) => {
      await markPlatformReferralPayoutPaid(tx, { payoutId: payout.id, reference: "synthetic-transfer", paidAt: new Date() });
      await expect(refund(payments[0], GROSS_CENTS)).resolves.toMatchObject({ disposition: "completed" });
    }, { ...SERIALIZABLE, timeout: 20_000 });
    await expect(paying).rejects.toSatisfy(isRetryableTransactionConflict);

    await expect(db.platformReferralPayout.findUniqueOrThrow({ where: { id: payout.id } })).resolves.toMatchObject({ status: "batched", paidAt: null });
    await expect(markPaid(payout.id)).rejects.toMatchObject({ code: "ledger_changed" });
  });

  it("aborts the refund's booking when the payout is paid in between", async () => {
    const { payments, payout } = await batchedPayout();
    const reversing = db.$transaction(async (tx) => {
      await applyPlatformReferralRefund(tx, {
        paymentTransactionId: payments[0].transactionId, providerName: "payuni", eventIdentity: "synthetic", refundAmountCents: GROSS_CENTS, isFullRefund: true, occurredAt: new Date(),
      });
      await markPaid(payout.id);
    }, { ...SERIALIZABLE, timeout: 20_000 });
    await expect(reversing).rejects.toSatisfy(isRetryableTransactionConflict);

    // The payout was paid from an unchanged ledger; the refund's retry then sees it paid.
    await expect(db.platformReferralPayout.findUniqueOrThrow({ where: { id: payout.id } })).resolves.toMatchObject({ status: "paid", finalAmountCents: 2_000 });
    expect(await listPlatformReferralPayoutDifferences(db, { monthKey: payout.monthKey })).toEqual([]);
  });

  it("aborts when a lost chargeback commits between its ledger check and its commit", async () => {
    const { payments, payout } = await batchedPayout();
    await chargeback(db, payments[0].transactionId, "dispute_opened");
    const paying = db.$transaction(async (tx) => {
      await markPlatformReferralPayoutPaid(tx, { payoutId: payout.id, reference: "synthetic-transfer", paidAt: new Date() });
      await db.$transaction((other) => chargeback(other, payments[0].transactionId, "dispute_lost"), SERIALIZABLE);
    }, { ...SERIALIZABLE, timeout: 20_000 });
    await expect(paying).rejects.toSatisfy(isRetryableTransactionConflict);

    await expect(db.platformReferralPayout.findUniqueOrThrow({ where: { id: payout.id } })).resolves.toMatchObject({ status: "batched", paidAt: null });
    await expect(markPaid(payout.id)).rejects.toMatchObject({ code: "ledger_changed" });
  });

  it("aborts a lost chargeback's booking when the payout is paid in between", async () => {
    const { payments, payout } = await batchedPayout();
    await chargeback(db, payments[0].transactionId, "dispute_opened");
    const reversing = db.$transaction(async (tx) => {
      await chargeback(tx, payments[0].transactionId, "dispute_lost");
      await markPaid(payout.id);
    }, { ...SERIALIZABLE, timeout: 20_000 });
    await expect(reversing).rejects.toSatisfy(isRetryableTransactionConflict);

    await expect(db.platformReferralPayout.findUniqueOrThrow({ where: { id: payout.id } })).resolves.toMatchObject({ status: "paid", finalAmountCents: 2_000 });
    expect(await listPlatformReferralPayoutDifferences(db, { monthKey: payout.monthKey })).toEqual([]);
  });

  it("never pays an amount the ledger no longer holds when both run at the same time", async () => {
    for (let round = 0; round < 5; round += 1) {
      const { payments, payout } = await batchedPayout();
      const [paid, refunded] = await Promise.allSettled([markPaid(payout.id), refund(payments[0], GROSS_CENTS)]);
      // PayUni moved the money, so the refund is always booked (its booking retries).
      expect(refunded).toMatchObject({ status: "fulfilled", value: { disposition: "completed" } });
      const after = await db.platformReferralPayout.findUniqueOrThrow({ where: { id: payout.id } });
      const differences = await listPlatformReferralPayoutDifferences(db, { monthKey: payout.monthKey });
      expect(after.status).toBe(paid.status === "fulfilled" ? "paid" : "batched");
      expect(differences).toMatchObject([{ payoutId: payout.id, status: after.status, differenceCents: -1_000 }]);
    }
  });
});

describe("recalculating a batched payout (A21-03)", () => {
  it("takes the ledger amount, leaves the batch with its totals corrected, and goes into the next batch", async () => {
    const { monthKey, owner, payments, batchId, payout } = await batchedPayout();
    await refund(payments[0], 5_000);

    const result = await recalculate(payout.id);
    expect(result.before).toMatchObject({ status: "batched", finalAmountCents: 2_000, payoutBatchId: batchId });
    expect(result.payout).toMatchObject({ status: "pending", commissionAmountCents: 1_500, finalAmountCents: 1_500, payoutBatchId: null });
    expect(await batchTotals(batchId)).toEqual({ totalAmountCents: 0, totalCount: 0 });

    const next = await batchMonth(monthKey);
    expect(next.batch).toMatchObject({ totalAmountCents: 1_500, totalCount: 1 });
    await expect(markPaid(payout.id)).resolves.toMatchObject({ payout: { status: "paid", finalAmountCents: 1_500, ownerUserId: owner.id } });
  });

  it("closes a payout with nothing left, with a reason, and leaves the batch's other payouts alone", async () => {
    const monthKey = await ownMonth();
    const [owner, other] = [await createOwner(), await createOwner()];
    const payment = await earn(owner.id, monthKey);
    await earn(other.id, monthKey);
    const { batch } = await batchMonth(monthKey);
    expect(await batchTotals(batch!.id)).toEqual({ totalAmountCents: 2_000, totalCount: 2 });
    await refund(payment, GROSS_CENTS);

    await recalculate((await payoutOf(owner.id, monthKey)).id);
    expect(await payoutOf(owner.id, monthKey)).toMatchObject({
      status: "void", finalAmountCents: 0, payoutBatchId: null, paidAt: null, outcomeReason: PLATFORM_REFERRAL_PAYOUT_NOTHING_LEFT_REASON,
    });
    expect(await batchTotals(batch!.id)).toEqual({ totalAmountCents: 1_000, totalCount: 1 });
    expect(await payoutOf(other.id, monthKey)).toMatchObject({ status: "batched", finalAmountCents: 1_000, payoutBatchId: batch!.id });
    expect(await listPlatformReferralPayoutDifferences(db, { monthKey })).toEqual([]);

    // A commission booked for that month afterwards is still payable.
    await earn(owner.id, monthKey);
    await batchMonth(monthKey);
    expect(await payoutOf(owner.id, monthKey)).toMatchObject({ status: "batched", finalAmountCents: 1_000, outcomeReason: null });
  });

  it("refuses a payout that is unchanged, paid, void or unknown", async () => {
    const { payments, payout, batchId } = await batchedPayout();
    await expect(recalculate(payout.id)).rejects.toMatchObject({ code: "ledger_unchanged" });
    await markPaid(payout.id);
    await refund(payments[0], GROSS_CENTS);
    await expect(recalculate(payout.id)).rejects.toMatchObject({ code: "conflict" });
    await expect(recalculate("missing-payout")).rejects.toMatchObject({ code: "conflict" });
    expect(await batchTotals(batchId)).toEqual({ totalAmountCents: 2_000, totalCount: 1 });
  });

  it("releases a payout once when two administrators recalculate it at the same time", async () => {
    const { payments, payout, batchId } = await batchedPayout();
    await refund(payments[0], 5_000);
    const results = await Promise.allSettled([recalculate(payout.id), recalculate(payout.id)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await batchTotals(batchId)).toEqual({ totalAmountCents: 0, totalCount: 0 });
  });

  it("tells finance to recalculate before voiding a batched payout whose ledger changed", async () => {
    const { payments, payout } = await batchedPayout();
    await refund(payments[0], 5_000);
    const voiding = () => db.$transaction((tx) => voidPlatformReferralPayout(tx, { payoutId: payout.id, reason: "synthetic", occurredAt: new Date() }), SERIALIZABLE);
    await expect(voiding()).rejects.toMatchObject({ code: "ledger_changed" });
    await recalculate(payout.id);
    await expect(voiding()).resolves.toMatchObject({ status: "void" });
  });
});

describe("monthly sync with changed rows (A21-03)", () => {
  it("skips and names a batched and a paid row that changed, and still batches the other referrers", async () => {
    const monthKey = await ownMonth();
    const [batched, paid, voided, late] = [await createOwner(), await createOwner(), await createOwner(), await createOwner()];
    const batchedPayment = await earn(batched.id, monthKey);
    const paidPayment = await earn(paid.id, monthKey);
    await earn(voided.id, monthKey);
    await batchMonth(monthKey);
    await markPaid((await payoutOf(paid.id, monthKey)).id);
    const voidedPayout = await payoutOf(voided.id, monthKey);
    await db.$transaction((tx) => voidPlatformReferralPayout(tx, { payoutId: voidedPayout.id, reason: "synthetic", occurredAt: new Date() }), SERIALIZABLE);
    await refund(batchedPayment, 5_000);
    await refund(paidPayment, GROSS_CENTS);
    await earn(late.id, monthKey);

    const { batch, synced, differences } = await batchMonth(monthKey);

    expect(batch).toMatchObject({ totalAmountCents: 1_000, totalCount: 1 });
    expect(await payoutOf(late.id, monthKey)).toMatchObject({ status: "batched", payoutBatchId: batch!.id });
    expect(synced.map((row) => row.ownerUserId).sort()).toEqual([voided.id, late.id].sort());
    expect(differences.map((row) => [row.ownerEmail, row.status, row.payoutAmountCents, row.ledgerAmountCents, row.differenceCents]).sort()).toEqual([
      [batched.email, "batched", 1_000, 500, -500],
      [paid.email, "paid", 1_000, 0, -1_000],
    ].sort());
    // Listed only: the paid row itself is not changed.
    expect(await payoutOf(paid.id, monthKey)).toMatchObject({ status: "paid", finalAmountCents: 1_000 });
    // Without a month it covers every month.
    expect((await listPlatformReferralPayoutDifferences(db, { limit: 1_000 })).map((row) => row.ownerUserId)).toEqual(expect.arrayContaining([batched.id, paid.id]));
  });

  it("refuses to batch a month before it is over in UTC, and writes nothing", async () => {
    const monthKey = await ownMonth();
    const owner = await createOwner();
    await earn(owner.id, monthKey);
    const [year, month] = monthKey.split("-").map(Number) as [number, number];
    const monthEnd = new Date(Date.UTC(year, month, 1));

    await expect(batchMonth(monthKey, new Date(monthEnd.getTime() - 1))).rejects.toMatchObject({ code: "month_not_ended" });
    expect(await db.platformReferralPayout.count({ where: { ownerUserId: owner.id } })).toBe(0);
    await expect(batchMonth(monthKey, monthEnd)).resolves.toMatchObject({ batch: { totalCount: 1 } });
  });
});

// A22-05. A late amount is carried into ANY later month, so these tests use
// months after every other test's (2100-2999) and only look at their own referrers.
describe("late commission of a paid month is paid with a later month (A22-05)", () => {
  /** `count` consecutive months; batches below run as of the year 3001. */
  function months(count: number) {
    const start = randomInt(2100 * 12, 2999 * 12 - count);
    return Array.from({ length: count }, (_, index) => `${Math.floor((start + index) / 12)}-${String((start + index) % 12 + 1).padStart(2, "0")}`) as [string, string, string, string];
  }
  const batch = (monthKey: string) => batchMonth(monthKey, new Date("3001-01-01T00:00:00.000Z"));
  const batchWithRetry = async (monthKey: string): Promise<unknown> => batch(monthKey).catch((error: unknown) => {
    if (!isRetryableTransactionConflict(error)) throw error;
    return batchWithRetry(monthKey);
  });
  const differencesOf = async (ownerUserId: string) => (await listPlatformReferralPayoutDifferences(db, { limit: 10_000 }))
    .filter((row) => row.ownerUserId === ownerUserId)
    .map((row) => [row.monthKey, row.status, row.differenceCents]);
  const voidPayout = (payoutId: string) => db.$transaction((tx) => voidPlatformReferralPayout(tx, { payoutId, reason: "synthetic", occurredAt: new Date() }), SERIALIZABLE);
  const pay = async (ownerUserId: string, monthKey: string) => {
    await batch(monthKey);
    return (await markPaid((await payoutOf(ownerUserId, monthKey)).id)).payout;
  };
  /** Everything ever paid to the referrer. */
  const paidTotal = async (ownerUserId: string) => (await db.platformReferralPayout.aggregate({ where: { ownerUserId, status: "paid" }, _sum: { finalAmountCents: true } }))._sum.finalAmountCents ?? 0;

  /** NT$10 paid for `month`, then another NT$10 of commission arrives for it. */
  async function lateAfterPaid(month: string) {
    const owner = await createOwner();
    await earn(owner.id, month);
    const paid = await pay(owner.id, month);
    const late = await earn(owner.id, month);
    expect(await differencesOf(owner.id)).toEqual([[month, "paid", 1_000]]);
    return { owner, late, paid };
  }

  it("adds the difference to the next month once, and leaves the paid row alone", async () => {
    const [first, second, third] = months(3);
    const { owner, paid } = await lateAfterPaid(first);
    await earn(owner.id, second);

    // Batching the paid month again pays nothing for it.
    await batch(first);
    expect(await payoutOf(owner.id, first)).toEqual(paid);

    await batch(second);
    const next = await payoutOf(owner.id, second);
    expect(next).toMatchObject({ status: "batched", commissionAmountCents: 1_000, adjustmentAmountCents: 1_000, finalAmountCents: 2_000 });
    expect(await differencesOf(owner.id)).toEqual([]);
    // Reserved while batched: neither a rerun nor a later month takes it again.
    await batch(second);
    await batch(third);
    expect(await payoutOf(owner.id, second)).toEqual(next);
    expect(await db.platformReferralPayout.count({ where: { ownerUserId: owner.id, monthKey: third } })).toBe(0);

    await markPaid(next.id);
    await batch(third);
    expect(await db.platformReferralPayout.count({ where: { ownerUserId: owner.id, monthKey: third } })).toBe(0);
    expect(await differencesOf(owner.id)).toEqual([]);
    expect(await payoutOf(owner.id, first)).toEqual(paid);
    expect(await paidTotal(owner.id)).toBe(3_000);
  });

  it("creates a payout for it in a month without commission, and skips a month already batched", async () => {
    const [first, second, third] = months(3);
    const { owner } = await lateAfterPaid(first);
    await batch(second);
    expect(await payoutOf(owner.id, second)).toMatchObject({ status: "batched", commissionAmountCents: 0, adjustmentAmountCents: 1_000, finalAmountCents: 1_000 });

    // More arrives while that payout is batched: it can still be paid, and the rest goes to the month after.
    await earn(owner.id, first);
    expect(await differencesOf(owner.id)).toEqual([[first, "paid", 1_000]]);
    await expect(pay(owner.id, second)).resolves.toMatchObject({ status: "paid", finalAmountCents: 1_000 });
    await expect(pay(owner.id, third)).resolves.toMatchObject({ commissionAmountCents: 0, adjustmentAmountCents: 1_000 });
    expect(await paidTotal(owner.id)).toBe(3_000);
    expect(await differencesOf(owner.id)).toEqual([]);
  });

  it("adds up several months, and carries what a carrying month earned late in turn", async () => {
    const [first, second, third, fourth] = months(4);
    const { owner } = await lateAfterPaid(first);
    await earn(owner.id, second);
    await db.platformReferralPayout.create({ data: { ownerUserId: owner.id, monthKey: second, commissionAmountCents: 1_000, finalAmountCents: 1_000, status: "paid", paidAt: new Date() } });
    await earn(owner.id, second);
    await expect(pay(owner.id, third)).resolves.toMatchObject({ adjustmentAmountCents: 2_000 });
    await earn(owner.id, third);
    await expect(pay(owner.id, fourth)).resolves.toMatchObject({ commissionAmountCents: 0, adjustmentAmountCents: 1_000 });
    expect(await paidTotal(owner.id)).toBe(5_000);
    expect(await differencesOf(owner.id)).toEqual([]);
  });

  it("goes into a later month only, never into an earlier one batched afterwards", async () => {
    const [first, second, third] = months(3);
    const { owner } = await lateAfterPaid(second);
    await batch(first);
    expect(await db.platformReferralPayout.count({ where: { ownerUserId: owner.id, monthKey: first } })).toBe(0);
    await batch(third);
    expect(await payoutOf(owner.id, third)).toMatchObject({ adjustmentAmountCents: 1_000 });
  });

  it("reserves it once when two months, or one month twice, are batched at the same time", async () => {
    for (let round = 0; round < 3; round += 1) {
      const [first, second, third] = months(3);
      const { owner } = await lateAfterPaid(first);
      await earn(owner.id, second);
      await earn(owner.id, third);
      await Promise.all([batchWithRetry(second), batchWithRetry(third), batchWithRetry(second)]);
      const payouts = [await payoutOf(owner.id, second), await payoutOf(owner.id, third)];
      expect(payouts.map((row) => row.status)).toEqual(["batched", "batched"]);
      expect(payouts.reduce((sum, row) => sum + row.adjustmentAmountCents, 0)).toBe(1_000);
      expect(payouts.reduce((sum, row) => sum + row.finalAmountCents, 0)).toBe(3_000);
    }
  });

  it("aborts one of two overlapping reservations for different months", async () => {
    const [first, second, third] = months(3);
    const { owner } = await lateAfterPaid(first);
    const overlapping = db.$transaction(async (tx) => {
      await syncPlatformReferralPayoutsForMonth(tx, { monthKey: second });
      await batch(third);
    }, { ...SERIALIZABLE, timeout: 20_000 });
    await expect(overlapping).rejects.toSatisfy(isRetryableTransactionConflict);
    expect(await payoutOf(owner.id, third)).toMatchObject({ adjustmentAmountCents: 1_000 });
    await batch(second);
    expect(await db.platformReferralPayout.count({ where: { ownerUserId: owner.id, monthKey: second } })).toBe(0);
  });

  it("refuses to pay a carried amount that was refunded since, and recalculates it", async () => {
    const [first, second] = months(2);
    const { owner, late } = await lateAfterPaid(first);
    await earn(owner.id, second);
    await batch(second);
    const { id, payoutBatchId } = await payoutOf(owner.id, second);
    const before = await batchTotals(payoutBatchId!);
    await refund(late, 4_000);

    expect(await differencesOf(owner.id)).toEqual([[second, "batched", -400]]);
    await expect(markPaid(id)).rejects.toMatchObject({ code: "ledger_changed" });
    await expect(recalculate(id)).resolves.toMatchObject({ payout: { status: "pending", commissionAmountCents: 1_000, adjustmentAmountCents: 600, finalAmountCents: 1_600 } });
    expect(await batchTotals(payoutBatchId!)).toEqual({ totalAmountCents: before.totalAmountCents - 2_000, totalCount: before.totalCount - 1 });

    await refund(late, 6_000);
    await expect(pay(owner.id, second)).resolves.toMatchObject({ commissionAmountCents: 1_000, adjustmentAmountCents: 0, finalAmountCents: 1_000 });
    expect(await differencesOf(owner.id)).toEqual([]);
  });

  it("closes a payout that only carried a refunded amount", async () => {
    const [first, second] = months(2);
    const { owner, late } = await lateAfterPaid(first);
    await batch(second);
    await refund(late, GROSS_CENTS);
    await recalculate((await payoutOf(owner.id, second)).id);
    expect(await payoutOf(owner.id, second)).toMatchObject({ status: "void", finalAmountCents: 0, outcomeReason: PLATFORM_REFERRAL_PAYOUT_NOTHING_LEFT_REASON });
    expect(await differencesOf(owner.id)).toEqual([]);
  });

  it("aborts paying a carried amount when its refund commits in between, and the other way round", async () => {
    const [first, second] = months(2);
    const { owner, late } = await lateAfterPaid(first);
    await batch(second);
    const { id } = await payoutOf(owner.id, second);
    const paying = db.$transaction(async (tx) => {
      await markPlatformReferralPayoutPaid(tx, { payoutId: id, reference: "synthetic-transfer", paidAt: new Date() });
      await refund(late, 4_000);
    }, { ...SERIALIZABLE, timeout: 20_000 });
    await expect(paying).rejects.toSatisfy(isRetryableTransactionConflict);
    await expect(markPaid(id)).rejects.toMatchObject({ code: "ledger_changed" });

    await recalculate(id);
    await batch(second);
    const reversing = db.$transaction(async (tx) => {
      await applyPlatformReferralRefund(tx, {
        paymentTransactionId: late.transactionId, providerName: "payuni", eventIdentity: "synthetic", refundAmountCents: 6_000, isFullRefund: true, occurredAt: new Date(),
      });
      await markPaid(id);
    }, { ...SERIALIZABLE, timeout: 20_000 });
    await expect(reversing).rejects.toSatisfy(isRetryableTransactionConflict);
    expect(await payoutOf(owner.id, second)).toMatchObject({ status: "paid", finalAmountCents: 600 });
  });

  it("does not take an overpaid month out of a later payout", async () => {
    const [first, second] = months(2);
    const owner = await createOwner();
    const original = await earn(owner.id, first);
    await pay(owner.id, first);
    await refund(original, GROSS_CENTS);
    await earn(owner.id, second);
    await expect(pay(owner.id, second)).resolves.toMatchObject({ commissionAmountCents: 1_000, adjustmentAmountCents: 0, finalAmountCents: 1_000 });
    expect(await differencesOf(owner.id)).toEqual([[first, "paid", -1_000]]);
  });

  it("names a carried amount refunded after it was paid as an overpayment of that payout", async () => {
    const [first, second] = months(2);
    const { owner, late } = await lateAfterPaid(first);
    await pay(owner.id, second);
    await refund(late, GROSS_CENTS);
    expect(await differencesOf(owner.id)).toEqual([[second, "paid", -1_000]]);
    expect(await payoutOf(owner.id, second)).toMatchObject({ status: "paid", finalAmountCents: 1_000 });
  });

  it("voiding a payout cancels its own month only; the carried amount goes to a later month", async () => {
    const [first, second, third] = months(3);
    const { owner } = await lateAfterPaid(first);
    await earn(owner.id, second);
    await batch(second);
    await voidPayout((await payoutOf(owner.id, second)).id);
    expect(await differencesOf(owner.id)).toEqual([[first, "paid", 1_000]]);

    await batch(second);
    expect(await payoutOf(owner.id, second)).toMatchObject({ status: "void", finalAmountCents: 2_000 });
    await expect(pay(owner.id, third)).resolves.toMatchObject({ commissionAmountCents: 0, adjustmentAmountCents: 1_000 });
    expect(await paidTotal(owner.id)).toBe(2_000);
  });
});
