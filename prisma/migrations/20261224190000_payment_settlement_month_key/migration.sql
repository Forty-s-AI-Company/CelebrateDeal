-- A20-11: the settlement month of a buyer payment that was booked after its
-- own month was already locked.
--
-- A monthly settlement read its payments by occurredAt only, and a month is
-- locked once. A payment made in a month but booked after that month's lock
-- (late provider callback, pending reconciliation, manual reconciliation,
-- admin replay) was therefore in no settlement, and the merchant was never
-- paid it. Such a payment now stores the first open month here; NULL keeps
-- meaning "the UTC month of occurredAt", which is right for every other row.
--
-- Forward-only and additive: one nullable column without a default, so
-- PostgreSQL only changes the catalog (no table rewrite, no scan). The CHECK
-- is NOT VALID: every new write is checked, and existing rows, all NULL, are
-- not scanned under the ACCESS EXCLUSIVE lock. No row changes.
DO $$
BEGIN
  -- Transaction-scoped: bounds the ALTER TABLE lock wait.
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
END
$$;

ALTER TABLE "PaymentTransaction"
  ADD COLUMN "settlementMonthKey" TEXT,
  ADD CONSTRAINT "PaymentTransaction_settlementMonthKey_check"
    CHECK ("settlementMonthKey" IS NULL OR "settlementMonthKey" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$') NOT VALID;
