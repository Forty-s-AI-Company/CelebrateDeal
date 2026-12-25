-- Platform referral levels (A21-10): a referrer's level each month decides the
-- commission rate of their referrals' payments and the discount their friends
-- get on the first plan payment (src/lib/platform-referral-program.ts,
-- docs/domain-workflows.md).
--
--   * "PlatformReferralMonthlyTier": one row per referrer and month (unique).
--     The daily job, or the first checkout or payment that needs the month,
--     creates it; whichever comes second finds it. Never updated.
--   * "PlatformReferralNegotiatedTerms": rates agreed with one referrer.
--     "activeOwnerUserId" is the owner while the terms are in force and NULL
--     once they ended, so its unique index allows one agreement in force per
--     referrer (a plain unique index, not a partial one). The caps (discount
--     15%, commission 35%) are CHECKs here as well as in the application. A
--     commission of 0 is refused: a first payment would then create no
--     commission row and the referral could never earn a renewal.
--   * "PlatformReferralAttribution"."discountBpsSnapshot" / "listPriceCentsSnapshot":
--     the discount and list price the plan checkout was created with.
--     Existing rows had no discount: 0 and NULL.
--   * "PlatformReferralCommission"."kind" = 'plan_change' is new: a later plan
--     checkout (an upgrade) pays for that month instead of the monthly
--     invoice, which then has no monthly fee, so it earns like a renewal but
--     has no invoice. Every value allowed before stays allowed.
--
-- "createdById", "endedById": references only (no FK), like other admin actor
-- columns; the audit log keeps who acted. Deleting a user deletes their rows
-- in both new tables (CASCADE); a referrer with commissions cannot be deleted
-- at all (RESTRICT on "PlatformReferralCommission").
--
-- Locks: SHARE ROW EXCLUSIVE on "User" for the two foreign keys (the new
-- tables are empty, nothing is scanned) and ACCESS EXCLUSIVE on
-- "PlatformReferralAttribution" and "PlatformReferralCommission" until COMMIT.
-- Both are small (one row per referred vendor, one per vendor and month); the
-- constant default does not rewrite rows, and the CHECKs read each row once.
-- No row is updated. lock_timeout 5s bounds each wait; a timeout rolls the
-- whole migration back and it can run again.
--
-- Forward-only. Older code keeps working on this schema: its attribution
-- inserts get the defaults, it only writes the old kinds, and the narrower
-- unique index refuses nothing it could write before.
DO $$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
END
$$;

