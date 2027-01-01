"use server";

import { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireVendorManager } from "@/lib/auth";
import { requireFinanceAdminStepUp } from "@/lib/finance-step-up";
import { ADMIN_AFFILIATE_COMMISSIONS_ORIGIN, ADMIN_AFFILIATE_COMMISSIONS_PATH, adminVoidEventIdentity, adminAffiliateCommissionsHref, parseAdminCommissionFilters, parseCommissionVoidReason, type CommissionVoidResult } from "@/lib/admin-affiliate-commissions";
import { auditSnapshot, writeAuditLogInTransaction } from "@/lib/audit";
import { appendCommissionLedgerEntry, commissionLedgerPayableState } from "@/lib/affiliate-commission-accounting";
import { AffiliateCommissionRateBps, assertAffiliateCommissionTransition } from "@/lib/affiliate-commission";
import { AffiliatePayoutMutationConflict, closeAffiliatePayoutWithNothingPayable, isAffiliatePayoutMutationConflict, reconcileAffiliatePendingPayout } from "@/lib/affiliate-payout-accounting";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { isTransientTransactionConflict } from "@/lib/serializable-retry";

function text(formData: FormData, key: string, fallback = "") {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : fallback;
}

function optionalText(formData: FormData, key: string) {
  const value = text(formData, key);
  return value.length > 0 ? value : null;
}

class CommissionVoidConflict extends Error {}
class CommissionDisputeOpen extends Error {}
class CommissionAlreadyReversed extends Error {}

/** Where the void returns: the commission list at the same search and page, or
 * the dashboard. The form only names the list; both paths are fixed here. */
function commissionVoidReturn(formData: FormData) {
  if (text(formData, "origin") !== ADMIN_AFFILIATE_COMMISSIONS_ORIGIN) {
    return (message: { error?: string; result?: CommissionVoidResult; commission?: string } = {}) => {
      const query = new URLSearchParams(message).toString();
      return `/admin/billing/dashboard${query ? `?${query}` : ""}`;
    };
  }
  const filters = parseAdminCommissionFilters({
    q: text(formData, "listQuery"), by: text(formData, "listBy"), month: text(formData, "listMonth"),
    status: text(formData, "listStatus"), page: text(formData, "listPage"),
  });
  return (message: { error?: string; result?: CommissionVoidResult; commission?: string } = {}) => adminAffiliateCommissionsHref(filters, message);
}

export async function upsertAffiliateAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const vendor = await requireVendorManager();
  const id = optionalText(formData, "id");
  const commissionRate = AffiliateCommissionRateBps.safeParse(
    Number(text(formData, "commissionRateBps")),
  );
  if (!commissionRate.success) {
    redirect("/affiliates?error=invalid_commission_rate");
  }
  const data = {
    name: text(formData, "name"),
    code: text(formData, "code").toUpperCase(),
    source: optionalText(formData, "source"),
    contactEmail: optionalText(formData, "contactEmail"),
    commissionRateBps: commissionRate.data,
    isActive: formData.get("isActive") === "on",
  };

  if (id) {
    const before = await getDb().affiliate.findFirst({ where: { id, vendorId: vendor.id }, select: { isActive: true } });
    await getDb().affiliate.update({ where: { id, vendorId: vendor.id }, data });
    // The list page says what stops and what is still paid, from its own read.
    if (before?.isActive && !data.isActive) redirect(`/affiliates?deactivated=${encodeURIComponent(id)}`);
  } else {
    await getDb().affiliate.create({ data: { ...data, vendorId: vendor.id } });
  }

  redirect("/affiliates");
}

