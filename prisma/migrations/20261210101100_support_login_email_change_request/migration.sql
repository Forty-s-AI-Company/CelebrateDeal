-- A9-02 (review MAJOR-1): a support login email change needs two platform
-- admins. One stores the request; a different one approves it within 24
-- hours, which applies the change (src/lib/account-login-email-support.ts).
--
--   * "SupportLoginEmailChangeRequest": the target account, its login email
--     when the request was stored ("previousEmail"; approval requires it
--     unchanged), the normalized new email, the reason and the ticket /
--     identity-check note (10-500 characters each), who asked and when, and
--     the outcome: approved (by whom) or cancelled (by whom; NULL cancelledBy
--     = expired and closed when a newer request was stored). Nothing is
--     deleted; a user's rows go with the user (CASCADE).
--   * At most one open row (neither approved nor cancelled) per user: the
--     application keeps it under the user's row lock, the lock every login
--     email writer takes first, and the partial unique index
--     "SupportLoginEmailChangeRequest_one_open_per_user" backs it up for any
--     other writer. An expired open row still counts until a newer request
--     closes it (sets "cancelledAt") in the same transaction.
--   * "requestedById", "approvedById", "cancelledById" are references only
--     (no FK): an admin account may be removed later; the audit log keeps who
--     acted.
--   * CHECKs: approval and cancellation are exclusive, each with its actor
--     (or none for an expiry); the approver differs from the requester; the
--     new email is normalized (lower case, trimmed, one @) and differs from
--     the previous one; the request expires after it was stored.
--
-- Locks: CREATE TABLE plus one foreign key to "User". Adding the key takes
-- SHARE ROW EXCLUSIVE on "User" until COMMIT, so sign-ins and account writes
-- wait for this short migration; the new table is empty, so validating the key
-- scans nothing. lock_timeout 5s bounds the wait.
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
CREATE TABLE "SupportLoginEmailChangeRequest" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "previousEmail" TEXT NOT NULL,
    "newEmail" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "verificationNote" TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "approvedAt" TIMESTAMP(3),
    "approvedById" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "cancelledById" TEXT,

    CONSTRAINT "SupportLoginEmailChangeRequest_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SupportLoginEmailChangeRequest_single_outcome_check" CHECK ("approvedAt" IS NULL OR "cancelledAt" IS NULL),
    CONSTRAINT "SupportLoginEmailChangeRequest_approved_by_check" CHECK (("approvedAt" IS NULL) = ("approvedById" IS NULL)),
    CONSTRAINT "SupportLoginEmailChangeRequest_cancelled_by_check" CHECK ("cancelledById" IS NULL OR "cancelledAt" IS NOT NULL),
    CONSTRAINT "SupportLoginEmailChangeRequest_two_person_check" CHECK ("approvedById" IS NULL OR "approvedById" <> "requestedById"),
    CONSTRAINT "SupportLoginEmailChangeRequest_newEmail_check"
        CHECK ("newEmail" = lower(btrim("newEmail")) AND "newEmail" ~ '^[^@[:space:]]+@[^@[:space:]]+$' AND char_length("newEmail") <= 320),
    CONSTRAINT "SupportLoginEmailChangeRequest_distinct_emails_check" CHECK ("previousEmail" <> "newEmail"),
    CONSTRAINT "SupportLoginEmailChangeRequest_reason_check" CHECK (char_length("reason") BETWEEN 10 AND 500),
    CONSTRAINT "SupportLoginEmailChangeRequest_verificationNote_check" CHECK (char_length("verificationNote") BETWEEN 10 AND 500),
    CONSTRAINT "SupportLoginEmailChangeRequest_expiresAt_check" CHECK ("expiresAt" > "createdAt")
);

-- CreateIndex
CREATE INDEX "SupportLoginEmailChangeRequest_userId_createdAt_idx" ON "SupportLoginEmailChangeRequest"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "SupportLoginEmailChangeRequest_expiresAt_idx" ON "SupportLoginEmailChangeRequest"("expiresAt");

-- One open request per user (Prisma cannot express a partial index; asserted
-- by src/lib/prisma-unmanaged-indexes.db.test.ts).
CREATE UNIQUE INDEX "SupportLoginEmailChangeRequest_one_open_per_user" ON "SupportLoginEmailChangeRequest"("userId") WHERE "approvedAt" IS NULL AND "cancelledAt" IS NULL;

-- AddForeignKey
ALTER TABLE "SupportLoginEmailChangeRequest" ADD CONSTRAINT "SupportLoginEmailChangeRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Same defense in depth as every other public table (20261020090000).
ALTER TABLE "SupportLoginEmailChangeRequest" ENABLE ROW LEVEL SECURITY;
