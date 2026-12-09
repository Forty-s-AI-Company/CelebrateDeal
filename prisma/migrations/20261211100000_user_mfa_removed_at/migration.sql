-- A10-01 (A9-02 follow-ups, src/lib/account-login-email-support.ts).
--
-- 1. "User"."mfaRemovedAt": when the account's MFA factor was last removed.
--    The support login email change tool refuses an account whose factor
--    went within 7 days ("recent_mfa_removal"), so nobody can chain "remove
--    my MFA" with "move my mailbox". Until now that check read audit entries
--    only, and an operator who deleted a factor by hand (docs/
--    admin-mfa-recovery-sop.md §5, root key rotation) without writing the
--    required `mfa_admin_reset` entry slipped past it (A9-02 recheck MINOR-A).
--    The trigger below stamps the column on EVERY deletion of a
--    "UserMfaFactor" row: the support MFA removal tool, a security hold
--    release that removes the factor, and any manual SQL. The audit check
--    stays as well (rows from before this migration have no stamp).
--
--    Backfill, conservative: an account that has no factor now but whose
--    audit log shows it once enrolled one (`mfa_enabled`) lost that factor at
--    an unknown time, possibly days ago without an audit entry. It is stamped
--    with this migration's time, so the tool waits 7 days for it. An account
--    whose removal is already audited is covered by the audit check anyway.
--
--    Times are written in UTC like every Prisma DateTime column
--    (TIMESTAMP(3) without time zone), whatever the session time zone.
--
-- 2. "SupportLoginEmailChangeRequest": an approval lies at least 30 minutes
--    after the request (the notice to the current mailbox leaves its owner
--    time to object; recheck NIT-5) and before the request expires (recheck
--    NIT-3). The application checks both under the locks; this CHECK backs
--    them up for any other writer. NOT VALID: requests approved before this
--    migration (staging QA) keep their history; every new or updated row is
--    checked (approved rows are never updated again).
--
-- Locks: ADD COLUMN (nullable, no default: no table rewrite) and CREATE
-- TRIGGER take short table locks on "User" and "UserMfaFactor"; the backfill
-- updates only accounts without a factor that once enrolled one (few rows).
-- ADD CONSTRAINT NOT VALID on the small request table does not scan it.
-- lock_timeout 5s bounds every wait.
--
-- Forward-only and additive: one nullable column, one function, one trigger,
-- one CHECK; the backfill only sets the new column.
DO $$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
END
$$;

-- AlterTable
ALTER TABLE "User" ADD COLUMN "mfaRemovedAt" TIMESTAMP(3);

CREATE FUNCTION mark_user_mfa_removed() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  -- When the user itself is being deleted (ON DELETE CASCADE) the row is
  -- already gone and this updates nothing.
  UPDATE "User" SET "mfaRemovedAt" = (pg_catalog.now() AT TIME ZONE 'UTC') WHERE "id" = OLD."userId";
  RETURN OLD;
END $$;

CREATE TRIGGER "UserMfaFactor_delete_marks_user_mfa_removed" AFTER DELETE ON "UserMfaFactor"
  FOR EACH ROW EXECUTE FUNCTION mark_user_mfa_removed();

UPDATE "User" AS u
SET "mfaRemovedAt" = (pg_catalog.now() AT TIME ZONE 'UTC')
WHERE u."mfaRemovedAt" IS NULL
  AND NOT EXISTS (SELECT 1 FROM "UserMfaFactor" f WHERE f."userId" = u."id")
  AND EXISTS (
    SELECT 1 FROM "AuditLog" a
    WHERE a."targetType" = 'UserMfaFactor' AND a."targetId" = u."id" AND a."action" = 'mfa_enabled'
  );

ALTER TABLE "SupportLoginEmailChangeRequest" ADD CONSTRAINT "SupportLoginEmailChangeRequest_approval_window_check"
  CHECK ("approvedAt" IS NULL OR ("approvedAt" >= "createdAt" + INTERVAL '30 minutes' AND "approvedAt" < "expiresAt")) NOT VALID;
