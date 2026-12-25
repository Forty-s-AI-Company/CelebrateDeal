import type { Prisma } from "@prisma/client";
import {
  PLATFORM_REFERRAL_MAX_COMMISSION_RATE_BPS,
  PLATFORM_REFERRAL_MAX_DISCOUNT_BPS,
  PLATFORM_REFERRAL_MIN_NEGOTIATED_COMMISSION_RATE_BPS,
} from "@/lib/platform-referral-program";

/**
 * A21-10: rates a platform finance administrator agrees with one self-serve
 * referrer (`PlatformReferralNegotiatedTerms`), inside the program's limits.
 *
 * - The discount applies to new checkouts at once; the commission rate starts
 *   with the next month (platform-referral-tier.ts reads the agreement in
 *   force when a month began).
 * - One agreement is in force per referrer (`activeOwnerUserId` unique). A
 *   change ends the old one and creates a new one in the same transaction;
 *   nothing is overwritten.
 * - Ending it returns the referrer to their level: the discount at once, the
 *   commission rate from the next month.
 *
 * Run both writes in a Serializable transaction with the audit record.
 */
export type PlatformReferralTermsDb = Pick<Prisma.TransactionClient, "platformReferralNegotiatedTerms" | "platformReferralCode">;

export const PLATFORM_REFERRAL_TERMS_REASON_MAX_LENGTH = 500;

export type PlatformReferralTermsErrorCode = "invalid_discount" | "invalid_rate" | "invalid_reason" | "not_referrer" | "conflict";

export class PlatformReferralTermsError extends Error {
  constructor(readonly code: PlatformReferralTermsErrorCode, message: string) {
    super(message);
    this.name = "PlatformReferralTermsError";
  }
}

const TERMS_SELECT = {
  id: true, ownerUserId: true, discountBps: true, commissionRateBps: true, reason: true, startedAt: true, createdById: true,
  endedAt: true, endedById: true, endReason: true,
} satisfies Prisma.PlatformReferralNegotiatedTermsSelect;

function requireReason(value: string) {
  const reason = value.trim();
  if (reason.length < 1 || reason.length > PLATFORM_REFERRAL_TERMS_REASON_MAX_LENGTH) {
    throw new PlatformReferralTermsError("invalid_reason", "原因不符合長度限制。");
  }
  return reason;
}

function inRange(value: number, min: number, max: number) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

async function activeTerms(db: PlatformReferralTermsDb, input: { ownerUserId: string; expectedTermsId: string | null }) {
  const active = await db.platformReferralNegotiatedTerms.findUnique({ where: { activeOwnerUserId: input.ownerUserId }, select: TERMS_SELECT });
  // The administrator decided on what the page showed; anything newer is reviewed first.
  if ((active?.id ?? null) !== input.expectedTermsId) throw new PlatformReferralTermsError("conflict", "個別約定已被其他操作變更。");
  return active;
}

async function closeTerms(
  db: PlatformReferralTermsDb,
  active: { id: string; ownerUserId: string; startedAt: Date },
  input: { reason: string; actorId: string; now: Date },
) {
  // The CHECK keeps endedAt >= startedAt; a clock step back never ends an agreement before it began.
  const endedAt = input.now.getTime() < active.startedAt.getTime() ? active.startedAt : input.now;
  const closed = await db.platformReferralNegotiatedTerms.updateMany({
    where: { id: active.id, ownerUserId: active.ownerUserId, activeOwnerUserId: active.ownerUserId, endedAt: null },
    data: { activeOwnerUserId: null, endedAt, endedById: input.actorId, endReason: input.reason },
  });
  if (closed.count !== 1) throw new PlatformReferralTermsError("conflict", "個別約定已被其他操作變更。");
  return endedAt;
}

/** Agrees new rates with a referrer, ending the agreement in force (`expectedTermsId`, null for none). */
export async function setPlatformReferralTerms(db: PlatformReferralTermsDb, input: {
  ownerUserId: string;
  expectedTermsId: string | null;
  discountBps: number;
  commissionRateBps: number;
  reason: string;
  actorId: string;
  now: Date;
}) {
  if (!inRange(input.discountBps, 0, PLATFORM_REFERRAL_MAX_DISCOUNT_BPS)) {
    throw new PlatformReferralTermsError("invalid_discount", "折扣超出上限。");
  }
  if (!inRange(input.commissionRateBps, PLATFORM_REFERRAL_MIN_NEGOTIATED_COMMISSION_RATE_BPS, PLATFORM_REFERRAL_MAX_COMMISSION_RATE_BPS)) {
    throw new PlatformReferralTermsError("invalid_rate", "佣金比例超出範圍。");
  }
  const reason = requireReason(input.reason);
  // Agreed rates replace a level, and only self-serve codes have one.
  const code = await db.platformReferralCode.findUnique({ where: { selfServeOwnerUserId: input.ownerUserId }, select: { id: true } });
  if (!code) throw new PlatformReferralTermsError("not_referrer", "找不到有自助推薦碼的推薦人。");

  const before = await activeTerms(db, input);
  const startedAt = before ? await closeTerms(db, before, { reason, actorId: input.actorId, now: input.now }) : input.now;
  const after = await db.platformReferralNegotiatedTerms.create({
    data: {
      ownerUserId: input.ownerUserId, activeOwnerUserId: input.ownerUserId, discountBps: input.discountBps, commissionRateBps: input.commissionRateBps,
      reason, startedAt, createdById: input.actorId,
    },
    select: TERMS_SELECT,
  });
  return { before, after };
}

/** Ends the agreement in force; the referrer goes back to their level. */
export async function endPlatformReferralTerms(db: PlatformReferralTermsDb, input: {
  ownerUserId: string;
  expectedTermsId: string;
  reason: string;
  actorId: string;
  now: Date;
}) {
  const reason = requireReason(input.reason);
  const before = await activeTerms(db, input);
  if (!before) throw new PlatformReferralTermsError("conflict", "個別約定已被其他操作變更。");
  await closeTerms(db, before, { reason, actorId: input.actorId, now: input.now });
  const after = await db.platformReferralNegotiatedTerms.findUniqueOrThrow({ where: { id: before.id }, select: TERMS_SELECT });
  return { before, after };
}
