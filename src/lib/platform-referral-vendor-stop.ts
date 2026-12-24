import type { Prisma } from "@prisma/client";

/**
 * Stop / resume the platform referral commissions of one referred vendor
 * (review A8). A stop is per vendor (`PlatformReferralVendorStop.vendorId`
 * unique), never per attribution or subscription, so a new plan selection or
 * an attribution moved to a newer subscription (R-1) cannot get around it.
 *
 * - While stopped (`resumedAt IS NULL`), `accruePlatformReferralCommission`
 *   and `accruePlatformReferralRenewalCommission` create nothing for the
 *   vendor; the payment itself is unaffected.
 * - After a resume, only payments whose checkout (`PaymentTransaction`) was
 *   created at or after `resumedAt` earn again. A payment started before the
 *   resume (during the stop, or before it and paid late) never earns, not
 *   even when its callback is replayed later: the months of the stop are not
 *   paid out afterwards.
 * - Commissions, ledger entries and payouts that already exist are never
 *   touched here; cancelling one goes through refund / payout void.
 *
 * Race with a payment callback: the callback reads the stop row and creates
 * the commission inside its Serializable transaction; the stop reads the
 * vendor's commissions (recorded in the audit log) and writes the stop row
 * inside another Serializable transaction. If both overlap, PostgreSQL sees
 * the read/write dependency in both directions and aborts one of them
 * (P2034); the callback retries and then sees the stop. So a committed stop
 * whose audit record lists N commissions is never followed by a commission
 * the callback created without seeing that stop.
 */

export type PlatformReferralVendorStopDb = Pick<Prisma.TransactionClient, "platformReferralVendorStop" | "paymentTransaction">;

export type PlatformReferralVendorStopAdminDb = Pick<
  Prisma.TransactionClient,
  "platformReferralVendorStop" | "platformReferralCommission" | "vendor"
>;

/** The stop reason a platform administrator must give, in characters. */
export const PLATFORM_REFERRAL_STOP_REASON_MAX_LENGTH = 500;

export class PlatformReferralVendorStopError extends Error {
  constructor(readonly code: "invalid_reason" | "not_referred" | "conflict", message: string) {
    super(message);
    this.name = "PlatformReferralVendorStopError";
  }
}

/**
 * Whether a payment of this vendor may NOT earn a platform referral
 * commission because of a stop. Read inside the caller's transaction.
 */
export async function isPlatformReferralStoppedForPayment(
  db: PlatformReferralVendorStopDb,
  input: { vendorId: string; paymentTransactionId: string },
) {
  const stop = await db.platformReferralVendorStop.findUnique({
    where: { vendorId: input.vendorId },
    select: { resumedAt: true },
  });
  if (!stop) return false;
  if (!stop.resumedAt) return true;
  const payment = await db.paymentTransaction.findFirst({
    where: { id: input.paymentTransactionId, vendorId: input.vendorId },
    select: { createdAt: true },
  });
  // Fail closed: a payment that cannot be bound to this vendor never earns.
  if (!payment) return true;
  // The checkout's creation time, stamped by the app server (Prisma Client
  // fills @default(now()) client-side), same clock as resumedAt. Not the
  // provider's occurredAt and not when the callback was booked: a checkout
  // created before the resume (also one reused when the vendor re-selects the
  // same plan) never earns (review A8 MINOR-1, conservative by design).
  return payment.createdAt.getTime() < stop.resumedAt.getTime();
}

/** Normalized reason, or null when it is blank or too long. */
export function normalizePlatformReferralStopReason(value: string) {
  const reason = value.trim();
  if (reason.length < 1 || reason.length > PLATFORM_REFERRAL_STOP_REASON_MAX_LENGTH) return null;
  return reason;
}

const STOP_SELECT = {
  id: true,
  vendorId: true,
  reason: true,
  stoppedById: true,
  stoppedAt: true,
  resumedAt: true,
  resumedById: true,
} as const;

