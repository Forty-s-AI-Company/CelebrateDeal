-- Live room redesign: the host pushes one product card at a time, picks the
-- card size, and switches the "recent purchases" ticker (and its mobile
-- display) per Live.
--
-- "pushedLiveProductId" / "productPushedAt": the LiveProduct row of this Live
-- the host is pushing now, and when. No foreign key: every read binds the id
-- again to { vendorId, liveId, isVisible = true } and an active product of the
-- same vendor (src/lib/live-product-push.ts), so a product removed from the
-- Live or hidden afterwards reads as "nothing pushed" instead of blocking the
-- LiveProduct delete. Both are set or cleared together (CHECK below).
--
-- "productCardSize": 'small' (default) or 'large'.
-- "purchaseBroadcastEnabled": false makes /api/live-purchase-broadcasts answer
-- an empty list for this Live (default true = the previous behaviour).
-- "purchaseBroadcastShowOnMobile": a display preference for the viewer page.
--
-- Forward-only and additive. Nullable columns and NOT NULL columns with a
-- constant default are metadata-only in PostgreSQL 11+. The CHECKs are added
-- NOT VALID and then validated: every existing row has the defaults, so the
-- VALIDATE scan cannot fail. Both steps run in this one transaction after the
-- ADD COLUMN, which already holds ACCESS EXCLUSIVE on "Live" until commit, so
-- the split does not shorten any lock; it is kept only as the usual pattern
-- ("Live" is small, so the scan is short). Older code never writes these
-- columns, so it keeps working after this migration (registered as compatible
-- in prisma/rollback-compatibility.json).
SET LOCAL lock_timeout = '5s';

ALTER TABLE "Live"
  ADD COLUMN "pushedLiveProductId" TEXT,
  ADD COLUMN "productPushedAt" TIMESTAMP(3),
  ADD COLUMN "productCardSize" TEXT NOT NULL DEFAULT 'small',
  ADD COLUMN "purchaseBroadcastEnabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "purchaseBroadcastShowOnMobile" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "Live"
  ADD CONSTRAINT "Live_productCardSize_check"
    CHECK ("productCardSize" IN ('small', 'large')) NOT VALID,
  ADD CONSTRAINT "Live_productPush_pair_check"
    CHECK (("pushedLiveProductId" IS NULL) = ("productPushedAt" IS NULL)) NOT VALID;

ALTER TABLE "Live" VALIDATE CONSTRAINT "Live_productCardSize_check";
ALTER TABLE "Live" VALIDATE CONSTRAINT "Live_productPush_pair_check";
