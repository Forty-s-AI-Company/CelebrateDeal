import type { Prisma, PrismaClient } from "@prisma/client";
import { auditSnapshot, writeAuditLogInTransaction } from "@/lib/audit";
import { isProductPurchasable, purchasableProductWhere } from "@/lib/feature-gates";
import {
  DEFAULT_LIVE_PRODUCT_CARD_SIZE,
  LIVE_PRODUCT_PUSH_LIMITS,
  LiveProductCardSizeSchema,
  LivePushedProductSchema,
  type LiveProductCardSize,
  type LiveProductPushCommand,
  type LiveProductPushHostState,
  type LiveProductPushState,
  type LivePushedProduct,
} from "@/lib/live-product-push-contract";
import type { FeatureGateVendor } from "@/lib/vendor-feature-toggles";
import { ACTIVE_VENDOR_RELATION, type VendorSuspensionState } from "@/lib/vendor-suspension-state";

/**
 * Host-pushed product card (live room redesign).
 *
 * Persistence: five columns on `Live` (migration 20261216100000_live_product_push).
 * The id of the pushed `LiveProduct` is never trusted on its own: every read
 * binds it again to { vendorId, liveId, isVisible } and an active,
 * purchasable product of the same vendor, and every push binds the same
 * predicate inside the final UPDATE. A product hidden or removed after the
 * push therefore reads as "nothing pushed".
 *
 * Price: checkout charges `Product.priceCents` (minus a per-viewer discount
 * code or signed flash-sale quote). `LiveProduct.offerPriceCents` is not used
 * by checkout, so it is never shown as the card price.
 */

type Database = Pick<PrismaClient, "live" | "liveProduct" | "vendor" | "$transaction">;
type Tx = Prisma.TransactionClient;

export class LiveProductPushError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) {
    super(message);
    this.name = "LiveProductPushError";
  }
}

/** The viewer's live no longer exists for them (deleted, or the vendor is suspended). */
export class LiveProductPushAccessDenied extends Error {}

const PRODUCT_SELECT = {
  id: true,
  name: true,
  description: true,
  priceCents: true,
  compareAtCents: true,
  currency: true,
  imageUrl: true,
  isActive: true,
  commerceDomain: true,
  fulfillmentType: true,
} as const;

const PUSH_STATE_SELECT = {
  id: true,
  status: true,
  isEvergreen: true,
  pushedLiveProductId: true,
  productPushedAt: true,
  productCardSize: true,
  purchaseBroadcastEnabled: true,
  purchaseBroadcastShowOnMobile: true,
} as const;

type ProductRecord = {
  id: string; name: string; description: string | null; priceCents: number; compareAtCents: number | null;
  currency: string; imageUrl: string | null; isActive: boolean; commerceDomain: string; fulfillmentType: string;
};
type PushStateRecord = {
  id: string; status: string; isEvergreen: boolean; pushedLiveProductId: string | null; productPushedAt: Date | null;
  productCardSize: string; purchaseBroadcastEnabled: boolean; purchaseBroadcastShowOnMobile: boolean;
};
type PushVendor = FeatureGateVendor & VendorSuspensionState;

export function normalizeLiveProductCardSize(value: unknown): LiveProductCardSize {
  const parsed = LiveProductCardSizeSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_LIVE_PRODUCT_CARD_SIZE;
}

/** Evergreen viewers follow their own clock and an ended room has nobody to push to. */
export function canPushLiveProduct(live: Pick<PushStateRecord, "isEvergreen" | "status">) {
  return !live.isEvergreen && live.status !== "ended";
}

