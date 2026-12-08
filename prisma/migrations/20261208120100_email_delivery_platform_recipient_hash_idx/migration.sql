-- A7-02 (SEC-09): the per-mailbox cap on registration verification e-mails
-- (src/lib/email-delivery.ts verificationRecipientCapReached) reads
--   WHERE "platformRecipientHash" = $1 AND "createdAt" > now - 24 hours
--   ORDER BY "createdAt" DESC LIMIT 20
-- across every vendor. Only queued verification e-mails carry the hash, so
-- the partial index holds just those rows, and one lookup reads at most the
-- daily limit of index entries, however large EmailDelivery grows.
--
-- Partial (WHERE "platformRecipientHash" IS NOT NULL): Prisma 6 cannot
-- express it, so it is not in schema.prisma; it is listed under
-- notComparedByPrismaDiff.partialIndexes in scripts/prisma-drift-allowlist.json
-- and its definition is asserted by src/lib/prisma-unmanaged-indexes.db.test.ts.
--
-- EmailDelivery is written by every send, so the index is built CONCURRENTLY:
-- sending keeps running while it builds. CONCURRENTLY cannot run inside a
-- transaction, and Prisma sends a migration file as one batch, which
-- PostgreSQL runs as one implicit transaction when it holds more than one
-- statement; so this file holds this single statement and nothing else (no DO
-- block, no set_config), same as 20261206120000. lock_timeout therefore comes
-- from the deploy session. IF NOT EXISTS makes a retry a no-op only once the
-- index is valid: a failed or cancelled build leaves an INVALID index of this
-- name, which must be dropped first (runbook §5.2, step 3:
-- DROP INDEX CONCURRENTLY IF EXISTS "EmailDelivery_platformRecipientHash_createdAt_idx";)
-- before `migrate resolve --rolled-back` and the retry.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "EmailDelivery_platformRecipientHash_createdAt_idx"
  ON "EmailDelivery" ("platformRecipientHash", "createdAt")
  WHERE "platformRecipientHash" IS NOT NULL;
