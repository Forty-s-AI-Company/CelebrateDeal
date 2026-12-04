import Link from "next/link";
import { notFound } from "next/navigation";
import { CircleCheck, RotateCcw } from "lucide-react";
import { retryWebhookEventAction } from "@/app/actions/admin-billing-actions";
import { closeManualReconciliationAction } from "@/app/actions/webhook-reconciliation-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { Badge, Card, PageHeader } from "@/components/ui";
import { requireFinanceAdmin } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { formatDateTime } from "@/lib/format";
import { MANUAL_RECONCILIATION_RESOLVED_STATUS, MANUAL_RECONCILIATION_STATUS } from "@/lib/payment-webhook-manual-reconciliation";
import {
  MANUAL_RECONCILIATION_CLOSE_NOTE_MAX_LENGTH,
  MANUAL_RECONCILIATION_CLOSE_REASONS,
} from "@/lib/payment-webhook-manual-reconciliation-close";
import { reconcileWebhookEvent } from "@/lib/reconciliation";
import { redactSensitivePayload } from "@/lib/redaction";

// The webhook retry Server Action can schedule the paid receipt email with
// `after()` inside this limit (see IMMEDIATE_EMAIL_DISPATCH_MAX_DURATION_SECONDS).
export const maxDuration = 60;

function statusTone(status: string) {
  if (status === "processed") return "green" as const;
  if (status === "failed") return "orange" as const;
  if (status === "received") return "blue" as const;
  if (status === MANUAL_RECONCILIATION_STATUS) return "red" as const;
  if (status === MANUAL_RECONCILIATION_RESOLVED_STATUS) return "green" as const;
  return "gray" as const;
}

const CLOSED_HOLD_MESSAGES = {
  removed: "已結案：事件已移出待處理清單，交易的人工對帳保留已移除。被保留的庫存會在保留期限過後，由系統排程的逾期清理依未付款流程釋放（交易與訂單轉為過期、升級折抵額度退回）。金額、付款狀態與退款紀錄都沒有變更。",
  kept: "已結案：事件已移出待處理清單。同一筆交易還有其他待人工對帳事件，交易保留與庫存維持不變；全部結案後才會移除保留。",
  none: "已結案：事件已移出待處理清單。這筆事件沒有需要移除的交易保留（找不到對應交易、交易沒有保留，或交易已不是待付款），交易與庫存都沒有變更。",
} as const;

const CLOSE_RESULT_MESSAGES = {
  already_closed: "這筆事件先前已經結案，這次沒有再做任何變更。",
  not_pending: "這筆事件目前不在「待人工對帳」狀態，沒有變更。",
} as const;

const CLOSE_ERROR_MESSAGES = {
  reason: "請選擇結案原因。",
  note: `備註最多 ${MANUAL_RECONCILIATION_CLOSE_NOTE_MAX_LENGTH} 字。`,
  note_required: "選擇「其他」時請在備註說明原因。",
  confirm: "請勾選確認後再結案。",
  reason_not_allowed: "這筆是「付款後商品已售完」的退款工作，款項已確認收到，只能選「已在金流後台全額退款給買家」或「其他（請在備註說明）」。",
  conflict: "結案時剛好有其他處理（例如金流重送同一筆通知）在更新同一筆資料，這次沒有任何變更。請重新整理頁面確認狀態後再試一次。",
} as const;

function closeResultMessage(query: { close?: string; hold?: string } | undefined) {
  if (query?.close === "closed") return lookupMessage(CLOSED_HOLD_MESSAGES, query.hold) ?? CLOSED_HOLD_MESSAGES.none;
  return lookupMessage(CLOSE_RESULT_MESSAGES, query?.close);
}

function lookupMessage<T extends Record<string, string>>(messages: T, value: unknown) {
  return typeof value === "string" && Object.hasOwn(messages, value) ? messages[value as keyof T] : null;
}

