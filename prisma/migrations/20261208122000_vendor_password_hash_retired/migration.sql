-- A7-07 (SEC-08): retire "Vendor"."passwordHash".
--
-- Registration used to copy the creator's first password hash into the
-- tenant row, where it stayed forever: password changes, resets, e-mail
-- recovery and the support MFA removal only update "User"."passwordHash",
-- and sign-in only reads "User". The copy was never used to log in, but it
-- kept an old credential hash alive and travelled with every auth object
-- that loaded the vendor row.
--
--   * Every existing value becomes the fixed, unusable string
--     '!retired:vendor-password-hash' (not a hash: it has no salt, no
--     algorithm prefix, and is the same for every vendor).
--   * The column gets that string as its DEFAULT. Prisma marks the field
--     @ignore, so the new application can neither read nor write it and
--     inserts take the default.
--   * Trigger "vendor_password_hash_retired" overwrites any value written by
--     an INSERT or by an UPDATE of the column. The previous deployment keeps
--     writing the real hash at registration until the new code is live (and
--     again after a rollback); the trigger discards it, so no real hash is
--     stored at any point after this migration.
--   * CHECK "Vendor_passwordHash_retired_check" states the invariant.
--
-- The column stays NOT NULL on purpose: the previous Prisma Client declares
-- it as a required String, and a NULL would make it fail (P2032) every time
-- it loads a vendor row, including at sign-in. Dropping the column is a
-- later, separate migration, once no deployment older than this one can
-- serve traffic or be rolled back to.
--
-- Locks: SET DEFAULT and the CHECK take ACCESS EXCLUSIVE on "Vendor" until
-- COMMIT. "Vendor" holds one row per merchant, so the rewrite and the CHECK
-- validation are brief; lock_timeout 5s bounds the wait for in-flight
-- requests. Forward-only; no column, index or RLS change.
DO $$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
END
$$;

ALTER TABLE "Vendor" ALTER COLUMN "passwordHash" SET DEFAULT '!retired:vendor-password-hash';

CREATE FUNCTION vendor_password_hash_retired() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."passwordHash" := '!retired:vendor-password-hash';
  RETURN NEW;
END;
$$;

CREATE TRIGGER vendor_password_hash_retired
  BEFORE INSERT OR UPDATE OF "passwordHash" ON "Vendor"
  FOR EACH ROW EXECUTE FUNCTION vendor_password_hash_retired();

UPDATE "Vendor" SET "passwordHash" = '!retired:vendor-password-hash'
  WHERE "passwordHash" IS DISTINCT FROM '!retired:vendor-password-hash';

ALTER TABLE "Vendor" ADD CONSTRAINT "Vendor_passwordHash_retired_check"
  CHECK ("passwordHash" = '!retired:vendor-password-hash');
