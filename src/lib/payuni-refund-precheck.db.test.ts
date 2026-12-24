import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// A8-03 (#769 review MINOR-3) against PostgreSQL: a platform PayUni refund
// checks every booking rule before PayUni is asked to move money, checks them
// again at completion, and leaves a manual reconciliation item when PayUni
// refunded but the booking failed. Payments, orders, reservations and
// reconciliation events are real rows in the disposable loopback database;
// only the PayUni refund API and monitoring are spies. All data is synthetic.
const spies = vi.hoisted(() => ({
  refundPayment: vi.fn(async (input: { transaction: { providerTradeNo: string | null } }) => {
    void input;
    return { providerEventId: null as string | null };
  }),
  captureOperationalError: vi.fn(),
}));

vi.mock("@/lib/payment-providers", () => ({
  getPaymentProvider: () => ({ refundPayment: spies.refundPayment }),
}));
vi.mock("@/lib/monitoring", async (original) => ({
  ...(await original<typeof import("@/lib/monitoring")>()),
  captureOperationalError: spies.captureOperationalError,
}));

import { getDb } from "@/lib/db";
import { applyPaymentInventoryTransition, createReservedPaymentTransaction } from "@/lib/inventory-reservations";
import { createCommerceOrderForCheckout, reconcileCommerceOrderPaymentTransition } from "@/lib/commerce-orders";
import { allowedManualReconciliationCloseReasons, closeManualReconciliationEvent } from "@/lib/payment-webhook-manual-reconciliation-close";
import { executePayUniRefund } from "@/lib/payuni-refund-execution";
import { appendCourseCommissionLedgerEntry, appendCourseDisputeLedgerEntry } from "@/lib/course-commission-accounting";

const db = getDb();
const PRICE_CENTS = 10_000;
const vendorIds: string[] = [];
const actor = { id: "synthetic-finance", label: "platform_admin" };

async function vendor(label: string) {
  const key = randomUUID();
  const created = await db.vendor.create({
    data: { name: `退款預檢 ${label}`, slug: `refund-precheck-${key}`, email: `refund-precheck-${key}@example.test` },
  });
  vendorIds.push(created.id);
  return created;
}

/** The checkout route's reservation and order, then optionally the paid transition the webhook applies. */
async function payUniPayment(vendorId: string, options: { paid?: boolean } = {}) {
  const key = randomUUID();
  const product = await db.product.create({
    data: { vendorId, name: "合成商品", slug: `precheck-${key}`, priceCents: PRICE_CENTS, currency: "TWD", inventory: 5, isActive: true, fulfillmentTypeConfirmed: true },
  });
  const orderNumber = `PRECHECK-${key}`;
  const checkoutIdempotencyKey = randomUUID();
  const payment = await createReservedPaymentTransaction({
    vendorId,
    productId: product.id,
    checkoutIdempotencyKey,
    transactionData: {
      vendorId, checkoutIdempotencyKey, providerName: "payuni", orderNumber,
      grossAmountCents: PRICE_CENTS, netAmountCents: PRICE_CENTS, gatewayFeeCents: 300, platformFeeCents: 200,
      currency: "TWD", status: "pending", metadata: { productId: product.id },
    },
    createCommerceOrder: async (tx, transaction) => {
      await createCommerceOrderForCheckout(tx, {
        vendorId, productId: product.id, orderNumber, checkoutIdempotencyKey, paymentTransactionId: transaction.id,
        totalAmountCents: PRICE_CENTS, currency: "TWD",
        buyer: { name: "合成買家", email: "precheck-buyer@example.test", phone: "0912345678" }, shipping: null,
      });
    },
  });
  const paidAt = new Date();
  await db.$transaction(async (tx) => {
    const updated = await tx.paymentTransaction.update({
      where: { id: payment.id },
      data: { status: "paid", occurredAt: paidAt, providerTradeNo: `TRADE-${key.slice(0, 12)}` },
    });
    if (options.paid === false) return;
    await applyPaymentInventoryTransition(tx, {
      transaction: updated, eventType: "paid", trustedCheckoutMetadata: { productId: product.id }, now: paidAt,
    });
    await reconcileCommerceOrderPaymentTransition(tx, {
      vendorId, paymentTransactionId: updated.id, eventIdentity: `paid-${key}`, transition: "paid", occurredAt: paidAt,
    });
  });
  const order = await db.commerceOrder.findFirstOrThrow({ where: { vendorId, primaryPaymentTransactionId: payment.id } });
  return { transactionId: payment.id, orderId: order.id, productId: product.id };
}

