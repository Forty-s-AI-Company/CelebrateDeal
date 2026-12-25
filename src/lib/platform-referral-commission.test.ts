import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  attributionFindUnique: vi.fn(),
  commissionFindUnique: vi.fn(),
  commissionFindFirst: vi.fn(),
  commissionCreate: vi.fn(),
  commissionUpdate: vi.fn(),
  ledgerFindUnique: vi.fn(),
  ledgerFindMany: vi.fn(),
  ledgerAggregate: vi.fn(),
  ledgerCreate: vi.fn(),
  stopFindUnique: vi.fn(),
  paymentFindFirst: vi.fn(),
}));

const db = {
  platformReferralAttribution: { findUnique: mocks.attributionFindUnique },
  platformReferralCommission: {
    findUnique: mocks.commissionFindUnique,
    findFirst: mocks.commissionFindFirst,
    create: mocks.commissionCreate,
    update: mocks.commissionUpdate,
  },
  platformReferralCommissionLedgerEntry: {
    findUnique: mocks.ledgerFindUnique,
    findMany: mocks.ledgerFindMany,
    aggregate: mocks.ledgerAggregate,
    create: mocks.ledgerCreate,
  },
  platformReferralVendorStop: { findUnique: mocks.stopFindUnique },
  platformReferralPayout: { findUnique: vi.fn(async () => null) },
  paymentTransaction: { findFirst: mocks.paymentFindFirst },
  vendorSubscription: { findFirst: vi.fn(async () => null) },
};

import {
  accruePlatformReferralCommission,
  appendPlatformReferralCommissionLedgerEntry,
  appendPlatformReferralDisputeLedgerEntry,
  applyPlatformReferralDispute,
  applyPlatformReferralRefund,
  type PlatformReferralAccrualDb,
  type PlatformReferralReversalDb,
} from "@/lib/platform-referral-commission";

const occurredAt = new Date("2026-07-15T12:00:00.000Z");
const commission = {
  id: "platform-commission-1",
  ownerUserId: "user-1",
  vendorId: "vendor-1",
  subscriptionId: "subscription-1",
  paymentTransactionId: "transaction-1",
  kind: "first_payment",
  invoiceId: null,
  codeSnapshot: "EDEN10",
  commissionRateBpsSnapshot: 1000,
  grossAmountCents: 10_000,
  paidAmountCents: 10_000,
  commissionAmountCents: 1_000,
  currency: "TWD",
  monthKey: "2026-07",
  serviceMonthKey: "2026-07",
  status: "pending",
};
const typedDb = db as unknown as PlatformReferralAccrualDb & PlatformReferralReversalDb;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.attributionFindUnique.mockResolvedValue({
    ownerUserId: "user-1",
    codeSnapshot: "EDEN10",
    commissionRateBpsSnapshot: 1000,
    subscription: { vendorId: "vendor-1" },
    referralCode: { selfServeOwnerUserId: null },
    owner: { status: "active" },
  });
  mocks.commissionFindUnique.mockResolvedValue(null);
  mocks.commissionFindFirst.mockResolvedValue(null);
  mocks.commissionCreate.mockResolvedValue(commission);
  mocks.commissionUpdate.mockResolvedValue({ ...commission, status: "pending" });
  mocks.ledgerFindUnique.mockResolvedValue(null);
  mocks.ledgerFindMany.mockResolvedValue([]);
  mocks.ledgerAggregate.mockResolvedValue({ _sum: { amountCents: 1000 } });
  mocks.ledgerCreate.mockResolvedValue({ id: "ledger-1", amountCents: 1000 });
  mocks.stopFindUnique.mockResolvedValue(null);
  mocks.paymentFindFirst.mockResolvedValue({ createdAt: new Date("2026-07-15T11:00:00.000Z") });
});

