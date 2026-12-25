import { Prisma, type PaymentTransaction } from "@prisma/client";
import {
  findPendingPaymentsHeldForManualReconciliation,
  paymentHeldForManualReconciliation,
  type PaymentOversoldCause,
  type PaymentOversoldReleaseReason,
} from "@/lib/payment-webhook-manual-reconciliation";
import {
  commerceOrderCancelledForPayment,
  expireCommerceOrderForPayment,
  reconcileCommerceOrderPaymentTransition,
} from "@/lib/commerce-orders";
import { releaseCheckoutClaims } from "@/lib/checkout-voucher-claim";
import { getDb } from "@/lib/db";
import { findPaymentsAwaitingPaidWebhook, PAID_WEBHOOK_HOLD_PAYMENT_SELECT } from "@/lib/inventory-paid-webhook-hold";
import { releasePostPurchaseCreditForTerminalPayment } from "@/lib/post-purchase-credit-release";
import { isTransientTransactionConflict, runSerializable as runSharedSerializable } from "@/lib/serializable-retry";
import { INVENTORY_RESERVATION_TTL_MS } from "@/lib/checkout-payment-window";

// Defined with the PayUni payment deadline it must outlast (A7 PR ①).
export { INVENTORY_RESERVATION_TTL_MS };

// F-055: a hot product in a flash sale aborts many Serializable attempts;
// retry more often, with exponential backoff and full jitter.
// B-2: with stock no longer moving the content revision, concurrent buyers
// of one product are no longer sent back to reload; they all wait here
// instead. Every concurrent stock write to the same Product row aborts the
// others (first updater wins), so commits on a hot product are serial and a
// burst needs a retry window wider than (buyers x transaction time). Twelve
// attempts capped at 1 s cover the 50-buyer burst in
// serializable-stress.db.test.ts (worst-case total backoff about 6.6 s);
// about 50 simultaneous buyers of one product is the measured capacity.
export const CHECKOUT_RESERVATION_RETRY = { attempts: 12, baseDelayMs: 25, maxDelayMs: 1_000 } as const;

// The expiry job is not a buyer queue: it walks up to `limit` rows in one
// cron request ahead of webhook retries, so each row keeps the pre-B-2 budget
// and the whole pass stops at a deadline, leaving the rest for the next run.
export const EXPIRY_CLEANUP_RETRY = { attempts: 5, baseDelayMs: 25, maxDelayMs: 400 } as const;
export const EXPIRY_CLEANUP_DEADLINE_MS = 60_000;

/**
 * Event identity of the expiry job's own paid transition. Such an order's
 * `payment.paid` event is `payment.paid:` + this prefix; the `payment_paid`
 * automation never runs for it, live or catch-up (docs/domain-workflows.md).
 */
export const INVENTORY_EXPIRY_RECONCILE_EVENT_PREFIX = "inventory-expiry-reconcile:";

type InventoryRetryPolicy = { attempts: number; baseDelayMs: number; maxDelayMs: number };

export class InventoryUnavailableError extends Error {
  constructor() {
    super("Product inventory is unavailable.");
    this.name = "InventoryUnavailableError";
  }
}

export class ProductChangedError extends Error {
  constructor() {
    super("Product changed while checkout was starting.");
    this.name = "ProductChangedError";
  }
}

export class CheckoutIdempotencyConflictError extends Error {
  constructor(public readonly transactionId: string) {
    super("Checkout idempotency key is already in use.");
    this.name = "CheckoutIdempotencyConflictError";
  }
}

/** The reservation boundary only accepts server-resolved, immutable product IDs. */
export class InventoryReservationInputError extends Error {
  constructor(message = "Inventory reservation input is invalid.") {
    super(message);
    this.name = "InventoryReservationInputError";
  }
}

/**
 * A8-04: the database CHECK that keeps `Product.inventory` at 0 or more
 * (migration 20261209102000_product_inventory_nonnegative).
 */
export const PRODUCT_INVENTORY_NONNEGATIVE_CHECK = "Product_inventory_nonnegative_check";

/**
 * Whether a Prisma error is that CHECK refusing a stock write. Prisma reports a
 * CHECK violation of a model query as an unknown request error and of a raw
 * query as P2010; both name the constraint. The message also carries the
 * failing row, so callers replace the error instead of passing it on.
 */
export function isProductInventoryCheckViolation(error: unknown) {
  return (error instanceof Prisma.PrismaClientKnownRequestError || error instanceof Prisma.PrismaClientUnknownRequestError)
    && error.message.includes(PRODUCT_INVENTORY_NONNEGATIVE_CHECK);
}

/**
 * Every conditional decrement below already requires `inventory >= quantity`,
 * so the CHECK cannot fire on them; if it ever does (a future writer, a
 * trigger), the caller gets its own handled error instead of a raw database
 * error. The PostgreSQL transaction is aborted either way, so the replacement
 * is always thrown, never swallowed.
 */
