import { createHash } from "node:crypto";
import type { PaymentTransaction, Prisma } from "@prisma/client";
import { auditSnapshot } from "@/lib/audit";
import { captureOperationalError } from "@/lib/monitoring";
import {
  closeManualReconciliationEvents,
  MANUAL_RECONCILIATION_EVENT_TYPE,
  MANUAL_RECONCILIATION_STATUS,
} from "@/lib/payment-webhook-manual-reconciliation";

/**
 * A21-02 (money audit 2026-12-16-2, F-1, F-3, F-4, F-6): work items on the
 * platform's manual reconciliation queue for money that was verified as
 * collected but cannot be used as intended:
 *
 * - `plan_superseded_payment`: a plan payment whose selection was replaced by
 *   a later one; nothing is activated;
 * - `invoice_*`: an invoice payment that does not settle its invoice (another
 *   amount, already settled by another payment, or no longer payable);
 * - `duplicate_capture`: the provider collected a second trade for an order
 *   that is already paid (plans, invoices and buyer orders).
 *
 * They follow the oversold work item (payment-webhooks.ts): the event, its
 * audit row and the payment's marker are written in the payment's own
 * Serializable transaction, once per payment (or per second trade), an
 * existing event is never changed or reopened, and the error-level alert is
 * raised after the commit by the attempt that recorded it. The money itself
 * always stays recorded. Closing one books no refund.
 */
export const PLAN_SUPERSEDED_EVENT_PREFIX = "manual:plan-superseded:";
export const INVOICE_PAYMENT_EVENT_PREFIX = "manual:invoice-payment:";
export const DUPLICATE_CAPTURE_EVENT_PREFIX = "manual:duplicate-capture:";

/** All ids are keyed by the server's PaymentTransaction id. */
export const planSupersededEventId = (transactionId: string) => `${PLAN_SUPERSEDED_EVENT_PREFIX}${transactionId}`;
export const invoicePaymentEventId = (transactionId: string) => `${INVOICE_PAYMENT_EVENT_PREFIX}${transactionId}`;

/** One event per payment and second trade. A provider value that is not a short plain code is hashed, never cut. */
export function duplicateCaptureEventId(transactionId: string, providerTradeNo: string) {
  const trade = /^[A-Za-z0-9_-]{1,64}$/u.test(providerTradeNo)
    ? providerTradeNo
    : `sha256-${createHash("sha256").update(providerTradeNo).digest("hex")}`;
  return `${DUPLICATE_CAPTURE_EVENT_PREFIX}${transactionId}:${trade}`;
}

export type InvoicePaymentWorkItemReason = "invoice_amount_mismatch" | "invoice_already_paid" | "invoice_not_payable";
export type PlatformPaymentWorkItemReason = "plan_superseded_payment" | InvoicePaymentWorkItemReason | "duplicate_capture";

const EVENT_PREFIX_BY_REASON: Record<PlatformPaymentWorkItemReason, string> = {
  plan_superseded_payment: PLAN_SUPERSEDED_EVENT_PREFIX,
  invoice_amount_mismatch: INVOICE_PAYMENT_EVENT_PREFIX,
  invoice_already_paid: INVOICE_PAYMENT_EVENT_PREFIX,
  invoice_not_payable: INVOICE_PAYMENT_EVENT_PREFIX,
  duplicate_capture: DUPLICATE_CAPTURE_EVENT_PREFIX,
};

