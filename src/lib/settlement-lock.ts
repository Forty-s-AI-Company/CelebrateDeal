import { Prisma, type PrismaClient, type Settlement } from "@prisma/client";

import { commissionLedgerPayableStates } from "@/lib/affiliate-commission-accounting";
import { moveLateAffiliateCommissions } from "@/lib/affiliate-commission-period";
import { monthRange } from "@/lib/billing";
import { invoiceBasisIsBilled, invoiceIdOfBasis, settlementInvoiceBasis } from "@/lib/billing-cycle";
import { CoursePayoutMutationConflict, createCoursePayoutsForLockedMonth } from "@/lib/course-payout-accounting";
import { isRetryableTransactionConflict, isTransientDbBusy } from "@/lib/serializable-retry";
import { closePendingAdjustmentsOnLock } from "@/lib/settlement-adjustment";
import { assertSettlementLockable } from "@/lib/settlement-period";
import { assertSettlementStreamUsage } from "@/lib/stream-usage-reconciliation";

/**
 * The settlement lock (moved out of src/app/actions.ts with A21-11). One
 * Serializable transaction locks the month, its affiliate commissions, and
 * creates the payouts they add up to; nothing is ever half done.
 *
 * A21-11 (A20-04 review E-1): the month is read and written in sets, not one
 * commission, affiliate or course share at a time. It used to be several
 * round trips per row, which passed Prisma's 5 second limit at about
 * 600 commissions and then failed every time.
 */
export const SETTLEMENT_LOCK_TIMEOUT_MS = 30_000;

/** The month changed while it was being locked, or something in it does not add up. Nothing was written. */
export class SettlementMutationConflict extends Error {}

/**
 * Another transaction won. A deadlock that Prisma reports without its P2034
 * mapping counts too (E-3), as for the affiliate payout outcome.
 */
export function isSettlementMutationConflict(error: unknown) {
  return error instanceof SettlementMutationConflict
    || error instanceof CoursePayoutMutationConflict
    || isRetryableTransactionConflict(error)
    || (typeof error === "object" && error !== null && "code" in error && (error.code === "P2002" || error.code === "P2025"));
}

/** `conflict`, `lock_busy` (the database was too busy to finish in time; all of it rolled back), or null for any other error. */
export function settlementMutationErrorCode(error: unknown) {
  if (isSettlementMutationConflict(error)) return "conflict" as const;
  return isTransientDbBusy(error) ? "lock_busy" as const : null;
}

type PayoutAmounts = {
  commissionAmountCents: number;
  heldAmountCents: number;
  grossSalesAmountCents: number;
  netReferenceAmountCents: number;
};

/** What the locked commissions of the month add up to, per affiliate, from the immutable ledger. */
async function lockedCommissionAmounts(tx: Prisma.TransactionClient, vendorId: string, monthKey: string) {
  const commissions = await tx.affiliateCommission.findMany({
    where: { vendorId, monthKey, status: "locked", affiliateId: { not: null } },
    select: { id: true, affiliateId: true, commissionBaseAmountCents: true, netReferenceAmountCents: true },
  });
  const byAffiliate = new Map<string, PayoutAmounts>();
  const payableOf = await commissionLedgerPayableStates(tx, vendorId, commissions.map((commission) => commission.id));
  for (const commission of commissions) {
    if (!commission.affiliateId) continue;
    const payable = payableOf(commission.id);
    const current = byAffiliate.get(commission.affiliateId);
    byAffiliate.set(commission.affiliateId, {
      commissionAmountCents: (current?.commissionAmountCents ?? 0) + payable.balanceCents,
      heldAmountCents: (current?.heldAmountCents ?? 0) + payable.heldCents,
      grossSalesAmountCents: (current?.grossSalesAmountCents ?? 0) + commission.commissionBaseAmountCents,
      netReferenceAmountCents: (current?.netReferenceAmountCents ?? 0) + commission.netReferenceAmountCents,
    });
  }
  return byAffiliate;
}

/**
 * Affiliate payouts are merchant-owned payables, not platform payout items.
 * They are derived from the immutable ledger; the database's
 * vendor/affiliate/month unique key keeps the identity boundary.
 */
