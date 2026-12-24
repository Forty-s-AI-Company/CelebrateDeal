import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { commissionAmountCents, AffiliateCommissionRateBps } from "@/lib/affiliate-commission";
import { FAILED_PLATFORM_SUBSCRIPTION_STATUS, referralOwnerBuyerVendorRoleSelect } from "@/lib/platform-referral";
import { resolvePlatformReferralRateBps } from "@/lib/platform-referral-program";
import { isPlatformReferralStoppedForPayment, type PlatformReferralVendorStopDb } from "@/lib/platform-referral-vendor-stop";

export type PlatformReferralCommissionEntryType =
  | "accrual"
  | "refund"
  | "reversal"
  | "dispute_opened"
  | "dispute_released"
  | "dispute_lost";

/** `first_payment`: the referred vendor's first plan payment; `renewal`: one paid monthly invoice. */
export type PlatformReferralCommissionKind = "first_payment" | "renewal";

export type PlatformReferralCommissionDb = Pick<
  Prisma.TransactionClient,
  "platformReferralAttribution" | "platformReferralCommission" | "platformReferralCommissionLedgerEntry"
>;

/** A refund or dispute also reads the referrer's payout of that month (see readPayoutHoldingCommission). */
export type PlatformReferralReversalDb = PlatformReferralCommissionDb & Pick<Prisma.TransactionClient, "platformReferralPayout">;

/** Accrual also reads the vendor stop (review A8) and the payment's checkout time. */
export type PlatformReferralAccrualDb = PlatformReferralCommissionDb & PlatformReferralVendorStopDb;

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

function monthKey(date: Date) {
  return date.toISOString().slice(0, 7);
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
      owner: { select: { status: true } },
    },
  });
  if (!attribution || attribution.subscription.vendorId !== input.vendorId) return null;
  // Kept only for the vendor's next plan selection; a failed checkout was never bought.
  if (attribution.subscription.status === FAILED_PLATFORM_SUBSCRIPTION_STATUS) return null;

  const commissionRateBpsSnapshot = AffiliateCommissionRateBps.parse(resolvePlatformReferralRateBps({
    kind: "first_payment",
    attributionRateBpsSnapshot: attribution.commissionRateBpsSnapshot,
  }));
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
  if (expected.commissionAmountCents === 0) return null;

  const existing = await db.platformReferralCommission.findUnique({
    where: { paymentTransactionId: input.paymentTransactionId },
  });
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

  // Product rule: a vendor is referred once, on its first plan payment. A
  // later payment on the same subscription, or another subscription of the
  // same vendor, is never a second first payment; monthly fees earn renewal
  // commissions instead (accruePlatformReferralRenewalCommission). The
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

async function serviceMonthTaken(db: PlatformReferralCommissionDb, vendorId: string, serviceMonthKey: string) {
  const taken = await db.platformReferralCommission.findUnique({
    where: { vendorId_serviceMonthKey: { vendorId, serviceMonthKey } },
    select: { id: true },
  });
  return taken !== null;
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

/** Invoice states that mean the invoice was paid and nothing was refunded yet. */
const RENEWAL_INVOICE_STATUS = "paid";

/**
 * Renewal commission (owner decision 2026-12, step 2): every paid monthly
 * invoice of a referred vendor earns its referrer the referral rate on the
 * invoice's monthly fee, with no limit on the number of months. Called by the
 * payment webhook in the same Serializable transaction (and the same
 * idempotency rules) as the first-payment commission, after the invoice was
 * marked paid. The invoice comes only from the server-created transaction
 * (`billingPurpose = invoice_payment`) and is read here again bound to the
 * transaction's vendor; nothing comes from the provider payload.
 *
 * Earns nothing (returns null, the payment is unaffected) when:
 * - the vendor has no first-payment commission, or it is void (fully
 *   refunded or chargeback lost) or its ledger balance is 0 or less (partial
 *   refunds that add up to the whole amount, a voided payout): the vendor is
 *   no longer a referred vendor;
 * - the invoice's monthly fee is 0, the invoice is not `paid`, or this
 *   payment does not match the invoice total;
 * - the invoice's month is not after the first payment's month (the first
 *   payment already paid for its own month; review M-1 double charge), or the
 *   vendor already has a commission for that month, or the invoice already
 *   has one (another payment of the same invoice);
 * - the referral code was deactivated (new renewals stop, earlier ones stay);
 * - the referrer's account is not active (held, disabled or deleted);
 * - the referrer holds a finance role (owner, admin, accountant) in the
 *   vendor, in any membership status: the same self-referral rule as plan
 *   selection (isSelfPlatformReferral);
 * - a platform administrator stopped this vendor's referral commissions, or
 *   this payment's checkout started before the stop was lifted (review A8).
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

  const firstPayment = await db.platformReferralCommission.findFirst({
    where: { vendorId: input.vendorId, kind: "first_payment" },
  });
  if (!firstPayment || firstPayment.status === "void") return null;
  // A first payment reversed to nothing also ends the referral even while its
  // status is still pending: several partial refunds adding up to the whole
  // amount, or an administrator voiding the payout that held it (review
  // MINOR-2).
  if (await ledgerBalance(db, firstPayment.id) <= 0) return null;
  // YYYY-MM compares in calendar order.
  if (invoice.monthKey <= firstPayment.serviceMonthKey) return null;

  const attribution = await db.platformReferralAttribution.findUnique({
    where: { subscriptionId: firstPayment.subscriptionId },
    select: {
      ownerUserId: true,
      referralCode: { select: { isActive: true } },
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

  const invoiceCommission = await db.platformReferralCommission.findUnique({
    where: { invoiceId: invoice.id },
    select: { id: true },
  });
  if (invoiceCommission) return null;
  if (await serviceMonthTaken(db, input.vendorId, invoice.monthKey)) return null;

  const commissionRateBpsSnapshot = AffiliateCommissionRateBps.parse(resolvePlatformReferralRateBps({
    kind: "renewal",
    firstPaymentRateBpsSnapshot: firstPayment.commissionRateBpsSnapshot,
  }));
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
        Math.round((commission.commissionAmountCents * input.refundAmountCents) / commission.paidAmountCents),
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

  return db.platformReferralCommission.update({
    where: { id: commission.id },
    data: { status: input.isFullRefund ? "void" : commission.status },
  });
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

  await appendPlatformReferralDisputeLedgerEntry(db, {
    commissionId: commission.id,
    entryType: input.entryType,
    providerName: input.providerName,
    eventIdentity: input.eventIdentity,
    disputeCaseId: input.disputeCaseId,
    occurredAt: input.occurredAt,
  });
  return db.platformReferralCommission.update({
    where: { id: commission.id },
    data: { status: input.entryType === "dispute_lost" ? "void" : commission.status },
  });
}
