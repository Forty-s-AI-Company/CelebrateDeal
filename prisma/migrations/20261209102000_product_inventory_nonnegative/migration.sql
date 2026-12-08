-- A8-04: Product.inventory may never be negative.
--
-- Every stock writer already guards the value in application code (checkout,
-- late paid re-acquire and recovery decrement only with `inventory >= qty`;
-- the release path only increments; merchant edits accept 0 or more). This
-- CHECK makes the database refuse a negative value from any future or
-- out-of-band writer as well. The column is NOT NULL (default 0), so there is
-- no NULL case.
--
-- Order inside this file (one implicit transaction, see
-- docs/operations/prisma-migration-guards-runbook.md section 6):
-- 1. ADD CONSTRAINT ... NOT VALID first. It does not check existing rows but
--    takes ACCESS EXCLUSIVE on "Product" until this file commits, so no other
--    writer can create a new negative row while the fix below runs, and every
--    write after the commit is checked at once.
-- 2. Rows that are already negative (older data, staging) are set to 0. The
--    stock count is not a ledger: payments, orders, refunds and commissions
--    keep their own amounts and are not touched. 0 means "sold out", the
--    conservative reading of an oversold product: nothing more is sold until
--    the merchant enters a new stock count. Leaving a negative value instead
--    would make the later restock of a refunded or released reservation
--    (`inventory + qty`, still below 0) violate the CHECK and roll that
--    refund or expiry back, so the fix is required.
--    Each changed row first gets an AuditLog entry with the old and the new
--    value (no buyer data). `revision` (the product content version) is
--    not moved: stock writes never move it (B-2).
--    The entry also records how many units of the product are still held by
--    reservations: `committedReservationUnits` (paid and delivered) and
--    `heldReservationUnits` (still `reserved`). Those units are added back to
--    stock when that order is later refunded or its hold is released, even
--    though they were already counted in the negative value reset here. The
--    merchant re-checks the stock count after those refunds are processed
--    (runbook section 9). Units are read from the item snapshot (`items`), or
--    from productId/quantity for legacy reservations without one. A malformed
--    snapshot (an object or string instead of an array) is also estimated from
--    productId/quantity here, where the application would reject it; the
--    numbers are audit reference only and change nothing.
--    "Product" is scanned twice while ACCESS EXCLUSIVE is held (the INSERT
--    below and the UPDATE; "inventory" has no index). The table is small;
--    deploy off-peak (runbook section 9).
-- 3. The scan that validates existing rows is the separate migration
--    20261209102100_product_inventory_nonnegative_validate, which only takes
--    SHARE UPDATE EXCLUSIVE.
SELECT pg_catalog.set_config('lock_timeout', '5s', true);

ALTER TABLE "Product"
  ADD CONSTRAINT "Product_inventory_nonnegative_check"
  CHECK ("inventory" >= 0) NOT VALID;

WITH "negative" AS (
  SELECT "id", "vendorId", "inventory"
    FROM "Product"
   WHERE "inventory" < 0
), "reservationUnits" AS (
  SELECT r."vendorId", r."status", r."productId", r."quantity"::numeric AS "units"
    FROM "InventoryReservation" r
   WHERE r."status" IN ('committed', 'reserved')
     AND (r."items" IS NULL OR jsonb_typeof(r."items") <> 'array')
     AND r."vendorId" IN (SELECT "vendorId" FROM "negative")
  UNION ALL
  SELECT r."vendorId", r."status", item ->> 'productId',
         CASE WHEN jsonb_typeof(item -> 'quantity') = 'number' THEN (item ->> 'quantity')::numeric END
    FROM "InventoryReservation" r
   CROSS JOIN LATERAL jsonb_array_elements(
     CASE WHEN jsonb_typeof(r."items") = 'array' THEN r."items" ELSE '[]'::jsonb END
   ) AS item
   WHERE r."status" IN ('committed', 'reserved')
     AND r."vendorId" IN (SELECT "vendorId" FROM "negative")
)
INSERT INTO "AuditLog" ("id", "vendorId", "actorLabel", "action", "targetType", "targetId", "before", "after", "createdAt")
SELECT 'mig_' || replace(gen_random_uuid()::text, '-', ''),
       n."vendorId",
       'migration:20261209102000',
       'product_inventory_negative_reset',
       'Product',
       n."id",
       jsonb_build_object(
         'inventory', n."inventory",
         'committedReservationUnits', COALESCE((
           SELECT sum(u."units") FROM "reservationUnits" u
            WHERE u."vendorId" = n."vendorId" AND u."productId" = n."id" AND u."status" = 'committed'
         ), 0),
         'heldReservationUnits', COALESCE((
           SELECT sum(u."units") FROM "reservationUnits" u
            WHERE u."vendorId" = n."vendorId" AND u."productId" = n."id" AND u."status" = 'reserved'
         ), 0)
       ),
       jsonb_build_object('inventory', 0),
       CURRENT_TIMESTAMP
  FROM "negative" n;

UPDATE "Product"
   SET "inventory" = 0,
       "updatedAt" = CURRENT_TIMESTAMP
 WHERE "inventory" < 0;
