import { randomInt, randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ refundPayment: vi.fn(), requireFinanceAdminStepUp: vi.fn() }));

vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn() }));
vi.mock("@/lib/finance-step-up", () => ({ requireFinanceAdminStepUp: mocks.requireFinanceAdminStepUp }));
vi.mock("@/lib/payment-providers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payment-providers")>()),
  getPaymentProvider: () => ({ id: "payuni", refundPayment: mocks.refundPayment }),
}));

import {
  createPlatformReferralPayoutBatchAction,
  recalculatePlatformReferralPayoutAction,
  recordPlatformReferralPayoutOutcomeAction,
} from "@/app/actions/platform-referral-payout-actions";
import { getDb } from "@/lib/db";
import { executePayUniRefund } from "@/lib/payuni-refund-execution";
import { appendPlatformReferralCommissionLedgerEntry } from "@/lib/platform-referral-commission";

// A21-03: the finance actions themselves on PostgreSQL: batch, a platform
// refund, "paid" refused, recalculated, batched again, paid the new amount.
// The domain rules and races are in src/lib/platform-referral-payout.db.test.ts.

const db = getDb();

beforeEach(() => {
  mocks.refundPayment.mockReset().mockImplementation(async () => ({ providerEventId: `CLOSE-${randomUUID()}` }));
  mocks.requireFinanceAdminStepUp.mockReset().mockResolvedValue({ member: { id: "synthetic-finance", role: "platform_admin" } });
});

afterAll(async () => { await db.$disconnect(); });

async function run(action: (form: FormData) => Promise<unknown>, fields: Record<string, string>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const error = await action(form).then(() => null, (reason: unknown) => reason);
  if (!(error instanceof Error) || !error.message.startsWith("redirect:")) throw error ?? new Error("no redirect");
  return error.message.replace("redirect:/admin/billing/platform-referral-payouts", "");
}

/** A long-finished month no other test has used (years 0100-0999; platform-referral-payout.db.test.ts uses 1000-1999). */
async function ownMonth(): Promise<string> {
  const monthKey = `${String(randomInt(100, 1000)).padStart(4, "0")}-${String(randomInt(1, 13)).padStart(2, "0")}`;
  return await db.platformReferralCommission.count({ where: { monthKey } }) === 0 ? monthKey : ownMonth();
}

/** A referrer with one paid NT$100 plan payment and its NT$10 commission. */
async function referrer(monthKey: string) {
  const key = randomUUID();
  const owner = await db.user.create({ data: { name: `Action ${key}`, email: `action-${key}@example.test`, passwordHash: "synthetic" } });
  const vendor = await db.vendor.create({ data: { name: "Synthetic", slug: `action-${key}`, email: `action-vendor-${key}@example.test` } });
  const plan = await db.billingPlan.create({ data: { code: `action-${key}`, name: "Synthetic", monthlyPriceCents: 10_000 } });
  const subscription = await db.vendorSubscription.create({ data: { vendorId: vendor.id, planId: plan.id, paymentMode: "platform", status: "active" } });
  const payment = await db.paymentTransaction.create({
    data: {
      vendorId: vendor.id, providerName: "payuni", orderNumber: `ACTION-${key}`, providerTradeNo: `TRADE-${key}`, paymentMode: "platform", purpose: "platform_subscription",
      grossAmountCents: 10_000, netAmountCents: 10_000, currency: "TWD", status: "paid",
      metadata: { billingPurpose: "platform_subscription_checkout", platformSubscriptionId: subscription.id, billingPlanId: plan.id },
    },
  });
  const commission = await db.platformReferralCommission.create({
    data: {
      ownerUserId: owner.id, vendorId: vendor.id, subscriptionId: subscription.id, paymentTransactionId: payment.id, codeSnapshot: "synthetic", commissionRateBpsSnapshot: 1_000,
      grossAmountCents: 10_000, paidAmountCents: 10_000, commissionAmountCents: 1_000, currency: "TWD", monthKey, serviceMonthKey: monthKey,
    },
  });
  await appendPlatformReferralCommissionLedgerEntry(db, { commissionId: commission.id, entryType: "accrual", amountCents: 1_000, providerName: "payuni", eventIdentity: `paid:${key}`, occurredAt: new Date() });
  return {
    refund: (refundAmountCents: number) => executePayUniRefund({
      db, vendorId: vendor.id, transactionId: payment.id, refundAmountCents, gatewayFeeRefundCents: 0, platformFeeRefundCents: 0, reason: "synthetic", actor: { id: "synthetic", label: "platform_admin" },
    }),
    payout: () => db.platformReferralPayout.findUniqueOrThrow({ where: { ownerUserId_monthKey: { ownerUserId: owner.id, monthKey } } }),
  };
}

