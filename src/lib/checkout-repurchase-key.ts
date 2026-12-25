import "server-only";

import { createHash } from "node:crypto";

/**
 * The checkout identity of the purchase that replaces an unpaid order
 * (A21-06 M7). Derived from the replaced order, so every tab that buys again
 * uses the same one and `(vendorId, checkoutIdempotencyKey)` admits a single
 * new order. Only someone who already holds the old identity (a random UUID)
 * can compute it, so it opens nothing they could not open before.
 */
export function repurchaseIdempotencyKey({ vendorId, productId, idempotencyKey }: { vendorId: string; productId: string; idempotencyKey: string }) {
  const hex = createHash("sha256").update(JSON.stringify(["checkout-repurchase-v1", vendorId, productId, idempotencyKey])).digest("hex");
  // RFC 9562 version 8 (custom) with the standard variant bits.
  const variant = ((Number.parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
