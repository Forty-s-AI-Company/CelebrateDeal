import { z } from "zod";

// Client-safe contracts for the host-pushed product card (live room redesign).
// The viewer DTO carries only what a public card shows; no order, payment,
// member or vendor-internal identifiers.

export const LIVE_PRODUCT_CARD_SIZES = ["small", "large"] as const;
export type LiveProductCardSize = (typeof LIVE_PRODUCT_CARD_SIZES)[number];
export const LiveProductCardSizeSchema = z.enum(LIVE_PRODUCT_CARD_SIZES);
export const DEFAULT_LIVE_PRODUCT_CARD_SIZE: LiveProductCardSize = "small";

export const LIVE_PRODUCT_PUSH_LIMITS = {
  name: 200,
  description: 500,
  imageUrl: 2048,
  offerLabel: 80,
} as const;

const Identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);

export const LivePurchaseBroadcastSettingsSchema = z.object({
  enabled: z.boolean(),
  showOnMobile: z.boolean(),
}).strict();
export type LivePurchaseBroadcastSettings = z.infer<typeof LivePurchaseBroadcastSettingsSchema>;
export const DEFAULT_LIVE_PURCHASE_BROADCAST_SETTINGS: LivePurchaseBroadcastSettings = { enabled: true, showOnMobile: true };

export const LivePushedProductSchema = z.object({
  liveProductId: Identifier,
  /** Product id: the same id the viewer page's `products[].id` and checkout use. */
  productId: Identifier,
  name: z.string().min(1).max(LIVE_PRODUCT_PUSH_LIMITS.name),
  imageUrl: z.string().min(1).max(LIVE_PRODUCT_PUSH_LIMITS.imageUrl).nullable(),
  description: z.string().min(1).max(LIVE_PRODUCT_PUSH_LIMITS.description).optional(),
  /** What checkout charges before any per-viewer discount code or flash sale: Product.priceCents. */
  priceCents: z.number().int().positive(),
  /** Original price; only present when it is higher than priceCents. */
  compareAtCents: z.number().int().positive().optional(),
  currency: z.string().regex(/^[A-Z]{3}$/u),
  offerLabel: z.string().min(1).max(LIVE_PRODUCT_PUSH_LIMITS.offerLabel).optional(),
  pushedAt: z.string().datetime(),
}).strict().refine(
  value => value.compareAtCents === undefined || value.compareAtCents > value.priceCents,
  { message: "compareAtCents must be higher than priceCents" },
);
export type LivePushedProduct = z.infer<typeof LivePushedProductSchema>;

/** GET /api/live-product-push response (viewer). */
export const LiveProductPushPayload = z.object({
  pushed: LivePushedProductSchema.nullable(),
  cardSize: LiveProductCardSizeSchema,
  purchaseBroadcast: LivePurchaseBroadcastSettingsSchema,
}).strict();
export type LiveProductPushState = z.infer<typeof LiveProductPushPayload>;

/** POST /api/live-product-push/host body (host). */
export const LiveProductPushCommandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("push"), liveId: Identifier, liveProductId: Identifier }).strict(),
  /** `expectedLiveProductId`: the push the host is looking at; a different current push answers 409 with the latest state. */
  z.object({ action: z.literal("retract"), liveId: Identifier, expectedLiveProductId: Identifier }).strict(),
  z.object({
    action: z.literal("settings"),
    liveId: Identifier,
    cardSize: LiveProductCardSizeSchema.optional(),
    purchaseBroadcastEnabled: z.boolean().optional(),
    purchaseBroadcastShowOnMobile: z.boolean().optional(),
  }).strict().refine(
    value => value.cardSize !== undefined || value.purchaseBroadcastEnabled !== undefined || value.purchaseBroadcastShowOnMobile !== undefined,
    { message: "At least one setting is required" },
  ),
]);
export type LiveProductPushCommand = z.infer<typeof LiveProductPushCommandSchema>;

export type LiveProductPushHostProduct = {
  liveProductId: string;
  productId: string;
  name: string;
  imageUrl: string | null;
  priceCents: number;
  compareAtCents: number | null;
  currency: string;
  offerLabel: string | null;
  /** False when checkout would refuse it (inactive, unconfirmed fulfilment, price 0, or its module is closed): it cannot be pushed. */
  pushable: boolean;
  /** Inventory is 0: it can still be pushed, but checkout answers "sold out". */
  soldOut: boolean;
};

export type LiveProductPushUnavailableReason = "ended" | "evergreen" | "fixed_sessions";

/** GET /api/live-product-push/host response and every POST result. */
export type LiveProductPushHostState = {
  liveId: string;
  liveStatus: string;
  /** Evergreen, fixed-session (指定場次) and ended Lives cannot push (viewers follow their own clock or the room is over). */
  pushAvailable: boolean;
  pushUnavailableReason: LiveProductPushUnavailableReason | null;
  pushedLiveProductId: string | null;
  /** A stored push viewers cannot see right now (product hidden, removed, deactivated or not sellable); it can still be retracted. */
  pushedUnavailable: { liveProductId: string; name: string | null } | null;
  pushedAt: string | null;
  cardSize: LiveProductCardSize;
  purchaseBroadcast: LivePurchaseBroadcastSettings;
  products: LiveProductPushHostProduct[];
};