async function guardedStockWrite<T>(write: () => Promise<T>, replacement: () => Error): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (isProductInventoryCheckViolation(error)) throw replacement();
    throw error;
  }
}

export type AdditionalInventoryProduct = {
  productId: string;
  expectedProductRevision: number;
};

type ReservationItem = {
  productId: string;
  quantity: number;
};

type ReservationItemWithRevision = ReservationItem & {
  expectedProductRevision?: number;
};

type ReservationRecord = {
  id: string;
  vendorId: string;
  productId: string;
  quantity: number;
  status: string;
  items: Prisma.JsonValue | null;
};

function isOpaqueId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return value.length > 0
    && value.length <= 191
    && value === value.trim()
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function isProductRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isInventoryQuantity(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function reservationItemsForCheckout({
  productId,
  expectedProductRevision,
  additionalProducts,
}: {
  productId: string;
  expectedProductRevision?: number;
  additionalProducts?: AdditionalInventoryProduct[];
}): ReservationItemWithRevision[] {
  if (!isOpaqueId(productId) || (expectedProductRevision !== undefined && !isProductRevision(expectedProductRevision))) {
    throw new InventoryReservationInputError();
  }
  if (!additionalProducts) {
    return [{ productId, quantity: 1, ...(expectedProductRevision !== undefined ? { expectedProductRevision } : {}) }];
  }

  const items: ReservationItemWithRevision[] = [{
    productId,
    quantity: 1,
    ...(expectedProductRevision !== undefined ? { expectedProductRevision } : {}),
  }];
  const seenProductIds = new Set([productId]);
  for (const additional of additionalProducts) {
    if (!additional || !isOpaqueId(additional.productId) || !isProductRevision(additional.expectedProductRevision) || seenProductIds.has(additional.productId)) {
      throw new InventoryReservationInputError();
    }
    seenProductIds.add(additional.productId);
    items.push({ productId: additional.productId, quantity: 1, expectedProductRevision: additional.expectedProductRevision });
  }
  return items;
}

function orderedReservationItems<T extends ReservationItem>(items: T[]): T[] {
  return [...items].sort((left, right) => left.productId.localeCompare(right.productId));
}

/**
 * New records must have a complete immutable snapshot. Legacy null records are
 * intentionally limited to their original primary product; no historical
 * order-bump stock is inferred from mutable order or payment metadata.
 */
export function snapshotReservationItems(reservation: Pick<ReservationRecord, "items" | "productId" | "quantity">): ReservationItem[] {
  if (reservation.items === null) {
    return [{ productId: reservation.productId, quantity: reservation.quantity }];
  }
  if (!Array.isArray(reservation.items) || reservation.items.length === 0) {
    throw new Error("Inventory reservation item snapshot is invalid.");
  }

  const seenProductIds = new Set<string>();
  const items: ReservationItem[] = [];
  for (const rawItem of reservation.items) {
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
      throw new Error("Inventory reservation item snapshot is invalid.");
    }
    const item = rawItem as Record<string, unknown>;
    const productId = item.productId;
    const quantity = item.quantity;
    if (!isOpaqueId(productId) || !isInventoryQuantity(quantity) || seenProductIds.has(productId)) {
      throw new Error("Inventory reservation item snapshot is invalid.");
    }
    seenProductIds.add(productId);
    items.push({ productId, quantity });
  }
  if (!seenProductIds.has(reservation.productId)) {
    throw new Error("Inventory reservation item snapshot is invalid.");
  }
  return items;
}

