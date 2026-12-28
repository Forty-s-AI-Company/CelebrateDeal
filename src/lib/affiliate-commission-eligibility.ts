import type { Prisma } from "@prisma/client";
import { coursePolicySnapshotFromMetadata } from "@/lib/course-policy-snapshot";
import { automationCustomerKeyHash } from "@/lib/customer-key-hash";

/**
 * Owner rules 2026-12-29 (A22-04): a paid order with a promoter earns that
 * promoter nothing when it is a course order (instructor + team promoter is
 * already the whole price), when the promoter was switched off before the
 * payment, or when the promoter is the buyer. One gate for every accrual path
 * (terms frozen at checkout and older orders without them); the reconciliation
 * check reads the same answer.
 */
export const AFFILIATE_COMMISSION_EXCLUSIONS = ["course_order", "promoter_inactive", "self_purchase"] as const;
export type AffiliateCommissionExclusion = (typeof AFFILIATE_COMMISSION_EXCLUSIONS)[number];

/** Server-written payment metadata: what the first paid notice decided. */
const EXCLUSION_KEY = "affiliateCommissionExclusion";

export function storedAffiliateCommissionExclusion(metadata: unknown): AffiliateCommissionExclusion | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const value = (metadata as Record<string, unknown>)[EXCLUSION_KEY];
  return AFFILIATE_COMMISSION_EXCLUSIONS.find((reason) => reason === value) ?? null;
}

/** Any course in the order, as the main product or the order bump. */
export async function isCourseOrder(
  db: { commerceOrderItem: Pick<Prisma.TransactionClient["commerceOrderItem"], "findFirst"> },
  input: { vendorId: string; transactionId: string; metadata: unknown },
) {
  if (coursePolicySnapshotFromMetadata(input.metadata)) return true;
  return await db.commerceOrderItem.findFirst({
    where: { vendorId: input.vendorId, commerceDomain: "course", order: { vendorId: input.vendorId, primaryPaymentTransactionId: input.transactionId } },
    select: { id: true },
  }) !== null;
}

type BuyerDb = Pick<Prisma.TransactionClient, "commerceOrder" | "affiliate" | "teamMembership">;

const ACCOUNT_EMAIL = { select: { user: { select: { email: true } } } } as const;
const AFFILIATE_EMAILS = { contactEmail: true, portalAccess: { select: { member: ACCOUNT_EMAIL } } } as const;

function affiliateEmails(affiliate: { contactEmail: string | null; portalAccess: { member: { user: { email: string } } } | null } | null) {
  return [affiliate?.contactEmail, affiliate?.portalAccess?.member.user.email];
}

/**
 * The order's buyer is the promoter: the buyer e-mail frozen on the order
 * (compared as the merchant-bound customer key, so nothing is decrypted)
 * equals the promoter's contact e-mail or an account e-mail of the promoter's
 * portal access or team membership. Exact after trim + lowercase, never fuzzy.
 */
export async function isPromoterTheBuyer(
  db: BuyerDb,
  input: { vendorId: string; transactionId: string; affiliateId?: string; membershipIds?: readonly (string | null)[] },
) {
  const { vendorId } = input;
  const order = await db.commerceOrder.findFirst({
    where: { vendorId, primaryPaymentTransactionId: input.transactionId },
    select: { automationCustomerKeyHash: true },
  });
  const buyerKey = order?.automationCustomerKeyHash;
  if (!buyerKey) return false;

  const membershipIds = (input.membershipIds ?? []).filter((id): id is string => id !== null);
  const [affiliate, memberships] = await Promise.all([
    input.affiliateId ? db.affiliate.findFirst({ where: { vendorId, id: input.affiliateId }, select: AFFILIATE_EMAILS }) : null,
    db.teamMembership.findMany({
      where: { vendorId, OR: [{ id: { in: membershipIds } }, ...(input.affiliateId ? [{ affiliateId: input.affiliateId }] : [])] },
      select: { vendorMember: ACCOUNT_EMAIL, affiliate: { select: AFFILIATE_EMAILS } },
    }),
  ]);
  return [
    ...affiliateEmails(affiliate),
    ...memberships.flatMap((membership) => [membership.vendorMember.user.email, ...affiliateEmails(membership.affiliate)]),
  ].some((email) => customerKey(vendorId, email) === buyerKey);
}

/** Contact e-mails are free text; one that is not an address matches nobody. */
function customerKey(vendorId: string, email: string | null | undefined) {
  if (!email) return null;
  try {
    return automationCustomerKeyHash(vendorId, email);
  } catch {
    return null;
  }
}

type ExclusionDb = BuyerDb & Pick<Prisma.TransactionClient, "affiliateCommission" | "commerceOrderItem" | "merchantAffiliateCheckoutSnapshot" | "paymentTransaction">;

/**
 * Called once per paid notice, inside the payment transaction and before any
 * accrual. The first notice decides: a booked commission or calculation stays,
 * and an exclusion is stored on the payment, so switching the promoter on
 * again or editing an e-mail never books it on a repeated notice.
 */
export async function excludeAffiliateCommission(
  tx: ExclusionDb,
  input: { vendorId: string; transactionId: string; referralCode: string | null; metadata: unknown },
): Promise<AffiliateCommissionExclusion | null> {
  const { vendorId, transactionId } = input;
  const checkout = await tx.merchantAffiliateCheckoutSnapshot.findUnique({
    where: { vendorId_paymentTransactionId: { vendorId, paymentTransactionId: transactionId } },
    select: { promoterAffiliateId: true, calculation: { select: { id: true } }, recipients: { select: { teamMembershipId: true } } },
  });
  if (checkout?.calculation || (!checkout && !input.referralCode)) return null;
  if (await tx.affiliateCommission.findFirst({ where: { vendorId, sourceType: "webhook", sourceId: transactionId }, select: { id: true } })) return null;
  const stored = storedAffiliateCommissionExclusion(input.metadata);
  if (stored) return stored;
  // The order's items never change, so this needs no record.
  if (await isCourseOrder(tx, input)) return "course_order";

  // The commission is paid to the promoter account (Affiliate), so its own
  // switch counts; leaving a team alone does not stop it. A course share is
  // paid to the team membership and follows that one (payment-webhooks.ts).
  const affiliate = await tx.affiliate.findFirst({
    where: { vendorId, ...(checkout ? { id: checkout.promoterAffiliateId } : { code: input.referralCode!.toUpperCase() }) },
    select: { id: true, isActive: true },
  });
  if (!affiliate) return null;
  const membershipIds = checkout?.recipients.map((recipient) => recipient.teamMembershipId) ?? [];
  const reason: AffiliateCommissionExclusion | null = !affiliate.isActive
    ? "promoter_inactive"
    : await isPromoterTheBuyer(tx, { vendorId, transactionId, affiliateId: affiliate.id, membershipIds }) ? "self_purchase" : null;
  if (!reason) return null;

  const metadata = input.metadata && typeof input.metadata === "object" && !Array.isArray(input.metadata) ? input.metadata as Prisma.JsonObject : {};
  const marked = await tx.paymentTransaction.updateMany({
    where: { id: transactionId, vendorId },
    data: { metadata: { ...metadata, [EXCLUSION_KEY]: reason } as Prisma.InputJsonObject },
  });
  if (marked.count !== 1) throw new Error("付款交易在記錄佣金結果時已變更。");
  return reason;
}