function refund(vendorId: string, transactionId: string, refundAmountCents: number, fees = { gateway: 0, platform: 0 }) {
  return executePayUniRefund({
    db, vendorId, transactionId, refundAmountCents,
    gatewayFeeRefundCents: fees.gateway, platformFeeRefundCents: fees.platform,
    reason: "合成退款", actor,
  });
}

/** A course commission allocation of the whole payment, accrued like the paid webhook does. */
async function courseAllocation(vendorId: string, payment: { transactionId: string; productId: string }) {
  const key = randomUUID();
  const user = await db.user.create({
    data: { name: "合成課程分潤", email: `precheck-course-${key}@example.test`, passwordHash: "disposable-test-only" },
  });
  const member = await db.vendorMember.create({ data: { vendorId, userId: user.id, role: "member" } });
  const team = await db.salesTeam.create({ data: { vendorId, name: "合成團隊", slug: `precheck-team-${key}` } });
  const membership = await db.teamMembership.create({ data: { vendorId, teamId: team.id, vendorMemberId: member.id } });
  const allocation = await db.courseCommissionAllocation.create({
    data: {
      vendorId, paymentTransactionId: payment.transactionId, productId: payment.productId,
      recipientMembershipId: membership.id, recipientRole: "content_owner", policyVersion: 1,
      grossAmountCents: PRICE_CENTS, shareBps: 10_000, amountCents: PRICE_CENTS, currency: "TWD",
      deduplicationKey: `course-allocation:v1:${payment.transactionId}:content_owner`,
    },
  });
  await appendCourseCommissionLedgerEntry(db, {
    vendorId, courseCommissionAllocationId: allocation.id, entryType: "accrual", providerName: "payuni",
    eventIdentity: `paid:${payment.transactionId}`, amountCents: PRICE_CENTS, occurredAt: new Date(),
  });
  return allocation.id;
}

async function courseLedger(vendorId: string, allocationId: string) {
  return db.courseCommissionLedgerEntry.findMany({
    where: { vendorId, courseCommissionAllocationId: allocationId },
    orderBy: { createdAt: "asc" },
    select: { entryType: true, amountCents: true },
  });
}

async function refundRows(transactionId: string) {
  return db.refundRecord.findMany({
    where: { paymentTransactionId: transactionId },
    orderBy: { createdAt: "asc" },
    select: { id: true, status: true, refundAmountCents: true, providerEventId: true },
  });
}

async function waitFor(condition: () => boolean, timeoutMs = 10_000) {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
}

beforeAll(() => {
  process.env.CSRF_SECRET ??= "synthetic-refund-precheck-test-secret-32-bytes";
});

beforeEach(() => {
  spies.refundPayment.mockReset();
  spies.refundPayment.mockImplementation(async () => ({ providerEventId: null }));
  spies.captureOperationalError.mockClear();
});

afterAll(async () => {
  await db.auditLog.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.webhookEvent.deleteMany({ where: { vendorId: { in: vendorIds } } });
  // Append-only refund, order and ledger rows stay in the disposable database
  // like the other payment DB tests leave them.
  await db.$disconnect();
});

