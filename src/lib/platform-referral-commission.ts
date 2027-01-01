import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { commissionAmountCents, AffiliateCommissionRateBps } from "@/lib/affiliate-commission";
import { platformPaymentWorkItemMarker } from "@/lib/platform-payment-work-items";
import { FAILED_PLATFORM_SUBSCRIPTION_STATUS, referralOwnerBuyerVendorRoleSelect } from "@/lib/platform-referral";
import { resolvePlatformReferralRateBps } from "@/lib/platform-referral-program";
import { selfServeCommissionRateBpsAt, type PlatformReferralTierDb } from "@/lib/platform-referral-tier";
import { isPlatformReferralStoppedForPayment, type PlatformReferralVendorStopDb } from "@/lib/platform-referral-vendor-stop";
import { utcMonthKey as monthKey } from "@/lib/settlement-month-scope";

export type PlatformReferralCommissionEntryType =
  | "accrual"
  | "refund"
  | "reversal"
  | "dispute_opened"
  | "dispute_released"
  | "dispute_lost";

/**
 * `first_payment`: the referred vendor's first plan payment; `renewal`: one
 * paid monthly invoice; `plan_change`: a later plan checkout, such as an
 * upgrade, that pays for its month instead of an invoice (A21-10).
 */
export type PlatformReferralCommissionKind = "first_payment" | "renewal" | "plan_change";

export type PlatformReferralCommissionDb = Pick<
  Prisma.TransactionClient,
  "platformReferralAttribution" | "platformReferralCommission" | "platformReferralCommissionLedgerEntry"
>;

/** Accrual also reads the vendor stop (review A8), the payment's checkout time and the referrer's level of the month (A21-10). */
export type PlatformReferralAccrualDb = PlatformReferralCommissionDb & PlatformReferralVendorStopDb & PlatformReferralTierDb;

/**
 * A refund or dispute also reads the referrer's payout of that month (see
 * readPayoutHoldingCommission), and may give the month to another plan payment
 * of the vendor (accrueRemainingPlanPayment).
 */
export type PlatformReferralReversalDb = PlatformReferralAccrualDb & Pick<Prisma.TransactionClient, "platformReferralPayout" | "vendorSubscription">;

export type PlatformReferralRenewalDb = PlatformReferralAccrualDb & Pick<Prisma.TransactionClient, "invoice">;

type CommissionIdentity = {
  ownerUserId: string;
  vendorId: string;
  subscriptionId: string;
  paymentTransactionId: string;
  kind: PlatformReferralCommissionKind;
  invoiceId: string | null;
  codeSnapshot: string;
  commissionRateBpsSnapshot: number;
  grossAmountCents: number;
  paidAmountCents: number;
  commissionAmountCents: number;
  currency: string;
  monthKey: string;
  serviceMonthKey: string;
};

const ACTIVE_USER_STATUS = "active";

function requiredText(value: string, field: string) {
  const normalized = value.normalize("NFKC").trim();
  if (!normalized) throw new Error(`${field} 不可為空白。`);
  return normalized;
}

