"use client";

import { AlertTriangle, Gauge, RotateCcw, Search, SlidersHorizontal } from "lucide-react";
import { useActionState, type ReactNode } from "react";
import {
  manageEmailDeliveriesAction,
  type EmailDeliveryOperationsActionState,
} from "@/app/actions/email-delivery-operations-actions";
import { FormSubmitButton } from "@/components/form-submit-button";
import { Badge, Card } from "@/components/ui";
import { EMAIL_DELIVERY_QUERY_MAX_LENGTH } from "@/lib/email-delivery-operations-contract";
import { describeEmailDeliveryReason, type EmailDeliveryReasonTone } from "@/lib/email-delivery-error-reasons";
import { dailyLimitThreshold } from "@/lib/email-delivery-limits";
import { sumEmailDeliverySentCounts } from "@/lib/email-delivery-status";

type EmailDeliveryListItem = NonNullable<EmailDeliveryOperationsActionState["result"]>["items"][number];

const controlClass = "h-11 rounded-md border border-border-control bg-white px-3 text-sm outline-none transition focus:border-primary focus:ring-2 focus:ring-blue-100";
const primaryButtonClass = "inline-flex min-h-11 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-semibold text-white transition hover:bg-primary-dark";
const secondaryButtonClass = "inline-flex min-h-11 items-center justify-center gap-2 rounded-md border border-border bg-white px-4 text-sm font-semibold text-slate-700 transition hover:bg-slate-50";
const retryButtonClass = "inline-flex min-h-10 items-center justify-center gap-2 rounded-md border border-orange-300 bg-orange-50 px-3 text-sm font-semibold text-orange-800 transition hover:bg-orange-100";

const statusPresentation: Record<string, { label: string; tone: "blue" | "orange" | "gray" | "green" | "red" }> = {
  queued: { label: "等待寄送", tone: "blue" },
  sending: { label: "寄送中", tone: "orange" },
  sent: { label: "已寄送", tone: "green" },
  failed: { label: "等待自動重試", tone: "orange" },
  exhausted: { label: "寄送失敗", tone: "red" },
  suppressed: { label: "已停止通知", tone: "gray" },
  superseded: { label: "已由新排程取代", tone: "gray" },
  // WO-D4: what the e-mail provider reported after the message was sent.
  delivered: { label: "已送達", tone: "green" },
  delivery_delayed: { label: "延遲", tone: "orange" },
  bounced: { label: "已退信", tone: "red" },
  complained: { label: "已投訴", tone: "red" },
  provider_failed: { label: "未能寄出", tone: "red" },
  provider_suppressed: { label: "寄送服務略過", tone: "red" },
};

const triggerLabel: Record<string, string> = {
  registration_confirmed: "報名成功通知",
  form_submission_verification: "Email 驗證通知",
  live_reminder: "開播提醒",
  post_live_followup: "課後通知",
  sequence_email: "追銷序列信",
  automation: "自動化通知",
  automation_step: "自動化延遲信",
  fixed_session_cancelled: "場次取消通知",
  fixed_session_already_registered: "已報名場次通知",
};

function DeliveryBadge({ status }: { status: string }) {
  const presentation = statusPresentation[status] ?? { label: "未知狀態", tone: "gray" as const };
  return <Badge tone={presentation.tone}>{presentation.label}</Badge>;
}

const reasonToneClass: Record<EmailDeliveryReasonTone, string> = {
  error: "bg-red-50 text-red-800",
  info: "bg-blue-50 text-blue-900",
  warning: "bg-orange-50 text-orange-900",
  neutral: "bg-slate-100 text-slate-700",
};

/**
 * WO-B10: plain-language reason only; never the raw code or the provider's
 * name. Review m3: a normal outcome (replaced, cancelled, opted out) is grey,
 * not a red error. Review m4: a deferred delivery that had failed before also
 * shows that earlier reason.
 */
function DeliveryReason({ code }: { code: string | null }) {
  const reason = describeEmailDeliveryReason(code);
  if (!reason) return null;
  return (
    <div className="mt-3 grid gap-1.5">
      <p data-reason-tone={reason.tone} className={`rounded-md px-3 py-2 text-xs font-semibold ${reasonToneClass[reason.tone]}`}>{reason.text}</p>
      {reason.earlier ? (
        <p data-reason-tone={reason.earlier.tone} className={`rounded-md px-3 py-2 text-xs font-semibold ${reasonToneClass[reason.earlier.tone]}`}>延後前的狀況：{reason.earlier.text}</p>
      ) : null}
    </div>
  );
}

type DailyUsage = NonNullable<EmailDeliveryOperationsActionState["result"]>["dailyUsage"];

