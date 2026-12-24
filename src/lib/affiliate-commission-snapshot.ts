import { z } from "zod";
import { AffiliateCommissionRateBps } from "@/lib/affiliate-commission";

/**
 * PAY-10: the promoter and rate frozen when a buyer checkout that contains a
 * course is created. Orders made only of merchant goods freeze their terms in
 * `MerchantAffiliateCheckoutSnapshot`, whose database guard refuses any other
 * commerce domain, so this one lives in the server-written payment metadata
 * next to `referralCode` and `coursePolicySnapshot`. Neither the browser nor
 * the payment provider can write that metadata.
 */
const AffiliateCommissionSnapshotSchema = z.object({
  affiliateId: z.string().min(1).max(191),
  commissionRateBps: AffiliateCommissionRateBps,
}).strict();

export type AffiliateCommissionSnapshot = z.infer<typeof AffiliateCommissionSnapshotSchema>;

/**
 * `promoter` must be the vendor-bound affiliate behind the verified click.
 * Returns null without one, and for goods-only orders (they keep the merchant
 * plan snapshot as their single source).
 */
export function affiliateCommissionSnapshotForCheckout(
  promoter: AffiliateCommissionSnapshot | null | undefined,
  products: ReadonlyArray<{ commerceDomain: string } | null | undefined>,
): AffiliateCommissionSnapshot | null {
  if (!promoter || products.every((product) => !product || product.commerceDomain === "merchant")) return null;
  return AffiliateCommissionSnapshotSchema.parse(promoter);
}

const SNAPSHOT_KEY = "affiliateCommissionSnapshot";

/**
 * Null for checkouts created before the snapshot existed (or an unreadable
 * value): the caller then reads the rate at payment time, as it always did, so
 * a paid callback never fails and never turns into a 0 commission here.
 */
export function affiliateCommissionSnapshotFromMetadata(metadata: unknown): AffiliateCommissionSnapshot | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const parsed = AffiliateCommissionSnapshotSchema.safeParse((metadata as Record<string, unknown>)[SNAPSHOT_KEY]);
  return parsed.success ? parsed.data : null;
}

/** True only when the key is stored but cannot be read; an older checkout without the key is normal. */
export function hasUnreadableAffiliateCommissionSnapshot(metadata: unknown) {
  return Boolean(metadata) && typeof metadata === "object" && !Array.isArray(metadata)
    && Object.hasOwn(metadata as object, SNAPSHOT_KEY)
    && affiliateCommissionSnapshotFromMetadata(metadata) === null;
}