export async function voidAffiliateCommissionAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const returnTo = commissionVoidReturn(formData);
  const { member } = await requireFinanceAdminStepUp(returnTo());
  const id = text(formData, "id");
  // The audit row is the only record of why, so the reason is required here too.
  const reason = parseCommissionVoidReason(text(formData, "reason"));
  if (!reason) redirect(returnTo({ error: "void_reason" }));
  const commission = await getDb().affiliateCommission.findUnique({ where: { id } });
  if (!commission || commission.status === "void") {
    redirect(returnTo({ error: "commission" }));
  }

  if (commission.status !== "paid") assertAffiliateCommissionTransition(commission.status, "void");
  let reversedAmountCents = 0;
  try {
    reversedAmountCents = await getDb().$transaction(async (tx) => {
      // A19-03: the audit row commits or rolls back with the void itself.
      const audit = async (reversedAmountCents: number) => {
        const updated = await tx.affiliateCommission.findUniqueOrThrow({ where: { id, vendorId: commission.vendorId } });
        await writeAuditLogInTransaction(tx, {
          vendorId: commission.vendorId,
          actorId: member.id,
          actorLabel: member.role,
          action: "void_affiliate_commission",
          targetType: "AffiliateCommission",
          targetId: commission.id,
          before: auditSnapshot(commission),
          after: auditSnapshot({ commission: updated, reason, reversedAmountCents }),
        });
      };
      // MINOR-2 (owner decision (a)): a commission with an unresolved
      // chargeback dispute is not voided. Same ledger rule the merchant payout
      // outcome uses (payoutCommissionAmount: hasOpenDispute), read inside this
      // Serializable transaction so a concurrent dispute_opened webhook (also
      // Serializable) cannot slip past it: one of the two is aborted.
      const payable = await commissionLedgerPayableState(tx, commission.vendorId, commission.id);
      if (payable.hasOpenDispute) throw new CommissionDisputeOpen();
      const balance = payable.balanceCents;
      // A paid commission stays `paid` after a void, so its status cannot stop
      // a repeat. With nothing left to reverse, nothing is written: neither a
      // ledger entry nor a second audit row for the same result (A20-07).
      if (commission.status === "paid" && balance <= 0) throw new CommissionAlreadyReversed();
      const reversed = Math.max(balance, 0);
      if (reversed > 0) {
        await appendCommissionLedgerEntry(tx, {
          vendorId: commission.vendorId,
          affiliateCommissionId: commission.id,
          entryType: "reversal",
          providerName: "admin",
          // Reason is intentionally excluded from identity: repeating a request
          // must return the original immutable reversal rather than double it.
          eventIdentity: adminVoidEventIdentity(commission.id),
          amountCents: -reversed,
          occurredAt: new Date(),
        });
      }
      if (commission.status === "paid") {
        // A commission only becomes paid together with its merchant payout
        // (recordAffiliatePayoutOutcomeAction). That payout is history and is
        // never rewritten; the reversal entry above is the correction record.
        await audit(reversed);
        return reversed;
      }
      // Settlement lock derives the month's merchant payout from locked rows,
      // so only a locked commission can be inside a pending payout. Recompute
      // it from the ledger (same as refund/dispute) so marking it paid or void
      // does not conflict on a stale total; paid/exported payouts are skipped.
      // This runs before the status write on purpose: the reversal above has
      // already brought this commission's balance to 0, so the total is the
      // same, and writing the payout row before the commission row matches
      // recordAffiliatePayoutOutcomeAction's lock order (no deadlock between
      // the two; one side gets a serialization conflict instead). If the status
      // claim below fails, the whole transaction, this recompute included,
      // rolls back.
      if (commission.status === "locked" && commission.affiliateId) {
        await reconcileAffiliatePendingPayout(tx, {
          vendorId: commission.vendorId,
          affiliateId: commission.affiliateId,
          monthKey: commission.monthKey,
        });
      }
      const transition = await tx.affiliateCommission.updateMany({
        where: { id, vendorId: commission.vendorId, status: commission.status },
        // Never rewrite the original amount after it has entered accounting.
        data: { status: "void", settledAt: new Date() },
      });
      if (transition.count !== 1) throw new CommissionVoidConflict();
      // A19-03: this commission may have been the only reason a payout of 0 was
      // still open (unsettled, or locked without any ledger entry).
      // It only writes a payout that is already 0; if that write meets the
      // merchant closing the same payout, one side gets a conflict.
      if (commission.affiliateId) {
        await closeAffiliatePayoutWithNothingPayable(tx, {
          vendorId: commission.vendorId,
          affiliateId: commission.affiliateId,
          monthKey: commission.monthKey,
        });
      }
      await audit(reversed);
      return reversed;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (error instanceof CommissionDisputeOpen) {
      redirect(returnTo({ error: "dispute_open" }));
    }
    if (error instanceof CommissionAlreadyReversed) {
      redirect(returnTo({ error: "already_reversed" }));
    }
    if (
      error instanceof CommissionVoidConflict
      || error instanceof AffiliatePayoutMutationConflict
      || isAffiliatePayoutMutationConflict(error)
      || isTransientTransactionConflict(error)
    ) {
      redirect(returnTo({ error: "conflict" }));
    }
    throw error;
  }

  revalidatePath("/admin/billing/dashboard");
  revalidatePath(ADMIN_AFFILIATE_COMMISSIONS_PATH);
  revalidatePath("/affiliates/commissions");
  // Without a balance to take back, no ledger entry was written; do not claim one.
  const unpaidResult = reversedAmountCents > 0 ? "voided" : "voided_without_entry";
  redirect(returnTo({ result: commission.status === "paid" ? "reversed" : unpaidResult, commission: commission.id }));
}
