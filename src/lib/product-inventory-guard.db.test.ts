import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Prisma } from "@prisma/client";
import { afterEach, describe, expect, it } from "vitest";

import { getDb } from "@/lib/db";
import {
  createReservedPaymentTransaction,
  INVENTORY_RESERVATION_TTL_MS,
  InventoryUnavailableError,
  isProductInventoryCheckViolation,
  PRODUCT_INVENTORY_NONNEGATIVE_CHECK,
  reacquireReleasedCheckoutInventory,
  releaseExpiredInventoryReservations,
} from "@/lib/inventory-reservations";
import { classifyPaymentWebhookFailure } from "@/lib/payment-webhook-errors";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";

/**
 * A8-04 against PostgreSQL: `Product.inventory` can never be negative.
 *
 * - The CHECK exists, is validated, and refuses a negative value from a model
 *   query and from raw SQL.
 * - The migration's own SQL (read from the file, run unchanged inside a
 *   transaction that is always rolled back) resets negative rows to 0 and
 *   writes one AuditLog row per product, with the units still held by
 *   committed and reserved reservations.
 * - Concurrent buyers never drive stock below 0.
 * - If the CHECK ever fires on a stock decrement, each path gets its own
 *   handled error (checkout and recovery: sold out; late paid re-acquire: the
 *   classified `inventory_conflict` rollback), never a raw database error.
 *   The CHECK cannot fire on the guarded decrements by themselves, so a
 *   test-only trigger bound to one synthetic product forces it.
 *
 * DB test files run one at a time; every assertion is limited to this file's
 * synthetic vendors.
 */
const MIGRATIONS = path.resolve(__dirname, "../../prisma/migrations");
const read = (name: string) => readFileSync(path.join(MIGRATIONS, name, "migration.sql"), "utf8");
const FIX_MIGRATION = read("20261209102000_product_inventory_nonnegative");
const VALIDATE_MIGRATION = read("20261209102100_product_inventory_nonnegative_validate");
/** Statements of a migration file, comments removed. */
const statements = (sql: string) => sql.split(/\r?\n/u)
  .filter((line) => !line.trim().startsWith("--"))
  .join("\n")
  .split(/;\s*(?:\n|$)/u)
  .map((statement) => statement.trim())
  .filter(Boolean);

const db = getDb();
const vendorIds: string[] = [];

afterEach(async () => {
  await db.auditLog.deleteMany({ where: { vendorId: { in: vendorIds } } });
  for (const vendorId of vendorIds.splice(0)) {
    await db.vendor.delete({ where: { id: vendorId } }).catch(() => undefined);
  }
});

async function tenant(label: string, inventory: number) {
  const key = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `庫存 ${label}`, slug: `inventory-guard-${key}`, email: `inventory-guard-${key}@example.test` } });
  vendorIds.push(vendor.id);
  const product = await db.product.create({
    data: { vendorId: vendor.id, name: "合成商品", slug: `inventory-guard-product-${key}`, priceCents: 1_000, currency: "TWD", inventory, isActive: true, fulfillmentTypeConfirmed: true },
  });
  return { vendor, product };
}

function reserve(t: Awaited<ReturnType<typeof tenant>>, now = new Date()) {
  const orderNumber = `GUARD-${randomUUID()}`;
  return createReservedPaymentTransaction({
    vendorId: t.vendor.id,
    productId: t.product.id,
    now,
    transactionData: {
      vendorId: t.vendor.id, providerName: "demo", orderNumber, paymentMode: "platform",
      grossAmountCents: 1_000, netAmountCents: 1_000, currency: "TWD", status: "pending",
      metadata: { productId: t.product.id },
    },
  });
}

async function stock(productId: string) {
  return (await db.product.findUniqueOrThrow({ where: { id: productId }, select: { inventory: true } })).inventory;
}

