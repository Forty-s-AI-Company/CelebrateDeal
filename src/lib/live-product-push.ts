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
  type LiveProductPushUnavailableReason,
  type LivePushedProduct,
} from "@/lib/live-product-push-contract";
import type { FeatureGateVendor } from "@/lib/vendor-feature-toggles";
import { ACTIVE_VENDOR_RELATION, type VendorSuspensionState } from "@/lib/vendor-suspension-state";

/**
 * Host-pushed product card (live room redesign).
 *
 * Persistence: five columns on `Live` (migration 20261216100000_live_product_push).
 * The id of the pushed `LiveProduct` is never trusted on its own: every read
 * binds it again to { vendorId, liveId, isVisible } and an active, sellable
 * product of the same vendor (the same product filter checkout applies:
 * fulfilment confirmed, price above 0, module open), and every push binds the
 * same predicate inside the final UPDATE. A product hidden or removed after the
 * push therefore reads as "nothing pushed". Saving the Live's products keeps
 * the push on the same product (src/lib/live-product-bindings.ts).
 *
 * One shared push cannot follow viewers on their own clock: evergreen Lives
 * and fixed-session Lives (指定場次, several starts of one Live) never push,
 * the same rule as the shared scripted interactions.
 *
 * Price: checkout charges `Product.priceCents` (minus a per-viewer discount
 * code or signed flash-sale quote). `LiveProduct.offerPriceCents` is not used
 * by checkout, so it is never shown as the card price.
 *
 * Writes lock the Live row first (SELECT ... FOR NO KEY UPDATE), so two hosts
 * writing at once are serialized and each audit `before` is the value it
 * replaced. A save that starts a new session (or leaves the Live unable to
 * push) clears the push in the same transaction.
 */

type Database = Pick<PrismaClient, "live" | "liveProduct" | "vendor" | "$transaction">;
type Tx = Prisma.TransactionClient;

export class LiveProductPushError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string, readonly state?: LiveProductPushHostState) {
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
  fulfillmentTypeConfirmed: true,
  inventory: true,
  commerceDomain: true,
  fulfillmentType: true,
} as const;

/** The product filter checkout applies before it charges (src/app/api/payments/checkout/route.ts). */
const SELLABLE_PRODUCT_WHERE = { isActive: true, fulfillmentTypeConfirmed: true, priceCents: { gt: 0 } } as const;

const PUSH_STATE_SELECT = {
  id: true,
  status: true,
  isEvergreen: true,
  sessionMode: true,
  pushedLiveProductId: true,
  productPushedAt: true,
  productCardSize: true,
  purchaseBroadcastEnabled: true,
  purchaseBroadcastShowOnMobile: true,
} as const;

type ProductRecord = {
  id: string; name: string; description: string | null; priceCents: number; compareAtCents: number | null;
  currency: string; imageUrl: string | null; isActive: boolean; fulfillmentTypeConfirmed: boolean; inventory: number;
  commerceDomain: string; fulfillmentType: string;
};
type PushStateRecord = {
  id: string; status: string; isEvergreen: boolean; sessionMode: string; pushedLiveProductId: string | null; productPushedAt: Date | null;
  productCardSize: string; purchaseBroadcastEnabled: boolean; purchaseBroadcastShowOnMobile: boolean;
};
type PushVendor = FeatureGateVendor & VendorSuspensionState;

export function normalizeLiveProductCardSize(value: unknown): LiveProductCardSize {
  const parsed = LiveProductCardSizeSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_LIVE_PRODUCT_CARD_SIZE;
}

type PushScopeLive = Pick<PushStateRecord, "isEvergreen" | "status" | "sessionMode">;

/** Why this Live cannot push: an ended room has nobody to push to; evergreen and fixed-session viewers follow their own clock. */
export function liveProductPushUnavailableReason(live: PushScopeLive): LiveProductPushUnavailableReason | null {
  if (live.status === "ended") return "ended";
  if (live.isEvergreen) return "evergreen";
  if (live.sessionMode === "fixed_sessions") return "fixed_sessions";
  return null;
}

