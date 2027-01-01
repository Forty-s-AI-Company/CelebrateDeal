-- A22-06: the platform pays the students' course shares and takes them from
-- the merchant's monthly payout. Until now the settlement paid the merchant the
-- whole course income and CoursePayout asked platform finance to pay the
-- teacher and the student again.
--
-- - Settlement."coursePromoterShareCents": what the month took from (or, when
--   negative, gave back to) the merchant. 0 for every existing row: they took
--   nothing. "coursePromoterPayer": who pays the shares accrued in the month.
-- - CourseCommissionLedgerEntry."settlementMonthKey": the month that settles a
--   refund, lost dispute or void. NULL keeps meaning the payment's month.
-- - CoursePayout: role, payer and the month a void row is given back in. NULL
--   marks rows of older code; the platform never pays those.
--
-- Forward-only. No row is rewritten or deleted: nullable columns, one constant
-- default, CHECKs that every existing row passes (NOT VALID, so they are not
-- scanned under the lock) and an index on the small course ledger. The ledger
-- amount CHECK only gets wider: a lost dispute may find nothing left to reverse
-- (0), as the affiliate ledger allows.
DO $$
BEGIN
  -- Transaction-scoped: bounds every lock wait below.
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
END
$$;

ALTER TABLE "Settlement"
  ADD COLUMN "coursePromoterShareCents" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "coursePromoterPayer" TEXT,
  ADD CONSTRAINT "Settlement_coursePromoterPayer_check"
    CHECK ("coursePromoterPayer" IS NULL OR "coursePromoterPayer" IN ('platform', 'merchant')) NOT VALID;

ALTER TABLE "CourseCommissionLedgerEntry"
  ADD COLUMN "settlementMonthKey" TEXT,
  ADD CONSTRAINT "CourseCommissionLedgerEntry_settlementMonthKey_check"
    CHECK ("settlementMonthKey" IS NULL OR "settlementMonthKey" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$') NOT VALID,
  DROP CONSTRAINT "CourseCommissionLedgerEntry_amount_direction_valid",
  ADD CONSTRAINT "CourseCommissionLedgerEntry_amount_direction_valid" CHECK (
    ("entryType" = 'opening_balance')
    OR ("entryType" = 'accrual' AND "amountCents" > 0)
    OR ("entryType" IN ('refund', 'reversal') AND "amountCents" < 0)
    OR ("entryType" = 'dispute_lost' AND "amountCents" <= 0)
    OR ("entryType" IN ('dispute_opened', 'dispute_released') AND "amountCents" = 0)
  ) NOT VALID;

CREATE INDEX "CourseCommissionLedger_v_settlement_month_idx"
  ON "CourseCommissionLedgerEntry"("vendorId", "settlementMonthKey");

ALTER TABLE "CoursePayout"
  ADD COLUMN "recipientRole" TEXT,
  ADD COLUMN "payer" TEXT,
  ADD COLUMN "voidSettlementMonthKey" TEXT,
  ADD CONSTRAINT "CoursePayout_role_payer_check" CHECK (
    ("recipientRole" IS NULL AND "payer" IS NULL)
    OR ("recipientRole" IS NOT NULL AND "payer" IS NOT NULL AND (
      ("recipientRole" = 'content_owner' AND "payer" = 'settlement')
      OR ("recipientRole" = 'promoter' AND "payer" IN ('platform', 'merchant'))
    ))
  ) NOT VALID,
  -- The platform pays students only: a teacher's or a merchant-paid row never gets an outcome here.
  ADD CONSTRAINT "CoursePayout_outcome_payer_check"
    CHECK ("payer" IS NULL OR "payer" = 'platform' OR "status" = 'pending') NOT VALID,
  ADD CONSTRAINT "CoursePayout_voidSettlementMonthKey_check" CHECK (
    "voidSettlementMonthKey" IS NULL
    OR ("status" = 'void' AND "voidSettlementMonthKey" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
  ) NOT VALID;

-- One member can teach one course and promote another in the same month.
DROP INDEX "CoursePayout_vendorId_recipientMembershipId_monthKey_key";
CREATE UNIQUE INDEX "CoursePayout_recipient_month_role_payer_key"
  ON "CoursePayout"("vendorId", "recipientMembershipId", "monthKey", "recipientRole", "payer");
