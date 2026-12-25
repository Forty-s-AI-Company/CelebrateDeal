-- A21-04: a payout item the bank returned can be cancelled and its settlement
-- paid again through a new batch. Widens two CHECK constraints of
-- 20261103090100_ledger_integrity_constraints by exactly one value and adds one
-- guard; no row is read or changed.
--
--   * PayoutBatch_status_check, PayoutItem_status_check: the former values plus
--     'cancelled'. An item is cancelled only from 'failed'; a batch is cancelled
--     when every item of it is (src/lib/payout-state.ts).
--   * PayoutItem_cancelled_released_check: a cancelled item no longer holds its
--     settlement. PayoutItem_vendorId_settlementId_key (one item per settlement
--     when "settlementId" is set) therefore keeps guaranteeing at most one live
--     item per settlement; the cancelled item names its former settlement in
--     "failReason".
--
-- NOT VALID: existing rows are not scanned here (they satisfy the narrower
-- constraints being replaced); 20261225100100 validates in its own transaction.
-- DROP ... IF EXISTS makes a second run end in the same state. Locks: ACCESS
-- EXCLUSIVE on PayoutBatch, then PayoutItem (the order createPayoutBatchAction
-- writes them), catalog-only, waits bounded to 5 s.
DO $$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
END
$$;

ALTER TABLE "PayoutBatch"
  DROP CONSTRAINT IF EXISTS "PayoutBatch_status_check",
  ADD CONSTRAINT "PayoutBatch_status_check"
    CHECK ("status" IN ('draft', 'exported', 'retrying', 'failed', 'completed', 'cancelled')) NOT VALID;

ALTER TABLE "PayoutItem"
  DROP CONSTRAINT IF EXISTS "PayoutItem_status_check",
  DROP CONSTRAINT IF EXISTS "PayoutItem_cancelled_released_check",
  ADD CONSTRAINT "PayoutItem_status_check"
    CHECK ("status" IN ('pending', 'paid', 'failed', 'retrying', 'cancelled')) NOT VALID,
  ADD CONSTRAINT "PayoutItem_cancelled_released_check"
    CHECK ("status" <> 'cancelled' OR "settlementId" IS NULL) NOT VALID;
