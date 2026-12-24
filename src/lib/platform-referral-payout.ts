import { Prisma } from "@prisma/client";
import { appendPlatformReferralCommissionLedgerEntry } from "@/lib/platform-referral-commission";
import { settlementMonthKeyOf } from "@/lib/settlement-period";

export type PlatformReferralPayoutDb = Pick<
  Prisma.TransactionClient,
  | "platformReferralAttribution"
  | "platformReferralCommission"
  | "platformReferralCommissionLedgerEntry"
  | "platformReferralPayout"
  | "platformReferralPayoutBatch"
>;

/** Fixed codes the payout page explains; `conflict` is every other refusal. */
export type PlatformReferralPayoutConflictCode = "conflict" | "ledger_changed" | "ledger_unchanged" | "month_not_ended" | "nothing_to_batch";

export class PlatformReferralPayoutMutationConflict extends Error {
  constructor(message: string, readonly code: PlatformReferralPayoutConflictCode = "conflict") {
    super(message);
    this.name = "PlatformReferralPayoutMutationConflict";
  }
}

const LEDGER_CHANGED_MESSAGE = "進批次後有退款或拒付，出款金額和目前的佣金帳目不同，請先重算這筆。";

/** Why a recalculated payout with nothing left to pay is closed (its `outcomeReason`). */
export const PLATFORM_REFERRAL_PAYOUT_NOTHING_LEFT_REASON = "進批次後佣金已因退款或拒付全數沖回，淨額為 0，不需出款。";

/**
 * A21-03: a payout batch is only for a month that is over, so no later payment
 * of that month can still add commission. Months are UTC, as in the
 * settlement (`monthRange`) and in PlatformReferralCommission.monthKey.
 * Same rule as settlementMonthEnded (A20-11, #917); use that one
 * once both are merged.
 */
export function platformReferralPayoutMonthEnded(monthKey: string, now: Date) {
  // YYYY-MM compares in calendar order.
  return monthKey < settlementMonthKeyOf(now);
}

type PlatformReferralPayoutPeriod = {
  monthKey: string;
};

function payoutAmounts(amountCents: number) {
  if (!Number.isSafeInteger(amountCents) || amountCents < 0) {
    throw new PlatformReferralPayoutMutationConflict("平台推薦 payout 淨額不可為負數或非整數。");
  }
  return {
    commissionAmountCents: amountCents,
    adjustmentAmountCents: 0,
    finalAmountCents: amountCents,
  };
}

function requiredText(value: string, field: string) {
  const normalized = value.normalize("NFKC").trim();
  if (!normalized) throw new PlatformReferralPayoutMutationConflict(`${field} 不可為空白。`);
  return normalized;
}

function validMonthKey(value: string) {
  const monthKey = requiredText(value, "monthKey");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/u.test(monthKey)) {
    throw new PlatformReferralPayoutMutationConflict("monthKey 格式不正確。");
  }
  return monthKey;
}

async function ownerBalance(
  db: PlatformReferralPayoutDb,
  input: { ownerUserId: string; monthKey: string },
) {
  const aggregate = await db.platformReferralCommissionLedgerEntry.aggregate({
    where: {
      commission: {
        ownerUserId: input.ownerUserId,
        monthKey: input.monthKey,
      },
    },
    _sum: { amountCents: true },
  });
  return aggregate._sum.amountCents ?? 0;
}

export async function platformReferralPayoutBalance(
  db: PlatformReferralPayoutDb,
  input: { ownerUserId: string; monthKey: string },
) {
  const ownerUserId = requiredText(input.ownerUserId, "ownerUserId");
  const monthKey = validMonthKey(input.monthKey);
  return payoutAmounts(await ownerBalance(db, { ownerUserId, monthKey })).finalAmountCents;
}

/** What a payout that is no longer pending should add up to in the ledger: voiding reversed it all. */
function settledLedgerCents(payout: { status: string; finalAmountCents: number }) {
  return payout.status === "void" ? 0 : payout.finalAmountCents;
}

/**
 * Closed by recalculatePlatformReferralPayout because nothing was left to pay.
 * A commission that arrives later for that month reopens it; a payout finance
 * voided keeps its amount and is never reopened.
 */
function closedWithNothingLeft(payout: { status: string; finalAmountCents: number }) {
  return payout.status === "void" && payout.finalAmountCents === 0;
}

/**
 * Syncs a local owner/month payable read model from immutable commission
 * ledger entries. A batched, paid or voided row whose ledger changed since is
 * left alone and left out of the result (A21-03), so one referrer never blocks
 * the month's other referrers; `listPlatformReferralPayoutDifferences` names
 * those rows.
 */
