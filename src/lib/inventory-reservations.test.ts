import { afterEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { getDb } from "@/lib/db";
import {
  applyPaymentInventoryTransition,
  CHECKOUT_RESERVATION_RETRY,
  CheckoutIdempotencyConflictError,
  createReservedPaymentTransaction,
  EXPIRY_CLEANUP_DEADLINE_MS,
  EXPIRY_CLEANUP_RETRY,
  failPendingCheckoutAndReleaseInventory,
  INVENTORY_RESERVATION_TTL_MS,
  InventoryUnavailableError,
  ProductChangedError,
  releaseExpiredInventoryReservations,
} from "@/lib/inventory-reservations";

const createdVendorIds: string[] = [];

async function createFixture(inventory = 2) {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const db = getDb();
  const vendor = await db.vendor.create({
    data: {
      name: `Inventory Vendor ${suffix}`,
      slug: `inventory-vendor-${suffix}`,
      email: `inventory-${suffix}@example.test`,
    },
  });
  createdVendorIds.push(vendor.id);
  const product = await db.product.create({
    data: {
      vendorId: vendor.id,
      name: `Inventory Product ${suffix}`,
      slug: `inventory-product-${suffix}`,
      priceCents: 1200,
      inventory,
    },
  });
  return { db, vendor, product, suffix };
}

async function createAdditionalProduct(
  db: ReturnType<typeof getDb>,
  vendorId: string,
  suffix: string,
  inventory = 2,
) {
  return db.product.create({
    data: {
      vendorId,
      name: `Inventory order bump ${suffix}`,
      slug: `inventory-order-bump-${suffix}`,
      priceCents: 600,
      inventory,
    },
  });
}

function transactionData(vendorId: string, productId: string, suffix: string, checkoutIdempotencyKey?: string) {
  return {
    vendorId,
    providerName: "demo",
    orderNumber: `INVENTORY-${suffix}`,
    grossAmountCents: 1200,
    netAmountCents: 1200,
    currency: "TWD",
    status: "pending",
    metadata: { productId },
    ...(checkoutIdempotencyKey ? { checkoutIdempotencyKey } : {}),
  };
}

afterEach(async () => {
  await getDb().vendor.deleteMany({ where: { id: { in: createdVendorIds.splice(0) } } });
});

describe("inventory reservations", () => {
  it("atomically reserves and snapshots primary plus server-resolved order-bump stock", async () => {
    const { db, vendor, product, suffix } = await createFixture(2);
    const orderBump = await createAdditionalProduct(db, vendor.id, suffix, 2);
    const transaction = await createReservedPaymentTransaction({
      vendorId: vendor.id,
      productId: product.id,
      expectedProductRevision: product.revision,
      additionalProducts: [{ productId: orderBump.id, expectedProductRevision: orderBump.revision }],
      transactionData: transactionData(vendor.id, product.id, suffix),
    });

    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 1, revision: 1 });
    expect(await db.product.findUniqueOrThrow({ where: { id: orderBump.id } })).toMatchObject({ inventory: 1, revision: 1 });
    expect(await db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: transaction.id } }))
      .toMatchObject({
        productId: product.id,
        status: "reserved",
        items: [{ productId: product.id, quantity: 1 }, { productId: orderBump.id, quantity: 1 }],
      });

    await failPendingCheckoutAndReleaseInventory({
      vendorId: vendor.id,
      transactionId: transaction.id,
      reason: "provider_checkout_failed",
    });
    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 2, revision: 1 });
    expect(await db.product.findUniqueOrThrow({ where: { id: orderBump.id } })).toMatchObject({ inventory: 2, revision: 1 });
  });

  it("rolls back the primary reservation when an order-bump reservation cannot be acquired", async () => {
    const { db, vendor, product, suffix } = await createFixture(2);
    const unavailableOrderBump = await createAdditionalProduct(db, vendor.id, suffix, 0);

    await expect(createReservedPaymentTransaction({
      vendorId: vendor.id,
      productId: product.id,
      additionalProducts: [{ productId: unavailableOrderBump.id, expectedProductRevision: unavailableOrderBump.revision }],
      transactionData: transactionData(vendor.id, product.id, suffix),
    })).rejects.toBeInstanceOf(InventoryUnavailableError);

    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 2, revision: 1 });
    expect(await db.product.findUniqueOrThrow({ where: { id: unavailableOrderBump.id } })).toMatchObject({ inventory: 0, revision: 1 });
    expect(await db.paymentTransaction.count({ where: { vendorId: vendor.id } })).toBe(0);
    expect(await db.inventoryReservation.count({ where: { vendorId: vendor.id } })).toBe(0);
  });

  it("rejects a stale order-bump revision without reserving the primary product", async () => {
    const { db, vendor, product, suffix } = await createFixture(2);
    const orderBump = await createAdditionalProduct(db, vendor.id, suffix, 2);
    await db.product.update({ where: { id: orderBump.id }, data: { revision: { increment: 1 } } });

    await expect(createReservedPaymentTransaction({
      vendorId: vendor.id,
      productId: product.id,
      additionalProducts: [{ productId: orderBump.id, expectedProductRevision: orderBump.revision }],
      transactionData: transactionData(vendor.id, product.id, suffix),
    })).rejects.toBeInstanceOf(ProductChangedError);

    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 2, revision: 1 });
    expect(await db.product.findUniqueOrThrow({ where: { id: orderBump.id } })).toMatchObject({ inventory: 2, revision: 2 });
  });

  it("allows only one concurrent bundle to consume a shared order-bump unit and rolls the losing primary back", async () => {
    const { db, vendor, product: primaryA, suffix } = await createFixture(1);
    const primaryB = await createAdditionalProduct(db, vendor.id, `${suffix}-primary-b`, 1);
    const sharedOrderBump = await createAdditionalProduct(db, vendor.id, `${suffix}-shared`, 1);
    const attempts = await Promise.allSettled([
      createReservedPaymentTransaction({
        vendorId: vendor.id,
        productId: primaryA.id,
        additionalProducts: [{ productId: sharedOrderBump.id, expectedProductRevision: sharedOrderBump.revision }],
        transactionData: transactionData(vendor.id, primaryA.id, `${suffix}-a`),
      }),
      createReservedPaymentTransaction({
        vendorId: vendor.id,
        productId: primaryB.id,
        additionalProducts: [{ productId: sharedOrderBump.id, expectedProductRevision: sharedOrderBump.revision }],
        transactionData: transactionData(vendor.id, primaryB.id, `${suffix}-b`),
      }),
    ]);

    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    expect(attempts.find((attempt) => attempt.status === "rejected"))
      .toMatchObject({ status: "rejected", reason: expect.any(InventoryUnavailableError) });
    expect(await db.product.findUniqueOrThrow({ where: { id: sharedOrderBump.id } })).toMatchObject({ inventory: 0 });
    const primaryInventories = await Promise.all([primaryA.id, primaryB.id].map(async (id) => (await db.product.findUniqueOrThrow({ where: { id } })).inventory));
    expect(primaryInventories.sort()).toEqual([0, 1]);
    expect(await db.paymentTransaction.count({ where: { vendorId: vendor.id } })).toBe(1);
  });

  it("reacquires every snapped item once when a late paid notification follows expiry", async () => {
    const { db, vendor, product, suffix } = await createFixture(2);
    const orderBump = await createAdditionalProduct(db, vendor.id, suffix, 2);
    const createdAt = new Date("2026-09-17T00:00:00.000Z");
    const transaction = await createReservedPaymentTransaction({
      vendorId: vendor.id,
      productId: product.id,
      additionalProducts: [{ productId: orderBump.id, expectedProductRevision: orderBump.revision }],
      transactionData: transactionData(vendor.id, product.id, suffix),
      now: createdAt,
    });
    const afterExpiry = new Date(createdAt.getTime() + INVENTORY_RESERVATION_TTL_MS + 1);
    await releaseExpiredInventoryReservations(100, afterExpiry);
    const paidTransaction = await db.paymentTransaction.update({
      where: { id: transaction.id },
      data: { status: "paid" },
    });

    await db.$transaction((tx) => applyPaymentInventoryTransition(tx, {
      transaction: paidTransaction,
      eventType: "paid",
      trustedCheckoutMetadata: { productId: product.id },
      now: afterExpiry,
    }));
    await db.$transaction((tx) => applyPaymentInventoryTransition(tx, {
      transaction: paidTransaction,
      eventType: "paid",
      trustedCheckoutMetadata: { productId: product.id },
      now: afterExpiry,
    }));

    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 1, revision: 1 });
    expect(await db.product.findUniqueOrThrow({ where: { id: orderBump.id } })).toMatchObject({ inventory: 1, revision: 1 });
    expect(await db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: transaction.id } }))
      .toMatchObject({ status: "committed" });
  });

  it("keeps a legacy null snapshot limited to its primary product", async () => {
    const { db, vendor, product, suffix } = await createFixture(2);
    const historicalOrderBump = await createAdditionalProduct(db, vendor.id, `${suffix}-legacy`, 0);
    const transaction = await db.$transaction(async (tx) => {
      await tx.product.update({ where: { id: product.id }, data: { inventory: { decrement: 1 } } });
      const payment = await tx.paymentTransaction.create({
        data: { ...transactionData(vendor.id, product.id, suffix), metadata: { productId: product.id, orderBumpProductId: historicalOrderBump.id } },
      });
      await tx.inventoryReservation.create({
        data: {
          vendorId: vendor.id,
          productId: product.id,
          paymentTransactionId: payment.id,
          quantity: 1,
          items: Prisma.DbNull,
          status: "committed",
          expiresAt: new Date(),
          committedAt: new Date(),
        },
      });
      return payment;
    });

    await db.$transaction((tx) => applyPaymentInventoryTransition(tx, {
      transaction,
      eventType: "refunded",
      trustedCheckoutMetadata: { productId: product.id },
      now: new Date(),
    }));

    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 2, revision: 1 });
    expect(await db.product.findUniqueOrThrow({ where: { id: historicalOrderBump.id } })).toMatchObject({ inventory: 0, revision: 1 });
    expect(await db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: transaction.id } }))
      .toMatchObject({ status: "released", items: null, releaseReason: "full_refund" });
  });
  it("reserves and releases the primary product and order bump atomically", async () => {
    const { db, vendor, product, suffix } = await createFixture(2);
    const bump = await db.product.create({
      data: {
        vendorId: vendor.id,
        name: `Inventory Bump ${suffix}`,
        slug: `inventory-bump-${suffix}`,
        priceCents: 300,
        inventory: 1,
      },
    });
    const transaction = await createReservedPaymentTransaction({
      vendorId: vendor.id,
      productId: product.id,
      expectedProductRevision: product.revision,
      additionalProducts: [{ productId: bump.id, expectedProductRevision: bump.revision }],
      transactionData: { ...transactionData(vendor.id, product.id, suffix), grossAmountCents: 1_500, netAmountCents: 1_500 },
    });

    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 1, revision: 1 });
    expect(await db.product.findUniqueOrThrow({ where: { id: bump.id } })).toMatchObject({ inventory: 0, revision: 1 });
    expect(await db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: transaction.id } })).toMatchObject({
      items: [{ productId: product.id, quantity: 1 }, { productId: bump.id, quantity: 1 }],
    });

    await failPendingCheckoutAndReleaseInventory({ vendorId: vendor.id, transactionId: transaction.id, reason: "provider_checkout_failed" });
    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 2, revision: 1 });
    expect(await db.product.findUniqueOrThrow({ where: { id: bump.id } })).toMatchObject({ inventory: 1, revision: 1 });
  });

  it("rejects a stale checkout snapshot without reserving stock", async () => {
    const { db, vendor, product, suffix } = await createFixture(2);
    await db.product.update({ where: { id: product.id }, data: { priceCents: 1_500, revision: { increment: 1 } } });
    await expect(createReservedPaymentTransaction({
      vendorId: vendor.id,
      productId: product.id,
      expectedProductRevision: product.revision,
      transactionData: transactionData(vendor.id, product.id, suffix),
    })).rejects.toBeInstanceOf(ProductChangedError);
    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 2, revision: 2, priceCents: 1_500 });
    expect(await db.paymentTransaction.count({ where: { vendorId: vendor.id } })).toBe(0);
  });

  it("B-2: stock-only writes keep every admission at the unchanged content revision valid", async () => {
    const { db, vendor, product, suffix } = await createFixture(2);
    const evidence: unknown[] = [];
    const reserve = (label: string) => createReservedPaymentTransaction({
      vendorId: vendor.id,
      productId: product.id,
      expectedProductRevision: product.revision,
      transactionData: transactionData(vendor.id, product.id, `${suffix}-${label}`),
      createCommerceOrder: async (_tx, _transaction, revisions) => { evidence.push(revisions); },
    });

    // Both buyers were admitted at the same revision; the first sale must not stale the second.
    const first = await reserve("a");
    await reserve("b");
    expect(evidence).toEqual([
      [{ vendorId: vendor.id, productId: product.id, revision: product.revision, quantity: 1, inventoryAfter: 1 }],
      [{ vendorId: vendor.id, productId: product.id, revision: product.revision, quantity: 1, inventoryAfter: 0 }],
    ]);
    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 0, revision: product.revision });
    // Sold out is still sold out, never a negative stock or a stale-content error.
    await expect(reserve("c")).rejects.toBeInstanceOf(InventoryUnavailableError);

    // Release restocks without moving the content revision; a price edit still does.
    await failPendingCheckoutAndReleaseInventory({ vendorId: vendor.id, transactionId: first.id, reason: "provider_checkout_failed" });
    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 1, revision: product.revision });
    await db.product.update({ where: { id: product.id }, data: { priceCents: 1_500, revision: { increment: 1 } } });
    await expect(reserve("d")).rejects.toBeInstanceOf(ProductChangedError);
    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 1, revision: product.revision + 1 });
    expect(await db.paymentTransaction.count({ where: { vendorId: vendor.id } })).toBe(2);
  });

  it("reserves stock atomically and commits a paid transaction only once", async () => {
    const { db, vendor, product, suffix } = await createFixture();
    const transaction = await createReservedPaymentTransaction({
      vendorId: vendor.id,
      productId: product.id,
      transactionData: transactionData(vendor.id, product.id, suffix),
    });

    const applyPaid = () => db.$transaction((tx) => applyPaymentInventoryTransition(tx, {
      transaction,
      eventType: "paid",
      trustedCheckoutMetadata: { productId: product.id },
      now: new Date(),
    }));
    await applyPaid();
    await applyPaid();

    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 1, revision: 1 });
    expect(await db.inventoryReservation.findUniqueOrThrow({
      where: { paymentTransactionId: transaction.id },
    })).toMatchObject({ status: "committed", quantity: 1 });
  });

  it("allows only one concurrent checkout to reserve the final unit", async () => {
    const { db, vendor, product, suffix } = await createFixture(1);
    const attempts = await Promise.allSettled([
      createReservedPaymentTransaction({
        vendorId: vendor.id,
        productId: product.id,
        transactionData: transactionData(vendor.id, product.id, `${suffix}-a`),
      }),
      createReservedPaymentTransaction({
        vendorId: vendor.id,
        productId: product.id,
        transactionData: transactionData(vendor.id, product.id, `${suffix}-b`),
      }),
    ]);

    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    const rejected = attempts.find((attempt) => attempt.status === "rejected");
    expect(rejected).toMatchObject({ status: "rejected", reason: expect.any(InventoryUnavailableError) });
    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 0, revision: 1 });
    expect(await db.inventoryReservation.count({ where: { productId: product.id } })).toBe(1);
  });

  it("allows only one concurrent transaction for the same checkout idempotency key", async () => {
    const { db, vendor, product, suffix } = await createFixture(2);
    const checkoutIdempotencyKey = `same-checkout-${suffix}`;
    const attempts = await Promise.allSettled([
      createReservedPaymentTransaction({
        vendorId: vendor.id,
        productId: product.id,
        checkoutIdempotencyKey,
        transactionData: transactionData(vendor.id, product.id, `${suffix}-a`, checkoutIdempotencyKey),
      }),
      createReservedPaymentTransaction({
        vendorId: vendor.id,
        productId: product.id,
        checkoutIdempotencyKey,
        transactionData: transactionData(vendor.id, product.id, `${suffix}-b`, checkoutIdempotencyKey),
      }),
    ]);

    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    const rejected = attempts.find((attempt) => attempt.status === "rejected");
    expect(rejected).toMatchObject({
      status: "rejected",
      reason: expect.any(CheckoutIdempotencyConflictError),
    });
    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 1, revision: 1 });
    expect(await db.paymentTransaction.count({ where: { vendorId: vendor.id, checkoutIdempotencyKey } })).toBe(1);
    expect(await db.inventoryReservation.count({ where: { productId: product.id } })).toBe(1);
  });

  it("releases stock once when checkout setup fails", async () => {
    const { db, vendor, product, suffix } = await createFixture();
    const transaction = await createReservedPaymentTransaction({
      vendorId: vendor.id,
      productId: product.id,
      transactionData: transactionData(vendor.id, product.id, suffix),
    });

    await failPendingCheckoutAndReleaseInventory({
      vendorId: vendor.id,
      transactionId: transaction.id,
      reason: "provider_checkout_failed",
    });
    await failPendingCheckoutAndReleaseInventory({
      vendorId: vendor.id,
      transactionId: transaction.id,
      reason: "provider_checkout_failed",
    });

    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 2, revision: 1 });
    expect(await db.paymentTransaction.findUniqueOrThrow({ where: { id: transaction.id } })).toMatchObject({ status: "failed" });
    expect(await db.inventoryReservation.findUniqueOrThrow({
      where: { paymentTransactionId: transaction.id },
    })).toMatchObject({ status: "released", releaseReason: "provider_checkout_failed" });
  });

  it("restocks only once after a full refund and ignores partial refunds", async () => {
    const { db, vendor, product, suffix } = await createFixture();
    const transaction = await createReservedPaymentTransaction({
      vendorId: vendor.id,
      productId: product.id,
      transactionData: transactionData(vendor.id, product.id, suffix),
    });

    await db.$transaction((tx) => applyPaymentInventoryTransition(tx, {
      transaction,
      eventType: "paid",
      trustedCheckoutMetadata: { productId: product.id },
      now: new Date(),
    }));
    await db.$transaction((tx) => applyPaymentInventoryTransition(tx, {
      transaction,
      eventType: "partially_refunded",
      trustedCheckoutMetadata: { productId: product.id },
      now: new Date(),
    }));
    await db.$transaction((tx) => applyPaymentInventoryTransition(tx, {
      transaction,
      eventType: "refunded",
      trustedCheckoutMetadata: { productId: product.id },
      now: new Date(),
    }));
    await db.$transaction((tx) => applyPaymentInventoryTransition(tx, {
      transaction,
      eventType: "refunded",
      trustedCheckoutMetadata: { productId: product.id },
      now: new Date(),
    }));

    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 2, revision: 1 });
    expect(await db.inventoryReservation.findUniqueOrThrow({
      where: { paymentTransactionId: transaction.id },
    })).toMatchObject({ status: "released", releaseReason: "full_refund" });
  });

  it("stops the expiry pass at its deadline and leaves the rest for the next run", async () => {
    const { db, vendor, product, suffix } = await createFixture(3);
    const createdAt = new Date("2026-07-22T00:00:00.000Z");
    const transactions = [];
    for (const lane of ["a", "b", "c"]) {
      transactions.push(await createReservedPaymentTransaction({
        vendorId: vendor.id,
        productId: product.id,
        transactionData: transactionData(vendor.id, product.id, `${suffix}-${lane}`),
        now: new Date(createdAt.getTime() + transactions.length),
      }));
    }
    const afterExpiry = new Date(createdAt.getTime() + INVENTORY_RESERVATION_TTL_MS + 1_000);
    // Synthetic monotonic clock: the deadline passes before the third row starts.
    const ticks = [0, 0, 10, EXPIRY_CLEANUP_DEADLINE_MS];
    const clock = () => ticks.shift() ?? EXPIRY_CLEANUP_DEADLINE_MS;
    const ours = { vendorId: vendor.id };

    const first = await releaseExpiredInventoryReservations(100, afterExpiry, { clock });
    expect(first).toMatchObject({ examined: 2, released: 2, deferred: expect.any(Number) });
    expect(first.deferred).toBeGreaterThanOrEqual(1);
    expect(await db.inventoryReservation.count({ where: { ...ours, status: "released" } })).toBe(2);
    expect(await db.inventoryReservation.count({ where: { ...ours, status: "reserved" } })).toBe(1);
    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 2 });

    // The next scheduled run picks up the deferred row.
    await releaseExpiredInventoryReservations(100, afterExpiry);
    expect(await db.inventoryReservation.count({ where: { ...ours, status: "released" } })).toBe(3);
    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 3 });
    expect(await db.paymentTransaction.count({ where: { ...ours, status: "expired" } })).toBe(3);
  });

  it("reads no further page and no further events once the deadline passed at a page's end (A17 recheck NIT-A)", async () => {
    // Expired long before any other file's rows, so these two are read first.
    const createdAt = new Date("2001-02-03T00:00:00.000Z");
    const rows = [];
    for (const lane of ["a", "b"]) {
      const { vendor, product, suffix } = await createFixture(1);
      rows.push(await createReservedPaymentTransaction({
        vendorId: vendor.id,
        productId: product.id,
        transactionData: transactionData(vendor.id, product.id, `${suffix}-${lane}`),
        now: new Date(createdAt.getTime() + rows.length),
      }));
    }
    const db = getDb();
    // The first row is only kept, so the pass still has its whole `limit`.
    await db.paymentTransaction.update({ where: { id: rows[0]!.id }, data: { metadata: { paymentManualReconciliation: { reason: "synthetic" } } } });
    const pages = vi.spyOn(db.inventoryReservation, "findMany");
    const events = vi.spyOn(db.webhookEvent, "findMany");
    const ticks = [0, 0];
    const clock = () => ticks.shift() ?? EXPIRY_CLEANUP_DEADLINE_MS;
    try {
      const run = await releaseExpiredInventoryReservations(1, new Date(createdAt.getTime() + INVENTORY_RESERVATION_TTL_MS + 1_000), { clock });
      expect(run).toEqual({ examined: 1, released: 0, committed: 0, held: 1, heldForPaidWebhook: 0, deferred: 0, holdBacklog: true });
      expect(pages).toHaveBeenCalledOnce();
      expect(events).not.toHaveBeenCalled();
    } finally {
      pages.mockRestore();
      events.mockRestore();
    }
    // The next run, with time left, reaches the second vendor's row.
    await releaseExpiredInventoryReservations(1, new Date(createdAt.getTime() + INVENTORY_RESERVATION_TTL_MS + 1_000));
    expect((await db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: rows[0]!.id } })).status).toBe("reserved");
    expect((await db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: rows[1]!.id } })).status).toBe("released");
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])("refuses limit %s before reading anything (A17 recheck NIT-B)", async (limit) => {
    const pages = vi.spyOn(getDb().inventoryReservation, "findMany");
    try {
      await expect(releaseExpiredInventoryReservations(limit)).rejects.toThrow(RangeError);
      expect(pages).not.toHaveBeenCalled();
    } finally {
      pages.mockRestore();
    }
  });

  it("decides manual-reconciliation holds without loading payment metadata, for two vendors at once (A17 recheck NIT-D)", async () => {
    const createdAt = new Date("2001-03-04T00:00:00.000Z");
    const now = new Date(createdAt.getTime() + INVENTORY_RESERVATION_TTL_MS + 1_000);
    const db = getDb();
    const checkout = async (metadata: Prisma.InputJsonValue | undefined) => {
      const { vendor, product, suffix } = await createFixture(1);
      const payment = await createReservedPaymentTransaction({
        vendorId: vendor.id, productId: product.id, transactionData: transactionData(vendor.id, product.id, suffix), now: createdAt,
      });
      if (metadata !== undefined) await db.paymentTransaction.update({ where: { id: payment.id }, data: { metadata } });
      return { paymentId: payment.id, productId: product.id };
    };
    const held = await checkout({ large: "x".repeat(2_000), paymentManualReconciliation: { reason: "synthetic" } });
    const plain = await checkout(undefined);
    // Not a hold object: the same answers as paymentHeldForManualReconciliation.
    const notHolds = [
      await checkout({ paymentManualReconciliation: null as unknown as Prisma.InputJsonValue }),
      await checkout({ paymentManualReconciliation: ["synthetic"] }),
      await checkout({ paymentManualReconciliation: "synthetic" }),
      await checkout([{ paymentManualReconciliation: { reason: "synthetic" } }]),
    ];
    const pages = vi.spyOn(db.inventoryReservation, "findMany");
    const transactions = vi.spyOn(db, "$transaction");
    try {
      const run = await releaseExpiredInventoryReservations(10, now);
      expect(run).toMatchObject({ examined: 6, released: 5, held: 1 });
      expect(JSON.stringify(pages.mock.calls[0]![0])).not.toContain("metadata");
      // The held row is decided with the page, without its own transaction.
      expect(transactions).toHaveBeenCalledTimes(5);
    } finally {
      pages.mockRestore();
      transactions.mockRestore();
    }
    const state = async (row: typeof held) => ({
      reservation: (await db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: row.paymentId } })).status,
      inventory: (await db.product.findUniqueOrThrow({ where: { id: row.productId } })).inventory,
    });
    expect(await state(held)).toEqual({ reservation: "reserved", inventory: 0 });
    for (const row of [plain, ...notHolds]) expect(await state(row)).toEqual({ reservation: "released", inventory: 1 });
  });

  it("gives each expiry row the smaller cleanup retry budget, not the buyer queue budget", async () => {
    const { db, vendor, product, suffix } = await createFixture(1);
    const createdAt = new Date("2026-07-23T00:00:00.000Z");
    await createReservedPaymentTransaction({
      vendorId: vendor.id,
      productId: product.id,
      transactionData: transactionData(vendor.id, product.id, suffix),
      now: createdAt,
    });
    const afterExpiry = new Date(createdAt.getTime() + INVENTORY_RESERVATION_TTL_MS + 1);
    const conflict = new Prisma.PrismaClientKnownRequestError("synthetic write conflict", { code: "P2034", clientVersion: "6.19.3" });
    const spy = vi.spyOn(db, "$transaction").mockRejectedValue(conflict);
    try {
      await expect(releaseExpiredInventoryReservations(1, afterExpiry)).rejects.toBe(conflict);
      expect(spy).toHaveBeenCalledTimes(EXPIRY_CLEANUP_RETRY.attempts);
    } finally {
      spy.mockRestore();
    }
    expect(EXPIRY_CLEANUP_RETRY.attempts).toBeLessThan(CHECKOUT_RESERVATION_RETRY.attempts);
    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 0 });
  });

  it("releases expired pending reservations without touching committed sales", async () => {
    const { db, vendor, product, suffix } = await createFixture();
    const createdAt = new Date("2026-07-21T00:00:00.000Z");
    const transaction = await createReservedPaymentTransaction({
      vendorId: vendor.id,
      productId: product.id,
      transactionData: transactionData(vendor.id, product.id, suffix),
      now: createdAt,
    });

    const result = await releaseExpiredInventoryReservations(
      100,
      new Date(createdAt.getTime() + INVENTORY_RESERVATION_TTL_MS + 1),
    );

    expect(result.released).toBeGreaterThanOrEqual(1);
    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 2, revision: 1 });
    expect(await db.paymentTransaction.findUniqueOrThrow({ where: { id: transaction.id } })).toMatchObject({ status: "expired" });
    expect(await db.inventoryReservation.findUniqueOrThrow({
      where: { paymentTransactionId: transaction.id },
    })).toMatchObject({ status: "released", releaseReason: "expired" });
  });
});

