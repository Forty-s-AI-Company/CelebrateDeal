-- A9-02: login email change requests record how the requester proved they
-- may move the account, and every request stored without that proof is void.
--
-- Before A9-b ② (#772, SEC-01) an account without an MFA factor could ask to
-- change its login email with the password alone. #772 added a one-time code
-- e-mailed to the current address. Requests stored by the earlier code never
-- went through that code, so none of them may complete.
--
--   * "verifiedBy" (nullable): "recent_mfa" or "email_code", written by the
--     application when it stores a request (src/lib/account-email-change.ts).
--     NULL means "stored before this migration, or by application code that
--     does not set it" (for example the previous release, still serving while
--     this migration runs before the new release goes live). The application
--     never confirms a row with NULL here: `confirmAccountEmailChange` voids it
--     ("revokedAt") with an audit entry instead, so a request stored by older
--     code between this migration and the deployment cannot complete either.
--   * Open requests (not completed, not revoked, not expired) are voided here
--     at once. No existing row has "verifiedBy", so this voids EVERY open
--     request, including ones stored after #772 with the code (they cannot be
--     told apart); their requesters ask again. "revokedAt" is set, nothing is
--     deleted. Each gets an AuditLog
--     entry ("account_email_change_legacy_request_voided", the request id
--     only, no address or token hash). Expired rows are left alone: a
--     confirmation already refuses them.
--   * The revert link of a voided request ("不是我操作") keeps working exactly
--     like the link of a request superseded by a newer one: the old mailbox
--     can still cancel and evict whoever asked.
--
-- Locks: ADD COLUMN (nullable, no default, no rewrite) and ADD CONSTRAINT
-- CHECK take ACCESS EXCLUSIVE on "UserEmailChangeRequest" until this file
-- commits; the CHECK scan reads a small table whose new column is NULL
-- everywhere. Writers of email change requests wait for this short
-- migration; lock_timeout 5s bounds the wait.
--
-- Forward-only: one nullable column, one CHECK, and "revokedAt" set on open
-- rows (the same state a newer request leaves an older one in). Running it
-- again is not possible (Prisma records it), and the UPDATE only touches rows
-- that are still open, so it is idempotent in effect.
DO $$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
END
$$;

ALTER TABLE "UserEmailChangeRequest" ADD COLUMN "verifiedBy" TEXT;

ALTER TABLE "UserEmailChangeRequest"
    ADD CONSTRAINT "UserEmailChangeRequest_verifiedBy_check"
    CHECK ("verifiedBy" IS NULL OR "verifiedBy" IN ('recent_mfa', 'email_code'));

WITH "voided" AS (
  UPDATE "UserEmailChangeRequest"
     SET "revokedAt" = CURRENT_TIMESTAMP
   WHERE "consumedAt" IS NULL
     AND "revokedAt" IS NULL
     AND "expiresAt" > CURRENT_TIMESTAMP
     AND "verifiedBy" IS NULL
  RETURNING "id", "userId"
)
INSERT INTO "AuditLog" ("id", "actorLabel", "action", "targetType", "targetId", "after", "createdAt")
SELECT 'mig_' || replace(gen_random_uuid()::text, '-', ''),
       'migration:20261210101000',
       'account_email_change_legacy_request_voided',
       'User',
       v."userId",
       jsonb_build_object('requestId', v."id", 'source', 'migration'),
       CURRENT_TIMESTAMP
  FROM "voided" v;