export async function syncPlatformReferralPayoutsForMonth(
  db: PlatformReferralPayoutDb,
  period: PlatformReferralPayoutPeriod,
) {
  const monthKey = validMonthKey(period.monthKey);
  const owners = await db.platformReferralCommission.findMany({
    where: { monthKey },
    select: { ownerUserId: true },
    distinct: ["ownerUserId"],
  });
  const synced = [];
  for (const owner of owners) {
    const amountCents = await platformReferralPayoutBalance(db, { ownerUserId: owner.ownerUserId, monthKey });
    const existing = await db.platformReferralPayout.findUnique({
      where: { ownerUserId_monthKey: { ownerUserId: owner.ownerUserId, monthKey } },
    });
    if (!existing && amountCents === 0) continue;

    const amounts = payoutAmounts(amountCents);
    if (existing) {
      const reopens = closedWithNothingLeft(existing) && amountCents > 0;
      if (existing.status !== "pending" && !reopens) {
        if (settledLedgerCents(existing) === amountCents) synced.push(existing);
        continue;
      }
      const updated = await db.platformReferralPayout.updateMany({
        where: { id: existing.id, status: existing.status, finalAmountCents: existing.finalAmountCents },
        data: reopens ? { ...amounts, status: "pending", outcomeReason: null } : amounts,
      });
      if (updated.count !== 1) throw new PlatformReferralPayoutMutationConflict("平台推薦 payout 已被其他交易變更。");
      synced.push(await db.platformReferralPayout.findUniqueOrThrow({ where: { id: existing.id } }));
      continue;
    }

    synced.push(await db.platformReferralPayout.create({
      data: {
        ownerUserId: owner.ownerUserId,
        monthKey,
        ...amounts,
        status: "pending",
      },
    }));
  }
  return synced;
}

export type PlatformReferralPayoutDifference = {
  payoutId: string;
  ownerUserId: string;
  ownerName: string;
  ownerEmail: string;
  monthKey: string;
  status: string;
  payoutBatchId: string | null;
  /** The amount the payout was batched, paid or closed with. */
  payoutAmountCents: number;
  /** What the commission ledger adds up to now. */
  ledgerAmountCents: number;
  /** Ledger minus payout: negative on a paid row means the referrer was paid too much. */
  differenceCents: number;
};

/**
 * A21-03: every payout that is no longer pending and no longer matches the
 * commission ledger: batched (recalculate it before paying), paid before a
 * refund or chargeback (listed only; nothing is taken back automatically) or
 * voided with commission booked since. Read-only; newest month first.
 */
export async function listPlatformReferralPayoutDifferences(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
  input: { monthKey?: string; limit?: number } = {},
): Promise<PlatformReferralPayoutDifference[]> {
  const month = input.monthKey === undefined ? Prisma.empty : Prisma.sql`AND payout."monthKey" = ${validMonthKey(input.monthKey)}`;
  const rows = await db.$queryRaw<Array<Omit<PlatformReferralPayoutDifference, "ledgerAmountCents" | "differenceCents"> & { ledgerAmountCents: bigint }>>(Prisma.sql`
    SELECT payout."id" AS "payoutId", payout."ownerUserId", owner."name" AS "ownerName", owner."email" AS "ownerEmail",
      payout."monthKey", payout."status", payout."payoutBatchId", payout."finalAmountCents" AS "payoutAmountCents",
      ledger."amountCents" AS "ledgerAmountCents"
    FROM "PlatformReferralPayout" payout
    JOIN "User" owner ON owner."id" = payout."ownerUserId"
    CROSS JOIN LATERAL (
      SELECT COALESCE(SUM(entry."amountCents"), 0)::bigint AS "amountCents"
      FROM "PlatformReferralCommission" commission
      JOIN "PlatformReferralCommissionLedgerEntry" entry ON entry."platformReferralCommissionId" = commission."id"
      WHERE commission."ownerUserId" = payout."ownerUserId" AND commission."monthKey" = payout."monthKey"
    ) ledger
    WHERE payout."status" <> 'pending' ${month}
      AND ledger."amountCents" <> CASE WHEN payout."status" = 'void' THEN 0 ELSE payout."finalAmountCents" END
    ORDER BY payout."monthKey" DESC, payout."id"
    LIMIT ${input.limit ?? 200}
  `);
  return rows.map((row) => {
    const ledgerAmountCents = Number(row.ledgerAmountCents);
    return { ...row, ledgerAmountCents, differenceCents: ledgerAmountCents - settledLedgerCents({ status: row.status, finalAmountCents: row.payoutAmountCents }) };
  });
}

/**
 * Groups pending owner/month rows into an auditable local batch; no transfer
 * is performed. Refused while the month is not over (A21-03).
 */