function ledgerDeduplicationKey(input: {
  commissionId: string;
  entryType: PlatformReferralCommissionEntryType;
  providerName: string;
  eventIdentity: string;
  disputeCaseId: string | null;
}) {
  const canonical = [
    "platform-referral-ledger:v1",
    requiredText(input.commissionId, "commissionId"),
    input.entryType,
    requiredText(input.providerName, "providerName").toLocaleLowerCase("en-US"),
    requiredText(input.eventIdentity, "eventIdentity"),
    ...(input.disputeCaseId ? [requiredText(input.disputeCaseId, "disputeCaseId")] : []),
  ].join("|");
  return `platform-referral-ledger:v1|sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

async function ledgerBalance(db: PlatformReferralCommissionDb, commissionId: string) {
  const aggregate = await db.platformReferralCommissionLedgerEntry.aggregate({
    where: { platformReferralCommissionId: commissionId },
    _sum: { amountCents: true },
  });
  return aggregate._sum.amountCents ?? 0;
}

export async function appendPlatformReferralCommissionLedgerEntry(
  db: PlatformReferralCommissionDb,
  input: {
    commissionId: string;
    entryType: PlatformReferralCommissionEntryType;
    amountCents: number;
    providerName: string;
    eventIdentity: string;
    disputeCaseId?: string | null;
    occurredAt: Date;
  },
) {
  const isDisputeEntry = input.entryType.startsWith("dispute_");
  const disputeCaseId = input.disputeCaseId == null ? null : requiredText(input.disputeCaseId, "disputeCaseId");
  if (isDisputeEntry && !disputeCaseId) throw new Error("平台推薦 dispute entry 必須有穩定 case identity。 ");
  if (!Number.isSafeInteger(input.amountCents)) throw new Error("平台推薦 ledger 金額必須是安全整數。 ");
  if (input.entryType === "accrual" && input.amountCents <= 0) throw new Error("平台推薦 accrual 必須為正數。 ");
  if (["refund", "reversal", "dispute_lost"].includes(input.entryType) && input.amountCents >= 0) {
    throw new Error("平台推薦 reversal／dispute lost 必須為負數。 ");
  }
  if (["dispute_opened", "dispute_released"].includes(input.entryType) && input.amountCents !== 0) {
    throw new Error("平台推薦 dispute opened／released 不可改變 payable balance。 ");
  }

  const providerName = requiredText(input.providerName, "providerName");
  const eventIdentity = requiredText(input.eventIdentity, "eventIdentity");
  const deduplicationKey = ledgerDeduplicationKey({
    commissionId: input.commissionId,
    entryType: input.entryType,
    providerName,
    eventIdentity,
    disputeCaseId,
  });
  const existing = await db.platformReferralCommissionLedgerEntry.findUnique({
    where: {
      platformReferralCommissionId_deduplicationKey: {
        platformReferralCommissionId: input.commissionId,
        deduplicationKey,
      },
    },
  });
  if (existing) {
    if (
      existing.entryType !== input.entryType
      || existing.amountCents !== input.amountCents
      || existing.providerName !== providerName
      || existing.eventIdentity !== eventIdentity
      || (existing.disputeCaseId ?? null) !== disputeCaseId
    ) throw new Error("相同平台推薦 ledger identity 不可改寫。 ");
    return existing;
  }

  const currentBalance = await ledgerBalance(db, input.commissionId);
  if (currentBalance + input.amountCents < 0) throw new Error("平台推薦 ledger 淨額不可低於零。 ");
  return db.platformReferralCommissionLedgerEntry.create({
    data: {
      platformReferralCommissionId: input.commissionId,
      entryType: input.entryType,
      amountCents: input.amountCents,
      providerName,
      eventIdentity,
      disputeCaseId,
      deduplicationKey,
      occurredAt: input.occurredAt,
    },
  });
}

export async function appendPlatformReferralDisputeLedgerEntry(
  db: PlatformReferralCommissionDb,
  input: {
    commissionId: string;
    entryType: "dispute_opened" | "dispute_released" | "dispute_lost";
    providerName: string;
    eventIdentity: string;
    disputeCaseId: string;
    occurredAt: Date;
  },
) {
  const disputeCaseId = requiredText(input.disputeCaseId, "disputeCaseId");
  const entries = await db.platformReferralCommissionLedgerEntry.findMany({
    where: { platformReferralCommissionId: input.commissionId, disputeCaseId },
    orderBy: { createdAt: "asc" },
  });
  const opened = entries.find((entry) => entry.entryType === "dispute_opened");
  const terminal = entries.find((entry) => entry.entryType === "dispute_released" || entry.entryType === "dispute_lost");
  if (input.entryType === "dispute_opened" && opened) return opened;
  if (input.entryType !== "dispute_opened" && !opened) {
    throw new Error("平台推薦 dispute outcome 必須先有 opened entry。 ");
  }
  if (terminal) {
    if (terminal.entryType === input.entryType) return terminal;
    throw new Error("同一平台推薦 dispute case 不可同時有 released 與 lost。 ");
  }

  const currentBalance = await ledgerBalance(db, input.commissionId);
  const amountCents = input.entryType === "dispute_lost" ? -currentBalance : 0;
  if (input.entryType === "dispute_lost" && amountCents === 0) {
    throw new Error("平台推薦 dispute lost 沒有可沖銷的分潤餘額。 ");
  }
  return appendPlatformReferralCommissionLedgerEntry(db, {
    ...input,
    disputeCaseId,
    amountCents,
  });
}

function assertCommissionIdentity(existing: { [Field in keyof CommissionIdentity]: unknown }, expected: CommissionIdentity) {
  for (const [field, value] of Object.entries(expected)) {
    if (existing[field as keyof CommissionIdentity] !== value) {
      throw new Error(`平台推薦佣金不可變 identity 不一致：${field}`);
    }
  }
}

/**
 * The commission rate of one payment (A21-10): a self-serve referrer's rate
 * for the month the payment was made in, or an administrator code's own rate.
 */
async function commissionRateBps(
  db: PlatformReferralTierDb,
  input: { selfServeOwnerUserId: string | null; codeRateBpsSnapshot: number; occurredAt: Date },
) {
  return AffiliateCommissionRateBps.parse(resolvePlatformReferralRateBps(input.selfServeOwnerUserId
    ? { kind: "self_serve", monthlyCommissionRateBps: await selfServeCommissionRateBpsAt(db, { ownerUserId: input.selfServeOwnerUserId, occurredAt: input.occurredAt }) }
    : { kind: "admin_code", codeRateBpsSnapshot: input.codeRateBpsSnapshot }));
}

/**
 * First plan payment. The commission is computed from what the vendor really
 * paid, which is the discounted price when the checkout had a referral
 * discount. A payment that already has a commission returns it unchanged: the
 * rate it was recorded with stays, whatever the referrer's level is now.
 */
export async function accruePlatformReferralCommission(
  db: PlatformReferralAccrualDb,
  input: {
    vendorId: string;
    subscriptionId: string;
    paymentTransactionId: string;
    providerName: string;
    eventIdentity: string;
    grossAmountCents: number;
    currency: string;
    occurredAt: Date;
    hasRefundedOrder: boolean;
  },
) {
  if (input.hasRefundedOrder || input.grossAmountCents <= 0) return null;

  const attribution = await db.platformReferralAttribution.findUnique({
    where: { subscriptionId: input.subscriptionId },
    select: {
      ownerUserId: true,
      codeSnapshot: true,
      commissionRateBpsSnapshot: true,
      subscription: { select: { vendorId: true, status: true } },
      referralCode: { select: { selfServeOwnerUserId: true } },
      owner: { select: { status: true } },
    },
  });
  if (!attribution || attribution.subscription.vendorId !== input.vendorId) return null;
  // Kept only for the vendor's next plan selection; a failed checkout was never bought.
  if (attribution.subscription.status === FAILED_PLATFORM_SUBSCRIPTION_STATUS) return null;

  const existing = await db.platformReferralCommission.findUnique({
    where: { paymentTransactionId: input.paymentTransactionId },
  });
  // A later plan payment that earned as a plan change is not a first payment.
  if (existing && existing.kind !== "first_payment") return null;

  const commissionRateBpsSnapshot = existing?.commissionRateBpsSnapshot ?? await commissionRateBps(db, {
    selfServeOwnerUserId: attribution.referralCode.selfServeOwnerUserId,
    codeRateBpsSnapshot: attribution.commissionRateBpsSnapshot,
    occurredAt: input.occurredAt,
  });
  const earnedMonthKey = monthKey(input.occurredAt);
  const expected: CommissionIdentity = {
    ownerUserId: attribution.ownerUserId,
    vendorId: input.vendorId,
    subscriptionId: input.subscriptionId,
    paymentTransactionId: input.paymentTransactionId,
    kind: "first_payment",
    invoiceId: null,
    codeSnapshot: requiredText(attribution.codeSnapshot, "codeSnapshot"),
    commissionRateBpsSnapshot,
    grossAmountCents: input.grossAmountCents,
    // A first payment's whole amount is the commission base.
    paidAmountCents: input.grossAmountCents,
    commissionAmountCents: commissionAmountCents(input.grossAmountCents, commissionRateBpsSnapshot),
    currency: requiredText(input.currency, "currency").toUpperCase(),
    monthKey: earnedMonthKey,
    // The first payment pays for the month it was made in.
    serviceMonthKey: earnedMonthKey,
  };
  if (existing) {
    assertCommissionIdentity(existing, expected);
    return existing;
  }

  // A referrer whose account was held or disabled earns no new commission
  // (m-5); the payment itself is unaffected. A commission recorded before
  // (returned above on a webhook replay) stays as it is and is reviewed
  // before any payout.
  if (attribution.owner.status !== ACTIVE_USER_STATUS) return null;
  // A platform administrator stopped this vendor's referral commissions
  // (review A8): read in this same Serializable transaction, see
  // src/lib/platform-referral-vendor-stop.ts for the race with the stop.
  if (await isPlatformReferralStoppedForPayment(db, input)) return null;

  if (expected.commissionAmountCents === 0) return null;

  // Product rule: a vendor is referred once, on its first plan payment. A
  // later payment on the same subscription, or another subscription of the
  // same vendor, is never a second first payment; monthly fees and later plan
  // purchases earn renewal and plan change commissions instead
  // (accruePlatformReferralRenewalCommission, accruePlatformReferralPlanChangeCommission). The
  // partial unique indexes on first payments (per subscription and per
  // vendor) and the per-vendor-and-month unique index are the race-safe
  // backstop; these reads keep the normal webhook path explicit.
  const priorFirstPayment = await db.platformReferralCommission.findFirst({
    where: { kind: "first_payment", OR: [{ subscriptionId: input.subscriptionId }, { vendorId: input.vendorId }] },
    select: { id: true },
  });
  if (priorFirstPayment) return null;
  if (await serviceMonthTaken(db, input.vendorId, expected.serviceMonthKey)) return null;

  return createCommissionWithAccrual(db, expected, input);
}

/**
 * Whether the vendor's month is taken: it has a commission in force, or
 * finance voided the payout that held the month's commissions, a decision that
 * no later payment or repeated callback undoes. A commission taken back
 * completely by a refund or chargeback does not hold it (A21-10 review
 * MINOR-1): the vendor may pay for the month again. The partial unique index
 * covers every commission that is not void, so one that partial refunds
 * reduced to nothing becomes void here; its balance is 0 either
 * way. Refunds write the same row or its ledger, so under Serializable a
 * payment and a refund at the same moment cannot both miss each other.
 */
async function serviceMonthTaken(db: PlatformReferralCommissionDb, vendorId: string, serviceMonthKey: string) {
  // Only voidPlatformReferralPayout writes a "reversal" for these commissions.
  const voidedByFinance = await db.platformReferralCommission.findFirst({
    where: { vendorId, serviceMonthKey, ledgerEntries: { some: { entryType: "reversal" } } },
    select: { id: true },
  });
  if (voidedByFinance) return true;
  const holder = await db.platformReferralCommission.findFirst({
    where: { vendorId, serviceMonthKey, status: { not: "void" } },
    select: { id: true },
  });
  if (!holder) return false;
  if (await ledgerBalance(db, holder.id) > 0) return true;
  await db.platformReferralCommission.update({ where: { id: holder.id }, data: { status: "void" } });
  return false;
}

async function createCommissionWithAccrual(
  db: PlatformReferralCommissionDb,
  data: CommissionIdentity,
  event: { providerName: string; eventIdentity: string; occurredAt: Date },
) {
  const commission = await db.platformReferralCommission.create({ data: { ...data, status: "pending" } });
  await appendPlatformReferralCommissionLedgerEntry(db, {
    commissionId: commission.id,
    entryType: "accrual",
    amountCents: commission.commissionAmountCents,
    providerName: event.providerName,
    eventIdentity: `paid:${event.eventIdentity}`,
    occurredAt: event.occurredAt,
  });
  return commission;
}

/**
 * Whether a plan payment of the referred vendor still counts: its first
 * payment, or a later plan purchase that kept its commission when the first
 * payment was refunded (recheck MINOR-A). One reversed to nothing does not,
 * also while its status is still pending: partial refunds that take the whole
 * commission, or an administrator voiding the payout that held it (review
 * MINOR-2).
 */
async function planPaymentInForce(db: PlatformReferralCommissionDb, firstPayment: { id: string; vendorId: string; status: string }) {
  if (firstPayment.status !== "void" && await ledgerBalance(db, firstPayment.id) > 0) return true;
  const laterPurchases = await db.platformReferralCommission.findMany({
    where: { vendorId: firstPayment.vendorId, kind: "plan_change", status: { not: "void" } },
    select: { id: true },
  });
  for (const purchase of laterPurchases) if (await ledgerBalance(db, purchase.id) > 0) return true;
  return false;
}

/**
 * Whether a referred vendor's later payment (a monthly invoice or another plan
 * purchase) for `serviceMonthKey` earns its referrer a commission, and which
 * referral it belongs to. Null, with the payment unaffected, when:
 * - the vendor has no first-payment commission, or none of its plan payments
 *   (the first one or a later plan purchase) has a commission in force any
 *   more, because each was refunded, charged back or voided to nothing: the
 *   vendor is no longer a referred vendor;
 * - the month is before the first payment's month, or the vendor already has a
 *   commission in force for that month (the first payment holds its own month;
 *   review M-1 double charge);
 * - the referral code was deactivated (new commissions stop, earlier ones stay);
 * - the referrer's account is not active (held, disabled or deleted);
 * - the referrer holds a finance role (owner, admin, accountant) in the
 *   vendor, in any membership status: the same self-referral rule as plan
 *   selection (isSelfPlatformReferral);
 * - a platform administrator stopped this vendor's referral commissions, or
 *   this payment's checkout started before the stop was lifted (review A8).
 */
async function laterPaymentReferral(
  db: PlatformReferralAccrualDb,
  input: {
    vendorId: string;
    paymentTransactionId: string;
    serviceMonthKey: string;
    occurredAt: Date;
    /** The payment itself carries the referral on, in place of one that was just taken back. */
    replacesReversed?: true;
  },
) {
  const firstPayment = await db.platformReferralCommission.findFirst({
    where: { vendorId: input.vendorId, kind: "first_payment" },
  });
  if (!firstPayment) return null;
  if (!input.replacesReversed && !await planPaymentInForce(db, firstPayment)) return null;
  // YYYY-MM compares in calendar order.
  if (input.serviceMonthKey < firstPayment.serviceMonthKey) return null;

  const attribution = await db.platformReferralAttribution.findUnique({
    where: { subscriptionId: firstPayment.subscriptionId },
    select: {
      ownerUserId: true,
      referralCode: { select: { isActive: true, selfServeOwnerUserId: true } },
      owner: { select: referralOwnerBuyerVendorRoleSelect(input.vendorId) },
    },
  });
  if (!attribution || attribution.ownerUserId !== firstPayment.ownerUserId) return null;
  if (!attribution.referralCode.isActive) return null;
  if (attribution.owner.status !== ACTIVE_USER_STATUS) return null;
  if (attribution.owner.memberships.length > 0) return null;
  // Stopped by a platform administrator, or this payment started before the
  // resume (review A8, src/lib/platform-referral-vendor-stop.ts).
  if (await isPlatformReferralStoppedForPayment(db, input)) return null;
  if (await serviceMonthTaken(db, input.vendorId, input.serviceMonthKey)) return null;

  return {
    firstPayment,
    selfServeOwnerUserId: attribution.referralCode.selfServeOwnerUserId,
    codeRateBpsSnapshot: firstPayment.commissionRateBpsSnapshot,
    occurredAt: input.occurredAt,
  };
}

/** The commission of a plan purchase after the first one: on the whole amount paid, for the month it paid for. */
async function planPurchaseCommission(
  db: PlatformReferralAccrualDb,
  referral: NonNullable<Awaited<ReturnType<typeof laterPaymentReferral>>>,
  payment: { vendorId: string; subscriptionId: string; paymentTransactionId: string; grossAmountCents: number; currency: string; occurredAt: Date; serviceMonthKey: string },
): Promise<CommissionIdentity> {
  const { firstPayment } = referral;
  const commissionRateBpsSnapshot = await commissionRateBps(db, referral);
  return {
    ownerUserId: firstPayment.ownerUserId,
    vendorId: payment.vendorId,
    subscriptionId: payment.subscriptionId,
    paymentTransactionId: payment.paymentTransactionId,
    kind: "plan_change",
    invoiceId: null,
    codeSnapshot: firstPayment.codeSnapshot,
    commissionRateBpsSnapshot,
    grossAmountCents: payment.grossAmountCents,
    paidAmountCents: payment.grossAmountCents,
    commissionAmountCents: commissionAmountCents(payment.grossAmountCents, commissionRateBpsSnapshot),
    currency: requiredText(payment.currency, "currency").toUpperCase(),
    monthKey: monthKey(payment.occurredAt),
    serviceMonthKey: payment.serviceMonthKey,
  };
}

/**
 * Plan change commission (A21-10): a referred vendor buys a plan again after
 * its first purchase, usually an upgrade. That checkout collects the new
 * plan's fee for the month, and the month's invoice then has no monthly fee
 * (src/lib/plan-fee-month.ts), so without this the referrer would earn nothing
 * for the month. Same rules and rate as a renewal, on the amount paid (always
 * the full price: the discount is for the first purchase only), once per
 * vendor and month together with the monthly invoice.
 *
 * The caller passes only a server-created plan checkout whose subscription the
 * payment activated; a payment for a selection that was already replaced is
 * refunded and earns nothing.
 */
export async function accruePlatformReferralPlanChangeCommission(
  db: PlatformReferralAccrualDb,
  input: {
    vendorId: string;
    subscriptionId: string;
    paymentTransactionId: string;
    providerName: string;
    eventIdentity: string;
    grossAmountCents: number;
    currency: string;
    occurredAt: Date;
    hasRefundedOrder: boolean;
    /** The month the payment paid for: the one the plan started in. Default: the month it was paid in. */
    serviceMonthKey?: string;
  },
) {
  if (input.hasRefundedOrder || input.grossAmountCents <= 0) return null;

  const existing = await db.platformReferralCommission.findUnique({
    where: { paymentTransactionId: input.paymentTransactionId },
  });
  if (existing) {
    if (existing.vendorId !== input.vendorId || existing.kind !== "plan_change" || existing.subscriptionId !== input.subscriptionId) {
      throw new Error("平台推薦換方案佣金不可變 identity 不一致。");
    }
    return existing;
  }

  const serviceMonthKey = input.serviceMonthKey ?? monthKey(input.occurredAt);
  const referral = await laterPaymentReferral(db, { ...input, serviceMonthKey });
  if (!referral) return null;

  const data = await planPurchaseCommission(db, referral, { ...input, serviceMonthKey });
  if (data.commissionAmountCents === 0) return null;

  return createCommissionWithAccrual(db, data, input);
}

/** Invoice states that mean the invoice was paid and nothing was refunded yet. */
const RENEWAL_INVOICE_STATUS = "paid";

/**
 * Renewal commission (owner decision 2026-12, step 2): every paid monthly
 * invoice of a referred vendor earns its referrer the referral rate on the
 * invoice's monthly fee, with no limit on the number of months. The rate is
 * the referrer's level of the month the invoice was paid in (A21-10). Called by the
 * payment webhook in the same Serializable transaction (and the same
 * idempotency rules) as the first-payment commission, after the invoice was
 * marked paid. The invoice comes only from the server-created transaction
 * (`billingPurpose = invoice_payment`) and is read here again bound to the
 * transaction's vendor; nothing comes from the provider payload.
 *
 * Earns nothing (returns null, the payment is unaffected) when:
 * - the invoice's monthly fee is 0, the invoice is not `paid`, or this
 *   payment does not match the invoice total;
 * - the invoice already has a commission (another payment of the same invoice);
 * - the referral no longer earns for that month (laterPaymentReferral).
 * A replay of the same payment returns the commission it created.
 */
export async function accruePlatformReferralRenewalCommission(
  db: PlatformReferralRenewalDb,
  input: {
    vendorId: string;
    invoiceId: string;
    paymentTransactionId: string;
    providerName: string;
    eventIdentity: string;
    /** The payment transaction's gross amount: what this payment collected. */
    paidAmountCents: number;
    currency: string;
    occurredAt: Date;
    hasRefundedOrder: boolean;
  },
) {
  if (input.hasRefundedOrder || input.paidAmountCents <= 0) return null;

  const existing = await db.platformReferralCommission.findUnique({
    where: { paymentTransactionId: input.paymentTransactionId },
  });
  if (existing) {
    if (existing.vendorId !== input.vendorId || existing.kind !== "renewal" || existing.invoiceId !== input.invoiceId) {
      throw new Error("平台推薦續費佣金不可變 identity 不一致。");
    }
    return existing;
  }

  const invoice = await db.invoice.findFirst({
    where: { id: input.invoiceId, vendorId: input.vendorId },
    select: { id: true, monthKey: true, monthlyFeeCents: true, totalCents: true, status: true },
  });
  if (!invoice || invoice.status !== RENEWAL_INVOICE_STATUS) return null;
  if (invoice.totalCents !== input.paidAmountCents) return null;
  // Only the monthly fee earns commission: never overage, service fees or tax.
  const baseAmountCents = invoice.monthlyFeeCents;
  if (!Number.isSafeInteger(baseAmountCents) || baseAmountCents <= 0 || baseAmountCents > input.paidAmountCents) return null;

  const referral = await laterPaymentReferral(db, { ...input, serviceMonthKey: invoice.monthKey });
  if (!referral) return null;

  const invoiceCommission = await db.platformReferralCommission.findUnique({
    where: { invoiceId: invoice.id },
    select: { id: true },
  });
  if (invoiceCommission) return null;

  const { firstPayment } = referral;
  const commissionRateBpsSnapshot = await commissionRateBps(db, referral);
  const data: CommissionIdentity = {
    ownerUserId: firstPayment.ownerUserId,
    vendorId: input.vendorId,
    subscriptionId: firstPayment.subscriptionId,
    paymentTransactionId: input.paymentTransactionId,
    kind: "renewal",
    invoiceId: invoice.id,
    codeSnapshot: firstPayment.codeSnapshot,
    commissionRateBpsSnapshot,
    grossAmountCents: baseAmountCents,
    paidAmountCents: input.paidAmountCents,
    commissionAmountCents: commissionAmountCents(baseAmountCents, commissionRateBpsSnapshot),
    currency: requiredText(input.currency, "currency").toUpperCase(),
    monthKey: monthKey(input.occurredAt),
    serviceMonthKey: invoice.monthKey,
  };
  if (data.commissionAmountCents === 0) return null;

  return createCommissionWithAccrual(db, data, input);
}

/**
 * A21-03: reads the referrer's payout that adds up this commission's month, in
 * the transaction that reverses the commission. Marking that payout paid reads
 * the same ledger and writes the same payout row, so under Serializable the
 * two can never both commit from the state before the other: one of them
 * aborts, and its retry sees the new ledger or the paid payout. Nothing is
 * written to the payout here; finance recalculates it
 * (src/lib/platform-referral-payout.ts).
 */
async function readPayoutHoldingCommission(
  db: PlatformReferralReversalDb,
  commission: { ownerUserId: string; monthKey: string },
) {
  await db.platformReferralPayout.findUnique({
    where: { ownerUserId_monthKey: { ownerUserId: commission.ownerUserId, monthKey: commission.monthKey } },
    select: { id: true, status: true },
  });
}

const PLAN_CHECKOUT_BILLING_PURPOSE = "platform_subscription_checkout";
/** Money of the payment is still with the platform. */
const REMAINING_PAYMENT_STATUSES = ["paid", "partially_refunded"];
/** The payment activated its plan, which the vendor uses or has replaced since. */
const ACTIVATED_SUBSCRIPTION_STATUSES = ["active", "ended"];

/**
 * Recheck MINOR-A: a commission was taken back completely (refund, chargeback)
 * while the vendor still has another plan payment of the same month, such as
 * an upgrade in the month of its first purchase. That payment earned nothing,
 * because the month already had its commission; it earns it now, on what was
 * paid and at the rate of its month, less what was already refunded of it. The
 * vendor stays a referred vendor through it: later months and the referrer's
 * level go on (planPaymentInForce, countPayingReferredVendors). With several,
 * the newest one earns: the plan the vendor has now.
 *
 * A payment belongs to the month its plan started in: the month it pays for,
 * which is the month it was paid in except for an older checkout of a cheaper
 * plan that started the next month (A22-03 review M-3).
 *
 * Called only by the event that took the commission from something to nothing,
 * in that event's own Serializable transaction. A repeated notification, the
 * start of a chargeback, or anything that arrives after finance voided the
 * month finds nothing left to take back and does not come here. The month then
 * has a commission in force, and a payment has at most one commission ever. laterPaymentReferral refuses a stopped vendor, a
 * self-referral and an inactive code or referrer. A payment that activated
 * nothing (platform finance work item) is not a purchase.
 */
async function accrueRemainingPlanPayment(db: PlatformReferralReversalDb, reversed: { vendorId: string; serviceMonthKey: string }) {
  const { vendorId, serviceMonthKey } = reversed;
  const [paidFrom, from, until] = [0, 1, 2].map(() => new Date(`${serviceMonthKey}-01T00:00:00.000Z`)) as [Date, Date, Date];
  until.setUTCMonth(until.getUTCMonth() + 1);
  // A plan starts at its payment, or on the first of the month after it.
  paidFrom.setUTCMonth(paidFrom.getUTCMonth() - 1);
  const payments = await db.paymentTransaction.findMany({
    where: {
      vendorId,
      paymentMode: "platform",
      status: { in: REMAINING_PAYMENT_STATUSES },
      occurredAt: { gte: paidFrom, lt: until },
      metadata: { path: ["billingPurpose"], equals: PLAN_CHECKOUT_BILLING_PURPOSE },
      platformReferralCommission: null,
    },
    orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
    select: { id: true, providerName: true, grossAmountCents: true, refundedAmountCents: true, currency: true, occurredAt: true, metadata: true },
  });
  for (const payment of payments) {
    const subscriptionId = (payment.metadata as { platformSubscriptionId?: unknown }).platformSubscriptionId;
    if (typeof subscriptionId !== "string" || platformPaymentWorkItemMarker(payment.metadata)) continue;
    const subscription = await db.vendorSubscription.findFirst({
      where: { id: subscriptionId, vendorId, status: { in: ACTIVATED_SUBSCRIPTION_STATUSES }, startedAt: { gte: from, lt: until } }, select: { id: true },
    });
    if (!subscription) continue;
    const referral = await laterPaymentReferral(db, {
      vendorId, paymentTransactionId: payment.id, serviceMonthKey, occurredAt: payment.occurredAt, replacesReversed: true,
    });
    if (!referral) continue;

    const data = await planPurchaseCommission(db, referral, { ...payment, vendorId, subscriptionId: subscription.id, paymentTransactionId: payment.id, serviceMonthKey });
    const refundedCents = refundedShareCents(data, payment.refundedAmountCents);
    if (data.commissionAmountCents - refundedCents <= 0) continue;
    const event = { providerName: payment.providerName, eventIdentity: `remaining:${payment.id}`, occurredAt: payment.occurredAt };
    const commission = await createCommissionWithAccrual(db, data, event);
    if (refundedCents > 0) {
      await appendPlatformReferralCommissionLedgerEntry(db, {
        ...event, commissionId: commission.id, entryType: "refund", amountCents: -refundedCents, eventIdentity: `refund:${event.eventIdentity}`,
      });
    }
    return;
  }
}

/** The part of a commission that a refund of `refundAmountCents` takes back: in proportion to what the payment collected. */
function refundedShareCents(commission: { commissionAmountCents: number; paidAmountCents: number }, refundAmountCents: number) {
  return Math.round((commission.commissionAmountCents * refundAmountCents) / commission.paidAmountCents);
}

export async function applyPlatformReferralRefund(
  db: PlatformReferralReversalDb,
  input: {
    paymentTransactionId: string;
    providerName: string;
    eventIdentity: string;
    refundAmountCents: number;
    isFullRefund: boolean;
    occurredAt: Date;
  },
) {
  if (input.refundAmountCents <= 0) return null;
  const commission = await db.platformReferralCommission.findUnique({
    where: { paymentTransactionId: input.paymentTransactionId },
  });
  if (!commission) return null;
  await readPayoutHoldingCommission(db, commission);

  const currentBalance = await ledgerBalance(db, commission.id);
  // A partial refund reverses the commission in proportion to what the
  // payment collected (`paidAmountCents`), not to the commission base: a
  // renewal's base is only the invoice's monthly fee, while the refund comes
  // out of the whole invoice total. Only this commission is touched; the
  // vendor's other months and its first payment are not.
  const refundAmount = input.isFullRefund
    ? currentBalance
    : Math.min(
        currentBalance,
        refundedShareCents(commission, input.refundAmountCents),
      );
  if (refundAmount > 0) {
    await appendPlatformReferralCommissionLedgerEntry(db, {
      commissionId: commission.id,
      entryType: "refund",
      amountCents: -refundAmount,
      providerName: input.providerName,
      eventIdentity: `refund:${input.eventIdentity}`,
      occurredAt: input.occurredAt,
    });
  }

  const updated = await db.platformReferralCommission.update({
    where: { id: commission.id },
    data: { status: input.isFullRefund ? "void" : commission.status },
  });
  if (refundAmount > 0 && refundAmount === currentBalance) await accrueRemainingPlanPayment(db, commission);
  return updated;
}

export async function applyPlatformReferralDispute(
  db: PlatformReferralReversalDb,
  input: {
    paymentTransactionId: string;
    entryType: "dispute_opened" | "dispute_released" | "dispute_lost";
    providerName: string;
    eventIdentity: string;
    disputeCaseId: string;
    occurredAt: Date;
  },
) {
  const commission = await db.platformReferralCommission.findUnique({
    where: { paymentTransactionId: input.paymentTransactionId },
  });
  if (!commission) return null;
  await readPayoutHoldingCommission(db, commission);

  const balanceBefore = await ledgerBalance(db, commission.id);
  await appendPlatformReferralDisputeLedgerEntry(db, {
    commissionId: commission.id,
    entryType: input.entryType,
    providerName: input.providerName,
    eventIdentity: input.eventIdentity,
    disputeCaseId: input.disputeCaseId,
    occurredAt: input.occurredAt,
  });
  const updated = await db.platformReferralCommission.update({
    where: { id: commission.id },
    data: { status: input.entryType === "dispute_lost" ? "void" : commission.status },
  });
  // Only a lost chargeback takes anything back, all that was left.
  if (balanceBefore > 0 && await ledgerBalance(db, commission.id) <= 0) await accrueRemainingPlanPayment(db, commission);
  return updated;
}
