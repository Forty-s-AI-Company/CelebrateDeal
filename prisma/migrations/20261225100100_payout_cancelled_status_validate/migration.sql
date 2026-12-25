-- A21-04: validate the constraints 20261225100000_payout_cancelled_status added
-- NOT VALID. Separate file because Prisma runs each migration file as one
-- transaction: the scans here hold only SHARE UPDATE EXCLUSIVE and do not block
-- reads or writes. Validating a validated constraint is a no-op, so a second
-- run is safe.
DO $$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
END
$$;

ALTER TABLE "PayoutBatch" VALIDATE CONSTRAINT "PayoutBatch_status_check";
ALTER TABLE "PayoutItem" VALIDATE CONSTRAINT "PayoutItem_status_check";
ALTER TABLE "PayoutItem" VALIDATE CONSTRAINT "PayoutItem_cancelled_released_check";
