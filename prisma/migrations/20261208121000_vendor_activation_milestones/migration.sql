-- A7-08: record the two cheapest activation milestones from the pre-launch
-- review (section 11.3) so "signup -> first publish" and "onboarding
-- completed" can be measured from the platform admin vendor list.
--
-- "firstPublishedAt": the first time something of the vendor became public
-- through a merchant publish action. "onboardingCompletedAt": the first time
-- the onboarding checklist was complete. Both are written once by
-- src/lib/vendor-activation-milestones.ts (conditional UPDATE ... WHERE the
-- column IS NULL); unpublishing or falling back to incomplete never clears
-- them.
--
-- Forward-only and additive: two nullable columns without defaults are a
-- metadata-only change.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "Vendor"
  ADD COLUMN "firstPublishedAt" TIMESTAMP(3),
  ADD COLUMN "onboardingCompletedAt" TIMESTAMP(3);

-- Conservative backfill of "firstPublishedAt" only: the earliest
-- SalesProject."publishedAt" of the vendor (any status, including archived).
-- Republishing a project overwrites its "publishedAt", so the value can be
-- later than the true first publish, never earlier. Vendors that only ever
-- published an independent audience page or a project-less live have no
-- reliable historical timestamp and stay NULL, as does every
-- "onboardingCompletedAt" (completion is computed and was never stored).
-- Raw SQL leaves "Vendor"."updatedAt" untouched. Small tables; one pass.
UPDATE "Vendor" AS v
SET "firstPublishedAt" = p."firstPublishedAt"
FROM (
  SELECT "vendorId", MIN("publishedAt") AS "firstPublishedAt"
  FROM "SalesProject"
  WHERE "publishedAt" IS NOT NULL
  GROUP BY "vendorId"
) AS p
WHERE p."vendorId" = v."id"
  AND v."firstPublishedAt" IS NULL;
