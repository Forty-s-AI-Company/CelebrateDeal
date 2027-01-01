import { randomInt } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { GIVEN_UP_PLATFORM_SUBSCRIPTION_STATUSES } from "@/lib/platform-referral";
import { platformReferralPayoutCorrections } from "@/lib/platform-referral-payout";
import { selfServeReferralCommissionRateBps } from "@/lib/platform-referral-program";
import { loadPlatformReferralLevels, type PlatformReferralLevel } from "@/lib/platform-referral-tier";

/**
 * Self-serve platform referral codes (step 1 of the platform referral
 * program): any signed-in user gets exactly one code of their own and sees
 * their own referral results. Every read and write here is bound to the
 * signed-in user's id, which callers take from the session, never from a URL
 * or form field.
 */

/** Lower-case letters and digits without look-alikes (0/o, 1/l/i). */
export const PLATFORM_REFERRAL_CODE_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
/** 31^10 ≈ 8.2e14 codes: random, contains no personal data, not guessable. */
export const PLATFORM_REFERRAL_CODE_LENGTH = 10;
const CREATE_ATTEMPTS = 5;
/** Detail rows shown on the page; the totals always cover every commission. */
export const PLATFORM_REFERRAL_DETAIL_LIMIT = 50;

type SelfServeDb = Pick<PrismaClient, "platformReferralCode">;
type DashboardDb = Pick<PrismaClient, "platformReferralCode" | "$queryRaw" | "platformReferralMonthlyTier" | "platformReferralNegotiatedTerms">;

export function generatePlatformReferralCode(pick: (max: number) => number = randomInt) {
  let code = "";
  for (let index = 0; index < PLATFORM_REFERRAL_CODE_LENGTH; index += 1) {
    code += PLATFORM_REFERRAL_CODE_ALPHABET[pick(PLATFORM_REFERRAL_CODE_ALPHABET.length)];
  }
  return code;
}

const selfServeCodeSelect = {
  id: true,
  code: true,
  commissionRateBps: true,
  isActive: true,
  createdAt: true,
} satisfies Prisma.PlatformReferralCodeSelect;

export type SelfServePlatformReferralCode = Prisma.PlatformReferralCodeGetPayload<{ select: typeof selfServeCodeSelect }>;

export async function findSelfServePlatformReferralCode(db: SelfServeDb, userId: string) {
  return db.platformReferralCode.findUnique({
    where: { selfServeOwnerUserId: userId },
    select: selfServeCodeSelect,
  });
}

