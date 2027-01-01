import { Prisma } from "@prisma/client";
import { auditSnapshot, writeAuditLogInTransaction } from "@/lib/audit";

/**
 * A22-05: the platform voided a commission this merchant had already recorded
 * as paid, so the money is out and the merchant has to settle it with the
 * affiliate. Nothing extra is stored for the notice:
 * - it exists when a `paid` commission has the platform's one void entry
 *   (`admin:void:<id>`, unique in the append-only ledger), so a commission is
 *   announced once however often the void is sent;
 * - "知道了" writes one audit row, which hides it from then on.
 * The platform's reason stays in the audit log; merchants do not see it.
 */
export const COMMISSION_VOID_NOTICE_DISMISSED_ACTION = "dismiss_affiliate_commission_void_notice";
const NOTICE_LIMIT = 50;

export type CommissionVoidNotice = {
  commissionId: string;
  affiliateName: string | null;
  orderNumber: string | null;
  /** What the void took back; less than the commission after a partial refund. */
  amountCents: number;
};

function openNoticesSql(vendorId: string, commissionId?: string) {
  // Voids are rare, so the audit rows of one vendor's voids lead the query
  // instead of the vendor's whole commission ledger. The void and its audit
  // row commit together (voidAffiliateCommissionAction).
  return Prisma.sql`
    FROM "AffiliateCommission" commission
    JOIN "AffiliateCommissionLedgerEntry" entry
      ON entry."vendorId" = commission."vendorId" AND entry."affiliateCommissionId" = commission."id"
      AND entry."entryType"::text = 'reversal' AND entry."providerName" = 'admin'
      AND entry."eventIdentity" = 'admin:void:' || commission."id" AND entry."amountCents" < 0
    LEFT JOIN "Affiliate" affiliate ON affiliate."vendorId" = commission."vendorId" AND affiliate."id" = commission."affiliateId"
    WHERE commission."vendorId" = ${vendorId} AND commission."status"::text = 'paid'
      ${commissionId === undefined ? Prisma.empty : Prisma.sql`AND commission."id" = ${commissionId}`}
      AND commission."id" IN (
        SELECT voided."targetId" FROM "AuditLog" voided
        WHERE voided."vendorId" = ${vendorId} AND voided."action" = 'void_affiliate_commission'
      )
      AND NOT EXISTS (
        SELECT 1 FROM "AuditLog" dismissed
        WHERE dismissed."targetType" = 'AffiliateCommission' AND dismissed."targetId" = commission."id"
          AND dismissed."vendorId" = ${vendorId} AND dismissed."action" = ${COMMISSION_VOID_NOTICE_DISMISSED_ACTION}
      )`;
}

type Db = Pick<Prisma.TransactionClient, "$queryRaw">;

/** Notices the merchant has not closed, newest void first. The caller has checked the finance role. */
export function listCommissionVoidNotices(db: Db, vendorId: string) {
  return db.$queryRaw<CommissionVoidNotice[]>(Prisma.sql`
    SELECT commission."id" AS "commissionId", COALESCE(affiliate."name", commission."referralCode") AS "affiliateName",
      commission."orderNumber", -entry."amountCents" AS "amountCents"
    ${openNoticesSql(vendorId)}
    ORDER BY entry."createdAt" DESC, commission."id"
    LIMIT ${NOTICE_LIMIT}
  `);
}

export async function countCommissionVoidNotices(db: Db, vendorId: string) {
  const [row] = await db.$queryRaw<Array<{ count: number }>>(Prisma.sql`SELECT COUNT(*)::int AS "count" ${openNoticesSql(vendorId)}`);
  return row?.count ?? 0;
}

/**
 * Closes one notice of this vendor. Another vendor's commission, one without a
 * notice and one already closed all write nothing.
 */
export async function dismissCommissionVoidNotice(
  tx: Pick<Prisma.TransactionClient, "$queryRaw" | "auditLog">,
  input: { vendorId: string; commissionId: string; actor: { id: string; role: string } },
) {
  const open = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT commission."id" ${openNoticesSql(input.vendorId, input.commissionId)}`);
  if (open.length === 0) return false;
  await writeAuditLogInTransaction(tx, {
    vendorId: input.vendorId,
    actorId: input.actor.id,
    actorLabel: input.actor.role,
    action: COMMISSION_VOID_NOTICE_DISMISSED_ACTION,
    targetType: "AffiliateCommission",
    targetId: input.commissionId,
    after: auditSnapshot({ dismissed: true }),
  });
  return true;
}