const batchForm = (monthKey: string) => ({ monthKey, batchNumber: `PRP-${randomUUID()}` });
const paidForm = (id: string) => ({ id, status: "paid", outcomeReference: "synthetic-transfer" });
const audits = (targetId: string) => db.auditLog.findMany({ where: { targetId }, orderBy: { createdAt: "asc" } });

describe("platform referral payout actions after a refund (A21-03)", () => {
  it("refuses the old amount, recalculates, and pays the new one", async () => {
    const monthKey = await ownMonth();
    const changed = await referrer(monthKey);
    const untouched = await referrer(monthKey);
    expect(await run(createPlatformReferralPayoutBatchAction, batchForm(monthKey))).toBe("");
    const { id, payoutBatchId } = await changed.payout();
    await expect(changed.refund(4_000)).resolves.toMatchObject({ disposition: "completed" });

    expect(await run(recordPlatformReferralPayoutOutcomeAction, paidForm(id))).toBe("?error=ledger_changed");
    expect(await changed.payout()).toMatchObject({ status: "batched", finalAmountCents: 1_000, paidAt: null });
    expect(await audits(id)).toEqual([]);
    // Nothing else is payable, and the month's changed row is not silently batched.
    expect(await run(createPlatformReferralPayoutBatchAction, batchForm(monthKey))).toBe("?error=nothing_to_batch");

    expect(await run(recalculatePlatformReferralPayoutAction, { id })).toBe("?status=payout_recalculated");
    expect(await changed.payout()).toMatchObject({ status: "pending", finalAmountCents: 600, payoutBatchId: null });
    await expect(db.platformReferralPayoutBatch.findUniqueOrThrow({ where: { id: payoutBatchId! } })).resolves.toMatchObject({ totalAmountCents: 1_000, totalCount: 1 });
    expect(await untouched.payout()).toMatchObject({ status: "batched", payoutBatchId });
    expect(await run(recalculatePlatformReferralPayoutAction, { id })).toBe("?error=conflict");

    expect(await run(createPlatformReferralPayoutBatchAction, batchForm(monthKey))).toBe("");
    expect(await run(recordPlatformReferralPayoutOutcomeAction, paidForm(id))).toBe("");
    expect(await changed.payout()).toMatchObject({ status: "paid", finalAmountCents: 600, outcomeReference: "synthetic-transfer" });
    expect(await audits(id)).toMatchObject([
      { action: "recalculate_platform_referral_payout", actorId: "synthetic-finance", before: { status: "batched", finalAmountCents: 1_000 }, after: { status: "pending", finalAmountCents: 600 } },
      { action: "mark_platform_referral_payout_paid" },
    ]);
  });

  it("records the skipped payouts with the next batch, and refuses the current month", async () => {
    const monthKey = await ownMonth();
    const first = await referrer(monthKey);
    await run(createPlatformReferralPayoutBatchAction, batchForm(monthKey));
    await first.refund(10_000);
    const late = await referrer(monthKey);
    const form = batchForm(monthKey);
    expect(await run(createPlatformReferralPayoutBatchAction, form)).toBe("");
    const batch = await db.platformReferralPayoutBatch.findUniqueOrThrow({ where: { batchNumber: form.batchNumber } });
    expect(await late.payout()).toMatchObject({ status: "batched", payoutBatchId: batch.id });
    expect(await audits(batch.id)).toMatchObject([{ after: { skippedPayoutIds: [(await first.payout()).id] } }]);

    expect(await run(createPlatformReferralPayoutBatchAction, batchForm(new Date().toISOString().slice(0, 7)))).toBe("?error=month_not_ended");
  });
});