function isUniqueConstraintConflict(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

function runSerializable<T>(
  operation: (tx: Prisma.TransactionClient) => Promise<T>,
  policy: InventoryRetryPolicy = CHECKOUT_RESERVATION_RETRY,
) {
  return runSharedSerializable(getDb(), operation, {
    ...policy,
    // F-036: a raw `FOR SHARE` read (order paid transition) reports a
    // serialization failure as 40001 rather than P2034; retry both.
    retryOn: isTransientTransactionConflict,
    // Production intentionally runs with a small serverless connection
    // pool. Concurrent checkout attempts should queue long enough to
    // resolve through the inventory invariant, not fail at pool admission.
    maxWait: 5_000,
    timeout: 10_000,
  });
}

/**
 * B-2: `Product.revision` is the product *content* version (price, title,
 * options, offer configuration). It moves only when the merchant edits the
 * product (product-save, course-curriculum). Stock writes in this module
 * never move it: the `inventory >= quantity` conditional decrement is the
 * stock invariant, and merchant stock edits use their own compare-and-set on
 * the inventory value they loaded. Concurrent buyers of an unchanged product
 * therefore keep a valid admission while stock lasts.
 *
 * Evidence handed to the same-transaction order callback: this transaction
 * decremented `quantity` units of the product, leaving `inventoryAfter`, and
 * its compare-and-set proved the content revision was exactly `revision`. Only
 * `createReservedPaymentTransaction` builds it; it is never parsed from a
 * request.
 */
export type ReservedInventoryRevision = {
  vendorId: string;
  productId: string;
  revision: number;
  quantity: number;
  /** Stock this transaction's own decrement left, as returned by that UPDATE. */
  inventoryAfter: number;
};

export async function createReservedPaymentTransaction({
  vendorId,
  productId,
  expectedProductRevision,
  additionalProducts,
  checkoutIdempotencyKey,
  transactionData,
  createCommerceOrder,
  now = new Date(),
}: {
  vendorId: string;
  productId: string;
  expectedProductRevision?: number;
  /** Server-resolved order-bump products. Quantities are deliberately fixed to one. */
  additionalProducts?: AdditionalInventoryProduct[];
  checkoutIdempotencyKey?: string;
  transactionData: Prisma.PaymentTransactionUncheckedCreateInput;
  /**
   * Optional canonical-order writer. It runs in the same serializable
   * transaction as stock reservation and payment creation, so none of the
   * three records can commit alone.
   */
  createCommerceOrder?: (
    tx: Prisma.TransactionClient,
    transaction: PaymentTransaction,
    reservedRevisions: readonly ReservedInventoryRevision[],
  ) => Promise<void>;
  now?: Date;
}) {
  if (!isOpaqueId(vendorId) || transactionData.vendorId !== vendorId) {
    throw new InventoryReservationInputError();
  }
  const reservationItems = reservationItemsForCheckout({ productId, expectedProductRevision, additionalProducts });
  try {
    return await runSerializable(async (tx) => {
      if (checkoutIdempotencyKey) {
        const existing = await tx.paymentTransaction.findUnique({
          where: { vendorId_checkoutIdempotencyKey: { vendorId, checkoutIdempotencyKey } },
          select: { id: true },
        });
        if (existing) throw new CheckoutIdempotencyConflictError(existing.id);
      }

      // Always mutate products in a stable order. This keeps two multi-item
      // checkout attempts from taking locks in opposite directions.
      const inventoryAfter = new Map<string, number>();
      for (const item of orderedReservationItems(reservationItems)) {
        // The revision condition rejects stale content (price, terms); the
        // inventory condition alone guards stock. Stock-only writes leave the
        // content revision unchanged, so other admitted buyers stay valid.
        const reserved = await guardedStockWrite(() => tx.product.updateManyAndReturn({
          where: {
            id: item.productId,
            vendorId,
            isActive: true,
            inventory: { gte: item.quantity },
            ...(item.expectedProductRevision !== undefined ? { revision: item.expectedProductRevision } : {}),
          },
          data: { inventory: { decrement: item.quantity } },
          select: { inventory: true },
        }), () => new InventoryUnavailableError());
        if (reserved.length === 1) {
          inventoryAfter.set(item.productId, reserved[0]!.inventory);
          continue;
        }
        if (item.expectedProductRevision !== undefined) {
          const current = await tx.product.findFirst({
            where: { id: item.productId, vendorId, isActive: true, inventory: { gte: item.quantity } },
            select: { revision: true },
          });
          if (current && current.revision !== item.expectedProductRevision) throw new ProductChangedError();
        }
        throw new InventoryUnavailableError();
      }

      const transaction = await tx.paymentTransaction.create({ data: transactionData });
      if (createCommerceOrder) await createCommerceOrder(tx, transaction, reservationItems.flatMap((item) =>
        item.expectedProductRevision === undefined ? [] : [{
          vendorId, productId: item.productId,
          revision: item.expectedProductRevision,
          quantity: item.quantity,
          inventoryAfter: inventoryAfter.get(item.productId)!,
        }]));
      await tx.inventoryReservation.create({
        data: {
          vendorId,
          productId,
          paymentTransactionId: transaction.id,
          quantity: 1,
          items: reservationItems.map(({ productId: reservedProductId, quantity }) => ({ productId: reservedProductId, quantity })) as Prisma.InputJsonValue,
          status: "reserved",
          expiresAt: new Date(now.getTime() + INVENTORY_RESERVATION_TTL_MS),
        },
      });
      return transaction;
    });
  } catch (error) {
    // The unique index is the authoritative race barrier. The failed
    // serializable transaction has already rolled back its stock decrement;
    // resolve the winner only after Prisma has closed that failed transaction.
    if (checkoutIdempotencyKey && isUniqueConstraintConflict(error)) {
      const existing = await getDb().paymentTransaction.findUnique({
        where: { vendorId_checkoutIdempotencyKey: { vendorId, checkoutIdempotencyKey } },
        select: { id: true },
      });
      if (existing) throw new CheckoutIdempotencyConflictError(existing.id);
    }
    throw error;
  }
}

async function releaseReservation(
  tx: Prisma.TransactionClient,
  reservation: ReservationRecord,
  reason: string,
  now: Date,
) {
  if (reservation.status !== "reserved" && reservation.status !== "committed") return false;

  const released = await tx.inventoryReservation.updateMany({
    where: { id: reservation.id, status: reservation.status },
    data: {
      status: "released",
      releasedAt: now,
      releaseReason: reason,
    },
  });
  if (released.count !== 1) return false;

  for (const item of orderedReservationItems(snapshotReservationItems(reservation))) {
    const restocked = await tx.product.updateMany({
      where: { id: item.productId, vendorId: reservation.vendorId },
      data: { inventory: { increment: item.quantity } },
    });
    if (restocked.count !== 1) throw new Error("Inventory reservation product is unavailable for release.");
  }
  return true;
}

/**
 * Reacquire the original snapshot inside the caller's serializable recovery
 * transaction. This does not authorize payment retry: the caller must verify
 * the buyer, credit and provider state before changing the original payment.
 * Throwing after any stock write rolls back the entire recovery transaction.
 */
export async function reacquireReleasedCheckoutInventory(
  tx: Prisma.TransactionClient,
  input: { vendorId: string; transactionId: string; productId: string; now?: Date },
) {
  const now = input.now ?? new Date();
  const reservation = await tx.inventoryReservation.findUnique({
    where: { paymentTransactionId: input.transactionId },
  });
  if (!reservation || reservation.vendorId !== input.vendorId || reservation.productId !== input.productId) {
    throw new InventoryReservationInputError();
  }
  const items = orderedReservationItems(snapshotReservationItems(reservation));
  if (reservation.status === "reserved" && reservation.expiresAt > now) return false;
  if (reservation.status !== "released" || !["provider_checkout_failed", "checkout_metadata_failed", "payment_failed", "expired"].includes(reservation.releaseReason ?? "")) {
    throw new InventoryReservationInputError();
  }
  for (const item of items) {
    const reserved = await guardedStockWrite(() => tx.product.updateMany({
      where: { id: item.productId, vendorId: input.vendorId, isActive: true,
        fulfillmentTypeConfirmed: true, inventory: { gte: item.quantity } },
      data: { inventory: { decrement: item.quantity } },
    }), () => new InventoryUnavailableError());
    if (reserved.count !== 1) throw new InventoryUnavailableError();
  }
  const changed = await tx.inventoryReservation.updateMany({
    where: { id: reservation.id, vendorId: input.vendorId, status: "released", releaseReason: reservation.releaseReason },
    data: { status: "reserved", expiresAt: new Date(now.getTime() + INVENTORY_RESERVATION_TTL_MS),
      releasedAt: null, releaseReason: null, committedAt: null },
  });
  if (changed.count !== 1) throw new InventoryReservationInputError();
  return true;
}

function hasStoredCheckoutSession(metadata: unknown) {
  return Boolean(metadata && typeof metadata === "object" && !Array.isArray(metadata) && "checkoutSession" in metadata && metadata.checkoutSession);
}

export async function failPendingCheckoutAndReleaseInventory({
  vendorId,
  transactionId,
  reason,
  now = new Date(),
}: {
  vendorId: string;
  transactionId: string;
  reason: "provider_checkout_failed" | "checkout_metadata_failed";
  now?: Date;
}) {
  return runSerializable(async (tx) => {
    const failed = await tx.paymentTransaction.updateMany({
      where: { id: transactionId, vendorId, status: "pending" },
      data: { status: "failed" },
    });
    if (failed.count !== 1) return false;

    await reconcileCommerceOrderPaymentTransition(tx, {
      vendorId,
      paymentTransactionId: transactionId,
      eventIdentity: reason,
      transition: "failed",
      occurredAt: now,
    });

    // Both reasons mean that no payment form left the server (A21-06). A trade
    // number, or a stored form that a second request may have read, says that
    // somebody could still pay: then the order keeps what it used.
    const unsent = await tx.paymentTransaction.findFirst({
      where: { id: transactionId, vendorId, status: "failed", providerTradeNo: null },
      select: { metadata: true, primaryCommerceOrder: { select: { id: true } } },
    });
    if (unsent?.primaryCommerceOrder && !hasStoredCheckoutSession(unsent.metadata)) {
      await releaseCheckoutClaims(tx, { vendorId, orderId: unsent.primaryCommerceOrder.id });
    }

    const reservation = await tx.inventoryReservation.findUnique({
      where: { paymentTransactionId: transactionId },
      select: { id: true, vendorId: true, productId: true, quantity: true, status: true, items: true },
    });
    if (!reservation || reservation.vendorId !== vendorId) return true;

    await releaseReservation(tx, reservation, reason, now);
    return true;
  });
}

function trustedProductId(metadata: unknown) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const productId = (metadata as Record<string, unknown>).productId;
  return isOpaqueId(productId) ? productId : null;
}

