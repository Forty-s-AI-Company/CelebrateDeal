import { Prisma } from "@prisma/client";
import { appendPlatformReferralCommissionLedgerEntry } from "@/lib/platform-referral-commission";
import { settlementMonthEnded } from "@/lib/settlement-period";

export type PlatformReferralPayoutDb = Pick<
  Prisma.TransactionClient,
  | "$queryRaw"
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

type PlatformReferralPayoutPeriod = {
  monthKey: string;
};

/** `carriedCents`: late commission of earlier paid months, paid with this month (A22-05). */
function payoutAmounts(amountCents: number, carriedCents = 0) {
  if (![amountCents, carriedCents].every((cents) => Number.isSafeInteger(cents) && cents >= 0)) {
    throw new PlatformReferralPayoutMutationConflict("平台推薦 payout 淨額不可為負數或非整數。");
  }
  return {
    commissionAmountCents: amountCents,
    adjustmentAmountCents: carriedCents,
    finalAmountCents: amountCents + carriedCents,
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

/** What the month's own ledger should add up to once its payout is no longer pending: voiding reversed it all. */
function settledLedgerCents(payout: { status: string; commissionAmountCents: number }) {
  return payout.status === "void" ? 0 : payout.commissionAmountCents;
}

/**
 * A22-05: a paid month that earned more commission afterwards ("late") is
 * never rewritten; the extra is paid with a later month of the same referrer,
 * as that payout's `adjustmentAmountCents` ("carried"). Which month a carried
 * amount came from is not stored, so both sides are matched per referrer:
 *
 * - late: ledger minus the paid commission amount, paid months only, never
 *   below 0. A month paid too much stays its own negative difference and is
 *   not deducted from anything.
 * - carried: every payout's adjustment except a voided one, so one that is
 *   only pending or batched already reserves its amount. That is what stops a
 *   late amount from being paid twice.
 * - `lateOpenCents`: late and not carried yet; carried amounts settle the
 *   oldest late month first.
 * - `overCarriedCents`: carried, but a refund took the late commission back
 *   since. Put on the payouts that can still be corrected first (pending,
 *   batched), then on the newest paid one.
 *
 * `refreshMonthKey` leaves that month's own adjustment out, for the sync that
 * is about to replace it. Must run in the caller's Serializable transaction
 * when its result is written: two payouts reserving at the same time each read
 * the other's row, so PostgreSQL aborts one of them.
 */
function payoutPositionsSql(filter: { ownerUserId?: string; refreshMonthKey?: string }) {
  const owner = filter.ownerUserId === undefined ? Prisma.empty : Prisma.sql`WHERE payout."ownerUserId" = ${filter.ownerUserId}`;
  const refreshed = filter.refreshMonthKey === undefined ? Prisma.empty : Prisma.sql`OR payout."monthKey" = ${filter.refreshMonthKey}`;
  return Prisma.sql`
    WITH "base" AS (
      SELECT payout."id", payout."ownerUserId", payout."monthKey", payout."status", payout."commissionAmountCents", ledger."ledgerCents",
        CASE WHEN payout."status" = 'void' ${refreshed} THEN 0 ELSE payout."adjustmentAmountCents" END AS "carriedCents",
        CASE WHEN payout."status" = 'paid' THEN GREATEST(ledger."ledgerCents" - payout."commissionAmountCents", 0) ELSE 0 END AS "lateCents"
      FROM "PlatformReferralPayout" payout
      CROSS JOIN LATERAL (
        SELECT COALESCE(SUM(entry."amountCents"), 0)::bigint AS "ledgerCents"
        FROM "PlatformReferralCommission" commission
        JOIN "PlatformReferralCommissionLedgerEntry" entry ON entry."platformReferralCommissionId" = commission."id"
        WHERE commission."ownerUserId" = payout."ownerUserId" AND commission."monthKey" = payout."monthKey"
      ) ledger
      ${owner}
    ), "running" AS (
      SELECT "base".*,
        SUM("lateCents") OVER (PARTITION BY "ownerUserId" ORDER BY "monthKey") AS "lateThrough",
        SUM("lateCents") OVER (PARTITION BY "ownerUserId") AS "lateTotal",
        SUM("carriedCents") OVER (PARTITION BY "ownerUserId") AS "carriedTotal",
        SUM("carriedCents") OVER (
          PARTITION BY "ownerUserId"
          ORDER BY CASE "status" WHEN 'pending' THEN 0 WHEN 'batched' THEN 1 ELSE 2 END, "monthKey" DESC
        ) AS "carriedThrough"
      FROM "base"
    ), "position" AS (
      SELECT "running".*,
        LEAST("lateCents", GREATEST("lateThrough" - "carriedTotal", 0)) AS "lateOpenCents",
        LEAST("carriedCents", GREATEST("carriedTotal" - "lateTotal" - ("carriedThrough" - "carriedCents"), 0)) AS "overCarriedCents"
      FROM "running"
    )`;
}

/** Late commission of months before `monthKey` that no other payout carries, per referrer with any. */
async function openLateCommissionByOwner(db: Pick<PlatformReferralPayoutDb, "$queryRaw">, monthKey: string) {
  const rows = await db.$queryRaw<Array<{ ownerUserId: string; amountCents: bigint }>>(Prisma.sql`
    ${payoutPositionsSql({ refreshMonthKey: monthKey })}
    SELECT "ownerUserId", SUM("lateOpenCents")::bigint AS "amountCents" FROM "position"
    WHERE "monthKey" < ${monthKey} GROUP BY "ownerUserId" HAVING SUM("lateOpenCents") > 0
  `);
  return new Map(rows.map((row) => [row.ownerUserId, Number(row.amountCents)]));
}

/** How much of this payout's carried amount has no late commission behind it any more. */
async function overCarriedCents(db: Pick<PlatformReferralPayoutDb, "$queryRaw">, payout: { id: string; ownerUserId: string; adjustmentAmountCents: number }) {
  if (payout.adjustmentAmountCents === 0) return 0;
  const [row] = await db.$queryRaw<Array<{ amountCents: bigint }>>(Prisma.sql`
    ${payoutPositionsSql({ ownerUserId: payout.ownerUserId })}
    SELECT "overCarriedCents"::bigint AS "amountCents" FROM "position" WHERE "id" = ${payout.id}
  `);
  return Number(row?.amountCents ?? 0);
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
 * those rows. Late commission of earlier paid months is added to the
 * referrer's row, which is created for it when the month earned nothing (A22-05).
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
  const carried = await openLateCommissionByOwner(db, monthKey);
  // A pending row may hold a carried amount only, without a commission of its month.
  const pending = await db.platformReferralPayout.findMany({ where: { monthKey, status: "pending" }, select: { ownerUserId: true } });
  const synced = [];
  for (const ownerUserId of new Set([...owners.map((owner) => owner.ownerUserId), ...pending.map((payout) => payout.ownerUserId), ...carried.keys()])) {
    const amountCents = await platformReferralPayoutBalance(db, { ownerUserId, monthKey });
    const existing = await db.platformReferralPayout.findUnique({
      where: { ownerUserId_monthKey: { ownerUserId, monthKey } },
    });
    const amounts = payoutAmounts(amountCents, carried.get(ownerUserId));
    if (!existing && amounts.finalAmountCents === 0) continue;

    if (existing) {
      const reopens = closedWithNothingLeft(existing) && amounts.finalAmountCents > 0;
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
        ownerUserId,
        monthKey,
        ...amounts,
        status: "pending",
      },
    }));
  }
  return synced;
}

