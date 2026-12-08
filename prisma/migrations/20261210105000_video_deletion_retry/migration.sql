-- A9-06: automatic retry bookkeeping for videos stuck in `deleting`.
-- New empty table, so plain CREATE INDEX is safe. The composite foreign key
-- keeps every row bound to its Video's vendor and cascades with the Video.
CREATE TABLE "VideoDeletionRetry" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "videoId" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastAttemptAt" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3) NOT NULL,
    "lastErrorCode" TEXT,
    "exhaustedAt" TIMESTAMP(3),
    "leaseUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VideoDeletionRetry_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "VideoDeletionRetry_attempts_nonnegative" CHECK ("attempts" >= 0)
);

CREATE UNIQUE INDEX "VideoDeletionRetry_vendorId_videoId_key"
ON "VideoDeletionRetry"("vendorId", "videoId");

CREATE INDEX "VideoDeletionRetry_exhaustedAt_nextAttemptAt_idx"
ON "VideoDeletionRetry"("exhaustedAt", "nextAttemptAt");

ALTER TABLE "VideoDeletionRetry"
ADD CONSTRAINT "VideoDeletionRetry_vendorId_videoId_fkey"
FOREIGN KEY ("vendorId", "videoId") REFERENCES "Video"("vendorId", "id")
ON DELETE CASCADE ON UPDATE CASCADE;

-- Same defense in depth as every other public table (20261020090000).
ALTER TABLE "VideoDeletionRetry" ENABLE ROW LEVEL SECURITY;
