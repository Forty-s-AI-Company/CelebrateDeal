-- A7-02 (SEC-09): a per-mailbox cap on registration verification e-mails,
-- across every vendor. Anyone can type any address into a public registration
-- form; without a cap the platform could be used to flood one inbox from many
-- forms and vendors.
--
--   * "EmailDelivery"."platformRecipientHash": nullable, no default. HMAC of
--     the recipient mailbox under a derived key, the same for every vendor
--     (src/lib/email-delivery-pii.ts createPlatformRecipientHash); the existing
--     "recipientHash" is bound to one vendor and cannot be counted across
--     vendors. Set only on registration verification e-mails that were
--     queued, so existing rows (and every other kind of e-mail) stay NULL.
--   * The index the cap reads is built CONCURRENTLY in the next migration
--     (20261208120100_email_delivery_platform_recipient_hash_idx).
--
-- Locks: ADD COLUMN takes ACCESS EXCLUSIVE on "EmailDelivery" for a moment
-- (catalog-only: a nullable column without a default rewrites nothing).
-- lock_timeout 5s stops the migration instead of queueing behind a long
-- transaction and blocking every send meanwhile.
--
-- Forward-only and additive: one nullable column; no existing row changes.
DO $$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
END
$$;

-- AlterTable
ALTER TABLE "EmailDelivery" ADD COLUMN "platformRecipientHash" TEXT;