async function createAffiliatePayouts(tx: Prisma.TransactionClient, vendorId: string, monthKey: string) {
  const amountsByAffiliate = await lockedCommissionAmounts(tx, vendorId, monthKey);
  if ([...amountsByAffiliate.values()].some((amounts) => amounts.commissionAmountCents < 0)) throw new SettlementMutationConflict();
  // A zero balance is a valid locked commission state but is not an amount
  // payable to a merchant's affiliate.
  const payable = [...amountsByAffiliate].filter(([, amounts]) => amounts.commissionAmountCents !== 0);
  if (payable.length === 0) return;

  const existingPayouts = new Map((await tx.affiliatePayout.findMany({ where: { vendorId, monthKey } })).map((payout) => [payout.affiliateId, payout]));
  const missing: Prisma.AffiliatePayoutCreateManyInput[] = [];
  for (const [affiliateId, amounts] of payable) {
    const existing = existingPayouts.get(affiliateId);
    if (!existing) {
      missing.push({
        vendorId, affiliateId, monthKey, ...amounts, adjustmentAmountCents: 0, finalAmountCents: amounts.commissionAmountCents, status: "pending",
      });
      continue;
    }
    if (
      existing.commissionAmountCents !== amounts.commissionAmountCents
      || (existing.heldAmountCents ?? 0) !== amounts.heldAmountCents
      || existing.adjustmentAmountCents !== 0
      || existing.finalAmountCents !== amounts.commissionAmountCents
      || (typeof existing.grossSalesAmountCents === "number" && existing.grossSalesAmountCents !== amounts.grossSalesAmountCents)
      || (typeof existing.netReferenceAmountCents === "number" && existing.netReferenceAmountCents !== amounts.netReferenceAmountCents)
    ) throw new SettlementMutationConflict();
  }
  if (missing.length > 0) await tx.affiliatePayout.createMany({ data: missing });
}

/**
 * Locks one settlement. `settlement` is the draft the caller checked and
 * `invoiceBasis` what decided whether the month has an invoice at that moment
 * (`settlementLockBillingError`): when either changed since, nothing is locked.
 */
export async function lockSettlement(
  db: Pick<PrismaClient, "$transaction">,
  input: { settlement: Pick<Settlement, "id" | "vendorId" | "monthKey" | "updatedAt">; invoiceBasis: string; actor: { id: string; role: string } },
) {
  const { settlement, actor } = input;
  const { id, vendorId, monthKey } = settlement;
  return db.$transaction(async (tx) => {
    // A20-04: commissions stranded in an earlier locked month join the first open month, usually this one.
    await moveLateAffiliateCommissions(tx, { vendorId, actor });
    const lockedAt = new Date();
    const result = await tx.settlement.updateMany({
      where: { id, lockedAt: null, updatedAt: settlement.updatedAt },
      data: { status: "locked", lockedAt, lockedBy: actor.id, reviewedBy: actor.id },
    });
    if (result.count !== 1) throw new SettlementMutationConflict();

    const locked = await tx.settlement.findUnique({ where: { id } });
    if (!locked) throw new SettlementMutationConflict();
    // A21-01 NIT-B: a plan payment or an invoice booked since the check decides anew whether an invoice is due.
    if (await settlementInvoiceBasis(tx, settlement) !== input.invoiceBasis) throw new SettlementMutationConflict();
    // A21-16: a stream usage difference found since the draft would freeze a wrong usage fee.
    if (invoiceBasisIsBilled(input.invoiceBasis)) await assertSettlementStreamUsage(tx, settlement, invoiceIdOfBasis(input.invoiceBasis));
    // F-039: refunds or carries booked after the calculation need a regeneration; A9-01: open oversold refunds block.
    const { courseShares, coursePromoterPayer } = await assertSettlementLockable(tx, locked);
    // F-049 (review m-4): a pending large adjustment can no longer be approved.
    await closePendingAdjustmentsOnLock(tx, { settlement: locked, actor: { id: actor.id, label: actor.role }, now: lockedAt });
    await tx.affiliateCommission.updateMany({
      where: { vendorId, monthKey, status: { in: ["pending", "approved"] } },
      data: { status: "locked", settledAt: lockedAt },
    });
    await createAffiliatePayouts(tx, vendorId, monthKey);
    // A22-06: exactly the course shares the settlement was checked against, so what the
    // merchant payout withheld is what the platform owes the students. No money moves here.
    await createCoursePayoutsForLockedMonth(tx, { vendorId, monthKey, ...monthRange(monthKey), shares: courseShares, monthPayer: coursePromoterPayer });
    return locked;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: SETTLEMENT_LOCK_TIMEOUT_MS });
}