export async function createPlatformReferralPayoutBatch(
  db: PlatformReferralPayoutDb,
  input: { monthKey: string; batchNumber: string; batchDate: Date; now?: Date },
) {
  const monthKey = validMonthKey(input.monthKey);
  if (!platformReferralPayoutMonthEnded(monthKey, input.now ?? new Date())) {
    throw new PlatformReferralPayoutMutationConflict("這個月份還沒結束，不能建立出款批次。", "month_not_ended");
  }
  const batchNumber = requiredText(input.batchNumber, "batchNumber");
  const existing = await db.platformReferralPayoutBatch.findUnique({ where: { batchNumber } });
  if (existing) {
    if (existing.monthKey !== monthKey) throw new PlatformReferralPayoutMutationConflict("批次月份不可改寫。");
    return existing;
  }

  const payouts = await db.platformReferralPayout.findMany({
    where: { monthKey, status: "pending", payoutBatchId: null, finalAmountCents: { gt: 0 } },
    orderBy: { createdAt: "asc" },
  });
  if (payouts.length === 0) return null;
  const totalAmountCents = payouts.reduce((sum, payout) => sum + payout.finalAmountCents, 0);
  const batch = await db.platformReferralPayoutBatch.create({
    data: {
      batchNumber,
      monthKey,
      batchDate: input.batchDate,
      totalAmountCents,
      totalCount: payouts.length,
      status: "draft",
    },
  });
  for (const payout of payouts) {
    const claimed = await db.platformReferralPayout.updateMany({
      where: { id: payout.id, status: "pending", payoutBatchId: null, finalAmountCents: payout.finalAmountCents },
      data: { payoutBatchId: batch.id, status: "batched" },
    });
    if (claimed.count !== 1) throw new PlatformReferralPayoutMutationConflict("平台推薦 payout 批次 claim 發生競態。");
  }
  return db.platformReferralPayoutBatch.findUniqueOrThrow({ where: { id: batch.id } });
}

/**
 * Records that finance transferred a batched payout (A21-03). The commission
 * ledger is added up again here, inside the caller's Serializable transaction:
 * a refund or chargeback after batching refuses the payment instead of paying
 * the old amount. A refund booked at the same time aborts one of the two
 * transactions (see readPayoutHoldingCommission in platform-referral-commission.ts).
 */
export async function markPlatformReferralPayoutPaid(
  db: PlatformReferralPayoutDb,
  input: { payoutId: string; reference: string; paidAt: Date },
) {
  const payoutId = requiredText(input.payoutId, "payoutId");
  const reference = requiredText(input.reference, "reference");
  if (reference.length > 200) throw new PlatformReferralPayoutMutationConflict("出款憑證過長。");
  const payout = await db.platformReferralPayout.findUnique({ where: { id: payoutId } });
  if (!payout) throw new PlatformReferralPayoutMutationConflict("找不到平台推薦 payout。");
  if (payout.status !== "batched") throw new PlatformReferralPayoutMutationConflict("平台推薦 payout 尚未進入批次。");
  if (payout.finalAmountCents <= 0 || payout.finalAmountCents !== payout.commissionAmountCents + payout.adjustmentAmountCents) {
    throw new PlatformReferralPayoutMutationConflict("平台推薦 payout 金額不一致。");
  }
  if (await platformReferralPayoutBalance(db, payout) !== payout.finalAmountCents) {
    throw new PlatformReferralPayoutMutationConflict(LEDGER_CHANGED_MESSAGE, "ledger_changed");
  }
  const claim = await db.platformReferralPayout.updateMany({
    where: { id: payout.id, status: "batched", finalAmountCents: payout.finalAmountCents },
    data: { status: "paid", outcomeReference: reference, outcomeReason: null, paidAt: input.paidAt },
  });
  if (claim.count !== 1) throw new PlatformReferralPayoutMutationConflict("平台推薦 payout 狀態已被其他交易變更。");
  return { before: payout, payout: await db.platformReferralPayout.findUniqueOrThrow({ where: { id: payout.id } }) };
}

/**
 * Finance action after a refund or chargeback changed a batched payout
 * (A21-03): the payout takes the current ledger amount and leaves its batch
 * for `pending`, so the next batch picks it up; the batch's total and count
 * drop with it. Nothing left to pay closes the payout as `void` with a fixed
 * reason. No ledger entry is written: the refund already wrote it.
 */