const PAID_INVENTORY_RELEASE_REASONS = new Set<PaymentOversoldReleaseReason>([
  "expired", "payment_failed", "provider_checkout_failed", "checkout_metadata_failed",
]);

function paidInventoryReleaseReason(value: string | null | undefined): PaymentOversoldReleaseReason | null {
  return value && PAID_INVENTORY_RELEASE_REASONS.has(value as PaymentOversoldReleaseReason)
    ? value as PaymentOversoldReleaseReason
    : null;
}

/**
 * A7 (R-08): a paid event whose reservation was already released, and whose
 * stock is now gone (`insufficient`) or whose product was deactivated
 * (`inactive`). No stock and no reservation were written. A8-04: also a paid
 * event for a cancelled order (`order_cancelled`), whose held stock, if any,
 * was released (applyCancelledOrderPaidInventory).
 */
export type PaidInventoryUnavailable = {
  kind: "unavailable";
  cause: PaymentOversoldCause;
  releaseReason: PaymentOversoldReleaseReason | null;
};

export type PaymentInventoryTransitionResult =
  | "committed"
  | "already_committed"
  | "not_tracked"
  | "released"
  | "unchanged"
  | PaidInventoryUnavailable;

export function isPaidInventoryUnavailable(result: unknown): result is PaidInventoryUnavailable {
  return typeof result === "object" && result !== null && (result as { kind?: unknown }).kind === "unavailable";
}

