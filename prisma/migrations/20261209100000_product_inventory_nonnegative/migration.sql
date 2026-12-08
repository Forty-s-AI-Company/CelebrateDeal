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
-- 1. ADD CONSTRAINT ... NOT VALID first. It does not scan the table but takes
--    ACCESS EXCLUSIVE on "Product" until this file commits, so no other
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
--    value only (no buyer data). `revision` (the product content version) is
--    not moved: stock writes never move it (B-2).
-- 3. The scan that validates existing rows is the separate migration
--    20261209100100_product_inventory_nonnegative_validate, which only takes
--    SHARE UPDATE EXCLUSIVE.
SELECT pg_catalog.set_config('lock_timeout', '5s', true);

ALTER TABLE "Product"
  ADD CONSTRAINT "Product_inventory_nonnegative_check"
  CHECK ("inventory" >= 0) NOT VALID;

INSERT INTO "AuditLog" ("id", "vendorId", "actorLabel", "action", "targetType", "targetId", "before", "after", "createdAt")
SELECT 'mig_' || replace(gen_random_uuid()::text, '-', ''),
       "vendorId",
       'migration:20261209100000',
       'product_inventory_negative_reset',
       'Product',
       "id",
       jsonb_build_object('inventory', "inventory"),
       jsonb_build_object('inventory', 0),
       CURRENT_TIMESTAMP
  FROM "Product"
 WHERE "inventory" < 0;

UPDATE "Product"
   SET "inventory" = 0,
       "updatedAt" = CURRENT_TIMESTAMP
 WHERE "inventory" < 0;