export function canPushLiveProduct(live: PushScopeLive) {
  return liveProductPushUnavailableReason(live) === null;
}

const UNAVAILABLE_MESSAGES: Record<LiveProductPushUnavailableReason, string> = {
  ended: "活動已結束，無法推送商品。",
  evergreen: "常青場次無法推送商品。",
  fixed_sessions: "指定場次無法推送商品。",
};

/**
 * Cuts by code point, so an emoji (surrogate pair) is never split in half,
 * while staying within `max` UTF-16 units (what the zod `.max()` counts).
 */
function optionalText(value: string | null | undefined, max: number) {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  let text = "";
  for (const character of Array.from(trimmed)) {
    if (text.length + character.length > max) break;
    text += character;
  }
  return text;
}

function isSellable(vendor: PushVendor | null | undefined, product: ProductRecord) {
  return product.isActive && product.fulfillmentTypeConfirmed && product.priceCents > 0 && isProductPurchasable(vendor, product);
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
      product: { vendorId: scope.vendorId, ...SELLABLE_PRODUCT_WHERE } },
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
    if (item && isSellable(live.vendor, item.product)) pushed = toLivePushedProduct(item, live.productPushedAt);
  }
  return {
    pushed,
    cardSize: normalizeLiveProductCardSize(live.productCardSize),
    purchaseBroadcast: { enabled: live.purchaseBroadcastEnabled, showOnMobile: live.purchaseBroadcastShowOnMobile },
  };
}

