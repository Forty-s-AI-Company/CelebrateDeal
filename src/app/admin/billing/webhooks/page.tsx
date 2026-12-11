import Link from "next/link";
import { RotateCcw, Webhook } from "lucide-react";
import { retryWebhookEventAction } from "@/app/actions/admin-billing-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { Badge, Card, PageHeader } from "@/components/ui";
import { requireFinanceAdmin } from "@/lib/auth";
import { statusLabel } from "@/lib/status-labels";
import { getDb } from "@/lib/db";
import { formatDateTime } from "@/lib/format";
import { MANUAL_RECONCILIATION_STATUS, openOversoldReconciliationWhere } from "@/lib/payment-webhook-manual-reconciliation";

// The webhook retry Server Action can schedule the paid receipt email with
// `after()` inside this limit (see IMMEDIATE_EMAIL_DISPATCH_MAX_DURATION_SECONDS).
export const maxDuration = 60;

function statusTone(status: string) {
  if (status === "processed") return "green" as const;
  if (status === "failed") return "orange" as const;
  if (status === "received") return "blue" as const;
  if (status === MANUAL_RECONCILIATION_STATUS) return "red" as const;
  return "gray" as const;
}

const MANUAL_RECONCILIATION_FILTER = "needs_manual_reconciliation";
/** A7: open refund work items of payments collected after the stock sold out. */
const OVERSOLD_FILTER = "oversold";

function filterLinkClass(active: boolean) {
  return `rounded-full border px-3 py-1 font-semibold ${active ? "border-red-700 bg-red-700 text-white" : "border-border text-slate-700 hover:bg-slate-50"}`;
}