describe("inventory transaction retry (F-036 M1)", () => {
  it("retries a raw serialization failure (P2010 / 40001) like P2034 and releases exactly once", async () => {
    const { db, vendor, product, suffix } = await createFixture(1);
    const transaction = await createReservedPaymentTransaction({
      vendorId: vendor.id,
      productId: product.id,
      transactionData: transactionData(vendor.id, product.id, suffix),
    });
    const original = db.$transaction.bind(db);
    // The vendor `FOR SHARE` read surfaces a concurrent update as a raw-query error, not P2034.
    const spy = vi.spyOn(db, "$transaction").mockImplementationOnce(() => {
      throw new Prisma.PrismaClientKnownRequestError("could not serialize access due to concurrent update", {
        code: "P2010", clientVersion: "synthetic", meta: { code: "40001" },
      });
    }).mockImplementation(original as never);
    let attempts = 0;
    try {
      await failPendingCheckoutAndReleaseInventory({ vendorId: vendor.id, transactionId: transaction.id, reason: "provider_checkout_failed" });
      attempts = spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
    expect(attempts).toBe(2);
    expect(await db.paymentTransaction.findUniqueOrThrow({ where: { id: transaction.id } })).toMatchObject({ status: "failed" });
    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ inventory: 1 });
  });
});