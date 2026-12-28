import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";

/**
 * Synthetic paying referred vendors for the referrer level tests (A21-10):
 * each has an active paid plan, one paid plan checkout and the first-payment
 * commission with its ledger entry, as the payment webhook leaves them.
 */
export async function createPayingReferredVendors(db: PrismaClient, input: {
  ownerUserId: string;
  count: number;
  /** When the vendors made their first payment. */
  firstPaidAt: Date;
  planId: string;
  commissionCents?: number;
}) {
  const commissionCents = input.commissionCents ?? 20_000;
  const monthKey = input.firstPaidAt.toISOString().slice(0, 7);
  const rows = Array.from({ length: input.count }, () => {
    const key = randomUUID();
    return { vendorId: `tier-vendor-${key}`, subscriptionId: `tier-sub-${key}`, transactionId: `tier-pay-${key}`, commissionId: `tier-com-${key}`, key };
  });
  await db.vendor.createMany({ data: rows.map((row) => ({ id: row.vendorId, name: `Tier vendor ${row.key}`, slug: `tier-${row.key}`, email: `tier-${row.key}@example.test` })) });
  await db.vendorSubscription.createMany({ data: rows.map((row) => ({ id: row.subscriptionId, vendorId: row.vendorId, planId: input.planId, paymentMode: "platform", status: "active", startedAt: input.firstPaidAt })) });
  await db.paymentTransaction.createMany({
    data: rows.map((row) => ({
      id: row.transactionId, vendorId: row.vendorId, providerName: "demo", orderNumber: `TIER-${row.key}`, paymentMode: "platform", purpose: "platform_subscription" as const,
      grossAmountCents: 100_000, netAmountCents: 100_000, currency: "TWD", status: "paid", occurredAt: input.firstPaidAt,
      metadata: { billingPurpose: "platform_subscription_checkout", platformSubscriptionId: row.subscriptionId, billingPlanId: input.planId },
    })),
  });
  await db.platformReferralCommission.createMany({
    data: rows.map((row) => ({
      id: row.commissionId, ownerUserId: input.ownerUserId, vendorId: row.vendorId, subscriptionId: row.subscriptionId, paymentTransactionId: row.transactionId,
      kind: "first_payment", codeSnapshot: "TIER", commissionRateBpsSnapshot: 2_000, grossAmountCents: 100_000, paidAmountCents: 100_000,
      commissionAmountCents: commissionCents, currency: "TWD", monthKey, serviceMonthKey: monthKey,
    })),
  });
  await db.platformReferralCommissionLedgerEntry.createMany({
    data: rows.map((row) => ({
      platformReferralCommissionId: row.commissionId, entryType: "accrual", amountCents: commissionCents, providerName: "demo",
      eventIdentity: `paid:tier-${row.key}`, deduplicationKey: `tier:${row.key}`, occurredAt: input.firstPaidAt,
    })),
  });
  return rows;
}

/** Deletes what the referral tests create, in foreign key order. */
export async function deleteReferralFixtures(db: PrismaClient, input: { userIds: string[]; vendorIds: string[]; planIds: string[] }) {
  const users = input.userIds.splice(0);
  const vendors = input.vendorIds.splice(0);
  const plans = input.planIds.splice(0);
  await db.platformReferralCommission.deleteMany({ where: { OR: [{ vendorId: { in: vendors } }, { ownerUserId: { in: users } }] } });
  await db.webhookEvent.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.platformReferralAttribution.deleteMany({ where: { OR: [{ ownerUserId: { in: users } }, { subscription: { vendorId: { in: vendors } } }] } });
  await db.auditLog.deleteMany({ where: { OR: [{ vendorId: { in: vendors } }, { targetId: { in: users } }] } });
  // Refund accounting rows are append-only and can keep a vendor alive; the
  // disposable test database is dropped as a whole.
  try {
    await db.vendor.deleteMany({ where: { id: { in: vendors } } });
    await db.platformReferralCode.deleteMany({ where: { ownerUserId: { in: users } } });
    await db.billingPlan.deleteMany({ where: { id: { in: plans } } });
    await db.user.deleteMany({ where: { id: { in: users } } });
  } catch (error) {
    if (!(error instanceof Error) || !/append-only|foreign key constraint|RESTRICT setting/iu.test(error.message)) throw error;
  }
}
