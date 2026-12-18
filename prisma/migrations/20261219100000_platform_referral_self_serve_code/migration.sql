-- Platform referral, step 1: any signed-in user can get their own referral
-- code on /referrals (src/lib/platform-referral-self-serve.ts).
--
-- "selfServeOwnerUserId": set to the owner's user id only on the code a user
-- created for themselves; NULL on every code an administrator created (all
-- existing rows keep NULL, so their code, rate and status do not change).
-- The unique index allows at most one self-serve code per user: two
-- concurrent "get my code" requests cannot both insert, the loser gets a
-- unique violation and reads the winner's row. NULLs never collide, so
-- administrators can still create any number of codes for anyone.
-- The CHECK keeps the column equal to "ownerUserId", so a self-serve code can
-- never be attached to someone else's user id.
--
-- Forward-only and additive. ADD COLUMN without a default is metadata-only;
-- CREATE UNIQUE INDEX takes SHARE on "PlatformReferralCode" (a small table,
-- written only when a code is created) until COMMIT, and the CHECK scans it
-- once while every row is NULL, so it cannot fail. No new table or trigger;
-- "PlatformReferralCode" already has row level security enabled. Older code
-- never reads or writes the column (registered as compatible in
-- prisma/rollback-compatibility.json).
SET LOCAL lock_timeout = '5s';

ALTER TABLE "PlatformReferralCode" ADD COLUMN "selfServeOwnerUserId" TEXT;

ALTER TABLE "PlatformReferralCode"
  ADD CONSTRAINT "PlatformReferralCode_selfServeOwner_check"
    CHECK ("selfServeOwnerUserId" IS NULL OR "selfServeOwnerUserId" = "ownerUserId");

CREATE UNIQUE INDEX "PlatformReferralCode_selfServeOwnerUserId_key" ON "PlatformReferralCode"("selfServeOwnerUserId");
