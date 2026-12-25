import "server-only";

import { Prisma, type PrismaClient } from "@prisma/client";
import { GIVEN_UP_PLATFORM_SUBSCRIPTION_STATUSES } from "@/lib/platform-referral";

/**
 * Read model for the "被推薦商家" list on `/admin/billing/platform-referral-payouts`.
 * Callers must already hold `requireFinanceAdmin()`: the list is platform-wide
 * on purpose, so nothing here is scoped to a vendor.
 *
 * One row per vendor that has a platform referral attribution, a platform
 * referral commission or a stop row, so no vendor can drop off the list: every
 * one is reachable by paging or by searching. Vendors stopped now come first,
 * then the newest plan selections. An attribution kept by a failed or given-up
 * checkout (GIVEN_UP_PLATFORM_SUBSCRIPTION_STATUSES) lists nobody by itself; it only names
 * the referrer of a vendor that is listed because of its stop row.
 */

export const PLATFORM_REFERRAL_PAYOUTS_PATH = "/admin/billing/platform-referral-payouts";
export const REFERRED_VENDORS_ANCHOR = "referred-vendors";
export const REFERRED_VENDOR_PAGE_SIZE = 50;
export const REFERRED_VENDOR_QUERY_MAX_LENGTH = 100;
/** Offset paging stays bounded; a search narrows anything beyond it. */
const MAX_PAGE = 500;

export type ReferredVendorFilters = { query: string; page: number };

type RawValue = string | string[] | undefined;

function one(value: RawValue) {
  return Array.isArray(value) ? value[0] : value;
}

/** `q` and `page` from the URL (or the action's hidden fields); anything malformed falls back to the first page. */
export function parseReferredVendorFilters(raw: { q?: RawValue; page?: RawValue } | undefined): ReferredVendorFilters {
  const query = (one(raw?.q) ?? "")
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .trim()
    .slice(0, REFERRED_VENDOR_QUERY_MAX_LENGTH)
    // With the u flag this matches only an unpaired half, such as an emoji cut in two by the limit.
    .replace(/[\ud800-\udfff]/gu, "")
    .trim();
  const pageText = one(raw?.page)?.trim() ?? "";
  const page = /^\d{1,4}$/u.test(pageText) ? Math.min(Math.max(Number(pageText), 1), MAX_PAGE) : 1;
  return { query, page };
}

/** This page's URL at the referred vendor list; the path is fixed and `error` / `status` are codes chosen by the server. */
export function referredVendorsHref(filters: Partial<ReferredVendorFilters> = {}, message: { error?: string; status?: string } = {}) {
  const params = new URLSearchParams();
  if (message.error) params.set("error", message.error);
  if (message.status) params.set("status", message.status);
  if (filters.query) params.set("q", filters.query);
  if (filters.page && filters.page > 1) params.set("page", String(filters.page));
  const search = params.toString();
  return `${PLATFORM_REFERRAL_PAYOUTS_PATH}${search ? `?${search}` : ""}#${REFERRED_VENDORS_ANCHOR}`;
}

export type ReferredVendorRow = {
  vendorId: string;
  vendorName: string;
  vendorSlug: string;
  /** null only for a vendor that has a stop row but no attribution or commission left. */
  codeSnapshot: string | null;
  ownerEmail: string | null;
  /** null when the vendor has no chosen plan with a referral (its code and referrer then come from its newest commission, or a failed checkout). */
  selectedAt: Date | null;
  stopReason: string | null;
  stoppedAt: Date | null;
  resumedAt: Date | null;
};

type Db = Pick<PrismaClient, "$queryRaw">;

/** The text as a literal LIKE pattern fragment: `%`, `_` and `\` match themselves. */
export function likeContains(text: string) {
  return `%${text.replace(/[\\%_]/gu, (character) => `\\${character}`)}%`;
}

