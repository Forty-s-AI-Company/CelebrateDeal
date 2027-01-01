-- A22-02: when the monthly e-mail limit of the vendor's plan first held the
-- current step of a delayed-step run (an e-mail-only sequence or automation
-- step of a vendor that used its whole month). The worker then skips that
-- step only 7 days after this time, not 24 hours after the step's own time;
-- it is cleared once the step runs or is skipped, or the run moves on. NULL
-- for every other run, which keeps the 24-hour rule.
--
-- Forward-only and additive: one nullable column without a default, so
-- PostgreSQL only changes the catalog (no table rewrite, no scan). No row
-- changes. Older code never reads or writes it.
DO $$
BEGIN
  -- Transaction-scoped: bounds the ALTER TABLE lock wait.
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
END
$$;

ALTER TABLE "DelayedStepRun" ADD COLUMN "monthlyLimitHeldAt" TIMESTAMP(3);
