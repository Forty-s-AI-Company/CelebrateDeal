import type { Invoice, PaymentTransaction, Prisma, VendorSubscription } from "@prisma/client";
import { latePaymentCanActivate, laterPlanSelections, WAITING_PLAN_SELECTION_STATUSES, type LaterPlanSelection } from "@/lib/platform-late-plan-payment";
import type { PaymentWebhookPayloadInput } from "@/lib/payment-providers/contract";
import {
  platformPaymentWorkItemMarker,
  recordUnusedPlatformPayment,
  type InvoicePaymentWorkItemReason,
  type PlatformPaymentWorkItemRecording,
} from "@/lib/platform-payment-work-items";
import { referralPriceSnapshot } from "@/lib/platform-referral";
import { moveRefundedInvoice } from "@/lib/platform-billing-refund";
import { applyPlatformSubscriptionRefundProjection } from "@/lib/platform-subscription-refund";
import { nextPlanMonthStart, paidPlanStartsNextMonth } from "@/lib/plan-downgrade";
import { applyDuePlanChange, auditPlanSchedule, cancelScheduledPlan, SCHEDULED_PLAN_STATUS, type PlanScheduleAlert } from "@/lib/scheduled-plan-change";

/**
 * What a verified provider event does to the plan or invoice a merchant pays
 * the platform for (moved out of payment-webhooks.ts with A21-02). Both
 * functions run inside the payment's Serializable transaction. A verified
 * collection is never rolled back because of the plan's or invoice's state:
 * when it cannot be used, it becomes a platform finance work item
 * (platform-payment-work-items.ts). Only an identity mismatch (another
 * vendor's record, another plan than the checkout stored) still throws.
 */