/** Every recorded referral of a vendor: attributions (source 0), commissions (source 1) and attributions of failed or given-up checkouts (source 2). */
const REFERRAL_CTE = Prisma.sql`
  referral AS (
    SELECT s."vendorId", a."ownerUserId", a."codeSnapshot", a."createdAt", a."id",
      CASE WHEN s."status" IN (${Prisma.join([...GIVEN_UP_PLATFORM_SUBSCRIPTION_STATUSES])}) THEN 2 ELSE 0 END AS "source"
    FROM "PlatformReferralAttribution" a
    JOIN "VendorSubscription" s ON s."id" = a."subscriptionId"
    UNION ALL
    SELECT c."vendorId", c."ownerUserId", c."codeSnapshot", c."createdAt", c."id", 1 AS "source"
    FROM "PlatformReferralCommission" c
  ),
  referred AS (
    SELECT "vendorId" FROM referral WHERE "source" < 2
    UNION
    SELECT "vendorId" FROM "PlatformReferralVendorStop"
  )`;

function searchSql(query: string) {
  if (!query) return Prisma.sql`TRUE`;
  const pattern = likeContains(query);
  return Prisma.sql`(
    v."name" ILIKE ${pattern} OR v."slug" ILIKE ${pattern} OR EXISTS (
      SELECT 1 FROM referral r JOIN "User" u ON u."id" = r."ownerUserId"
      WHERE r."vendorId" = v."id"
        AND (u."name" ILIKE ${pattern} OR u."email" ILIKE ${pattern} OR r."codeSnapshot" ILIKE ${pattern})
    )
  )`;
}

/**
 * One page of referred vendors. The two queries run in order, never at the
 * same time: staging's Transaction Pooler has one connection (review A8
 * MINOR-2). A page past the end shows the last page. The search matches the
 * vendor's name or slug, and the name, email or code of any referrer recorded
 * for the vendor.
 */
export async function listReferredVendors(db: Db, filters: ReferredVendorFilters) {
  const where = searchSql(filters.query);
  const counted = await db.$queryRaw<{ total: number }[]>(Prisma.sql`
    WITH ${REFERRAL_CTE}
    SELECT COUNT(*)::int AS "total"
    FROM referred JOIN "Vendor" v ON v."id" = referred."vendorId"
    WHERE ${where}`);
  const total = counted[0]?.total ?? 0;
  const pageCount = Math.min(Math.max(1, Math.ceil(total / REFERRED_VENDOR_PAGE_SIZE)), MAX_PAGE);
  const page = Math.min(filters.page, pageCount);
  if (total === 0) return { rows: [] as ReferredVendorRow[], total, page, pageCount };

  const rows = await db.$queryRaw<ReferredVendorRow[]>(Prisma.sql`
    WITH ${REFERRAL_CTE},
    newest AS (
      SELECT DISTINCT ON ("vendorId") * FROM referral
      ORDER BY "vendorId", "source", "createdAt" DESC, "id" DESC
    )
    SELECT v."id" AS "vendorId", v."name" AS "vendorName", v."slug" AS "vendorSlug",
      n."codeSnapshot", u."email" AS "ownerEmail",
      CASE WHEN n."source" = 0 THEN n."createdAt" END AS "selectedAt",
      st."reason" AS "stopReason", st."stoppedAt", st."resumedAt"
    FROM referred
    JOIN "Vendor" v ON v."id" = referred."vendorId"
    LEFT JOIN newest n ON n."vendorId" = v."id"
    LEFT JOIN "User" u ON u."id" = n."ownerUserId"
    LEFT JOIN "PlatformReferralVendorStop" st ON st."vendorId" = v."id"
    WHERE ${where}
    ORDER BY (st."stoppedAt" IS NOT NULL AND st."resumedAt" IS NULL) DESC,
      CASE WHEN st."resumedAt" IS NULL THEN st."stoppedAt" END DESC NULLS LAST,
      CASE WHEN n."source" = 0 THEN n."createdAt" END DESC NULLS LAST,
      v."id"
    LIMIT ${REFERRED_VENDOR_PAGE_SIZE} OFFSET ${(page - 1) * REFERRED_VENDOR_PAGE_SIZE}`);
  return { rows, total, page, pageCount };
}