-- CreateTable
CREATE TABLE "PlatformReferralMonthlyTier" (
    "id" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "monthKey" TEXT NOT NULL,
    "payingVendorCount" INTEGER NOT NULL,
    "tier" TEXT NOT NULL,
    "discountBps" INTEGER NOT NULL,
    "commissionRateBps" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "calculatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlatformReferralMonthlyTier_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PlatformReferralMonthlyTier_monthKey_check" CHECK ("monthKey" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    CONSTRAINT "PlatformReferralMonthlyTier_payingVendorCount_check" CHECK ("payingVendorCount" >= 0),
    CONSTRAINT "PlatformReferralMonthlyTier_tier_check" CHECK ("tier" IN ('novice', 'advanced', 'expert', 'master')),
    CONSTRAINT "PlatformReferralMonthlyTier_source_check" CHECK ("source" IN ('tier', 'negotiated')),
    CONSTRAINT "PlatformReferralMonthlyTier_discountBps_check" CHECK ("discountBps" BETWEEN 0 AND 1500),
    CONSTRAINT "PlatformReferralMonthlyTier_commissionRateBps_check" CHECK ("commissionRateBps" BETWEEN 0 AND 3500)
);

-- CreateTable
CREATE TABLE "PlatformReferralNegotiatedTerms" (
    "id" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "activeOwnerUserId" TEXT,
    "discountBps" INTEGER NOT NULL,
    "commissionRateBps" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "createdById" TEXT NOT NULL,
    "endedAt" TIMESTAMP(3),
    "endedById" TEXT,
    "endReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformReferralNegotiatedTerms_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PlatformReferralNegotiatedTerms_discountBps_check" CHECK ("discountBps" BETWEEN 0 AND 1500),
    CONSTRAINT "PlatformReferralNegotiatedTerms_commissionRateBps_check" CHECK ("commissionRateBps" BETWEEN 100 AND 3500),
    CONSTRAINT "PlatformReferralNegotiatedTerms_reason_check"
        CHECK (char_length("reason") BETWEEN 1 AND 500 AND btrim("reason") <> ''),
    -- In force: the active key is the owner and nothing about an end is set. Ended: the reverse.
    CONSTRAINT "PlatformReferralNegotiatedTerms_state_check" CHECK (
        ("endedAt" IS NULL AND "activeOwnerUserId" IS NOT NULL AND "activeOwnerUserId" = "ownerUserId"
            AND "endedById" IS NULL AND "endReason" IS NULL)
        OR ("endedAt" IS NOT NULL AND "endedAt" >= "startedAt" AND "activeOwnerUserId" IS NULL
            AND "endedById" IS NOT NULL AND "endReason" IS NOT NULL
            AND char_length("endReason") BETWEEN 1 AND 500 AND btrim("endReason") <> '')
    )
);

-- AlterTable
ALTER TABLE "PlatformReferralAttribution"
  ADD COLUMN "discountBpsSnapshot" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "listPriceCentsSnapshot" INTEGER,
  ADD CONSTRAINT "PlatformReferralAttribution_discountBpsSnapshot_check"
    CHECK ("discountBpsSnapshot" BETWEEN 0 AND 1500),
  ADD CONSTRAINT "PlatformReferralAttribution_listPriceCentsSnapshot_check"
    CHECK ("listPriceCentsSnapshot" IS NULL OR "listPriceCentsSnapshot" > 0);

-- AlterTable
ALTER TABLE "PlatformReferralCommission"
  DROP CONSTRAINT "PlatformReferralCommission_kind_check",
  ADD CONSTRAINT "PlatformReferralCommission_kind_check" CHECK (
    ("kind" = 'first_payment' AND "invoiceId" IS NULL)
    OR ("kind" = 'renewal' AND "invoiceId" IS NOT NULL)
    OR ("kind" = 'plan_change' AND "invoiceId" IS NULL)
  );

-- One commission in force per vendor and month: a void one (refunded in full,
-- chargeback lost) no longer holds its month, so a plan bought again in that
-- month earns. Prisma cannot express the condition: registered in
-- scripts/prisma-drift-allowlist.json.
DROP INDEX "PlatformReferralCommission_vendorId_serviceMonthKey_key";
CREATE UNIQUE INDEX "PlatformReferralCommission_active_vendor_month_key"
  ON "PlatformReferralCommission"("vendorId", "serviceMonthKey") WHERE ("status" <> 'void');

-- CreateIndex
CREATE UNIQUE INDEX "PlatformReferralMonthlyTier_ownerUserId_monthKey_key" ON "PlatformReferralMonthlyTier"("ownerUserId", "monthKey");

-- CreateIndex
CREATE UNIQUE INDEX "PlatformReferralNegotiatedTerms_activeOwnerUserId_key" ON "PlatformReferralNegotiatedTerms"("activeOwnerUserId");

-- CreateIndex
CREATE INDEX "PlatformReferralNegotiatedTerms_ownerUserId_startedAt_idx" ON "PlatformReferralNegotiatedTerms"("ownerUserId", "startedAt");

-- AddForeignKey
ALTER TABLE "PlatformReferralMonthlyTier" ADD CONSTRAINT "PlatformReferralMonthlyTier_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformReferralNegotiatedTerms" ADD CONSTRAINT "PlatformReferralNegotiatedTerms_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Same defense in depth as every other public table (20261020090000).
ALTER TABLE "PlatformReferralMonthlyTier" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PlatformReferralNegotiatedTerms" ENABLE ROW LEVEL SECURITY;
