import type { PaymentTransaction, Prisma } from "@prisma/client";

/** Payment statuses whose money was collected; refunds are subtracted through RefundRecord. */
export const SETTLED_PAYMENT_STATUSES = ["paid", "partially_refunded", "refunded"];

/** The calendar month of an instant. Every settlement, invoice and referral month is a UTC month, like `monthRange`. */
export function utcMonthKey(date: Date) {
  return date.toISOString().slice(0, 7);
}

/** SETTLEMENT_REVENUE_TRANSACTION_WHERE (billing.ts) for a payment row already read. */
export function isSettlementRevenuePayment(payment: Pick<PaymentTransaction, "purpose"> & { primaryCommerceOrder: object | null }) {
  return payment.purpose === "buyer_order" || (payment.purpose === "unclassified" && payment.primaryCommerceOrder !== null);
}

/**
 * A20-11: the payments that belong to a settlement month. A payment booked
 * after its own month was locked names the month that settles it in
 * `settlementMonthKey`; every other payment belongs to the UTC month it was
 * made in. The two branches never overlap, so a payment is in one month only.
 * Every reader that adds up a settlement month must use this, never
 * `occurredAt` alone. `range` is `monthRange(monthKey)`.
 */
export function settlementMonthPaymentWhere(monthKey: string, range: { start: Date; end: Date }) {
  return {
    OR: [
      { settlementMonthKey: monthKey },
      { settlementMonthKey: null, occurredAt: { gte: range.start, lt: range.end } },
    ],
  } satisfies Prisma.PaymentTransactionWhereInput;
}
