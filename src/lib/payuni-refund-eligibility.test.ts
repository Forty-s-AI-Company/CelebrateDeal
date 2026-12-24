import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A8-03 (review m-4): the accounting preconditions of the PayUni pre-provider
// check that the DB tests do not reach. The order and platform subscription
// rules have their own tests; here they pass, so each case isolates one rule.
const mocks = vi.hoisted(() => ({
  assertCommerceOrderAcceptsPaymentRefund: vi.fn(),
  assertPlatformSubscriptionRefundProjectable: vi.fn(),
}));

vi.mock("@/lib/commerce-orders", () => ({
  assertCommerceOrderAcceptsPaymentRefund: mocks.assertCommerceOrderAcceptsPaymentRefund,
}));
vi.mock("@/lib/platform-subscription-refund", () => ({
  assertPlatformSubscriptionRefundProjectable: mocks.assertPlatformSubscriptionRefundProjectable,
}));

import { assertPayUniRefundBookable, PayUniRefundIneligibleError } from "@/lib/payuni-refund-eligibility";

const payment = {
  id: "synthetic-transaction",
  vendorId: "synthetic-vendor",
  providerName: "payuni",
  providerTradeNo: "SYNTHETIC-TRADE",
  status: "paid",
  grossAmountCents: 1_000,
  refundedAmountCents: 0,
  gatewayFeeCents: 30,
  platformFeeCents: 20,
};

function fakeTx(options: {
  commission?: { merchantCalculationId: string | null } | null;
  calculation?: { checkout: { paymentTransactionId: string } } | null;
  calculationError?: unknown;
  courseAllocations?: Array<{ id: string; recipientRole: string; shareBps: number }>;
  courseBalanceCents?: number;
} = {}) {
  const tx = {
    paymentTransaction: { findFirst: vi.fn().mockResolvedValue(payment) },
    refundRecord: {
      count: vi.fn().mockResolvedValue(0),
      aggregate: vi.fn().mockResolvedValue({ _sum: { refundAmountCents: null, gatewayFeeRefundCents: null, platformFeeRefundCents: null } }),
    },
    affiliateCommission: { findFirst: vi.fn().mockResolvedValue(options.commission ?? null) },
    merchantAffiliateCalculation: {
      findFirst: options.calculationError
        ? vi.fn().mockRejectedValue(options.calculationError)
        : vi.fn().mockResolvedValue(options.calculation ?? null),
    },
    courseCommissionAllocation: { findMany: vi.fn().mockResolvedValue(options.courseAllocations ?? []) },
    courseCommissionLedgerEntry: { aggregate: vi.fn().mockResolvedValue({ _sum: { amountCents: options.courseBalanceCents ?? 0 } }) },
  };
  return { tx, client: tx as never };
}

const request = {
  vendorId: "synthetic-vendor",
  transactionId: "synthetic-transaction",
  refundAmountCents: 400,
  gatewayFeeRefundCents: 0,
  platformFeeRefundCents: 0,
};

async function reasonOf(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  return error instanceof PayUniRefundIneligibleError ? error.reason : error;
}

beforeEach(() => {
  mocks.assertCommerceOrderAcceptsPaymentRefund.mockReset().mockResolvedValue(undefined);
  mocks.assertPlatformSubscriptionRefundProjectable.mockReset().mockResolvedValue(undefined);
});