describe("PayUni refund pre-provider check (A8-03)", () => {
  it("refuses an order that cannot take a refund without calling PayUni or reserving anything", async () => {
    const owner = await vendor("order");
    // Money recorded as paid, but the canonical order never became paid.
    const payment = await payUniPayment(owner.id, { paid: false });

    await expect(refund(owner.id, payment.transactionId, 4_000)).resolves.toEqual({ disposition: "validation_failed", reason: "order_not_refundable" });

    expect(spies.refundPayment).toHaveBeenCalledTimes(0);
    expect(await refundRows(payment.transactionId)).toEqual([]);
    expect(await db.webhookEvent.count({ where: { vendorId: owner.id } })).toBe(0);
    await expect(db.commerceOrder.findUniqueOrThrow({ where: { id: payment.orderId } })).resolves.toMatchObject({ refundedAmountCents: 0 });
  });

  it.each([
    ["an amount above the remaining refundable amount", 4_000, { gateway: 0, platform: 0 }, 6_001, "amount_exceeds_remaining"],
    ["a gateway fee above the remaining fee", 1_000, { gateway: 301, platform: 0 }, 0, "fee_exceeds_remaining"],
    ["a platform fee above the remaining fee", 1_000, { gateway: 0, platform: 201 }, 0, "fee_exceeds_remaining"],
  ] as const)("refuses %s before PayUni is called", async (_label, firstAmount, fees, secondAmount, reason) => {
    const owner = await vendor("amount");
    const payment = await payUniPayment(owner.id);
    if (secondAmount > 0) {
      expect((await refund(owner.id, payment.transactionId, firstAmount)).disposition).toBe("completed");
      spies.refundPayment.mockClear();
      await expect(refund(owner.id, payment.transactionId, secondAmount)).resolves.toEqual({ disposition: "validation_failed", reason });
    } else {
      await expect(refund(owner.id, payment.transactionId, firstAmount, fees)).resolves.toEqual({ disposition: "validation_failed", reason });
    }
    expect(spies.refundPayment).toHaveBeenCalledTimes(0);
    expect((await refundRows(payment.transactionId)).filter((row) => row.status === "pending")).toEqual([]);
  });

  it("refuses a payment that is already fully refunded before PayUni is called", async () => {
    const owner = await vendor("refunded");
    const payment = await payUniPayment(owner.id);
    expect((await refund(owner.id, payment.transactionId, PRICE_CENTS)).disposition).toBe("completed");
    spies.refundPayment.mockClear();

    await expect(refund(owner.id, payment.transactionId, 1)).resolves.toEqual({ disposition: "validation_failed", reason: "transaction_not_refundable" });
    expect(spies.refundPayment).toHaveBeenCalledTimes(0);
  });

  it("refuses a platform subscription full refund whose subscription the projection could not end", async () => {
    const owner = await vendor("subscription");
    const transaction = await db.paymentTransaction.create({
      data: {
        vendorId: owner.id, providerName: "payuni", providerTradeNo: `TRADE-${randomUUID().slice(0, 12)}`,
        orderNumber: `PLAN-${randomUUID()}`, paymentMode: "platform", grossAmountCents: 3_000, netAmountCents: 3_000,
        status: "paid", metadata: { billingPurpose: "platform_subscription_checkout", platformSubscriptionId: "missing-subscription", billingPlanId: "missing-plan" },
      },
    });

    await expect(refund(owner.id, transaction.id, 3_000)).resolves.toEqual({ disposition: "validation_failed", reason: "platform_subscription_mismatch" });
    expect(spies.refundPayment).toHaveBeenCalledTimes(0);
    expect(await refundRows(transaction.id)).toEqual([]);
  });

  it("calls PayUni exactly once for a refundable payment and books the refund", async () => {
    const owner = await vendor("ok");
    const payment = await payUniPayment(owner.id);

    const result = await refund(owner.id, payment.transactionId, 4_000, { gateway: 100, platform: 50 });

    expect(result).toMatchObject({ disposition: "completed", transaction: { status: "partially_refunded", refundedAmountCents: 4_000 } });
    expect(spies.refundPayment).toHaveBeenCalledTimes(1);
    // Server-owned amounts and the payment read inside the reservation, never a caller value.
    expect(spies.refundPayment).toHaveBeenCalledWith(expect.objectContaining({
      refundAmountCents: 4_000,
      transaction: expect.objectContaining({ id: payment.transactionId, vendorId: owner.id }),
    }));
    expect(await refundRows(payment.transactionId)).toEqual([
      expect.objectContaining({ status: "processed", refundAmountCents: 4_000 }),
    ]);
    await expect(db.commerceOrder.findUniqueOrThrow({ where: { id: payment.orderId } }))
      .resolves.toMatchObject({ status: "partially_refunded", refundedAmountCents: 4_000 });
    expect(await db.webhookEvent.count({ where: { vendorId: owner.id } })).toBe(0);
    expect(spies.captureOperationalError).not.toHaveBeenCalled();
  });

  // A19-03: PostgreSQL aborts a transaction on a precondition read and Prisma
  // reports it without a `code`. Transactions are numbered from the first
  // reservation attempt; every other statement runs on the real database.
  function dbAbortingPreconditionRead(abortedTransactions: number[]) {
    let transactions = 0;
    const wrapped = new Proxy(db, {
      get(target, property) {
        if (property !== "$transaction") return Reflect.get(target, property, target) as unknown;
        return (callback: (tx: Prisma.TransactionClient) => Promise<unknown>, options: object) => {
          transactions += 1;
          const abort = abortedTransactions.includes(transactions);
          return target.$transaction((tx) => callback(!abort ? tx : new Proxy(tx, {
            get(txTarget, txProperty) {
              if (txProperty !== "courseCommissionAllocation") return Reflect.get(txTarget, txProperty, txTarget) as unknown;
              return { findMany: async () => { throw new Prisma.PrismaClientUnknownRequestError("ConnectorError: could not serialize access due to read/write dependencies among transactions", { clientVersion: "synthetic" }); } };
            },
          })), options);
        };
      },
    });
    return { wrapped, transactions: () => transactions };
  }

  function refundThrough(client: typeof db, vendorId: string, transactionId: string) {
    return executePayUniRefund({
      db: client, vendorId, transactionId, refundAmountCents: 4_000, gatewayFeeRefundCents: 0, platformFeeRefundCents: 0, reason: "合成退款", actor,
    });
  }

  it("retries a conflict without a code in the reservation and in the completion, with one PayUni call and one booking (A19-03)", async () => {
    const owner = await vendor("codeless-retry");
    const payment = await payUniPayment(owner.id);
    // 1 aborted + 2 reserved, PayUni, 3 aborted + 4 aborted + 5 booked.
    const { wrapped, transactions } = dbAbortingPreconditionRead([1, 3, 4]);

    await expect(refundThrough(wrapped, owner.id, payment.transactionId)).resolves.toMatchObject({ disposition: "completed", transaction: { refundedAmountCents: 4_000 } });

    expect(transactions()).toBe(5);
    expect(spies.refundPayment).toHaveBeenCalledTimes(1);
    expect(await refundRows(payment.transactionId)).toEqual([expect.objectContaining({ status: "processed", refundAmountCents: 4_000 })]);
    await expect(db.commerceOrder.findUniqueOrThrow({ where: { id: payment.orderId } })).resolves.toMatchObject({ refundedAmountCents: 4_000 });
    expect(await db.webhookEvent.count({ where: { vendorId: owner.id } })).toBe(0);
  });

  it("answers transaction_conflict when that conflict outlasts the reservation retries, without calling PayUni (A19-03)", async () => {
    const owner = await vendor("codeless-reserve");
    const payment = await payUniPayment(owner.id);
    const { wrapped, transactions } = dbAbortingPreconditionRead([1, 2, 3]);

    await expect(refundThrough(wrapped, owner.id, payment.transactionId)).resolves.toEqual({ disposition: "validation_failed", reason: "transaction_conflict" });

    expect(transactions()).toBe(3);
    expect(spies.refundPayment).not.toHaveBeenCalled();
    expect(await refundRows(payment.transactionId)).toEqual([]);
  });

  it("records a transaction_conflict reconciliation item when it outlasts the completion retries, with one PayUni call (A19-03)", async () => {
    const owner = await vendor("codeless-complete");
    const payment = await payUniPayment(owner.id);
    const { wrapped, transactions } = dbAbortingPreconditionRead([2, 3, 4]);

    await expect(refundThrough(wrapped, owner.id, payment.transactionId)).resolves.toEqual({ disposition: "completion_pending_reconciliation" });

    expect(transactions()).toBe(4);
    expect(spies.refundPayment).toHaveBeenCalledTimes(1);
    expect(await refundRows(payment.transactionId)).toEqual([expect.objectContaining({ status: "pending", refundAmountCents: 4_000 })]);
    await expect(db.webhookEvent.findMany({ where: { vendorId: owner.id } })).resolves.toEqual([
      expect.objectContaining({ payload: { reconciliation: expect.objectContaining({ failure: "transaction_conflict" }) } }),
    ]);
    // The pending reservation still blocks a second refund before PayUni.
    await expect(refund(owner.id, payment.transactionId, 1_000)).resolves.toEqual({ disposition: "validation_failed", reason: "refund_in_progress" });
    expect(spies.refundPayment).toHaveBeenCalledTimes(1);
  });

  it("refuses another vendor's payment: no PayUni call, no reservation on either vendor", async () => {
    const owner = await vendor("owner");
    const other = await vendor("other");
    const payment = await payUniPayment(owner.id);

    // Indistinguishable from a missing payment: nothing about the other vendor leaks.
    await expect(refund(other.id, payment.transactionId, 1_000)).resolves.toEqual({ disposition: "validation_failed", reason: "transaction_not_found" });

    expect(spies.refundPayment).toHaveBeenCalledTimes(0);
    expect(await refundRows(payment.transactionId)).toEqual([]);
    expect(await db.refundRecord.count({ where: { vendorId: other.id } })).toBe(0);
    await expect(db.paymentTransaction.findUniqueOrThrow({ where: { id: payment.transactionId } }))
      .resolves.toMatchObject({ status: "paid", refundedAmountCents: 0 });
  });

  it("lets at most one of several simultaneous refunds of one payment reach PayUni", async () => {
    const owner = await vendor("concurrent");
    const payment = await payUniPayment(owner.id);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    // PayUni answers only after every other request has finished: a second
    // provider call would wait here too and the others could never all finish.
    spies.refundPayment.mockImplementation(async () => {
      await gate;
      return { providerEventId: null };
    });

    const settled: Array<Awaited<ReturnType<typeof refund>>> = [];
    const runs = Array.from({ length: 4 }, () => refund(owner.id, payment.transactionId, 1_000).then((result) => {
      settled.push(result);
      return result;
    }));
    const othersFinished = await waitFor(() => settled.length >= 3);
    release();
    const results = await Promise.all(runs);

    expect(othersFinished).toBe(true);
    expect(spies.refundPayment).toHaveBeenCalledTimes(1);
    expect(results.filter((result) => result.disposition === "completed")).toHaveLength(1);
    const refused = results.filter((result) => result.disposition === "validation_failed");
    expect(refused).toHaveLength(3);
    // Each refusal is a fixed reason: another reservation is pending, or the
    // serialization conflict outlasted the retries. Never a PayUni call.
    for (const result of refused) {
      expect(["refund_in_progress", "transaction_conflict"]).toContain(result.reason);
    }
    expect(await refundRows(payment.transactionId)).toEqual([
      expect.objectContaining({ status: "processed", refundAmountCents: 1_000 }),
    ]);
    await expect(db.paymentTransaction.findUniqueOrThrow({ where: { id: payment.transactionId } }))
      .resolves.toMatchObject({ status: "partially_refunded", refundedAmountCents: 1_000 });
  });

  it("keeps a refund PayUni accepted but the completion could not book as a pending reservation with a manual reconciliation item and an alert", async () => {
    const owner = await vendor("completion");
    const payment = await payUniPayment(owner.id);
    // While PayUni processes this refund, another path refunds the payment in full
    // (simulated directly; for example finance booked it on the refund
    // reconciliation page meanwhile): the completion check now fails.
    spies.refundPayment.mockImplementation(async () => {
      await db.paymentTransaction.update({
        where: { id: payment.transactionId },
        data: { status: "refunded", refundedAmountCents: PRICE_CENTS },
      });
      return { providerEventId: null };
    });

    await expect(refund(owner.id, payment.transactionId, 4_000)).resolves.toEqual({ disposition: "completion_pending_reconciliation" });

    expect(spies.refundPayment).toHaveBeenCalledTimes(1);
    const rows = await refundRows(payment.transactionId);
    expect(rows).toEqual([
      expect.objectContaining({ status: "pending", refundAmountCents: 4_000, providerEventId: expect.stringMatching(/^request:[0-9a-f]{32}$/) }),
    ]);
    const events = await db.webhookEvent.findMany({ where: { vendorId: owner.id } });
    expect(events).toEqual([expect.objectContaining({
      provider: "payuni",
      eventId: `manual:refund-completion:${rows[0]!.id}`,
      eventType: "manual_reconciliation",
      status: "needs_manual_reconciliation",
      vendorId: owner.id,
      payload: {
        reconciliation: expect.objectContaining({
          reason: "refund_completed_at_provider_not_booked",
          failure: "transaction_not_refundable",
          matchedTransaction: payment.transactionId,
          refundRecordId: rows[0]!.id,
          refundAmountCents: 4_000,
        }),
      },
    })]);
    expect(spies.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), {
      source: "payuni_refund",
      operation: "refund_completed_at_provider_not_booked",
      provider: "payuni",
      status: "transaction_not_refundable",
      refundRecordId: rows[0]!.id,
      webhookEventId: events[0]!.id,
    }, { level: "error", fingerprint: ["payuni-refund-completion-failed", "transaction_not_refundable"] });
    // Nothing of this refund was booked on the order.
    await expect(db.commerceOrder.findUniqueOrThrow({ where: { id: payment.orderId } }))
      .resolves.toMatchObject({ status: "paid", refundedAmountCents: 0 });
    // Finance closes it only with an explained "other" reason; closing changes no money.
    expect(allowedManualReconciliationCloseReasons(events[0]!)).toEqual(["other"]);
    for (const reason of ["refunded_at_provider", "provider_not_collected", "duplicate_or_test"] as const) {
      await expect(closeManualReconciliationEvent({ webhookEventId: events[0]!.id, actorId: "synthetic-finance", reason, note: "合成" }))
        .resolves.toEqual({ status: "reason_not_allowed" });
    }
    await expect(closeManualReconciliationEvent({ webhookEventId: events[0]!.id, actorId: "synthetic-finance", reason: "other", note: "合成：已在退款對帳頁記帳" }))
      .resolves.toEqual({ status: "closed", webhookEventId: events[0]!.id, transactionId: payment.transactionId, hold: "none" });
    expect(await refundRows(payment.transactionId)).toEqual([expect.objectContaining({ status: "pending", refundAmountCents: 4_000 })]);

    // The pending reservation blocks every further refund of this payment before PayUni.
    spies.refundPayment.mockClear();
    await db.paymentTransaction.update({ where: { id: payment.transactionId }, data: { status: "partially_refunded", refundedAmountCents: 0 } });
    await expect(refund(owner.id, payment.transactionId, 1_000)).resolves.toEqual({ disposition: "validation_failed", reason: "refund_in_progress" });
    expect(spies.refundPayment).toHaveBeenCalledTimes(0);
  });

  it("books a partial refund against a course commission allocation that still has a balance", async () => {
    const owner = await vendor("course-ok");
    const payment = await payUniPayment(owner.id);
    const allocationId = await courseAllocation(owner.id, payment);

    await expect(refund(owner.id, payment.transactionId, 4_000)).resolves.toMatchObject({ disposition: "completed" });

    expect(spies.refundPayment).toHaveBeenCalledTimes(1);
    const ledger = await courseLedger(owner.id, allocationId);
    expect(ledger).toHaveLength(2);
    expect(ledger).toEqual(expect.arrayContaining([
      { entryType: "accrual", amountCents: PRICE_CENTS },
      { entryType: "refund", amountCents: -4_000 },
    ]));
  });

  it.each([
    ["a partial refund", 4_000],
    ["a full refund", PRICE_CENTS],
  ])("refuses %s of a course allocation a lost dispute already reversed, before PayUni is called (review m-1)", async (_label, amount) => {
    const owner = await vendor("course-dispute");
    const payment = await payUniPayment(owner.id);
    const allocationId = await courseAllocation(owner.id, payment);
    await appendCourseDisputeLedgerEntry(db, {
      vendorId: owner.id, courseCommissionAllocationId: allocationId, entryType: "dispute_opened",
      providerName: "payuni", eventIdentity: "synthetic-dispute-opened", disputeCaseId: "synthetic-case", occurredAt: new Date(),
    });
    await appendCourseDisputeLedgerEntry(db, {
      vendorId: owner.id, courseCommissionAllocationId: allocationId, entryType: "dispute_lost",
      providerName: "payuni", eventIdentity: "synthetic-dispute-lost", disputeCaseId: "synthetic-case", occurredAt: new Date(),
    });

    await expect(refund(owner.id, payment.transactionId, amount))
      .resolves.toEqual({ disposition: "validation_failed", reason: "course_allocation_mismatch" });

    expect(spies.refundPayment).toHaveBeenCalledTimes(0);
    expect(await refundRows(payment.transactionId)).toEqual([]);
    expect(await db.webhookEvent.count({ where: { vendorId: owner.id } })).toBe(0);
    // The ledger is unchanged by the refused refund: accrual, opened and lost only.
    expect((await courseLedger(owner.id, allocationId)).map((entry) => entry.entryType).sort())
      .toEqual(["accrual", "dispute_lost", "dispute_opened"]);
  });
});