describe("platform referral commission domain", () => {
  it("accrues only from immutable subscription attribution after a paid callback", async () => {
    await expect(accruePlatformReferralCommission(typedDb, {
      vendorId: "vendor-1",
      subscriptionId: "subscription-1",
      paymentTransactionId: "transaction-1",
      providerName: "payuni",
      eventIdentity: "provider-paid-1",
      grossAmountCents: 10_000,
      currency: "twd",
      occurredAt,
      hasRefundedOrder: false,
    })).resolves.toEqual(commission);

    expect(mocks.attributionFindUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { subscriptionId: "subscription-1" },
    }));
    expect(mocks.commissionCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        ownerUserId: "user-1",
        vendorId: "vendor-1",
        subscriptionId: "subscription-1",
        paymentTransactionId: "transaction-1",
        kind: "first_payment",
        invoiceId: null,
        codeSnapshot: "EDEN10",
        commissionRateBpsSnapshot: 1000,
        grossAmountCents: 10_000,
        paidAmountCents: 10_000,
        commissionAmountCents: 1_000,
        currency: "TWD",
        monthKey: "2026-07",
        serviceMonthKey: "2026-07",
        status: "pending",
      }),
    });
    expect(mocks.commissionFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { kind: "first_payment", OR: [{ subscriptionId: "subscription-1" }, { vendorId: "vendor-1" }] },
    }));
    expect(mocks.ledgerCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        platformReferralCommissionId: commission.id,
        entryType: "accrual",
        amountCents: 1_000,
        eventIdentity: "paid:provider-paid-1",
      }),
    }));
  });

  it.each([
    ["stopped now", { resumedAt: null }, true],
    ["resumed after this payment's checkout started", { resumedAt: new Date("2026-07-15T11:30:00.000Z") }, true],
    ["resumed before this payment's checkout started", { resumedAt: new Date("2026-07-15T10:00:00.000Z") }, false],
  ])("honours a platform administrator's vendor stop (review A8): %s", async (_label, stop, blocked) => {
    mocks.stopFindUnique.mockResolvedValueOnce(stop);
    const result = await accruePlatformReferralCommission(typedDb, {
      vendorId: "vendor-1",
      subscriptionId: "subscription-1",
      paymentTransactionId: "transaction-1",
      providerName: "payuni",
      eventIdentity: "provider-paid-1",
      grossAmountCents: 10_000,
      currency: "TWD",
      occurredAt,
      hasRefundedOrder: false,
    });

    expect(mocks.stopFindUnique).toHaveBeenCalledWith({ where: { vendorId: "vendor-1" }, select: { resumedAt: true } });
    if (blocked) {
      expect(result).toBeNull();
      expect(mocks.commissionCreate).not.toHaveBeenCalled();
      expect(mocks.ledgerCreate).not.toHaveBeenCalled();
    } else {
      expect(result).toEqual(commission);
    }
    if (stop.resumedAt) {
      // The checkout start is read bound to the same vendor.
      expect(mocks.paymentFindFirst).toHaveBeenCalledWith({ where: { id: "transaction-1", vendorId: "vendor-1" }, select: { createdAt: true } });
    }
  });

  it("returns the commission already recorded for this payment even after the vendor was stopped", async () => {
    mocks.commissionFindUnique.mockResolvedValueOnce(commission);
    mocks.stopFindUnique.mockResolvedValue({ resumedAt: null });

    await expect(accruePlatformReferralCommission(typedDb, {
      vendorId: "vendor-1",
      subscriptionId: "subscription-1",
      paymentTransactionId: "transaction-1",
      providerName: "payuni",
      eventIdentity: "provider-paid-1",
      grossAmountCents: 10_000,
      currency: "TWD",
      occurredAt,
      hasRefundedOrder: false,
    })).resolves.toEqual(commission);
    expect(mocks.commissionCreate).not.toHaveBeenCalled();
  });

  it.each(["held", "disabled"])("creates no new commission when the referrer's account is %s", async (status) => {
    mocks.attributionFindUnique.mockResolvedValueOnce({
      ownerUserId: "user-1",
      codeSnapshot: "EDEN10",
      commissionRateBpsSnapshot: 1000,
      subscription: { vendorId: "vendor-1" },
    referralCode: { selfServeOwnerUserId: null },
      owner: { status },
    });

    await expect(accruePlatformReferralCommission(typedDb, {
      vendorId: "vendor-1",
      subscriptionId: "subscription-1",
      paymentTransactionId: "transaction-1",
      providerName: "payuni",
      eventIdentity: "provider-paid-held",
      grossAmountCents: 10_000,
      currency: "TWD",
      occurredAt,
      hasRefundedOrder: false,
    })).resolves.toBeNull();
    expect(mocks.commissionCreate).not.toHaveBeenCalled();
    expect(mocks.ledgerCreate).not.toHaveBeenCalled();
  });

  it("fails closed for a cross-vendor subscription and never creates commission", async () => {
    mocks.attributionFindUnique.mockResolvedValueOnce({
      ownerUserId: "user-1",
      codeSnapshot: "EDEN10",
      commissionRateBpsSnapshot: 1000,
      subscription: { vendorId: "different-vendor" },
      owner: { status: "active" },
    });

    await expect(accruePlatformReferralCommission(typedDb, {
      vendorId: "vendor-1",
      subscriptionId: "subscription-1",
      paymentTransactionId: "transaction-1",
      providerName: "payuni",
      eventIdentity: "provider-paid-2",
      grossAmountCents: 10_000,
      currency: "TWD",
      occurredAt,
      hasRefundedOrder: false,
    })).resolves.toBeNull();
    expect(mocks.commissionCreate).not.toHaveBeenCalled();
  });

  it("replays an existing payment transaction without a second commission", async () => {
    mocks.commissionFindUnique.mockResolvedValueOnce(commission);

    await expect(accruePlatformReferralCommission(typedDb, {
      vendorId: "vendor-1",
      subscriptionId: "subscription-1",
      paymentTransactionId: "transaction-1",
      providerName: "payuni",
      eventIdentity: "provider-paid-retry",
      grossAmountCents: 10_000,
      currency: "TWD",
      occurredAt,
      hasRefundedOrder: false,
    })).resolves.toEqual(commission);
    expect(mocks.commissionCreate).not.toHaveBeenCalled();
    expect(mocks.ledgerCreate).not.toHaveBeenCalled();
  });

  it("does not accrue a second first-payment commission on the same subscription or vendor", async () => {
    mocks.commissionFindFirst.mockResolvedValueOnce({ id: "initial-commission" });

    await expect(accruePlatformReferralCommission(typedDb, {
      vendorId: "vendor-1",
      subscriptionId: "subscription-1",
      paymentTransactionId: "renewal-transaction-1",
      providerName: "payuni",
      eventIdentity: "provider-renewal-paid-1",
      grossAmountCents: 10_000,
      currency: "twd",
      occurredAt: occurredAt,
      hasRefundedOrder: false,
    })).resolves.toBeNull();

    expect(mocks.commissionCreate).not.toHaveBeenCalled();
    expect(mocks.ledgerCreate).not.toHaveBeenCalled();
  });

  it("applies a partial refund once and preserves the original commission snapshot", async () => {
    mocks.commissionFindUnique.mockResolvedValue(commission);
    mocks.ledgerAggregate.mockResolvedValue({ _sum: { amountCents: 1_000 } });

    await expect(applyPlatformReferralRefund(typedDb, {
      paymentTransactionId: "transaction-1",
      providerName: "payuni",
      eventIdentity: "provider-refund-1",
      refundAmountCents: 5_000,
      isFullRefund: false,
      occurredAt,
    })).resolves.toMatchObject({ status: "pending" });

    expect(mocks.ledgerCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ entryType: "refund", amountCents: -500 }),
    }));
    expect(mocks.commissionUpdate).toHaveBeenCalledWith({
      where: { id: commission.id },
      data: { status: "pending" },
    });
  });

  it("reverses a renewal's partial refund in proportion to what the payment collected, not the monthly fee", async () => {
    // Invoice total NT$1,500 (monthly fee NT$1,000 + other fees NT$500); commission 20% of the fee = NT$200.
    mocks.commissionFindUnique.mockResolvedValue({
      ...commission,
      kind: "renewal",
      invoiceId: "invoice-1",
      commissionRateBpsSnapshot: 2000,
      grossAmountCents: 100_000,
      paidAmountCents: 150_000,
      commissionAmountCents: 20_000,
    });
    mocks.ledgerAggregate.mockResolvedValue({ _sum: { amountCents: 20_000 } });

    await applyPlatformReferralRefund(typedDb, {
      paymentTransactionId: "transaction-1",
      providerName: "payuni",
      eventIdentity: "provider-refund-renewal",
      refundAmountCents: 75_000,
      isFullRefund: false,
      occurredAt,
    });

    // Half the invoice was refunded: half the commission (NT$100), not 75% (75,000 / 100,000).
    expect(mocks.ledgerCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ entryType: "refund", amountCents: -10_000 }),
    }));
  });

  it("rejects a ledger write that would make the payable balance negative", async () => {
    mocks.ledgerAggregate.mockResolvedValueOnce({ _sum: { amountCents: 100 } });

    await expect(appendPlatformReferralCommissionLedgerEntry(typedDb, {
      commissionId: commission.id,
      entryType: "refund",
      amountCents: -101,
      providerName: "payuni",
      eventIdentity: "provider-refund-overflow",
      occurredAt,
    })).rejects.toThrow("淨額不可低於零");
    expect(mocks.ledgerCreate).not.toHaveBeenCalled();
  });

  it("records a dispute lifecycle once and reverses the remaining balance only on lost", async () => {
    const opened = {
      id: "dispute-opened",
      entryType: "dispute_opened",
      amountCents: 0,
      providerName: "payuni",
      eventIdentity: "dispute-opened-event",
      disputeCaseId: "case-1",
    };
    mocks.ledgerFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([opened])
      .mockResolvedValueOnce([opened, { ...opened, id: "dispute-lost", entryType: "dispute_lost", amountCents: -1_000 }]);
    mocks.ledgerAggregate.mockResolvedValue({ _sum: { amountCents: 1_000 } });
    mocks.ledgerCreate
      .mockResolvedValueOnce(opened)
      .mockResolvedValueOnce({ ...opened, id: "dispute-lost", entryType: "dispute_lost", amountCents: -1_000 });

    await expect(appendPlatformReferralDisputeLedgerEntry(typedDb, {
      commissionId: commission.id,
      entryType: "dispute_opened",
      providerName: "payuni",
      eventIdentity: "dispute-opened-event",
      disputeCaseId: "case-1",
      occurredAt,
    })).resolves.toEqual(opened);

    await expect(appendPlatformReferralDisputeLedgerEntry(typedDb, {
      commissionId: commission.id,
      entryType: "dispute_lost",
      providerName: "payuni",
      eventIdentity: "dispute-lost-event",
      disputeCaseId: "case-1",
      occurredAt,
    })).resolves.toMatchObject({ entryType: "dispute_lost", amountCents: -1_000 });

    await expect(appendPlatformReferralDisputeLedgerEntry(typedDb, {
      commissionId: commission.id,
      entryType: "dispute_lost",
      providerName: "payuni",
      eventIdentity: "dispute-lost-retry",
      disputeCaseId: "case-1",
      occurredAt,
    })).resolves.toMatchObject({ entryType: "dispute_lost", amountCents: -1_000 });

    expect(mocks.ledgerCreate).toHaveBeenCalledTimes(2);
    expect(mocks.ledgerCreate).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ disputeCaseId: "case-1", amountCents: -1_000 }),
    }));
  });

  it("marks a platform referral commission void when a dispute is lost", async () => {
    mocks.commissionFindUnique.mockResolvedValue(commission);
    mocks.ledgerFindMany.mockResolvedValue([{ entryType: "dispute_opened", amountCents: 0 }]);
    mocks.ledgerAggregate.mockResolvedValue({ _sum: { amountCents: 1_000 } });
    mocks.ledgerCreate.mockResolvedValue({ id: "dispute-lost", entryType: "dispute_lost", amountCents: -1_000 });
    mocks.commissionUpdate.mockResolvedValue({ ...commission, status: "void" });

    await expect(applyPlatformReferralDispute(typedDb, {
      paymentTransactionId: commission.paymentTransactionId,
      entryType: "dispute_lost",
      providerName: "payuni",
      eventIdentity: "dispute-lost-event",
      disputeCaseId: "case-2",
      occurredAt,
    })).resolves.toMatchObject({ status: "void" });

    expect(mocks.commissionUpdate).toHaveBeenCalledWith({
      where: { id: commission.id },
      data: { status: "void" },
    });
  });
});