/**
 * WO-B10: today's mail, and what the per-vendor daily limit held back. Review
 * m5: while the limit is not enforced, no limit number is shown.
 */
function DailyUsagePanel({ usage }: { usage: DailyUsage }) {
  const limit = usage.enforced ? usage.limit : null;
  const reached = limit !== null && usage.usedToday >= limit;
  const marketingHeld = limit !== null && !reached && usage.usedToday >= dailyLimitThreshold("marketing", limit);
  return (
    <Card>
      <div className="flex items-center gap-2 text-sm font-semibold text-slate-800"><Gauge size={17} aria-hidden="true" />今日寄信用量</div>
      <div className="mt-3 flex flex-wrap items-baseline gap-x-6 gap-y-2">
        <p className="text-sm text-slate-700">
          今日已寄 <strong className="text-2xl font-bold text-slate-950">{usage.usedToday}</strong>
          {limit !== null ? <>／上限 <strong className="text-slate-950">{limit}</strong></> : null} 封
        </p>
        {usage.enforced || usage.deferred > 0 ? (
          <p className="text-sm text-slate-700">因每日上限延後 <strong className="text-slate-950">{usage.deferred}</strong> 封</p>
        ) : null}
        {usage.enforced || usage.skippedToday > 0 ? (
          <p className="text-sm text-slate-700">今日因上限未寄出的提醒 <strong className="text-slate-950">{usage.skippedToday}</strong> 封</p>
        ) : null}
      </div>
      {usage.enforced ? (
        <ul className="mt-2 grid list-disc gap-1 pl-5 text-xs text-slate-600">
          <li>報名成功、付款收據、場次異動、預約確認、登入與 Email 驗證信：一律照常寄出，只計入用量。</li>
          <li>追銷序列信、自動化延遲信與課後通知：用量達上限的八成時先延後，在下一個台灣日自動寄出，不算寄送失敗，也不會用掉重試次數。</li>
          <li>開播提醒：用量達上限時不再寄出（過了時間就沒有意義），紀錄會標示「因每日上限未寄出」。</li>
          <li>用量以台灣時間每天 0 點重新計算，含已寄出與正在寄送的信。</li>
        </ul>
      ) : (
        <p className="mt-2 text-xs text-slate-600">
          目前尚未設定每日上限，只統計用量，所有信都會照常寄出。用量以台灣時間每天 0 點重新計算，含已寄出與正在寄送的信。
        </p>
      )}
      {reached ? (
        <p role="status" className="mt-3 rounded-md bg-orange-50 px-3 py-2 text-sm font-semibold text-orange-900">今天的寄信量已達上限：開播提醒今天不再寄出，追銷與課後信會在明天自動寄出；交易與驗證類通知照常寄送。</p>
      ) : marketingHeld ? (
        <p role="status" className="mt-3 rounded-md bg-blue-50 px-3 py-2 text-sm font-semibold text-blue-900">今天的寄信量已達上限的八成：追銷與課後信改到明天自動寄出，剩下的額度留給開播提醒。</p>
      ) : null}
    </Card>
  );
}

function DeliveryDetails({ delivery }: { delivery: EmailDeliveryListItem }) {
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-semibold text-slate-950">{delivery.recipientMaskedEmail}</p>
        <DeliveryBadge status={delivery.status} />
      </div>
      <p className="mt-1 text-sm text-slate-600">
        {triggerLabel[delivery.trigger] ?? "系統 Email"} · 建立於 {delivery.createdAtLabel}
      </p>
      <p className="mt-1 break-all font-mono text-[11px] text-slate-600">{delivery.id}</p>
      <p className="mt-2 text-xs text-slate-600">
        本輪嘗試 {delivery.attemptCount}/{delivery.maxAttempts}
        {delivery.manualRetryCount > 0 ? ` · 人工重排 ${delivery.manualRetryCount} 次` : ""}
        {delivery.sentAtLabel ? ` · 寄送於 ${delivery.sentAtLabel}` : ""}
        {delivery.nextAttemptAtLabel ? ` · 預計處理 ${delivery.nextAttemptAtLabel}` : ""}
      </p>
      {delivery.lastManualRetryAtLabel ? <p className="mt-1 text-xs text-slate-600">最近人工重排：{delivery.lastManualRetryAtLabel}</p> : null}
      <DeliveryReason code={delivery.lastErrorCode} />
    </div>
  );
}

