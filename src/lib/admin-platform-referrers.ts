import "server-only";

import { Prisma, type PrismaClient } from "@prisma/client";
import { likeContains, type ReferredVendorFilters } from "@/lib/admin-referred-vendors";
import { countPayingReferredVendors, loadPlatformReferralLevels, type PlatformReferralLevel } from "@/lib/platform-referral-tier";

/**
 * Read model for `/admin/billing/platform-referrers` (A21-10): everyone who
 * owns a platform referral code, with their level, paying merchants, total
 * commission and agreed rates. Callers must already hold
 * `requireFinanceAdmin()`: the list is platform-wide on purpose.
 *
 * Referrers with agreed rates come first, then the highest total commission.
 */

export const PLATFORM_REFERRERS_PATH = "/admin/billing/platform-referrers";
export const PLATFORM_REFERRER_PAGE_SIZE = 50;

/** This list's URL; the path is fixed and `error` / `status` are codes chosen by the server. */
export function platformReferrersHref(filters: Partial<ReferredVendorFilters> = {}, message: { error?: string; status?: string } = {}) {
  const params = new URLSearchParams();
  if (message.error) params.set("error", message.error);
  if (message.status) params.set("status", message.status);
  if (filters.query) params.set("q", filters.query);
  if (filters.page && filters.page > 1) params.set("page", String(filters.page));
  const search = params.toString();
  return `${PLATFORM_REFERRERS_PATH}${search ? `?${search}` : ""}`;
}

export type PlatformReferrerRow = {
  ownerUserId: string;
  name: string;
  email: string;
  accountStatus: string;
  codes: { code: string; selfServe: boolean; isActive: boolean }[];
  /** Total commission in TWD after refunds, chargebacks and voided payouts. */
  commissionCents: number;
  payingVendorCount: number;
  /** null for a referrer who only has codes made by an administrator: those keep their own rate. */
  level: PlatformReferralLevel | null;
  terms: { id: string; discountBps: number; commissionRateBps: number; reason: string; startedAt: Date } | null;
};

type Db = Pick<PrismaClient, "$queryRaw" | "platformReferralCode" | "platformReferralMonthlyTier" | "platformReferralNegotiatedTerms">;
type OwnerRow = { id: string; name: string; email: string; status: string; commission: bigint };

function searchSql(query: string) {
  if (!query) return Prisma.sql`TRUE`;
  const pattern = likeContains(query);
  return Prisma.sql`(
    u."name" ILIKE ${pattern} OR u."email" ILIKE ${pattern}
    OR EXISTS (SELECT 1 FROM "PlatformReferralCode" k WHERE k."ownerUserId" = u."id" AND k."code" ILIKE ${pattern})
  )`;
}

/** One page of referrers. Queries run in order: staging's Transaction Pooler has one connection. A page past the end shows the last page. */
export async function listPlatformReferrers(db: Db, filters: ReferredVendorFilters, now = new Date()) {
  const where = Prisma.sql`EXISTS (SELECT 1 FROM "PlatformReferralCode" own WHERE own."ownerUserId" = u."id") AND ${searchSql(filters.query)}`;
  const counted = await db.$queryRaw<{ total: number }[]>(Prisma.sql`SELECT COUNT(*)::int AS "total" FROM "User" u WHERE ${where}`);
  const total = counted[0]?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / PLATFORM_REFERRER_PAGE_SIZE));
  const page = Math.min(filters.page, pageCount);
  if (total === 0) return { rows: [] as PlatformReferrerRow[], total, page, pageCount };

  const owners = await db.$queryRaw<OwnerRow[]>(Prisma.sql`
    WITH earned AS (
      SELECT c."ownerUserId", SUM(l."amountCents") AS "cents"
      FROM "PlatformReferralCommission" c
      JOIN "PlatformReferralCommissionLedgerEntry" l ON l."platformReferralCommissionId" = c."id"
      WHERE c."currency" = 'TWD'
      GROUP BY c."ownerUserId"
    )
    SELECT u."id", u."name", u."email", u."status"::text AS "status", COALESCE(earned."cents", 0)::bigint AS "commission"
    FROM "User" u
    LEFT JOIN earned ON earned."ownerUserId" = u."id"
    LEFT JOIN "PlatformReferralNegotiatedTerms" terms ON terms."activeOwnerUserId" = u."id"
    WHERE ${where}
    ORDER BY (terms."id" IS NOT NULL) DESC, COALESCE(earned."cents", 0) DESC, u."id"
    LIMIT ${PLATFORM_REFERRER_PAGE_SIZE} OFFSET ${(page - 1) * PLATFORM_REFERRER_PAGE_SIZE}`);
  const ownerIds = owners.map((owner) => owner.id);
  const codes = await db.platformReferralCode.findMany({
    where: { ownerUserId: { in: ownerIds } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { ownerUserId: true, code: true, isActive: true, selfServeOwnerUserId: true },
  });
  const selfServe = new Set(codes.flatMap((code) => code.selfServeOwnerUserId ?? []));
  const levels = await loadPlatformReferralLevels(db, { ownerUserIds: ownerIds.filter((id) => selfServe.has(id)), now });
  const counts = await countPayingReferredVendors(db, { ownerUserIds: ownerIds.filter((id) => !selfServe.has(id)), asOf: now });
  const terms = await db.platformReferralNegotiatedTerms.findMany({
    where: { activeOwnerUserId: { in: ownerIds } },
    select: { id: true, ownerUserId: true, discountBps: true, commissionRateBps: true, reason: true, startedAt: true },
  });
  const termsByOwner = new Map(terms.map(({ ownerUserId, ...row }) => [ownerUserId, row]));

  const rows = owners.map((owner): PlatformReferrerRow => {
    const level = levels.get(owner.id) ?? null;
    return {
      ownerUserId: owner.id,
      name: owner.name,
      email: owner.email,
      accountStatus: owner.status,
      codes: codes.filter((code) => code.ownerUserId === owner.id)
        .map((code) => ({ code: code.code, selfServe: code.selfServeOwnerUserId !== null, isActive: code.isActive })),
      commissionCents: Number(owner.commission),
      payingVendorCount: level?.currentPayingVendorCount ?? counts.get(owner.id) ?? 0,
      level,
      terms: termsByOwner.get(owner.id) ?? null,
    };
  });
  return { rows, total, page, pageCount };
}