export default async function AdminBillingWebhooksPage({
  searchParams,
}: {
  searchParams?: Promise<{ filter?: string; error?: string }>;
}) {
  await requireFinanceAdmin();
  const query = await searchParams;
  // A8-b: only a fixed filter value narrows the list; anything else shows every event.
  const manualOnly = query?.filter === MANUAL_RECONCILIATION_FILTER;
  const oversoldOnly = query?.filter === OVERSOLD_FILTER;
  const filtered = manualOnly || oversoldOnly;
  const [events, failedCount, queuedCount, reconciliationCount, oversoldCount] = await Promise.all([
    getDb().webhookEvent.findMany({
      ...(manualOnly ? { where: { status: MANUAL_RECONCILIATION_STATUS } } : {}),
      ...(oversoldOnly ? { where: openOversoldReconciliationWhere() } : {}),
      include: { vendor: true },
      orderBy: { createdAt: "desc" },
      take: 50,
    }),
    getDb().webhookEvent.count({ where: { status: "failed" } }),
    getDb().webhookEvent.count({ where: { nextRetryAt: { not: null } } }),
    getDb().webhookEvent.count({ where: { status: MANUAL_RECONCILIATION_STATUS } }),
    getDb().webhookEvent.count({ where: openOversoldReconciliationWhere() }),
  ]);

  return (
    <>
      <PageHeader
        title="系統通知對帳中心"
        description="檢視金流系統通知的原始資料、整理後資料、處理狀態與重送佇列。"
        action={<Link href="/admin/billing/dashboard" className="text-sm font-semibold text-primary hover:underline">回財務總覽</Link>}
      />

      {query?.error === "reconciliation_not_found" ? (
        <p role="alert" className="mb-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-medium text-red-800">
          找不到要結案的事件，沒有任何變更。請從下方清單重新開啟事件。
        </p>
      ) : null}

      <div className="mb-6 grid gap-4 md:grid-cols-4">
        <Card>
          <p className="text-sm text-slate-500">最近事件</p>
          <p className="mt-2 text-3xl font-bold text-slate-950">{events.length}</p>
        </Card>
        <Card className="bg-gradient-to-br from-white to-orange-50">
          <p className="text-sm text-slate-500">Failed</p>
          <p className="mt-2 text-3xl font-bold text-orange-700">{failedCount}</p>
        </Card>
        <Card>
          <p className="text-sm text-slate-500">Retry Queue</p>
          <p className="mt-2 text-3xl font-bold text-slate-950">{queuedCount}</p>
        </Card>
        <Card className="bg-gradient-to-br from-white to-red-50">
          <p className="text-sm text-slate-500">待人工對帳</p>
          <p className="mt-2 text-3xl font-bold text-red-700">{reconciliationCount}</p>
          <p className="mt-1 text-xs text-slate-500">付款服務回報已收款、但系統不自動入帳的通知</p>
          <Link href={`/admin/billing/webhooks?filter=${MANUAL_RECONCILIATION_FILTER}`} className="mt-2 inline-block text-xs font-semibold text-primary hover:underline">只看待人工對帳</Link>
        </Card>
      </div>

      <Card className="overflow-hidden p-0">
        <div className="border-b border-border px-5 py-4">
          <h2 className="flex items-center gap-2 text-lg font-semibold text-slate-950"><Webhook size={18} />事件列表</h2>
          <nav aria-label="篩選事件" className="mt-3 flex flex-wrap gap-2 text-sm">
            <Link
              href="/admin/billing/webhooks"
              aria-current={filtered ? undefined : "page"}
              className={`rounded-full border px-3 py-1 font-semibold ${filtered ? "border-border text-slate-700 hover:bg-slate-50" : "border-primary bg-primary text-white"}`}
            >
              全部
            </Link>
            <Link
              href={`/admin/billing/webhooks?filter=${MANUAL_RECONCILIATION_FILTER}`}
              aria-current={manualOnly ? "page" : undefined}
              className={filterLinkClass(manualOnly)}
            >
              待人工對帳（{reconciliationCount}）
            </Link>
            <Link
              href={`/admin/billing/webhooks?filter=${OVERSOLD_FILTER}`}
              aria-current={oversoldOnly ? "page" : undefined}
              className={filterLinkClass(oversoldOnly)}
            >
              超賣待退款（{oversoldCount}）
            </Link>
          </nav>
        </div>
        <div
          className="overflow-x-auto"
          tabIndex={0}
          role="region"
          aria-label="付款系統通知事件表格，可水平捲動"
        >
          <table className="w-full min-w-[1040px] text-sm">
            <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
              <tr>
                <th className="px-5 py-3">事件</th>
                <th className="px-5 py-3">商家</th>
                <th className="px-5 py-3">狀態</th>
                <th className="px-5 py-3">Retry</th>
                <th className="px-5 py-3">錯誤</th>
                <th className="px-5 py-3">時間</th>
                <th className="px-5 py-3">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {events.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-5 py-8 text-center text-slate-500">
                    {oversoldOnly ? "目前沒有超賣待退款的事件。" : manualOnly ? "目前沒有待人工對帳的事件。" : "目前沒有事件。"}
                  </td>
                </tr>
              ) : null}
              {events.map((event) => (
                <tr key={event.id} className="hover:bg-slate-50/70">
                  <td className="px-5 py-4">
                    <Link href={`/admin/billing/webhooks/${event.id}`} className="font-semibold text-primary hover:underline">{event.provider}</Link>
                    <p className="mt-1 font-mono text-xs text-slate-500">{event.eventId}</p>
                    <p className="mt-1 text-xs text-slate-500">{event.eventType}</p>
                  </td>
                  <td className="px-5 py-4">{event.vendor?.name ?? "-"}</td>
                  <td className="px-5 py-4"><Badge tone={statusTone(event.status)}>{statusLabel("finance", event.status)}</Badge></td>
                  <td className="px-5 py-4 text-slate-500">
                    {event.retryCount} / {event.maxRetries}
                    {event.nextRetryAt ? <p className="mt-1 text-xs">next {formatDateTime(event.nextRetryAt)}</p> : null}
                  </td>
                  <td className="max-w-[260px] truncate px-5 py-4 text-slate-500">{event.errorMessage ?? "-"}</td>
                  <td className="px-5 py-4 text-slate-500">{formatDateTime(event.createdAt)}</td>
                  <td className="px-5 py-4">
                    {event.status === "failed" ? (
                      <form action={retryWebhookEventAction}>
                        <CsrfField />
                        <input type="hidden" name="id" value={event.id} />
                        <FormSubmitButton pendingChildren="重送中…" pendingMessage="正在重新處理系統通知，請勿重複送出。" className="inline-flex h-9 items-center gap-2 rounded-md border border-border px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50">
                          <RotateCcw size={13} />
                          Retry
                        </FormSubmitButton>
                      </form>
                    ) : (
                      <Link href={`/admin/billing/webhooks/${event.id}`} className="text-xs font-semibold text-primary hover:underline">
                        {event.status === MANUAL_RECONCILIATION_STATUS ? "查看並結案" : "查看"}
                      </Link>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </>
  );
}
