-- New plan prices and quotas, and no platform fee besides the monthly fee and
-- overage (A22-01, docs/domain-workflows.md, prisma/seed.ts).
--
--   * "BillingPlan"."includedEmails": emails a plan includes each month; 0
--     means no limit, so every other plan (staging and Sandbox test plans)
--     keeps today's behaviour. Nothing enforces it in this release.
--   * "VendorUsageLimit": a vendor's limits are a copy of its plan's quota.
--     A limit that still equals the plan's quota before this migration gets
--     the new quota; any other value was set by hand and stays. Each limit is
--     compared on its own. Revoked entitlements are included, they stay
--     revoked.
--   * "BillingPlan": price, quota and emails of the four plans by code. Their
--     event, affiliate and credit quotas and overage prices do not change. A
--     description is only replaced while it is still the seeded one.
--   * Every plan, test plans included: the payment service fee, transaction
--     fee rate and affiliate management fee are 0. Test plan prices stay.
--
-- Not touched: invoices, settlements, payments and plan selections. A checkout
-- that is still unpaid keeps its own amount; choosing the plan again asks the
-- merchant to confirm the new price (platform-plan-checkout.ts).
--
-- The limits are updated before the plans, because they are compared with the
-- plans' old quota. Running the file again finds nothing to change.
--
-- Locks: ACCESS EXCLUSIVE on "BillingPlan" (a handful of rows) until COMMIT,
-- taken first, then row locks on the changed "VendorUsageLimit" rows (at most
-- one per vendor). The constant default does not rewrite rows. lock_timeout 5s
-- bounds each wait; a timeout rolls the whole migration back and it can run
-- again.
--
-- Forward-only. Older code keeps working on this schema and never reads the
-- new column.
DO $$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
END
$$;

-- AlterTable
ALTER TABLE "BillingPlan" ADD COLUMN IF NOT EXISTS "includedEmails" INTEGER NOT NULL DEFAULT 0;

UPDATE "VendorUsageLimit" AS usage
   SET "streamMinutesLimit" = CASE WHEN usage."streamMinutesLimit" = plan."includedStreamMinutes"
         THEN target.stream_minutes ELSE usage."streamMinutesLimit" END,
       "storageMinutesLimit" = CASE WHEN usage."storageMinutesLimit" = plan."includedStorageMinutes"
         THEN target.storage_minutes ELSE usage."storageMinutesLimit" END,
       "updatedAt" = CURRENT_TIMESTAMP
  FROM "BillingPlan" AS plan
  JOIN (VALUES
      ('starter', 18000, 1200),
      ('growth', 60000, 3000),
      ('team-pro', 140000, 6000),
      ('beta-growth', 60000, 3000)
    ) AS target(code, stream_minutes, storage_minutes) ON target.code = plan."code"
 WHERE usage."billingPlanId" = plan."id"
   AND ((usage."streamMinutesLimit" = plan."includedStreamMinutes" AND plan."includedStreamMinutes" <> target.stream_minutes)
     OR (usage."storageMinutesLimit" = plan."includedStorageMinutes" AND plan."includedStorageMinutes" <> target.storage_minutes));

UPDATE "BillingPlan" AS plan
   SET "monthlyPriceCents" = target.monthly_price_cents,
       "includedStreamMinutes" = target.stream_minutes,
       "includedStorageMinutes" = target.storage_minutes,
       "includedEmails" = target.emails,
       "updatedAt" = CURRENT_TIMESTAMP
  FROM (VALUES
      ('starter', 298000, 18000, 1200, 10000),
      ('growth', 798000, 60000, 3000, 30000),
      ('team-pro', 1780000, 140000, 6000, 60000),
      ('beta-growth', 0, 60000, 3000, 30000)
    ) AS target(code, monthly_price_cents, stream_minutes, storage_minutes, emails)
 WHERE plan."code" = target.code
   AND (plan."monthlyPriceCents", plan."includedStreamMinutes", plan."includedStorageMinutes", plan."includedEmails")
     IS DISTINCT FROM (target.monthly_price_cents, target.stream_minutes, target.storage_minutes, target.emails);

UPDATE "BillingPlan"
   SET "paymentServiceFeeCents" = 0,
       "transactionFeeRateBps" = 0,
       "affiliateManagementFeeCents" = 0,
       "updatedAt" = CURRENT_TIMESTAMP
 WHERE "paymentServiceFeeCents" <> 0 OR "transactionFeeRateBps" <> 0 OR "affiliateManagementFeeCents" <> 0;

-- The seeded texts that still offer a paid payment service or agreed rates.
UPDATE "BillingPlan" AS plan
   SET "description" = target.new_text,
       "updatedAt" = CURRENT_TIMESTAMP
  FROM (VALUES
      ('starter', '適合個人講師、小型團購主，支援自帶金流並可加購平台金流。', '適合個人講師、小型團購主，支援自帶金流或平台金流。'),
      ('team-pro', '適合品牌商、高頻賣課團隊與直銷團隊，可客製平台金流與費率。', '適合品牌商、高頻賣課團隊與直銷團隊，內含最高播放與推廣額度。')
    ) AS target(code, old_text, new_text)
 WHERE plan."code" = target.code AND plan."description" = target.old_text;