function optionalText(value: string | null | undefined, max: number) {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/**
 * The public card. Returns null rather than throwing when a stored value would
 * not fit the contract, so one malformed product never breaks the viewer poll.
 */
export function toLivePushedProduct(
  liveProduct: { id: string; offerLabel: string | null; product: ProductRecord },
  pushedAt: Date,
): LivePushedProduct | null {
  const { product } = liveProduct;
  const name = optionalText(product.name, LIVE_PRODUCT_PUSH_LIMITS.name);
  if (!name) return null;
  const description = optionalText(product.description, LIVE_PRODUCT_PUSH_LIMITS.description);
  const offerLabel = optionalText(liveProduct.offerLabel, LIVE_PRODUCT_PUSH_LIMITS.offerLabel);
  const imageUrl = product.imageUrl && product.imageUrl.length <= LIVE_PRODUCT_PUSH_LIMITS.imageUrl ? product.imageUrl : null;
  const candidate = {
    liveProductId: liveProduct.id,
    productId: product.id,
    name,
    imageUrl,
    ...(description ? { description } : {}),
    priceCents: product.priceCents,
    ...(product.compareAtCents !== null && product.compareAtCents > product.priceCents ? { compareAtCents: product.compareAtCents } : {}),
    currency: product.currency,
    ...(offerLabel ? { offerLabel } : {}),
    pushedAt: pushedAt.toISOString(),
  };
  const parsed = LivePushedProductSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

async function readPushedLiveProduct(
  db: Pick<PrismaClient, "liveProduct">,
  scope: { vendorId: string; liveId: string },
  liveProductId: string,
) {
  return db.liveProduct.findFirst({
    where: { id: liveProductId, vendorId: scope.vendorId, liveId: scope.liveId, isVisible: true,
      product: { vendorId: scope.vendorId, isActive: true } },
    select: { id: true, offerLabel: true, product: { select: PRODUCT_SELECT } },
  });
}

/**
 * Viewer read. The caller has already verified this viewer's admission for
 * { vendorId, liveId }; both ids come from that verified scope.
 */
export async function readViewerLiveProductPush(
  db: Pick<PrismaClient, "live" | "liveProduct">,
  scope: { vendorId: string; liveId: string },
): Promise<LiveProductPushState> {
  const live = await db.live.findFirst({
    where: { id: scope.liveId, vendorId: scope.vendorId, ...ACTIVE_VENDOR_RELATION },
    select: { ...PUSH_STATE_SELECT, vendor: { select: { enabledFeatureModules: true, betaFeatureGrants: true, suspendedAt: true } } },
  });
  if (!live) throw new LiveProductPushAccessDenied();
  let pushed: LivePushedProduct | null = null;
  if (live.pushedLiveProductId && live.productPushedAt && canPushLiveProduct(live)) {
    const item = await readPushedLiveProduct(db, scope, live.pushedLiveProductId);
    if (item && isProductPurchasable(live.vendor, item.product)) pushed = toLivePushedProduct(item, live.productPushedAt);
  }
  return {
    pushed,
    cardSize: normalizeLiveProductCardSize(live.productCardSize),
    purchaseBroadcast: { enabled: live.purchaseBroadcastEnabled, showOnMobile: live.purchaseBroadcastShowOnMobile },
  };
}

async function hostState(
  db: Pick<PrismaClient, "live" | "liveProduct"> | Tx,
  vendor: PushVendor & { id: string },
  liveId: string,
): Promise<LiveProductPushHostState | null> {
  const live = await db.live.findFirst({ where: { id: liveId, vendorId: vendor.id }, select: PUSH_STATE_SELECT });
  if (!live) return null;
  const rows = await db.liveProduct.findMany({
    where: { vendorId: vendor.id, liveId: live.id, isVisible: true, product: { vendorId: vendor.id } },
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    take: 100,
    select: { id: true, offerLabel: true, product: { select: PRODUCT_SELECT } },
  });
  const products = rows.map(row => ({
    liveProductId: row.id,
    productId: row.product.id,
    name: row.product.name,
    imageUrl: row.product.imageUrl,
    priceCents: row.product.priceCents,
    compareAtCents: row.product.compareAtCents !== null && row.product.compareAtCents > row.product.priceCents ? row.product.compareAtCents : null,
    currency: row.product.currency,
    offerLabel: row.offerLabel?.trim() || null,
    pushable: row.product.isActive && isProductPurchasable(vendor, row.product),
  }));
  const pushAvailable = canPushLiveProduct(live);
  // Report what viewers actually see: a stale id (hidden, removed or inactive product) reads as nothing pushed.
  const pushedRow = pushAvailable && live.pushedLiveProductId && live.productPushedAt
    ? products.find(product => product.liveProductId === live.pushedLiveProductId && product.pushable) : undefined;
  return {
    liveId: live.id,
    liveStatus: live.status,
    pushAvailable,
    pushedLiveProductId: pushedRow ? pushedRow.liveProductId : null,
    pushedAt: pushedRow && live.productPushedAt ? live.productPushedAt.toISOString() : null,
    cardSize: normalizeLiveProductCardSize(live.productCardSize),
    purchaseBroadcast: { enabled: live.purchaseBroadcastEnabled, showOnMobile: live.purchaseBroadcastShowOnMobile },
    products,
  };
}

/** Host read; `vendor` comes from the authenticated merchant context. */
export async function loadLiveProductPushHostState(
  db: Pick<PrismaClient, "live" | "liveProduct">,
  vendor: PushVendor & { id: string },
  liveId: string,
): Promise<LiveProductPushHostState | null> {
  return hostState(db, vendor, liveId);
}

type Actor = { userId: string; role: string };

/**
 * Host write: push one product (replacing the previous one), retract it, or
 * change the card size and purchase ticker settings. Every write is bound to
 * the authenticated vendor in its final UPDATE and audited in the same
 * transaction; a write that changes nothing writes no audit row.
 */
export async function commandLiveProductPush(
  db: Database,
  input: { vendor: PushVendor & { id: string }; actor: Actor; command: LiveProductPushCommand; now?: Date },
): Promise<LiveProductPushHostState> {
  const { vendor, actor, command } = input;
  const now = input.now ?? new Date();
  const vendorId = vendor.id;
  return db.$transaction(async tx => {
    const live = await tx.live.findFirst({ where: { id: command.liveId, vendorId }, select: PUSH_STATE_SELECT });
    if (!live) throw new LiveProductPushError(404, "找不到活動。");
    const audit = (action: string, before: unknown, after: unknown) => writeAuditLogInTransaction(tx, {
      vendorId, actorId: actor.userId, actorLabel: actor.role, action, targetType: "Live", targetId: live.id,
      before: auditSnapshot(before), after: auditSnapshot(after),
    });

    if (command.action === "push") {
      if (!canPushLiveProduct(live)) throw new LiveProductPushError(409, live.isEvergreen ? "常青場次無法推送商品。" : "活動已結束，無法推送商品。");
      const purchasable = await purchasableProductWhere(tx, vendorId);
      // The LiveProduct must belong to this vendor and this Live, be visible,
      // and its product must be active and sellable, all in the final UPDATE.
      const updated = await tx.live.updateMany({
        where: {
          id: live.id, vendorId, isEvergreen: false, status: { not: "ended" },
          products: { some: { id: command.liveProductId, vendorId, isVisible: true,
            product: { vendorId, isActive: true, ...purchasable } } },
        },
        data: { pushedLiveProductId: command.liveProductId, productPushedAt: now },
      });
      if (updated.count !== 1) throw new LiveProductPushError(404, "這個商品不在本場可見商品中，無法推送。");
      const product = await tx.liveProduct.findFirst({ where: { id: command.liveProductId, vendorId, liveId: live.id }, select: { productId: true } });
      await audit("live_product_pushed",
        { pushedLiveProductId: live.pushedLiveProductId },
        { pushedLiveProductId: command.liveProductId, productId: product?.productId ?? null, pushedAt: now.toISOString() });
    } else if (command.action === "retract") {
      const updated = await tx.live.updateMany({
        where: { id: live.id, vendorId, pushedLiveProductId: { not: null } },
        data: { pushedLiveProductId: null, productPushedAt: null },
      });
      if (updated.count === 1) {
        await audit("live_product_push_retracted", { pushedLiveProductId: live.pushedLiveProductId }, { pushedLiveProductId: null });
      }
    } else {
      const before: Record<string, unknown> = {};
      const data: { productCardSize?: LiveProductCardSize; purchaseBroadcastEnabled?: boolean; purchaseBroadcastShowOnMobile?: boolean } = {};
      if (command.cardSize !== undefined && command.cardSize !== live.productCardSize) {
        before.productCardSize = live.productCardSize; data.productCardSize = command.cardSize;
      }
      if (command.purchaseBroadcastEnabled !== undefined && command.purchaseBroadcastEnabled !== live.purchaseBroadcastEnabled) {
        before.purchaseBroadcastEnabled = live.purchaseBroadcastEnabled; data.purchaseBroadcastEnabled = command.purchaseBroadcastEnabled;
      }
      if (command.purchaseBroadcastShowOnMobile !== undefined && command.purchaseBroadcastShowOnMobile !== live.purchaseBroadcastShowOnMobile) {
        before.purchaseBroadcastShowOnMobile = live.purchaseBroadcastShowOnMobile; data.purchaseBroadcastShowOnMobile = command.purchaseBroadcastShowOnMobile;
      }
      if (Object.keys(data).length > 0) {
        const updated = await tx.live.updateMany({ where: { id: live.id, vendorId }, data });
        if (updated.count !== 1) throw new LiveProductPushError(404, "找不到活動。");
        await audit("live_product_push_settings_updated", before, data);
      }
    }

    const state = await hostState(tx, vendor, live.id);
    if (!state) throw new LiveProductPushError(404, "找不到活動。");
    return state;
  });
}