function metadataObject(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The kind of such a work item, or null for any other event: the recorded reason and the server-made id must agree. */
export function platformPaymentWorkItemReason(event: { eventId: string; payload: Prisma.JsonValue }): PlatformPaymentWorkItemReason | null {
  const reason = metadataObject(metadataObject(event.payload).reconciliation).reason;
  if (typeof reason !== "string" || !Object.hasOwn(EVENT_PREFIX_BY_REASON, reason)) return null;
  const known = reason as PlatformPaymentWorkItemReason;
  return event.eventId.startsWith(EVENT_PREFIX_BY_REASON[known]) ? known : null;
}

/**
 * Metadata key on a collected plan or invoice payment that was not used for
 * its plan or invoice. A refund then leaves the invoice alone, and a plan
 * payment under it is no purchase (platform-referral.ts). A duplicate capture
 * leaves no marker: the payment it names is a normal, booked one.
 */
export const PLATFORM_PAYMENT_WORK_ITEM_METADATA_KEY = "platformPaymentWorkItem";

export type PlatformPaymentWorkItemMarker = {
  reason: Exclude<PlatformPaymentWorkItemReason, "duplicate_capture">;
  webhookEventId: string;
  recordedAt: string;
};

export function platformPaymentWorkItemMarker(metadata: unknown) {
  const marker = metadataObject(metadata)[PLATFORM_PAYMENT_WORK_ITEM_METADATA_KEY];
  return marker && typeof marker === "object" && !Array.isArray(marker) ? marker as Partial<PlatformPaymentWorkItemMarker> : null;
}

export type PlatformPaymentWorkItemRecording = {
  reconciliationEventId: string;
  provider: string;
  reason: PlatformPaymentWorkItemReason;
};

type WorkItemTransaction = Pick<PaymentTransaction, "id" | "vendorId" | "orderNumber" | "providerTradeNo">;

/** Creates the event and its audit row once; null when it already existed (open or closed). */
async function createWorkItem(tx: Prisma.TransactionClient, input: {
  provider: string;
  transaction: WorkItemTransaction;
  eventId: string;
  reason: PlatformPaymentWorkItemReason;
  auditAction: string;
  details: Record<string, string | number | null>;
}): Promise<PlatformPaymentWorkItemRecording | null> {
  const { provider, transaction, eventId, reason } = input;
  // ON CONFLICT DO NOTHING: a duplicate never aborts the PostgreSQL transaction.
  const created = await tx.webhookEvent.createMany({
    data: [{
      provider,
      eventId,
      eventType: MANUAL_RECONCILIATION_EVENT_TYPE,
      vendorId: transaction.vendorId,
      status: MANUAL_RECONCILIATION_STATUS,
      maxRetries: 0,
      errorMessage: `Manual reconciliation required: ${reason}`,
      payload: {
        reconciliation: {
          reason,
          orderNumber: transaction.orderNumber,
          providerTradeNo: transaction.providerTradeNo,
          tradeStatus: "1",
          matchedTransaction: transaction.id,
          ...input.details,
        },
      },
    }],
    skipDuplicates: true,
  });
  const event = await tx.webhookEvent.findUniqueOrThrow({
    where: { provider_eventId: { provider, eventId } },
    select: { id: true, vendorId: true },
  });
  if (event.vendorId !== transaction.vendorId) throw new Error("Platform payment work item belongs to another vendor.");
  if (created.count === 0) return null;
  await tx.auditLog.create({
    data: {
      vendorId: transaction.vendorId,
      actorLabel: `webhook:${provider}`,
      action: input.auditAction,
      targetType: "PaymentTransaction",
      targetId: transaction.id,
      after: auditSnapshot({ reconciliationEventId: event.id, reason, ...input.details }),
    },
  });
  return { reconciliationEventId: event.id, provider, reason };
}

/** Records a collected plan or invoice payment that was not used, with its marker on the payment. */
export async function recordUnusedPlatformPayment(tx: Prisma.TransactionClient, input: {
  provider: string;
  /** The payment as this attempt saved it (`paid`, server amount and trade number, server-owned metadata). */
  transaction: WorkItemTransaction & Pick<PaymentTransaction, "metadata">;
  reason: PlatformPaymentWorkItemMarker["reason"];
  details: Record<string, string | number | null>;
  occurredAt: Date;
}) {
  const { transaction, reason } = input;
  const planPayment = reason === "plan_superseded_payment";
  const recording = await createWorkItem(tx, {
    provider: input.provider,
    transaction,
    eventId: planPayment ? planSupersededEventId(transaction.id) : invoicePaymentEventId(transaction.id),
    reason,
    auditAction: planPayment ? "payment_plan_superseded_recorded" : "payment_invoice_unapplied_recorded",
    details: input.details,
  });
  if (!recording) return null;
  const marker: PlatformPaymentWorkItemMarker = { reason, webhookEventId: recording.reconciliationEventId, recordedAt: input.occurredAt.toISOString() };
  const marked = await tx.paymentTransaction.updateMany({
    where: { id: transaction.id, vendorId: transaction.vendorId, status: { in: ["paid", "partially_refunded"] } },
    data: { metadata: { ...metadataObject(transaction.metadata), [PLATFORM_PAYMENT_WORK_ITEM_METADATA_KEY]: marker } as Prisma.InputJsonObject },
  });
  if (marked.count !== 1) throw new Error("Platform payment changed while recording its work item.");
  return recording;
}

/** Payment states that already hold a booked collection. */
const BOOKED_STATUSES: readonly string[] = ["paid", "partially_refunded", "refunded"];

type BookedPayment = Pick<PaymentTransaction, "status" | "providerTradeNo">;

/** F-4: a verified collection under another trade number than the one this payment is booked with. */
export function isSecondCapture(payment: BookedPayment | null, providerTradeNo: string | null | undefined) {
  return Boolean(payment && BOOKED_STATUSES.includes(payment.status) && payment.providerTradeNo
    && providerTradeNo && payment.providerTradeNo !== providerTradeNo);
}

/**
 * F-4: a provider event of a second trade of an already paid order, or null
 * when the event is not one. The booked payment is never changed: its trade
 * number is what a platform refund returns. A paid event opens one work item
 * per second trade; a refund notice of a recorded second trade is that
 * trade's money going back, so it is not booked against this payment either.
 * A refund notice of a trade that was never recorded throws: the event stays
 * failed for a human, and no payment, invoice or commission changes.
 */
export async function applySecondCaptureEvent(tx: Prisma.TransactionClient, input: {
  provider: string;
  eventType: string;
  providerTradeNo: string | undefined;
  /** As the provider reported it, in cents; it may differ from the booked amount. */
  reportedAmountCents: number;
  transaction: PaymentTransaction | null;
}): Promise<{ recording: PlatformPaymentWorkItemRecording | null } | null> {
  const { provider, transaction, providerTradeNo } = input;
  if (!transaction || !providerTradeNo || !isSecondCapture(transaction, providerTradeNo)) return null;
  const eventId = duplicateCaptureEventId(transaction.id, providerTradeNo);
  if (input.eventType === "refunded" || input.eventType === "partially_refunded") {
    const recorded = await tx.webhookEvent.findUnique({ where: { provider_eventId: { provider, eventId } }, select: { vendorId: true } });
    if (recorded?.vendorId !== transaction.vendorId) throw new Error("退款 webhook 的交易編號與已入帳的付款不同，需人工對帳。");
    return { recording: null };
  }
  if (input.eventType !== "paid") return null;
  const recording = await createWorkItem(tx, {
    provider,
    transaction: { ...transaction, providerTradeNo: providerTradeNo.slice(0, 191) },
    eventId,
    reason: "duplicate_capture",
    auditAction: "payment_duplicate_capture_recorded",
    details: {
      bookedProviderTradeNo: transaction.providerTradeNo,
      expectedAmountCents: transaction.grossAmountCents,
      reportedAmountCents: input.reportedAmountCents,
    },
  });
  return { recording };
}

/** Allowlisted, PII-free context only; finance opens the event for the rest. Call it after the commit. */
export function alertPlatformPaymentWorkItems(recordings: readonly (PlatformPaymentWorkItemRecording | null)[]) {
  for (const recording of recordings) {
    if (!recording) continue;
    try {
      captureOperationalError(new Error("Collected payment needs platform finance"), {
        source: "payment_webhook",
        operation: recording.reason,
        provider: recording.provider,
        status: MANUAL_RECONCILIATION_STATUS,
        webhookEventId: recording.reconciliationEventId,
      }, { level: "error", fingerprint: ["platform-payment-work-item", recording.reason, recording.provider] });
    } catch {
      // The alert never changes the committed payment or the response.
    }
  }
}

/**
 * A full refund returned the whole booked payment, so its plan or invoice work
 * item is finished. A duplicate capture stays open: the platform refund
 * returns the booked trade, never the second one.
 */
export async function closePlatformPaymentWorkItemsAfterFullRefund(
  tx: Pick<Prisma.TransactionClient, "webhookEvent">,
  transaction: Pick<PaymentTransaction, "id" | "vendorId">,
  trustedCheckoutMetadata: unknown,
  now: Date,
) {
  if (!platformPaymentWorkItemMarker(trustedCheckoutMetadata)) return;
  await closeManualReconciliationEvents(tx, {
    eventId: { in: [planSupersededEventId(transaction.id), invoicePaymentEventId(transaction.id)] },
    vendorId: transaction.vendorId,
  }, "Resolved by full refund of the payment", now);
}

/** This vendor's plan payments that platform finance still has to settle (the plan page shows them). */
export async function openPlanSupersededPayments(
  db: Pick<Prisma.TransactionClient, "webhookEvent" | "paymentTransaction">,
  vendorId: string,
) {
  const events = await db.webhookEvent.findMany({
    where: { vendorId, status: MANUAL_RECONCILIATION_STATUS, eventId: { startsWith: PLAN_SUPERSEDED_EVENT_PREFIX } },
    select: { eventId: true },
    orderBy: { createdAt: "desc" },
    take: 5,
  });
  if (events.length === 0) return [];
  return db.paymentTransaction.findMany({
    where: { vendorId, id: { in: events.map((event) => event.eventId.slice(PLAN_SUPERSEDED_EVENT_PREFIX.length)) } },
    select: { id: true, orderNumber: true, grossAmountCents: true, currency: true },
    orderBy: { createdAt: "desc" },
  });
}

/** An invoice payment of this vendor that platform finance still has to settle, or null. */
export async function openInvoicePaymentWorkItem(
  db: Pick<Prisma.TransactionClient, "webhookEvent">,
  input: { vendorId: string; invoiceId: string },
) {
  return db.webhookEvent.findFirst({
    where: {
      vendorId: input.vendorId,
      status: MANUAL_RECONCILIATION_STATUS,
      eventId: { startsWith: INVOICE_PAYMENT_EVENT_PREFIX },
      payload: { path: ["reconciliation", "invoiceId"], equals: input.invoiceId },
    },
    select: { id: true },
  });
}
