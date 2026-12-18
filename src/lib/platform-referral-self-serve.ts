import { randomInt } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { selfServeReferralCommissionRateBps } from "@/lib/platform-referral-program";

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
type DashboardDb = Pick<
  PrismaClient,
  "platformReferralCode" | "platformReferralCommission" | "platformReferralCommissionLedgerEntry" | "platformReferralPayout" | "$queryRaw"
>;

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

export type PlatformReferralCommissionRow = {
  id: string;
  monthKey: string;
  currency: string;
  /** Commission when the payment was received. */
  originalCents: number;
  /** What remains after refunds, chargebacks and voided payouts (ledger sum). */
  netCents: number;
  reversedCents: number;
  status: PlatformReferralCommissionDisplayStatus;
  partiallyReversed: boolean;
};

export type PlatformReferralDashboard = {
  code: SelfServePlatformReferralCode | null;
  referredVendorCount: number;
  paidVendorCount: number;
  totals: Record<PlatformReferralCommissionDisplayStatus, number>;
  commissionCount: number;
  rows: PlatformReferralCommissionRow[];
};

function payoutBucket(payoutStatus: string | undefined): Exclude<PlatformReferralCommissionDisplayStatus, "reversed"> {
  if (payoutStatus === "paid") return "paid";
  if (payoutStatus === "batched") return "processing";
  return "recorded";
}

function sumsByCommission(groups: { platformReferralCommissionId: string; _sum: { amountCents: number | null } }[]) {
  return new Map(groups.map((group) => [group.platformReferralCommissionId, group._sum.amountCents ?? 0]));
}

/**
 * The signed-in user's referral results. Counts and money cover every
 * referral code the user owns (self-serve or created by an administrator),
 * because commissions are recorded per owner. Nothing about the referred
 * merchants is returned except how many there are: no names, emails, phones
 * or vendor ids.
 */
export async function loadPlatformReferralDashboard(db: DashboardDb, userId: string): Promise<PlatformReferralDashboard> {
  const ownCommission = { ownerUserId: userId } satisfies Prisma.PlatformReferralCommissionWhereInput;
  const [code, referredRows, paidRows, commissions, netGroups, reversedGroups, payouts] = await Promise.all([
    findSelfServePlatformReferralCode(db, userId),
    db.$queryRaw<{ count: number }[]>(Prisma.sql`
      SELECT COUNT(DISTINCT s."vendorId")::int AS "count"
      FROM "PlatformReferralAttribution" a
      JOIN "VendorSubscription" s ON s."id" = a."subscriptionId"
      WHERE a."ownerUserId" = ${userId}`),
    db.$queryRaw<{ count: number }[]>(Prisma.sql`
      SELECT COUNT(DISTINCT c."vendorId")::int AS "count"
      FROM "PlatformReferralCommission" c
      WHERE c."ownerUserId" = ${userId}`),
    db.platformReferralCommission.findMany({
      where: ownCommission,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, monthKey: true, currency: true, status: true, commissionAmountCents: true },
    }),
    db.platformReferralCommissionLedgerEntry.groupBy({
      by: ["platformReferralCommissionId"],
      where: { commission: ownCommission },
      _sum: { amountCents: true },
    }),
    db.platformReferralCommissionLedgerEntry.groupBy({
      by: ["platformReferralCommissionId"],
      where: { commission: ownCommission, amountCents: { lt: 0 } },
      _sum: { amountCents: true },
    }),
    db.platformReferralPayout.findMany({ where: { ownerUserId: userId }, select: { monthKey: true, status: true } }),
  ]);

  const net = sumsByCommission(netGroups);
  const reversed = sumsByCommission(reversedGroups);
  const payoutStatusByMonth = new Map(payouts.map((payout) => [payout.monthKey, payout.status]));
  // Platform plans are charged in TWD only, so the totals add every row.
  const totals: Record<PlatformReferralCommissionDisplayStatus, number> = { recorded: 0, processing: 0, paid: 0, reversed: 0 };
  const rows: PlatformReferralCommissionRow[] = commissions.map((commission) => {
    const netCents = Math.max(0, net.get(commission.id) ?? 0);
    const reversedCents = Math.abs(reversed.get(commission.id) ?? 0);
    const fullyReversed = commission.status === "void" || (netCents === 0 && reversedCents > 0);
    const status = fullyReversed ? "reversed" : payoutBucket(payoutStatusByMonth.get(commission.monthKey));
    if (status !== "reversed") totals[status] += netCents;
    totals.reversed += reversedCents;
    return {
      id: commission.id,
      monthKey: commission.monthKey,
      currency: commission.currency,
      originalCents: commission.commissionAmountCents,
      netCents,
      reversedCents,
      status,
      partiallyReversed: !fullyReversed && reversedCents > 0,
    };
  });

  return {
    code,
    referredVendorCount: referredRows[0]?.count ?? 0,
    paidVendorCount: paidRows[0]?.count ?? 0,
    totals,
    commissionCount: rows.length,
    rows: rows.slice(0, PLATFORM_REFERRAL_DETAIL_LIMIT),
  };
}
