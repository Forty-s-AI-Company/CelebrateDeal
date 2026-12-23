-- Platform referral (review A8): a platform administrator can stop the
-- platform referral commissions of ONE referred vendor (for example a
-- referrer's own second account, or a disputed referral) without deactivating
-- the referrer's whole code, which would stop every vendor they referred
-- (src/lib/platform-referral-vendor-stop.ts, docs/domain-workflows.md).
--
--   * "PlatformReferralVendorStop": one row per vendor ("vendorId" unique).
--     Keyed by the vendor, not by an attribution or a subscription: a new plan
--     selection, an unpaid attribution moved to a newer subscription (R-1) or
--     another subscription of the same vendor cannot slip past the stop.
--     "PlatformReferralAttribution" stays an untouched snapshot.
--   * "resumedAt" NULL: stopped now. While stopped, neither the first-payment
--     nor the renewal commission is created (the payment itself is
--     unaffected). "resumedAt" set: resumed; only payments whose checkout was
--     created at or after "resumedAt" earn again, so months paid during the
--     stop are never paid out later, not even by a replayed callback.
--     Stopping again rewrites the row (reason, who, when; resume cleared);
--     the audit log keeps every stop and resume.
--   * Existing commissions, ledger entries and payouts are never changed by a
--     stop or a resume.
--   * "stoppedById", "resumedById": references only (no FK), like other admin
--     actor columns; the audit log keeps who acted.
--   * CHECKs: the reason is 1-500 characters and not blank; "resumedAt" and
--     "resumedById" are set together; a resume is not before its stop.
--   * Deleting a vendor deletes its row (CASCADE), like its commissions.
--
-- Locks: CREATE TABLE plus one foreign key to "Vendor". Adding the key takes
-- SHARE ROW EXCLUSIVE on "Vendor" until COMMIT, so vendor writes wait for this
-- short migration; the new table is empty, so validating the key scans
-- nothing. No existing row is read, rewritten or backfilled. lock_timeout 5s
-- bounds the wait; a timeout rolls the whole migration back and it can run
-- again.
--
-- Row level security is enabled like every other table; the application
-- connects as the table owner, and no Data API role gets a policy.
--
-- Forward-only and additive: one new table. Older code never reads or writes
-- it (rollback: stops are no longer enforced until newer code is redeployed).
DO $$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
END
$$;

-- CreateTable
CREATE TABLE "PlatformReferralVendorStop" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "stoppedById" TEXT NOT NULL,
    "stoppedAt" TIMESTAMP(3) NOT NULL,
    "resumedAt" TIMESTAMP(3),
    "resumedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformReferralVendorStop_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PlatformReferralVendorStop_reason_check"
        CHECK (char_length("reason") BETWEEN 1 AND 500 AND btrim("reason") <> ''),
    CONSTRAINT "PlatformReferralVendorStop_resumed_by_check" CHECK (("resumedAt" IS NULL) = ("resumedById" IS NULL)),
    CONSTRAINT "PlatformReferralVendorStop_resumed_after_check" CHECK ("resumedAt" IS NULL OR "resumedAt" >= "stoppedAt")
);

-- CreateIndex
CREATE UNIQUE INDEX "PlatformReferralVendorStop_vendorId_key" ON "PlatformReferralVendorStop"("vendorId");

-- AddForeignKey
ALTER TABLE "PlatformReferralVendorStop" ADD CONSTRAINT "PlatformReferralVendorStop_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Same defense in depth as every other public table (20261020090000).
ALTER TABLE "PlatformReferralVendorStop" ENABLE ROW LEVEL SECURITY;
