import { Prisma } from "@prisma/client";
import {
  PLATFORM_REFERRAL_COUNT_AFTER_DAYS,
  PLATFORM_REFERRAL_OVERDUE_LIMIT_DAYS,
  platformReferralTierById,
  platformReferralTierForCount,
  type PlatformReferralTierId,
} from "@/lib/platform-referral-program";
import { utcMonthKey } from "@/lib/settlement-month-scope";
import { VENDOR_FINANCE_ROLES } from "@/lib/vendor-roles";

/**
 * A21-10: a self-serve referrer's level for one calendar month.
 *
 * The level is decided once a month and stored in
 * `PlatformReferralMonthlyTier` (unique per referrer and month). The daily job
 * writes the current month's rows; a checkout or a payment that needs a month
 * without a row writes it itself in its own transaction. Every time limit is
 * measured from the first moment of the month (UTC, `utcMonthKey`), not from
 * the moment of the calculation, so both give the same level, and a stored row
 * is never changed.
 */

const DAY_MS = 86_400_000;

export type PlatformReferralTierDb = Pick<Prisma.TransactionClient, "$queryRaw" | "platformReferralMonthlyTier" | "platformReferralNegotiatedTerms">;

export type PlatformReferralMonthRates = {
  monthKey: string;
  payingVendorCount: number;
  tier: string;
  discountBps: number;
  commissionRateBps: number;
  /** `negotiated`: the individually agreed rates that were in force when the month began. */
  source: string;
  calculatedAt: Date;
};

const MONTH_SELECT = {
  monthKey: true, payingVendorCount: true, tier: true, discountBps: true, commissionRateBps: true, source: true, calculatedAt: true,
} satisfies Prisma.PlatformReferralMonthlyTierSelect;

export function platformReferralMonthStart(monthKey: string) {
  const start = new Date(`${monthKey}-01T00:00:00.000Z`);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/u.test(monthKey) || Number.isNaN(start.getTime())) throw new Error("推薦等級的月份格式不正確。");
  return start;
}