/** Test-only trigger: any decrement of this one product is turned into -1, so the CHECK fires. */
async function withForcedNegativeStock<T>(productId: string, work: () => Promise<T>) {
  const suffix = randomUUID().replaceAll("-", "");
  const fn = `a8_04_force_negative_${suffix}`;
  await db.$executeRawUnsafe(`CREATE FUNCTION "${fn}"() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW."id" = '${productId.replaceAll("'", "''")}' AND NEW."inventory" < OLD."inventory" THEN NEW."inventory" := -1; END IF;
      RETURN NEW;
    END $$`);
  await db.$executeRawUnsafe(`CREATE TRIGGER "${fn}" BEFORE UPDATE OF "inventory" ON "Product" FOR EACH ROW EXECUTE FUNCTION "${fn}"()`);
  try {
    return await work();
  } finally {
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${fn}" ON "Product"`);
    await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "${fn}"()`);
  }
}

describe("A8-04 Product.inventory CHECK", () => {
  it("exists, is validated, and refuses a negative value from a model query and from raw SQL", async () => {
    const constraint = await db.$queryRaw<Array<{ convalidated: boolean; definition: string }>>`
      SELECT "convalidated", pg_get_constraintdef("oid") AS "definition"
        FROM "pg_constraint"
       WHERE "conrelid" = '"Product"'::regclass AND "conname" = ${PRODUCT_INVENTORY_NONNEGATIVE_CHECK}`;
    expect(constraint).toEqual([{ convalidated: true, definition: "CHECK ((inventory >= 0))" }]);

    const t = await tenant("check", 1);
    const modelError = await db.product.update({ where: { id: t.product.id }, data: { inventory: { decrement: 2 } } }).catch((error: unknown) => error);
    expect(isProductInventoryCheckViolation(modelError)).toBe(true);
    const createError = await db.product.create({
      data: { vendorId: t.vendor.id, name: "負庫存", slug: `negative-${randomUUID()}`, priceCents: 1, inventory: -1 },
    }).catch((error: unknown) => error);
    expect(isProductInventoryCheckViolation(createError)).toBe(true);
    const rawError = await db.$executeRaw`UPDATE "Product" SET "inventory" = -1 WHERE "id" = ${t.product.id}`.catch((error: unknown) => error);
    expect(rawError).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(isProductInventoryCheckViolation(rawError)).toBe(true);
    expect(await stock(t.product.id)).toBe(1);
    // Zero is a valid stock.
    await db.product.update({ where: { id: t.product.id }, data: { inventory: 0 } });
    expect(await stock(t.product.id)).toBe(0);
    // Other errors are not mistaken for the CHECK.
    expect(isProductInventoryCheckViolation(new Error(PRODUCT_INVENTORY_NONNEGATIVE_CHECK))).toBe(false);
  });

  it("the migration SQL resets negative stock to 0 with one audit row per product (held units included) and leaves other rows alone", async () => {
    const a = await tenant("fix-a", 4);
    const b = await tenant("fix-b", 0);
    const fixStatements = statements(FIX_MIGRATION);
    const validateStatements = statements(VALIDATE_MIGRATION);
    expect(fixStatements.some((statement) => statement.includes("NOT VALID"))).toBe(true);
    expect(validateStatements.filter((statement) => statement.startsWith("ALTER TABLE"))).toEqual([
      `ALTER TABLE "Product" VALIDATE CONSTRAINT "${PRODUCT_INVENTORY_NONNEGATIVE_CHECK}"`,
    ]);

    class Rollback extends Error {}
    const outcome = await db.$transaction(async (tx) => {
      // Back to the state before the migration, with two oversold products.
      await tx.$executeRawUnsafe(`ALTER TABLE "Product" DROP CONSTRAINT "${PRODUCT_INVENTORY_NONNEGATIVE_CHECK}"`);
      const negativeA = await tx.product.create({ data: { vendorId: a.vendor.id, name: "超賣 A", slug: `fix-a-${randomUUID()}`, priceCents: 1, inventory: -3, revision: 7 } });
      const negativeB = await tx.product.create({ data: { vendorId: b.vendor.id, name: "超賣 B", slug: `fix-b-${randomUUID()}`, priceCents: 1, inventory: -1 } });
      // Units still held for negativeA: committed 2 (legacy, no snapshot) + 1
      // (in a two-product snapshot), reserved 4; released and other-product
      // units are not counted.
      const hold = async (status: string, productId: string, quantity: number, items?: Prisma.InputJsonValue) => {
        const transaction = await tx.paymentTransaction.create({ data: {
          vendorId: a.vendor.id, providerName: "demo", orderNumber: `FIX-${randomUUID()}`, paymentMode: "platform",
          grossAmountCents: 1, netAmountCents: 1, currency: "TWD", status: status === "committed" ? "paid" : "pending",
        } });
        await tx.inventoryReservation.create({ data: {
          vendorId: a.vendor.id, productId, paymentTransactionId: transaction.id, quantity, status,
          expiresAt: new Date(Date.now() + 60_000), ...(items === undefined ? {} : { items }),
          ...(status === "released" ? { releasedAt: new Date(), releaseReason: "expired" } : {}),
        } });
      };
      await hold("committed", negativeA.id, 2);
      await hold("committed", a.product.id, 5, [{ productId: a.product.id, quantity: 5 }, { productId: negativeA.id, quantity: 1 }]);
      await hold("reserved", negativeA.id, 4, [{ productId: negativeA.id, quantity: 4 }]);
      await hold("released", negativeA.id, 9);
      await hold("committed", a.product.id, 3);

      for (const statement of [...fixStatements, ...validateStatements]) await tx.$executeRawUnsafe(statement);

      const products = await tx.product.findMany({
        where: { id: { in: [a.product.id, b.product.id, negativeA.id, negativeB.id] } },
        select: { id: true, inventory: true, revision: true },
      });
      const audits = await tx.auditLog.findMany({
        where: { action: "product_inventory_negative_reset", vendorId: { in: [a.vendor.id, b.vendor.id] } },
        select: { vendorId: true, targetType: true, targetId: true, actorLabel: true, before: true, after: true },
      });
      const [constraint] = await tx.$queryRaw<Array<{ convalidated: boolean }>>`
        SELECT "convalidated" FROM "pg_constraint"
         WHERE "conrelid" = '"Product"'::regclass AND "conname" = ${PRODUCT_INVENTORY_NONNEGATIVE_CHECK}`;
      throw Object.assign(new Rollback(), { result: { products, audits, constraint, ids: { negativeA: negativeA.id, negativeB: negativeB.id } } });
    }, { timeout: 20_000 }).catch((error: unknown) => {
      if (error instanceof Rollback) return (error as Rollback & { result: unknown }).result;
      throw error;
    }) as {
      products: Array<{ id: string; inventory: number; revision: number }>;
      audits: Array<{ vendorId: string | null; targetType: string; targetId: string | null; actorLabel: string | null; before: unknown; after: unknown }>;
      constraint: { convalidated: boolean };
      ids: { negativeA: string; negativeB: string };
    };

    const byId = new Map(outcome.products.map((product) => [product.id, product]));
    expect(byId.get(outcome.ids.negativeA)).toMatchObject({ inventory: 0, revision: 7 });
    expect(byId.get(outcome.ids.negativeB)).toMatchObject({ inventory: 0 });
    expect(byId.get(a.product.id)).toMatchObject({ inventory: 4 });
    expect(byId.get(b.product.id)).toMatchObject({ inventory: 0 });
    expect(outcome.audits.sort((left, right) => String(left.targetId).localeCompare(String(right.targetId)))).toEqual([
      { vendorId: a.vendor.id, targetType: "Product", targetId: outcome.ids.negativeA, actorLabel: "migration:20261209102000", before: { inventory: -3, committedReservationUnits: 3, heldReservationUnits: 4 }, after: { inventory: 0 } },
      { vendorId: b.vendor.id, targetType: "Product", targetId: outcome.ids.negativeB, actorLabel: "migration:20261209102000", before: { inventory: -1, committedReservationUnits: 0, heldReservationUnits: 0 }, after: { inventory: 0 } },
    ].sort((left, right) => left.targetId.localeCompare(right.targetId)));
    expect(outcome.constraint).toEqual({ convalidated: true });

    // Everything above was rolled back: the constraint is still there and validated.
    const [after] = await db.$queryRaw<Array<{ convalidated: boolean }>>`
      SELECT "convalidated" FROM "pg_constraint"
       WHERE "conrelid" = '"Product"'::regclass AND "conname" = ${PRODUCT_INVENTORY_NONNEGATIVE_CHECK}`;
    expect(after).toEqual({ convalidated: true });
    expect(await db.auditLog.count({ where: { action: "product_inventory_negative_reset", vendorId: { in: [a.vendor.id, b.vendor.id] } } })).toBe(0);
  });

  it("twelve concurrent checkouts for three units: three reserve, nine are sold out, stock ends at 0 and never below", async () => {
    const t = await tenant("race", 3);
    const results = await Promise.allSettled(Array.from({ length: 12 }, () => reserve(t)));

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(3);
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(rejected).toHaveLength(9);
    expect(rejected.every((result) => result.reason instanceof InventoryUnavailableError)).toBe(true);
    expect(await stock(t.product.id)).toBe(0);
    expect(await db.inventoryReservation.count({ where: { vendorId: t.vendor.id, status: "reserved" } })).toBe(3);
  });
});

describe("A8-04 a CHECK violation on a stock decrement is a handled error", () => {
  it("checkout gets InventoryUnavailableError (the route's 409 sold out), and nothing is written", async () => {
    const t = await tenant("checkout-violation", 2);

    const error = await withForcedNegativeStock(t.product.id, () => reserve(t).catch((caught: unknown) => caught));

    expect(error).toBeInstanceOf(InventoryUnavailableError);
    expect(await stock(t.product.id)).toBe(2);
    expect(await db.paymentTransaction.count({ where: { vendorId: t.vendor.id } })).toBe(0);
    expect(await db.inventoryReservation.count({ where: { vendorId: t.vendor.id } })).toBe(0);
  });

  it("checkout recovery's re-acquire gets InventoryUnavailableError and its transaction rolls back", async () => {
    const t = await tenant("recovery-violation", 2);
    const transaction = await reserve(t, new Date(Date.now() - INVENTORY_RESERVATION_TTL_MS - 60_000));
    await releaseExpiredInventoryReservations(500, new Date());
    expect(await stock(t.product.id)).toBe(2);

    const error = await withForcedNegativeStock(t.product.id, () => db.$transaction(
      (tx) => reacquireReleasedCheckoutInventory(tx, { vendorId: t.vendor.id, transactionId: transaction.id, productId: t.product.id }),
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ).catch((caught: unknown) => caught));

    expect(error).toBeInstanceOf(InventoryUnavailableError);
    expect(await stock(t.product.id)).toBe(2);
    expect(await db.inventoryReservation.findUniqueOrThrow({ where: { paymentTransactionId: transaction.id } }))
      .toMatchObject({ status: "released", releaseReason: "expired" });
  });

  it("a late paid re-acquire rolls back with the classified inventory_conflict failure, not a raw database error", async () => {
    const t = await tenant("paid-violation", 2);
    const transaction = await reserve(t, new Date(Date.now() - INVENTORY_RESERVATION_TTL_MS - 60_000));
    await releaseExpiredInventoryReservations(500, new Date());
    const tradeNo = `TRADE-${randomUUID().slice(0, 12)}`;

    const error = await withForcedNegativeStock(t.product.id, () => processPaymentWebhook(PaymentWebhookPayload.parse({
      provider: "demo", eventId: `${tradeNo}:1`, eventType: "paid", vendorId: t.vendor.id, orderNumber: transaction.orderNumber,
      providerTradeNo: tradeNo, grossAmountCents: 1_000, currency: "TWD",
    })).catch((caught: unknown) => caught));

    expect(error).toBeInstanceOf(Error);
    expect(isProductInventoryCheckViolation(error)).toBe(false);
    expect(classifyPaymentWebhookFailure(error)).toBe("inventory_conflict");
    expect(await stock(t.product.id)).toBe(2);
    expect(await db.paymentTransaction.findUniqueOrThrow({ where: { id: transaction.id } })).toMatchObject({ status: "expired" });
  });
});
