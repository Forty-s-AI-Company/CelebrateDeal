-- A8-04: validate Product_inventory_nonnegative_check, added NOT VALID by
-- 20261209100000_product_inventory_nonnegative after that migration reset
-- every negative row to 0 under the same ACCESS EXCLUSIVE lock.
--
-- Separate migration so the scan runs in its own transaction under SHARE
-- UPDATE EXCLUSIVE only (reads and writes continue). Rows written since the
-- previous migration were already checked on write, so this cannot fail on
-- data.
SELECT pg_catalog.set_config('lock_timeout', '5s', true);

ALTER TABLE "Product" VALIDATE CONSTRAINT "Product_inventory_nonnegative_check";
