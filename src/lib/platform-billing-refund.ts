import type { PaymentTransaction, Prisma } from "@prisma/client";

import { applyPlatformReferralRefund, type PlatformReferralReversalDb } from "@/lib/platform-referral-commission";

/**
 * A21-03 (F3-2, F3-3): what a refund of a payment made TO the platform (a
 * plan checkout or a merchant invoice) corrects besides the payment itself:
 * the platform referral commission it earned and the merchant invoice it
 * paid. The provider webhook path has always done both; since A8-03 PayUni
 * refunds start from platform finance, so the PayUni refund execution and the
 * refund reconciliation call this in the same Serializable transaction that
 * books the refund. The commission rule is the webhook's own function
 * (`applyPlatformReferralRefund`), so all three paths reverse the same amount.
 *
 * A buyer order payment has neither, and nothing is written for it.
 */
type InvoiceProjectionDb = Pick<Prisma.TransactionClient, "invoice" | "paymentTransaction">;
export type PlatformBillingRefundDb = PlatformReferralReversalDb & InvoiceProjectionDb;

type InvoicePayment = Pick<PaymentTransaction, "id" | "vendorId" | "paymentMode" | "metadata" | "grossAmountCents">;
type RefundedPayment = InvoicePayment & Pick<PaymentTransaction, "providerName" | "status" | "refundedAmountCents">;

export class InvoiceRefundProjectionError extends Error {
  constructor() {
    super("帳單退款投影與可信付款紀錄不一致。");
    this.name = "InvoiceRefundProjectionError";
  }
}

const REFUNDABLE_INVOICE_STATUSES = ["paid", "partially_refunded", "refunded"];

/** The invoice id in the server-created checkout metadata of an invoice payment; undefined for any other payment. */
function paidInvoiceId(payment: Pick<PaymentTransaction, "paymentMode" | "metadata">) {
  const metadata = payment.metadata;
  if (payment.paymentMode !== "platform" || metadata === null || typeof metadata !== "object" || Array.isArray(metadata)
    || metadata.billingPurpose !== "invoice_payment") return undefined;
  if (typeof metadata.invoiceId !== "string" || !metadata.invoiceId.trim()) throw new InvoiceRefundProjectionError();
  return metadata.invoiceId.trim();
}

/**
 * The invoice this payment paid, or null when it is not an invoice payment.
 * Throws when the invoice is missing, belongs to another vendor, has another
 * total or was never paid: the same rules as the webhook path. The PayUni
 * pre-provider check runs this too, so such a refund is refused before any
 * money moves.
 */
export async function assertInvoiceRefundProjectable(db: Pick<InvoiceProjectionDb, "invoice">, payment: InvoicePayment) {
  const invoiceId = paidInvoiceId(payment);
  if (invoiceId === undefined) return null;
  const invoice = await db.invoice.findFirst({
    where: { id: invoiceId, vendorId: payment.vendorId },
    select: { id: true, status: true, totalCents: true },
  });
  if (!invoice || invoice.totalCents !== payment.grossAmountCents || !REFUNDABLE_INVOICE_STATUSES.includes(invoice.status)) {
    throw new InvoiceRefundProjectionError();
  }
  return invoice;
}

/**
 * Moves the invoice of a refunded payment to `partially_refunded` or
 * `refunded`. `payment` is the payment after this refund was booked.
 *
 * An invoice can have been paid twice (two checkouts both completed). Giving
 * the duplicate back must not make a paid invoice look refunded, so the state
 * follows the payment of this invoice that still holds the most money: all of
 * the total keeps the invoice as it is, part of it is `partially_refunded`,
 * nothing is `refunded`. With one payment this is exactly the webhook rule.
 * The state only moves forward, so a replay changes nothing.
 */
async function applyInvoiceRefundProjection(db: InvoiceProjectionDb, payment: RefundedPayment) {
  const invoice = await assertInvoiceRefundProjectable(db, payment);
  if (!invoice) return null;
  const otherPayments = await db.paymentTransaction.findMany({
    where: {
      vendorId: payment.vendorId,
      id: { not: payment.id },
      paymentMode: "platform",
      status: { in: ["paid", "partially_refunded"] },
      AND: [
        { metadata: { path: ["billingPurpose"], equals: "invoice_payment" } },
        { metadata: { path: ["invoiceId"], equals: invoice.id } },
      ],
    },
    select: { grossAmountCents: true, refundedAmountCents: true },
  });
  const heldCents = Math.max(...[payment, ...otherPayments].map((row) => row.grossAmountCents - row.refundedAmountCents));
  if (heldCents >= invoice.totalCents) return { invoiceId: invoice.id, status: invoice.status };

  const status = heldCents > 0 ? "partially_refunded" : "refunded";
  const from = status === "refunded" ? ["paid", "partially_refunded"] : ["paid"];
  // Already there, or further: nothing to write.
  if (!from.includes(invoice.status)) return { invoiceId: invoice.id, status: invoice.status };
  const updated = await db.invoice.updateMany({
    where: { id: invoice.id, vendorId: payment.vendorId, status: { in: from } },
    data: { status },
  });
  if (updated.count !== 1) throw new InvoiceRefundProjectionError();
  return { invoiceId: invoice.id, status };
}

/**
 * Books both corrections for one refund. `payment` is the payment after the
 * refund was booked; `eventIdentity` identifies this refund and makes the
 * commission reversal idempotent. Returns what was corrected, for the audit
 * record (null when the payment has no commission or no invoice).
 */
export async function applyPlatformBillingRefund(
  db: PlatformBillingRefundDb,
  input: { payment: RefundedPayment; eventIdentity: string; refundAmountCents: number; occurredAt: Date },
) {
  const commission = await applyPlatformReferralRefund(db, {
    paymentTransactionId: input.payment.id,
    providerName: input.payment.providerName,
    eventIdentity: input.eventIdentity,
    refundAmountCents: input.refundAmountCents,
    isFullRefund: input.payment.status === "refunded",
    occurredAt: input.occurredAt,
  });
  const invoice = await applyInvoiceRefundProjection(db, input.payment);
  return { platformReferralRefund: commission, invoiceRefund: invoice };
}

/** The part of the refund's audit record that says what else was corrected; empty for a buyer order payment. */
export function platformBillingRefundAudit(refund: Awaited<ReturnType<typeof applyPlatformBillingRefund>>) {
  return {
    ...(refund.platformReferralRefund ? { platformReferralCommissionStatus: refund.platformReferralRefund.status } : {}),
    ...(refund.invoiceRefund ? { invoiceRefund: refund.invoiceRefund } : {}),
  };
}

/**
 * For a refund that is already completely booked (reconciling it again):
 * repairs what a refund booked before A21-03 left behind. Safe to replay: a
 * reversed commission has no balance left and the invoice only moves forward.
 * An old PARTIAL refund's commission is not repaired here, because the amount
 * already reversed by a notification cannot be told apart from it; a later
 * full refund still reverses whatever is left.
 */
export async function repairPlatformBillingRefund(db: PlatformBillingRefundDb, payment: RefundedPayment, occurredAt: Date) {
  if (payment.status === "refunded") {
    await applyPlatformReferralRefund(db, {
      paymentTransactionId: payment.id,
      providerName: payment.providerName,
      eventIdentity: `repair:${payment.id}`,
      refundAmountCents: payment.refundedAmountCents,
      isFullRefund: true,
      occurredAt,
    });
  }
  await applyInvoiceRefundProjection(db, payment);
}
