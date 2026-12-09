-- A10-02: sliding 24-hour window for wrong e-mail codes (A8-06 recheck NIT-A).
--
--   * "AccountEmailCodeFailure": one row per wrong e-mail one-time code of an
--     account (all sessions and purposes together), stamped with the
--     database clock. Any 24 hours holding 20 rows lock the account's code
--     entry and sending for 24 hours (src/lib/account-email-code-failures.ts).
--     It replaces the fixed 24-hour counter in "AccountRateLimitBucket"
--     (scope account_email_code_failures_daily), under which any 24 hours
--     could hold about 39 wrong codes across the edge of two windows.
--   * Only "userId" and "failedAt" are stored: no code, session or address.
--   * Deleting a user deletes its rows (CASCADE).
--
-- Locks: CREATE TABLE plus one foreign key. Adding the foreign key takes
-- SHARE ROW EXCLUSIVE on "User" until COMMIT, so sign-ins and account writes
-- wait for this short migration; the new table is empty, so validating the
-- key scans nothing and plain CREATE INDEX is safe. lock_timeout 5s bounds
-- the wait.
--
-- Row level security is enabled like every other table; the application
-- connects as the table owner, and no Data API role gets a policy.
--
-- Forward-only and additive: one new table, no existing row changes. The old
-- counter rows are no longer read and go with the idle-bucket sweep.
DO $$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
END
$$;

-- CreateTable
CREATE TABLE "AccountEmailCodeFailure" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "failedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountEmailCodeFailure_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AccountEmailCodeFailure_userId_failedAt_idx" ON "AccountEmailCodeFailure"("userId", "failedAt");

-- CreateIndex
CREATE INDEX "AccountEmailCodeFailure_failedAt_idx" ON "AccountEmailCodeFailure"("failedAt");

-- AddForeignKey
ALTER TABLE "AccountEmailCodeFailure" ADD CONSTRAINT "AccountEmailCodeFailure_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Same defense in depth as every other public table (20261020090000).
ALTER TABLE "AccountEmailCodeFailure" ENABLE ROW LEVEL SECURITY;
