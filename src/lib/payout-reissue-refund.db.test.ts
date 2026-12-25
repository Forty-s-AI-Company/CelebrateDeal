import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const providerMocks = vi.hoisted(() => ({ refundPayment: vi.fn() }));
vi.mock("@/lib/payment-providers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payment-providers")>()),
  getPaymentProvider: () => ({ id: "payuni", refundPayment: providerMocks.refundPayment }),
}));

import { getDb } from "@/lib/db";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { cancelFailedPayoutItem } from "@/lib/payout-reissue";
import { claimPayoutTransferFile, planPayoutTransfer } from "@/lib/payout-transfer-file";
import { executePayUniRefund } from "@/lib/payuni-refund-execution";
import { recalculatePlatformReferralPayout, syncPlatformReferralPayoutsForMonth } from "@/lib/platform-referral-payout";
import { getOrCreateSelfServePlatformReferralCode } from "@/lib/platform-referral-self-serve";
import { isRetryableTransactionConflict, runSerializable } from "@/lib/serializable-retry";

// A21-03 with A21-04: one merchant's plan fee is refunded (which takes back the
// referrer's bonus, also from a bonus payout that is batched but not paid)
// while a payout of that same merchant was returned by the bank and is
// cancelled and issued again. The two kinds of payout have their own tables;
// neither correction may touch the other's money. Real PostgreSQL and real
// payment, refund, commission and payout code; only PayUni is a double.
const db = getDb();
const actor = { id: "a21-04-finance", role: "platform_admin" };
const PLAN_CENTS = 100_000;
// Its own month: the sync below reads every referrer of the month.
const monthKey = "2092-03";

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "payout-reissue-refund-secret-longer-than-32-bytes");
  providerMocks.refundPayment.mockReset().mockImplementation(async () => ({ providerEventId: `CLOSE-${randomUUID()}` }));
});
afterAll(async () => {
  // Append-only commission ledger rows stay in this disposable database.
  vi.unstubAllEnvs();
  await db.$disconnect();
});

/** A referred merchant with a paid plan, its referrer's bonus batched, and a platform payout the bank returned. */
async function scenario() {
  const suffix = randomUUID();
  const referrer = await db.user.create({ data: { name: `Referrer ${suffix}`, email: `reissue-${suffix}@example.test`, passwordHash: "synthetic" } });
  const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: referrer.id });
  const vendor = await db.vendor.create({ data: { name: `Reissue ${suffix}`, slug: `reissue-${suffix}`, email: `reissue-vendor-${suffix}@example.test` } });
  const plan = await db.billingPlan.create({ data: { code: `reissue-${suffix}`, name: "Synthetic plan", monthlyPriceCents: PLAN_CENTS } });
  const subscription = await db.vendorSubscription.create({ data: { vendorId: vendor.id, planId: plan.id, paymentMode: "platform", status: "pending_payment" } });
  const click = await db.platformReferralClick.create({ data: { referralCodeId: code.id, visitorId: randomUUID(), landingPath: "/billing/plans", expiresAt: new Date(Date.now() + 3_600_000) } });
  await db.platformReferralAttribution.create({ data: { referralCodeId: code.id, clickId: click.id, subscriptionId: subscription.id, ownerUserId: referrer.id, codeSnapshot: code.code, commissionRateBpsSnapshot: code.commissionRateBps } });
  const orderNumber = `PLAN-${suffix}`;
  const payment = await db.paymentTransaction.create({
    data: {
      vendorId: vendor.id, providerName: "payuni", orderNumber, paymentMode: "platform", purpose: "platform_subscription", grossAmountCents: PLAN_CENTS, netAmountCents: PLAN_CENTS, currency: "TWD", status: "pending",
      metadata: { billingPurpose: "platform_subscription_checkout", platformSubscriptionId: subscription.id, billingPlanId: plan.id },
    },
  });
  await processPaymentWebhook(PaymentWebhookPayload.parse({
    provider: "payuni", eventId: `paid-${suffix}`, eventType: "paid", vendorId: vendor.id, orderNumber, providerTradeNo: `TRADE-${orderNumber}`, grossAmountCents: PLAN_CENTS, currency: "TWD", occurredAt: `${monthKey}-10T03:00:00.000Z`,
  }));
  const commission = await db.platformReferralCommission.findUniqueOrThrow({ where: { paymentTransactionId: payment.id } });
  expect(commission.monthKey).toBe(monthKey);
  // The bonus of this referrer only, batched and not yet paid.
  const bonusBatch = await db.platformReferralPayoutBatch.create({ data: { batchNumber: `BONUS-${suffix}`, monthKey: commission.monthKey, batchDate: new Date(), totalCount: 1, totalAmountCents: 20_000 } });
  const bonus = await db.platformReferralPayout.create({ data: { ownerUserId: referrer.id, monthKey: commission.monthKey, commissionAmountCents: 20_000, finalAmountCents: 20_000, status: "batched", payoutBatchId: bonusBatch.id } });

  const batch = await db.payoutBatch.create({ data: { batchNumber: `RETURNED-${suffix}`, batchDate: new Date(), status: "failed", totalCount: 1, totalAmountCents: 55_000 } });
  const settlement = await db.settlement.create({ data: { vendorId: vendor.id, monthKey, status: "ready_for_payout", lockedAt: new Date("2092-04-01T00:00:00.000Z"), payoutableAmountCents: 55_000, finalPayoutAmountCents: 55_000, payoutBatchId: batch.id, batchNumber: batch.batchNumber } });
  const item = await db.payoutItem.create({ data: { payoutBatchId: batch.id, vendorId: vendor.id, settlementId: settlement.id, status: "failed", failReason: "帳號錯誤", payoutAmountCents: 55_000, bankAccountDisplayName: "合成商家", bankCodeDisplay: "812", bankAccountDisplayNumber: "****0001" } });
  return { vendor, payment, bonus, bonusBatch, batch, settlement, item };
}
type Scenario = Awaited<ReturnType<typeof scenario>>;

