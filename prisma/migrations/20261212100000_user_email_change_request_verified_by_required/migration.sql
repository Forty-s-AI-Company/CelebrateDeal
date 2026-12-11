-- A11-02 (A9-02 review NIT-5): every login email change request stored from
-- now on records how its requester was verified.
--
-- "UserEmailChangeRequest"."verifiedBy" ("recent_mfa" or "email_code",
-- 20261210101000) stays nullable, because rows stored before that migration
-- (and by the previous release in the window before the new release went
-- live) have none, and they must still accept updates: a newer request, a
-- support email change or a revert sets their "revokedAt" / "revertRevokedAt".
-- A plain NOT NULL, or a CHECK ("verifiedBy" IS NOT NULL), would make those
-- updates fail.
--
-- CHECK "UserEmailChangeRequest_verifiedBy_required_check":
--   "verifiedBy" IS NOT NULL OR "createdAt" < <cutoff>
-- <cutoff> is this migration's own time (UTC), written into the constraint as
-- a literal by the DO block, so every row stored before it is exempt and the
-- VALIDATE below always succeeds; a later restore or batch UPDATE of old rows
-- never trips over it. A row stored afterwards without "verifiedBy" (a new
-- code path that forgets it) fails at INSERT instead of being voided only at
-- confirmation (`confirmAccountEmailChange` keeps that check as well).
-- "createdAt" is written by the application (src/lib/account-email-change.ts,
-- `createdAt: now`) together with "verifiedBy"; no code updates "createdAt"
-- and none may, or a row could be moved before the cutoff. The CHECK catches
-- a code path that forgets the column, not a hand-written statement that sets
-- both.
--
-- NOT VALID, then VALIDATE: ADD CONSTRAINT ... NOT VALID takes ACCESS
-- EXCLUSIVE on "UserEmailChangeRequest" without scanning; VALIDATE scans the
-- (small) table. Both locks are held until this file commits, so writers of
-- email change requests wait for this short migration; lock_timeout 5s bounds
-- the wait (a timeout rolls everything back and the migration can be run
-- again).
--
-- Times are compared like every Prisma DateTime column (TIMESTAMP(3) without
-- time zone, UTC), whatever the session time zone. Nothing in this file names
-- a schema: migrations run in whatever schema DATABASE_URL names (`public` on
-- staging/Production, `wp18_ci`/`wp17_ci` in CI).
--
-- Forward-only and additive: one CHECK; no data changes.
DO $$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
END
$$;

-- The cutoff (this migration's time, UTC) becomes a literal in the constraint.
DO $$
DECLARE
  cutoff TEXT := pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.MS');
BEGIN
  EXECUTE pg_catalog.format(
    'ALTER TABLE "UserEmailChangeRequest" ADD CONSTRAINT "UserEmailChangeRequest_verifiedBy_required_check" '
    'CHECK ("verifiedBy" IS NOT NULL OR "createdAt" < %L::timestamp(3)) NOT VALID',
    cutoff
  );
END
$$;

ALTER TABLE "UserEmailChangeRequest" VALIDATE CONSTRAINT "UserEmailChangeRequest_verifiedBy_required_check";
