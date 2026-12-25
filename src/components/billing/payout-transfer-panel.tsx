import { Download } from "lucide-react";
import { FormSubmitButton } from "@/components/form-submit-button";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { ledgerCentsToNumber, sumLedgerCents } from "@/lib/ledger-cents";
import type { planPayoutTransfer } from "@/lib/payout-transfer-file";

type PanelItem = Parameters<typeof planPayoutTransfer>[1][number] & {
  payoutAmountCents: bigint | number;
  vendor: { name: string };
  settlement: { monthKey: string } | null;
};
export type PayoutTransferPlan = ReturnType<typeof planPayoutTransfer<PanelItem>>;

const total = (items: PanelItem[]) => formatCurrency(ledgerCentsToNumber(sumLedgerCents(items.map((item) => item.payoutAmountCents))));

/** Which payouts, by merchant, month and amount; a retried one says so, because it is meant to be paid again. */
export function PayoutItemNames({ items }: { items: PanelItem[] }) {
  return (
    <ul className="mt-1 max-h-48 list-disc space-y-0.5 overflow-y-auto pl-5">
      {items.map((item) => (
        <li key={item.id}>
          {item.vendor.name} {item.settlement?.monthKey ?? "未綁定月結"}{item.retryCount > 0 ? `（銀行退回後第 ${item.retryCount} 次重匯）` : ""} {formatCurrency(ledgerCentsToNumber(item.payoutAmountCents))}
        </li>
      ))}
    </ul>
  );
}

/**
 * A21-04: the transfer file downloads of one batch. The default file holds only
 * what still needs a transfer; items already in an earlier file are listed
 * apart, and only the confirmed form puts them into a file again.
 */
export function PayoutTransferPanel({ batchId, plan, lastDownloadBy }: { batchId: string; plan: PayoutTransferPlan; lastDownloadBy: string | null }) {
  const { needed, repeated, version, lastDownload } = plan;
  const path = `/admin/billing/payouts/${batchId}/csv`;
  const returned = needed.filter((item) => item.retryCount > 0);
  const all = needed.length + repeated.length;
  const lastAmount = lastDownload?.totalAmountCents == null ? "金額未記錄" : formatCurrency(lastDownload.totalAmountCents);

  return (
    <div className="grid gap-3 border-b border-border bg-slate-50/60 px-5 py-4 text-sm text-slate-700">
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <p>
          {lastDownload
            ? `上次下載：${formatDateTime(lastDownload.at)}（${lastDownload.itemCount ?? "未記錄"} 筆，${lastAmount}）${lastDownloadBy ? `，下載者 ${lastDownloadBy}` : ""}`
            : "還沒有下載過匯款檔。"}
        </p>
        {/* A plain link: every request is audited, so no prefetch and no client-side second request. */}
        {needed.length > 0 ? (
          <a href={`${path}?seen=${version}`} className="inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-dark">
            <Download size={16} />
            {lastDownload ? "下載需要再匯的項目" : "下載匯款檔"}（{needed.length} 筆）
          </a>
        ) : <p className="text-slate-600">沒有新的待匯款項目</p>}
      </div>

      {returned.length > 0 ? (
        <div>
          <p className="font-semibold text-slate-900">銀行退回後要重匯（{returned.length} 筆），會放進這次的檔案：</p>
          <PayoutItemNames items={returned} />
        </div>
      ) : null}

      {repeated.length > 0 ? (
        <div className="rounded-md border border-orange-200 bg-orange-50 p-3 text-orange-950">
          <p className="font-semibold">已經下載過、還沒標記結果（{repeated.length} 筆，{total(repeated)}）</p>
          <p className="mt-1">銀行可能已經在處理，再匯會重複付款。請先向銀行查詢，在下方標記已付款或失敗。</p>
          <PayoutItemNames items={repeated} />
          <details className="mt-2">
            <summary className="flex min-h-11 cursor-pointer items-center font-semibold underline">先前的檔案沒有送出，要重新下載整批</summary>
            <form action={path} method="get" className="mt-1 grid gap-2">
              <input type="hidden" name="scope" value="all" />
              <label className="flex min-h-11 items-center gap-2">
                <input name="confirm" type="checkbox" required value={version} className="h-4 w-4 shrink-0 accent-orange-600" />
                已確認上面 {repeated.length} 筆先前沒有送交銀行，可以再放進匯款檔
              </label>
              <FormSubmitButton
                pendingChildren="下載中…"
                pendingMessage="正在產生整批匯款檔，請勿重複送出。"
                className="inline-flex h-11 items-center justify-center gap-2 rounded-md border border-orange-300 bg-white px-4 text-sm font-semibold text-orange-900 hover:bg-orange-100 sm:justify-self-start"
              >
                <Download size={16} />
                重新下載整批（{all} 筆）
              </FormSubmitButton>
            </form>
          </details>
        </div>
      ) : null}
    </div>
  );
}