const utcTimestamp = (value: Date) => Prisma.sql`(${value.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

/**
 * How many referred merchants of each referrer are paying customers, measured
 * at `asOf`. A merchant counts when all of these hold:
 *
 * - a plan payment that earned this referrer a commission was made more than 7
 *   days before `asOf`, and that commission is not void and was not fully taken
 *   back. That is its first payment, or a later plan purchase when the first
 *   payment was refunded (a later purchase never counts earlier than the first
 *   payment would);
 * - it has an active subscription to a paid plan now;
 * - it has no unpaid invoice more than 30 days past its due date at `asOf`;
 * - the platform did not stop its referral commissions;
 * - the referrer holds no finance role in it (the self-referral rule).
 *
 * Referrers without such a merchant are missing from the result (0).
 */
export async function countPayingReferredVendors(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
  input: { ownerUserIds: string[]; asOf: Date },
): Promise<Map<string, number>> {
  if (input.ownerUserIds.length === 0) return new Map();
  const paidBefore = new Date(input.asOf.getTime() - PLATFORM_REFERRAL_COUNT_AFTER_DAYS * DAY_MS);
  const dueBefore = new Date(input.asOf.getTime() - PLATFORM_REFERRAL_OVERDUE_LIMIT_DAYS * DAY_MS);
  const rows = await db.$queryRaw<{ ownerUserId: string; count: number }[]>(Prisma.sql`
    SELECT c."ownerUserId", COUNT(DISTINCT c."vendorId")::int AS "count"
    FROM "PlatformReferralCommission" c
    WHERE c."ownerUserId" IN (${Prisma.join(input.ownerUserIds)})
      AND c."kind" IN ('first_payment', 'plan_change')
      AND c."status" <> 'void'
      AND EXISTS (
        SELECT 1 FROM "PlatformReferralCommissionLedgerEntry" paid
        WHERE paid."platformReferralCommissionId" = c."id" AND paid."entryType" = 'accrual' AND paid."occurredAt" < ${utcTimestamp(paidBefore)}
      )
      AND (
        SELECT COALESCE(SUM(entry."amountCents"), 0) FROM "PlatformReferralCommissionLedgerEntry" entry
        WHERE entry."platformReferralCommissionId" = c."id"
      ) > 0
      AND EXISTS (
        SELECT 1 FROM "VendorSubscription" s JOIN "BillingPlan" p ON p."id" = s."planId"
        WHERE s."vendorId" = c."vendorId" AND s."status" = 'active' AND p."monthlyPriceCents" > 0
      )
      AND NOT EXISTS (
        SELECT 1 FROM "Invoice" i
        WHERE i."vendorId" = c."vendorId" AND i."status" IN ('issued', 'overdue') AND i."totalCents" > 0 AND i."dueAt" < ${utcTimestamp(dueBefore)}
      )
      AND NOT EXISTS (
        SELECT 1 FROM "PlatformReferralVendorStop" stop WHERE stop."vendorId" = c."vendorId" AND stop."resumedAt" IS NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM "VendorMember" m
        WHERE m."vendorId" = c."vendorId" AND m."userId" = c."ownerUserId" AND m."role" IN (${Prisma.join([...VENDOR_FINANCE_ROLES])})
      )
    GROUP BY c."ownerUserId"`);
  return new Map(rows.map((row) => [row.ownerUserId, row.count]));
}

/**
 * What the month's rows of these referrers would say, without storing them.
 * Agreed rates count when they were in force as the month began: rates agreed
 * during a month start with the next one.
 */
async function calculateMonths(db: PlatformReferralTierDb, input: { ownerUserIds: string[]; monthKey: string; now: Date }): Promise<Map<string, PlatformReferralMonthRates>> {
  if (input.ownerUserIds.length === 0) return new Map();
  const monthStart = platformReferralMonthStart(input.monthKey);
  const counts = await countPayingReferredVendors(db, { ownerUserIds: input.ownerUserIds, asOf: monthStart });
  const terms = await db.platformReferralNegotiatedTerms.findMany({
    where: { ownerUserId: { in: input.ownerUserIds }, startedAt: { lt: monthStart }, OR: [{ endedAt: null }, { endedAt: { gte: monthStart } }] },
    // The newest one is read last and wins.
    orderBy: [{ startedAt: "asc" }, { id: "asc" }],
    select: { ownerUserId: true, discountBps: true, commissionRateBps: true },
  });
  const negotiatedByOwner = new Map(terms.map((row) => [row.ownerUserId, row]));
  return new Map(input.ownerUserIds.map((ownerUserId) => {
    const payingVendorCount = counts.get(ownerUserId) ?? 0;
    const tier = platformReferralTierForCount(payingVendorCount);
    const negotiated = negotiatedByOwner.get(ownerUserId);
    return [ownerUserId, {
      monthKey: input.monthKey,
      payingVendorCount,
      tier: tier.id,
      discountBps: (negotiated ?? tier).discountBps,
      commissionRateBps: (negotiated ?? tier).commissionRateBps,
      source: negotiated ? "negotiated" : "tier",
      calculatedAt: input.now,
    }];
  }));
}

async function calculateMonth(db: PlatformReferralTierDb, input: { ownerUserId: string; monthKey: string; now: Date }) {
  const months = await calculateMonths(db, { ownerUserIds: [input.ownerUserId], monthKey: input.monthKey, now: input.now });
  return months.get(input.ownerUserId)!;
}

/** The month's stored rates, or what they would be. Reads only: pages use it. */
export async function readPlatformReferralMonth(db: PlatformReferralTierDb, input: { ownerUserId: string; monthKey: string; now: Date }): Promise<PlatformReferralMonthRates> {
  const stored = await db.platformReferralMonthlyTier.findUnique({
    where: { ownerUserId_monthKey: { ownerUserId: input.ownerUserId, monthKey: input.monthKey } },
    select: MONTH_SELECT,
  });
  return stored ?? calculateMonth(db, input);
}

/**
 * The month's stored rates, calculated and stored first when the job has not
 * run yet. Run it in the caller's Serializable transaction: when another
 * transaction stores the same month at the same moment, one of them is
 * aborted (P2034) and its retry reads the row the other one wrote.
 */
export async function ensurePlatformReferralMonth(db: PlatformReferralTierDb, input: { ownerUserId: string; monthKey: string; now: Date }): Promise<PlatformReferralMonthRates> {
  const where = { ownerUserId_monthKey: { ownerUserId: input.ownerUserId, monthKey: input.monthKey } };
  const stored = await db.platformReferralMonthlyTier.findUnique({ where, select: MONTH_SELECT });
  if (stored) return stored;
  const month = await calculateMonth(db, input);
  await db.platformReferralMonthlyTier.createMany({ data: [{ ownerUserId: input.ownerUserId, ...month }], skipDuplicates: true });
  return db.platformReferralMonthlyTier.findUniqueOrThrow({ where, select: MONTH_SELECT });
}

/**
 * The discount this referrer's new friends get right now. Agreed rates apply
 * from the moment they were agreed until they are ended; otherwise the month's
 * level decides. A month that began with an agreement which has ended since
 * goes back to the level's own discount.
 */
export function currentReferralDiscountBps(
  month: Pick<PlatformReferralMonthRates, "tier" | "source" | "discountBps">,
  activeTerms: { discountBps: number } | null,
): number {
  if (activeTerms) return activeTerms.discountBps;
  return month.source === "negotiated" ? platformReferralTierById(month.tier).discountBps : month.discountBps;
}

/** The agreement in force now, if any. */
export function activePlatformReferralTerms(db: Pick<Prisma.TransactionClient, "platformReferralNegotiatedTerms">, ownerUserId: string) {
  return db.platformReferralNegotiatedTerms.findUnique({
    where: { activeOwnerUserId: ownerUserId },
    select: { id: true, discountBps: true, commissionRateBps: true, startedAt: true },
  });
}

export type PlatformReferralLevel = {
  /** The month the level belongs to. */
  monthKey: string;
  tier: PlatformReferralTierId;
  /** Paying referred merchants when the month began: what the level was decided on. */
  payingVendorCount: number;
  /** Paying referred merchants right now: what the next month looks like. */
  currentPayingVendorCount: number;
  /** The rate of this month's payments. */
  commissionRateBps: number;
  /** What a new friend gets on their first payment now. */
  discountBps: number;
  /** Individually agreed rates are in force now. */
  negotiated: boolean;
  /** The rate that starts next month, when an agreement was made or ended during this one; null when only the level decides it. */
  nextMonthCommissionRateBps: number | null;
};

/**
 * The current level of each of these referrers, for their own page and the
 * platform's list. Reads only, one query at a time (staging's pooler has one
 * connection); callers check who may see it.
 */
export async function loadPlatformReferralLevels(db: PlatformReferralTierDb, input: { ownerUserIds: string[]; now: Date }): Promise<Map<string, PlatformReferralLevel>> {
  const { ownerUserIds, now } = input;
  if (ownerUserIds.length === 0) return new Map();
  const monthKey = utcMonthKey(now);
  const stored = await db.platformReferralMonthlyTier.findMany({
    where: { ownerUserId: { in: ownerUserIds }, monthKey }, select: { ownerUserId: true, ...MONTH_SELECT },
  });
  const months = new Map<string, PlatformReferralMonthRates>(stored.map((row) => [row.ownerUserId, row]));
  const missing = ownerUserIds.filter((ownerUserId) => !months.has(ownerUserId));
  for (const [ownerUserId, month] of await calculateMonths(db, { ownerUserIds: missing, monthKey, now })) months.set(ownerUserId, month);
  const terms = await db.platformReferralNegotiatedTerms.findMany({
    where: { activeOwnerUserId: { in: ownerUserIds } }, select: { ownerUserId: true, discountBps: true, commissionRateBps: true },
  });
  const termsByOwner = new Map(terms.map((row) => [row.ownerUserId, row]));
  const counts = await countPayingReferredVendors(db, { ownerUserIds, asOf: now });

  return new Map(ownerUserIds.map((ownerUserId) => {
    const month = months.get(ownerUserId)!;
    const active = termsByOwner.get(ownerUserId) ?? null;
    const currentPayingVendorCount = counts.get(ownerUserId) ?? 0;
    const next = active?.commissionRateBps
      ?? (month.source === "negotiated" ? platformReferralTierForCount(currentPayingVendorCount).commissionRateBps : null);
    return [ownerUserId, {
      monthKey: month.monthKey,
      tier: platformReferralTierById(month.tier).id,
      payingVendorCount: month.payingVendorCount,
      currentPayingVendorCount,
      commissionRateBps: month.commissionRateBps,
      discountBps: currentReferralDiscountBps(month, active),
      negotiated: active !== null,
      nextMonthCommissionRateBps: next === month.commissionRateBps ? null : next,
    }];
  }));
}

/** The commission rate of a payment made at `occurredAt` for a self-serve referrer, storing the month if needed. */
export async function selfServeCommissionRateBpsAt(db: PlatformReferralTierDb, input: { ownerUserId: string; occurredAt: Date; now?: Date }) {
  const month = await ensurePlatformReferralMonth(db, {
    ownerUserId: input.ownerUserId, monthKey: utcMonthKey(input.occurredAt), now: input.now ?? new Date(),
  });
  return month.commissionRateBps;
}

/** The discount a self-serve referrer's friend gets on a checkout created now, storing the month if needed. */
export async function selfServeDiscountBpsAt(db: PlatformReferralTierDb, input: { ownerUserId: string; now: Date; store: boolean }) {
  const key = { ownerUserId: input.ownerUserId, monthKey: utcMonthKey(input.now), now: input.now };
  const month = input.store ? await ensurePlatformReferralMonth(db, key) : await readPlatformReferralMonth(db, key);
  return currentReferralDiscountBps(month, await activePlatformReferralTerms(db, input.ownerUserId));
}
