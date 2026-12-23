-- Platform referral, step 2: renewal commissions (owner decision 2026-12-20).
-- A referred vendor's monthly invoice payment earns its referrer a commission
-- on the invoice's monthly fee, every month, for as long as the vendor pays
-- (src/lib/platform-referral-commission.ts, docs/domain-workflows.md).
--
-- "PlatformReferralCommission" changes:
--   * "kind": `first_payment` (the referred vendor's first plan payment, every
--     existing row) or `renewal` (one paid monthly invoice). Existing rows get
--     the column default `first_payment`.
--   * "invoiceId": the invoice a renewal was paid for; NULL on first payments
--     (CHECK "PlatformReferralCommission_kind_check"). Unique, so one invoice
--     earns at most one renewal commission however many payments it receives
--     or however often the provider repeats its callback. The composite
--     foreign key ("vendorId", "invoiceId") -> "Invoice"("vendorId", "id")
--     keeps a renewal on its own vendor's invoice; it needs the new unique
--     index "Invoice_vendorId_id_key" ("id" alone is already unique, so the
--     index cannot fail). ON DELETE NO ACTION: the application never deletes
--     invoices, and a vendor deletion cascades both tables in one statement.
--   * "serviceMonthKey": the month the commission pays for. A first payment
--     takes the month it was paid ("monthKey"); a renewal takes the invoice's
--     "monthKey", the usage month the invoice bills (src/lib/billing-cycle.ts).
--     The unique index ("vendorId", "serviceMonthKey") allows one platform
--     referral commission per vendor and month. This is the last line of
--     defence against the known double charge of the first month (review
--     M-1: the plan checkout and that month's invoice both collect the
--     monthly fee): the invoice's renewal commission is refused, not paid
--     twice. "monthKey" stays the month the commission was earned in, which
--     the payout read model groups by.
--   * "paidAmountCents": what the payment actually collected. A first payment
--     collects its commission base ("grossAmountCents"); a renewal collects
--     the invoice total, of which only the monthly fee is the base. A partial
--     refund reverses commission in proportion to refund / "paidAmountCents".
--     CHECK: never below the base.
--   * The unique index on "subscriptionId" (20260807221000) is replaced by
--     two partial unique indexes over first payments only: one per
--     subscription and one per vendor (a vendor is referred once, on its
--     first plan purchase). Renewals reuse the first payment's subscription
--     id. A plain index keeps the foreign key on "subscriptionId" indexed.
--     Prisma 6 cannot express partial indexes; they are listed in
--     scripts/prisma-drift-allowlist.json and asserted by
--     src/lib/prisma-unmanaged-indexes.db.test.ts.
--
-- Backfill: every existing row is a first payment, so "serviceMonthKey" =
-- "monthKey" and "paidAmountCents" = "grossAmountCents". Existing rows already
-- satisfy every new constraint unless a vendor has two first-payment
-- commissions; then the migration fails instead of merging money rows, and
-- the rows have to be reviewed by hand before it runs again.
--
-- Rollback compatibility: code from before this migration inserts commissions
-- without "serviceMonthKey" and "paidAmountCents". The BEFORE INSERT trigger
-- fills them from "monthKey" and "grossAmountCents" (exactly what the newer
-- code writes for a first payment), so a program rollback keeps recording
-- first payments. Newer code always sets both columns. The trigger can be
-- dropped once no release older than this migration can be deployed. The
-- function names no schema and fixes its search_path, so it works in
-- whatever schema the migrations run in (public, or the CI schemas).
--
-- Locks: ACCESS EXCLUSIVE on "PlatformReferralCommission" (small, written
-- only by payment callbacks) and SHARE on "Invoice" while its index builds
-- (small, monthly rows). lock_timeout 5s bounds every wait; a timeout rolls
-- the whole migration back and it can be run again. No new table, so no RLS
-- change (both tables have row level security from 20261020090000).
SET LOCAL lock_timeout = '5s';

ALTER TABLE "PlatformReferralCommission"
  ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'first_payment',
  ADD COLUMN "invoiceId" TEXT,
  ADD COLUMN "serviceMonthKey" TEXT,
  ADD COLUMN "paidAmountCents" INTEGER;

UPDATE "PlatformReferralCommission"
SET "serviceMonthKey" = "monthKey", "paidAmountCents" = "grossAmountCents";

CREATE FUNCTION platform_referral_commission_fill_columns() RETURNS TRIGGER LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW."serviceMonthKey" IS NULL THEN
    NEW."serviceMonthKey" := NEW."monthKey";
  END IF;
  IF NEW."paidAmountCents" IS NULL THEN
    NEW."paidAmountCents" := NEW."grossAmountCents";
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "PlatformReferralCommission_fill_columns" BEFORE INSERT ON "PlatformReferralCommission"
  FOR EACH ROW EXECUTE FUNCTION platform_referral_commission_fill_columns();

ALTER TABLE "PlatformReferralCommission"
  ALTER COLUMN "serviceMonthKey" SET NOT NULL,
  ALTER COLUMN "paidAmountCents" SET NOT NULL;

ALTER TABLE "PlatformReferralCommission"
  ADD CONSTRAINT "PlatformReferralCommission_kind_check"
    CHECK (("kind" = 'first_payment' AND "invoiceId" IS NULL) OR ("kind" = 'renewal' AND "invoiceId" IS NOT NULL)),
  ADD CONSTRAINT "PlatformReferralCommission_serviceMonthKey_check"
    CHECK ("serviceMonthKey" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  ADD CONSTRAINT "PlatformReferralCommission_paidAmount_check"
    CHECK ("paidAmountCents" >= "grossAmountCents");

DROP INDEX "PlatformReferralCommission_subscriptionId_key";

CREATE INDEX "PlatformReferralCommission_subscriptionId_idx" ON "PlatformReferralCommission"("subscriptionId");

CREATE UNIQUE INDEX "PlatformReferralCommission_first_payment_subscription_key"
  ON "PlatformReferralCommission"("subscriptionId") WHERE "kind" = 'first_payment';

CREATE UNIQUE INDEX "PlatformReferralCommission_first_payment_vendor_key"
  ON "PlatformReferralCommission"("vendorId") WHERE "kind" = 'first_payment';

CREATE UNIQUE INDEX "PlatformReferralCommission_invoiceId_key" ON "PlatformReferralCommission"("invoiceId");

CREATE UNIQUE INDEX "PlatformReferralCommission_vendorId_serviceMonthKey_key"
  ON "PlatformReferralCommission"("vendorId", "serviceMonthKey");

CREATE UNIQUE INDEX "Invoice_vendorId_id_key" ON "Invoice"("vendorId", "id");

ALTER TABLE "PlatformReferralCommission"
  ADD CONSTRAINT "PlatformReferralCommission_vendorId_invoiceId_fkey"
    FOREIGN KEY ("vendorId", "invoiceId") REFERENCES "Invoice"("vendorId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