/**
 * A7 (R-08): locks every product of a late paid snapshot and reports why the
 * stock cannot be re-acquired (`inactive` before `insufficient`), or null.
 * One row at a time, in orderedReservationItems order: the same JS order
 * every other stock writer here uses (checkout, release, recovery), so lock
 * order never depends on the database collation. `FOR NO KEY UPDATE` is the
 * lock level of the conditional UPDATE that follows (and of the checkout
 * decrement): it serializes stock writers but does not block foreign-key
 * inserts that reference the product (order items, reservations, course
 * progress), which a plain `FOR UPDATE` would. A snapshot naming a missing or
 * another tenant's product is corrupt data, never a sale-out: it throws and
 * the whole payment rolls back for the failure path.
 */
async function lockPaidInventory(
  tx: Prisma.TransactionClient,
  vendorId: string,
  orderedItems: readonly ReservationItem[],
): Promise<PaymentOversoldCause | null> {
  const locked = [];
  for (const item of orderedItems) {
    const [row] = await tx.$queryRaw<Array<{ inventory: number; isActive: boolean }>>(Prisma.sql`
      SELECT "inventory", "isActive" FROM "Product"
      WHERE "vendorId" = ${vendorId} AND "id" = ${item.productId}
      FOR NO KEY UPDATE
    `);
    if (!row) throw new InventoryReservationInputError("Inventory reservation product is unavailable.");
    locked.push({ ...row, quantity: item.quantity });
  }
  if (locked.some((row) => !row.isActive)) return "inactive";
  return locked.some((row) => row.inventory < row.quantity) ? "insufficient" : null;
}

/**
 * A8-04: a cancelled order's first paid event found its reservation already
 * `committed` (delivered). Only a manual data change produces this; it is
 * permanent until someone fixes the data, so it is not reported as a race.
 * Classified `inventory_conflict`; the payment rolls back.
 */
export const CANCELLED_ORDER_COMMITTED_RESERVATION = "Cancelled order payment has a committed reservation; manual review required.";

/** A broken invariant of the paid re-acquire (classified `inventory_conflict`; the payment rolls back). */
function lockedInventoryChanged() {
  return new Error("Locked inventory changed during the paid transition.");
}

/**
 * A8-04: a verified paid event whose canonical order is already cancelled.
 * Returns null when the order is not cancelled (or there is none), so the
 * normal paid transition runs. Otherwise the order will never be fulfilled:
 * stock is never re-acquired, and a reservation that still holds stock
 * (`reserved`) is released back on sale with reason `order_cancelled`, in the
 * caller's transaction. A `committed` reservation belongs to a payment that
 * was already paid and delivered: its stock is never added back, and this
 * call throws CANCELLED_ORDER_COMMITTED_RESERVATION (classified
 * `inventory_conflict`, needs manual review). The caller only reaches this
 * for the event that moves the payment from unpaid to paid. The result is the same
 * "unavailable" outcome as a sold-out late payment, so the caller records the
 * money and the refund work item the same way. `releaseReason` is the earlier
 * release that let the order lapse, when there was one.
 */
