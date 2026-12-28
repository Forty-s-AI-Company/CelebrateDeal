import Link from "next/link";
import { Download, Landmark, RotateCcw } from "lucide-react";
import { markPayoutBatchExportedAction, updatePayoutItemStatusAction } from "@/app/actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { Badge, Card, EmptyState, PageHeader } from "@/components/ui";
import { CancelFailedPayoutForm } from "@/components/billing/cancel-failed-payout-form";
import { requireFinanceAdmin } from "@/lib/auth";
import { statusLabel } from "@/lib/status-labels";
import { maskBankAccount } from "@/lib/bank-account";
import { getDb } from "@/lib/db";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { ledgerCentsToNumber } from "@/lib/ledger-cents";
import { PayoutItemNames, PayoutTransferPanel } from "@/components/billing/payout-transfer-panel";
import { isTransferablePayoutItem, livePayoutItems, parseCancelledPayoutNote } from "@/lib/payout-state";
import { payoutDownloadRecordsWhere, planPayoutTransfer } from "@/lib/payout-transfer-file";

const DEFAULT_ERROR = "出款狀態更新未執行；請重新整理後依目前狀態操作，失敗項目必須填寫原因。";
const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  already_downloaded: "沒有產生匯款檔：這個批次的待匯款項目都已經下載過了，可能是你或另一位財務人員剛下載。",
  download_changed: "沒有產生匯款檔：這個批次的清單或下載紀錄，和你開啟頁面時已經不同。請看下方目前的狀態，再下載一次。",
  confirm_repeat: "沒有產生匯款檔：整批重新下載需要先確認，而且確認只對當時看到的清單有效。請看下方目前的狀態，再決定是否下載。",
  nothing_to_transfer: "這個批次沒有待匯款的項目，所以沒有產生匯款檔。已付款、失敗和已取消的項目不會放進匯款檔。",
  cancel_input: "沒有取消出款：請填寫取消原因（500 字以內），並勾選已向銀行確認款項退回。",
  cancel_not_cancellable: "沒有取消出款：只有「失敗」的項目可以取消。這筆可能已經被標記重試、付款或取消，請看下方目前的狀態。",
  cancel_no_settlement: "沒有取消出款：這筆沒有綁定月結，取消後無法重新出款，請聯絡工程人員處理。",
  cancel_conflict: "沒有取消出款：這筆的月結或金額和出款紀錄不一致，或剛好有人同時操作。請重新整理後再試；仍然失敗時請聯絡工程人員，不要自行重複匯款。",
};

function statusTone(status: string) {
  if (status === "completed" || status === "paid") return "green" as const;
  if (status === "failed") return "orange" as const;
  if (status === "exported" || status === "retrying") return "blue" as const;
  return "gray" as const;
}

