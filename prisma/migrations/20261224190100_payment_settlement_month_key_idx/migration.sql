-- A20-11: PaymentTransaction."settlementMonthKey" (20261224190000) names the
-- month that settles a payment booked after its own month was locked. Every
-- settlement read is now (settlementMonthPaymentWhere):
--   "settlementMonthKey" = $month
--   OR ("settlementMonthKey" IS NULL AND "occurredAt" >= $start AND "occurredAt" < $end)
-- PostgreSQL can use the (vendorId, occurredAt) index for such an OR only when
-- the first branch has an index as well; without one it read every payment of
-- the vendor. The settlements pages also list the months that hold late
-- payments. Only late payments are in this index, so it stays tiny.
--
-- Forward-only and additive: one partial b-tree index. PaymentTransaction is a
-- hot table (docs/production-database-runbook.md §5.3), so it is built
-- CONCURRENTLY and this file holds this single statement and nothing else,
-- same as 20261216110000; lock_timeout comes from the deploy session.
-- A failed build leaves an INVALID index of this name: drop it first
-- (DROP INDEX CONCURRENTLY IF EXISTS "PaymentTransaction_vendorId_settlementMonthKey_late_idx";)
-- before `migrate resolve --rolled-back` and the retry (runbook §5.2, step 3).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "PaymentTransaction_vendorId_settlementMonthKey_late_idx"
  ON "PaymentTransaction" ("vendorId", "settlementMonthKey")
  WHERE "settlementMonthKey" IS NOT NULL;
