-- A22-06 review NIT-2: validate the CHECKs that 20261229110000 added NOT VALID.
-- Every existing row passes them (NULL, the defaults, or rows the new code wrote).
-- VALIDATE only holds SHARE UPDATE EXCLUSIVE: reads and writes go on while it scans.
-- A separate migration, so the ACCESS EXCLUSIVE lock of 20261229110000 is not held during the scans.
DO $$
BEGIN
  -- Transaction-scoped: bounds every lock wait below.
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
END
$$;

ALTER TABLE "Settlement" VALIDATE CONSTRAINT "Settlement_coursePromoterPayer_check";
ALTER TABLE "CourseCommissionLedgerEntry" VALIDATE CONSTRAINT "CourseCommissionLedgerEntry_settlementMonthKey_check";
ALTER TABLE "CourseCommissionLedgerEntry" VALIDATE CONSTRAINT "CourseCommissionLedgerEntry_amount_direction_valid";
ALTER TABLE "CoursePayout" VALIDATE CONSTRAINT "CoursePayout_role_payer_check";
ALTER TABLE "CoursePayout" VALIDATE CONSTRAINT "CoursePayout_outcome_payer_check";
ALTER TABLE "CoursePayout" VALIDATE CONSTRAINT "CoursePayout_voidSettlementMonthKey_check";
