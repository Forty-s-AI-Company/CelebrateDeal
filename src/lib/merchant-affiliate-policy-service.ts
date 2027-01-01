import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { hasIgnoredLegacyUplines, parseMerchantAffiliateTerms, parseNewMerchantAffiliateTerms, calculateMerchantAffiliatePlan, type AffiliateCommissionLine } from "./affiliate-tier-policy";
import { buildCommissionDeduplicationKey } from "./affiliate-commission";
import { appendCommissionLedgerEntry } from "./affiliate-commission-accounting";
import { commissionSettlementMonthKey } from "./affiliate-commission-period";

const Id = z.string().trim().min(1).max(191);
export class MerchantAffiliatePolicyConflict extends Error {}
export class MerchantAffiliatePolicyDenied extends Error {}
type Actor = { vendorId: string; userId: string };

async function assertManager(tx: Prisma.TransactionClient, actor: Actor) {
  Id.parse(actor.vendorId); Id.parse(actor.userId);
  const member = await tx.vendorMember.findFirst({ where: { vendorId: actor.vendorId, userId: actor.userId, status: "active", role: { in: ["owner", "admin"] }, user: { status: "active" }, vendor: { enabledFeatureModules: { has: "affiliate_program" } } }, select: { id: true } });
  if (!member) throw new MerchantAffiliatePolicyDenied("無權管理這個商家的佣金政策。");
}
async function serializable<T>(db: PrismaClient, run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try { return await db.$transaction(run, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 }); }
    catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || !["P2034", "P2002"].includes(error.code) || attempt === 2) throw error;
    }
  }
  throw new MerchantAffiliatePolicyConflict("佣金政策交易未完成。");
}

/** Publishing never edits old terms or recalculates earlier checkouts. A
 * tenant-bound CAS pointer and immutable version are committed together. */
