-- A9-b ② (SEC-01): one-time e-mail code before the first MFA factor.
--
--   * "UserMfaEnrollmentEmailChallenge": an account without an MFA factor
--     must type a code e-mailed to its login address before it may enrol a
--     TOTP factor, so a password alone no longer lets someone register their
--     own authenticator (src/lib/mfa-enrollment-email.ts).
--   * Only "codeHash" is stored: HMAC-SHA256 under a derived key, bound to
--     the row id, user, session, purpose and login address. The code itself
--     is never stored or logged.
--   * A code works only in the session that asked for it ("sessionId"),
--     before "expiresAt", for at most five attempts ("attemptCount", CHECK
--     below). A correct code sets "verifiedAt"; that session may then enrol
--     once within 30 minutes, and the enrolment transaction sets
--     "consumedAt". A newer request, the fifth wrong code or a failed send
--     sets "revokedAt".
--   * Deleting a user or a session deletes its rows (CASCADE).
--
-- Locks: CREATE TABLE plus two foreign keys. Adding a foreign key takes
-- SHARE ROW EXCLUSIVE on "User" and "UserSession" until COMMIT, so sign-ins
-- and session writes wait for this short migration; the new table is empty,
-- so validating the keys scans nothing. lock_timeout 5s bounds the wait.
--
-- Row level security is enabled like every other table; the application
-- connects as the table owner, and no Data API role gets a policy.
--
-- Forward-only and additive: one new table, no existing row changes.
DO $$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
END
$$;

-- CreateTable
CREATE TABLE "UserMfaEnrollmentEmailChallenge" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "verifiedAt" TIMESTAMP(3),
    "consumedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserMfaEnrollmentEmailChallenge_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "UserMfaEnrollmentEmailChallenge_purpose_check" CHECK ("purpose" ~ '^[a-z_]{1,64}$'),
    -- "v1:" plus a base64url SHA-256 HMAC; never a plaintext code.
    CONSTRAINT "UserMfaEnrollmentEmailChallenge_codeHash_check" CHECK ("codeHash" ~ '^v1:[A-Za-z0-9_-]{43}$'),
    CONSTRAINT "UserMfaEnrollmentEmailChallenge_attemptCount_check" CHECK ("attemptCount" BETWEEN 0 AND 5),
    -- Only a verified code can be consumed.
    CONSTRAINT "UserMfaEnrollmentEmailChallenge_consumed_check" CHECK ("consumedAt" IS NULL OR "verifiedAt" IS NOT NULL)
);

-- CreateIndex
CREATE INDEX "UserMfaEnrollmentEmailChallenge_userId_createdAt_idx" ON "UserMfaEnrollmentEmailChallenge"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "UserMfaEnrollmentEmailChallenge_sessionId_purpose_createdAt_idx" ON "UserMfaEnrollmentEmailChallenge"("sessionId", "purpose", "createdAt");

-- CreateIndex
CREATE INDEX "UserMfaEnrollmentEmailChallenge_expiresAt_idx" ON "UserMfaEnrollmentEmailChallenge"("expiresAt");

-- AddForeignKey
ALTER TABLE "UserMfaEnrollmentEmailChallenge" ADD CONSTRAINT "UserMfaEnrollmentEmailChallenge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserMfaEnrollmentEmailChallenge" ADD CONSTRAINT "UserMfaEnrollmentEmailChallenge_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "UserSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Same defense in depth as every other public table (20261020090000).
ALTER TABLE "UserMfaEnrollmentEmailChallenge" ENABLE ROW LEVEL SECURITY;
