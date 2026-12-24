import type { PrismaClient } from "@prisma/client";
import { AffiliateCommissionRateBps, commissionAmountCents } from "@/lib/affiliate-commission";
import { affiliateCommissionSnapshotFromMetadata } from "@/lib/affiliate-commission-snapshot";
import { paymentOversoldMarker } from "@/lib/payment-webhook-manual-reconciliation";

/**
 * A20-04: whether a paid order that carries a referral code should have a
 * commission. Read-only mirror of the accrual rules in `payment-webhooks.ts`
 * and `merchant-affiliate-policy-service.ts`, for the reconciliation check:
 * - `not_owed`: the rules book none (0 commission, promoter already
 *   deactivated, sold-out payment, refunded before the paid event);
 * - `owed`: they do, so a missing one is an error;
 * - `unknown`: the promoter was changed after the payment (or is gone), so what
 *   applied at payment time can no longer be told.
 */
export type MissingCommissionVerdict = { state: "not_owed" | "owed" | "unknown"; detail: string };

type ExpectationDb = Pick<PrismaClient, "affiliate" | "merchantAffiliateCheckoutSnapshot">;

/** Null when the stored plan cannot be read: then nothing excuses a missing commission. */
function plannedCommissionCents(plan: unknown) {
  const recipients = (plan as { recipients?: unknown } | null)?.recipients;
  if (!Array.isArray(recipients)) return null;
  let total = 0;
  for (const recipient of recipients) {
    const amountCents = (recipient as { amountCents?: unknown } | null)?.amountCents;
    if (!Number.isSafeInteger(amountCents)) return null;
    total += amountCents as number;
  }
  return total;
}

export async function explainMissingAffiliateCommission(db: ExpectationDb, input: {
  vendorId: string;
  referralCode: string;
  transaction: { id: string; grossAmountCents: number; metadata: unknown; refunds: ReadonlyArray<{ createdAt: Date }> };
  /** When the paid event was processed; the rules that applied then decide. */
  processedAt: Date;
}): Promise<MissingCommissionVerdict> {
  const { vendorId, transaction, processedAt } = input;
  if (paymentOversoldMarker(transaction.metadata)) return { state: "not_owed", detail: "這筆付款因售完、停售或訂單已取消而不成立，不產生佣金。" };

  // Goods-only orders: the frozen plan pays even a promoter deactivated later.
  const checkout = await db.merchantAffiliateCheckoutSnapshot.findUnique({
    where: { vendorId_paymentTransactionId: { vendorId, paymentTransactionId: transaction.id } },
    select: { calculation: { select: { plan: true } } },
  });
  if (checkout) {
    if (!checkout.calculation) return { state: "owed", detail: "結帳時已凍結佣金條件，但付款後沒有佣金計算紀錄。" };
    return plannedCommissionCents(checkout.calculation.plan) === 0
      ? { state: "not_owed", detail: "依結帳時凍結的佣金條件計算，佣金為 0 元。" }
      : { state: "owed", detail: "依結帳時凍結的佣金條件應有佣金，但找不到佣金紀錄。" };
  }

  if (transaction.refunds.some((refund) => refund.createdAt < processedAt)) return { state: "not_owed", detail: "付款通知處理前已有退款，不產生佣金。" };

  const snapshot = affiliateCommissionSnapshotFromMetadata(transaction.metadata);
  const owes = (rateBps: number) => commissionAmountCents(transaction.grossAmountCents, AffiliateCommissionRateBps.parse(rateBps)) > 0;
  if (snapshot && !owes(snapshot.commissionRateBps)) return { state: "not_owed", detail: "依結帳時的推廣比例計算，佣金為 0 元。" };

  const affiliate = await db.affiliate.findFirst({
    where: { vendorId, ...(snapshot ? { id: snapshot.affiliateId } : { code: input.referralCode }) },
    select: { isActive: true, commissionRateBps: true, updatedAt: true },
  });
  if (!affiliate) return { state: "unknown", detail: "目前找不到這個推廣者（推廣碼可能已變更），無法確認付款當時是否應有佣金。" };
  if (affiliate.updatedAt > processedAt) return { state: "unknown", detail: "推廣者資料在付款後變更過，無法確認付款當時是否啟用與適用比例，請人工核對。" };
  if (!affiliate.isActive) return { state: "not_owed", detail: "推廣者在付款時已停用，依規則不產生佣金。" };
  if (!snapshot && !owes(affiliate.commissionRateBps)) return { state: "not_owed", detail: "依付款當時的推廣比例計算，佣金為 0 元。" };
  return { state: "owed", detail: "推廣者付款時為啟用中且佣金大於 0 元，但找不到佣金紀錄。" };
}
