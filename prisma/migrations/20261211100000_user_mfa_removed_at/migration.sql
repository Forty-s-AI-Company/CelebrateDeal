-- A10-01 (A9-02 follow-ups, src/lib/account-login-email-support.ts).
--
-- 1. "SupportLoginEmailChangeRequest":
--    a. "requestNoticeSentAt" / "requestNoticeFailedAt": whether the notice to
--       the account's current mailbox went out after the request was stored
--       (written after the commit; both NULL = no record, e.g. the process
--       ended before sending). The pending list shows it, and the approve
--       form warns when the owner may not have heard about the request.
--    b. CHECK "SupportLoginEmailChangeRequest_approval_window_check": an
--       approval lies at least 30 minutes after the request (the notice
--       leaves its owner time to object; recheck NIT-5) and before the request
--       expires (recheck NIT-3). Both times are written by the application
--       (`createdAt` when the request is stored, `approvedAt` when it is
--       approved), which checks the same rule under its locks; the CHECK
--       catches a code path that forgets it, not a hand-written UPDATE that
--       sets both times. Requests stored before this migration (staging QA may
--       have approved some within 30 minutes) are exempt: the cutoff is this
--       migration's own time, written into the constraint as a literal, so the
--       constraint is VALIDATED here and a restore or a later batch UPDATE of
--       old rows never trips over them (A10-01 review MINOR-1).
--
-- 2. "User"."mfaRemovedAt": when the account's MFA factor was last removed.
--    The support login email change tool refuses an account whose factor
--    went within 7 days ("recent_mfa_removal"), so nobody can chain "remove
--    my MFA" with "move my mailbox". Until now that check read audit entries
--    only, and an operator who deleted a factor by hand (docs/
--    admin-mfa-recovery-sop.md §5, root key rotation) without writing the
--    required `mfa_admin_reset` entry slipped past it (A9-02 recheck MINOR-A).
--    The trigger below stamps the column on every deletion of a
--    "UserMfaFactor" row: the support MFA removal tool, a security hold
--    release that removes the factor, and manual SQL (TRUNCATE and sessions
--    in `session_replication_role = replica` skip row triggers; the SOP says
--    so). The audit check stays as well (rows from before this migration have
--    no stamp). SECURITY INVOKER, with a fixed search_path; nothing in this
--    file names a schema (A10-01 recheck BLOCKER-1).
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
-- Locks: the small request table first (ADD COLUMN, ADD CONSTRAINT and its
-- VALIDATE scan), then "User" (ADD COLUMN, nullable, no default: no table
-- rewrite) and "UserMfaFactor" (CREATE TRIGGER). ALTER TABLE "User" holds
-- ACCESS EXCLUSIVE on "User" until COMMIT, so sign-ins wait for the backfill,
-- which updates only accounts without a factor that once enrolled one (few
-- rows). lock_timeout 5s bounds every wait; a timeout rolls everything back
-- and the migration can be run again. A support login email request stored
-- while this runs locks its "User" row before the request table, the reverse
-- of this file, so PostgreSQL may abort one side as a deadlock: do not use
-- that tool during the deployment, and if the migration is the one aborted,
-- `migrate resolve --rolled-back` and run it again.
--
-- Forward-only and additive: three nullable columns, one function, one
-- trigger, one CHECK; the backfill only sets the new column.
DO $$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
END
$$;

-- AlterTable
ALTER TABLE "SupportLoginEmailChangeRequest" ADD COLUMN "requestNoticeSentAt" TIMESTAMP(3),
ADD COLUMN "requestNoticeFailedAt" TIMESTAMP(3);

-- The cutoff (this migration's time, UTC) becomes a literal in the constraint.
DO $$
DECLARE
  cutoff TEXT := pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.MS');
BEGIN
  EXECUTE pg_catalog.format(
    'ALTER TABLE "SupportLoginEmailChangeRequest" ADD CONSTRAINT "SupportLoginEmailChangeRequest_approval_window_check" '
    'CHECK ("approvedAt" IS NULL OR "createdAt" < %L::timestamp(3) '
    'OR ("approvedAt" >= "createdAt" + INTERVAL ''30 minutes'' AND "approvedAt" < "expiresAt")) NOT VALID',
    cutoff
  );
END
$$;

ALTER TABLE "SupportLoginEmailChangeRequest" VALIDATE CONSTRAINT "SupportLoginEmailChangeRequest_approval_window_check";

-- AlterTable
ALTER TABLE "User" ADD COLUMN "mfaRemovedAt" TIMESTAMP(3);

-- "User" is looked up in the schema of the table that fired the trigger
-- (TG_TABLE_SCHEMA): migrations run in whatever schema DATABASE_URL names
-- (`public` on staging/Production, `wp18_ci`/`wp17_ci` in CI), and
-- "UserMfaFactor" always sits next to "User". search_path is fixed to
-- pg_catalog and pg_temp, so no other schema is consulted.
CREATE FUNCTION mark_user_mfa_removed() RETURNS TRIGGER LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- When the user itself is being deleted (ON DELETE CASCADE) the row is
  -- already gone and this updates nothing.
  EXECUTE pg_catalog.format('UPDATE %I."User" SET "mfaRemovedAt" = $1 WHERE "id" = $2', TG_TABLE_SCHEMA)
    USING (pg_catalog.now() AT TIME ZONE 'UTC'), OLD."userId";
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