function ResultRows({ result }: { result: NonNullable<EmailDeliveryOperationsActionState["result"]> }) {
  if (result.items.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-slate-300 px-5 py-10 text-center">
        <h2 className="font-semibold text-slate-900">沒有符合條件的寄送紀錄</h2>
        <p className="mt-2 text-sm text-slate-600">可清除部分條件後再查詢，既有排程不會受到影響。</p>
      </div>
    );
  }

  return (
    <div className="grid gap-3">
      {result.items.map((delivery) => (
        <article key={delivery.id} className="rounded-lg border border-border p-4">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
            <DeliveryDetails delivery={delivery} />
            {delivery.canRetry ? (
              <FormSubmitButton
                name="operation"
                value={`retry:${delivery.id}`}
                pendingChildren="排程中…"
                pendingMessage="正在安全地重新排入 Email 寄送佇列。"
                confirmMessage="要將這封信重新排入寄送佇列嗎？系統仍會再次檢查退訂與來源狀態。"
                className={retryButtonClass}
              >
                <RotateCcw size={16} aria-hidden="true" />重新排程
              </FormSubmitButton>
            ) : null}
            {delivery.canReleaseRecipientLimit ? (
              <FormSubmitButton
                name="operation"
                value={`release:${delivery.id}`}
                pendingChildren="補寄中…"
                pendingMessage="正在安全地補寄這封驗證信。"
                confirmMessage="要補寄這封驗證信嗎？每封只能補寄一次；收件者曾退信或檢舉時不會寄出。"
                className={retryButtonClass}
              >
                <RotateCcw size={16} aria-hidden="true" />補寄一次
              </FormSubmitButton>
            ) : null}
          </div>
        </article>
      ))}
    </div>
  );
}

