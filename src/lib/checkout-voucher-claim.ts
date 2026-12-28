import type { Prisma } from "@prisma/client";

export class VoucherClaimConflictError extends Error {}

export type EligibleCheckoutVoucherClaim = {
  id: string;
  source: "automation" | "live";
  discountAmountCents: number;
} | null;

/**
 * A21-06: gives back what an order used that never reached the payment
 * provider: its live flash-sale slot, live voucher and automation voucher. Only
 * the caller knows that nobody can pay this order any more; for every other
 * unpaid order they stay used, because it may still be paid.
 */
export async function releaseCheckoutClaims(tx: Prisma.TransactionClient, { vendorId, orderId }: { vendorId: string; orderId: string }) {
  await tx.liveInteractionResponse.updateMany({
    where: { vendorId, usedOrderId: orderId, eventType: { in: ["flash_sale", "flash_voucher"] } },
    data: { usedOrderId: null, discountAmountCents: null },
  });
  await tx.automationVoucherGrant.updateMany({
    where: { vendorId, usedOrderId: orderId },
    data: { usedOrderId: null, redeemedAt: null },
  });
}

/** 在訂單交易內一次性核銷；交易回滾時優惠券也一併還原。 */
export async function consumeCheckoutVoucherClaim(
  tx: Prisma.TransactionClient,
  claim: EligibleCheckoutVoucherClaim,
  input: { vendorId: string; orderId: string; now: Date },
) {
  if (!claim) return;
  if (claim.source === "live") {
    const consumed = await tx.liveInteractionResponse.updateMany({
      where: { id: claim.id, vendorId: input.vendorId, eventType: "flash_voucher", usedOrderId: null, expiresAt: { gt: input.now } },
      data: { usedOrderId: input.orderId, discountAmountCents: claim.discountAmountCents },
    });
    if (consumed.count !== 1) throw new VoucherClaimConflictError();
    return;
  }
  const consumed = await tx.automationVoucherGrant.updateMany({
    where: {
      id: claim.id,
      vendorId: input.vendorId,
      usedOrderId: null,
      expiresAt: { gt: input.now },
    },
    data: { usedOrderId: input.orderId, redeemedAt: input.now },
  });
  if (consumed.count !== 1) throw new VoucherClaimConflictError();
}
