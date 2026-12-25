import { getDb } from "@/lib/db";
import { isProductPurchasable } from "@/lib/feature-gates";
import type { LivePartnerDestination } from "@/lib/live-partner-destination-client";
import { resolveLivePartnerCredit } from "@/lib/live-partner-entry";
import { publicLiveAvailabilityWhere } from "@/lib/sellable-live";
import { isOpenlyShared } from "@/lib/team-funnel-attribution";
import { resolveTeamFunnelLiveShareOfPromoter } from "@/lib/team-funnel-live-sharing";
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
 * the product it clicked. Which downline counts is decided from the server's
 * own records in the order a checkout credits the sale
 * (resolveLivePartnerCredit), re-validated now, and the downline's page is
 * then read by that result, so no request value can name a destination.
 */
export async function resolveLivePartnerDestination(input: {
  vendorId: string;
  liveId: string;
  productId: string;
  /** The viewer's Cookie header: signed registration, attribution and watch-link cookies. */
  cookieHeader: string | null;
  sourcePageSlug: string | null;
  liveShareCode: string | null;
  referralCode: string | null;
  now?: Date;
}): Promise<LivePartnerDestination | null> {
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

  const attribution = await resolveLivePartnerCredit({ ...input, quotaPolicy: live.quotaPolicy });
  if (!attribution) return null;

  const pages = await db.partnerFunnelPage.findMany({
    where: {
      vendorId: input.vendorId,
      teamId: attribution.teamId,
      liveId: input.liveId,
      // Always the pages of the downline the sale is credited to, never the
      // page owner's when another member's share or referral code came with it.
      promoterMembershipId: attribution.promoterMembershipId,
    },
    select: {
      id: true,
      sharing: { select: { accessMode: true, isEnabled: true, expiresAt: true } },
      promoter: { select: { vendorMember: { select: { user: { select: { name: true } } } } } },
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
  // The downline's page the viewer came through is final. Otherwise the page
  // copied from the shared template version wins over the downline's other pages.
  const entered = pages.filter((page) => page.id === attribution.sourcePageId);
  const isSharedVersion = (page: (typeof pages)[number]) => page.templateVersionId === attribution.templateVersionId;
  const usable = entered.length ? entered : await pagesOfCreditedMember(pages, attribution.promoterMembershipId, input);
  const ordered = [...usable.filter(isSharedVersion), ...usable.filter((page) => !isSharedVersion(page))];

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
      if (resolved.checkoutMode === "external") return { kind: "external", url: resolved.url, partnerName: page.promoter.vendorMember.user.name };
      if (resolved.productId) return { kind: "platform", productId: resolved.productId };
    }
  }
  return null;
}

/**
 * Another member's share or referral code came with the page. Without a valid
 * share link for this Live, that member serves viewers through openly shared
 * pages only: anybody can combine a public page and a code, which must not
 * reopen (or name) what the upline stopped or the member closed.
 */
async function pagesOfCreditedMember<Page extends { sharing: Parameters<typeof isOpenlyShared>[0] }>(
  pages: Page[],
  promoterMembershipId: string,
  { vendorId, liveId, now }: { vendorId: string; liveId: string; now?: Date },
) {
  if (!pages.length || await resolveTeamFunnelLiveShareOfPromoter({ vendorId, liveId, promoterMembershipId, now })) return pages;
  return pages.filter((page) => isOpenlyShared(page.sharing, now));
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