export async function publishMerchantAffiliatePolicy(db: PrismaClient, actor: Actor, input: { terms: unknown; expectedRevision: number }) {
  // New versions may not configure upline levels (D-35), whatever the caller sends.
  const terms = parseNewMerchantAffiliateTerms(input.terms), revision = z.number().int().nonnegative().parse(input.expectedRevision);
  return serializable(db, async tx => {
    await assertManager(tx, actor);
    let state = await tx.merchantAffiliatePolicyState.findUnique({ where: { vendorId: actor.vendorId } });
    if (!state) {
      if (revision !== 0) throw new MerchantAffiliatePolicyConflict("政策版本已變更。");
      state = await tx.merchantAffiliatePolicyState.create({ data: { vendorId: actor.vendorId, revision: 0 } });
    }
    if (state.revision !== revision) throw new MerchantAffiliatePolicyConflict("政策版本已變更。");
    if (terms.productOverrides.length) {
      const count = await tx.product.count({ where: { vendorId: actor.vendorId, commerceDomain: "merchant", currency: terms.currency, id: { in: terms.productOverrides.map(item => item.productId) } } });
      if (count !== terms.productOverrides.length) throw new MerchantAffiliatePolicyDenied("商品覆蓋率只能使用同一商家的商務商品。");
    }
    const versions = await tx.merchantAffiliatePolicy.aggregate({ where: { vendorId: actor.vendorId }, _max: { version: true } });
    const policy = await tx.merchantAffiliatePolicy.create({ data: { vendorId: actor.vendorId, version: (versions._max.version ?? 0) + 1, terms: terms as Prisma.InputJsonValue } });
    if (terms.productOverrides.length) await tx.merchantAffiliateProductRate.createMany({ data: terms.productOverrides.map(item => ({ vendorId: actor.vendorId, policyId: policy.id, productId: item.productId, rateBps: item.rateBps })) });
    const changed = await tx.merchantAffiliatePolicyState.updateMany({ where: { vendorId: actor.vendorId, revision }, data: { activePolicyId: policy.id, revision: { increment: 1 } } });
    if (changed.count !== 1) throw new MerchantAffiliatePolicyConflict("政策版本已變更。");
    return { policyId: policy.id, version: policy.version, revision: revision + 1 };
  });
}
export async function pauseMerchantAffiliatePolicy(db: PrismaClient, actor: Actor, expectedRevision: number) {
  const revision = z.number().int().nonnegative().parse(expectedRevision);
  return serializable(db, async tx => {
    await assertManager(tx, actor);
    const changed = await tx.merchantAffiliatePolicyState.updateMany({ where: { vendorId: actor.vendorId, revision }, data: { activePolicyId: null, revision: { increment: 1 } } });
    if (changed.count !== 1) throw new MerchantAffiliatePolicyConflict("政策版本已變更。");
    return { revision: revision + 1 };
  });
}
export async function getMerchantAffiliatePolicy(db: PrismaClient, actor: Actor) {
  return db.$transaction(async tx => {
    await assertManager(tx, actor);
    const state = await tx.merchantAffiliatePolicyState.findUnique({ where: { vendorId: actor.vendorId }, include: { activePolicy: true } });
    // `ignoredLegacyUplines` lets the page say that a policy published before
    // D-35 still lists upline levels which no longer pay anyone.
    return { revision: state?.revision ?? 0, policy: state?.activePolicy ? { id: state.activePolicy.id, version: state.activePolicy.version, terms: parseMerchantAffiliateTerms(state.activePolicy.terms), ignoredLegacyUplines: hasIgnoredLegacyUplines(state.activePolicy.terms) } : null };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

/** Called only inside the existing canonical checkout transaction. The
 * verified affiliate ID comes from the signed click, never request form data. */
export async function freezeMerchantAffiliateCheckout(tx: Prisma.TransactionClient, input: {
  vendorId: string; transactionId: string; orderId: string; affiliateId: string; referralCode: string; now?: Date;
}) {
  for (const value of [input.vendorId, input.transactionId, input.orderId, input.affiliateId]) Id.parse(value);
  const state = await tx.merchantAffiliatePolicyState.findUnique({ where: { vendorId: input.vendorId }, include: { activePolicy: true } });
  const order = await tx.commerceOrder.findFirst({ where: { vendorId: input.vendorId, id: input.orderId, primaryPaymentTransactionId: input.transactionId }, select: { id: true, currency: true, totalAmountCents: true, subtotalAmountCents: true, items: { orderBy: { lineIndex: "asc" }, select: { productId: true, lineIndex: true, quantity: true, lineTotalCents: true, commerceDomain: true } } } });
  // Course F/G and platform subscriptions have separate budgets and contracts.
  if (!order || order.items.some(item => item.commerceDomain !== "merchant")) return null;
  const affiliate = await tx.affiliate.findFirst({ where: { vendorId: input.vendorId, id: input.affiliateId, code: input.referralCode, isActive: true }, select: { id: true, commissionRateBps: true } });
  if (!affiliate) throw new MerchantAffiliatePolicyConflict("推薦身分已變更，請重新結帳。");
  const terms = parseMerchantAffiliateTerms(state?.activePolicy?.terms ?? fixedRateTerms(affiliate.commissionRateBps));
  if (order.currency !== terms.currency) throw new MerchantAffiliatePolicyDenied("付款幣別不符合佣金政策。");
  // Upline commission is disabled (D-35): freeze only the promoter, even when
  // the stored policy still lists legacy upline levels.
  const recipients = await frozenPromoterRecipient(tx, { vendorId: input.vendorId, affiliateId: affiliate.id });
  const lines: AffiliateCommissionLine[] = order.items.map(item => ({ productId: Id.parse(item.productId), quantity: item.quantity, amountCents: item.lineTotalCents - (item.lineIndex === 0 ? (order.subtotalAmountCents - order.totalAmountCents) : 0) }));
  // Validate all frozen values, including a zero-cent prospective plan, without
  // consuming quantity: the paid transaction is the sole counter writer.
  calculateMerchantAffiliatePlan({ terms, recipients: recipients.map(({ affiliateId, level }) => ({ affiliateId, level })), lines, qualifiedQuantityBefore: 0, netReferenceAmountCents: order.totalAmountCents });
  return tx.merchantAffiliateCheckoutSnapshot.create({ data: { vendorId: input.vendorId, paymentTransactionId: input.transactionId, orderId: order.id, policyId: state?.activePolicy?.id ?? null, fixedRateBps: state?.activePolicy ? null : affiliate.commissionRateBps, promoterAffiliateId: affiliate.id, currency: order.currency, grossAmountCents: order.totalAmountCents, lines: lines as unknown as Prisma.InputJsonValue, recipientTerms: recipients as Prisma.InputJsonValue, recipients: { create: recipients } } });
}

/** The surrounding payment webhook owns the serializable transaction and first
 * asks `excludeAffiliateCommission` whether this payment earns any (A22-04).
 * The rate and terms stay the ones frozen at checkout. */
export async function accrueMerchantAffiliatePlan(tx: Prisma.TransactionClient, input: {
  vendorId: string; transactionId: string; providerName: string; occurredAt: Date;
}) {
  const checkout = await tx.merchantAffiliateCheckoutSnapshot.findUnique({ where: { vendorId_paymentTransactionId: { vendorId: input.vendorId, paymentTransactionId: input.transactionId } }, include: { policy: true, recipients: { orderBy: { level: "asc" } }, calculation: true } });
  if (!checkout) return null; // Explicit legacy flat-rate compatibility path.
  const payment = await tx.paymentTransaction.findFirst({ where: { vendorId: input.vendorId, id: input.transactionId }, select: { status: true, grossAmountCents: true, netAmountCents: true, currency: true, orderNumber: true, metadata: true } });
  if (!payment || payment.grossAmountCents !== checkout.grossAmountCents || payment.currency !== checkout.currency) throw new MerchantAffiliatePolicyConflict("付款不符合原始佣金快照。");
  if (checkout.calculation) {
    return { calculation: checkout.calculation, commissions: await tx.affiliateCommission.findMany({ where: { vendorId: input.vendorId, merchantCalculationId: checkout.calculation.id }, orderBy: { merchantLevel: "asc" } }) };
  }
  if (payment.status !== "paid") throw new MerchantAffiliatePolicyConflict("首次佣金計算必須是已付款交易。");
  const key = { vendorId: input.vendorId, affiliateId: checkout.promoterAffiliateId };
  const counter = await tx.merchantAffiliateSalesCounter.upsert({ where: { vendorId_affiliateId: key }, create: { ...key, quantity: BigInt("0") }, update: {} });
  const lines = z.array(z.object({ productId: Id, quantity: z.number().int().positive(), amountCents: z.number().int().nonnegative() }).strict()).parse(checkout.lines);
  const result = calculateMerchantAffiliatePlan({ terms: checkout.policy?.terms ?? fixedRateTerms(checkout.fixedRateBps!), recipients: checkout.recipients.map(({ affiliateId, level }) => ({ affiliateId, level })), lines, qualifiedQuantityBefore: counter.quantity, netReferenceAmountCents: payment.netAmountCents });
  const plan = { ...result, recipients: result.recipients.map(recipient => ({ ...recipient, checkoutRecipientId: checkout.recipients.find(item => item.affiliateId === recipient.affiliateId && item.level === recipient.level)!.id })) };
  const changed = await tx.merchantAffiliateSalesCounter.updateMany({ where: { ...key, quantity: counter.quantity }, data: { quantity: BigInt(plan.qualifiedQuantityAfter) } });
  if (changed.count !== 1) throw new MerchantAffiliatePolicyConflict("成交件數已由其他付款變更。");
  const calculation = await tx.merchantAffiliateCalculation.create({ data: { vendorId: input.vendorId, checkoutId: checkout.id, qualifiedQuantityBefore: BigInt(plan.qualifiedQuantityBefore), qualifiedQuantityAfter: BigInt(plan.qualifiedQuantityAfter), plan: plan as Prisma.InputJsonValue } });
  // The order's referral code is the one the checkout verified against the
  // signed click and froze on the server-created transaction. Every level of
  // the same order reports that code; the browser and provider never supply it.
  const referralCode = frozenCheckoutReferralCode(payment.metadata);
  const commissions = [];
  // A20-04: a payment of an already locked month is settled in the next open one.
  const monthKey = await commissionSettlementMonthKey(tx, input.vendorId, input.occurredAt);
  for (const recipient of plan.recipients) {
    if (!recipient.amountCents) continue; // Zero plans are still immutable and consume quantity exactly once.
    const saved = await tx.affiliateCommission.create({ data: { vendorId: input.vendorId, affiliateId: recipient.affiliateId, sourceType: "webhook", sourceId: input.transactionId, deduplicationKey: buildCommissionDeduplicationKey({ affiliateId: recipient.affiliateId, sourceType: "webhook", sourceId: input.transactionId }), referralCode, orderNumber: payment.orderNumber, monthKey, orderAmountCents: plan.grossAmountCents, commissionBaseAmountCents: plan.grossAmountCents, netReferenceAmountCents: payment.netAmountCents, commissionRateBps: recipient.effectiveRateBps, commissionAmountCents: recipient.amountCents, merchantCheckoutId: checkout.id, merchantCalculationId: calculation.id, merchantRecipientId: recipient.checkoutRecipientId, merchantLevel: recipient.level, status: "pending", attributedAt: input.occurredAt } });
    await appendCommissionLedgerEntry(tx, { vendorId: input.vendorId, affiliateCommissionId: saved.id, entryType: "accrual", providerName: input.providerName, eventIdentity: `paid:${input.transactionId}`, amountCents: saved.commissionAmountCents, occurredAt: input.occurredAt });
    commissions.push(saved);
  }
  return { calculation, commissions };
}

function frozenCheckoutReferralCode(metadata: Prisma.JsonValue | null) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const value = (metadata as Prisma.JsonObject).referralCode;
  const code = typeof value === "string" ? value.trim() : "";
  return code && code.length <= 191 ? code : null;
}

// Prospective fixed-rate checkouts also preserve the verified affiliate identity.
function fixedRateTerms(rateBps: number) {
  return { schemaVersion: 1, currency: "TWD", maxTotalBps: 10000, tiers: [{ minQuantity: 1, maxQuantity: null, rateBps }], uplines: [], productOverrides: [] };
}

/** The only frozen recipient is the promoter (level 0). Team upline commission is
 * disabled (D-35), so the upline chain is not read and cannot block a checkout.
 * The promoter's active team membership is still recorded for audit. */
async function frozenPromoterRecipient(tx: Prisma.TransactionClient, input: { vendorId: string; affiliateId: string }) {
  // The promoter's affiliate was already verified active with its signed click.
  const membership = await tx.teamMembership.findFirst({ where: { vendorId: input.vendorId, affiliateId: input.affiliateId, status: "ACTIVE", leftAt: null }, select: { id: true, teamId: true } });
  return [{ id: randomUUID(), affiliateId: input.affiliateId, level: 0, teamId: membership?.teamId ?? null, teamMembershipId: membership?.id ?? null }];
}