export function EmailDeliveryOperationsWorkbench({
  initialState,
  csrfField,
}: {
  initialState: EmailDeliveryOperationsActionState;
  csrfField: ReactNode;
}) {
  const [state, formAction, pending] = useActionState(manageEmailDeliveriesAction, initialState);
  // Server Action state is client-controlled on the round trip. When an action
  // fails closed, retain only the trusted Server Component snapshot rather
  // than echoing a submitted previousState result back into the page.
  const result = state.result ?? initialState.result;
  const isStaleSnapshot = state.status === "error" && state.result === null && result !== null;
  if (!result) {
    return <Card><p role="alert" className="rounded-md bg-red-50 px-4 py-3 text-sm text-red-800">{state.message || "暫時無法載入寄送紀錄。"}</p></Card>;
  }

  const criteria = result.criteria;
  // A7-02 recheck R-4: the same rows as the 需要注意 filter, including
  // verification e-mails the platform's abuse protection held back.
  const recipientLimitHeld = result.counts.recipientLimitHeld ?? 0;
  const attentionCount = (result.counts.failed ?? 0) + (result.counts.exhausted ?? 0) + recipientLimitHeld;
  const filterKey = `${criteria.query}:${criteria.status}:${criteria.trigger}:${state.status}:${state.message}`;

  return (
    <form
      id="email-delivery-operations-form"
      key={filterKey}
      action={formAction}
      aria-busy={pending}
      data-result-freshness={isStaleSnapshot ? "stale" : "current"}
      className="grid gap-4"
    >
      {csrfField}
      <input type="hidden" name="currentPage" value={result.page} />

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Card><p className="text-sm text-slate-600">全部寄送</p><p className="mt-2 text-2xl font-bold text-slate-950">{Object.entries(result.counts).filter(([key]) => key !== "activeSuppressions").reduce((sum, [, count]) => sum + count, 0)}</p></Card>
        <Card><p className="text-sm text-slate-600">需要注意</p><p className="mt-2 text-2xl font-bold text-orange-700">{attentionCount}</p></Card>
        <Card><p className="text-sm text-slate-600">已寄送</p><p className="mt-2 text-2xl font-bold text-green-700">{sumEmailDeliverySentCounts(result.counts)}</p></Card>
        <Card><p className="text-sm text-slate-600">有效退訂與停止寄送</p><p className="mt-2 text-2xl font-bold text-slate-700">{result.counts.activeSuppressions ?? 0}</p></Card>
      </div>

      <DailyUsagePanel usage={result.dailyUsage} />

      <Card>
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-800"><SlidersHorizontal size={17} aria-hidden="true" />查找寄送紀錄</div>
        <div className="mt-4 grid gap-3 xl:grid-cols-[minmax(18rem,1fr)_13rem_13rem_auto] xl:items-end">
          <label className="grid gap-1.5 text-sm font-medium text-slate-700">
            完整收件 Email 或寄送編號
            <input
              className={controlClass}
              name="query"
              type="search"
              defaultValue={criteria.query}
              maxLength={EMAIL_DELIVERY_QUERY_MAX_LENGTH}
              autoComplete="off"
              placeholder="name@example.com 或 email_…"
            />
          </label>
          <label className="grid gap-1.5 text-sm font-medium text-slate-700">
            寄送狀態
            <select className={controlClass} name="status" defaultValue={criteria.status}>
              <option value="ALL">全部狀態</option>
              <option value="ATTENTION">需要注意</option>
              <option value="queued">等待寄送</option>
              <option value="sending">寄送中</option>
              {/* WO-D4 (review m2): the 「已寄送」 card counts every accepted
                  message; this filter lists only those without a report yet. */}
              <option value="sent">已寄出（尚未回報）</option>
              <option value="delivered">已送達</option>
              <option value="delivery_delayed">延遲</option>
              <option value="bounced">已退信</option>
              <option value="complained">已投訴</option>
              <option value="provider_failed">未能寄出</option>
              <option value="provider_suppressed">寄送服務略過</option>
              <option value="failed">等待自動重試</option>
              <option value="exhausted">寄送失敗</option>
              <option value="suppressed">已停止通知</option>
              <option value="superseded">已由新排程取代</option>
            </select>
          </label>
          <label className="grid gap-1.5 text-sm font-medium text-slate-700">
            通知類型
            <select className={controlClass} name="trigger" defaultValue={criteria.trigger}>
              <option value="ALL">全部類型</option>
              <option value="registration_confirmed">報名成功</option>
              <option value="form_submission_verification">Email 驗證</option>
              <option value="live_reminder">開播提醒</option>
              <option value="post_live_followup">課後通知</option>
              <option value="sequence_email">追銷序列信</option>
              <option value="automation_step">自動化延遲信</option>
            </select>
          </label>
          <div className="flex flex-wrap gap-2">
            <FormSubmitButton name="operation" value="search" pendingChildren="查詢中…" pendingMessage="正在查詢 Email 寄送紀錄。" className={primaryButtonClass}>
              <Search size={16} aria-hidden="true" />查詢
            </FormSubmitButton>
            <FormSubmitButton name="operation" value="reset" pendingChildren="清除中…" pendingMessage="正在清除查詢條件。" className={secondaryButtonClass}>
              清除
            </FormSubmitButton>
          </div>
        </div>
        <p className="mt-3 text-xs text-slate-600">完整 Email 只會在伺服器端轉成商家專屬雜湊後精確比對，不會寫入網址、寄送紀錄或畫面結果。</p>
      </Card>

      {state.status !== "idle" && state.message ? (
        <p role={state.status === "error" ? "alert" : "status"} aria-live="polite" className={`rounded-md px-4 py-3 text-sm ${state.status === "error" ? "bg-red-50 text-red-800" : "bg-green-50 text-green-800"}`}>
          {state.message}
          {isStaleSnapshot ? " 以下仍顯示上次成功載入的資料，本次條件尚未套用。" : ""}
        </p>
      ) : null}

      {attentionCount > 0 && criteria.status === "ALL" ? (
        <div className="flex items-start gap-2 rounded-md border border-orange-200 bg-orange-50 px-4 py-3 text-sm text-orange-900">
          <AlertTriangle className="mt-0.5 shrink-0" size={17} aria-hidden="true" />
          <p>
            目前有 {attentionCount} 筆需要注意{recipientLimitHeld > 0 ? `，其中 ${recipientLimitHeld} 封驗證信因平台防濫用保護暫未寄出，可按「補寄一次」` : ""}。可切換「需要注意」查看；系統不會因手動操作繞過退訂或新版排程。
          </p>
        </div>
      ) : null}

      <Card>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <p role="status" aria-live="polite" className="text-sm text-slate-600">共 <strong className="text-slate-950">{result.totalItems}</strong> 筆，第 {result.page}／{result.totalPages} 頁</p>
          <p className="text-xs text-slate-600">每頁最多 {result.pageSize} 筆</p>
        </div>
        <ResultRows result={result} />
        {result.totalPages > 1 ? (
          <nav aria-label="Email 寄送紀錄分頁" className="mt-5 flex items-center justify-between gap-3 border-t border-border pt-4">
            <FormSubmitButton name="page" value={String(result.page - 1)} disabled={result.page <= 1} pendingChildren="載入中…" pendingMessage="正在載入上一頁寄送紀錄。" className={secondaryButtonClass}>上一頁</FormSubmitButton>
            <span className="text-sm text-slate-600">第 {result.page} 頁</span>
            <FormSubmitButton name="page" value={String(result.page + 1)} disabled={result.page >= result.totalPages} pendingChildren="載入中…" pendingMessage="正在載入下一頁寄送紀錄。" className={secondaryButtonClass}>下一頁</FormSubmitButton>
          </nav>
        ) : null}
      </Card>
    </form>
  );
}
