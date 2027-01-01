import { Prisma, type PrismaClient } from "@prisma/client";

import { platformCollectsSql } from "@/lib/settlement-plan";

/**
 * A21-12: the stored settlement amounts, laid out for the merchant page. Display
 * only: nothing here is written back or used to pay anyone.
 *
 * The payout rows add up to the payout, as billing.ts and settlement-period.ts
 * compute it: payable = (platform collects ? sales - refunds - fees : 0) -
 * students' course shares + carried in, and payout = payable + applied adjustment - carried out (<= 0).
 * The invoiced rows are billed separately and are never taken from the payout.
 */
export type SettlementAmounts = {
  grossRevenueCents: number;
  refundAmountCents: number;
  paymentGatewayFeeCents: number;
  transactionServiceFeeCents: number;
  monthlyFeeCents: number;
  overflowFeeCents: number;
  paymentServiceFeeCents: number;
  affiliateManagementFeeCents: number;
  /** Students' course shares the platform pays (A22-06); negative gives back. */
  coursePromoterShareCents: number;
  payoutableAmountCents: number;
  carriedInCents: number;
  adjustmentAmountCents: number;
  carriedOutCents: number;
  finalPayoutAmountCents: number;
};

export type SettlementRow = { label: string; cents: number };

/** A fee the platform no longer charges (A22-01): only older months that have it list it. */
function formerFee(label: string, cents: number): SettlementRow[] {
  return cents === 0 ? [] : [{ label, cents }];
}

export function settlementBreakdown(settlement: SettlementAmounts, platformCollected: boolean) {
  const {
    carriedInCents, carriedOutCents, finalPayoutAmountCents, payoutableAmountCents,
    adjustmentAmountCents, grossRevenueCents, refundAmountCents, paymentGatewayFeeCents, transactionServiceFeeCents, coursePromoterShareCents,
  } = settlement;
  const payoutRows: SettlementRow[] = [];
  if (platformCollected) {
    // The stored fees are cut at 0; a month that got back more fees than it paid adds the rest here.
    const returnedFeeCents = payoutableAmountCents - carriedInCents + coursePromoterShareCents
      - (grossRevenueCents - paymentGatewayFeeCents - transactionServiceFeeCents);
    payoutRows.push(
      { label: "成交額", cents: grossRevenueCents + refundAmountCents },
      { label: "退款金額", cents: -refundAmountCents },
      { label: "金流手續費", cents: -paymentGatewayFeeCents },
      ...formerFee("交易服務費", -transactionServiceFeeCents),
    );
    if (returnedFeeCents !== 0) payoutRows.push({ label: "退回的手續費", cents: returnedFeeCents });
  }
  // Negative: students' shares that were refunded or voided come back to the merchant.
  if (coursePromoterShareCents !== 0) payoutRows.push({ label: coursePromoterShareCents > 0 ? "學生分潤（平台代付）" : "退回的學生分潤", cents: 0 - coursePromoterShareCents });
  // A negative adjustment never deepens a carry, so less than the stored one can apply.
  const appliedAdjustmentCents = finalPayoutAmountCents + carriedOutCents - payoutableAmountCents;
  payoutRows.push(
    { label: "上期負餘額扣抵", cents: carriedInCents },
    { label: "調整金額", cents: appliedAdjustmentCents },
    { label: "結轉至下一期扣抵", cents: -carriedOutCents },
  );

  const invoicedRows: SettlementRow[] = [
    { label: "月費", cents: settlement.monthlyFeeCents },
    { label: "超額用量", cents: settlement.overflowFeeCents },
    ...formerFee("金流服務費", settlement.paymentServiceFeeCents),
    // Taken from the payout when the platform collects; otherwise invoiced.
    ...(platformCollected ? [] : formerFee("交易服務費", transactionServiceFeeCents)),
    ...formerFee("聯盟管理費", settlement.affiliateManagementFeeCents),
  ];

  return {
    payoutRows,
    invoicedRows,
    invoicedTotalCents: invoicedRows.reduce((sum, row) => sum + row.cents, 0),
    /** Set when the stored adjustment is larger than what this month could take. */
    unappliedAdjustment: appliedAdjustmentCents === adjustmentAmountCents
      ? null
      : { adjustmentAmountCents, appliedAdjustmentCents },
  };
}

/** The vendor's settlement months that the merchant collected itself (byo), from the one plan rule. */
export async function readMerchantCollectedMonths(db: Pick<PrismaClient, "$queryRaw">, vendorId: string) {
  const rows = await db.$queryRaw<Array<{ monthKey: string; platformCollects: boolean }>>`
    SELECT s."monthKey", ${platformCollectsSql(Prisma.sql`s."vendorId"`, Prisma.sql`s."monthKey"`)} AS "platformCollects"
    FROM "Settlement" s
    WHERE s."vendorId" = ${vendorId}
  `;
  return new Set(rows.filter((row) => row.platformCollects === false).map((row) => row.monthKey));
}