function ManualReconciliationCloseCard({ eventId }: { eventId: string }) {
  return (
    <Card className="mb-6 border-red-200 bg-red-50">
      <h2 className="font-semibold text-red-900">待人工對帳：結案</h2>
      <p className="mt-1 text-sm text-red-800">
        先在金流後台確認並處理完這筆交易，再回來結案。結案只會把這筆事件移出待處理清單，並在同一筆交易沒有其他待處理事件時移除人工對帳保留；
        不會更改任何金額、付款狀態或退款紀錄，也不會呼叫金流。被保留的庫存之後由系統的逾期清理依未付款流程釋放。
      </p>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-red-800">
        <li>若金流之後又送來同一筆通知、或補單排程再次查到同樣的異常，系統會重新列入待人工對帳（可能是同一筆或另開一筆），屆時需要再處理一次。</li>
        <li>選「已在金流後台全額退款給買家」時：結案不會在本系統建立退款紀錄、也不會把交易標成已退款；請確認退款已在金流後台完成，並在備註記下退款日期或金流的退款編號。</li>
      </ul>
      <form action={closeManualReconciliationAction} className="mt-4 grid gap-4 md:max-w-xl">
        <CsrfField />
        <input type="hidden" name="id" value={eventId} />
        <label className="grid gap-1.5 text-sm font-medium text-slate-700">
          結案原因
          <select name="reason" required defaultValue="" className="h-11 rounded-md border border-border-control bg-white px-3 text-sm focus:border-primary">
            <option value="" disabled>請選擇</option>
            {Object.entries(MANUAL_RECONCILIATION_CLOSE_REASONS).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </label>
        <label className="grid gap-1.5 text-sm font-medium text-slate-700">
          備註（選填，選「其他」時必填）
          <textarea
            name="note"
            rows={3}
            maxLength={MANUAL_RECONCILIATION_CLOSE_NOTE_MAX_LENGTH}
            className="rounded-md border border-border-control bg-white px-3 py-2 text-sm focus:border-primary"
          />
          <span className="text-xs font-normal text-slate-600">最多 {MANUAL_RECONCILIATION_CLOSE_NOTE_MAX_LENGTH} 字，請勿填寫卡號或買家個資。</span>
        </label>
        <label className="flex items-start gap-2 text-sm text-slate-800">
          <input type="checkbox" name="confirm" value="yes" required className="mt-1" />
          我已在金流後台確認並處理完這筆交易，了解結案後交易保留會移除、庫存會在保留期限過後釋放。
        </label>
        <div>
          <FormSubmitButton pendingChildren="結案中…" pendingMessage="正在結案這筆待人工對帳事件，請勿重複送出。" className="inline-flex min-h-11 items-center gap-2 rounded-md bg-red-700 px-4 text-sm font-semibold text-white hover:bg-red-800">
            <CircleCheck size={16} />
            結案
          </FormSubmitButton>
        </div>
      </form>
    </Card>
  );
}

function JsonBlock({ value }: { value: unknown }) {
  return (
    <pre className="max-h-[520px] overflow-auto rounded-lg bg-slate-950 p-4 text-xs leading-6 text-slate-100">
      {JSON.stringify(redactSensitivePayload(value), null, 2)}
    </pre>
  );
}

function PayUniDiagnosticsCard({ diagnostics }: { diagnostics: unknown }) {
  const data = diagnostics as {
    payuni?: {
      receivedFields?: string[];
      expectedCheckoutFormFields?: string[];
      encryptInfo?: { present?: boolean; length?: number };
      hashInfo?: { present?: boolean; length?: number };
      hashInfoVerification?: string;
      dashboardChecklist?: string[];
    };
  };
  if (!data?.payuni) return null;

  return (
    <Card className="mb-6 border-blue-100 bg-blue-50/60">
      <div className="grid gap-5 xl:grid-cols-[1.1fr_1fr]">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold text-slate-950">PayUni EncryptInfo / HashInfo 診斷</h2>
            <Badge tone={data.payuni.hashInfoVerification === "pass" ? "green" : data.payuni.hashInfoVerification === "fail" ? "orange" : "gray"}>
              {data.payuni.hashInfoVerification ?? "not_checked"}
            </Badge>
          </div>
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <div className="rounded-lg border border-blue-100 bg-white p-3">
              <p className="text-xs font-semibold uppercase text-slate-500">EncryptInfo</p>
              <p className="mt-1 font-mono text-sm text-slate-800">{data.payuni.encryptInfo?.present ? `present · ${data.payuni.encryptInfo.length} chars` : "missing"}</p>
            </div>
            <div className="rounded-lg border border-blue-100 bg-white p-3">
              <p className="text-xs font-semibold uppercase text-slate-500">HashInfo</p>
              <p className="mt-1 font-mono text-sm text-slate-800">{data.payuni.hashInfo?.present ? `present · ${data.payuni.hashInfo.length} chars` : "missing"}</p>
            </div>
          </div>
          <p className="mt-3 text-sm text-slate-600">
            此區只顯示欄位存在、長度與驗簽結果；HashKey / HashIV 不會被儲存或顯示。
          </p>
        </div>
        <div className="rounded-xl border border-blue-100 bg-white p-4">
          <p className="text-sm font-semibold text-slate-950">Dashboard 設定檢查</p>
          <ul className="mt-3 space-y-2 text-sm text-slate-600">
            {(data.payuni.dashboardChecklist ?? []).map((item) => <li key={item}>- {item}</li>)}
          </ul>
          <p className="mt-4 text-xs text-slate-500">
            Received: {(data.payuni.receivedFields ?? []).join(", ") || "-"}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Expected: {(data.payuni.expectedCheckoutFormFields ?? []).join(", ") || "-"}
          </p>
        </div>
      </div>
    </Card>
  );
}

export default async function AdminBillingWebhookDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<{ close?: string; hold?: string; closeError?: string }>;
}) {
  await requireFinanceAdmin();
  const { id } = await params;
  const query = await searchParams;
  const closeResult = closeResultMessage(query);
  const closeError = lookupMessage(CLOSE_ERROR_MESSAGES, query?.closeError);
  const event = await getDb().webhookEvent.findUnique({
    where: { id },
    include: { vendor: true },
  });
  if (!event) notFound();

  const audits = await getDb().auditLog.findMany({
    where: { targetType: "WebhookEvent", targetId: event.id },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  const reconciliation = await reconcileWebhookEvent(event);

  const payload = event.payload as { raw?: unknown; normalized?: unknown; diagnostics?: unknown };

  return (
    <>
      <PageHeader
        title="Webhook 詳情"
        description={`${event.provider} · ${event.eventId}`}
        action={(
          <div className="flex flex-wrap items-center gap-4">
            {/* No `download` attribute: the route already answers with
                content-disposition: attachment, and a stale MFA step-up must
                be able to navigate to /mfa/verify instead of saving that
                page as a file (A9-a). */}
            <a
              href={`/admin/billing/webhooks/${event.id}/reconciliation`}
              className="text-sm font-semibold text-primary hover:underline"
            >
              匯出對帳 JSON
            </a>
            <Link href="/admin/billing/webhooks" className="text-sm font-semibold text-primary hover:underline">返回列表</Link>
          </div>
        )}
      />

      <div className="mb-6 grid gap-4 md:grid-cols-4">
        <Card>
          <p className="text-sm text-slate-500">狀態</p>
          <p className="mt-2"><Badge tone={statusTone(event.status)}>{event.status}</Badge></p>
        </Card>
        <Card>
          <p className="text-sm text-slate-500">商家</p>
          <p className="mt-2 font-semibold text-slate-950">{event.vendor?.name ?? "-"}</p>
        </Card>
        <Card>
          <p className="text-sm text-slate-500">Retry</p>
          <p className="mt-2 font-semibold text-slate-950">{event.retryCount} / {event.maxRetries}</p>
        </Card>
        <Card>
          <p className="text-sm text-slate-500">處理時間</p>
          <p className="mt-2 text-sm font-semibold text-slate-950">{event.processedAt ? formatDateTime(event.processedAt) : "尚未完成"}</p>
        </Card>
      </div>

      {closeResult ? (
        <p role="status" className="mb-6 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">{closeResult}</p>
      ) : null}
      {/* A conflict is explained whatever the event's state now is: the race that
          caused it may have closed or reopened the event meanwhile. */}
      {closeError && (event.status === MANUAL_RECONCILIATION_STATUS || query?.closeError === "conflict") ? (
        <p role="alert" className="mb-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-medium text-red-800">{closeError}</p>
      ) : null}

      {event.status === MANUAL_RECONCILIATION_STATUS ? <ManualReconciliationCloseCard eventId={event.id} /> : null}

      {event.status === "failed" ? (
        <Card className="mb-6 border-orange-200 bg-orange-50">
          <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div>
              <h2 className="font-semibold text-orange-900">處理失敗</h2>
              <p className="mt-1 text-sm text-orange-700">{event.errorMessage ?? "未記錄錯誤訊息"}</p>
            </div>
            <form action={retryWebhookEventAction}>
              <CsrfField />
              <input type="hidden" name="id" value={event.id} />
              <FormSubmitButton pendingChildren="重送中…" pendingMessage="正在重新處理這筆 webhook，請勿重複送出。" className="inline-flex h-10 items-center gap-2 rounded-md bg-orange-600 px-4 text-sm font-semibold text-white hover:bg-orange-700">
                <RotateCcw size={16} />
                手動重送
              </FormSubmitButton>
            </form>
          </div>
        </Card>
      ) : null}

      <PayUniDiagnosticsCard diagnostics={payload.diagnostics} />

      <div className="grid gap-6 xl:grid-cols-2">
        <Card>
          <h2 className="mb-4 text-lg font-semibold text-slate-950">Raw Payload</h2>
          <JsonBlock value={payload.raw ?? event.payload} />
        </Card>
        <Card>
          <h2 className="mb-4 text-lg font-semibold text-slate-950">Normalized Payload</h2>
          <JsonBlock value={payload.normalized ?? event.payload} />
        </Card>
      </div>

      <Card className="mt-6">
        <h2 className="mb-4 text-lg font-semibold text-slate-950">Reconciliation Checks</h2>
        <div className="grid gap-3">
          {reconciliation.map((check) => (
            <div key={check.key} className="grid gap-3 rounded-lg border border-border p-4 md:grid-cols-[1fr_auto] md:items-start">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-semibold text-slate-950">{check.label}</p>
                  <Badge tone={check.status === "pass" ? "green" : check.status === "warning" ? "orange" : "gray"}>{check.status}</Badge>
                </div>
                {check.detail ? <p className="mt-2 text-sm text-slate-500">{check.detail}</p> : null}
              </div>
              <div className="text-sm text-slate-500 md:text-right">
                <p>Expected: <span className="font-mono text-slate-800">{check.expected}</span></p>
                <p>Actual: <span className="font-mono text-slate-800">{check.actual}</span></p>
              </div>
            </div>
          ))}
        </div>
      </Card>

      <Card className="mt-6">
        <h2 className="mb-4 text-lg font-semibold text-slate-950">相關 Audit Logs</h2>
        <div className="grid gap-3">
          {audits.map((audit) => (
            <div key={audit.id} className="grid gap-2 rounded-lg border border-border p-3 md:grid-cols-[1fr_auto] md:items-center">
              <div>
                <p className="font-semibold text-slate-950">{audit.action}</p>
                <p className="mt-1 text-sm text-slate-500">{audit.actorLabel ?? "system"} · {audit.ipAddress ?? "no-ip"}</p>
              </div>
              <p className="text-sm text-slate-500">{formatDateTime(audit.createdAt)}</p>
            </div>
          ))}
        </div>
      </Card>
    </>
  );
}