export async function applyCancelledOrderPaidInventory(
  tx: Prisma.TransactionClient,
  { transaction, now }: { transaction: Pick<PaymentTransaction, "id" | "vendorId">; now: Date },
): Promise<PaidInventoryUnavailable | null> {
  if (!await commerceOrderCancelledForPayment(tx, { vendorId: transaction.vendorId, paymentTransactionId: transaction.id })) return null;
  const reservation = await tx.inventoryReservation.findUnique({
    where: { paymentTransactionId: transaction.id },
    select: { id: true, vendorId: true, productId: true, quantity: true, status: true, items: true, releaseReason: true },
  });
  if (reservation && reservation.vendorId !== transaction.vendorId) {
    throw new Error("Inventory reservation tenant mismatch.");
  }
  // Data inconsistency, not a race: a retry gives the same result (NIT-A).
  if (reservation?.status === "committed") throw new Error(CANCELLED_ORDER_COMMITTED_RESERVATION);
  const releaseReason = paidInventoryReleaseReason(reservation?.status === "released" ? reservation.releaseReason : null);
  if (reservation?.status === "reserved" && !await releaseReservation(tx, reservation, "order_cancelled", now)) {
    throw new Error("Inventory reservation changed concurrently.");
  }
  return { kind: "unavailable", cause: "order_cancelled", releaseReason };
}

export async function applyPaymentInventoryTransition(
  tx: Prisma.TransactionClient,
  {
    transaction,
    eventType,
    trustedCheckoutMetadata,
    now,
  }: {
    transaction: Pick<PaymentTransaction, "id" | "vendorId">;
    eventType: "paid" | "failed" | "refunded" | "partially_refunded";
    trustedCheckoutMetadata: unknown;
    now: Date;
  },
): Promise<PaymentInventoryTransitionResult> {
  const reservation = await tx.inventoryReservation.findUnique({
    where: { paymentTransactionId: transaction.id },
    select: { id: true, vendorId: true, productId: true, quantity: true, status: true, items: true, releaseReason: true },
  });
  const productId = trustedProductId(trustedCheckoutMetadata);

  if (reservation && reservation.vendorId !== transaction.vendorId) {
    throw new Error("Inventory reservation tenant mismatch.");
  }
  if (reservation && productId && reservation.productId !== productId) {
    throw new Error("Inventory reservation product mismatch.");
  }

  if (eventType === "paid") {
    if (reservation?.status === "committed") return "already_committed" as const;
    if (reservation?.status === "reserved") {
      // A paid reservation does not move stock again, but validating the
      // immutable snapshot here prevents a corrupt partial snapshot from
      // becoming a permanent committed sale.
      snapshotReservationItems(reservation);
      await tx.inventoryReservation.updateMany({
        where: { id: reservation.id, status: "reserved" },
        data: { status: "committed", committedAt: now, releasedAt: null, releaseReason: null },
      });
      return "committed" as const;
    }

    const resolvedItems = reservation
      ? snapshotReservationItems(reservation)
      : productId ? [{ productId, quantity: 1 }] : null;
    if (!resolvedItems) return "not_tracked" as const;

    // A7 (R-08): all or nothing. Lock and check every product first; write
    // stock only when every item is still active and in stock. A sold-out late
    // payment writes no stock at all and is reported, not thrown, so the
    // caller can record the collected money and the refund work.
    const orderedItems = orderedReservationItems(resolvedItems);
    const unavailableCause = await lockPaidInventory(tx, transaction.vendorId, orderedItems);
    if (unavailableCause) {
      return {
        kind: "unavailable",
        cause: unavailableCause,
        releaseReason: paidInventoryReleaseReason(reservation?.status === "released" ? reservation.releaseReason : null),
      } satisfies PaidInventoryUnavailable;
    }

    for (const item of orderedItems) {
      const reacquired = await guardedStockWrite(() => tx.product.updateMany({
        where: {
          id: item.productId,
          vendorId: transaction.vendorId,
          isActive: true,
          inventory: { gte: item.quantity },
        },
        data: { inventory: { decrement: item.quantity } },
      }), lockedInventoryChanged);
      // The rows are locked and were checked above: a miss here is a broken
      // invariant, so the whole transaction rolls back.
      if (reacquired.count !== 1) throw lockedInventoryChanged();
    }

    if (reservation) {
      const committed = await tx.inventoryReservation.updateMany({
        where: { id: reservation.id, status: "released" },
        data: { status: "committed", committedAt: now, releasedAt: null, releaseReason: null },
      });
      if (committed.count !== 1) throw new Error("Inventory reservation changed concurrently.");
    } else {
      await tx.inventoryReservation.create({
        data: {
          vendorId: transaction.vendorId,
          productId: resolvedItems[0]!.productId,
          paymentTransactionId: transaction.id,
          quantity: 1,
          items: resolvedItems as Prisma.InputJsonValue,
          status: "committed",
          expiresAt: now,
          committedAt: now,
        },
      });
    }
    return "committed" as const;
  }

  if (!reservation) return "not_tracked" as const;
  if (eventType === "failed") {
    if (reservation.status !== "reserved") return "unchanged" as const;
    return await releaseReservation(tx, reservation, "payment_failed", now)
      ? "released"
      : "unchanged";
  }
  if (eventType === "refunded") {
    return await releaseReservation(tx, reservation, "full_refund", now)
      ? "released"
      : "unchanged";
  }
  return "unchanged" as const;
}