describe("assertPayUniRefundBookable accounting preconditions", () => {
  it("refuses a merchant affiliate calculation that belongs to another payment", async () => {
    const { tx, client } = fakeTx({
      commission: { merchantCalculationId: "synthetic-calculation" },
      calculation: { checkout: { paymentTransactionId: "another-transaction" } },
    });

    expect(await reasonOf(assertPayUniRefundBookable(client, request))).toBe("affiliate_calculation_mismatch");
    // Both reads are bound to the payment's vendor.
    expect(tx.affiliateCommission.findFirst).toHaveBeenCalledWith({
      where: { vendorId: "synthetic-vendor", sourceType: "webhook", sourceId: "synthetic-transaction" },
      select: { merchantCalculationId: true },
    });
    expect(tx.merchantAffiliateCalculation.findFirst).toHaveBeenCalledWith({
      where: { id: "synthetic-calculation", vendorId: "synthetic-vendor" },
      include: { checkout: true },
    });
  });

  it("refuses a missing merchant affiliate calculation", async () => {
    const { client } = fakeTx({ commission: { merchantCalculationId: "synthetic-calculation" }, calculation: null });

    expect(await reasonOf(assertPayUniRefundBookable(client, request))).toBe("affiliate_calculation_mismatch");
  });

  it("passes a merchant affiliate calculation of this payment", async () => {
    const { client } = fakeTx({
      commission: { merchantCalculationId: "synthetic-calculation" },
      calculation: { checkout: { paymentTransactionId: "synthetic-transaction" } },
    });

    await expect(assertPayUniRefundBookable(client, request)).resolves.toBe(payment);
  });

  it("passes a database conflict through instead of calling it a business rule", async () => {
    const conflict = Object.assign(new Error("synthetic conflict"), { code: "P2034" });
    const { client } = fakeTx({ commission: { merchantCalculationId: "synthetic-calculation" }, calculationError: conflict });

    expect(await reasonOf(assertPayUniRefundBookable(client, request))).toBe(conflict);
  });

  // A19-03: Prisma reports some aborts as an unknown request error, without a `code`.
  it.each([
    "could not serialize access due to read/write dependencies among transactions",
    "deadlock detected",
  ])("passes a conflict without a code through every precondition: %s", async (message) => {
    const conflict = new Prisma.PrismaClientUnknownRequestError(message, { clientVersion: "synthetic" });
    expect("code" in conflict).toBe(false);

    mocks.assertCommerceOrderAcceptsPaymentRefund.mockRejectedValueOnce(conflict);
    expect(await reasonOf(assertPayUniRefundBookable(fakeTx().client, request))).toBe(conflict);

    mocks.assertPlatformSubscriptionRefundProjectable.mockRejectedValueOnce(conflict);
    expect(await reasonOf(assertPayUniRefundBookable(fakeTx().client, request))).toBe(conflict);

    const calculation = fakeTx({ commission: { merchantCalculationId: "synthetic-calculation" }, calculationError: conflict });
    expect(await reasonOf(assertPayUniRefundBookable(calculation.client, request))).toBe(conflict);

    const course = fakeTx();
    course.tx.courseCommissionAllocation.findMany.mockRejectedValueOnce(conflict);
    expect(await reasonOf(assertPayUniRefundBookable(course.client, request))).toBe(conflict);
  });

  it("still names the business rule for an error that only mentions a conflict or is another unknown failure", async () => {
    mocks.assertCommerceOrderAcceptsPaymentRefund.mockRejectedValueOnce(new Error("deadlock detected"));
    expect(await reasonOf(assertPayUniRefundBookable(fakeTx().client, request))).toBe("order_not_refundable");

    mocks.assertCommerceOrderAcceptsPaymentRefund.mockRejectedValueOnce(new Prisma.PrismaClientUnknownRequestError("synthetic connector failure", { clientVersion: "synthetic" }));
    expect(await reasonOf(assertPayUniRefundBookable(fakeTx().client, request))).toBe("order_not_refundable");
  });

  it("refuses a refund the course commission ledger can no longer absorb", async () => {
    const { tx, client } = fakeTx({
      courseAllocations: [{ id: "synthetic-allocation", recipientRole: "content_owner", shareBps: 10_000 }],
      courseBalanceCents: 0,
    });

    expect(await reasonOf(assertPayUniRefundBookable(client, request))).toBe("course_allocation_mismatch");
    expect(tx.courseCommissionAllocation.findMany).toHaveBeenCalledWith({
      where: { vendorId: "synthetic-vendor", paymentTransactionId: "synthetic-transaction" },
      orderBy: { recipientRole: "asc" },
    });
  });

  it("passes a course allocation with enough balance", async () => {
    const { client } = fakeTx({
      courseAllocations: [{ id: "synthetic-allocation", recipientRole: "content_owner", shareBps: 10_000 }],
      courseBalanceCents: 1_000,
    });

    await expect(assertPayUniRefundBookable(client, request)).resolves.toBe(payment);
  });
});