const HOST_PRODUCT_SELECT = { id: true, isVisible: true, offerLabel: true, product: { select: PRODUCT_SELECT } } as const;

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
    select: HOST_PRODUCT_SELECT,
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
    pushable: isSellable(vendor, row.product),
    soldOut: row.product.inventory <= 0,
  }));
  const pushUnavailableReason = liveProductPushUnavailableReason(live);
  const storedId = pushUnavailableReason === null && live.pushedLiveProductId && live.productPushedAt ? live.pushedLiveProductId : null;
  // Report what viewers actually see: a stored id whose product is hidden,
  // removed, inactive or unsellable reads as nothing pushed, and is reported
  // separately so the host can retract it.
  let pushedVisible = false;
  let pushedUnavailable: LiveProductPushHostState["pushedUnavailable"] = null;
  if (storedId) {
    const listed = products.find(product => product.liveProductId === storedId);
    const stored = listed ? null : await db.liveProduct.findFirst({
      where: { id: storedId, vendorId: vendor.id, liveId: live.id, product: { vendorId: vendor.id } },
      select: HOST_PRODUCT_SELECT,
    });
    pushedVisible = listed ? listed.pushable : Boolean(stored?.isVisible && isSellable(vendor, stored.product));
    if (!pushedVisible) pushedUnavailable = { liveProductId: storedId, name: listed?.name ?? stored?.product.name ?? null };
  }
  return {
    liveId: live.id,
    liveStatus: live.status,
    pushAvailable: pushUnavailableReason === null,
    pushUnavailableReason,
    pushedLiveProductId: pushedVisible ? storedId : null,
    pushedUnavailable,
    pushedAt: pushedVisible && live.productPushedAt ? live.productPushedAt.toISOString() : null,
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
    // Lock first: under READ COMMITTED every later statement then reads the
    // state left by the previous writer, so `before`, the "ended" check and
    // the retract comparison are never stale. FOR NO KEY UPDATE (as the Live
    // save takes in replaceLiveProductBindings) still queues push behind push
    // and push behind save, but not foreign-key inserts that reference this Live.
    const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Live" WHERE "id" = ${command.liveId} AND "vendorId" = ${vendorId} FOR NO KEY UPDATE`;
    if (locked.length !== 1) throw new LiveProductPushError(404, "找不到活動。");
    const live = await tx.live.findFirst({ where: { id: command.liveId, vendorId }, select: PUSH_STATE_SELECT });
    if (!live) throw new LiveProductPushError(404, "找不到活動。");
    const audit = (action: string, before: unknown, after: unknown) => writeAuditLogInTransaction(tx, {
      vendorId, actorId: actor.userId, actorLabel: actor.role, action, targetType: "Live", targetId: live.id,
      before: auditSnapshot(before), after: auditSnapshot(after),
    });

    if (command.action === "push") {
      const unavailable = liveProductPushUnavailableReason(live);
      if (unavailable) throw new LiveProductPushError(409, UNAVAILABLE_MESSAGES[unavailable]);
      const purchasable = await purchasableProductWhere(tx, vendorId);
      // The LiveProduct must belong to this vendor and this Live, be visible,
      // and its product must be sellable by checkout, all in the final UPDATE.
      const updated = await tx.live.updateMany({
        where: {
          id: live.id, vendorId, isEvergreen: false, sessionMode: { not: "fixed_sessions" }, status: { not: "ended" },
          products: { some: { id: command.liveProductId, vendorId, isVisible: true,
            product: { vendorId, ...SELLABLE_PRODUCT_WHERE, ...purchasable } } },
        },
        data: { pushedLiveProductId: command.liveProductId, productPushedAt: now },
      });
      if (updated.count !== 1) throw new LiveProductPushError(404, "這個商品不在本場可販售的商品中，無法推送。");
      const product = await tx.liveProduct.findFirst({ where: { id: command.liveProductId, vendorId, liveId: live.id }, select: { productId: true } });
      await audit("live_product_pushed",
        { pushedLiveProductId: live.pushedLiveProductId },
        { pushedLiveProductId: command.liveProductId, productId: product?.productId ?? null, pushedAt: now.toISOString() });
    } else if (command.action === "retract") {
      // Compare-and-set: only the push the host is looking at is retracted.
      // Nothing pushed any more is already the wanted result (no write, no audit).
      if (live.pushedLiveProductId !== null && live.pushedLiveProductId !== command.expectedLiveProductId) {
        const latest = await hostState(tx, vendor, live.id);
        throw new LiveProductPushError(409, "其他管理員剛更換了推送的商品，畫面已更新，請確認後再操作。", latest ?? undefined);
      }
      if (live.pushedLiveProductId !== null) {
        const updated = await tx.live.updateMany({
          where: { id: live.id, vendorId, pushedLiveProductId: command.expectedLiveProductId },
          data: { pushedLiveProductId: null, productPushedAt: null },
        });
        if (updated.count === 1) {
          await audit("live_product_push_retracted", { pushedLiveProductId: live.pushedLiveProductId }, { pushedLiveProductId: null });
        }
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

/**
 * Drops a stored push inside the caller's transaction, audited as a retract,
 * when a settings write makes the Live unable to push (e.g. evergreen switched
 * on): otherwise the old card would come back once the Live can push again.
 * The caller has already written, and so locked, the Live row; `actor` is a
 * value resolved before the transaction.
 */
export async function clearLiveProductPushInTransaction(
  tx: Pick<Tx, "live" | "auditLog">,
  input: { vendorId: string; liveId: string; actor: { actorId: string; actorLabel: string } | null; reason: string },
) {
  const live = await tx.live.findFirst({ where: { id: input.liveId, vendorId: input.vendorId }, select: { pushedLiveProductId: true } });
  if (!live?.pushedLiveProductId) return false;
  const cleared = await tx.live.updateMany({
    where: { id: input.liveId, vendorId: input.vendorId, pushedLiveProductId: live.pushedLiveProductId },
    data: { pushedLiveProductId: null, productPushedAt: null },
  });
  if (cleared.count !== 1) return false;
  await writeAuditLogInTransaction(tx, {
    vendorId: input.vendorId, actorId: input.actor?.actorId ?? null, actorLabel: input.actor?.actorLabel ?? null,
    action: "live_product_push_retracted", targetType: "Live", targetId: input.liveId,
    before: auditSnapshot({ pushedLiveProductId: live.pushedLiveProductId }),
    after: auditSnapshot({ pushedLiveProductId: null, reason: input.reason }),
  });
  return true;
}