/** A vendor that has (or had) a platform referral: an attribution or a commission. */
async function assertReferredVendor(db: PlatformReferralVendorStopAdminDb, vendorId: string) {
  const vendor = await db.vendor.findFirst({
    where: {
      id: vendorId,
      OR: [
        { subscriptions: { some: { platformReferralAttribution: { isNot: null } } } },
        { platformReferralCommissions: { some: {} } },
      ],
    },
    select: { id: true },
  });
  if (!vendor) throw new PlatformReferralVendorStopError("not_referred", "找不到有平台推薦紀錄的商家。");
}

/** Count of the vendor's commissions when the stop or resume happened, for the audit record. */
async function commissionCount(db: PlatformReferralVendorStopAdminDb, vendorId: string) {
  return db.platformReferralCommission.count({ where: { vendorId } });
}

/**
 * Stops the vendor's platform referral commissions. Idempotent: an active stop
 * is returned unchanged (`changed: false`). Run in a Serializable transaction.
 */
export async function stopPlatformReferralForVendor(
  db: PlatformReferralVendorStopAdminDb,
  input: { vendorId: string; reason: string; actorId: string; now: Date },
) {
  const reason = normalizePlatformReferralStopReason(input.reason);
  if (!reason) throw new PlatformReferralVendorStopError("invalid_reason", "停止原因不符合長度限制。");
  await assertReferredVendor(db, input.vendorId);

  const before = await db.platformReferralVendorStop.findUnique({ where: { vendorId: input.vendorId }, select: STOP_SELECT });
  const commissionsAtStop = await commissionCount(db, input.vendorId);
  if (before && before.resumedAt === null) return { changed: false as const, before, after: before, commissionCount: commissionsAtStop };

  const data = { reason, stoppedById: input.actorId, stoppedAt: input.now, resumedAt: null, resumedById: null };
  if (before) {
    const claim = await db.platformReferralVendorStop.updateMany({
      where: { id: before.id, vendorId: input.vendorId, resumedAt: { not: null } },
      data,
    });
    if (claim.count !== 1) throw new PlatformReferralVendorStopError("conflict", "停止狀態已被其他操作變更。");
  } else {
    // A concurrent first stop of the same vendor fails on the unique vendorId (P2002).
    await db.platformReferralVendorStop.create({ data: { vendorId: input.vendorId, ...data } });
  }
  const after = await db.platformReferralVendorStop.findUniqueOrThrow({ where: { vendorId: input.vendorId }, select: STOP_SELECT });
  return { changed: true as const, before, after, commissionCount: commissionsAtStop };
}

/**
 * Resumes the vendor's platform referral commissions for payments started from
 * now on. Idempotent: a vendor that is not stopped is returned unchanged
 * (`changed: false`). A vendor with a stop row can always be resumed, also
 * when its attribution was released afterwards (its failed checkout's click
 * was then used by another vendor)
 * and it has no commission: the stop row itself proves the referral existed.
 * Run in a Serializable transaction.
 */
export async function resumePlatformReferralForVendor(
  db: PlatformReferralVendorStopAdminDb,
  input: { vendorId: string; actorId: string; now: Date },
) {
  const before = await db.platformReferralVendorStop.findUnique({ where: { vendorId: input.vendorId }, select: STOP_SELECT });
  if (!before) await assertReferredVendor(db, input.vendorId);
  const commissionsAtResume = await commissionCount(db, input.vendorId);
  if (!before || before.resumedAt !== null) return { changed: false as const, before, after: before, commissionCount: commissionsAtResume };

  // The CHECK keeps resumedAt >= stoppedAt; a clock step back never moves it before the stop.
  const resumedAt = input.now.getTime() < before.stoppedAt.getTime() ? before.stoppedAt : input.now;
  const claim = await db.platformReferralVendorStop.updateMany({
    where: { id: before.id, vendorId: input.vendorId, resumedAt: null },
    data: { resumedAt, resumedById: input.actorId },
  });
  if (claim.count !== 1) throw new PlatformReferralVendorStopError("conflict", "停止狀態已被其他操作變更。");
  const after = await db.platformReferralVendorStop.findUniqueOrThrow({ where: { vendorId: input.vendorId }, select: STOP_SELECT });
  return { changed: true as const, before, after, commissionCount: commissionsAtResume };
}