function metadataText(metadata: unknown, key: string) {
  const value = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? (metadata as Record<string, unknown>)[key] : null;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export const platformSubscriptionIdFromMetadata = (metadata: unknown) => metadataText(metadata, "platformSubscriptionId");
export const billingPurposeFromMetadata = (metadata: unknown) => metadataText(metadata, "billingPurpose");
export const invoiceIdFromMetadata = (metadata: unknown) => metadataText(metadata, "invoiceId");
export const billingPlanIdFromMetadata = (metadata: unknown) => metadataText(metadata, "billingPlanId");

type PlatformPaymentEventInput = {
  vendorId: string;
  provider: string;
  eventType: PaymentWebhookPayloadInput["eventType"];
  /** The payment as this attempt saved it. */
  transaction: PaymentTransaction;
  /** Server-owned checkout metadata read before this event; provider metadata never selects anything. */
  trustedMetadata: unknown;
  currentTransactionExists: boolean;
  occurredAt: Date;
};

/** A saved payment that holds money: a paid event of an already refunded payment leaves it `refunded`. */
function holdsCollection(transaction: Pick<PaymentTransaction, "status">) {
  return transaction.status === "paid" || transaction.status === "partially_refunded";
}

/** `planSchedule`: what this event did to a cheaper plan scheduled for next month, alerted after the commit (A22-03). */
type SubscriptionOutcome = { subscription: VendorSubscription | null; workItem: PlatformPaymentWorkItemRecording | null; planSchedule?: PlanScheduleAlert };

const newestFirst = { createdAt: "desc" } as const;

async function recordSupersededPlan(db: Prisma.TransactionClient, input: PlatformPaymentEventInput, subscription: VendorSubscription): Promise<SubscriptionOutcome> {
  if (!holdsCollection(input.transaction)) return { subscription, workItem: null };
  const newer = await db.vendorSubscription.findFirst({
    where: { vendorId: input.vendorId, id: { not: subscription.id }, status: { in: ["active", "pending_payment"] } },
    orderBy: newestFirst,
    select: { id: true, planId: true, status: true },
  });
  const workItem = await recordUnusedPlatformPayment(db, {
    provider: input.provider,
    transaction: input.transaction,
    reason: "plan_superseded_payment",
    details: {
      subscriptionId: subscription.id,
      billingPlanId: subscription.planId,
      currentSubscriptionId: newer?.id ?? null,
      currentSubscriptionStatus: newer?.status ?? null,
      reportedAmountCents: input.transaction.grossAmountCents,
    },
    occurredAt: input.occurredAt,
  });
  return { subscription, workItem };
}

/**
 * A payment can be booked after the plan it replaces started, although it was
 * made before (a lost notification). A plan never ends before it started: it
 * would then cover no month, not even one it really ran in (A21-01 MINOR-1).
 */
async function endReplacedPlans(db: Prisma.TransactionClient, input: PlatformPaymentEventInput, subscription: VendorSubscription) {
  const replaced = { vendorId: input.vendorId, status: "active", id: { not: subscription.id } };
  const later = await db.vendorSubscription.findMany({ where: { ...replaced, startedAt: { gt: input.occurredAt } }, select: { id: true, startedAt: true } });
  for (const { id, startedAt } of later) {
    await db.vendorSubscription.updateMany({ where: { ...replaced, id }, data: { status: "ended", endedAt: startedAt } });
  }
  await db.vendorSubscription.updateMany({ where: replaced, data: { status: "ended", endedAt: input.occurredAt } });
}

/**
 * A22-03: a paid plan starts with its payment and replaces what was scheduled.
 *
 * The exception is a checkout of a cheaper plan that was started before that
 * rule: the merchant already used, and owes, this month on the current plan,
 * so the plan starts on the first of the next month and the payment is that
 * month's fee (its `startedAt` is what plan-fee-month.ts reads). Whether it is
 * cheaper is decided with what the checkout charged (paidPlanStartsNextMonth).
 */
async function startPaidPlan(db: Prisma.TransactionClient, input: PlatformPaymentEventInput, subscription: VendorSubscription): Promise<SubscriptionOutcome> {
  const { vendorId, occurredAt } = input;
  // As of the payment: a change that began after it is replaced by it.
  const due = await applyDuePlanChange(db, { vendorId, asOf: occurredAt });
  const workItems = [...due.workItems, ...await cancelScheduledPlan(db, { state: due.state, reason: "plan_paid", at: occurredAt })];
  const current = due.state.active[0];
  const plan = await db.billingPlan.findUnique({ where: { id: subscription.planId } });
  if (!plan || !paidPlanStartsNextMonth(plan, input.transaction, current)) {
    return { subscription: await activatePlatformSubscription(db, input, subscription), workItem: null, planSchedule: { outcome: due.outcome, workItems } };
  }

  const startsAt = nextPlanMonthStart(occurredAt);
  await db.vendorSubscription.update({ where: { id: subscription.id }, data: { status: SCHEDULED_PLAN_STATUS, startedAt: startsAt, endedAt: null } });
  await auditPlanSchedule(db, {
    vendorId, targetId: subscription.id, action: "schedule_plan_change", actor: { label: `webhook:${input.provider}` },
    before: { currentPlan: { subscriptionId: current!.id, planId: current!.planId } },
    after: { planId: plan.id, planCode: plan.code, paymentTransactionId: input.transaction.id, startsAt },
  });
  // The notification may arrive after that month began.
  const started = await applyDuePlanChange(db, { vendorId, asOf: new Date() });
  return {
    subscription: await db.vendorSubscription.findUniqueOrThrow({ where: { id: subscription.id } }),
    workItem: null,
    planSchedule: { outcome: started.outcome === "none" ? due.outcome : started.outcome, workItems: [...workItems, ...started.workItems] },
  };
}

async function activatePlatformSubscription(db: Prisma.TransactionClient, input: PlatformPaymentEventInput, subscription: VendorSubscription) {
  await endReplacedPlans(db, input, subscription);
  const activated = await db.vendorSubscription.update({
    where: { id: subscription.id },
    // A selection that a later attempt at the same plan had replaced has an end (A21-11).
    data: { status: "active", startedAt: input.occurredAt, endedAt: null },
    include: { plan: true },
  });
  const { plan } = activated;
  const limits = {
    billingPlanId: activated.planId,
    entitlementStatus: "active",
    streamMinutesLimit: plan.includedStreamMinutes,
    storageMinutesLimit: plan.includedStorageMinutes,
    creditsLimit: plan.includedCredits,
  };
  await db.vendorUsageLimit.upsert({
    where: { vendorId: input.vendorId },
    create: {
      vendorId: input.vendorId,
      ...limits,
      resetAt: new Date(Date.UTC(input.occurredAt.getUTCFullYear(), input.occurredAt.getUTCMonth() + 1, 1)),
    },
    update: limits,
  });
  return activated;
}

/**
 * The selection that was paid replaces the later attempts at the same plan:
 * money that still arrives for one of those is a second collection. They were
 * the vendor's newest selections, so the referral is with one of them; it
 * moves to the selection that was paid, which earns the commission.
 */
async function replaceLaterAttempts(db: Prisma.TransactionClient, input: PlatformPaymentEventInput, subscription: VendorSubscription, later: readonly LaterPlanSelection[]) {
  const laterIds = later.map((selection) => selection.id);
  await db.vendorSubscription.updateMany({
    where: { vendorId: input.vendorId, id: { in: laterIds }, status: { in: [...WAITING_PLAN_SELECTION_STATUSES] } },
    data: { status: "payment_superseded", endedAt: input.occurredAt },
  });
  const attributions = await db.platformReferralAttribution.findMany({
    where: { subscriptionId: { in: [subscription.id, ...laterIds] }, subscription: { vendorId: input.vendorId } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, subscriptionId: true },
  });
  if (attributions.length === 0 || attributions.some((attribution) => attribution.subscriptionId === subscription.id)) return;
  await db.platformReferralAttribution.update({
    where: { id: attributions[0]!.id },
    // The discount and list price are those of the checkout that was paid.
    data: { subscriptionId: subscription.id, ...referralPriceSnapshot({ metadata: input.trustedMetadata, grossAmountCents: input.transaction.grossAmountCents }) },
  });
}

/**
 * A21-02 F-1 / F-3, A21-11. A paid event activates a selection that is still
 * waiting, or whose earlier attempt failed (or was closed as abandoned),
 * unless the vendor has chosen a plan since: then the money is kept, nothing
 * is activated, and platform finance gets the payment. What became of that
 * later choice (closed, failed, refunded) makes no difference, and selections
 * stored before the checkout superseded failed ones are covered too.
 *
 * Choosing the same plan again is no other choice: whichever of those
 * attempts is paid first activates the plan, and any further one is a
 * duplicate collection for platform finance.
 *
 * The free closed-beta plan is given by the platform, not chosen by the
 * vendor, so a payment still replaces it (A21-05). A selection that was once
 * active, or whose payment was refunded, is left as it is, and so is a payment
 * that finance already has as a work item.
 */
async function applyPaidPlan(db: Prisma.TransactionClient, input: PlatformPaymentEventInput, subscription: VendorSubscription): Promise<SubscriptionOutcome> {
  const superseded = subscription.status === "payment_superseded";
  if (!superseded && !(WAITING_PLAN_SELECTION_STATUSES as readonly string[]).includes(subscription.status)) return { subscription, workItem: null };
  if (!holdsCollection(input.transaction)) return { subscription, workItem: null };

  const later = await laterPlanSelections(db, subscription);
  if (later.length > 0 && latePaymentCanActivate(subscription, later) && !platformPaymentWorkItemMarker(input.trustedMetadata)) {
    await replaceLaterAttempts(db, input, subscription, later);
  } else if (superseded || later.length > 0) {
    return recordSupersededPlan(db, input, superseded ? subscription : await db.vendorSubscription.update({
      where: { id: subscription.id },
      data: { status: "payment_superseded", endedAt: input.occurredAt },
    }));
  }
  return startPaidPlan(db, input, subscription);
}

function mergePlanScheduleAlerts(alerts: readonly PlanScheduleAlert[]): PlanScheduleAlert | undefined {
  if (alerts.length === 0) return undefined;
  const unavailable = alerts.some((alert) => alert.outcome === "plan_unavailable");
  return { outcome: unavailable ? "plan_unavailable" : alerts[0]!.outcome, workItems: alerts.flatMap((alert) => alert.workItems) };
}

/**
 * Activates only a subscription referenced by the server-created pending
 * transaction. Provider payload metadata is never allowed to select a plan.
 */
export async function reconcilePlatformSubscription(db: Prisma.TransactionClient, input: PlatformPaymentEventInput): Promise<SubscriptionOutcome> {
  const none: SubscriptionOutcome = { subscription: null, workItem: null };
  if (!input.currentTransactionExists) return none;
  if (input.transaction.paymentMode !== "platform") return none;
  if (billingPurposeFromMetadata(input.trustedMetadata) !== "platform_subscription_checkout") return none;

  const subscriptionId = platformSubscriptionIdFromMetadata(input.trustedMetadata);
  if (!subscriptionId) return none;

  const expectedPlanId = billingPlanIdFromMetadata(input.trustedMetadata);
  const subscription = await db.vendorSubscription.findUnique({ where: { id: subscriptionId } });
  if (!subscription || subscription.vendorId !== input.vendorId) {
    throw new Error("平台方案付款找不到可信的訂閱交易。 ");
  }
  if (expectedPlanId && subscription.planId !== expectedPlanId) {
    throw new Error("平台方案付款的方案 snapshot 不一致。 ");
  }

  if (input.eventType === "paid") return applyPaidPlan(db, input, subscription);

  if (input.eventType === "failed" && subscription.status === "pending_payment") {
    // A failed provider callback is not payment proof. The referral
    // attribution stays on the failed selection, which earns nothing, so the
    // vendor's next plan selection carries it over
    // (FAILED_PLATFORM_SUBSCRIPTION_STATUS in platform-referral.ts).
    const failed = await db.vendorSubscription.update({
      where: { id: subscription.id },
      data: { status: "payment_failed" },
    });
    return { subscription: failed, workItem: null };
  }

  if (input.eventType === "refunded") {
    const persisted = await db.paymentTransaction.findFirst({ where: { id: input.transaction.id, vendorId: input.vendorId } });
    if (!persisted) throw new Error("平台方案退款付款紀錄不存在。");
    const alerts: PlanScheduleAlert[] = [];
    const refunded = await applyPlatformSubscriptionRefundProjection(db, persisted, input.occurredAt, alerts);
    return { subscription: refunded, workItem: null, planSchedule: mergePlanScheduleAlerts(alerts) };
  }

  return { subscription, workItem: null };
}

/**
 * `invoice` is the invoice this payment settles or settled, or null when the
 * payment does not belong to one (or was not used for it): only then may a
 * renewal commission be based on it.
 */
type InvoiceOutcome = { invoice: Invoice | null; workItem: PlatformPaymentWorkItemRecording | null };

const SETTLED_INVOICE_STATUSES: readonly string[] = ["paid", "partially_refunded", "refunded"];
const PAYABLE_INVOICE_STATUSES = ["issued", "overdue"];

/** Whether another payment of this invoice was used for it (its own replays are not "another"). */
async function settledByAnotherPayment(db: Prisma.TransactionClient, input: PlatformPaymentEventInput, invoiceId: string) {
  const others = await db.paymentTransaction.findMany({
    where: {
      vendorId: input.vendorId,
      id: { not: input.transaction.id },
      paymentMode: "platform",
      status: { in: [...SETTLED_INVOICE_STATUSES] },
      AND: [
        { metadata: { path: ["billingPurpose"], equals: "invoice_payment" } },
        { metadata: { path: ["invoiceId"], equals: invoiceId } },
      ],
    },
    select: { metadata: true },
  });
  return others.some((other) => !platformPaymentWorkItemMarker(other.metadata));
}

async function unusedInvoicePaymentReason(db: Prisma.TransactionClient, input: PlatformPaymentEventInput, invoice: Invoice): Promise<InvoicePaymentWorkItemReason | null> {
  if (SETTLED_INVOICE_STATUSES.includes(invoice.status)) {
    return await settledByAnotherPayment(db, input, invoice.id) ? "invoice_already_paid" : null;
  }
  if (!PAYABLE_INVOICE_STATUSES.includes(invoice.status)) return "invoice_not_payable";
  return input.transaction.grossAmountCents === invoice.totalCents ? null : "invoice_amount_mismatch";
}

/** A21-02 F-6: a verified collection is recorded whatever the invoice says; only a matching one settles it. */
async function applyPaidInvoice(db: Prisma.TransactionClient, input: PlatformPaymentEventInput, invoice: Invoice): Promise<InvoiceOutcome> {
  // A replay for a payment that was not used, or was refunded, changes nothing.
  if (platformPaymentWorkItemMarker(input.trustedMetadata)) return { invoice: null, workItem: null };
  if (!holdsCollection(input.transaction)) return { invoice, workItem: null };

  const reason = await unusedInvoicePaymentReason(db, input, invoice);
  if (reason) {
    const workItem = await recordUnusedPlatformPayment(db, {
      provider: input.provider,
      transaction: input.transaction,
      reason,
      details: {
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        invoiceStatus: invoice.status,
        expectedAmountCents: invoice.totalCents,
        reportedAmountCents: input.transaction.grossAmountCents,
      },
      occurredAt: input.occurredAt,
    });
    return { invoice: null, workItem };
  }
  if (SETTLED_INVOICE_STATUSES.includes(invoice.status)) return { invoice, workItem: null };

  // Conditional on what was just read; a concurrent change aborts this
  // Serializable transaction, and the retry decides again.
  const updated = await db.invoice.updateMany({
    where: {
      id: invoice.id,
      vendorId: input.vendorId,
      status: { in: PAYABLE_INVOICE_STATUSES },
      totalCents: input.transaction.grossAmountCents,
    },
    data: { status: "paid", paidAt: input.occurredAt },
  });
  if (updated.count !== 1) throw new Error("帳單付款更新發生狀態衝突。 ");
  return { invoice: await db.invoice.findUnique({ where: { id: invoice.id } }), workItem: null };
}

/**
 * A refund follows its payment. It moves the invoice only when this payment
 * settled it, by the rule of a platform refund: another payment that still
 * covers the invoice keeps it paid, also when the provider repeats a
 * notification. An unpaid invoice stays as it is and never blocks the refund.
 */
async function applyRefundedInvoice(db: Prisma.TransactionClient, input: PlatformPaymentEventInput, invoice: Invoice): Promise<InvoiceOutcome> {
  if (platformPaymentWorkItemMarker(input.trustedMetadata)) return { invoice: null, workItem: null };
  if (!SETTLED_INVOICE_STATUSES.includes(invoice.status)) return { invoice, workItem: null };
  // The refund totals were booked after this attempt saved the payment.
  const refunded = await db.paymentTransaction.findFirst({ where: { id: input.transaction.id, vendorId: input.vendorId } });
  if (!refunded) throw new Error("帳單退款付款紀錄不存在。");
  const { status } = await moveRefundedInvoice(db, refunded, invoice);
  return { invoice: { ...invoice, status }, workItem: null };
}

/**
 * Reconciles a server-created manual invoice checkout. The invoice identity
 * comes only from the stored checkout metadata; provider callback metadata is
 * never allowed to select a tenant or invoice.
 */
export async function reconcileInvoicePayment(db: Prisma.TransactionClient, input: PlatformPaymentEventInput): Promise<InvoiceOutcome> {
  const none: InvoiceOutcome = { invoice: null, workItem: null };
  if (!input.currentTransactionExists) return none;
  if (input.transaction.paymentMode !== "platform") return none;
  if (billingPurposeFromMetadata(input.trustedMetadata) !== "invoice_payment") return none;

  const invoiceId = invoiceIdFromMetadata(input.trustedMetadata);
  if (!invoiceId) throw new Error("帳單付款交易缺少可信的 invoiceId。 ");
  const invoice = await db.invoice.findFirst({ where: { id: invoiceId, vendorId: input.vendorId } });
  if (!invoice) throw new Error("帳單付款交易找不到可信的商家帳單。 ");

  if (input.eventType === "paid") return applyPaidInvoice(db, input, invoice);
  if (input.eventType === "partially_refunded" || input.eventType === "refunded") return applyRefundedInvoice(db, input, invoice);
  return { invoice, workItem: null };
}