/**
 * A17 review MINOR-2: how many expired rows one pass may read, as a multiple
 * of `limit`. Rows kept `reserved` (a manual-reconciliation hold, or a paid
 * notification still awaiting its retry) are read again every run and come
 * first by `expiresAt`; they do not use the `limit` budget, so up to this
 * many of them cannot stop the other expired rows behind them.
 */
export const EXPIRY_CLEANUP_SCAN_FACTOR = 5;

/** Default `limit` of one expiry pass; the job route always uses it. */
export const EXPIRY_CLEANUP_LIMIT = 100;

/**
 * Releases expired reservations one Serializable transaction per row, with
 * the smaller EXPIRY_CLEANUP_RETRY budget, oldest `expiresAt` first.
 *
 * - `limit` must be a positive integer; anything else throws a RangeError
 *   before any read (a caller bug must not look like "nothing expired").
 *   It bounds the rows that end in a write attempt (released, committed,
 *   or unchanged because the row changed meanwhile). Rows kept `reserved`
 *   do not count against it; the pass reads pages of at most `limit` rows,
 *   at most `limit * EXPIRY_CLEANUP_SCAN_FACTOR` rows in all.
 * - Kept `reserved` this run: `held` (a manual-reconciliation hold on the
 *   pending payment, until finance resolves it; read with the page and
 *   checked again inside the row's transaction) and `heldForPaidWebhook`
 *   (A17: a verified paid notification for the payment is still awaiting an
 *   outcome, see inventory-paid-webhook-hold.ts; one event read per page).
 * - The pass starts no new row and reads no further page once `deadlineMs`
 *   has elapsed (measured with `clock`, not the logical `now`) or `limit` rows
 *   were handled; `deferred` counts the rows already read but left for the
 *   next scheduled run, which still finds them because they stay `reserved`
 *   and expired. Rows on pages that were never read are not counted.
 * - `examined` counts every row decided this run, kept ones included.
 * - `holdBacklog` is true when the kept rows alone reach `limit`: enough held
 *   stock that a human should look (the job route raises an alert).
 */
