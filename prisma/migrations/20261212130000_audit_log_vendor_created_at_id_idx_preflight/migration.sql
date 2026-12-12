-- A13-03 (review MINOR-1): guard for 20261212130100, which drops the older
-- ("vendorId", "createdAt") index on AuditLog. That drop is only safe while
-- "AuditLog_vendorId_createdAt_id_idx" (20261209101100) is a usable index on
-- ("vendorId", "createdAt", "id"). A normal deploy guarantees it: a failed
-- build of that index stops the deploy before this file. It does not hold if
-- the build left an INVALID index and someone marked 20261209101100 rolled
-- back and re-ran it without first dropping the INVALID one: IF NOT EXISTS
-- then skips the build, Prisma records success, and the drop would leave
-- AuditLog without a usable index that leads with "vendorId".
--
-- This file stops the deploy instead, before the drop runs: the index must
-- exist on AuditLog in the schema this migration runs in (current_schema(),
-- never a fixed schema name: CI also migrates disposable wp17_ci/wp18_ci
-- schemas), be valid and ready, and be a plain b-tree on exactly
-- ("vendorId", "createdAt", id) with no predicate. On failure it reports only
-- what is wrong, nothing from any row.
--
-- Read-only: it reads the catalogs only and takes no lock on AuditLog, so it
-- needs no lock_timeout. It is its own file because the drop has to be the
-- only statement of its file (it cannot run inside a transaction).
--
-- If it fails: drop the INVALID or wrong index, rebuild it (runbook §5.2,
-- step 3), then mark this migration rolled back and deploy again.
DO $$
DECLARE
  index_definition text;
  index_valid boolean;
  index_ready boolean;
BEGIN
  SELECT pg_catalog.pg_get_indexdef(i.indexrelid), i.indisvalid, i.indisready
    INTO index_definition, index_valid, index_ready
    FROM pg_catalog.pg_index AS i
    JOIN pg_catalog.pg_class AS index_class ON index_class.oid = i.indexrelid
    JOIN pg_catalog.pg_class AS table_class ON table_class.oid = i.indrelid
    JOIN pg_catalog.pg_namespace AS n ON n.oid = table_class.relnamespace
   WHERE n.nspname = current_schema()
     AND table_class.relname = 'AuditLog'
     AND index_class.relname = 'AuditLog_vendorId_createdAt_id_idx';

  IF index_definition IS NULL THEN
    RAISE EXCEPTION 'A13-03: "AuditLog_vendorId_createdAt_id_idx" does not exist on "AuditLog"; not dropping "AuditLog_vendorId_createdAt_idx"';
  END IF;
  IF NOT (index_valid AND index_ready) THEN
    RAISE EXCEPTION 'A13-03: "AuditLog_vendorId_createdAt_id_idx" is not usable (indisvalid=%, indisready=%); not dropping "AuditLog_vendorId_createdAt_idx"', index_valid, index_ready;
  END IF;
  IF right(index_definition, length(' USING btree ("vendorId", "createdAt", id)')) <> ' USING btree ("vendorId", "createdAt", id)' THEN
    RAISE EXCEPTION 'A13-03: "AuditLog_vendorId_createdAt_id_idx" is not a plain b-tree on ("vendorId", "createdAt", id); not dropping "AuditLog_vendorId_createdAt_idx"';
  END IF;
END
$$;