/**
 * For the referrer's own page (A22-05), which adds up commissions by the
 * payout status of their month: what to add to each of those sums so that late
 * commission counts where its money is, and `paid` is what was transferred.
 */
export async function platformReferralPayoutCorrections(db: Pick<PlatformReferralPayoutDb, "$queryRaw">, ownerUserId: string) {
  const rows = await db.$queryRaw<Array<Record<"ledger" | "late" | "carried" | "lateOpen" | "overCarried", bigint> & { monthKey: string; status: string; commissionAmountCents: number }>>(Prisma.sql`
    ${payoutPositionsSql({ ownerUserId })}
    SELECT "monthKey", "status", "commissionAmountCents", "ledgerCents" AS "ledger", "lateCents"::bigint AS "late", "carriedCents"::bigint AS "carried",
      "lateOpenCents"::bigint AS "lateOpen", "overCarriedCents"::bigint AS "overCarried"
    FROM "position" ORDER BY "monthKey"
  `);
  const corrections = { recorded: 0, processing: 0, paid: 0 };
  let carriedAndPaid = 0;
  for (const row of rows) {
    corrections.recorded += Number(row.lateOpen);
    const carried = Number(row.carried);
    if (row.status === "paid") {
      // The month's sum follows the ledger; what was transferred is the payout's own amount.
      corrections.paid += row.commissionAmountCents - Number(row.ledger) + carried;
      carriedAndPaid += carried;
    } else if (row.status === "batched") {
      corrections.processing += carried - Number(row.overCarried);
    } else if (row.status === "pending") {
      corrections.recorded += carried - Number(row.overCarried);
    }
  }
  // Paid months whose late commission has not been transferred yet; transfers settle the oldest month first.
  const unpaidLateMonths = new Set<string>();
  let late = 0;
  for (const row of rows) {
    late += Number(row.late);
    if (Number(row.late) > 0 && late > carriedAndPaid) unpaidLateMonths.add(row.monthKey);
  }
  return { ...corrections, unpaidLateMonths };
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
  /** What the payout should be now: the commission ledger plus what it carries for earlier months. */
  ledgerAmountCents: number;
  /**
   * That amount minus the payout. Negative on a paid row: the referrer was
   * paid too much. Positive on a paid row: late commission that no later
   * payout carries yet (A22-05).
   */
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
  const rows = await db.$queryRaw<Array<Omit<PlatformReferralPayoutDifference, "ledgerAmountCents" | "differenceCents"> & { differenceCents: bigint }>>(Prisma.sql`
    ${payoutPositionsSql({})}, "difference" AS (
      SELECT "id", (CASE
        WHEN "status" = 'void' THEN "ledgerCents"
        WHEN "lateCents" > 0 THEN "lateOpenCents"
        ELSE "ledgerCents" - "commissionAmountCents"
      END - "overCarriedCents")::bigint AS "differenceCents"
      FROM "position"
    )
    SELECT payout."id" AS "payoutId", payout."ownerUserId", owner."name" AS "ownerName", owner."email" AS "ownerEmail",
      payout."monthKey", payout."status", payout."payoutBatchId", payout."finalAmountCents" AS "payoutAmountCents",
      difference."differenceCents"
    FROM "difference" difference
    JOIN "PlatformReferralPayout" payout ON payout."id" = difference."id"
    JOIN "User" owner ON owner."id" = payout."ownerUserId"
    WHERE payout."status" <> 'pending' AND difference."differenceCents" <> 0 ${month}
    ORDER BY payout."monthKey" DESC, payout."id"
    LIMIT ${input.limit ?? 200}
  `);
  return rows.map((row) => {
    const differenceCents = Number(row.differenceCents);
    return { ...row, differenceCents, ledgerAmountCents: (row.status === "void" ? 0 : row.payoutAmountCents) + differenceCents };
  });
}

/**
 * Groups pending owner/month rows into an auditable local batch; no transfer
 * is performed. Refused while the month is not over (A21-03, the settlement's
 * own rule), so no later payment of the month can still add commission.
 */
export async function createPlatformReferralPayoutBatch(
  db: PlatformReferralPayoutDb,
  input: { monthKey: string; batchNumber: string; batchDate: Date; now?: Date },
) {
  const monthKey = validMonthKey(input.monthKey);
  if (!settlementMonthEnded(monthKey, input.now ?? new Date())) {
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
  // What it carries for earlier months is checked too: a refund there may have taken it back (A22-05).
  if (await platformReferralPayoutBalance(db, payout) - await overCarriedCents(db, payout) !== payout.commissionAmountCents) {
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
  const amounts = payoutAmounts(await ownerBalance(db, payout), payout.adjustmentAmountCents - await overCarriedCents(db, payout));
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

/**
 * Voids a local batched payout and appends a negative reversal for each
 * commission balance of its month. An amount it carried for earlier months is
 * not reversed: it is still owed and goes to a later month again (A22-05).
 */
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
