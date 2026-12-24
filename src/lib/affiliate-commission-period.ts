import type { Prisma } from "@prisma/client";
import { auditSnapshot, writeAuditLogInTransaction } from "@/lib/audit";
import { firstOpenSettlementMonthKey, settlementMonthKeyOf } from "@/lib/settlement-period";

/**
 * A20-04: the settlement month of a merchant affiliate commission.
 *
 * `AffiliateCommission.monthKey` is the month whose lock puts the commission
 * into that month's `AffiliatePayout`. A locked month is never locked again,
 * so a commission booked into it would be in no payout, ever. Same rule as a
 * late refund (F-039): it belongs to the month it was earned in, or to the
 * next month that is not locked yet. The month it was earned in stays on the
 * immutable accrual ledger entry (`occurredAt`) and on the payment.
 */
type CommissionPeriodDb = Pick<Prisma.TransactionClient, "settlement">;

/**
 * Call inside the Serializable transaction that books the commission: a
 * concurrent lock of the same month then either sees the commission or aborts
 * one of the two transactions.
 */
export function commissionSettlementMonthKey(db: CommissionPeriodDb, vendorId: string, earnedAt: Date) {
  return firstOpenSettlementMonthKey(db, vendorId, settlementMonthKeyOf(earnedAt));
}

/**
 * Moves this vendor's commissions that an earlier version left unsettled in a
 * locked month into the first open month after it. Called by the settlement
 * lock before it locks its own month, so that month picks them up. They were
 * never part of the locked month's payout, so no payout, quote or ledger entry
 * changes; each source month leaves one audit row naming its commissions.
 */
export async function moveLateAffiliateCommissions(
  tx: Pick<Prisma.TransactionClient, "settlement" | "affiliateCommission" | "auditLog">,
  input: { vendorId: string; actor: { id: string; role: string } },
) {
  const { vendorId, actor } = input;
  const locked = await tx.settlement.findMany({ where: { vendorId, lockedAt: { not: null } }, select: { id: true, monthKey: true } });
  if (locked.length === 0) return;
  const unsettled = { status: { in: ["pending", "approved"] } } satisfies Prisma.AffiliateCommissionWhereInput;
  const late = await tx.affiliateCommission.findMany({
    where: { vendorId, monthKey: { in: locked.map((settlement) => settlement.monthKey) }, ...unsettled },
    orderBy: { id: "asc" },
    select: { id: true, monthKey: true },
  });
  for (const settlement of locked) {
    const commissionIds = late.filter((commission) => commission.monthKey === settlement.monthKey).map((commission) => commission.id);
    if (commissionIds.length === 0) continue;
    const monthKey = await firstOpenSettlementMonthKey(tx, vendorId, settlement.monthKey);
    await tx.affiliateCommission.updateMany({
      where: { vendorId, id: { in: commissionIds }, monthKey: settlement.monthKey, ...unsettled },
      data: { monthKey },
    });
    await writeAuditLogInTransaction(tx, {
      vendorId,
      actorId: actor.id,
      actorLabel: actor.role,
      action: "move_late_affiliate_commissions",
      targetType: "Settlement",
      targetId: settlement.id,
      before: auditSnapshot({ monthKey: settlement.monthKey }),
      after: auditSnapshot({ monthKey, commissionIds }),
    });
  }
}