const refundPlan = (s: Scenario) => executePayUniRefund({
  db, vendorId: s.vendor.id, transactionId: s.payment.id, refundAmountCents: PLAN_CENTS, gatewayFeeRefundCents: 0, platformFeeRefundCents: 0, reason: "synthetic", actor: { id: actor.id, label: actor.role },
});
const recalculate = (s: Scenario) => runSerializable(db, (tx) => recalculatePlatformReferralPayout(tx, { payoutId: s.bonus.id }), { attempts: 3, retryOn: isRetryableTransactionConflict });
const cancelReturned = (s: Scenario) => cancelFailedPayoutItem(db, { itemId: s.item.id, reason: "更正帳戶", actor });

const merchantPayout = async (s: Scenario) => ({
  item: await db.payoutItem.findUniqueOrThrow({ where: { id: s.item.id } }),
  settlement: await db.settlement.findUniqueOrThrow({ where: { id: s.settlement.id } }),
  batch: await db.payoutBatch.findUniqueOrThrow({ where: { id: s.batch.id } }),
});
const bonusPayout = async (s: Scenario) => ({
  payout: await db.platformReferralPayout.findUniqueOrThrow({ where: { id: s.bonus.id } }),
  batch: await db.platformReferralPayoutBatch.findUniqueOrThrow({ where: { id: s.bonusBatch.id } }),
});

async function expectBothCorrected(s: Scenario) {
  // The merchant is still owed the full settlement and can be paid again.
  const merchant = await merchantPayout(s);
  expect(merchant.item).toMatchObject({ status: "cancelled", settlementId: null, payoutAmountCents: BigInt(55_000) });
  expect(merchant.settlement).toMatchObject({ status: "locked", payoutBatchId: null, finalPayoutAmountCents: BigInt(55_000), paidAt: null });
  expect(merchant.batch).toMatchObject({ status: "cancelled", totalCount: 0, totalAmountCents: BigInt(0) });
  // The referrer's bonus is gone, once.
  const bonus = await bonusPayout(s);
  expect(bonus.payout).toMatchObject({ status: "void", finalAmountCents: 0, payoutBatchId: null });
  expect(bonus.batch).toMatchObject({ totalCount: 0, totalAmountCents: 0 });
}

describe("plan refund clawback (A21-03) together with cancel and reissue (A21-04)", () => {
  it.each([["the refund first", true], ["the cancel first", false]])("each corrects its own payout only: %s", async (_label, refundFirst) => {
    const s = await scenario();
    const clawBack = async () => {
      const before = await merchantPayout(s);
      await expect(refundPlan(s)).resolves.toMatchObject({ disposition: "completed" });
      await recalculate(s);
      expect(await merchantPayout(s)).toEqual(before);
    };
    const cancel = async () => {
      const before = await bonusPayout(s);
      await expect(cancelReturned(s)).resolves.toEqual({ status: "cancelled" });
      expect(await bonusPayout(s)).toEqual(before);
    };
    for (const step of refundFirst ? [clawBack, cancel] : [cancel, clawBack]) await step();
    await expectBothCorrected(s);

    // The reissued payout is the settlement amount, and the bonus never enters a merchant transfer file.
    const reissue = await db.payoutBatch.create({ data: { batchNumber: `REISSUE-${randomUUID()}`, batchDate: new Date(), totalCount: 1, totalAmountCents: 55_000 } });
    await db.settlement.update({ where: { id: s.settlement.id }, data: { payoutBatchId: reissue.id, status: "ready_for_payout" } });
    await db.payoutItem.create({ data: { payoutBatchId: reissue.id, vendorId: s.vendor.id, settlementId: s.settlement.id, payoutAmountCents: 55_000, bankAccountDisplayName: "合成商家", bankCodeDisplay: "812", bankAccountDisplayNumber: "20000002" } });
    const items = await db.payoutItem.findMany({ where: { payoutBatchId: reissue.id } });
    const file = await claimPayoutTransferFile(db, { batchId: reissue.id, scope: "needed", version: planPayoutTransfer(reissue.id, items, []).version, actor });
    expect(file).toMatchObject({ status: "ready", csv: expect.stringContaining('"550"') });
    // A later bonus sync and batch do not bring the taken-back bonus into a batch again.
    await runSerializable(db, (tx) => syncPlatformReferralPayoutsForMonth(tx, { monthKey: s.bonus.monthKey }), { attempts: 3, retryOn: isRetryableTransactionConflict });
    expect((await bonusPayout(s)).payout).toMatchObject({ status: "void", finalAmountCents: 0, payoutBatchId: null });
  });

  it("gives the same books when both happen at the same moment", async () => {
    for (let round = 0; round < 4; round += 1) {
      const s = await scenario();
      const [refund, cancelled] = await Promise.all([refundPlan(s), cancelReturned(s)]);
      expect(refund).toMatchObject({ disposition: "completed" });
      expect(cancelled).toEqual({ status: "cancelled" });
      await recalculate(s);
      await expectBothCorrected(s);
    }
  });
});
