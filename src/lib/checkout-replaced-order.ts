import "server-only";

import type { Prisma } from "@prisma/client";
import { loadBuyerRepayDecisions, loadPendingCheckoutHold } from "@/lib/buyer-repay-guard";
import { repurchaseIdempotencyKey } from "@/lib/checkout-repurchase-key";

/** The order this purchase replaces may not be bought again now, or is not one this caller can name. Never says which. */
export class ReplacedOrderChangedError extends Error {
  constructor() {
    super("The replaced order cannot be bought again");
    this.name = "ReplacedOrderChangedError";
  }
}

type ReplacedOrderDb = {
  commerceOrder: Pick<Prisma.TransactionClient["commerceOrder"], "findMany" | "findUnique">;
  webhookEvent: Pick<Prisma.TransactionClient["webhookEvent"], "findMany">;
};

/**
 * A21-06 review m-2: a repurchase form may stay open while the old order gets
 * paid. The page names that order by its own checkout identity (a random UUID,
 * never an order id), and the same rule that allowed the repurchase
 * (`buyerRepayDecision`) is asked again before an order is made.
 *
 * The new identity must be the one derived from this vendor, product and old
 * identity, and the order is read under the same vendor and product, so
 * another tenant's or product's order is answered like one that does not exist.
 * A page loaded before this field existed names none and is not checked.
 */
export async function assertReplacedOrderMayBeBoughtAgain(
  db: ReplacedOrderDb,
  { vendorId, productId, idempotencyKey, replacedIdempotencyKey }: { vendorId: string; productId: string; idempotencyKey: string; replacedIdempotencyKey?: string },
  now: Date,
) {
  if (replacedIdempotencyKey === undefined) return;
  if (repurchaseIdempotencyKey({ vendorId, productId, idempotencyKey: replacedIdempotencyKey }) !== idempotencyKey) throw new ReplacedOrderChangedError();
  const order = await db.commerceOrder.findUnique({
    where: { vendorId_checkoutIdempotencyKey: { vendorId, checkoutIdempotencyKey: replacedIdempotencyKey } },
    select: { id: true, vendorId: true, status: true, items: { where: { lineIndex: 0 }, take: 1, select: { productId: true } } },
  });
  if (!order || order.items[0]?.productId !== productId) throw new ReplacedOrderChangedError();
  // Null while the old payment form is still valid: that order is to be paid, not replaced.
  const repay = order.status === "pending_payment"
    ? await loadPendingCheckoutHold(db, order, now)
    : (await loadBuyerRepayDecisions(db, [order], now)).get(order.id);
  if (repay?.decision !== "retry" && !repay?.repurchaseHref) throw new ReplacedOrderChangedError();
}
