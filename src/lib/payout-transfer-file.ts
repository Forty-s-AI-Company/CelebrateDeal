import { createHash } from "node:crypto";
import type { AuditLog, PayoutItem, PrismaClient } from "@prisma/client";
import { auditSnapshot, writeAuditLogInTransaction } from "@/lib/audit";
import { resolveStoredBankAccount } from "@/lib/bank-account";
import { toCsv } from "@/lib/csv-export";
import { ledgerCentsToNumber, sumLedgerCents } from "@/lib/ledger-cents";
import { isTransferablePayoutItem, PAYOUT_TRANSFERABLE_STATUSES } from "@/lib/payout-state";

export const PAYOUT_DOWNLOAD_AUDIT_ACTION = "download_payout_csv";

/** Which download records belong to these batches; the audit row of a download is its only record. */
export function payoutDownloadRecordsWhere(batchIds: string[]) {
  return { action: PAYOUT_DOWNLOAD_AUDIT_ACTION, targetType: "PayoutBatch", targetId: { in: batchIds } };
}

type TransferItem = Pick<PayoutItem, "id" | "status" | "retryCount" | "retriedAt" | "createdAt">;
type DownloadRecord = Pick<AuditLog, "id" | "actorId" | "createdAt" | "after">;

/** The `attempt` each item was downloaded with, or null for a download from before A21-04, which named no items. */
function downloadedAttempts(record: DownloadRecord) {
  const after = record.after;
  const items = after !== null && typeof after === "object" && !Array.isArray(after) ? after.items : undefined;
  if (!Array.isArray(items)) return null;
  return new Map(items.flatMap((item) => item !== null && typeof item === "object" && !Array.isArray(item) && typeof item.id === "string" && typeof item.attempt === "number"
    ? [[item.id, item.attempt] as const] : []));
}

function recordNumber(record: DownloadRecord, key: "itemCount" | "totalAmountCents") {
  const after = record.after;
  const value = after !== null && typeof after === "object" && !Array.isArray(after) ? after[key] : undefined;
  return typeof value === "number" ? value : null;
}

/**
 * What the next transfer file of a batch would pay (A21-04 review MAJOR-2).
 *
 * - `needed`: not in any earlier file, or returned by the bank and retried
 *   since (a new attempt, expected to be paid again).
 * - `repeated`: the same attempt is already in an earlier file and its result
 *   is not recorded, so the bank may have it: another file may pay it twice.
 *
 * An attempt is the item's `retryCount`, not a time, so clocks do not matter.
 * An old download without item ids counts for every item that was waiting then.
 * `version` changes with the lists and with every download; a link or a
 * confirmation carries the version its operator saw.
 */
export function planPayoutTransfer<Item extends TransferItem>(batchId: string, items: readonly Item[], downloads: readonly DownloadRecord[]) {
  const records = downloads.map((record) => ({ record, attempts: downloadedAttempts(record) }));
  const inEarlierFile = (item: Item) => records.some(({ record, attempts }) => (attempts
    ? attempts.get(item.id) === item.retryCount
    : (item.retriedAt ?? item.createdAt) <= record.createdAt));
  const transferable = items.filter(isTransferablePayoutItem);
  const repeated = transferable.filter(inEarlierFile);
  const needed = transferable.filter((item) => !repeated.includes(item));
  const attemptsOf = (list: Item[]) => list.map((item) => [item.id, item.retryCount]).sort();
  const version = createHash("sha256")
    .update(JSON.stringify([batchId, attemptsOf(needed), attemptsOf(repeated), downloads.map((record) => record.id).sort()]))
    .digest("hex").slice(0, 32);
  const last = downloads.reduce<DownloadRecord | null>((latest, record) => (!latest || record.createdAt > latest.createdAt ? record : latest), null);
  return {
    needed,
    repeated,
    version,
    lastDownload: last ? { at: last.createdAt, actorId: last.actorId, itemCount: recordNumber(last, "itemCount"), totalAmountCents: recordNumber(last, "totalAmountCents") } : null,
  };
}