export default async function AdminBillingPayoutsPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; result?: string; batch?: string }>;
}) {
  await requireFinanceAdmin();
  const { error, result, batch: requestedBatchId } = await searchParams;
  const db = getDb();
  const batches = await db.payoutBatch.findMany({
    orderBy: { batchDate: "desc" },
    include: {
      items: {
        include: { vendor: true, settlement: true },
        orderBy: { createdAt: "desc" },
      },
    },
  });

  // Earlier downloads matter only while something still waits to be paid.
  const openBatchIds = batches.filter((batch) => batch.items.some(isTransferablePayoutItem)).map((batch) => batch.id);
  const downloads = openBatchIds.length > 0
    ? await db.auditLog.findMany({ where: payoutDownloadRecordsWhere(openBatchIds), select: { id: true, actorId: true, createdAt: true, after: true, targetId: true } })
    : [];
  const plans = new Map(batches.map((batch) => [batch.id, planPayoutTransfer(batch.id, batch.items, downloads.filter((record) => record.targetId === batch.id))]));
  const operatorIds = [...new Set([...plans.values()].flatMap((plan) => plan.lastDownload?.actorId ?? []))];
  const operators = operatorIds.length > 0 ? await db.user.findMany({ where: { id: { in: operatorIds } }, select: { id: true, name: true } }) : [];
  // The address only picks which batch the message is about; everything shown is read above.
  const refusedBatch = batches.find((batch) => batch.id === requestedBatchId);
  const refusedRepeats = refusedBatch ? plans.get(refusedBatch.id)!.repeated : [];

  return (
    <>
      <PageHeader
        title="平台批次出款"
        description="覆核銀行批次轉帳檔、記錄出款成功或失敗，並保留重送狀態。"
        action={<div className="flex flex-wrap gap-4"><Link href="/admin/billing/settlements" className="text-sm font-semibold text-primary hover:underline">回月結管理</Link><Link href="/admin/billing/course-payouts" className="text-sm font-semibold text-primary hover:underline">課程分潤應付</Link><Link href="/admin/billing/platform-referral-payouts" className="text-sm font-semibold text-primary hover:underline">平台推薦應付款</Link></div>}
      />
      {error ? (
        <div role="alert" className="mb-4 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">
          <p>{Object.hasOwn(ERROR_MESSAGES, error) ? ERROR_MESSAGES[error] : DEFAULT_ERROR}</p>
          {refusedRepeats.length > 0 ? (
            <>
              <p className="mt-1 font-semibold">再下載整批會重複的項目（{refusedRepeats.length} 筆）：</p>
              <PayoutItemNames items={refusedRepeats} />
            </>
          ) : null}
          {refusedBatch ? <a href={`#batch-${refusedBatch.id}`} className="inline-flex min-h-11 items-center font-semibold underline">查看批次 {refusedBatch.batchNumber}</a> : null}
        </div>
      ) : null}
      {result === "item_cancelled" ? (
        <p role="status" className="mb-4 rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
          已取消這筆出款，月結已釋放。請先確認商家已更新出款帳戶，再到<Link href="/admin/billing/settlements" className="font-semibold underline">月結管理</Link>把這筆月結放進新的批次；新批次會使用商家目前的出款帳戶。
        </p>
      ) : null}

      {batches.length === 0 ? (
        <EmptyState title="尚無出款批次" description="請先在月結管理鎖定月結，再建立出款批次。" />
      ) : (
        <div className="grid gap-6">
          {batches.map((batch) => {
            const plan = plans.get(batch.id)!;
            const waiting = plan.needed.length + plan.repeated.length > 0;
            const cancelledCount = batch.items.length - livePayoutItems(batch.items).length;
            return (
            <section id={`batch-${batch.id}`} key={batch.id} className="min-w-0 scroll-mt-24">
            <Card className="overflow-hidden p-0">
              <div className="flex flex-col gap-3 border-b border-border px-5 py-4 xl:flex-row xl:items-center xl:justify-between">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-lg font-semibold text-slate-950">{batch.batchNumber}</h2>
                    <Badge tone={statusTone(batch.status)}>{statusLabel("finance", batch.status)}</Badge>
                  </div>
                  <p className="mt-1 text-sm text-slate-500">
                    {formatDateTime(batch.batchDate)} · {batch.totalCount} 筆 · {formatCurrency(ledgerCentsToNumber(batch.totalAmountCents))}
                    {batch.exportedAt ? ` · 已匯出 ${formatDateTime(batch.exportedAt)}` : ""}
                    {cancelledCount > 0 ? ` · 另有 ${cancelledCount} 筆已取消（不計入）` : ""}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {batch.status === "draft" ? (
                    <form action={markPayoutBatchExportedAction}>
                      <CsrfField />
                      <input type="hidden" name="id" value={batch.id} />
                      <FormSubmitButton
                        pendingChildren="標記中…"
                        pendingMessage="正在標記批次匯出狀態，請勿重複送出。"
                        className="inline-flex h-10 items-center gap-2 rounded-md border border-border px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50"
                      >
                        <Download size={16} />
                        標記已匯出
                      </FormSubmitButton>
                    </form>
                  ) : null}
                  {waiting ? null : <p className="text-sm text-slate-500">沒有待匯款的項目</p>}
                </div>
              </div>

              {waiting ? <PayoutTransferPanel batchId={batch.id} plan={plan} lastDownloadBy={operators.find((user) => user.id === plan.lastDownload?.actorId)?.name ?? null} /> : null}

              <div className="overflow-x-auto">
                <table className="w-full min-w-[840px] text-sm">
                  <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
                    <tr>
                      <th className="px-4 py-3">商家</th>
                      <th className="px-4 py-3">銀行與戶名</th>
                      <th className="px-4 py-3">金額</th>
                      <th className="px-4 py-3">狀態</th>
                      <th className="px-4 py-3">出款編號／失敗原因</th>
                      <th className="px-4 py-3">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {batch.items.map((item) => {
                      const bankAccount = maskBankAccount({
                        accountName: item.bankAccountDisplayName,
                        bankCode: item.bankCodeDisplay,
                        accountNumber: item.bankAccountDisplayNumber,
                      });
                      const cancelledNote = parseCancelledPayoutNote(item);
                      return (
                      <tr key={item.id} className="align-top hover:bg-slate-50/70">
                        <td className="px-4 py-4">
                          <p className="font-semibold text-slate-950">{item.vendor.name}</p>
                          <p className="mt-1 text-xs text-slate-500">{item.settlement?.monthKey ?? (cancelledNote ? `原 ${cancelledNote.monthKey} 月結` : "未綁定月結")}</p>
                        </td>
                        <td className="px-4 py-4">
                          <Landmark className="mr-2 inline text-slate-500" size={16} />
                          {bankAccount.bankCode} / {bankAccount.accountNumber}
                          <p className="mt-1 text-slate-600">{bankAccount.accountName}</p>
                        </td>
                        <td className="px-4 py-4 font-bold text-slate-950">{formatCurrency(ledgerCentsToNumber(item.payoutAmountCents))}</td>
                        <td className="px-4 py-4">
                          <Badge tone={statusTone(item.status)}>{statusLabel("finance", item.status)}</Badge>
                          {item.retryCount > 0 ? <p className="mt-1 text-xs text-slate-500"><RotateCcw className="mr-1 inline" size={12} />重送 {item.retryCount} 次</p> : null}
                          {plan.repeated.includes(item) ? <p className="mt-1 text-xs text-orange-800">已下載過，等結果</p> : null}
                        </td>
                        <td className="max-w-56 break-words px-4 py-4 text-slate-500">
                          {item.outcomeReference ? <p className="break-all text-xs text-slate-600">{item.outcomeReference}</p> : cancelledNote ? <><p>銀行退回：{cancelledNote.bankReason}</p><p className="mt-1">取消原因：{cancelledNote.cancelReason}</p></> : item.failReason ?? "-"}
                        </td>
                        <td className="px-4 py-4">
                          <div className="grid gap-2">
                            {item.status === "pending" || item.status === "retrying" ? (
                              <>
                                <form action={updatePayoutItemStatusAction} className="flex flex-wrap gap-2">
                                  <CsrfField />
                                  <input type="hidden" name="id" value={item.id} />
                                  <input type="hidden" name="status" value="paid" />
                                  <input name="outcomeReference" required maxLength={200} placeholder="人工出款編號" className="h-9 w-44 rounded-md border border-border px-2 text-xs" />
                                  <FormSubmitButton
                                    pendingChildren="更新中…"
                                    pendingMessage="正在記錄平台出款結果，請勿重複送出。"
                                    confirmMessage="確認銀行已經完成這筆匯款，並標記為已付款？標記後無法復原。如果還沒匯款，請按取消。"
                                    className="h-9 rounded-md bg-emerald-600 px-3 text-xs font-semibold text-white hover:bg-emerald-700"
                                  >標記已付款</FormSubmitButton>
                                </form>
                                <form action={updatePayoutItemStatusAction} className="flex flex-wrap gap-2">
                                  <CsrfField />
                                  <input type="hidden" name="id" value={item.id} />
                                  <input type="hidden" name="status" value="failed" />
                                  <input name="failReason" required maxLength={500} placeholder="失敗原因" className="h-9 w-40 rounded-md border border-border px-2 text-xs" />
                                  <FormSubmitButton
                                    pendingChildren="更新中…"
                                    pendingMessage="正在記錄平台出款失敗，請勿重複送出。"
                                    confirmDestructive
                                    confirmMessage="確認這筆匯款失敗？標記後這筆可以重新匯款。如果款項其實已經匯出，請按取消，否則可能付兩次。"
                                    className="h-9 rounded-md bg-orange-600 px-3 text-xs font-semibold text-white hover:bg-orange-700"
                                  >標記匯款失敗</FormSubmitButton>
                                </form>
                              </>
                            ) : null}
                            {item.status === "failed" ? (
                              <>
                              <form action={updatePayoutItemStatusAction}>
                                <CsrfField />
                                <input type="hidden" name="id" value={item.id} />
                                <input type="hidden" name="status" value="retrying" />
                                <FormSubmitButton
                                  pendingChildren="更新中…"
                                  pendingMessage="正在把出款項目切換為重試狀態，請勿重複送出。"
                                  confirmMessage="確認重試這筆匯款？請先確認銀行沒有匯出上一次的款項，否則可能付兩次。"
                                  className="h-9 rounded-md border border-border px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                                >標記重試</FormSubmitButton>
                              </form>
                              <p className="max-w-72 text-xs text-slate-500">重試會匯到同一個帳戶。帳戶有誤時，請取消這筆，再用商家更新後的帳戶重新出款。</p>
                              {item.settlement ? <CancelFailedPayoutForm itemId={item.id} label={`${item.vendor.name} ${item.settlement.monthKey}`} /> : null}
                              </>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Card>
            </section>
            );
          })}
        </div>
      )}
    </>
  );
}