export async function recalculatePlatformReferralPayout(db: PlatformReferralPayoutDb, input: { payoutId: string }) {
  const payoutId = requiredText(input.payoutId, "payoutId");
  const payout = await db.platformReferralPayout.findUnique({ where: { id: payoutId } });
  if (!payout) throw new PlatformReferralPayoutMutationConflict("找不到平台推薦 payout。");
  if (payout.status !== "batched" || !payout.payoutBatchId) {
    throw new PlatformReferralPayoutMutationConflict("只有已進批次、尚未出款的平台推薦 payout 可以重算。");
  }
  const amounts = payoutAmounts(await ownerBalance(db, payout));
  if (amounts.finalAmountCents === payout.finalAmountCents) {
    throw new PlatformReferralPayoutMutationConflict("出款金額和目前的佣金帳目相同，不需要重算。", "ledger_unchanged");
  }

  const released = await db.platformReferralPayout.updateMany({
    where: { id: payout.id, status: "batched", payoutBatchId: payout.payoutBatchId, finalAmountCents: payout.finalAmountCents },
    data: {
      ...amounts,
      payoutBatchId: null,
      ...(amounts.finalAmountCents === 0
        ? { status: "void", outcomeReason: PLATFORM_REFERRAL_PAYOUT_NOTHING_LEFT_REASON }
        : { status: "pending" }),
    },
  });
  if (released.count !== 1) throw new PlatformReferralPayoutMutationConflict("平台推薦 payout 狀態已被其他交易變更。");
  const batch = await db.platformReferralPayoutBatch.updateMany({
    where: { id: payout.payoutBatchId, totalCount: { gte: 1 }, totalAmountCents: { gte: payout.finalAmountCents } },
    data: { totalCount: { decrement: 1 }, totalAmountCents: { decrement: payout.finalAmountCents } },
  });
  if (batch.count !== 1) throw new PlatformReferralPayoutMutationConflict("平台推薦 payout 批次總額與筆數不一致。");
  return { before: payout, payout: await db.platformReferralPayout.findUniqueOrThrow({ where: { id: payout.id } }) };
}

/** Voids a local batched payout and appends a negative reversal for each commission balance. */
export async function voidPlatformReferralPayout(
  db: PlatformReferralPayoutDb,
  input: { payoutId: string; reason: string; occurredAt: Date },
) {
  const payoutId = requiredText(input.payoutId, "payoutId");
  const reason = requiredText(input.reason, "reason");
  if (reason.length > 500) throw new PlatformReferralPayoutMutationConflict("void 原因過長。");
  const payout = await db.platformReferralPayout.findUnique({ where: { id: payoutId } });
  if (!payout) throw new PlatformReferralPayoutMutationConflict("找不到平台推薦 payout。");
  if (payout.status === "void") return payout;
  if (payout.status === "paid" || !["pending", "batched"].includes(payout.status)) {
    throw new PlatformReferralPayoutMutationConflict("平台推薦 payout 狀態不可 void。");
  }

  const commissions = await db.platformReferralCommission.findMany({
    where: { ownerUserId: payout.ownerUserId, monthKey: payout.monthKey },
    select: { id: true },
  });
  let currentBalanceCents = 0;
  for (const commission of commissions) {
    const aggregate = await db.platformReferralCommissionLedgerEntry.aggregate({
      where: { platformReferralCommissionId: commission.id },
      _sum: { amountCents: true },
    });
    const balanceCents = aggregate._sum.amountCents ?? 0;
    if (balanceCents < 0) throw new PlatformReferralPayoutMutationConflict("平台推薦 ledger 淨額不可為負數。");
    currentBalanceCents += balanceCents;
    if (balanceCents > 0) {
      await appendPlatformReferralCommissionLedgerEntry(db, {
        commissionId: commission.id,
        entryType: "reversal",
        amountCents: -balanceCents,
        providerName: "finance-admin",
        eventIdentity: `platform-payout:void:${payout.id}:${commission.id}`,
        occurredAt: input.occurredAt,
      });
    }
  }
  if (currentBalanceCents !== payout.commissionAmountCents) {
    // A pending row is refreshed by the next batch; only a batched one is recalculated.
    if (payout.status === "batched") throw new PlatformReferralPayoutMutationConflict(LEDGER_CHANGED_MESSAGE, "ledger_changed");
    throw new PlatformReferralPayoutMutationConflict("平台推薦 payout 與 immutable ledger 金額不一致。");
  }
  const updated = await db.platformReferralPayout.updateMany({
    where: { id: payout.id, status: payout.status, finalAmountCents: payout.finalAmountCents },
    data: { status: "void", outcomeReason: reason, paidAt: null },
  });
  if (updated.count !== 1) throw new PlatformReferralPayoutMutationConflict("平台推薦 payout 狀態已被其他交易變更。");
  return db.platformReferralPayout.findUniqueOrThrow({ where: { id: payout.id } });
}