function isUniqueViolation(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

/**
 * Returns the user's self-serve code, creating it on first use. Concurrent
 * calls for one user cannot create two codes: the unique index on
 * "selfServeOwnerUserId" rejects the second insert, which then reads the
 * winner's row. A collision on the random "code" retries with a new code.
 * The rate comes from the program policy only. A code an administrator
 * deactivated is returned as it is; the user cannot replace it.
 * Codes an administrator created for this user (selfServeOwnerUserId NULL)
 * are never read or changed here.
 */
export async function getOrCreateSelfServePlatformReferralCode(
  db: SelfServeDb,
  input: { userId: string; generateCode?: () => string },
): Promise<{ code: SelfServePlatformReferralCode; created: boolean }> {
  const existing = await findSelfServePlatformReferralCode(db, input.userId);
  if (existing) return { code: existing, created: false };

  const generateCode = input.generateCode ?? (() => generatePlatformReferralCode());
  for (let attempt = 1; attempt <= CREATE_ATTEMPTS; attempt += 1) {
    try {
      const code = await db.platformReferralCode.create({
        data: {
          ownerUserId: input.userId,
          selfServeOwnerUserId: input.userId,
          code: generateCode(),
          commissionRateBps: selfServeReferralCommissionRateBps(),
          isActive: true,
        },
        select: selfServeCodeSelect,
      });
      return { code, created: true };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const winner = await findSelfServePlatformReferralCode(db, input.userId);
      if (winner) return { code: winner, created: false };
      // Otherwise the random code collided with an existing one; try another.
    }
  }
  throw new Error("Could not allocate a unique platform referral code.");
}

export type PlatformReferralCommissionDisplayStatus = "recorded" | "processing" | "paid" | "reversed";

/** Platform plans are charged in TWD; the totals add TWD commissions only (n-2). */
export const PLATFORM_REFERRAL_TOTALS_CURRENCY = "TWD";

export type PlatformReferralCommissionRow = {
  id: string;
  /** The friend's first payment, one of their monthly fees, or a later plan purchase such as an upgrade. */
  kind: "first_payment" | "renewal" | "plan_change";
  /** Month the commission was recorded in; the payout status follows it. */
  monthKey: string;
  /**
   * Month whose fee earned it: a renewal's invoice month (January's fee is
   * paid in February), the payment month for a first payment. Shown to the
   * referrer (review NIT-1).
   */
  serviceMonthKey: string;
  currency: string;
  /** Commission when the payment was received. */
  originalCents: number;
  /** What remains after refunds, chargebacks and voided payouts (ledger sum). */
  netCents: number;
  reversedCents: number;
  status: PlatformReferralCommissionDisplayStatus;
  partiallyReversed: boolean;
  /** A chargeback was opened and has no outcome yet. */
  disputeOpen: boolean;
};

export type PlatformReferralDashboard = {
  code: SelfServePlatformReferralCode | null;
  /** This month's level and rates (A21-10); null until the user has a self-serve code. */
  level: PlatformReferralLevel | null;
  referredVendorCount: number;
  /** Vendors with at least one commission that was not fully refunded, charged back or voided (m-4). */
  paidVendorCount: number;
  /** TWD only. `paid` is what was really transferred, so an amount refunded after its payout is in `paid` and in `reversed`. */
  totals: Record<PlatformReferralCommissionDisplayStatus, number>;
  /** Commissions in another currency: listed in the details, left out of the totals. */
  otherCurrencyCommissionCount: number;
  commissionCount: number;
  rows: PlatformReferralCommissionRow[];
};

/**
 * Status of one commission by the owner's payout for its month: the payout
 * read model is per owner and month and keeps no link to single commissions
 * (docs/domain-workflows.md, known limitation n-3). A commission that arrives
 * after its month was paid is paid with a later month (A22-05), which this
 * cannot see: loadPlatformReferralDashboard corrects it.
 */
const DISPLAY_STATUS_SQL = Prisma.sql`
  CASE
    WHEN per."status" = 'void' OR (per."net" <= 0 AND per."reversed" > 0) THEN 'reversed'
    WHEN p."status" = 'paid' THEN 'paid'
    WHEN p."status" = 'batched' THEN 'processing'
    ELSE 'recorded'
  END`;

function perCommissionSql(userId: string) {
  return Prisma.sql`
    SELECT c."id", c."vendorId", c."currency", c."status", c."monthKey",
      COALESCE(SUM(l."amountCents"), 0)::bigint AS "net",
      COALESCE(SUM(CASE WHEN l."amountCents" < 0 THEN -l."amountCents" ELSE 0 END), 0)::bigint AS "reversed"
    FROM "PlatformReferralCommission" c
    LEFT JOIN "PlatformReferralCommissionLedgerEntry" l ON l."platformReferralCommissionId" = c."id"
    WHERE c."ownerUserId" = ${userId}
    GROUP BY c."id"`;
}

type TotalsRow = { currency: string; bucket: PlatformReferralCommissionDisplayStatus; netCents: bigint; reversedCents: bigint; count: number };
type DetailRow = {
  id: string;
  kind: string;
  monthKey: string;
  serviceMonthKey: string;
  currency: string;
  commissionAmountCents: number;
  net: bigint;
  reversed: bigint;
  bucket: PlatformReferralCommissionDisplayStatus;
  /** Recorded after its month's payout was paid. */
  late: boolean | null;
  disputeOpen: boolean;
};

/**
 * The signed-in user's referral results. Counts and money cover every
 * referral code the user owns (self-serve or created by an administrator),
 * because commissions are recorded per owner. Totals and counts are added up
 * in the database; only the newest PLATFORM_REFERRAL_DETAIL_LIMIT rows are
 * read (n-4). Nothing about the referred merchants is returned except how
 * many there are: no names, emails, phones or vendor ids.
 */
export async function loadPlatformReferralDashboard(db: DashboardDb, userId: string, now = new Date()): Promise<PlatformReferralDashboard> {
  const [code, referredRows, paidRows, totalsRows, detailRows, corrections] = await Promise.all([
    findSelfServePlatformReferralCode(db, userId),
    db.$queryRaw<{ count: number }[]>(Prisma.sql`
      SELECT COUNT(DISTINCT s."vendorId")::int AS "count"
      FROM "PlatformReferralAttribution" a
      JOIN "VendorSubscription" s ON s."id" = a."subscriptionId"
      WHERE a."ownerUserId" = ${userId} AND s."status" NOT IN (${Prisma.join([...GIVEN_UP_PLATFORM_SUBSCRIPTION_STATUSES])})`),
    db.$queryRaw<{ count: number }[]>(Prisma.sql`
      SELECT COUNT(DISTINCT per."vendorId")::int AS "count"
      FROM (${perCommissionSql(userId)}) per
      WHERE per."status" <> 'void' AND per."net" > 0`),
    db.$queryRaw<TotalsRow[]>(Prisma.sql`
      SELECT per."currency" AS "currency", ${DISPLAY_STATUS_SQL} AS "bucket",
        SUM(GREATEST(per."net", 0))::bigint AS "netCents",
        SUM(per."reversed")::bigint AS "reversedCents",
        COUNT(*)::int AS "count"
      FROM (${perCommissionSql(userId)}) per
      LEFT JOIN "PlatformReferralPayout" p ON p."ownerUserId" = ${userId} AND p."monthKey" = per."monthKey"
      GROUP BY 1, 2`),
    db.$queryRaw<DetailRow[]>(Prisma.sql`
      SELECT per."id", c."kind", per."monthKey", c."serviceMonthKey", per."currency", c."commissionAmountCents",
        per."net", per."reversed", ${DISPLAY_STATUS_SQL} AS "bucket", c."createdAt" > p."paidAt" AS "late",
        EXISTS (
          SELECT 1 FROM "PlatformReferralCommissionLedgerEntry" o
          WHERE o."platformReferralCommissionId" = per."id" AND o."entryType" = 'dispute_opened'
            AND NOT EXISTS (
              SELECT 1 FROM "PlatformReferralCommissionLedgerEntry" t
              WHERE t."platformReferralCommissionId" = per."id" AND t."disputeCaseId" = o."disputeCaseId"
                AND t."entryType" IN ('dispute_released', 'dispute_lost')
            )
        ) AS "disputeOpen"
      FROM (${perCommissionSql(userId)}) per
      JOIN "PlatformReferralCommission" c ON c."id" = per."id"
      LEFT JOIN "PlatformReferralPayout" p ON p."ownerUserId" = ${userId} AND p."monthKey" = per."monthKey"
      ORDER BY c."createdAt" DESC, c."id" DESC
      LIMIT ${PLATFORM_REFERRAL_DETAIL_LIMIT}`),
    platformReferralPayoutCorrections(db, userId),
  ]);

  const totals: Record<PlatformReferralCommissionDisplayStatus, number> = { recorded: 0, processing: 0, paid: 0, reversed: 0 };
  let commissionCount = 0;
  let otherCurrencyCommissionCount = 0;
  for (const row of totalsRows) {
    commissionCount += row.count;
    if (row.currency !== PLATFORM_REFERRAL_TOTALS_CURRENCY) {
      // Never add another currency into a TWD total.
      otherCurrencyCommissionCount += row.count;
      continue;
    }
    if (row.bucket !== "reversed") totals[row.bucket] += Number(row.netCents);
    totals.reversed += Number(row.reversedCents);
  }

  for (const status of ["recorded", "processing", "paid"] as const) totals[status] += corrections[status];

  const level = code ? (await loadPlatformReferralLevels(db, { ownerUserIds: [userId], now })).get(userId) ?? null : null;
  const rows: PlatformReferralCommissionRow[] = detailRows.map((row) => {
    const netCents = Math.max(0, Number(row.net));
    const reversedCents = Number(row.reversed);
    const status = row.bucket === "paid" && row.late && corrections.unpaidLateMonths.has(row.monthKey) ? "recorded" : row.bucket;
    return {
      id: row.id,
      kind: row.kind === "renewal" || row.kind === "plan_change" ? row.kind : "first_payment",
      monthKey: row.monthKey,
      serviceMonthKey: row.serviceMonthKey,
      currency: row.currency,
      originalCents: row.commissionAmountCents,
      netCents,
      reversedCents,
      status,
      partiallyReversed: row.bucket !== "reversed" && reversedCents > 0,
      disputeOpen: row.disputeOpen,
    };
  });

  return {
    code,
    level,
    referredVendorCount: referredRows[0]?.count ?? 0,
    paidVendorCount: paidRows[0]?.count ?? 0,
    totals,
    otherCurrencyCommissionCount,
    commissionCount,
    rows,
  };
}
