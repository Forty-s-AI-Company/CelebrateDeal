import { getDb } from "@/lib/db";
import { isProductPurchasable } from "@/lib/feature-gates";
import type { LivePartnerDestination } from "@/lib/live-partner-destination-client";
import { allowsLegacyAffiliateAttribution } from "@/lib/live-quota-policy";
import { publicLiveAvailabilityWhere } from "@/lib/sellable-live";
import { resolveReferral, resolveTeamFunnelAttribution } from "@/lib/team-funnel-attribution";
import {
  isApprovedTeamFunnelProductSlot,
  parseSafeTeamFunnelProductUrl,
  resolveTeamFunnelProductSlot,
} from "@/lib/team-funnel-product-slots";

/**
 * Where a live-room product button leads for a viewer a downline brought in
 * (A21-09). Null means "use the upline's own destination": nobody brought the
 * viewer in, the downline set nothing for this product, or the setting is no
 * longer usable.
 *
 * The browser only names the entry (public page slug or Live share code) and
 * the product it clicked. The entry is re-validated by the resolver commission
 * attribution uses (vendor, Live, team, public sharing or a valid share code,
 * active membership), and the downline's page is then read by that result, so
 * no request value can name a destination.
 */
export async function resolveLivePartnerDestination(input: {
  vendorId: string;
  liveId: string;
  productId: string;
  sourcePageSlug: string | null;
  liveShareCode: string | null;
  referralCode: string | null;
  now?: Date;
}): Promise<LivePartnerDestination | null> {
  if (!input.sourcePageSlug && !input.liveShareCode) return null;
  const db = getDb();
  const live = await db.live.findFirst({
    where: {
      id: input.liveId,
      vendorId: input.vendorId,
      ...publicLiveAvailabilityWhere(),
      products: { some: { vendorId: input.vendorId, productId: input.productId } },
    },
    select: {
      quotaPolicy: true,
      vendor: { select: { enabledFeatureModules: true, betaFeatureGrants: true, suspendedAt: true } },
    },
  });
  if (!live) return null;

  const attribution = await resolveTeamFunnelAttribution({
    vendorId: input.vendorId,
    liveId: input.liveId,
    sourcePageSlug: input.sourcePageSlug,
    liveShareCode: input.liveShareCode,
    referral: !input.liveShareCode && input.referralCode && allowsLegacyAffiliateAttribution(live.quotaPolicy)
      ? await resolveReferral({ vendorId: input.vendorId, queryCode: input.referralCode, cookie: null })
      : null,
    now: input.now,
  });
  if (!attribution) return null;

  const pages = await db.partnerFunnelPage.findMany({
    where: {
      vendorId: input.vendorId,
      teamId: attribution.teamId,
      liveId: input.liveId,
      // Always the attributed downline's own page. A page link names that page
      // itself; a share code names the sharer's page, so the downline's page
      // for this Live is looked up instead. A page link carrying another
      // member's referral code matches nothing: the sale is credited to that
      // member, so the page owner's link must not take it.
      promoterMembershipId: attribution.promoterMembershipId,
      ...(input.liveShareCode ? {} : { id: attribution.sourcePageId }),
    },
    select: {
      id: true,
      templateVersionId: true,
      templateVersion: {
        select: {
          productSlots: {
            where: { vendorId: input.vendorId, productId: input.productId },
            select: { id: true, slotKey: true, productId: true },
            orderBy: { displayOrder: "asc" },
          },
        },
      },
      productOverrides: {
        select: { productSlotId: true, productId: true, overrideUrl: true, product: { select: OVERRIDE_PRODUCT_SELECT } },
      },
    },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
  });
  // The page copied from the shared template version wins over the downline's other pages.
  const isSharedVersion = (page: (typeof pages)[number]) => page.templateVersionId === attribution.templateVersionId;
  const ordered = [...pages.filter(isSharedVersion), ...pages.filter((page) => !isSharedVersion(page))];

  for (const page of ordered) {
    // Slots come lowest displayOrder first: the first usable override wins.
    for (const slot of page.templateVersion.productSlots) {
      const override = page.productOverrides.find((candidate) => candidate.productSlotId === slot.id);
      if (!override || !isApprovedTeamFunnelProductSlot(slot.slotKey)) continue;
      const usesProductPage = !parseSafeTeamFunnelProductUrl(override.overrideUrl);
      const resolved = resolveTeamFunnelProductSlot({
        slotKey: slot.slotKey,
        partnerOverride: usesProductPage && override.product && !canOpenProduct(live.vendor, override.product)
          ? { ...override, product: null }
          : override,
        attribution: {
          pageId: page.id,
          vendorId: input.vendorId,
          teamId: attribution.teamId,
          leaderMembershipId: attribution.leaderMembershipId,
          promoterMembershipId: attribution.promoterMembershipId,
          contentOwnerMembershipId: attribution.contentOwnerMembershipId,
          seminarOwnerMembershipId: attribution.webinarOwnerMembershipId,
        },
      });
      if (resolved.source !== "partner_override" || !resolved.url) continue;
      if (resolved.checkoutMode === "external") return { kind: "external", url: resolved.url };
      if (resolved.productId) return { kind: "platform", productId: resolved.productId };
    }
  }
  return null;
}

const OVERRIDE_PRODUCT_SELECT = {
  id: true,
  vendorId: true,
  checkoutUrl: true,
  isActive: true,
  fulfillmentTypeConfirmed: true,
  inventory: true,
  priceCents: true,
  commerceDomain: true,
  fulfillmentType: true,
  deliveryConfig: { select: { status: true, fulfillmentType: true } },
} as const;

/** The gates /checkout applies on top of the slot resolver, so a viewer is never sent to a page that cannot sell. */
function canOpenProduct(
  vendor: Parameters<typeof isProductPurchasable>[0],
  product: Parameters<typeof isProductPurchasable>[1] & {
    checkoutUrl: string | null;
    fulfillmentType: string;
    deliveryConfig: { status: string; fulfillmentType: string } | null;
  },
) {
  if (!isProductPurchasable(vendor, product)) return false;
  return product.checkoutUrl !== null
    || product.fulfillmentType === "physical"
    || (product.deliveryConfig?.status === "active" && product.deliveryConfig.fulfillmentType === product.fulfillmentType);
}
