import type { Prisma } from "@prisma/client";

type CalculationDb = Pick<Prisma.TransactionClient, "merchantAffiliateCalculation">;

/**
 * The immutable merchant affiliate calculation a refund reverses, bound to the
 * refund's vendor and to the payment it was calculated for. Shared by the
 * refund accounting and the PayUni pre-provider check (A8-03), so both refuse
 * the same mismatched record.
 */
export async function merchantAffiliateCalculationForRefund(
  db: CalculationDb,
  input: { vendorId: string; transactionId: string; merchantCalculationId: string },
) {
  const calculation = await db.merchantAffiliateCalculation.findFirst({
    where: { id: input.merchantCalculationId, vendorId: input.vendorId },
    include: { checkout: true },
  });
  if (!calculation || calculation.checkout.paymentTransactionId !== input.transactionId) throw new Error("退款不符合原始佣金計算。");
  return calculation;
}
