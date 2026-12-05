import { NextResponse } from "next/server";
import { requireFinanceAdminStepUp } from "@/lib/finance-step-up";
import { getDb } from "@/lib/db";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { resolveStoredBankAccount } from "@/lib/bank-account";
import { ledgerCentsToNumber } from "@/lib/ledger-cents";
import { CSV_UTF8_BOM, csvAttachmentFilename, csvDownloadHeaders, toCsv } from "@/lib/csv-export";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  // Bank account numbers: export only after a fresh step-up (A9-a).
  const { member } = await requireFinanceAdminStepUp("/admin/billing/payouts");
  const { id } = await params;
  const batch = await getDb().payoutBatch.findUnique({
    where: { id },
    include: { items: { include: { vendor: true, settlement: true }, orderBy: { createdAt: "asc" } } },
  });

  if (!batch) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const header = ["批次編號", "商家", "月結月份", "銀行代碼", "銀行帳號", "戶名", "出款金額", "狀態", "出款 reference"];
  const rows = batch.items.map((item) => {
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
  const csv = toCsv([header, ...rows]);

  await writeAuditLog({
    actorId: member.id,
    actorLabel: member.role,
    action: "download_payout_csv",
    targetType: "PayoutBatch",
    targetId: batch.id,
    after: auditSnapshot({ batchNumber: batch.batchNumber, itemCount: batch.items.length }),
  });

  return new NextResponse(`${CSV_UTF8_BOM}${csv}`, {
    headers: csvDownloadHeaders(csvAttachmentFilename(batch.batchNumber, "payout")),
  });
}