export async function releaseExpiredInventoryReservations(
  limit = EXPIRY_CLEANUP_LIMIT,
  now = new Date(),
  options: { deadlineMs?: number; clock?: () => number } = {},
) {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new RangeError("releaseExpiredInventoryReservations: limit must be a positive integer.");
  }
  const db = getDb();
  const clock = options.clock ?? Date.now;
  const deadlineMs = options.deadlineMs ?? EXPIRY_CLEANUP_DEADLINE_MS;
  const startedAt = clock();
  const scanLimit = limit * EXPIRY_CLEANUP_SCAN_FACTOR;
  let released = 0;
  let committed = 0;
  let held = 0;
  let heldForPaidWebhook = 0;
  let examined = 0;
  let handled = 0;
  let deferred = 0;
  let scanned = 0;
  let after: { expiresAt: Date; id: string } | null = null;
  let stopped = false;

  while (!stopped && handled < limit && scanned < scanLimit) {
    // The rows check the deadline themselves; this keeps a pass whose time ran
    // out exactly at a page's end from reading another page and its events.
    if (after && clock() - startedAt >= deadlineMs) break;
    const where: Prisma.InventoryReservationWhereInput = {
      status: "reserved",
      expiresAt: { lte: now },
      // Keyset paging in the same (expiresAt, id) order: never a row twice.
      ...(after ? { OR: [{ expiresAt: { gt: after.expiresAt } }, { expiresAt: after.expiresAt, id: { gt: after.id } }] } : {}),
    };
    const page = await db.inventoryReservation.findMany({
      where,
      orderBy: [{ expiresAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        expiresAt: true,
        paymentTransaction: { select: PAID_WEBHOOK_HOLD_PAYMENT_SELECT },
      },
      take: Math.min(limit, scanLimit - scanned),
    });
    if (page.length === 0) break;
    scanned += page.length;
    const last = page[page.length - 1]!;
    after = { expiresAt: last.expiresAt, id: last.id };
    if (page.length < limit) stopped = true;

    // A manual-reconciliation hold found with the page needs no transaction:
    // the row would only be kept. A hold written after this read is still
    // found inside the row's transaction below. The hold lives in the payment's
    // metadata; PostgreSQL tests it, so the page never carries up to `limit`
    // metadata documents for one key.
    const heldPaymentIds = await findPendingPaymentsHeldForManualReconciliation(
      db,
      page.map((candidate) => candidate.paymentTransaction.id),
    );
    const isManuallyHeld = (candidate: (typeof page)[number]) => heldPaymentIds.has(candidate.paymentTransaction.id);
    // A17 (sign-off MINOR-1): one event read per page. A payment whose
    // verified paid notification is still awaiting its retry keeps its stock
    // this run, so the on-time buyer is not booked as sold out. Manually held
    // rows stay out of it, so an old hold never widens the event read.
    const awaitingPaidWebhook = await findPaymentsAwaitingPaidWebhook(
      db,
      page.filter((candidate) => !isManuallyHeld(candidate)).map((candidate) => candidate.paymentTransaction),
      now,
    );

    for (const [index, candidate] of page.entries()) {
      if (handled >= limit || clock() - startedAt >= deadlineMs) {
        deferred += page.length - index;
        stopped = true;
        break;
      }
      examined += 1;
      if (isManuallyHeld(candidate)) {
        held += 1;
        continue;
      }
      const outcome = await runSerializable(async (tx) => {
        const reservation = await tx.inventoryReservation.findUnique({
          where: { id: candidate.id },
          select: {
            id: true,
            vendorId: true,
            productId: true,
            paymentTransactionId: true,
            quantity: true,
            status: true,
            expiresAt: true,
            items: true,
          },
        });
        if (!reservation || reservation.status !== "reserved" || reservation.expiresAt > now) return "unchanged";

        const transaction = await tx.paymentTransaction.findUnique({
          where: { id: reservation.paymentTransactionId },
          select: { status: true, metadata: true },
        });
        // A provider-reported collection awaiting manual reconciliation (R448-01)
        // keeps its stock and pending state until finance resolves it.
        if (transaction?.status === "pending" && paymentHeldForManualReconciliation(transaction.metadata)) return "held";
        if (transaction?.status === "paid") {
          snapshotReservationItems(reservation);
          const updated = await tx.inventoryReservation.updateMany({
            where: { id: reservation.id, status: "reserved" },
            data: { status: "committed", committedAt: now },
          });
          if (updated.count === 1) {
            await reconcileCommerceOrderPaymentTransition(tx, {
              vendorId: reservation.vendorId,
              paymentTransactionId: reservation.paymentTransactionId,
              eventIdentity: `${INVENTORY_EXPIRY_RECONCILE_EVENT_PREFIX}${reservation.id}`,
              transition: "paid",
              occurredAt: now,
            });
          }
          return updated.count === 1 ? "committed" : "unchanged";
        }
        // Decided before this transaction and only ever skips the writes below,
        // so a paid event racing this row still ends in one of the two existing
        // outcomes (booked first: committed above; released first: re-acquired
        // or sold out).
        if (transaction?.status === "pending" && awaitingPaidWebhook.has(reservation.paymentTransactionId)) {
          return "held_for_paid_webhook";
        }

        const didRelease = await releaseReservation(tx, reservation, "expired", now);
        if (!didRelease) return "unchanged";
        const expired = await tx.paymentTransaction.updateMany({
          where: { id: reservation.paymentTransactionId, vendorId: reservation.vendorId, status: "pending" },
          data: { status: "expired" },
        });
        if (expired.count === 1) {
          await expireCommerceOrderForPayment(tx, {
            vendorId: reservation.vendorId,
            paymentTransactionId: reservation.paymentTransactionId,
            eventIdentity: `inventory-reservation:${reservation.id}`,
            occurredAt: now,
          });
          // An expired, unpaid upgrade checkout returns its source credit.
          await releasePostPurchaseCreditForTerminalPayment(tx, {
            vendorId: reservation.vendorId,
            paymentTransactionId: reservation.paymentTransactionId,
            now,
          });
        }
        return "released";
      }, EXPIRY_CLEANUP_RETRY);

      if (outcome === "held") held += 1;
      else if (outcome === "held_for_paid_webhook") heldForPaidWebhook += 1;
      else {
        handled += 1;
        if (outcome === "released") released += 1;
        if (outcome === "committed") committed += 1;
      }
    }
  }

  return {
    examined,
    released,
    committed,
    held,
    heldForPaidWebhook,
    deferred,
    holdBacklog: held + heldForPaidWebhook >= limit,
  };
}