/**
 * - `ready`: the file, and its audit row is written.
 * - `already_downloaded`: nothing new to pay; every waiting item is in an earlier file.
 * - `download_changed`: the operator's page no longer shows the current list.
 * - `confirm_repeat`: the full file needs a confirmation of the current list.
 */
export type PayoutTransferFileResult =
  | { status: "ready"; batchNumber: string; csv: string }
  | { status: "missing" | "nothing_to_transfer" | "already_downloaded" | "download_changed" | "confirm_repeat" };

/**
 * Builds the bank transfer file of one batch and records it. Only items still
 * to be paid (`pending`, `retrying`) are ever in it: the operator uploads the
 * whole file, so a paid item would be paid a second time. The default file
 * holds only `needed`; scope `all` is the whole list.
 *
 * The batch row stays locked from reading the earlier downloads to writing
 * this one, so of two simultaneous requests the second one sees the first.
 */
export async function claimPayoutTransferFile(
  db: Pick<PrismaClient, "$transaction">,
  input: { batchId: string; scope: "needed" | "all"; version: string | null; actor: { id: string; role: string } },
): Promise<PayoutTransferFileResult> {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "PayoutBatch" WHERE "id" = ${input.batchId} FOR UPDATE`;
    const batch = await tx.payoutBatch.findUnique({
      where: { id: input.batchId },
      include: { items: { where: { status: { in: [...PAYOUT_TRANSFERABLE_STATUSES] } }, include: { vendor: true, settlement: true }, orderBy: { createdAt: "asc" } } },
    });
    if (!batch) return { status: "missing" };
    if (batch.items.length === 0) return { status: "nothing_to_transfer" };

    const downloads = await tx.auditLog.findMany({ where: payoutDownloadRecordsWhere([batch.id]), select: { id: true, actorId: true, createdAt: true, after: true } });
    const plan = planPayoutTransfer(batch.id, batch.items, downloads);
    const all = input.scope === "all";
    if (input.version !== plan.version) {
      if (all) return { status: "confirm_repeat" };
      return { status: plan.needed.length === 0 ? "already_downloaded" : "download_changed" };
    }
    if (!all && plan.needed.length === 0) return { status: "already_downloaded" };

    const items = all ? batch.items : plan.needed;
    const header = ["批次編號", "商家", "月結月份", "銀行代碼", "銀行帳號", "戶名", "出款金額", "狀態", "出款 reference"];
    const rows = items.map((item) => {
      const bankAccount = resolveStoredBankAccount({
        vendorId: item.vendorId,
        bankAccountEncrypted: item.bankAccountEncrypted,
        legacyAccountName: item.bankAccountDisplayName,
        legacyBankCode: item.bankCodeDisplay,
        legacyAccountNumber: item.bankAccountDisplayNumber,
      });
      return [
        batch.batchNumber,
        item.vendor.name,
        item.settlement?.monthKey ?? "",
        bankAccount.bankCode,
        bankAccount.accountNumber,
        bankAccount.accountName,
        ledgerCentsToNumber(item.payoutAmountCents) / 100,
        item.status,
        item.outcomeReference,
      ];
    });
    const repeatedItemIds = all ? plan.repeated.map((item) => item.id) : [];
    await writeAuditLogInTransaction(tx, {
      actorId: input.actor.id,
      actorLabel: input.actor.role,
      action: PAYOUT_DOWNLOAD_AUDIT_ACTION,
      targetType: "PayoutBatch",
      targetId: batch.id,
      after: auditSnapshot({
        batchNumber: batch.batchNumber,
        scope: input.scope,
        itemCount: items.length,
        items: items.map((item) => ({ id: item.id, attempt: item.retryCount })),
        totalAmountCents: sumLedgerCents(items.map((item) => item.payoutAmountCents)),
        repeatConfirmed: repeatedItemIds.length > 0,
        repeatedItemIds,
      }),
    });
    return { status: "ready", batchNumber: batch.batchNumber, csv: toCsv([header, ...rows]) };
  });
}
